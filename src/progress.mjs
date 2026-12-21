import { setTimeout as sleep } from 'node:timers/promises';
import { TelegramError } from './telegram.mjs';

export function bytes(n) {
  if (n < 1000) return `${n} B`;
  if (n < 1e6) return `${(n / 1e3).toFixed(1)} KB`;
  if (n < 1e9) return `${(n / 1e6).toFixed(1)} MB`;
  return `${(n / 1e9).toFixed(2)} GB`;
}

export function progress(label, current, total, unit = bytes) {
  const width = 12;
  if (!total) {
    if (!current) return `${label}\n${'░'.repeat(width)}  ${unit(0)}`;
    const pos = Math.floor(performance.now() / 1000) % (width - 1);
    const bar = '░'.repeat(pos) + '██' + '░'.repeat(width - pos - 2);
    return `${label}\n${bar}  ${unit(current)}`;
  }
  const percent = Math.floor(100 * Math.min(current / total, 1));
  const filled = Math.floor(width * percent / 100);
  const bar = '█'.repeat(filled) + '░'.repeat(width - filled);
  return `${label}\n${bar}  ${percent}%\n${unit(current)} of ${unit(total)}`;
}

// Keep edits and deletion in order, with at most one pending progress report. The
// transfer itself must never wait on per-chunk Telegram requests.
export class Status {
  #tail = Promise.resolve();
  #pending = 0;
  #next = 0;

  constructor(api, chatId, messageId, interval) {
    this.api = api;
    this.chatId = chatId;
    this.messageId = messageId;
    this.interval = interval;
    this.#next = performance.now() + interval;
  }

  report(label, current, total, unit) {
    if (this.#pending || performance.now() < this.#next) return;
    this.edit(progress(label, current, total, unit), [], true);
  }

  // The HTTP API reports a completed message, not per-byte progress on
  // Telegram's connection. Keep the user informed during that second leg.
  waiting(size) {
    const start = performance.now();
    const summary = progress('Uploaded to the local Bot API', size, size);
    this.edit(summary + '\nWaiting for Telegram…', [], true);
    const timer = setInterval(() => {
      if (this.#pending || performance.now() < this.#next) return;
      const elapsed = Math.floor((performance.now() - start) / 1000);
      this.edit(`${summary}\nWaiting for Telegram… ${elapsed}s`, [], true);
    }, 10_000);
    return () => clearInterval(timer);
  }

  edit(text, buttons = [], transient = false) {
    return this.#enqueue('editMessageText', {
      text,
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: buttons },
    }, transient);
  }

  delete() {
    return this.#enqueue('deleteMessage');
  }

  #enqueue(method, fields = {}, transient = false) {
    this.#pending++;
    this.#tail = this.#tail.then(async () => {
      const params = { chat_id: this.chatId, message_id: this.messageId, ...fields };
      for (let attempt = 0; attempt < 2; attempt++) {
        this.#next = performance.now() + this.interval;
        try {
          await this.api.call(method, params, { timeoutMs: 8000 });
          return true;
        } catch (error) {
          if (!(error instanceof TelegramError)) return false;
          if (method === 'editMessageText' && /message is not modified/i.test(error.description)) return true;
          if (error.code !== 429) return false;
          const wait = (error.retryAfter || 2) * 1000;
          this.#next = performance.now() + wait;
          if (transient || attempt || wait > 15_000) return false;
          await sleep(wait);
        }
      }
    }).finally(() => { this.#pending--; });
    return this.#tail;
  }
}
