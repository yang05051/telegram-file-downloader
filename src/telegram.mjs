import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { pipeline } from 'node:stream/promises';

export class TelegramError extends Error {
  constructor(code, description, retryAfter) {
    super(`Telegram Bot API error ${code}`);
    this.name = 'TelegramError';
    this.code = code;
    this.description = description;
    this.retryAfter = retryAfter;
  }
}

async function readResult(response) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response) {
    bytes += chunk.length;
    if (bytes > 16 * 1024 * 1024) throw new Error('Response too large');
    chunks.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (data?.ok === false && Number.isInteger(data.error_code)) {
    throw new TelegramError(data.error_code, data.description, data.parameters?.retry_after);
  }
  if (response.statusCode !== 200 || data?.ok !== true || !('result' in data)) {
    throw new Error('Unexpected Bot API response');
  }
  return data.result;
}

function multipart({ field, params = {}, filename, contentType, path, size, onProgress }) {
  const boundary = `upload-${randomUUID()}`;
  const part = (key) => {
    if (!/^\w+$/.test(key)) throw new Error('Invalid multipart field');
    return `--${boundary}\r\nContent-Disposition: form-data; name="${key}"`;
  };
  let header = '';
  for (const [key, value] of Object.entries(params)) {
    if (value == null) continue;
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    header += `${part(key)}\r\n\r\n${text}\r\n`;
  }
  const name = filename.replace(/[\x00-\x1f\x7f"\\/]/g, '_') || 'download';
  const type = /^[\w.+-]+\/[\w.+-]+$/.test(contentType) ? contentType : 'application/octet-stream';
  const head = Buffer.from(`${header}${part(field)}; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'content-length': head.length + size + tail.length,
    },
    async *body({ signal }) {
      yield head;
      let sent = 0;
      for await (const chunk of createReadStream(path, { signal, highWaterMark: 256 * 1024 })) {
        sent += chunk.length;
        if (sent > size) throw new Error('File grew during upload');
        yield chunk;
        onProgress?.(sent, size);
      }
      if (sent !== size) throw new Error('File shrank during upload');
      yield tail;
    },
  };
}

export class Telegram {
  #base;

  constructor({ token, apiUrl }) {
    const url = new URL(apiUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.search || url.hash || url.username || url.password) {
      throw new Error('Invalid Telegram API base URL');
    }
    if (!token || !/^[\w:-]+$/.test(token)) throw new Error('Invalid Telegram bot token');
    this.#base = `${url.href.replace(/\/+$/, '')}/bot${token}/`;
  }

  call(method, params = {}, { signal, timeoutMs = 45_000 } = {}) {
    const json = Buffer.from(JSON.stringify(params));
    const headers = { 'content-type': 'application/json', 'content-length': json.length };
    return this.#post(method, { headers, body: [json] }, signal, timeoutMs);
  }

  upload(options) {
    return this.#post(options.method, multipart(options), options.signal, options.timeoutMs ?? 3_600_000);
  }

  async #post(method, { headers, body }, cancellation, timeoutMs) {
    if (!/^\w+$/.test(method)) throw new Error('Invalid Telegram method');
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = cancellation ? AbortSignal.any([cancellation, deadline]) : deadline;
    const url = new URL(method, this.#base);
    const client = url.protocol === 'https:' ? https : http;
    try {
      signal.throwIfAborted();
      const request = client.request(url, { method: 'POST', headers, signal });
      const response = once(request, 'response');
      // pipeline applies socket backpressure. An early rejection can arrive before
      // the stream finishes, so always stop the reader before returning to cleanup.
      const writing = pipeline(body, request, { signal }).catch(() => request.destroy());
      try {
        const [incoming] = await response;
        return await readResult(incoming);
      } finally {
        if (!request.writableFinished) request.destroy();
        await writing;
      }
    } catch (error) {
      if (error instanceof TelegramError) throw error;
      if (signal.aborted) {
        const name = cancellation?.aborted ? 'AbortError' : 'TimeoutError';
        throw new DOMException('Telegram request interrupted', name);
      }
      // Network errors may include the URL, which contains the bot token.
      throw new Error('Telegram Bot API request failed');
    }
  }
}
