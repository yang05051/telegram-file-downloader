import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import test from 'node:test';
import { Telegram, TelegramError } from '../src/telegram.mjs';

async function localApi(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return new Telegram({ token: '123:fake', apiUrl: `http://127.0.0.1:${server.address().port}/` });
}

async function file(t, data) {
  const dir = await mkdtemp(join(tmpdir(), 'bot-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'content');
  await writeFile(path, data);
  return { path, filename: 'music.mp3', size: data.length, method: 'sendAudio', field: 'audio' };
}

test('sends JSON and returns the Bot API result', async t => {
  let request;
  const bot = await localApi(t, async (req, res) => {
    request = [req.method, req.url, req.headers['content-type'], JSON.parse(await buffer(req))];
    res.end(JSON.stringify({ ok: true, result: [{ update_id: 7 }] }));
  });
  const params = { timeout: 30, allowed_updates: ['message', 'callback_query'] };
  assert.deepEqual(await bot.call('getUpdates', params), [{ update_id: 7 }]);
  assert.deepEqual(request, ['POST', '/bot123:fake/getUpdates', 'application/json', params]);
});

test('streams a multipart file with nested JSON fields and byte progress', async t => {
  const data = Buffer.alloc(1_000_000, 0xab);
  const upload = await file(t, data);
  let incoming;
  const bot = await localApi(t, async (req, res) => {
    incoming = { headers: req.headers, body: await buffer(req), url: req.url };
    res.end('{"ok":true,"result":{"message_id":9}}');
  });
  const progress = [];
  const result = await bot.upload({
    ...upload, filename: '音楽"\r\n.mp3', contentType: 'audio/mpeg',
    params: { chat_id: 123, reply_parameters: { message_id: 7 }, caption: 'Hello 👋' },
    onProgress: (sent, size) => progress.push([sent, size]),
  });
  assert.deepEqual(result, { message_id: 9 });
  assert.equal(incoming.url, '/bot123:fake/sendAudio');
  assert.equal(Number(incoming.headers['content-length']), incoming.body.length);
  const form = await new Response(incoming.body, { headers: incoming.headers }).formData();
  assert.equal(form.get('chat_id'), '123');
  assert.equal(form.get('reply_parameters'), '{"message_id":7}');
  assert.equal(form.get('caption'), 'Hello 👋');
  const audio = form.get('audio');
  assert.equal(audio.name, '音楽___.mp3');
  assert.equal(audio.type, 'audio/mpeg');
  assert.deepEqual(Buffer.from(await audio.arrayBuffer()), data);
  assert.ok(progress.length > 1);
  assert.deepEqual(progress.at(-1), [data.length, data.length]);
  assert.ok(progress.every(([n, total], i) => n > (progress[i - 1]?.[0] ?? 0) && total === data.length));
});

test('exposes structured Bot API errors without logging sensitive text', async t => {
  const bot = await localApi(t, (req, res) => {
    req.resume();
    res.writeHead(429);
    res.end('{"ok":false,"error_code":429,"description":"secret","parameters":{"retry_after":3}}');
  });
  await assert.rejects(bot.call('sendMessage'), error => {
    assert.ok(error instanceof TelegramError);
    assert.equal(error.code, 429);
    assert.equal(error.retryAfter, 3);
    assert.equal(error.description, 'secret');
    assert.doesNotMatch(error.message, /secret|fake/);
    return true;
  });
});

test('rejects a malformed response without exposing the response or token', async t => {
  const bot = await localApi(t, (req, res) => {
    req.resume();
    res.writeHead(502);
    res.end('invalid secret');
  });
  await assert.rejects(bot.call('getMe'), { message: 'Telegram Bot API request failed' });
});

test('times out and handles aborted requests', async t => {
  const bot = await localApi(t, req => req.resume());
  await assert.rejects(bot.call('getUpdates', {}, { timeoutMs: 100 }), { name: 'TimeoutError' });
  await assert.rejects(bot.call('getMe', {}, { signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('the deadline covers the response body', { timeout: 2_000 }, async t => {
  const bot = await localApi(t, (req, res) => {
    req.resume();
    res.write('{"ok":true,');
  });
  await assert.rejects(bot.call('getMe', {}, { timeoutMs: 100 }), { name: 'TimeoutError' });
});

test('an early API rejection stops the upload and preserves the error', { timeout: 2_000 }, async t => {
  const upload = await file(t, Buffer.alloc(8 * 1024 * 1024));
  const bot = await localApi(t, (req, res) => {
    req.resume();
    res.writeHead(400);
    res.end('{"ok":false,"error_code":400,"description":"Bad Request"}');
  });
  let sent = 0;
  await assert.rejects(bot.upload({ ...upload, onProgress: n => { sent = n; } }), {
    name: 'TelegramError', code: 400,
  });
  assert.ok(sent < upload.size);
});

test('aborting an upload stops reading the file', async t => {
  const upload = await file(t, Buffer.alloc(1_000_000));
  const bot = await localApi(t, req => req.resume());
  const controller = new AbortController();
  let count = 0;
  await assert.rejects(bot.upload({
    ...upload, signal: controller.signal,
    onProgress() {
      count++;
      controller.abort();
    },
  }), { name: 'AbortError' });
  assert.equal(count, 1);
});

test('missing upload file fails promptly', { timeout: 2_000 }, async t => {
  const bot = await localApi(t, req => req.resume());
  const upload = await file(t, Buffer.from('music'));
  await assert.rejects(bot.upload({ ...upload, path: upload.path + '-missing' }), /request failed/);
});
