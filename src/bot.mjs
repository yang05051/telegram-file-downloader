import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { download, parseUrl } from './download.mjs';
import { UserError } from './errors.mjs';
import { inspectMedia, prepareMedia } from './media.mjs';
import { resolvePage } from './page.mjs';
import { bytes, progress, Status } from './progress.mjs';
import { TelegramError } from './telegram.mjs';
import { createDirectory, removeFiles, TransferPool } from './transfers.mjs';

export const MAX_BYTES = 2_000_000_000;
const HELP = 'Send one public link to a photo, video or song up to 2 GB. After downloading, I’ll ask whether to send it as a file or as media.\n\nUse /cancel to stop your request.';
const QUEUED = 'Waiting for a transfer slot…';
const STARTING = progress('Downloading…', 0, null);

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
    api, root, username, concurrency = 2, maxJobs = 6, choiceMs = 300_000,
    fetchFile = download, inspect = inspectMedia, prepare = prepareMedia,
  }) {
    this.api = api;
    this.root = root;
    this.username = username;
    this.pool = new TransferPool(concurrency);
    this.maxJobs = maxJobs;
    this.choiceMs = choiceMs;
    this.fetchFile = fetchFile;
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
    const active = this.#jobs.get(userId);
    if (command?.[1] === 'cancel') {
      if (active?.chatId !== m.chat.id) return reply('You have no active request here.');
      active.controller.abort(new UserError('Request cancelled.'));
      return;
    }
    if (['start', 'help'].includes(command?.[1])) return reply(HELP);
    if (command && command[1] !== 'get') return;
    if (!privateChat && !command && !/https?:\/\//i.test(m.text ?? m.caption)) return;

    let url;
    try {
      url = getLink(m);
    } catch (error) {
      return reply(error instanceof UserError ? error.message : HELP);
    }
    if (active) return reply('You already have a request. Finish it or use /cancel in its chat.');
    if (this.#jobs.size >= this.maxJobs) return reply('All download slots are busy. Please try again shortly.');

    const job = {
      id: randomBytes(12).toString('base64url'),
      chatId: m.chat.id, target: destination(m), controller: new AbortController(),
    };
    this.#jobs.set(userId, job);
    job.done = this.#run(job, url, privateChat).finally(() => this.#jobs.delete(userId));
    return job.done;
  }

  async #callback(query) {
    const job = this.#jobs.get(query.from.id);
    const match = /^(file|media):([\w-]+)$/.exec(query.data ?? '');
    let text = 'This choice expired or belongs to another user.';
    if (match && job?.choose && job.id === match[2] && job.chatId === query.message?.chat.id &&
        job.status.messageId === query.message.message_id && !job.controller.signal.aborted) {
      job.choose(match[1]);
      job.choose = undefined; // atomically consume the choice before any network work
      text = match[1] === 'file' ? 'Sending as a file' : 'Sending as media';
    }
    await this.api.call('answerCallbackQuery', { callback_query_id: query.id, text }, { timeoutMs: 5000 });
  }

  async #choose(job, media, size) {
    const { signal } = job.controller;
    const { promise, resolve } = Promise.withResolvers();
    job.choose = resolve;
    const text = `${progress('Downloaded', size, size)}\n\n${media.filename} · ${media.kind}\nHow should I send it? Choose within ${Math.ceil(this.choiceMs / 60_000)} min.`;
    const sent = await job.status.edit(text, [[
      { text: 'Send as file', callback_data: 'file:' + job.id },
      { text: 'Send as media', callback_data: 'media:' + job.id },
    ]]);
    if (!sent) throw new UserError('Could not show delivery options. Please send the link again.');
    signal.throwIfAborted();
    const cancel = () => resolve(null);
    signal.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(cancel, this.choiceMs);
    try {
      const choice = await promise;
      signal.throwIfAborted();
      if (!choice) throw new UserError('The choice expired. Send the link again to start over.');
      return choice;
    } finally {
      job.choose = undefined;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
    }
  }

  async #run(job, url, privateChat) {
    const { signal } = job.controller;
    let queued = !this.pool.free;
    const message = await this.api.call('sendMessage', {
      ...job.target, text: queued ? QUEUED : STARTING,
    }, { timeoutMs: 10_000 });
    const status = job.status = new Status(this.api, job.chatId, message.message_id, privateChat ? 1800 : 4000);
    let dir, outcome;
    try {
      dir = await createDirectory(this.root);
      const path = join(dir, 'source');
      if (!queued && !this.pool.free) {
        queued = true;
        await status.edit(QUEUED);
      }
      const { size, media } = await this.pool.run(signal, async () => {
        if (queued) await status.edit(STARTING);
        const downloaded = await this.fetchFile(url, path, {
          maxBytes: MAX_BYTES, resolvePage,
          signal: AbortSignal.any([signal, AbortSignal.timeout(3_600_000)]),
          onProgress: (n, total) => status.report('Downloading…', n, total),
        });
        const media = await this.inspect({ ...downloaded, path, signal });
        return { size: downloaded.size, media };
      });

      const choice = await this.#choose(job, media, size);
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
