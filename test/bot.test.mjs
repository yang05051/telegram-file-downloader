import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Bot, MAX_BYTES } from '../src/bot.mjs';
import { UserError } from '../src/errors.mjs';
import { TelegramError } from '../src/telegram.mjs';
import { clearStaleFiles, TransferPool } from '../src/transfers.mjs';

const link = 'https://example.org/music?private=123';
function request(id = 7, text = link, messageId = 81, chatId = -100) {
  return { message: {
    message_id: messageId, from: { id }, chat: { type: 'supergroup', id: chatId },
    message_thread_id: 5, is_topic_message: true, text,
  } };
}

async function setup(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'bot-jobs-'));
  const calls = [], uploads = [];
  const prompt = Promise.withResolvers();
  let statusId = 0;
  const api = {
    async call(method, params) {
      calls.push({ method, ...params });
      if (method === 'sendMessage') return { message_id: ++statusId };
      if (params.reply_markup?.inline_keyboard.length) prompt.resolve(params);
      return true;
    },
    async upload(file) {
      uploads.push(file);
      file.onProgress(file.size, file.size);
      return { message_id: 102 };
    },
  };
  const bot = new Bot({
    root, api, username: 'test_bot', choiceMs: 1000,
    async fetchFile(url, path, { onProgress, maxBytes }) {
      assert.equal(url.href, link);
      assert.equal(maxBytes, 2_000_000_000);
      await writeFile(path, 'sample');
      onProgress(6, null);
      return { filename: 'song.mp3', size: 6 };
    },
    async inspect() {
      return { kind: 'audio', filename: 'song.mp3', contentType: 'audio/mpeg' };
    },
    ...options,
  });
  t.after(async () => {
    await bot.stop();
    await rm(root, { recursive: true, force: true });
  });
  function promptFor(messageId) {
    return t.waitFor(() => {
      const choice = calls.find(c => c.message_id === messageId && c.reply_markup?.inline_keyboard.length);
      assert.ok(choice);
      return choice;
    }, { interval: 5, timeout: 1000 });
  }
  async function tap(index, { userId = 7, chatId = -100, messageId, choice } = {}) {
    choice ??= await prompt.promise;
    return bot.handle({ callback_query: {
      id: 'cb', data: choice.reply_markup.inline_keyboard[0][index].callback_data,
      from: { id: userId }, message: { chat: { id: chatId }, message_id: messageId ?? choice.message_id },
    } });
  }
  return { bot, root, api, calls, uploads, prompt: prompt.promise, promptFor, tap };
}

test('only the original sender, chat and status can select a delivery mode, exactly once', async t => {
  const { bot, calls, uploads, root, tap, prompt } = await setup(t);
  const done = bot.handle(request());
  const choice = await prompt;
  assert.deepEqual(choice.reply_markup.inline_keyboard[0].map(b => b.text), ['Send as file', 'Send as media']);
  assert.match(choice.text, /100%/);
  await tap(1, { userId: 8 });
  await tap(1, { chatId: -101 });
  await tap(1, { messageId: 1234 });
  assert.equal(uploads.length, 0);
  await Promise.all([tap(0), tap(1)]);
  await done;
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].method, 'sendDocument');
  assert.equal(uploads[0].params.disable_content_type_detection, true);
  assert.equal(uploads[0].params.chat_id, -100);
  assert.equal(uploads[0].params.message_thread_id, 5);
  assert.equal(uploads[0].params.reply_parameters.message_id, 81);
  assert.equal(calls.filter(c => c.method === 'sendMessage').length, 1);
  assert.equal(calls.filter(c => c.method === 'answerCallbackQuery').length, 5);
  assert.ok(calls.filter(c => c.method === 'editMessageText').every(c => c.message_id === choice.message_id));
  assert.ok(calls.some(c => c.text?.includes('Waiting for Telegram')));
  assert.deepEqual(calls.at(-1), { method: 'deleteMessage', chat_id: -100, message_id: choice.message_id });
  assert.doesNotMatch(JSON.stringify(calls), /private=123/);
  assert.deepEqual(await readdir(root), []);
});

test('the status stays visible at 100% until Telegram confirms delivery', async t => {
  const { bot, api, calls, tap } = await setup(t);
  const confirmation = Promise.withResolvers();
  api.upload = async file => {
    file.onProgress(file.size, file.size);
    return confirmation.promise;
  };
  const done = bot.handle(request());
  await tap(0);
  try {
    await t.waitFor(() => assert.ok(calls.some(c => c.text?.includes('Waiting for Telegram'))));
    assert.ok(!calls.some(c => c.method === 'deleteMessage'));
  } finally {
    confirmation.resolve({ message_id: 102 });
  }
  await done;
  assert.deepEqual(calls.filter(c => c.method === 'deleteMessage'), [
    { method: 'deleteMessage', chat_id: -100, message_id: 1 },
  ]);
});

test('files are cleared before status deletion and a failed deletion never resends media', async t => {
  const { bot, api, root, tap, calls, uploads } = await setup(t, {
    async prepare(media, { path }) {
      await writeFile(path + '.m4a', 'converted');
      return { path: path + '.m4a', size: 9, filename: 'song.m4a', field: 'audio', method: 'sendAudio' };
    },
  });
  const original = api.call;
  let filesAtDelete;
  api.call = async (method, params) => {
    if (method === 'deleteMessage') {
      filesAtDelete = await readdir(root);
      throw new Error('status unavailable');
    }
    return original(method, params);
  };
  api.upload = async file => {
    uploads.push(file);
    assert.equal(await readFile(file.path, 'utf8'), 'converted');
    assert.equal(file.method, 'sendAudio');
  };
  const done = bot.handle(request());
  await tap(1);
  await done;
  assert.deepEqual(filesAtDelete, []);
  assert.equal(uploads.length, 1);
  assert.match(calls.at(-1).text, /Uploading/);
});

test('explicit media rejection falls back to the original, ambiguous failure is never retried', async t => {
  for (const [error, expected] of [
    [new TelegramError(400, 'Bad Request: AUDIO_INVALID'), ['sendAudio', 'sendDocument']],
    [new Error('private=123'), ['sendAudio']],
    [new TelegramError(403, 'permission denied'), ['sendAudio']],
  ]) {
    const { bot, api, root, tap, calls } = await setup(t);
    const sent = [];
    api.upload = async file => {
      sent.push(file.method);
      if (sent.length === 1) throw error;
    };
    const done = bot.handle(request());
    await tap(1);
    await done;
    assert.deepEqual(sent, expected);
    if (expected.length === 2) {
      assert.equal(calls.at(-1).method, 'deleteMessage');
    } else {
      assert.ok(!calls.some(c => c.method === 'deleteMessage'));
      assert.match(calls.at(-1).text, /failed|could not send/);
    }
    assert.doesNotMatch(JSON.stringify(calls), /private=123/);
    assert.deepEqual(await readdir(root), []);
  }
});

test('abandoned prompts, cancellation and shutdown clear files and invalidate buttons', async t => {
  for (const action of ['timeout', 'cancel', 'shutdown']) {
    const { bot, root, tap, uploads, calls, prompt } = await setup(t, { choiceMs: action === 'timeout' ? 30 : 1000 });
    const done = bot.handle(request());
    await prompt;
    if (action === 'cancel') await bot.handle(request(7, '/cancel@test_bot'));
    if (action === 'shutdown') await bot.stop();
    await done;
    assert.ok(!calls.some(c => c.method === 'deleteMessage'));
    assert.match(calls.at(-1).text, /expired|cancelled|restarting/);
    assert.deepEqual(calls.at(-1).reply_markup.inline_keyboard, []);
    await tap(1);
    assert.equal(uploads.length, 0);
    assert.deepEqual(await readdir(root), []);
  }
});

test('removes partial downloads, reports safe errors and frees a slot', async t => {
  const { bot, root, calls } = await setup(t, {
    async fetchFile(url, path) {
      await writeFile(path, 'partial');
      throw new UserError('Too large');
    },
  });
  for (let i = 0; i < 2; i++) {
    await bot.handle(request());
    assert.equal(calls.at(-1).text, 'Too large');
    assert.deepEqual(await readdir(root), []);
  }
});

test('pending requests do not occupy transfer slots, but admission stays bounded', async t => {
  const { bot, root, prompt, calls } = await setup(t, { concurrency: 1, maxJobs: 2 });
  const a = bot.handle(request());
  await prompt;
  assert.equal(bot.pool.free, 1);
  await bot.handle(request());
  assert.match(calls.at(-1).text, /already/);
  const b = bot.handle(request(8));
  await bot.handle(request(9));
  assert.match(calls.at(-1).text, /busy/);
  await bot.stop();
  await Promise.all([a, b]);
  assert.deepEqual(await readdir(root), []);
});

test('per-user limits span chats and the global limit counts every request', async t => {
  const { bot, calls, root } = await setup(t, { maxJobsPerUser: 2, maxJobs: 3 });
  const first = bot.handle(request());
  const second = bot.handle(request(7, link, 82, -101));
  await bot.handle(request(7, link, 83, -102));
  assert.match(calls.at(-1).text, /2 active requests/);
  const other = bot.handle(request(8, link, 84));
  await bot.handle(request(9, link, 85));
  assert.match(calls.at(-1).text, /busy/);

  await bot.handle(request(7, '/cancel'));
  await first;
  assert.ok(calls.some(c => c.chat_id === -100 && c.message_id === 1 && /cancelled/.test(c.text)));
  const replacement = bot.handle(request(7, link, 86));
  await bot.handle(request(9, link, 87));
  assert.match(calls.at(-1).text, /busy/);
  await bot.stop();
  await Promise.all([second, other, replacement]);
  assert.equal(calls.filter(c => /restarting/.test(c.text)).length, 3);
  assert.deepEqual(await readdir(root), []);
});

test('one user can finish two requests out of order with independent buttons and files', async t => {
  const { bot, calls, uploads, root, tap, promptFor } = await setup(t, { maxJobsPerUser: 2 });
  const first = bot.handle(request());
  const second = bot.handle(request(7, link, 82));
  const [a, b] = await Promise.all([promptFor(1), promptFor(2)]);
  await tap(0, { choice: b, userId: 8 });
  await tap(0, { choice: b, chatId: -101 });
  await tap(0, { choice: b, messageId: a.message_id });
  assert.equal(calls.filter(c => /expired/.test(c.text)).length, 3);
  await tap(0, { choice: b });
  await second;
  assert.equal(uploads[0].params.reply_parameters.message_id, 82);
  assert.equal((await readdir(root)).length, 1);
  await tap(0, { choice: a });
  await first;
  assert.deepEqual(uploads.map(u => u.params.reply_parameters.message_id), [82, 81]);
  assert.deepEqual(await readdir(root), []);
});

test('/cancel disambiguates by the original link or bot status and ignores stale replies', async t => {
  for (const replyTo of [82, 2]) {
    const { bot, calls, tap, uploads, promptFor } = await setup(t, { maxJobsPerUser: 2 });
    const first = bot.handle(request());
    const second = bot.handle(request(7, link, 82));
    const [choice] = await Promise.all([promptFor(1), promptFor(2)]);
    await bot.handle(request(7, '/cancel'));
    assert.match(calls.at(-1).text, /reply/i);
    const foreign = request(8, '/cancel', 84);
    foreign.message.reply_to_message = { message_id: replyTo };
    await bot.handle(foreign);
    assert.match(calls.at(-1).text, /no active request/);
    const cancel = request(7, '/cancel', 83);
    cancel.message.reply_to_message = { message_id: replyTo };
    await bot.handle(cancel);
    await second;
    assert.equal(calls.at(-1).message_id, 2);
    assert.match(calls.at(-1).text, /cancelled/);
    await bot.handle(cancel);
    assert.match(calls.at(-1).text, /no active request/);
    await tap(0, { choice });
    await first;
    assert.deepEqual(uploads.map(u => u.params.reply_parameters.message_id), [81]);
  }
});

test('queued transfers can be cancelled and the next request gets its slot', async () => {
  const pool = new TransferPool(1);
  const controller = new AbortController();
  const hold = Promise.withResolvers();
  const signal = new AbortController().signal;
  const first = pool.run(signal, () => hold.promise);
  const second = pool.run(controller.signal, () => assert.fail('cancelled job ran'));
  const third = pool.run(signal, () => 3);
  controller.abort();
  await assert.rejects(second, { name: 'AbortError' });
  hold.resolve();
  await first;
  assert.equal(await third, 3);
  assert.equal(pool.free, 1);
});

test('startup cleanup is limited to managed work directories', async t => {
  const { root } = await setup(t);
  await mkdir(join(root, 'job-Ab12xY'));
  await mkdir(join(root, 'personal'));
  await writeFile(join(root, 'job-abcdef'), 'regular file');
  await clearStaleFiles(root);
  assert.deepEqual((await readdir(root)).sort(), ['job-abcdef', 'personal']);
  assert.equal(MAX_BYTES, 2_000_000_000);
});

test('startup cleanup refuses a redirected staging directory', async t => {
  const { root } = await setup(t);
  const redirected = join(root, 'redirected');
  await symlink(root, redirected, 'dir');
  await mkdir(join(root, 'job-Ab12xY'));
  await assert.rejects(clearStaleFiles(redirected), /private staging/);
  assert.ok((await readdir(root)).includes('job-Ab12xY'));
});
