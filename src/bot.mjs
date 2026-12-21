import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { download, parseUrl } from './download.mjs';
import { UserError } from './errors.mjs';
import { inspectMedia, prepareMedia } from './media.mjs';
import { resolvePage } from './page.mjs';
import { socialPlatform } from './platforms.mjs';
import { progress, Status } from './progress.mjs';
import { QueueStore } from './queue.mjs';
import { downloadSocial } from './social.mjs';
import { TelegramError } from './telegram.mjs';
import { createDirectory, removeFiles, TransferPool } from './transfers.mjs';

export const MAX_BYTES = 2_000_000_000;
const CANCEL_HINT = 'Reply to the original link, queue notice or status message with /cancel to stop one request. ' +
  'Use /cancel_all to stop all your active and queued requests in this chat or topic.';
const HELP = [
  'Send one public link to a photo, video or song up to 2 GB. For YouTube, Instagram, TikTok, Facebook, X and Bilibili, choose “Video” or “Audio only” before the download starts. After downloading, I’ll ask whether to send it as a file or as media.',
  'For multipart Bilibili videos, I’ll download the part in your link (e.g. ?p=2) or the first part by default.',
  'When request slots are full, I’ll queue your link and start it automatically when a slot opens.',
  'Use /active to bring your active tasks to the bottom of this chat or topic. Queued links stay in place.',
  'If you have only one request here, send /cancel to stop it. ' + CANCEL_HINT,
].join('\n\n');
const QUEUED = 'Waiting for a transfer slot…';
const STARTING = progress('Downloading…', 0, null);
const FORMATS = [
  { value: 'video', text: 'Video', answer: 'Video selected' },
  { value: 'audio', text: 'Audio only', answer: 'Audio selected' },
];
const DELIVERY = [
  { value: 'file', text: 'Send as file', answer: 'Sending as a file' },
  { value: 'media', text: 'Send as media', answer: 'Sending as media' },
];

function keyboard(job, choices) {
  return [choices.map(({ value, text }) => ({ text, callback_data: value + ':' + job.id }))];
}

// Jobs keep their slots through cleanup, even after they stop accepting commands.
function isLive(request) {
  return !request.controller?.signal.aborted && !request.finishing;
}

function destination(message) {
  return {
    chat_id: message.chat.id,
    ...(message.is_topic_message && { message_thread_id: message.message_thread_id }),
    reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
  };
}

function getLink(message) {
  const text = message.text ?? message.caption ?? '';
  const links = (message.entities ?? message.caption_entities ?? [])
    .filter(entity => ['url', 'text_link'].includes(entity.type));
  if (links.length > 1) throw new UserError('Please send one link at a time.');
  if (links.length) {
    const { url, offset, length } = links[0];
    const link = url ?? text.slice(offset, offset + length);
    return parseUrl(/^[a-z][\w+.-]*:/i.test(link) ? link : 'https://' + link);
  }
  return parseUrl(text.replace(/^\/get(?:@\w+)?\s+/i, ''));
}

function failure(error) {
  if (error instanceof UserError) return error.message;
  if (error.name === 'TimeoutError') return 'The transfer timed out. Please try again.';
  if (error instanceof TelegramError) {
    if (error.code === 413) return 'The Bot API rejected the upload size. The server needs local mode.';
    if (error.code === 429) return 'Telegram is busy. Please try again later.';
    return 'Telegram could not send this file. Please check the chat permissions and try again.';
  }
  return 'The transfer failed. Please try again later.';
}

export class Bot {
  #jobs = new Map();
  #refreshes = new Map();
  #store;
  #waiting;
  #noticePool = new TransferPool(4);
  #notifications = new Set();
  #expiryTimer;
  #stopping = false;

  constructor({
    api, root, username, concurrency = 2, maxJobs = 6, maxJobsPerUser = 1, choiceMs = 300_000,
    queuePath, maxQueued = 100, maxQueuedPerUser = 10, queueMs = 24 * 3_600_000,
    fetchFile = download, fetchSocial = downloadSocial, inspect = inspectMedia, prepare = prepareMedia,
  }) {
    this.api = api;
    this.root = root;
    this.username = username;
    this.pool = new TransferPool(concurrency);
    this.maxJobs = maxJobs;
    this.maxJobsPerUser = maxJobsPerUser;
    this.maxQueued = maxQueued;
    this.maxQueuedPerUser = maxQueuedPerUser;
    this.queueMs = queueMs;
    this.#store = new QueueStore(queuePath);
    this.#waiting = new Set(this.#store.load());
    this.choiceMs = choiceMs;
    this.fetchFile = fetchFile;
    this.fetchSocial = fetchSocial;
    this.inspect = inspect;
    this.prepare = prepare;
  }

  resume() {
    this.#drain();
    // A restart can interrupt the first queue notice after committing the link.
    for (const request of this.#waiting) {
      if (!request.noticeId && !request.notified) this.#notify(request);
    }
  }

  async handle(update) {
    if (update.callback_query) return this.#callback(update.callback_query);
    const m = update.message;
    if (this.#stopping || !m?.from || m.from.is_bot || m.sender_chat || !(m.text || m.caption)) return;
    const userId = m.from.id;
    const privateChat = m.chat.type === 'private';
    const command = /^\/(\w+)(?:@(\w+))?(?:\s|$)/.exec(m.text ?? '');
    if (command?.[2] && command[2].toLowerCase() !== this.username?.toLowerCase()) return;
    const target = destination(m);
    const reply = text => this.#reply(target, text);
    const liveHere = r => isLive(r) && r.userId === userId && r.target.chat_id === target.chat_id &&
      r.target.message_thread_id === target.message_thread_id;
    if (command?.[1] === 'active') {
      const key = `${userId}:${target.chat_id}:${target.message_thread_id}`;
      if (this.#refreshes.has(key)) return this.#refreshes.get(key);
      const jobs = [...this.#jobs.values()].filter(liveHere);
      if (!jobs.length) return reply('You have no active tasks here.');
      const refresh = this.#refresh(jobs, target).finally(() => this.#refreshes.delete(key));
      this.#refreshes.set(key, refresh);
      return refresh;
    }
    const cancelAll = command?.[1] === 'cancel_all';
    if (command?.[1] === 'cancel' || cancelAll) {
      // Telegram can supply the forum topic root even for a standalone command.
      const id = m.reply_to_message?.message_id;
      const replyId = cancelAll || id === target.message_thread_id ? undefined : id;
      const matches = [...this.#jobs.values(), ...this.#waiting].filter(r => liveHere(r) && (
        replyId === undefined || replyId === r.target.reply_parameters.message_id ||
        replyId === r.noticeId || replyId === r.status?.messageId
      ));
      if (!matches.length) return reply(replyId === undefined
        ? 'You have no active or queued request here.' : 'You have no active or queued request for that message.');
      if (!cancelAll && matches.length > 1) return reply(CANCEL_HINT);
      // Cancel every match before yielding so a freed slot can't start a matched link.
      return Promise.all(matches.map(request => this.#cancel(request)));
    }
    if (['start', 'help'].includes(command?.[1])) return reply(HELP);
    if (command && command[1] !== 'get') return;
    if (!privateChat && !command && !/https?:\/\//i.test(m.text ?? m.caption)) return;

    let url, platform;
    try {
      url = getLink(m);
      platform = socialPlatform(url);
    } catch (error) {
      return reply(error instanceof UserError ? error.message : HELP);
    }
    const active = [...this.#jobs.values()].filter(r => r.userId === userId);
    const waiting = [...this.#waiting].filter(r => r.userId === userId);
    // The last polling batch may be delivered again after a restart.
    if ([...active, ...waiting].some(r => r.target.chat_id === m.chat.id &&
        r.target.reply_parameters.message_id === m.message_id)) return;

    const request = { userId, target, privateChat, url, platform };
    if (active.length < this.maxJobsPerUser && this.#jobs.size < this.maxJobs) return this.#start(request);
    if (waiting.length >= this.maxQueuedPerUser) {
      const count = waiting.length === 1 ? 'one queued request' : `${waiting.length} queued requests`;
      return reply(`Your queue is full. You already have ${count}. Wait for a request to start or use /cancel to remove one, then resend your link.`);
    }
    if (this.#waiting.size >= this.maxQueued) {
      return reply('The download queue is full. Please resend your link later.');
    }

    request.expiresAt = Date.now() + this.queueMs;
    try {
      request.queueId = this.#store.add(request);
    } catch {
      console.error('Could not save a queued request. Check queue storage.');
      return reply('I couldn’t queue your request. Please resend the link later.');
    }
    this.#waiting.add(request);
    this.#drain();
    return this.#notify(request);
  }

  #reply(target, text) {
    return this.api.call('sendMessage', { ...target, text }, { timeoutMs: 10_000 });
  }

  #cancel(request) {
    if (this.#waiting.has(request)) return this.#finishWaiting(request, 'Request cancelled.');
    // A slot may already be reserved while Telegram is replacing the notice.
    // Commit cancellation now, even if the server stops during that call.
    if (request.queueId && !request.status) {
      this.#store.remove(request.queueId);
      request.cancelled = true;
    }
    request.controller.abort(new UserError('Request cancelled.'));
  }

  async #refresh(jobs, target) {
    let failed = false;
    // Snapshot in start order. Newly admitted jobs already post at the bottom.
    for (const job of jobs) {
      if (!job.status || !isLive(job)) continue;
      const sent = await job.status.refresh(() => isLive(job), () => {
        const choice = job.pending;
        if (!choice) return;
        return {
          text: this.#prompt(choice.title, choice.deadline),
          buttons: keyboard(job, choice.choices),
        };
      });
      if (!sent && isLive(job)) failed = true;
    }
    if (failed) await this.#reply(target, 'I couldn’t refresh every task. Try /active again.');
  }

  #runNotice(action) {
    // Many requests can expire together while offline. Bound message updates
    // separately from media transfers and finish them before closing SQLite.
    const pending = this.#noticePool.run(null, action)
      .catch(() => console.error('Unable to update a queue notice.'))
      .finally(() => this.#notifications.delete(pending));
    this.#notifications.add(pending);
    return pending;
  }

  #notify(request) {
    const text = 'Your request is queued. It will start automatically when a slot opens. Reply here with /cancel to remove it.';
    request.notified = this.#runNotice(async () => {
      const message = await this.#reply(request.target, text);
      request.noticeId = message.message_id;
      this.#store.setNotice(request.queueId, request.noticeId);
    });
    return request.notified;
  }

  #finishWaiting(request, text) {
    this.#store.remove(request.queueId);
    this.#waiting.delete(request);
    return this.#runNotice(() => this.#updateNotice(request, text));
  }

  async #updateNotice(request, text) {
    await request.notified;
    if (request.noticeId) {
      const notice = new Status(this.api, request.target, request.noticeId, 0);
      if (await notice.edit(text)) return;
    }
    await this.#reply(request.target, text);
  }

  #drain() {
    if (this.#stopping) return;
    clearTimeout(this.#expiryTimer);
    const now = Date.now();
    let nextExpiry = Infinity;
    const active = new Map();
    for (const job of this.#jobs.values()) active.set(job.userId, (active.get(job.userId) ?? 0) + 1);

    // Reserve slots synchronously in arrival order, skipping users at their limit.
    for (const request of this.#waiting) {
      if (request.expiresAt <= now) {
        this.#finishWaiting(request, 'This queued request expired. Resend the link to try again.');
        continue;
      }
      const count = active.get(request.userId) ?? 0;
      if (this.#jobs.size >= this.maxJobs || count >= this.maxJobsPerUser) {
        nextExpiry = Math.min(nextExpiry, request.expiresAt);
        continue;
      }
      this.#waiting.delete(request);
      active.set(request.userId, count + 1);
      this.#start(request).catch(() => console.error('Unable to start a queued request.'));
    }
    if (nextExpiry !== Infinity) {
      this.#expiryTimer = setTimeout(() => this.#drain(), nextExpiry - now).unref();
    }
  }

  #start(job) {
    job.id = randomBytes(12).toString('base64url');
    job.chatId = job.target.chat_id;
    job.controller = new AbortController();
    this.#jobs.set(job.id, job);
    job.done = this.#run(job).finally(() => {
      this.#jobs.delete(job.id);
      this.#drain();
    });
    return job.done;
  }

  async #callback(query) {
    const job = this.#jobs.get(query.data?.split(':')[1]);
    const selected = job?.pending?.choices.find(option => query.data === option.value + ':' + job.id);
    let text = 'This choice expired or belongs to another user.';
    if (selected && job.status.messageId && job.userId === query.from.id && job.chatId === query.message?.chat.id &&
        job.status.messageId === query.message.message_id && !job.controller.signal.aborted) {
      job.pending.resolve(selected.value);
      job.pending = undefined; // atomically consume the choice before any network work
      text = selected.answer;
    }
    await this.api.call('answerCallbackQuery', { callback_query_id: query.id, text }, { timeoutMs: 5000 });
  }

  async #choose(job, choices, title) {
    const { signal } = job.controller;
    signal.throwIfAborted();
    const { promise, resolve } = Promise.withResolvers();
    const pending = { choices, resolve, title };
    job.pending = pending;
    const cancel = () => resolve(null);
    let timer;
    try {
      // Social links carry their format selection in the initial message.
      if (choices === DELIVERY && !(await job.status.edit(this.#prompt(title), keyboard(job, choices)))) {
        throw new UserError('Could not show delivery options. Please send the link again.');
      }
      signal.throwIfAborted();
      signal.addEventListener('abort', cancel, { once: true });
      pending.deadline = Date.now() + this.choiceMs;
      timer = setTimeout(cancel, this.choiceMs);
      const choice = await promise;
      signal.throwIfAborted();
      if (!choice) throw new UserError('The choice expired. Send the link again to start over.');
      return choice;
    } finally {
      job.pending = undefined;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
    }
  }

  #prompt(title, deadline) {
    const remaining = deadline === undefined ? this.choiceMs : deadline - Date.now();
    const seconds = Math.max(1, Math.ceil(remaining / 1000));
    const minutes = Math.floor(seconds / 60);
    const time = [minutes && `${minutes} min`, seconds % 60 && `${seconds % 60} sec`].filter(Boolean).join(' ');
    return `${title} Choose within ${time}.`;
  }

  async #initialStatus(job, text, buttons) {
    const interval = job.privateChat ? 1800 : 4000;
    if (job.queueId) {
      await job.notified;
      if (job.cancelled) return this.#updateNotice(job, 'Request cancelled.');
      if (this.#stopping) return;
      if (job.noticeId) {
        const notice = new Status(this.api, job.target, job.noticeId, interval);
        // Prefer a fresh reply at the bottom. If deletion is denied, reuse
        // the existing bubble so the chat still has one reply for this link.
        if (!(await notice.delete()) && await notice.edit(text, buttons)) return notice;
      }
      if (job.cancelled) {
        await this.#reply(job.target, 'Request cancelled.');
        return;
      }
      if (this.#stopping) return;
    }
    const message = await this.api.call('sendMessage', {
      ...job.target, text,
      ...(buttons && { reply_markup: { inline_keyboard: buttons } }),
    }, { timeoutMs: 10_000 });
    return new Status(this.api, job.target, message.message_id, interval, text);
  }

  async #run(job) {
    const { url, platform } = job;
    const { signal } = job.controller;
    let queued = !platform && !this.pool.free;
    const formatTitle = `${platform} · What should I download?`;
    const initial = platform ? this.#prompt(formatTitle) : (queued ? QUEUED : STARTING);
    try {
      job.status = await this.#initialStatus(job, initial, platform ? keyboard(job, FORMATS) : undefined);
    } catch (error) {
      job.finishing = true;
      if (!job.queueId) throw error;
      if (this.#stopping) return;
      this.#store.remove(job.queueId);
      return this.#reply(job.target, signal.aborted ? signal.reason.message :
        'I couldn’t start this queued request. Please resend the link later.');
    }
    const { status } = job;
    if (!status) return; // Cancelled or interrupted before the new status appeared.
    // Stop tracking the link before any transfer, so a restart cannot replay it.
    if (job.queueId) this.#store.remove(job.queueId);
    let dir, errorText;
    try {
      signal.throwIfAborted();
      const mode = platform ? await this.#choose(job, FORMATS, formatTitle) : null;
      dir = await createDirectory(this.root);
      const path = join(dir, 'source');
      if (!queued && !this.pool.free) {
        queued = true;
        await status.edit(QUEUED);
      }
      const { size, media } = await this.pool.run(signal, () => this.#download(job, url, path, mode, queued));

      const text = `${progress('Downloaded', size, size)}\n\n${media.filename} · ${media.kind}\nHow should I send it?`;
      const choice = await this.#choose(job, DELIVERY, text);
      if (!this.pool.free) await status.edit(QUEUED);
      await this.pool.run(signal, () => this.#deliver(job, choice, media, path, size));
    } catch (error) {
      errorText = failure(signal.aborted ? signal.reason : error);
    } finally {
      job.finishing = true;
      // Release local storage before waiting on the final Telegram request.
      if (dir) await removeFiles(dir).catch(() => console.error('Failed to remove a job directory. Check staging storage.'));
    }
    if (errorText !== undefined) await status.edit(errorText);
    else await status.delete();
  }

  async #download(job, url, path, mode, queued) {
    const { status } = job;
    const { signal } = job.controller;
    const label = mode ? `Downloading ${mode}…` : 'Downloading…';
    if (queued || mode) await status.edit(progress(label, 0, null));
    signal.throwIfAborted();
    const options = {
      maxBytes: MAX_BYTES,
      signal: AbortSignal.any([signal, AbortSignal.timeout(3_600_000)]),
      onProgress: (n, total, processingLabel, fragment) => {
        if (processingLabel) status.report(processingLabel, n, total, s => Math.floor(s) + 's');
        else status.report(fragment ? `${label} (${fragment})` : label, n, total);
      },
    };
    const downloaded = mode
      ? await this.fetchSocial(url, path, { ...options, mode, onStage: stage => status.edit(stage, [], true) })
      : await this.fetchFile(url, path, { ...options, resolvePage });
    const media = await this.inspect({ ...downloaded, path, signal });
    if (mode && media.kind !== mode) throw new UserError(`No usable ${mode} track was found in this post.`);
    return { size: downloaded.size, media };
  }

  async #deliver(job, choice, media, path, size) {
    const { signal } = job.controller;
    const { status } = job;
    const document = {
      path, size, filename: media.filename, contentType: media.contentType,
      method: 'sendDocument', field: 'document', params: { disable_content_type_detection: true },
    };
    let file = document;
    let note = '';
    if (choice === 'media') {
      if (media.needsConversion) await status.edit('Preparing media for Telegram…');
      try {
        file = await this.prepare(media, {
          path, size, maxBytes: MAX_BYTES, signal,
          onProgress: (n, total) => status.report('Preparing media…', n, total, s => Math.floor(s) + 's'),
        });
      } catch (error) {
        if (!(error instanceof UserError) || signal.aborted) throw error;
        note = 'Conversion failed. Sending the original file.\n';
      }
    }

    for (;;) {
      signal.throwIfAborted();
      await status.edit(note + progress('Uploading…', 0, file.size));
      let stopWaiting;
      try {
        await this.api.upload({
          ...file, params: { ...job.target, ...file.params }, signal,
          onProgress: (n, total) => {
            if (n < total) status.report('Uploading…', n, total);
            else stopWaiting ??= status.waiting(total);
          },
        });
        return;
      } catch (error) {
        // Only retry a confirmed media rejection. A connection loss can mean
        // Telegram already delivered the message.
        if (file === document || !(error instanceof TelegramError) || error.code !== 400 ||
            !/photo|image|video|audio|animation|media|file type/i.test(error.description)) throw error;
        file = document;
        note = 'Telegram rejected this media format. Sending the original file.\n';
      } finally {
        stopWaiting?.();
      }
    }
  }

  async stop() {
    if (this.#stopping) return;
    this.#stopping = true;
    clearTimeout(this.#expiryTimer);
    const jobs = [...this.#jobs.values()];
    for (const job of jobs) job.controller.abort(new UserError('The server is restarting. Please resend the link.'));
    await Promise.allSettled([...jobs.map(job => job.done), ...this.#notifications, ...this.#refreshes.values()]);
    this.#store.close();
  }
}
