import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { downloadSocial } from '../src/social.mjs';
import { inspectMedia } from '../src/media.mjs';
import { UserError } from '../src/errors.mjs';

const skip = (spawnSync('python3', ['-I', '-c', 'import yt_dlp,yt_dlp_ejs']).status !== 0 ||
  spawnSync('ffmpeg', ['-version']).status !== 0) && 'Use the Docker test stage with yt-dlp and FFmpeg';
const fixture = fileURLToPath(new URL('./fixture_worker.py', import.meta.url));
const youtube = 'https://www.youtube.com/watch?v=abc123-_456&list=PL123';

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'social-worker-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'source');
  const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-threads', '1', ...args], { cwd: dir });
  ffmpeg('-f', 'lavfi', '-i', 'color=size=48x48:duration=0.3', '-f', 'lavfi', '-i', 'sine=duration=0.3',
    '-c:v', 'libx264', '-c:a', 'aac', '-threads', '1', 'mixed.mp4');
  ffmpeg('-i', 'mixed.mp4', '-c', 'copy', '-an', 'video.mp4', '-c', 'copy', '-vn', 'audio.m4a');

  const spawn = childProcess.spawn;
  t.mock.method(childProcess, 'spawn', (exe, args, opts) => {
    if (exe !== 'python3') return spawn(exe, args, opts);
    assert.ok(args.at(-1).endsWith('social_worker.py'));
    assert.deepEqual(args.slice(0, -1), ['-I', '-B']);
    assert.equal(opts.env.BOT_TOKEN, undefined);
    assert.equal(opts.env.HOME, opts.cwd);
    return spawn(exe, [...args.slice(0, -1), fixture], { ...opts, stdio: ['pipe', 'pipe', 'inherit'] });
  });
  const stages = [], updates = [];
  async function run(scenario, mode, options = {}, url = youtube) {
    await writeFile(join(dir, 'scenario'), scenario);
    return downloadSocial(url, path, {
      mode, maxBytes: 50_000, onStage: value => stages.push(value),
      onProgress: (...args) => updates.push(args), ...options,
    });
  }
  return { dir, path, run, stages, updates };
}

test('real yt-dlp and FFmpeg join separate tracks, sharing one byte count', { skip }, async t => {
  const { path, run, updates, stages, dir } = await setup(t);
  const file = await run('split', 'video');
  const media = await inspectMedia({ path, ...file });
  assert.equal(media.kind, 'video');
  assert.equal(media.videoCodec, 'h264');
  assert.equal(media.audioCodec, 'aac');
  assert.match(file.filename, /Test _movie_\.mp4$/);
  assert.doesNotMatch(file.filename, /[\/\\]/);
  assert.ok(stages.some(s => s.includes('Combining')));
  const n = (await stat(join(dir, 'audio.m4a'))).size + (await stat(join(dir, 'video.mp4'))).size;
  const bytes = updates.filter(u => !u[2]);
  assert.ok(bytes.every(([b], i) => b >= (bytes[i - 1]?.[0] ?? 0)));
  assert.deepEqual(bytes.at(-1), [n, n]);
  assert.equal(existsSync(path + '.tracks'), false);
});

test('audio-only uses a standalone audio track when available and extracts mixed videos otherwise', { skip }, async t => {
  const { path, run, updates, dir } = await setup(t);
  for (const scenario of ['split', 'mixed']) {
    const file = await run(scenario, 'audio');
    const media = await inspectMedia({ path, ...file });
    assert.equal(media.kind, 'audio');
    assert.equal(media.videoCodec, undefined);
    assert.equal(file.contentType, 'audio/mp4');
    if (scenario === 'split') assert.equal(updates[0][1], (await stat(join(dir, 'audio.m4a'))).size);
    await rm(path);
  }
});

test('common links reach the pinned extractors, including native HLS and Facebook shares', { skip }, async t => {
  const { path, run } = await setup(t);
  for (const url of [youtube, 'https://music.youtube.com/watch?v=abc123-_456',
    'https://www.instagram.com/reel/ABCdef/', 'https://m.tiktok.com/@someone/video/123456789',
    'https://www.facebook.com/share/v/123/', 'https://x.com/artist/status/1234']) {
    const result = await run(url.includes('x.com') ? 'hls' : 'mixed', 'video', {}, url);
    assert.equal((await inspectMedia({ ...result, path })).kind, 'video');
    await rm(path);
  }
});

test('combined cap covers announced, missing and late lengths, with no partial tracks left', { skip }, async t => {
  const { path, dir, run } = await setup(t);
  const limit = (await stat(join(dir, 'audio.m4a'))).size + (await stat(join(dir, 'video.mp4'))).size - 1;
  for (const scenario of ['cap', 'declared-cap', 'split']) {
    await assert.rejects(run(scenario, 'video', { maxBytes: limit }), /2 GB/);
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(path + '.tracks'), false);
  }
});

test('the worker rejects restricted, live, missing-audio and rate-limited posts without exposing details', { skip }, async t => {
  const { run, path } = await setup(t);
  for (const [scenario, reason] of [['locked', /restricted/], ['live', /live/], ['silent', /track/], ['rate', /limiting/]]) {
    await assert.rejects(run(scenario, 'audio'), error =>
      error instanceof UserError && reason.test(error.message) && !error.message.includes('private URL'));
    assert.equal(existsSync(path + '.tracks'), false);
  }
});

test('cancelling a running yt-dlp subprocess stops it and removes the staging directory', { skip, timeout: 5000 }, async t => {
  const { dir, run, path } = await setup(t);
  const controller = new AbortController();
  const pending = run('slow', 'audio', { signal: controller.signal });
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  await t.waitFor(async () => assert.ok((await readdir(dir)).includes('running')), { timeout: 2500 });
  controller.abort();
  await rejected;
  assert.equal(existsSync(path + '.tracks'), false);
});
