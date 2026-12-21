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

// Keep edits, replacements and deletion in order, with at most one pending
// progress report. Transfers never wait on per-chunk Telegram requests.
export class Status {
  #tail = Promise.resolve();
  #pending = 0;
  #next = 0;
  #text;
  #sample;

  constructor(api, target, messageId, interval, text) {
    this.api = api;
    this.target = target;
    this.messageId = messageId;
    this.interval = interval;
    this.#text = text;
    this.#next = performance.now() + interval;
  }

  report(label, current, total, unit) {
    if (this.#pending || performance.now() < this.#next) {
      // A refresh can use the latest sample without formatting every chunk.
      this.#sample = [label, current, total, unit];
      return;
    }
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
    this.#text = text;
    this.#sample = undefined;
    // A later edit can restore a status if the replacement send failed.
    return this.#enqueue(() => this.#request(this.messageId ? 'editMessageText' : 'sendMessage',
      () => ({ text, buttons }), transient));
  }

  async refresh(isLive, getPrompt) {
    const sent = await this.#enqueue(async () => {
      if (!isLive()) return true;
      // Leave a usable message in place if Telegram refuses deletion.
      if (this.messageId && !(await this.#request('deleteMessage'))) return false;
      this.messageId = undefined;
      return this.#request('sendMessage', () => {
        // A newer edit queued during deletion or a rate-limit wait will
        // post its own replacement, including any newly available buttons.
        if (!isLive() || this.#pending > 1) return;
        return getPrompt() ?? { text: this.#sample ? progress(...this.#sample) : this.#text };
      });
    });
    return sent ?? this.#tail;
  }

  delete() {
    return this.#enqueue(() => !this.messageId || this.#request('deleteMessage'));
  }

  #params(getContent) {
    const params = this.messageId
      ? { chat_id: this.target.chat_id, message_id: this.messageId }
      : { ...this.target };
    if (!getContent) return params;
    const content = getContent();
    if (!content) return;
    params.text = content.text;
    params.link_preview_options = { is_disabled: true };
    if (this.messageId || content.buttons?.length) {
      params.reply_markup = { inline_keyboard: content.buttons ?? [] };
    }
    return params;
  }

  #enqueue(action) {
    this.#pending++;
    this.#tail = this.#tail.then(action).finally(() => { this.#pending--; });
    return this.#tail;
  }

  async #request(method, getContent, transient = false) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const params = this.#params(getContent);
      if (!params) return;
      this.#next = performance.now() + this.interval;
      try {
        const message = await this.api.call(method, params, { timeoutMs: 8000 });
        if (method === 'sendMessage') this.messageId = message.message_id;
        return true;
      } catch (error) {
        if (!(error instanceof TelegramError)) return false;
        if (method === 'editMessageText' && /message is not modified/i.test(error.description)) return true;
        if (method === 'deleteMessage' && /message to delete not found/i.test(error.description)) return true;
        if (error.code !== 429) return false;
        const wait = (error.retryAfter || 2) * 1000;
        this.#next = performance.now() + wait;
        if (transient || attempt || wait > 15_000) return false;
        await sleep(wait);
      }
    }
  }
}
