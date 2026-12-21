import childProcess from 'node:child_process';
import { lstat, mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { UserError } from './errors.mjs';
import { assembleMedia } from './media.mjs';
import { socialPlatform } from './platforms.mjs';

const worker = fileURLToPath(new URL('./social_worker.py', import.meta.url));
const errors = {
  restricted: 'This post requires sign-in or has restricted access. Please send a public link.',
  blocked: 'This source is unavailable to the bot.',
  live: 'Please send a finished video instead of a live stream.',
  size: 'The download exceeds the 2 GB limit.',
  rate: 'The platform is limiting requests. Please try again later.',
  unsupported: 'Please send a direct link to one public video post.',
  download: 'Could not download this public post. Try again later or send a direct media link.',
  setup: 'The social downloader is unavailable on this server.',
};

function runWorker(dir, job, { signal, onProgress }) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    // Each job gets a fresh home, no application secrets, no user config and
    // a separate process group so cancellation also stops the JS runtime.
    const child = childProcess.spawn('python3', ['-I', '-B', worker], {
      cwd: dir, detached: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, YTDLP_NO_PLUGINS: '1' },
    });
    let result, failure;
    function stop() {
      if (!child.pid) return;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }
    signal.addEventListener('abort', stop, { once: true });
    child.on('error', () => { failure = errors.setup; });
    child.stdin.on('error', () => { failure = errors.setup; });
    const output = createInterface({ input: child.stdout });
    output.on('line', line => {
      if (failure || signal.aborted) return;
      try {
        const event = JSON.parse(line);
        if (event.error) {
          failure = event.error === 'no_track'
            ? `This post has no supported ${job.mode} track.`
            : (Object.hasOwn(errors, event.error) ? errors[event.error] : errors.download);
        } else if (Number.isSafeInteger(event.progress) && event.progress >= 0) {
          if (event.progress > job.limit || event.total > job.limit) {
            failure = errors.size;
            stop();
          } else {
            onProgress?.(event.progress, event.total);
          }
        } else if (event.parts === 1 || event.parts === 2) {
          result = event;
        }
      } catch {
        failure = errors.download;
        stop();
      }
    });
    child.once('close', code => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted) reject(signal.reason);
      else if (failure || code !== 0 || !result) reject(new UserError(failure || errors.download));
      else resolve(result);
    });
    child.stdin.end(JSON.stringify(job));
  });
}

export async function downloadSocial(input, path, {
  mode, maxBytes, signal = AbortSignal.timeout(3_600_000), onProgress, onStage,
}) {
  const platform = socialPlatform(input);
  if (!platform || !['audio', 'video'].includes(mode)) throw new UserError(errors.unsupported);
  const url = new URL(input);
  url.hostname = url.hostname.replace(/\.$/, '');
  // A link copied from a playlist should still target the single video.
  if (platform === 'YouTube') url.searchParams.delete('list');
  if (platform === 'Instagram') url.hostname = 'www.instagram.com';
  if (platform === 'TikTok' && !/^(?:vm|vt)\./.test(url.hostname)) {
    url.hostname = 'www.tiktok.com';
    url.pathname = url.pathname.replace(/^\/v\/(\d+)(?:\.html)?\/?$/, '/share/video/$1');
  }
  const dir = path + '.tracks';
  await mkdir(dir, { mode: 0o700 });
  try {
    const { title, parts, ext } = await runWorker(dir, { url: url.href, mode, limit: maxBytes }, { signal, onProgress });
    const tracks = Array.from({ length: parts }, (_, i) => join(dir, 'track' + i));
    const files = await Promise.all(tracks.map(file => lstat(file)));
    if (files.some(f => !f.isFile() || !f.size)) throw new UserError(errors.download);
    if (files.reduce((sum, f) => sum + f.size, 0) > maxBytes) throw new UserError(errors.size);
    const name = title.normalize('NFKC').replace(/[\p{C}<>:"/\\|?*]/gu, '_').trim().replace(/^\.+/, '').slice(0, 90) || platform;
    signal.throwIfAborted();
    if (mode === 'video' && parts === 1) {
      await rename(tracks[0], path);
      const suffix = /^[a-z0-9]{2,5}$/i.test(ext) ? ext : 'mp4';
      return { filename: name + '.' + suffix, size: files[0].size };
    }

    const label = mode === 'audio' ? 'Extracting audio…' : 'Combining video and audio…';
    await onStage?.(label);
    const result = await assembleMedia({
      videoPath: parts === 2 ? tracks[0] : undefined,
      audioPath: tracks.at(-1), path, maxBytes, signal,
      onProgress: (n, total) => onProgress?.(n, total, label),
    });
    return { ...result, filename: name + '.' + result.extension };
  } finally {
    // Remove fragments and inputs as soon as possible. The bot owns the final
    // output and removes the whole enclosing job on success, error or timeout.
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
