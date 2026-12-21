# Telegram file downloader

Send a public link to the bot. It downloads one photo, video, animation or audio file, checks the content with FFprobe, and offers **Send as file** and **Send as media** in the same chat. Anyone can use the bot. Only the person who sent the link can choose how to receive it.

[Install with Docker Compose](#install-with-docker-compose) · [Update or roll back](#update-or-roll-back) · [Build from source](#build-from-source)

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

## Install with Docker Compose

The public image `ghcr.io/yang05051/telegram-file-downloader` includes Node.js, Python, yt-dlp, its matching JavaScript component and FFmpeg. Docker selects the appropriate build for `linux/amd64` or `linux/arm64`. No GitHub login is required.

1. Install Docker with the Compose plugin. For a new installation, clone the repository or download just [compose.yaml](compose.yaml) and [.env.example](.env.example) into the same directory. For an existing installation, follow [Update or roll back](#update-or-roll-back).

   ```sh
   git clone https://github.com/yang05051/telegram-file-downloader.git
   cd telegram-file-downloader
   cp -n .env.example .env
   ```

   If you downloaded the two files, run only the last command in their directory.

2. Create a bot with [@BotFather](https://t.me/BotFather) and get an application ID and hash from [my.telegram.org/apps](https://my.telegram.org/apps). Fill in `BOT_TOKEN`, `TELEGRAM_API_ID` and `TELEGRAM_API_HASH` in `.env`. Keep this file private. Leave `IMAGE_TAG=latest` for stable releases or [choose a different tag](#update-or-roll-back). If you want to [build from source](#build-from-source), do that now.

3. Before the **first switch from Telegram's cloud API**, stop other instances of this bot. Run the following once to [log out of the cloud Bot API](https://core.telegram.org/bots/api#logout). Skip this step if the bot already uses this local server.

   ```sh
   docker compose run --rm --no-deps bot node src/migrate.mjs
   ```

   The helper stops if it finds a webhook. To retire that webhook and keep queued updates, append `--remove-webhook` to the command. Telegram permits immediate local startup after logout and requires a 10-minute wait before signing back into the cloud API.

4. Compose pulls the required images automatically. Start both containers and follow the logs until you see `Listening as @…`.

   ```sh
   docker compose up -d
   docker compose logs -f bot
   ```

5. Open the bot in Telegram and send `/start`, followed by a public media link. In a group with [privacy mode](https://core.telegram.org/bots/faq#what-messages-will-my-bot-get) enabled, use `/get@YourBotUsername https://example.org/song.mp3` with a real link. The bot replies to the original message, including in forum topics. Group members can see the result.

The bot uses long polling. No domain, public port or webhook is needed. The [Bot API container](https://github.com/aiogram/telegram-bot-api) runs with local mode enabled on the private Compose network. Keep one polling instance per token. Use `docker compose down` to stop the stack. The named volume retains the Bot API's session state.

## Update or roll back

Publishing an image leaves your running bot unchanged. Choose an `IMAGE_TAG` in `.env` and deploy when active transfers have finished. Restarting the bot interrupts transfers and clears pending prompts.

| `IMAGE_TAG` | Image |
| --- | --- |
| `latest` (default) | The [latest stable GitHub release](https://github.com/yang05051/telegram-file-downloader/releases/latest) |
| `edge` | The newest tested build from `main`, including automatically merged Dependabot updates |
| `v1.0.0` | A specific [published release](https://github.com/yang05051/telegram-file-downloader/releases) |
| `sha-<commit>` | A specific build from `main`. Replace `<commit>` with the first 12 characters of its Git commit hash. |

If you previously built the bot locally, run `git pull --ff-only` once in the existing checkout to get the new Compose file. Keep the same directory and `.env` to reuse your configuration and Bot API volume. You can omit `IMAGE_TAG` to use `latest`.

To update, switch channels or roll back to a previous version, set the desired tag and run the following in your installation directory. The local Bot API stays running and the Telegram migration does not need to be repeated.

```sh
docker compose pull bot
docker compose up -d --no-deps bot
docker compose logs -f bot
```

## Build from source

In a full clone, enable [compose.build.yaml](compose.build.yaml) by adding `COMPOSE_FILE=compose.yaml:compose.build.yaml` to `.env` or uncommenting the example line. On Windows, use `COMPOSE_FILE=compose.yaml;compose.build.yaml`. This override uses a separate `telegram-file-downloader:local` image and ignores `IMAGE_TAG`.

Run `docker compose build bot` before continuing with the migration and startup steps above. For subsequent source updates, run the following in the checkout.

```sh
git pull --ff-only
docker compose up -d --no-deps --build bot
```

To return to a published image, remove the `COMPOSE_FILE` line and follow [Update or roll back](#update-or-roll-back).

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

After a merge, GitHub Actions tests the new commit and publishes it to `edge`. The next stable release includes those changes in `latest`. Follow [Update or roll back](#update-or-roll-back) to deploy either channel.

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
