# Telegram file downloader

Send a public link to the bot. It downloads one photo, video, animation or audio file, checks the content with FFprobe, and offers **Send as file** and **Send as media** in the same chat. Anyone can use the bot. Only the person who sent the link can choose how to receive it.

## Start with Docker Compose

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy its token. Get a Telegram application ID and hash from [my.telegram.org/apps](https://my.telegram.org/apps).
2. If `.env` doesn't exist, run `cp -n .env.example .env`. Fill in `BOT_TOKEN`, `TELEGRAM_API_ID` and `TELEGRAM_API_HASH`. Keep these values private. Git and the Docker build context exclude `.env`.
3. Before the **first switch from Telegram's cloud API**, stop other instances of this bot. Run the following once to [log out of the cloud Bot API](https://core.telegram.org/bots/api#logout). Skip this step if the bot already uses this local server.

   ```sh
   docker compose build bot
   docker compose run --rm --no-deps bot node src/migrate.mjs
   ```

   The helper stops if it finds a webhook. To retire that webhook and keep queued updates, add `--remove-webhook` to the second command. Telegram permits immediate local startup after logout and requires a 10-minute wait before signing back into the cloud API.

4. Start both containers and follow the logs until you see `Listening as @…`.

   ```sh
   docker compose up --build -d
   docker compose logs -f bot
   ```

5. Open the bot in Telegram and send `/start`, followed by a public media link. In a group with [privacy mode](https://core.telegram.org/bots/faq#what-messages-will-my-bot-get) enabled, use `/get@YourBotUsername https://example.org/song.mp3` with a real link. The bot replies to the original message, including in forum topics. Group members can see the result.

The bot uses long polling. No domain, public port or webhook is needed. The [Bot API container](https://github.com/aiogram/telegram-bot-api) runs with local mode enabled on the private Compose network. Keep one polling instance per token. Use `docker compose down` to stop the stack. The named volume retains the Bot API's session state.

## Delivery and limits

- **Links** can be public HTTP(S) downloads or HTML pages that expose a direct video, audio or image URL through HTML media tags or Open Graph/Twitter metadata. The bot reads up to 1 MiB of HTML and follows one embedded source. Sites that require login, JavaScript, special headers or segmented streaming may need a direct file link. HLS/DASH playlists and DRM playback are unsupported.
- **Size** is capped at 2,000,000,000 bytes per file to fit the [local Bot API's 2,000 MB upload limit](https://core.telegram.org/bots/api#using-a-local-bot-api-server). Both the advertised size and the actual bytes are checked. The bot streams downloads and multipart uploads.
- **Send as file** preserves the original bytes. The bot sanitizes the filename and uses the detected file extension. **Send as media** uses Telegram's photo, video, animation or audio player. FFmpeg converts formats such as WebM, WAV and BMP when needed. Media delivery may resize or recompress the content. If conversion fails or Telegram rejects the format, the bot tries the original as a document. It avoids retrying an ambiguous upload failure.
- **Progress** edits one message. Downloads show a percentage when the size is known and a running byte count otherwise. The upload bar measures bytes transferred to the local Bot API. Once that transfer finishes, the status shows elapsed time while Telegram confirms delivery. Rapid transfers may finish between edits.
- **Cleanup** removes the job directory, including converted copies, as soon as the Bot API confirms success and before the final status edit. Failed, cancelled and expired jobs use the same cleanup. After a crash the next startup removes abandoned job directories. The local Bot API manages its own temporary multipart data and session state separately.
- **Requests** use an in-memory user ID, chat ID, message ID and random button identifier. The application keeps no request history. Restarting interrupts transfers and invalidates pending buttons. Use `/cancel` in the original chat to stop a request. Once the Bot API has accepted an upload, cancellation cannot guarantee that Telegram will stop delivery.

## Operating the server

| Setting | Default | Purpose |
| --- | ---: | --- |
| `MAX_TRANSFERS` | 2 | Simultaneous downloads, conversions and uploads, from 1 to 16 |
| `MAX_REQUESTS` | 6 | All admitted requests including queued jobs and prompts, from 1 to 32 |

Each user can have one active request. A prompt expires after five minutes and releases its disk space. Downloads, conversions and uploads each have a one-hour deadline. Waiting for a choice frees up a transfer slot.

Allow storage for each original plus any converted files and the local API's upload buffers. With the defaults, six full-size originals can occupy 12 GB, with up to two conversions and two multipart copies adding roughly 8 GB. Leave extra space for Docker and API state. Lower both settings on smaller machines.

The downloader checks IP literals and resolved addresses on each connection, redirect and embedded URL. It rejects local and private destinations. Run the service on an isolated network with outbound limits appropriate for a public bot. Keep the Bot API port private. The bot container runs as a non-root user and passes only a restricted input descriptor to FFmpeg.

## Test

```sh
docker build --target test --progress=plain .
```

The tests run without Telegram credentials. The Docker test stage disables external networking, generates media fixtures with FFmpeg, and uses loopback HTTP servers to exercise downloads, multipart delivery and cleanup. For local development use Node.js 24.2 or later with FFmpeg and FFprobe 7.1, run `npm ci` and `npm test`. The media tests skip when FFmpeg is unavailable. Run `npm start` with `TELEGRAM_API_URL` set to a reachable local Bot API base URL (default `http://127.0.0.1:8081`). Compose sets the URL automatically for the bot container.
