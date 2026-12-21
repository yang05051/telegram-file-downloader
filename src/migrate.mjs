// Explicit, one-time migration only. Normal startup never contacts the cloud
// Bot API or changes a webhook.
import { Telegram } from './telegram.mjs';

async function migrate() {
  const api = new Telegram({ token: process.env.BOT_TOKEN, apiUrl: 'https://api.telegram.org' });
  const webhook = await api.call('getWebhookInfo');
  if (webhook.url) {
    if (!process.argv.includes('--remove-webhook')) {
      throw new Error('This bot has a webhook. To switch to polling, stop the old service and run again with --remove-webhook.');
    }
    await api.call('deleteWebhook', { drop_pending_updates: false });
  }
  await api.call('logOut');
  console.log('Logged out of the cloud Bot API. Start the local server now.');
}

migrate().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
