import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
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

function cancelReply(id, replyId, user = 7, chat = -100, topic = 5) {
  const update = request(user, '/cancel@test_bot', id, chat);
  update.message.message_thread_id = topic;
  update.message.reply_to_message = { message_id: replyId };
  return update;
}

async function setup(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'bot-jobs-'));
  const calls = [], uploads = [];
  const prompt = Promise.withResolvers();
  let statusId = 0;
  const api = {
    async call(method, params) {
      if (method === 'sendMessage') {
        calls.push({ method, ...params, message_id: ++statusId });
        return { message_id: statusId };
      }
      calls.push({ method, ...params });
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
  function messagesFor(linkId) {
    return calls.filter(c => c.method === 'sendMessage' && c.reply_parameters.message_id === linkId);
  }
  async function promotedPrompt(linkId) {
    const [notice, status] = await t.waitFor(() => {
      const messages = messagesFor(linkId);
      assert.equal(messages.length, 2);
      return messages;
    }, { interval: 5, timeout: 1000 });
    assert.match(notice.text, /queued/i);
    assert.equal(status.chat_id, notice.chat_id);
    assert.equal(status.message_thread_id, notice.message_thread_id);
    const choice = await promptFor(status.message_id);
    assert.ok(calls.some(c => c.method === 'deleteMessage' && c.message_id === notice.message_id));
    return choice;
  }
  async function tap(index, { userId = 7, chatId = -100, messageId, choice } = {}) {
    choice ??= await prompt.promise;
    return bot.handle({ callback_query: {
      id: 'cb', data: choice.reply_markup.inline_keyboard[0][index].callback_data,
      from: { id: userId }, message: { chat: { id: chatId }, message_id: messageId ?? choice.message_id },
    } });
  }
  return { bot, root, api, calls, uploads, prompt: prompt.promise, promptFor, messagesFor, promotedPrompt, tap };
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

test('waiting requests use no files or transfer slots and respect both queue limits', async t => {
  const { bot, root, calls, prompt, messagesFor } = await setup(t, {
    concurrency: 1, maxJobs: 1, maxQueuedPerUser: 1, maxQueued: 2,
  });
  const first = bot.handle(request());
  await prompt;
  await bot.handle(request(7, link, 82));
  await bot.handle(request(7, link, 83, -101)); // Per-user cap spans chats.
  await bot.handle(request(8, link, 84));
  await bot.handle(request(9, link, 85)); // Global queue is full.
  for (const id of [82, 84]) assert.match(messagesFor(id)[0].text, /queued/i);
  for (const id of [83, 85]) assert.match(messagesFor(id)[0].text, /full|already|limit/i);
  assert.equal(bot.pool.free, 1);
  assert.equal((await readdir(root)).length, 1);

  await bot.handle(cancelReply(86, 82));
  await bot.handle(request(7, link, 87));
  assert.match(messagesFor(87)[0].text, /queued/i);
  await bot.stop();
  await first;
  assert.equal(calls.filter(c => /restarting/.test(c.text)).length, 1);
  assert.deepEqual(await readdir(root), []);
});

test('global slots go to the oldest eligible user, skipping a user already at capacity in another chat', async t => {
  const { bot, calls, promptFor, messagesFor, promotedPrompt } = await setup(t, { maxJobs: 2 });
  const first = bot.handle(request());
  const second = bot.handle(request(8, link, 82));
  await Promise.all([promptFor(1), promptFor(2)]);
  await bot.handle(request(7, link, 83, -101));
  await bot.handle(request(9, link, 84));
  await bot.handle(request(10, link, 85));
  await bot.handle(request(8, '/cancel', 86));
  await second;
  await promotedPrompt(84);
  assert.equal(messagesFor(83).length, 1);
  assert.equal(messagesFor(85).length, 1);

  await bot.handle(request(7, '/cancel', 87));
  await first;
  const choice = await promotedPrompt(83);
  assert.equal(choice.chat_id, -101);
  assert.equal(messagesFor(85).length, 1);
  await bot.stop();
  assert.equal(calls.filter(c => /restarting/.test(c.text)).length, 2);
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

test('/active moves only the sender’s tasks in this chat and topic, oldest first, once per concurrent batch', async t => {
  const { bot, calls, messagesFor, promptFor } = await setup(t, { maxJobsPerUser: 4 });
  const otherTopic = request(7, link, 85);
  otherTopic.message.message_thread_id = 6;
  const jobs = [request(), request(8, link, 82), request(7, link, 83), request(7, link, 84, -101), otherTopic]
    .map(update => bot.handle(update));
  await Promise.all([1, 2, 3, 4, 5].map(promptFor));
  const before = calls.length;
  await bot.handle(request(7, '/active@another_bot', 86));
  assert.equal(calls.length, before);
  await Promise.all([bot.handle(request(7, '/active@test_bot', 87)), bot.handle(request(7, '/active', 88))]);
  assert.deepEqual(calls.slice(before).map(c => [c.method, c.message_id, c.reply_parameters?.message_id]), [
    ['deleteMessage', 1, undefined], ['sendMessage', 6, 81],
    ['deleteMessage', 3, undefined], ['sendMessage', 7, 83],
  ]);
  for (const id of [81, 83]) {
    const [original, replacement] = messagesFor(id);
    assert.equal(replacement.chat_id, -100);
    assert.equal(replacement.message_thread_id, 5);
    assert.deepEqual(replacement.reply_parameters, original.reply_parameters);
  }
  await bot.handle(cancelReply(89, 1));
  assert.match(messagesFor(89)[0].text, /no active or queued request/i);
  await bot.handle(cancelReply(90, 6));
  await bot.handle(cancelReply(91, 83));
  await Promise.all([jobs[0], jobs[2]]);
  await bot.handle(request(7, '/active', 92));
  assert.equal(messagesFor(92)[0].text, 'You have no active tasks here.');
  await bot.stop();
  await Promise.all(jobs);
});

test('/active refreshes throttled download progress and transfer-slot waits without restarting either job', async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let downloads = 0;
  const { bot, calls, messagesFor, promptFor } = await setup(t, {
    maxJobsPerUser: 2, concurrency: 1,
    async fetchFile(url, path, { onProgress }) {
      downloads++;
      onProgress(3, 6);
      started.resolve();
      await release.promise;
      return { size: 6 };
    },
  });
  const first = bot.handle(request());
  await started.promise;
  const second = bot.handle(request(7, link, 82));
  await tick();
  try {
    await bot.handle(request(7, '/active', 83));
    assert.match(messagesFor(81)[1].text, /Downloading.*50%/s);
    assert.match(messagesFor(82)[1].text, /Waiting for a transfer slot/);
    assert.equal(downloads, 1);
  } finally {
    release.resolve();
  }
  await Promise.all([promptFor(3), promptFor(4)]);
  assert.equal(downloads, 2);
  assert.ok(calls.filter(c => c.method === 'editMessageText').every(c => [3, 4].includes(c.message_id)));
  await bot.stop();
  await Promise.all([first, second]);
});

test('/active handles the download finishing during deletion and follows the upload through confirmation', async t => {
  const started = Promise.withResolvers();
  const download = Promise.withResolvers();
  const confirmation = Promise.withResolvers();
  const { bot, api, calls, messagesFor, tap, uploads } = await setup(t, {
    choiceMs: 300_000,
    async fetchFile() {
      started.resolve();
      return download.promise;
    },
  });
  const original = api.call;
  api.call = async (method, params) => {
    if (method === 'deleteMessage' && params.message_id === 1) {
      download.resolve({ size: 6 });
      await tick(); // The delivery prompt is now queued behind the refresh.
    }
    return original(method, params);
  };
  api.upload = async file => {
    uploads.push(file);
    file.onProgress(file.size, file.size);
    return confirmation.promise;
  };
  const done = bot.handle(request());
  await started.promise;
  try {
    await bot.handle(request(7, '/active', 82));
    const delivery = messagesFor(81)[1];
    assert.match(delivery.text, /Choose within 5 min\./);
    await tap(0, { choice: delivery });
    await t.waitFor(() => assert.ok(calls.some(c => /Waiting for Telegram/.test(c.text))));
    await bot.handle(request(7, '/active', 83));
    assert.match(messagesFor(81)[2].text, /100%.*Waiting for Telegram/s);
  } finally {
    confirmation.resolve();
  }
  await done;
  assert.equal(uploads.length, 1);
  assert.deepEqual(calls.filter(c => c.method === 'deleteMessage').map(c => c.message_id), [1, 2, 3]);
});

test('/active keeps the original prompt when deletion is denied and recovers a failed resend', async t => {
  const { bot, api, calls, messagesFor, prompt, tap, uploads } = await setup(t);
  const done = bot.handle(request());
  const choice = await prompt;
  const original = api.call;
  api.call = async (method, params) => {
    if (method === 'deleteMessage') throw new TelegramError(403, 'denied');
    return original(method, params);
  };
  await bot.handle(request(7, '/active', 82));
  assert.equal(messagesFor(81).length, 1);
  api.call = async (method, params) => {
    if (method === 'sendMessage' && params.reply_parameters.message_id === 81) throw new Error('offline');
    return original(method, params);
  };
  await bot.handle(request(7, '/active', 83));
  assert.match(messagesFor(83)[0].text, /try \/active/i);
  await tap(0, { choice });
  assert.match(calls.at(-1).text, /expired/);
  api.call = original;
  await bot.handle(request(7, '/active', 84));
  assert.deepEqual(calls.filter(c => c.method === 'deleteMessage').map(c => c.message_id), [choice.message_id]);
  await tap(0, { choice: messagesFor(81)[1] });
  await done;
  assert.equal(uploads.length, 1);
});

test('cancelling during /active deletion leaves only the cancellation, with no stale buttons', async t => {
  const { bot, api, messagesFor, prompt } = await setup(t);
  const done = bot.handle(request());
  await prompt;
  const deleting = Promise.withResolvers();
  const release = Promise.withResolvers();
  const original = api.call;
  api.call = async (method, params) => {
    if (method === 'deleteMessage') {
      deleting.resolve();
      await release.promise;
    }
    return original(method, params);
  };
  const refresh = bot.handle(request(7, '/active', 82));
  await deleting.promise;
  await bot.handle(request(7, '/cancel', 83));
  release.resolve();
  await Promise.all([refresh, done]);
  const messages = messagesFor(81);
  assert.equal(messages.length, 2);
  assert.equal(messages[1].text, 'Request cancelled.');
  assert.equal(messages[1].reply_markup, undefined);
});

test('successful delivery advances the queue in order and keeps the original chat, topic and link', async t => {
  const { bot, calls, uploads, tap, prompt, messagesFor, promotedPrompt } = await setup(t);
  const first = bot.handle(request());
  const choice = await prompt;
  const queued = request(7, link, 82);
  queued.message.message_thread_id = 6;
  await bot.handle(queued);
  await bot.handle(request(7, link, 83));
  assert.equal(messagesFor(82)[0].message_thread_id, 6);
  await tap(0, { choice });
  await first;
  const second = await promotedPrompt(82);
  assert.equal(messagesFor(83).length, 1);
  await tap(0, { choice: second, userId: 8 });
  assert.match(calls.at(-1).text, /expired/);
  await tap(0, { choice: second });
  const third = await promotedPrompt(83);
  await tap(0, { choice: third });
  await t.waitFor(() => assert.ok(calls.some(c => c.method === 'deleteMessage' && c.message_id === third.message_id)));
  assert.deepEqual(uploads.map(u => [u.params.reply_parameters.message_id, u.params.message_thread_id]),
    [[81, 5], [82, 6], [83, 5]]);
  assert.doesNotMatch(JSON.stringify(calls), /private=123/);
});

test('expiring a delivery prompt frees the slot without retrying the expired request', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { bot, calls, prompt, tap, uploads, promotedPrompt } = await setup(t, { choiceMs: 300_000 });
  const first = bot.handle(request());
  const choice = await prompt;
  await tick();
  t.mock.timers.tick(270_000);
  await bot.handle(request(7, link, 82));
  t.mock.timers.tick(30_000);
  await first;
  t.mock.timers.reset();
  const second = await promotedPrompt(82);
  assert.ok(calls.some(c => c.message_id === choice.message_id && /expired/i.test(c.text)));
  await tap(0, { choice });
  assert.match(calls.at(-1).text, /expired/);
  assert.deepEqual(uploads, []);
  await tap(0, { choice: second });
  await t.waitFor(() => assert.equal(uploads.length, 1));
  assert.equal(uploads[0].params.reply_parameters.message_id, 82);
});

test('a Telegram rate limit keeps the error visible and advances to the next link without retrying the upload', async t => {
  const { bot, api, calls, prompt, tap, promotedPrompt, messagesFor } = await setup(t);
  const sent = [];
  api.upload = async file => {
    sent.push(file.params.reply_parameters.message_id);
    throw new TelegramError(429, 'Too many requests', 60);
  };
  const first = bot.handle(request());
  const choice = await prompt;
  await bot.handle(request(7, link, 82));
  await tap(0, { choice });
  await first;
  await promotedPrompt(82);
  assert.ok(calls.some(c => c.message_id === choice.message_id && /Telegram is busy/.test(c.text)));
  assert.ok(!calls.some(c => c.method === 'deleteMessage' && c.message_id === choice.message_id));
  assert.equal(messagesFor(81).length, 1);
  assert.deepEqual(sent, [81]);
});

test('/cancel accepts a queued link or notice only from its sender in the original chat and topic', async t => {
  const { bot, calls, prompt, tap, messagesFor, promotedPrompt } = await setup(t);
  const first = bot.handle(request());
  const choice = await prompt;
  for (const id of [82, 83, 84]) await bot.handle(request(7, link, id));
  const notice = messagesFor(82)[0];
  await bot.handle(request(7, '/cancel', 85));
  assert.match(calls.at(-1).text, /reply/i);
  for (const args of [[86, notice.message_id, 8], [87, 82, 7, -101], [88, 82, 7, -100, 6]]) {
    await bot.handle(cancelReply(...args));
    assert.match(calls.at(-1).text, /no .*request/i);
  }
  await bot.handle(cancelReply(89, notice.message_id));
  await bot.handle(cancelReply(90, 83));
  for (const id of [82, 83]) {
    const [original] = messagesFor(id);
    assert.ok(calls.some(c => c.method === 'editMessageText' && c.message_id === original.message_id &&
      /cancelled/i.test(c.text)));
  }
  await tap(0, { choice });
  await first;
  await promotedPrompt(84);
  assert.equal(messagesFor(82).length, 1);
  assert.equal(messagesFor(83).length, 1);
});

test('bare /cancel counts only the active and waiting requests in the current topic', async t => {
  const { bot, calls, prompt, messagesFor } = await setup(t);
  const first = bot.handle(request());
  await prompt;
  const queued = request(7, link, 82);
  queued.message.message_thread_id = 6;
  await bot.handle(queued);
  // Telegram can supply the topic root as the implicit reply for a bare command.
  await bot.handle(cancelReply(83, 6, 7, -100, 6));
  assert.ok(calls.some(c => c.message_id === messagesFor(82)[0].message_id && /cancelled/i.test(c.text)));
  await bot.handle(request(7, '/cancel', 84));
  await first;
  assert.ok(calls.some(c => c.message_id === 1 && /cancelled/i.test(c.text)));
  assert.equal(messagesFor(82).length, 1);
});

test('/cancel_all stops only the sender’s requests in this chat and topic, even as a reply', async t => {
  const { bot, calls, messagesFor, promptFor, promotedPrompt, tap, uploads } = await setup(t, {
    maxJobs: 3, maxJobsPerUser: 2,
  });
  const first = bot.handle(request());
  const second = bot.handle(request(7, link, 82));
  const other = bot.handle(request(8, link, 83));
  const [choice, , otherChoice] = await Promise.all([1, 2, 3].map(promptFor));
  await bot.handle(request(7, link, 84));
  const otherTopic = request(7, link, 85);
  otherTopic.message.message_thread_id = 6;
  await bot.handle(otherTopic);
  await bot.handle(request(7, link, 86, -101));

  const before = calls.length;
  await bot.handle(request(7, '/cancel_all@another_bot', 87));
  assert.equal(calls.length, before);
  const all = request(7, '/cancel_all@test_bot', 88);
  all.message.reply_to_message = { message_id: 84 };
  await Promise.all([bot.handle(all), bot.handle(request(7, '/cancel_all', 89)), first, second]);
  assert.match(messagesFor(89)[0].text, /no active or queued request here/i);
  assert.deepEqual(calls.filter(c => c.text === 'Request cancelled.').map(c => c.message_id).sort(), [1, 2, 4]);
  await tap(0, { choice });
  assert.match(calls.find(c => c.method === 'answerCallbackQuery').text, /expired/i);
  await Promise.all([promotedPrompt(85), promotedPrompt(86)]);
  await tap(0, { choice: otherChoice, userId: 8 });
  await other;
  assert.deepEqual(uploads.map(u => u.params.reply_parameters.message_id), [83]);
});

test('/cancel_all aborts a download and another request waiting for a transfer slot', async t => {
  const started = Promise.withResolvers();
  let downloads = 0;
  const { bot, root, calls } = await setup(t, {
    concurrency: 1, maxJobsPerUser: 2,
    async fetchFile(url, path, { signal }) {
      downloads++;
      started.resolve(signal);
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      signal.throwIfAborted();
    },
  });
  const first = bot.handle(request());
  const signal = await started.promise;
  const second = bot.handle(request(7, link, 82));
  await t.waitFor(async () => assert.equal((await readdir(root)).length, 2));
  await bot.handle(request(7, '/cancel_all@test_bot', 83));
  assert.ok(signal.aborted);
  await Promise.all([first, second]);
  assert.equal(downloads, 1);
  assert.equal(calls.filter(c => c.text === 'Request cancelled.').length, 2);
  assert.equal(bot.pool.free, 1);
  assert.deepEqual(await readdir(root), []);
});

test('queue expiration, full-queue warnings and invalid commands remain in the chat history', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { bot, calls, prompt, messagesFor } = await setup(t, {
    maxQueued: 1, queueMs: 60_000, choiceMs: 600_000,
  });
  const first = bot.handle(request());
  await prompt;
  await bot.handle(request(7, link, 82));
  await bot.handle(request(7, link, 83));
  await bot.handle(request(7, '/cancel', 84));
  await bot.handle(request(8, '/cancel', 85));
  assert.match(messagesFor(83)[0].text, /full|limit/i);
  assert.match(messagesFor(84)[0].text, /reply/i);
  assert.match(messagesFor(85)[0].text, /no .*request/i);
  t.mock.timers.tick(360_000);
  await tick();
  await bot.handle(request(7, '/cancel', 86));
  await first;
  assert.ok(calls.some(c => c.message_id === messagesFor(82)[0].message_id && /expired/i.test(c.text)));
  assert.equal(messagesFor(82).length, 1);
  assert.ok(!calls.some(c => c.method === 'deleteMessage'));
});

test('/cancel disambiguates by the original link or bot status and ignores stale replies', async t => {
  for (const replyTo of [82, 2]) {
    const { bot, calls, tap, uploads, promptFor } = await setup(t, { maxJobsPerUser: 2 });
    const first = bot.handle(request());
    const second = bot.handle(request(7, link, 82));
    const [choice] = await Promise.all([promptFor(1), promptFor(2)]);
    await bot.handle(request(7, '/cancel', 83));
    assert.match(calls.at(-1).text, /reply/i);
    await bot.handle(cancelReply(84, replyTo, 8));
    assert.match(calls.at(-1).text, /no .*request/i);
    await bot.handle(cancelReply(85, replyTo, 7, -100, 6));
    assert.match(calls.at(-1).text, /no .*request/i);
    await bot.handle(cancelReply(86, replyTo));
    await second;
    assert.equal(calls.at(-1).message_id, 2);
    assert.match(calls.at(-1).text, /cancelled/);
    await bot.handle(cancelReply(87, replyTo));
    assert.match(calls.at(-1).text, /no .*request/i);
    await tap(0, { choice });
    await first;
    assert.deepEqual(uploads.map(u => u.params.reply_parameters.message_id), [81]);
  }
});

test('back-to-back /cancel commands stop each request once without freeing slots early', async t => {
  const { bot, calls, messagesFor, promptFor, promotedPrompt } = await setup(t, { maxJobsPerUser: 2 });
  const first = bot.handle(request());
  const second = bot.handle(request(7, link, 82));
  await Promise.all([promptFor(1), promptFor(2)]);

  // One polling batch can dispatch all four updates before either job unwinds.
  await Promise.all([
    bot.handle(cancelReply(83, 81)),
    bot.handle(request(7, '/cancel', 84)),
    bot.handle(request(7, '/cancel', 85)),
    bot.handle(request(7, link, 86)),
  ]);
  assert.deepEqual(messagesFor(84), []);
  assert.match(messagesFor(85)[0].text, /no active or queued request here/i);
  assert.match(messagesFor(86)[0].text, /queued/i);
  await Promise.all([first, second]);
  assert.deepEqual(calls.filter(c => c.text === 'Request cancelled.').map(c => c.message_id).sort(), [1, 2]);
  await promotedPrompt(86);
});

for (const outcome of ['cancellation', 'expiry', 'failure', 'success']) {
  test(`/cancel ignores a request while Telegram finalizes its status after ${outcome}`, async t => {
    if (outcome === 'expiry') t.mock.timers.enable({ apis: ['setTimeout'] });
    const { bot, api, calls, prompt, tap, messagesFor } = await setup(t, { maxJobsPerUser: 2 });
    const first = bot.handle(request());
    const choice = await prompt;
    await tick(); // Let the delivery choice timer start.

    const pending = Promise.withResolvers();
    const release = Promise.withResolvers();
    const original = api.call;
    api.call = async (method, params) => {
      if (params.message_id === choice.message_id &&
          (method === 'deleteMessage' || /cancelled|expired|could not send/i.test(params.text))) {
        pending.resolve();
        await release.promise;
      }
      return original(method, params);
    };
    try {
      if (outcome === 'cancellation') await bot.handle(cancelReply(82, 81));
      else if (outcome === 'expiry') t.mock.timers.tick(bot.choiceMs);
      else {
        if (outcome === 'failure') api.upload = async () => { throw new TelegramError(403, 'denied'); };
        await tap(0);
      }
      await pending.promise;
      const second = bot.handle(request(7, link, 83));
      await bot.handle(cancelReply(84, choice.message_id));
      assert.match(messagesFor(84)[0]?.text, /no active or queued request for that message/i);
      await bot.handle(request(7, '/cancel', 85));
      assert.deepEqual(messagesFor(85), []);
      await second;
      assert.equal(calls.at(-1).message_id, messagesFor(83)[0].message_id);
      assert.equal(calls.at(-1).text, 'Request cancelled.');
    } finally {
      release.resolve();
      await first;
    }
  });
}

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
