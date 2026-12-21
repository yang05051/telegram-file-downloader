import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buffer } from 'node:stream/consumers';
import test from 'node:test';

test('startup recovers only waiting links after an abrupt process exit', { timeout: 15_000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'queue-startup-'));
  const sent = [], deleted = [];
  let child, batch = [1, 2, 3].map(id => ({
    update_id: id,
    message: {
      chat: { id: 7, type: 'private' }, from: { id: 7 }, message_id: id,
      text: 'https://youtu.be/abc123-_456',
    },
  }));
  const server = createServer(async (req, res) => {
    const params = JSON.parse(await buffer(req));
    const ok = result => res.end(JSON.stringify({ ok: true, result }));
    switch (req.url.split('/').at(-1)) {
      case 'getMe': return ok({ username: 'test_bot' });
      case 'getUpdates':
        if (batch) ok(batch);
        batch = null; // Leave subsequent long polls open until shutdown.
        return;
      case 'sendMessage':
        sent.push(params);
        return ok({ message_id: 100 + sent.length });
      case 'deleteMessage':
        deleted.push(params.message_id);
        return ok(true);
      case 'editMessageText': return ok(true);
      default: assert.fail('Unexpected Telegram method');
    }
  });
  t.after(async () => {
    if (child?.exitCode === null && !child.signalCode) {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
    server.closeAllConnections();
    server.close();
    await rm(home, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const start = () => spawn(process.execPath, ['src/index.mjs'], {
    env: {
      HOME: home, TMPDIR: home, BOT_TOKEN: '123:fake', MAX_QUEUED_REQUESTS_PER_USER: '1',
      TELEGRAM_API_URL: `http://127.0.0.1:${server.address().port}`,
    },
  });
  child = start();
  await t.waitFor(() => assert.equal(sent.length, 3));
  const replyTo = m => m.reply_parameters.message_id;
  const queued = sent.find(m => replyTo(m) === 2);
  assert.match(queued.text, /queued/i);
  assert.match(sent.find(m => replyTo(m) === 3).text, /full/i);
  const db = new DatabaseSync(join(home, '.telegram-file-downloader', '123.sqlite'), { readOnly: true });
  const noticeId = 101 + sent.indexOf(queued);
  try {
    await t.waitFor(() => assert.equal(db.prepare('SELECT noticeId FROM waiting').get().noticeId, noticeId));
  } finally {
    db.close();
  }
  child.kill('SIGKILL'); // No stop hook or in-memory state can help the next process.
  await once(child, 'exit');
  child = start();
  await t.waitFor(() => assert.equal(sent.length, 4));
  assert.deepEqual(deleted, [noticeId]);
  assert.equal(replyTo(sent[3]), 2);
  assert.match(sent[3].text, /YouTube/);
  child.kill('SIGTERM');
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
});
