import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { download, parseUrl } from './download.mjs';
import { UserError } from './errors.mjs';
import { inspectMedia, prepareMedia } from './media.mjs';
import { resolvePage } from './page.mjs';
import { socialPlatform } from './platforms.mjs';
import { bytes, progress, Status } from './progress.mjs';
import { downloadSocial } from './social.mjs';
import { TelegramError } from './telegram.mjs';
import { createDirectory, removeFiles, TransferPool } from './transfers.mjs';

export const MAX_BYTES = 2_000_000_000;
const CANCEL_HINT = 'Reply to the original link or my status message with /cancel to stop a specific request.';
const HELP = 'Send one public link to a photo, video or song up to 2 GB. For YouTube, Instagram, TikTok, Facebook, X and Bilibili, choose “Video” or “Audio only” before the download starts. After downloading, I’ll ask whether to send it as a file or as media.\n\nFor multipart Bilibili videos, I’ll download the part in your link (e.g. ?p=2) or the first part by default.\n\nUse /cancel to stop your request. ' + CANCEL_HINT;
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

  constructor({
    api, root, username, concurrency = 2, maxJobs = 6, maxJobsPerUser = 1, choiceMs = 300_000,
    fetchFile = download, fetchSocial = downloadSocial, inspect = inspectMedia, prepare = prepareMedia,
  }) {
    this.api = api;
    this.root = root;
    this.username = username;
    this.pool = new TransferPool(concurrency);
    this.maxJobs = maxJobs;
    this.maxJobsPerUser = maxJobsPerUser;
    this.choiceMs = choiceMs;
    this.fetchFile = fetchFile;
    this.fetchSocial = fetchSocial;
    this.inspect = inspect;
    this.prepare = prepare;
  }

  async handle(update) {
    if (update.callback_query) return this.#callback(update.callback_query);
    const m = update.message;
    if (!m?.from || m.from.is_bot || m.sender_chat || !(m.text || m.caption)) return;
    const userId = m.from.id;
    const privateChat = m.chat.type === 'private';
    const command = /^\/(\w+)(?:@(\w+))?(?:\s|$)/.exec(m.text ?? '');
    if (command?.[2] && command[2].toLowerCase() !== this.username?.toLowerCase()) return;
    const reply = text => this.api.call('sendMessage', { ...destination(m), text }, { timeoutMs: 10_000 });
    const active = [...this.#jobs.values()].filter(job => job.userId === userId);
    if (command?.[1] === 'cancel') {
      const replyId = m.reply_to_message?.message_id;
      const matches = active.filter(job => job.chatId === m.chat.id && (
        replyId === undefined || replyId === job.target.reply_parameters.message_id || replyId === job.status?.messageId
      ));
      if (!matches.length) return reply(replyId === undefined
        ? 'You have no active request here.' : 'You have no active request for that message.');
      if (matches.length > 1) return reply(CANCEL_HINT);
      matches[0].controller.abort(new UserError('Request cancelled.'));
      return;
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
    if (active.length >= this.maxJobsPerUser) {
      return reply(this.maxJobsPerUser === 1
        ? 'You already have a request. Finish it or use /cancel in its chat.'
        : `You already have ${active.length} active requests. Finish one or use /cancel in its chat.`);
    }
    if (this.#jobs.size >= this.maxJobs) return reply('All download slots are busy. Please try again shortly.');

    const job = {
      id: randomBytes(12).toString('base64url'), userId,
      chatId: m.chat.id, target: destination(m), controller: new AbortController(),
    };
    this.#jobs.set(job.id, job);
    job.done = this.#run(job, url, privateChat, platform).finally(() => this.#jobs.delete(job.id));
    return job.done;
  }

  async #callback(query) {
    const job = this.#jobs.get(query.data?.split(':')[1]);
    const selected = job?.pending?.choices.find(option => query.data === option.value + ':' + job.id);
    let text = 'This choice expired or belongs to another user.';
    if (selected && job.userId === query.from.id && job.chatId === query.message?.chat.id &&
        job.status.messageId === query.message.message_id && !job.controller.signal.aborted) {
      job.pending.resolve(selected.value);
      job.pending = undefined; // atomically consume the choice before any network work
      text = selected.answer;
    }
    await this.api.call('answerCallbackQuery', { callback_query_id: query.id, text }, { timeoutMs: 5000 });
  }

  async #choose(job, choices, text) {
    const { signal } = job.controller;
    signal.throwIfAborted();
    const { promise, resolve } = Promise.withResolvers();
    job.pending = { choices, resolve };
    const cancel = () => resolve(null);
    let timer;
    try {
      // Social links carry their format selection in the initial message.
      if (text && !(await job.status.edit(text, keyboard(job, choices)))) {
        throw new UserError('Could not show delivery options. Please send the link again.');
      }
      signal.throwIfAborted();
      signal.addEventListener('abort', cancel, { once: true });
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

  async #run(job, url, privateChat, platform) {
    const { signal } = job.controller;
    const deadline = `Choose within ${Math.ceil(this.choiceMs / 60_000)} min.`;
    let queued = !platform && !this.pool.free;
    const message = await this.api.call('sendMessage', {
      ...job.target,
      text: platform ? `${platform} · What should I download? ${deadline}` : (queued ? QUEUED : STARTING),
      ...(platform && { reply_markup: { inline_keyboard: keyboard(job, FORMATS) } }),
    }, { timeoutMs: 10_000 });
    const status = job.status = new Status(this.api, job.chatId, message.message_id, privateChat ? 1800 : 4000);
    let dir, outcome;
    try {
      const mode = platform ? await this.#choose(job, FORMATS) : null;
      dir = await createDirectory(this.root);
      const path = join(dir, 'source');
      if (!queued && !this.pool.free) {
        queued = true;
        await status.edit(QUEUED);
      }
      const { size, media } = await this.pool.run(signal, () => this.#download(job, url, path, mode, queued));

      const text = `${progress('Downloaded', size, size)}\n\n${media.filename} · ${media.kind}\nHow should I send it? ${deadline}`;
      const choice = await this.#choose(job, DELIVERY, text);
      if (!this.pool.free) await status.edit(QUEUED);
      const delivery = await this.pool.run(signal, () => this.#deliver(job, choice, media, path, size));
      outcome = `Sent ${delivery.filename} as ${delivery.field === 'document' ? 'a file' : 'media'} · ${bytes(delivery.size)}\n████████████  100%`;
    } catch (error) {
      outcome = failure(signal.aborted ? signal.reason : error);
    } finally {
      // Cleanup comes before any final edit, even on a slow or broken API.
      if (dir) await removeFiles(dir).catch(() => console.error('Failed to remove a job directory. Check staging storage.'));
    }
    await status.edit(outcome);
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
        return file;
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
    const jobs = [...this.#jobs.values()];
    for (const job of jobs) job.controller.abort(new UserError('The server is restarting. Please resend the link.'));
    await Promise.allSettled(jobs.map(job => job.done));
  }
}
