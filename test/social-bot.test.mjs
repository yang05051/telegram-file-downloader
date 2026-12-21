import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { Bot, MAX_BYTES } from '../src/bot.mjs';
import { UserError } from '../src/errors.mjs';
import { Status } from '../src/progress.mjs';

const link = 'https://youtu.be/abc123-_456?secret=hidden';
function request(id = 7, text = link, messageId = id) {
  return { message: { text, from: { id }, chat: { type: 'supergroup', id: -100 }, message_id: messageId } };
}

async function setup(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'social-test-'));
  const calls = [], downloads = [], uploads = [];
  let status = 0;
  const bot = new Bot({
    root, concurrency: 1, choiceMs: 2_000,
    api: {
      async call(method, params) {
        const message_id = method === 'sendMessage' ? ++status : params.message_id;
        calls.push({ method, ...params, message_id });
        return { message_id };
      },
      async upload(file) {
        uploads.push(file);
        file.onProgress(file.size, file.size);
      },
    },
    async fetchFile() { throw new UserError('Unexpected direct download'); },
    async fetchSocial(url, path, { mode, maxBytes, onStage, onProgress }) {
      downloads.push({ url: url.href, mode, maxBytes });
      await writeFile(path, 'sample');
      onProgress(6, 6);
      await onStage('Combining tracks…');
      onProgress(3, 5, 'Combining tracks…');
      return { filename: mode === 'audio' ? 'song.m4a' : 'movie.mp4', size: 6 };
    },
    async inspect({ filename }) {
      return { filename, kind: filename.endsWith('m4a') ? 'audio' : 'video' };
    },
    ...options,
  });
  t.after(async () => {
    await bot.stop();
    await rm(root, { recursive: true, force: true });
  });

  function prompt(method, messageId = 1) {
    return t.waitFor(() => {
      const found = calls.find(c => c.method === method && c.message_id === messageId && c.reply_markup?.inline_keyboard.length);
      assert.ok(found, calls.at(-1)?.text);
      return found;
    }, { interval: 5, timeout: 1_000 });
  }
  function tap(prompt, choice, id = 7, chatId = -100, messageId = prompt.message_id) {
    const data = typeof choice === 'string' ? choice : prompt.reply_markup.inline_keyboard[0][choice].callback_data;
    return bot.handle({ callback_query: {
      id: 'click', data, from: { id }, message: { chat: { id: chatId }, message_id: messageId },
    } });
  }
  return { bot, calls, downloads, uploads, root, prompt, tap };
}

for (const [mode, button, method] of [['video', 0, 'sendVideo'], ['audio', 1, 'sendDocument']]) {
  test(`social ${mode} waits for both choices and sends via ${method} using one status`, async t => {
    const { bot, calls, downloads, uploads, root, prompt, tap } = await setup(t);
    const done = bot.handle(request());
    const first = await prompt('sendMessage');
    assert.match(first.text, /YouTube/);
    assert.deepEqual(first.reply_markup.inline_keyboard[0].map(b => b.text), ['Video', 'Audio only']);
    assert.deepEqual(downloads, []);
    assert.deepEqual(await readdir(root), []);
    assert.equal(bot.pool.free, 1);
    await tap(first, button);
    const second = await prompt('editMessageText');
    assert.deepEqual(downloads, [{ url: link, mode, maxBytes: MAX_BYTES }]);
    assert.equal(bot.pool.free, 1);
    assert.deepEqual(second.reply_markup.inline_keyboard[0].map(b => b.text), ['Send as file', 'Send as media']);
    assert.match(second.text, /100%/);
    assert.equal(uploads.length, 0);
    await tap(second, 1 - button);
    await done;
    assert.deepEqual(uploads.map(upload => upload.method), [method]);
    assert.equal(calls.filter(c => c.method === 'sendMessage').length, 1);
    assert.ok(calls.filter(c => c.method === 'editMessageText').every(c => c.message_id === first.message_id));
    assert.deepEqual(calls.at(-1), { method: 'deleteMessage', chat_id: -100, message_id: first.message_id });
    assert.ok(calls.some(c => c.text?.startsWith('Downloading ' + mode)));
    assert.ok(calls.some(c => c.text === 'Combining tracks…'));
    assert.doesNotMatch(JSON.stringify(calls), /secret=hidden/);
    assert.deepEqual(await readdir(root), []);
  });
}

test('/active moves both social prompts and only the latest buttons work', async t => {
  const { bot, calls, downloads, uploads, prompt, tap } = await setup(t);
  const done = bot.handle(request(7, link, 101));
  const format = await prompt('sendMessage');
  await tick();
  await bot.handle(request(7, '/active', 102));
  const newFormat = await prompt('sendMessage', 2);
  assert.equal(newFormat.reply_parameters.message_id, 101);
  assert.match(newFormat.text, /YouTube/);
  assert.deepEqual(newFormat.reply_markup, format.reply_markup);
  await tap(format, 0);
  assert.match(calls.at(-1).text, /expired/);
  await tap(newFormat, 1);

  const delivery = await prompt('editMessageText', newFormat.message_id);
  await bot.handle(request(7, '/active', 103));
  const newDelivery = await prompt('sendMessage', 3);
  assert.equal(newDelivery.reply_parameters.message_id, 101);
  assert.match(newDelivery.text, /song\.m4a/);
  assert.deepEqual(newDelivery.reply_markup, delivery.reply_markup);
  await tap(delivery, 0);
  assert.match(calls.at(-1).text, /expired/);
  await tap(newDelivery, 1);
  await done;
  assert.deepEqual(downloads.map(d => d.mode), ['audio']);
  assert.deepEqual(uploads.map(u => u.method), ['sendAudio']);
  assert.deepEqual(calls.filter(c => c.method === 'deleteMessage').map(c => c.message_id), [1, 2, 3]);
  assert.doesNotMatch(JSON.stringify(calls), /secret=hidden/);
});

test('/active preserves the original format choice deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { bot, calls, downloads, prompt } = await setup(t, { choiceMs: 2_000 });
  const done = bot.handle(request());
  await prompt('sendMessage');
  await tick(); // Let the choice timer start.
  t.mock.timers.tick(1_000);
  await bot.handle(request(7, '/active', 8));
  const refreshed = await prompt('sendMessage', 2);
  assert.match(refreshed.text, /Choose within 1 sec\./);
  t.mock.timers.tick(1_000);
  await tick();
  assert.equal(calls.at(-1).message_id, refreshed.message_id);
  assert.match(calls.at(-1).text, /expired/);
  assert.deepEqual(calls.at(-1).reply_markup.inline_keyboard, []);
  assert.deepEqual(downloads, []);
  await done;
});

test('Bilibili share text uses the two prompts and reports fragment progress in bytes', async t => {
  const report = t.mock.method(Status.prototype, 'report');
  const link = 'https://b23.tv/test';
  const title = '【音乐会】 ';
  let requested;
  const { bot, prompt, tap, uploads, root } = await setup(t, {
    async fetchSocial(url, path, { mode, maxBytes, onProgress }) {
      requested = { url: url.href, mode, maxBytes };
      onProgress(4000, null, undefined, '2/3');
      await writeFile(path, 'sample');
      return { filename: '音乐会.mp4', size: 6 };
    },
  });
  const update = request(7, title + link);
  update.message.entities = [{ type: 'url', offset: title.length, length: link.length }];
  const done = bot.handle(update);
  const first = await prompt('sendMessage');
  assert.match(first.text, /Bilibili/);
  assert.equal(requested, undefined);
  await tap(first, 0);
  const second = await prompt('editMessageText');
  assert.deepEqual(requested, { url: link, mode: 'video', maxBytes: MAX_BYTES });
  assert.deepEqual(report.mock.calls[0].arguments, ['Downloading video… (2/3)', 4000, null]);
  await tap(second, 1);
  await done;
  assert.equal(uploads[0].filename, '音乐会.mp4');
  assert.deepEqual(await readdir(root), []);
});

test('rejects other senders, misplaced buttons, wrong stages, duplicate taps and replay', async t => {
  const { bot, calls, downloads, uploads, prompt, tap } = await setup(t);
  const done = bot.handle(request());
  const first = await prompt('sendMessage');
  await tap(first, 0, 8);
  await tap(first, 0, 7, -101);
  await tap(first, 0, 7, -100, 2);
  await tap(first, first.reply_markup.inline_keyboard[0][0].callback_data.replace('video:', 'file:'));
  assert.equal(calls.filter(c => c.text.includes('expired')).length, 4);
  await Promise.all([tap(first, 1), tap(first, 0)]);
  const second = await prompt('editMessageText');
  await tap(first, 0);
  assert.match(calls.at(-1).text, /expired/);
  await Promise.all([tap(second, 1), tap(second, 0)]);
  await done;
  assert.deepEqual(downloads.map(d => d.mode), ['audio']);
  assert.deepEqual(uploads.map(u => u.method), ['sendAudio']);
  await tap(second, 0);
  assert.match(calls.at(-1).text, /expired/);
});

test('a queued post gets fresh format and delivery choices only after an active request finishes', async t => {
  const { bot, calls, downloads, uploads, root, prompt, tap } = await setup(t, { maxJobsPerUser: 2 });
  const deleted = id => calls.some(c => c.method === 'deleteMessage' && c.message_id === id);
  const first = bot.handle(request(7, link, 101));
  const format = await prompt('sendMessage');
  const second = bot.handle(request(7, link, 102));
  await tap(await prompt('sendMessage', 2), 0);
  const delivery = await prompt('editMessageText', 2);
  const queued = 'https://youtu.be/xyz789-_012?secret=hidden';
  await bot.handle(request(7, queued, 103));
  const notice = calls.at(-1);
  assert.match(notice.text, /queued/i);
  assert.equal(notice.reply_parameters.message_id, 103);
  assert.ok(!notice.reply_markup?.inline_keyboard.length);

  await tap(format, 1);
  const next = await prompt('editMessageText', format.message_id);
  assert.equal(calls.filter(c => c.method === 'sendMessage').length, 3);
  assert.deepEqual(downloads.map(d => d.mode), ['video', 'audio']);
  await tap(delivery, 0);
  await second;
  const promoted = await prompt('sendMessage', 4);
  assert.equal(promoted.reply_parameters.message_id, 103);
  assert.deepEqual(promoted.reply_markup.inline_keyboard[0].map(b => b.text), ['Video', 'Audio only']);
  assert.ok(deleted(notice.message_id));
  assert.equal(downloads.length, 2);
  await tap(promoted, 0);
  const thirdChoice = await prompt('editMessageText', promoted.message_id);
  await tap(thirdChoice, 0);
  await t.waitFor(() => assert.ok(deleted(promoted.message_id)));
  await tap(next, 0);
  await first;
  assert.ok(!deleted(101) && !deleted(102) && !deleted(103));
  assert.deepEqual(downloads.map(d => d.url), [link, link, queued]);
  assert.deepEqual(uploads.map(u => u.params.reply_parameters.message_id), [102, 103, 101]);
  assert.doesNotMatch(JSON.stringify(calls), /secret=hidden/);
  assert.deepEqual(await readdir(root), []);
});

test('an external rate limit ends the failed post and leaves the next queued post for its own choice', async t => {
  let attempts = 0;
  const { bot, calls, prompt, tap } = await setup(t, {
    async fetchSocial() {
      attempts++;
      throw new UserError('The platform is limiting requests. Please try again later.');
    },
  });
  const first = bot.handle(request(7, link, 101));
  const choice = await prompt('sendMessage');
  await bot.handle(request(7, link, 102));
  await tap(choice, 0);
  await first;
  const next = await prompt('sendMessage', 3);
  assert.equal(next.reply_parameters.message_id, 102);
  assert.equal(attempts, 1);
  assert.ok(calls.some(c => c.message_id === 1 && /limiting requests/.test(c.text)));
  assert.ok(!calls.some(c => c.method === 'deleteMessage' && c.message_id === 1));
});

test('unavailable audio and mismatched output never fall back to a video or document', async t => {
  for (const options of [
    { async fetchSocial(url, path) {
      await writeFile(path + '.partial', 'sample');
      throw new UserError('No audio available.');
    } },
    { async inspect() { return { kind: 'video', filename: 'clip.mp4' }; } },
  ]) {
    const { bot, calls, root, uploads, prompt, tap } = await setup(t, options);
    const done = bot.handle(request());
    await tap(await prompt('sendMessage'), 1);
    await done;
    assert.match(calls.at(-1).text, /audio/);
    assert.equal(calls.filter(c => c.reply_markup?.inline_keyboard.length).length, 1);
    assert.deepEqual(uploads, []);
    assert.deepEqual(await readdir(root), []);
  }
});

test('a profile link gets instructions instead of download choices', async t => {
  const { bot, calls, downloads } = await setup(t);
  await bot.handle(request(7, 'https://www.instagram.com/profile/'));
  assert.equal(calls.length, 1);
  assert.match(calls[0].text, /Instagram/);
  assert.equal(calls[0].reply_markup, undefined);
  assert.deepEqual(downloads, []);
});

test('a cancelled or expired first prompt leaves no files or active buttons', async t => {
  for (const cancel of [true, false]) {
    const { bot, calls, downloads, root, prompt, tap } = await setup(t, { choiceMs: cancel ? 2_000 : 30 });
    const done = bot.handle(request());
    const first = await prompt('sendMessage');
    if (cancel) await bot.handle(request(7, '/cancel'));
    await done;
    assert.match(calls.at(-1).text, cancel ? /cancelled/ : /expired/);
    assert.deepEqual(calls.at(-1).reply_markup.inline_keyboard, []);
    await tap(first, 0);
    assert.match(calls.at(-1).text, /expired/);
    assert.deepEqual(downloads, []);
    assert.deepEqual(await readdir(root), []);
  }
});

test('one user can choose while another is idle, and both queued and active jobs cancel', async t => {
  let started = 0;
  const { bot, calls, prompt, root, tap } = await setup(t, {
    async fetchSocial(url, path, { signal }) {
      started++;
      await writeFile(path + '.partial', 'sample');
      signal.throwIfAborted();
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  });
  const a = bot.handle(request(7));
  const first = await prompt('sendMessage');
  const b = bot.handle(request(8));
  await tap(await prompt('sendMessage', 2), 1, 8);
  await t.waitFor(() => assert.equal(started, 1));
  await tap(first, 0);
  await t.waitFor(() => assert.ok(calls.some(c => c.message_id === 1 && c.text.includes('slot'))));
  await bot.handle(request(7, '/cancel'));
  await a;
  assert.equal(bot.pool.free, 0);
  await bot.handle(request(8, '/cancel'));
  await b;
  assert.equal(started, 1);
  assert.equal(bot.pool.free, 1);
  assert.deepEqual(await readdir(root), []);
});
