import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import test from 'node:test';
import { Bot } from '../src/bot.mjs';
import { Telegram } from '../src/telegram.mjs';

const skip = ['ffprobe', 'ffmpeg'].some(tool => spawnSync(tool, ['-version']).status !== 0)
  && 'Install FFmpeg or run the Docker test stage';

for (const [choice, method, field] of [
  ['file', 'sendDocument', 'document'],
  ['media', 'sendPhoto', 'photo'],
  ['media', 'sendVideo', 'video'],
]) {
  test(`link → download → choose ${choice} → ${method} → cleanup`, { skip, timeout: 15_000 }, async t => {
    const video = field === 'video';
    const filename = video ? 'sample.mp4' : 'sample.png';
    const content = execFileSync('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'color=blue:size=64x48:duration=0.2', '-threads', '1',
      ...(video
        ? ['-c:v', 'libx264', '-movflags', '+frag_keyframe+empty_moov', '-f', 'mp4']
        : ['-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe']),
      'pipe:1',
    ]);
    const root = await mkdtemp(join(tmpdir(), 'bot-integration-'));
    const prompt = Promise.withResolvers();
    const calls = [];
    const server = http.createServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/sample.bin') {
        // Neither the extension nor the MIME type identifies the format.
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': content.length });
        return res.end(content);
      }
      const name = req.url.replace(/^\/bot123:fake\//, '');
      const data = await buffer(req);
      const body = req.headers['content-type'] === 'application/json'
        ? JSON.parse(data) : await new Response(data, { headers: req.headers }).formData();
      calls.push({ name, body, staged: readdirSync(root) });
      const result = name === 'deleteMessage' ? true : { message_id: body instanceof FormData ? 43 : 42 };
      res.end(JSON.stringify({ ok: true, result }));
      if (body.reply_markup?.inline_keyboard?.length) prompt.resolve(body);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const apiUrl = `http://127.0.0.1:${server.address().port}`;
    const bot = new Bot({ root, api: new Telegram({ token: '123:fake', apiUrl }) });
    t.after(async () => {
      await bot.stop();
      server.closeAllConnections();
      server.close();
      await rm(root, { recursive: true, force: true });
    });

    // Only redirect the test source at the HTTP boundary. URL policy in the
    // real downloader stays enabled, and the Bot API uses its normal transport.
    const get = http.get;
    t.mock.method(http, 'get', (url, options) => {
      assert.equal(url.href, 'http://media.example/sample.bin');
      return get(apiUrl + url.pathname, options);
    });
    const chat = { type: 'private', id: 17 };
    const from = { id: 17 };
    const done = bot.handle({ message: { chat, from, message_id: 9, text: 'http://media.example/sample.bin' } });
    const options = await Promise.race([prompt.promise, done]);
    assert.ok(options, calls.at(-1)?.body.text);
    const buttons = options.reply_markup.inline_keyboard.flat();
    assert.deepEqual(buttons.map(b => b.text), ['Send as file', 'Send as media']);
    assert.match(options.text, /100%/);
    assert.ok(options.text.includes(filename));
    await bot.handle({ callback_query: {
      id: 'click', from, message: { chat, message_id: options.message_id },
      data: buttons.find(b => b.callback_data.startsWith(choice + ':')).callback_data,
    } });
    await done;

    assert.equal(calls.find(c => c.name === 'answerCallbackQuery').body.callback_query_id, 'click');
    const uploads = calls.filter(c => c.body instanceof FormData);
    assert.deepEqual(uploads.map(c => c.name), [method]);
    const [{ body, staged }] = uploads;
    assert.equal(staged.length, 1);
    assert.equal(body.get('chat_id'), '17');
    assert.equal(JSON.parse(body.get('reply_parameters')).message_id, 9);
    assert.equal(body.get('width'), video ? '64' : null);
    assert.equal(body.get('height'), video ? '48' : null);
    assert.equal(body.get(field).name, filename);
    assert.deepEqual(Buffer.from(await body.get(field).arrayBuffer()), content);

    const edits = calls.filter(c => c.name === 'editMessageText');
    assert.equal(calls.filter(c => c.name === 'sendMessage').length, 1);
    assert.ok(edits.every(c => c.body.message_id === 42 && c.body.chat_id === chat.id));
    assert.ok(edits.some(c => /Uploading/.test(c.body.text)));
    assert.ok(!edits.some(c => c.body.text.startsWith('Sent ')));
    assert.deepEqual(calls.at(-1), {
      name: 'deleteMessage', body: { chat_id: chat.id, message_id: 42 }, staged: [],
    });
  });
}
