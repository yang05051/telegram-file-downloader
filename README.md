# Telegram file downloader

Send a public link to the bot. It downloads one photo, video, animation or audio file, checks the content with FFprobe, and offers **Send as file** and **Send as media** in the same chat. If all your request slots are busy, the bot [queues the link](#automatic-queue) and starts it automatically when a slot opens. Anyone can use the bot. Only the person who sent the link can choose how to receive it.

[Install with Docker Compose](#install-with-docker-compose) · [Update or roll back](#update-or-roll-back) · [Build from source](#build-from-source)

## Social media links

For a public **YouTube, Instagram, TikTok, Facebook, X or Bilibili** post, choose **Video** or **Audio only** first. The bot then downloads the selected tracks and offers the two delivery options. Both prompts, download progress, processing and upload progress use the same message. Each prompt expires independently after five minutes.

| Platform | Example links supported |
| --- | --- |
| YouTube | Watch links, Shorts, youtu.be and individual YouTube Music tracks |
| Instagram | Video posts and Reels |
| TikTok | Individual videos and vm.tiktok.com or vt.tiktok.com links |
| Facebook | Videos, Reels, Watch and share links that redirect to a public post |
| X | Video posts on x.com or twitter.com, including completed broadcasts |
| Bilibili | Individual `bilibili.com/video/BV…` and `/video/av…` links, mobile links and `b23.tv` shares that lead to one video |

**Video** preserves a single downloaded video or joins separate video and audio streams into MP4. **Audio only** produces M4A from the available soundtrack. A short clip provides only the audio contained in that clip. A silent post has no audio to extract. For a post containing several videos, the bot processes the first video returned by yt-dlp.

The bot runs [yt-dlp](https://github.com/yt-dlp/yt-dlp) without a signed-in account, saved cookies or user-supplied credentials. Private, explicitly unlisted, age-restricted, login-only and DRM-protected content is excluded. Live streams, playlists, profile downloads and standalone TikTok Sound pages are outside this flow. Even a public post can be unavailable due to rate limits, region restrictions or platform changes. Use links to content you have permission to download and share.

### Bilibili

For a multipart post (分P), send the link to the part you want. For example, `?p=2` selects part 2. Without `p`, the bot downloads part 1. Invalid or conflicting part numbers are rejected. The bot excludes supporter-only previews, interactive videos, Bangumi series and the separate `bilibili.tv` service. Only anonymous formats are available. Check [Bilibili’s terms](https://www.bilibili.com/blackboard/era/termsofservice.html) and use this feature only where automated retrieval and sharing are authorized.

Some older videos store a single part in several consecutive FLV files. The bot downloads all fragments in order, shows their combined progress and joins them into one MP4 or audio-only M4A. It copies compatible H.264 and AAC streams and converts older codecs when needed. A missing fragment, incompatible stream layout or incomplete result stops delivery. The bot supports up to 256 fragments per video to bound the number of open files.

All fragments share **one 2 GB download limit**, including for audio-only requests that need the original FLVs. When the reported sizes exceed the limit, the bot looks for a smaller complete version before downloading. If sizes are unknown, it counts actual bytes and stops at the limit. The assembled file must independently fit within 2 GB. Allow up to 4 GB of working space per assembly for inputs and output.

## Before you install

The public image `ghcr.io/yang05051/telegram-file-downloader` includes Node.js, Python, yt-dlp, its matching JavaScript component and FFmpeg. Docker selects the appropriate build for `linux/amd64` or `linux/arm64`. No GitHub login is required. Docker Compose runs a separate [Telegram Bot API server](https://github.com/aiogram/telegram-bot-api) on a private Docker network.

Get your bot token from [@BotFather](https://t.me/BotFather) and an application ID and hash from [my.telegram.org/apps](https://my.telegram.org/apps). Keep these credentials private.

### Do I need to run `migrate.mjs`?

- **If this is your first installation with a new bot token**, run the migration command once before starting the bot, even if you just created it with BotFather.
- **If your bot currently uses Telegram’s cloud Bot API** (`api.telegram.org`), stop the old bot and run the migration command once before switching to the local Bot API.
- **If your bot already uses this local Bot API server**, skip migration. This includes restarts, image updates, rollbacks and switching between `latest` and `edge`.
- **If you’re moving between two local Bot API servers**, follow [Telegram’s server transfer instructions](https://github.com/tdlib/telegram-bot-api#moving-a-bot-from-one-local-server-to-another). The helper only contacts the cloud API.

The migration command [logs the bot out of Telegram’s cloud API](https://core.telegram.org/bots/api#logout) so the local server can receive updates. You can start locally right away. To sign back into the cloud API, wait 10 minutes.

If the helper finds a webhook, it stops. To retire the webhook and keep queued updates, append `--remove-webhook` to the migration command in step 3 below.

## Install with Docker Compose

1. Install Docker with the Compose plugin. For a new installation, clone the repository or download just [compose.yaml](compose.yaml) and [.env.example](.env.example) into the same directory. For an existing installation, follow [Update or roll back](#update-or-roll-back).

   ```sh
   git clone https://github.com/yang05051/telegram-file-downloader.git
   cd telegram-file-downloader
   cp -n .env.example .env
   ```

   If you downloaded the two files, run only the last command in their directory.

2. Fill in `BOT_TOKEN`, `TELEGRAM_API_ID` and `TELEGRAM_API_HASH` in `.env` using the [credentials above](#before-you-install). Leave `IMAGE_TAG=latest` for stable releases or [choose a different tag](#update-or-roll-back). If you want to [build from source](#build-from-source), do that now.

3. **If you have a new bot or are switching from the cloud Bot API**, stop any other instances of this bot and run the following once. [Skip this step](#do-i-need-to-run-migratemjs) if the bot already uses this local server.

   ```sh
   docker compose run --rm --no-deps bot node src/migrate.mjs
   ```

4. Compose pulls the required images automatically. Start both containers and follow the logs until you see `Listening as @…`.

   ```sh
   docker compose up -d
   docker compose logs -f bot
   ```

   Press Ctrl+C to exit the log view and leave the containers running.

5. Open the bot in Telegram and send `/start`, followed by a public media link. In a group with [privacy mode](https://core.telegram.org/bots/faq#what-messages-will-my-bot-get) enabled, use `/get@YourBotUsername https://example.org/song.mp3` with a real link. The bot replies to the original message, including in forum topics. Group members can see the result.

The bot uses long polling. No domain, public port or webhook is needed. Keep one polling instance per token. Use `docker compose down` to stop the stack and retain both the request queue and the Bot API session. Adding `--volumes` deletes both.

## Update or roll back

Choose an `IMAGE_TAG` in `.env` and wait for active transfers to finish. Replacing the bot interrupts transfers and clears pending prompts. **Skip `migrate.mjs` for updates and rollbacks.** For a locally built bot, follow [Build from source](#build-from-source).

**Upgrading to the automatic queue?** Update [compose.yaml](compose.yaml) before replacing the bot. This adds the `bot-state` volume so queued links survive container replacement. Keep your existing `.env`. The new [queue settings](#operating-the-server) have defaults.

| `IMAGE_TAG` | Image |
| --- | --- |
| `latest` (default) | The [latest stable GitHub release](https://github.com/yang05051/telegram-file-downloader/releases/latest) |
| `edge` | The newest tested build from `main`, including automatically merged Dependabot updates |
| `v1.0.0` | A specific [published release](https://github.com/yang05051/telegram-file-downloader/releases) |
| `sha-<commit>` | A specific build from `main`. Replace `<commit>` with the first 12 characters of its Git commit hash. |

`IMAGE_TAG` controls only the bot. The Telegram Bot API version stays pinned until the SHA-256 digest in your server’s `compose.yaml` changes. To get a newer version when the project updates that digest, run `git pull --ff-only` in your clone or download the updated [compose.yaml](compose.yaml) into your existing installation directory. Keep your `.env` file.

To update, switch channels or roll back, run these commands in your installation directory.

```sh
docker compose pull && docker compose up -d
docker compose logs -f bot
```

Compose pulls both configured images and starts any missing services. It recreates containers whose image or configuration changed and preserves the `bot-state` and `telegram-state` volumes. Look for `Listening as @…` in the bot logs.

## Build from source

In a full clone, enable [compose.build.yaml](compose.build.yaml) by adding `COMPOSE_FILE=compose.yaml:compose.build.yaml` to `.env` or uncommenting the example line. On Windows, use `COMPOSE_FILE=compose.yaml;compose.build.yaml`. This override uses a separate `telegram-file-downloader:local` image and ignores `IMAGE_TAG`.

Run `docker compose build bot` before continuing with the migration and startup steps above. For subsequent source updates, run the following in the checkout.

```sh
git pull --ff-only
docker compose up -d --build
```

To return to a published image, remove the `COMPOSE_FILE` line and follow [Update or roll back](#update-or-roll-back).

## Delivery and limits

- **Other links** use the original HTTP(S) downloader. It accepts direct files and reads up to 1 MiB of HTML to find one embedded media URL. These requests skip the video/audio prompt. Standalone HLS/DASH manifests are unsupported by this path.
- **Size** is capped at 2,000,000,000 bytes to fit the [local Bot API's 2,000 MB upload limit](https://core.telegram.org/bots/api#using-a-local-bot-api-server). All tracks and fragments share one download budget. The worker checks advertised and actual bytes and applies a file-size limit for the remaining budget. Merged or converted output must also fit.
- **Send as file** sends the downloaded or assembled result as a document. **Send as media** uses Telegram's photo, video, animation or audio player. FFmpeg converts formats such as WebM, WAV and BMP when needed. If Telegram rejects a media format, the bot can try the selected result as a document. If audio extraction fails, it never sends a video in its place.
- **Video conversion** preserves the downloaded video's resolution. FFmpeg may recompress the video and pad odd dimensions by one pixel. If the converted video exceeds the upload limit for **Send as media**, the bot sends the downloaded file as a document.
- **Progress** edits one message. Downloads show a percentage when the size is known and a running byte count otherwise. The upload bar measures bytes transferred to the local Bot API. Once that transfer finishes, the status shows elapsed time while Telegram confirms delivery. The bot then deletes the progress message, leaving the original link and the delivered file or media in the chat. Failed, cancelled and expired requests keep their status message.
- **Use `/active`** to bring your active tasks to the bottom of the current chat or forum topic. The bot replaces each status with a fresh reply to its original link, oldest first. This includes tasks waiting for a transfer slot or a button press. Transfers continue, choice deadlines stay the same and queued links keep their place. If Telegram refuses to delete a status, the bot keeps it in place.
- **Cleanup** removes the job directory, including converted copies, before the bot deletes or updates the status message at the end of a request. After a crash the next startup removes abandoned job directories. The local Bot API manages its own temporary multipart data and session state separately.
- **Cancel one request** by replying to your original link, the queue notice or the current status with `/cancel`. If you have only one request in the current chat or forum topic, you can send `/cancel` on its own.
- **Cancel all your active and queued requests** in the current chat or forum topic with `/cancel_all`. This works even when sent as a reply. In groups, you can also use `/cancel_all@YourBotUsername`. With either cancellation command, Telegram may still deliver an upload the Bot API has already accepted.
- **Warnings and errors** stay in the chat, including instructions after an invalid `/cancel` or a rejected request. The bot never schedules these replies for deletion.

### Automatic queue

When you reach your active request limit or all global slots are busy, the bot replies to your link with a queue notice. **No further command is needed.** Queued links use no transfer slots or download space.

- **When a slot opens**, the oldest eligible request starts automatically. If someone is at their own limit, other users can still take available slots. The bot replaces the queue notice with a fresh reply to the original link at the bottom of the chat or topic. It aims to leave one reply per request, subject to Telegram allowing message deletion. Each five-minute choice timer starts when its buttons appear.
- **If the queue is full**, the bot rejects the new link and keeps everyone’s place. Wait for space or cancel a queued request, then resend your link.
- **If a queued link expires**, resend it to try again. The default wait limit is 24 hours, including time the server spends offline. Expired choices and failures caused by external rate limits do not return to the queue.

On startup the bot automatically resumes the waiting queue. It stores links, Telegram identifiers and deadlines in SQLite on the `bot-state` volume. Keep this volume private. The separate `telegram-state` volume holds the Bot API session. Restarting interrupts active requests, invalidates their buttons and clears temporary downloads. Resend an interrupted link if needed.

## Operating the server

| Setting | Default | Purpose |
| --- | ---: | --- |
| `MAX_TRANSFERS` | 2 | Simultaneous downloads, conversions and uploads across all users, from 1 to 16 |
| `MAX_REQUESTS` | 6 | Active requests across all users, from 1 to 32 |
| `MAX_REQUESTS_PER_USER` | 1 | Active requests per user across all chats, from 1 to 32 |
| `MAX_QUEUED_REQUESTS` | 100 | Waiting requests across all users, from 1 to 10,000 |
| `MAX_QUEUED_REQUESTS_PER_USER` | 10 | Waiting requests per user across all chats, from 1 to 10,000 |
| `QUEUE_TTL_HOURS` | 24 | Maximum hours a request can wait in the queue, from 1 to 168 |

Set these limits in `.env`. With the defaults, each user can have one active request and ten more waiting, subject to the global limits. A request waiting for a transfer slot or a button press counts as active. Only requests waiting to start count against the queue limits.

Waiting for a choice frees up a transfer slot. A prompt expires after five minutes and releases its disk space. Downloads, conversions and uploads each have a one-hour deadline.

Allow storage for each original plus any converted files and the local API's upload buffers. With the defaults, six full-size originals can occupy 12 GB, with up to two conversions and two multipart copies adding roughly 8 GB. Leave extra space for Docker and API state. Lower `MAX_REQUESTS` and `MAX_TRANSFERS` on smaller machines.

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
