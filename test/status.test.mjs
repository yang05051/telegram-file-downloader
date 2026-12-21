import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import { poll } from '../src/index.mjs';
import { progress, Status } from '../src/progress.mjs';
import { TelegramError } from '../src/telegram.mjs';

test('reports bytes without inventing a percentage, and never rounds up to 100%', () => {
  assert.match(progress('Downloading', 2500, null), /2.5 KB/);
  assert.doesNotMatch(progress('Downloading', 2500, null), /%/);
  assert.match(progress('Uploading', 1999, 2000), /99%/);
  assert.match(progress('Uploading', 2e9, 2e9), /100%/);
});

test('samples live progress, serializes slow edits and never overwrites completion', async t => {
  const edits = [];
  const blocker = Promise.withResolvers();
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const status = new Status({
    async call(method, params) {
      assert.equal(method, 'editMessageText');
      assert.equal(params.message_id, 17);
      edits.push(params.text);
      if (edits.length === 2) await blocker.promise;
    },
  }, { chat_id: 1 }, 17, 1800);
  status.report('Downloading', 10, 100);
  now = 1900;
  status.report('Downloading', 25, 100);
  await tick();
  status.report('Downloading', 26, 100);
  now = 3900;
  status.report('Downloading', 75, 100);
  await tick();
  now = 6500;
  status.report('Downloading', 95, 100);
  const done = status.edit('Finished');
  await tick();
  assert.equal(edits.length, 2);
  assert.match(edits[0], /25%/);
  assert.match(edits[1], /75%/);
  blocker.resolve();
  assert.equal(await done, true);
  assert.deepEqual(edits.slice(2), ['Finished']);
});

test('polling confirms offsets while another request awaits a callback', async () => {
  const controller = new AbortController();
  const button = Promise.withResolvers();
  const offsets = [], handled = [];
  const api = {
    async call(method, params) {
      if (method === 'getMe') return { username: 'testbot' };
      assert.equal(method, 'getUpdates');
      offsets.push(params.offset);
      if (offsets.length === 1) return [{ update_id: 90, message: {} }];
      if (offsets.length === 2) return [{ update_id: 91, callback_query: {} }];
      controller.abort();
      return [];
    },
  };
  const bot = {
    resume() { handled.push('resume'); },
    async handle(update) {
      if (update.message) await button.promise;
      if (update.callback_query) button.resolve();
      handled.push(update.update_id);
    },
  };
  await poll(api, bot, controller.signal);
  assert.deepEqual(offsets, [undefined, 91, 92]);
  assert.deepEqual(handled, ['resume', 91, 90]);
});

test('polling conflict is actionable and does not silently alter a webhook', async () => {
  const api = { async call() { throw new TelegramError(409, 'Conflict'); } };
  await assert.rejects(poll(api, {}, new AbortController().signal), /Polling conflict/);
});
