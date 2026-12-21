import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { Bot } from '../src/bot.mjs';

const chat = { type: 'supergroup', id: -1001234567890 };
const social = 'https://youtu.be/abc123-_456';

async function setup(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'queue-test-'));
  const sent = [], downloads = [], uploads = [], visible = new Map();
  const api = {
    async call(method, params) {
      if (method === 'sendMessage') {
        const message = { ...params, message_id: sent.length + 101 };
        sent.push(message);
        await api.onSend?.(message);
        visible.set(message.message_id, message);
        return message;
      }
      if (method === 'editMessageText') {
        await api.onEdit?.(params);
        visible.set(params.message_id, params);
      }
      if (method === 'deleteMessage') {
        if (api.denyDeletes) throw new Error('Deletion denied');
        visible.delete(params.message_id);
      }
      if (method === 'answerCallbackQuery') api.answer = params.text;
      return true;
    },
    async upload(file) { uploads.push(file.params); },
  };
  let bot;
  async function restart(downtime = 0) {
    await bot?.stop();
    if (downtime) t.mock.timers.tick(downtime);
    bot = new Bot({
      root, api, queuePath: join(root, 'queue.sqlite'), choiceMs: 2_000,
      async fetchFile(url) { downloads.push(url.href); return { size: 6 }; },
      async inspect() { return { kind: 'audio', filename: 'song.mp3' }; },
      ...options,
    });
    await bot.resume();
  }
  t.after(async () => {
    await bot.stop();
    await rm(root, { recursive: true, force: true });
  });
  const send = (message_id, text = social, replyId) => bot.handle({ message: {
    message_id, text, chat, from: { id: 7 }, message_thread_id: 5, is_topic_message: true,
    ...(replyId !== undefined && { reply_to_message: { message_id: replyId } }),
  } });
  const tap = (message, id = 7) => bot.handle({ callback_query: {
    id: 'click', from: { id }, message: { chat, message_id: message.message_id },
    data: message.reply_markup.inline_keyboard[0][0].callback_data,
  } });
  const promptFor = replyId => t.waitFor(() => {
    const status = sent.findLast(m => m.reply_parameters.message_id === replyId);
    const prompt = visible.get(status?.message_id);
    assert.ok(prompt?.reply_markup?.inline_keyboard.length);
    return prompt;
  }, { interval: 5, timeout: 1_000 });

  await restart();
  const first = send(81);
  await tick();
  await promptFor(81);
  return { api, sent, downloads, uploads, visible, send, tap, promptFor, restart, first };
}

test('bare /cancel stops a single new request after a clean restart', async t => {
  const { sent, visible, send, promptFor, restart, first } = await setup(t);
  await restart();
  await first;
  const next = send(82);
  const prompt = await promptFor(82);
  await send(83, '/cancel');
  await next;
  assert.equal(sent.length, 2);
  assert.match(visible.get(prompt.message_id).text, /cancelled/i);
});

for (const target of ['active', 'queued']) {
  test(`bare /cancel ignores the ${target} request while its cancellation edit is pending`, async t => {
    const { api, sent, visible, send, first } = await setup(t);
    await send(82);
    const [active, queued] = sent;
    await send(83, '/cancel');
    assert.match(sent.at(-1).text, /reply to/i); // Both requests are still live.

    const [stop, remaining] = target === 'active' ? [active, queued] : [queued, active];
    const editing = Promise.withResolvers();
    const hold = Promise.withResolvers();
    api.onEdit = message => {
      if (message.message_id !== stop.message_id) return;
      editing.resolve();
      return hold.promise;
    };
    const pending = send(84, '/cancel', stop.message_id);
    try {
      await editing.promise;
      await send(85, '/cancel');
      if (remaining === active) await first;
      assert.match(visible.get(remaining.message_id).text, /cancelled/i);
    } finally {
      hold.resolve();
      await Promise.all([pending, first]);
    }
    assert.match(visible.get(stop.message_id).text, /cancelled/i);
    assert.equal(sent.length, 3); // No second warning or promoted prompt.
  });
}

test('after /active, queued links start in order as cancellation and delivery free slots', async t => {
  const { sent, downloads, uploads, visible, send, tap, promptFor, first } = await setup(t);
  const link = 'https://example.org/song.mp3';
  await send(82, link);
  await send(83);
  const [original, direct, post] = sent;

  await send(84, '/active');
  const refreshed = await promptFor(81);
  assert.ok(!visible.has(original.message_id));
  assert.match(visible.get(direct.message_id).text, /queued/i);
  assert.match(visible.get(post.message_id).text, /queued/i);
  assert.deepEqual(downloads, []);

  await send(85, '/cancel', refreshed.message_id);
  await first;
  assert.match(visible.get(refreshed.message_id).text, /cancelled/i);
  const delivery = await promptFor(82);
  assert.ok(!visible.has(direct.message_id));
  assert.match(visible.get(post.message_id).text, /queued/i);

  await tap(delivery);
  const format = await promptFor(83);
  assert.match(format.text, /YouTube/);
  assert.ok(!visible.has(post.message_id));
  assert.ok(!visible.has(delivery.message_id));
  assert.deepEqual(downloads, [link]);
  assert.deepEqual(uploads.map(file => file.reply_parameters.message_id), [82]);
  assert.deepEqual(sent.map(m => m.reply_parameters.message_id), [81, 82, 83, 81, 82, 83]);
});

test('a free slot admits the next queued link while /active is still refreshing another task', async t => {
  const { api, sent, visible, send, tap, promptFor } = await setup(t, { maxJobs: 2, maxJobsPerUser: 2 });
  const second = send(82, 'https://example.org/song.mp3');
  const delivery = await promptFor(82);
  await send(83);
  const [original, , queued] = sent;
  assert.match(queued.text, /queued/i);

  const posting = Promise.withResolvers();
  const release = Promise.withResolvers();
  api.onSend = message => {
    if (message.reply_parameters.message_id === 81) {
      posting.resolve();
      return release.promise;
    }
  };
  const refresh = send(84, '/active');
  try {
    await posting.promise;
    await tap(delivery);
    await second;
    await promptFor(83);
    assert.ok(!visible.has(queued.message_id));
  } finally {
    release.resolve();
    await refresh;
  }
  assert.ok(!visible.has(original.message_id));
  assert.ok(!visible.has(delivery.message_id));
  assert.deepEqual(sent.map(m => m.reply_parameters.message_id), [81, 82, 83, 81, 83]);
  assert.equal(visible.size, 2);
});

test('restarting restores waiting links, their destinations and cancellation targets exactly once', async t => {
  const { api, sent, downloads, uploads, visible, send, tap, promptFor, restart, first } = await setup(t);
  const link = 'https://example.org/song.mp3?private=123';
  await send(82, link);
  await send(83);
  await send(84);
  const [, direct, post, cancelled] = sent;
  for (const notice of [direct, post, cancelled]) assert.match(notice.text, /queued/i);
  assert.deepEqual(downloads, []);

  await restart();
  await first;
  const delivery = await promptFor(82);
  // A polling update can be redelivered before the bot confirms the offset.
  await send(82, link);
  await send(83);
  assert.deepEqual(downloads, [link]);
  assert.ok(!visible.has(direct.message_id));
  assert.ok(visible.has(post.message_id));
  await send(85, '/cancel', cancelled.message_id);
  assert.match(visible.get(cancelled.message_id).text, /cancelled/i);
  await tap(delivery, 8);
  assert.match(api.answer, /expired|another user/i);
  await tap(delivery);
  const format = await promptFor(83);
  assert.match(format.text, /YouTube/);
  assert.equal(format.chat_id, chat.id);
  assert.equal(format.message_thread_id, 5);
  assert.ok(!visible.has(post.message_id));
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].chat_id, chat.id);
  assert.equal(uploads[0].message_thread_id, 5);
  assert.equal(uploads[0].reply_parameters.message_id, 82);
  assert.doesNotMatch(JSON.stringify(sent), /private=123/);

  await restart();
  await tick();
  // Neither the completed download, the interrupted prompt nor the cancelled link should replay.
  assert.deepEqual(sent.map(m => m.reply_parameters.message_id), [81, 82, 83, 84, 82, 83]);
});

test('/cancel_all prevents promotion and replay while a queue notice is in flight', async t => {
  const { api, sent, visible, downloads, send, first, restart } = await setup(t);
  const hold = Promise.withResolvers();
  api.onSend = message => message.reply_parameters.message_id === 82 && hold.promise;
  const pending = send(82);
  await send(83, 'https://example.org/song.mp3');
  const cancel = send(84, '/cancel_all');
  try {
    await first; // The active slot opens while the first queue notice is still in flight.
    assert.match(visible.get(sent[0].message_id).text, /cancelled/i);
  } finally {
    hold.resolve();
    await Promise.all([pending, cancel]);
  }
  await restart();
  await tick();
  assert.deepEqual(sent.map(m => m.reply_parameters.message_id), [81, 82, 83]);
  for (const notice of sent) assert.match(visible.get(notice.message_id).text, /cancelled/i);
  assert.deepEqual(downloads, []);
});

test('an explicit cancellation during promotion survives a concurrent shutdown', async t => {
  const { api, sent, visible, send, first, restart } = await setup(t);
  const hold = Promise.withResolvers();
  api.onSend = message => /queued/i.test(message.text) && hold.promise;
  const pending = send(82);
  let restarting;
  try {
    await send(83, '/cancel', 81);
    await first; // Link 82 has a slot but its queue notice is still in flight.
    await send(84, '/cancel', 82);
    restarting = restart();
  } finally {
    hold.resolve();
    await Promise.all([pending, restarting]);
  }
  await tick();
  assert.equal(sent.length, 2);
  assert.match(visible.get(sent[1].message_id).text, /cancelled/i);
});

test('failed promotion leaves a permanent error, releases the slot and never replays the failed link', async t => {
  const { api, sent, visible, send, promptFor, first, restart } = await setup(t);
  await send(82);
  await send(83);
  const reporting = Promise.withResolvers();
  const hold = Promise.withResolvers();
  api.onSend = message => {
    if (message.reply_parameters.message_id !== 82) return;
    if (message.reply_markup) {
      assert.ok(!visible.has(sent[1].message_id));
      throw new Error('Could not send prompt');
    }
    reporting.resolve();
    return hold.promise;
  };
  await send(84, '/cancel', 81);
  await first;
  try {
    await reporting.promise;
    await send(85, '/cancel', 82);
    assert.match(sent.at(-1).text, /no .*request for that message/i);
  } finally {
    hold.resolve();
  }
  await promptFor(83);
  await restart();
  await tick();
  const replies = [...visible.values()].filter(m => m.reply_parameters?.message_id === 82);
  assert.equal(replies.length, 1);
  assert.match(replies[0].text, /resend/i);
});

test('queue deadlines include downtime and a restart does not renew a waiting request', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const { sent, visible, send, restart, first } = await setup(t, { queueMs: 60_000, choiceMs: 300_000 });
  await send(82);
  t.mock.timers.tick(30_000);
  await send(83);
  await send(84);
  const [, old, next, waiting] = sent;
  await restart(30_000);
  await first;
  await tick();
  assert.match(visible.get(old.message_id).text, /expired/i);
  assert.ok(!visible.has(next.message_id));
  t.mock.timers.tick(29_999);
  await tick();
  assert.match(visible.get(waiting.message_id).text, /queued/i);
  t.mock.timers.tick(1);
  await tick();
  assert.match(visible.get(waiting.message_id).text, /expired/i);
  assert.deepEqual(sent.map(m => m.reply_parameters.message_id), [81, 82, 83, 84, 83]);
});

test('if Telegram refuses to delete a queue notice the same message becomes a usable prompt', async t => {
  const { api, sent, uploads, send, promptFor, first, tap } = await setup(t);
  await send(82, 'https://example.org/song.mp3');
  const notice = sent[1];
  api.denyDeletes = true;
  await send(83, '/cancel', 81);
  await first;
  const prompt = await promptFor(82);
  assert.equal(prompt.message_id, notice.message_id);
  assert.equal(sent.length, 2);
  await tap(prompt);
  await t.waitFor(() => assert.equal(uploads[0]?.reply_parameters.message_id, 82));
});

for (const action of ['cancellation', 'promotion']) {
  test(`a queue notice arriving after ${action} does not leave a stale waiting message`, async t => {
    const { api, sent, visible, send, promptFor, first } = await setup(t);
    const hold = Promise.withResolvers();
    api.onSend = message => /queued/i.test(message.text) && hold.promise;
    const pending = send(82);
    let cancel;
    try {
      await t.waitFor(() => assert.equal(sent.length, 2));
      cancel = send(83, '/cancel', action === 'cancellation' ? 82 : 81);
      await tick();
    } finally {
      hold.resolve();
      await Promise.all([pending, cancel]);
    }
    const notice = sent[1];
    if (action === 'cancellation') {
      assert.match(visible.get(notice.message_id).text, /cancelled/i);
      await send(84, '/cancel', 81);
      await first;
      assert.equal(sent.length, 2);
    } else {
      await first;
      await promptFor(82);
      assert.ok(!visible.has(notice.message_id));
      assert.equal(sent.length, 3);
    }
  });
}
