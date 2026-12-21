# Telegram file downloader

Send a public link to the bot. It downloads one photo, video, animation or audio file, checks the content with FFprobe, and offers **Send as file** and **Send as media** in the same chat. Anyone can use the bot. Only the person who sent the link can choose how to receive it.

## Social media links

For a public **YouTube, Instagram, TikTok, Facebook or X** post, choose **Video** or **Audio only** first. The bot then downloads the selected tracks and offers the two delivery options. Both prompts, download progress, processing and upload progress use the same message. Each prompt expires independently after five minutes.

| Platform | Example links supported |
| --- | --- |
| YouTube | Watch links, Shorts, youtu.be and individual YouTube Music tracks |
| Instagram | Video posts and Reels |
| TikTok | Individual videos and vm.tiktok.com or vt.tiktok.com links |
| Facebook | Videos, Reels, Watch and share links that redirect to a public post |
| X | Video posts on x.com or twitter.com, including completed broadcasts |

**Video** preserves a single downloaded video or joins separate video and audio streams into MP4. **Audio only** produces M4A from the available soundtrack. A short clip provides only the audio contained in that clip. A silent post has no audio to extract. For a post containing several videos, the bot processes the first video returned by yt-dlp.

The bot runs [yt-dlp](https://github.com/yt-dlp/yt-dlp) without a signed-in account, saved cookies or user-supplied credentials. Private, explicitly unlisted, age-restricted, login-only and DRM-protected content is excluded. Live streams, playlists, profile downloads and standalone TikTok Sound pages are outside this flow. Even a public post can be unavailable due to rate limits, region restrictions or platform changes. Use links to content you have permission to download and share.

Docker includes Python, yt-dlp, its matching JavaScript component, Node.js and FFmpeg. For an existing installation, rebuild with `docker compose up -d --build bot`. This does not require another Telegram migration.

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

- **Other links** use the original HTTP(S) downloader. It accepts direct files and reads up to 1 MiB of HTML to find one embedded media URL. These requests skip the video/audio prompt. Standalone HLS/DASH manifests are unsupported by this path.
- **Size** is capped at 2,000,000,000 bytes to fit the [local Bot API's 2,000 MB upload limit](https://core.telegram.org/bots/api#using-a-local-bot-api-server). Separate video and audio tracks share one download budget. The worker checks advertised and actual bytes and applies a file-size limit for the remaining budget. Merged or converted output must also fit.
- **Send as file** sends the downloaded or assembled result as a document. **Send as media** uses Telegram's photo, video, animation or audio player. FFmpeg converts formats such as WebM, WAV and BMP when needed. Media delivery may resize or recompress the content. If Telegram rejects a media format, the bot can try the selected result as a document. If audio extraction fails, it never sends a video in its place.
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

The direct downloader checks resolved addresses on each connection. The social worker limits yt-dlp to the selected site extractors and checks public IPs and web ports at socket connection time. Each worker runs with its own temporary directory and receives no Telegram credentials. FFmpeg reads local tracks through restricted file descriptors. Run the service on an isolated network with outbound limits appropriate for a public bot. Keep the Bot API port private.

## Automatic yt-dlp updates

Dependabot checks PyPI every day at 06:17 UTC and groups available updates to `yt-dlp` and `yt-dlp-ejs` in one pull request. Both versions stay pinned in `requirements.txt`. A release can update just one pin if the pair remains compatible.

GitHub Actions runs the Docker tests on pull requests to `main` and pushes to `main`. The tests check the installed EJS version against yt-dlp's declared requirement and use Node.js to check both bundled scripts. They use offline fixtures, so they cannot verify live site availability.

After the tests pass, a separate job merges only same-repository Dependabot pull requests that increase one or both numeric pins and change nothing else. If a check fails or the pull request or base commit changes during testing, the job leaves the update open for review. No bot credentials are needed.

To deploy a merged update, pull the changes on `main` and rebuild the bot manually.

```sh
git pull --ff-only
docker compose up -d --build bot
```

## Test

```sh
docker build --target test --progress=plain .
```

Docker tests run offline without Telegram credentials. They use simulated site responses, real yt-dlp downloads of generated fixtures, FFmpeg and loopback HTTP servers. To develop locally on Linux or macOS, use Node.js 24.2 or later, FFmpeg and FFprobe 7.1, and Python 3.11 or later.

```sh
python3 -m venv .venv
source .venv/bin/activate
python3 -m pip install -r requirements.txt
npm ci
python3 -B -m unittest discover -s test -p '*_test.py'
npm test
```

Run `npm start` in the activated environment with `TELEGRAM_API_URL` set to a reachable local Bot API base URL (default `http://127.0.0.1:8081`). Compose sets the URL automatically for the bot container.
