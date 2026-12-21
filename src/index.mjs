import { mkdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Bot } from './bot.mjs';
import { Telegram, TelegramError } from './telegram.mjs';
import { clearStaleFiles } from './transfers.mjs';

export async function poll(api, bot, signal) {
  const handlers = new Set();
  let offset, delay = 1000;
  while (!signal.aborted) {
    try {
      if (!bot.username) {
        const me = await api.call('getMe', {}, { signal });
        if (signal.aborted) break;
        bot.username = me.username;
        // Do not promote saved requests while the local API is still starting.
        bot.resume();
        console.info(`Listening as @${bot.username}.`);
      }
      const updates = await api.call('getUpdates', {
        offset, timeout: 30, limit: 30, allowed_updates: ['message', 'callback_query'],
      }, { signal, timeoutMs: 45_000 });
      for (const update of updates) {
        if (signal.aborted) break;
        // Long transfers must never block polling for their own button taps.
        const task = bot.handle(update)
          .catch(() => console.error('Unable to respond to an update.'))
          .finally(() => handlers.delete(task));
        handlers.add(task);
        offset = update.update_id + 1;
        if (handlers.size >= 64) await Promise.race(handlers);
      }
      delay = 1000;
    } catch (error) {
      if (signal.aborted) break;
      if (error instanceof TelegramError && error.code === 401) {
        throw new Error('Bot authentication failed. Check BOT_TOKEN and the local API configuration.');
      }
      if (error instanceof TelegramError && error.code === 409) {
        throw new Error('Polling conflict. Stop other bot instances and disable any existing webhook.');
      }
      console.warn('Local Bot API unavailable. Retrying…');
      await sleep(Math.max(delay, (error.retryAfter ?? 0) * 1000), null, { signal }).catch(() => {});
      delay = Math.min(30_000, delay * 2);
    }
  }
}

function setting(name, fallback, max) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be an integer between 1 and ${max}.`);
  }
  return value;
}

async function main() {
  const token = process.env.BOT_TOKEN?.trim();
  if (!token || !/^\d+:[\w-]+$/.test(token)) throw new Error('Set BOT_TOKEN in .env first.');
  const apiUrl = process.env.TELEGRAM_API_URL ?? 'http://127.0.0.1:8081';
  const base = URL.parse(apiUrl);
  if (!base || !['http:', 'https:'].includes(base.protocol) || base.hostname === 'api.telegram.org') {
    throw new Error('Set TELEGRAM_API_URL to your local Bot API server.');
  }
  const botId = token.split(':')[0];
  const root = join(tmpdir(), 'telegram-downloads-' + botId);
  const state = join(homedir(), '.telegram-file-downloader');
  await mkdir(state, { recursive: true, mode: 0o700 });
  await clearStaleFiles(root);
  const api = new Telegram({ token, apiUrl });
  const bot = new Bot({
    api, root, concurrency: setting('MAX_TRANSFERS', 2, 16),
    maxJobs: setting('MAX_REQUESTS', 6, 32),
    maxJobsPerUser: setting('MAX_REQUESTS_PER_USER', 1, 32),
    maxQueued: setting('MAX_QUEUED_REQUESTS', 100, 10_000),
    maxQueuedPerUser: setting('MAX_QUEUED_REQUESTS_PER_USER', 10, 10_000),
    queueMs: setting('QUEUE_TTL_HOURS', 24, 168) * 3_600_000,
    queuePath: join(state, botId + '.sqlite'),
  });
  const stop = new AbortController();
  for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => stop.abort());
  try {
    await poll(api, bot, stop.signal);
  } finally {
    await bot.stop();
  }
}

if (import.meta.main) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
