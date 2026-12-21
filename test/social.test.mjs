import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm, stat, truncate, writeFile } from 'node:fs/promises';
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
const bilibili = 'https://www.bilibili.com/video/BV1bK411W797';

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
  return { dir, path, run, stages, updates, ffmpeg };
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

test('Bilibili extracts the requested BV or av page and downloads only the chosen tracks', { skip }, async t => {
  const { path, dir, run, updates } = await setup(t);
  const audio = (await stat(join(dir, 'audio.m4a'))).size;
  const video = (await stat(join(dir, 'video.mp4'))).size;
  for (const [mode, url, extension, bytes] of [
    ['video', bilibili, 'mp4', video + audio],
    ['audio', 'http://m.bilibili.com/video/av123/', 'm4a', audio],
  ]) {
    updates.length = 0;
    const result = await run('bili-split', mode, {}, url + '?p=2&share_source=copy');
    assert.equal(result.filename, '音乐会 p02 演奏.' + extension);
    assert.equal((await inspectMedia({ ...result, path })).kind, mode);
    assert.equal(updates.filter(u => !u[2]).at(-1)[0], bytes);
    await rm(path);
  }
});

test('Bilibili rejects supporter previews and missing pages before downloading', { skip }, async t => {
  const { run, path, updates } = await setup(t);
  await assert.rejects(run('bili-preview', 'video', {}, bilibili), /restricted/);
  await assert.rejects(run('bili-missing', 'audio', {}, bilibili + '?p=3'), /part number/);
  assert.deepEqual(updates, []);
  assert.equal(existsSync(path + '.tracks'), false);
  assert.equal(existsSync(path), false);
});

async function setupBiliFlv(t) {
  const env = await setup(t);
  let total = 0;
  for (const [i, color] of ['red', 'lime', 'blue'].entries()) {
    const name = `${i + 1}.flv`;
    env.ffmpeg('-f', 'lavfi', '-i', `color=${color}:size=48x48:duration=0.4`,
      '-f', 'lavfi', '-i', `sine=frequency=${440 * (i + 1)}:duration=0.4`,
      '-c:v', 'libx264', '-bf', '0', '-c:a', 'aac', '-threads', '1', name);
    total += (await stat(join(env.dir, name))).size;
  }
  return { ...env, total };
}

test('Bilibili assembles all legacy FLVs in order with cumulative progress in both modes', { skip }, async t => {
  const { run, path, updates, ffmpeg, total } = await setupBiliFlv(t);
  const audio = name => ffmpeg('-i', name, '-c:a', 'copy', '-f', 'adts', '-');
  const expected = Buffer.concat([1, 2, 3].map(n => audio(`${n}.flv`)));
  for (const mode of ['video', 'audio']) {
    updates.length = 0;
    const result = await run('bili-flv', mode, { maxBytes: mode === 'audio' ? total : 50_000 }, bilibili);
    const media = await inspectMedia({ path, ...result });
    assert.equal(result.filename, '音乐会 p01 开场.' + (mode === 'video' ? 'mp4' : 'm4a'));
    assert.equal(media.kind, mode);
    assert.equal(media.audioCodec, 'aac');
    assert.ok(audio('source').equals(expected), 'AAC packets must include every fragment in order');
    assert.ok(media.duration >= 1.15 && media.duration < 1.6, `duration ${media.duration}`);
    if (mode === 'video') {
      assert.equal(media.videoCodec, 'h264');
      // Sample the center of each fragment, checking for red, green, then blue.
      const rgb = ffmpeg('-i', 'source', '-vf', 'fps=5/2,scale=2:2', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-');
      assert.ok(rgb[0] > 200 && rgb[12 + 1] > 200 && rgb[24 + 2] > 200);
    }
    const bytes = updates.filter(u => !u[2]);
    assert.deepEqual([...new Set(bytes.map(u => u[3]))], ['1/3', '2/3', '3/3']);
    assert.ok(bytes.every(([n, size], i) => n >= (bytes[i - 1]?.[0] ?? 0) && size === total));
    assert.equal(bytes.at(-1)[0], total);
    assert.equal(existsSync(path + '.tracks'), false);
    await rm(path);
  }
});

test('Bilibili falls back to one complete lower quality when the HD fragments exceed the limit', { skip }, async t => {
  const { run, path, updates, total } = await setupBiliFlv(t);
  // The three 20 kB HD fragments each fit separately under this limit.
  const result = await run('bili-flv-fallback', 'video', { maxBytes: 50_000 }, bilibili);
  assert.ok((await inspectMedia({ path, ...result })).duration >= 1.15);
  assert.equal(updates.filter(u => !u[2]).at(-1)[0], total);
});

test('Bilibili enforces one FLV byte budget and removes partial downloads on failure', { skip }, async t => {
  const { run, path, total, updates } = await setupBiliFlv(t);
  for (const [scenario, maxBytes, reason, completed] of [
    ['bili-flv', total - 1, /2 GB/, null],
    ['bili-flv-unknown', total - 1, /2 GB/, '2/3'],
    ['bili-flv-failure', total, /Could not download/, '1/3'],
  ]) {
    updates.length = 0;
    await assert.rejects(run(scenario, 'video', { maxBytes }, bilibili), reason);
    if (completed) assert.ok(updates.some(u => u[3] === completed));
    else assert.deepEqual(updates, []);
    assert.equal(existsSync(path + '.tracks'), false);
    assert.equal(existsSync(path), false);
  }
});

test('Bilibili detects a short middle FLV even when HTTP size is unknown and its header is intact', { skip }, async t => {
  const { run, path, dir } = await setupBiliFlv(t);
  const file = join(dir, '2.flv');
  const before = await inspectMedia({ path: file });
  const offsets = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'packet=pos', '-of', 'csv=p=0', file],
    { encoding: 'utf8' }).trim().split('\n');
  await truncate(file, Number(offsets[Math.floor(offsets.length / 2)]));
  assert.equal((await inspectMedia({ path: file })).duration, before.duration);
  await assert.rejects(run('bili-flv-unknown', 'video', {}, bilibili), /complete/);
  assert.equal(existsSync(path + '.tracks'), false);
  assert.equal(existsSync(path), false);
});

test('Bilibili never publishes a cancelled or incomplete assembly', { skip }, async t => {
  const { run, path } = await setupBiliFlv(t);
  const controller = new AbortController();
  await assert.rejects(run('bili-flv', 'video', {
    signal: controller.signal, onStage: () => controller.abort(),
  }, bilibili), { name: 'AbortError' });
  assert.equal(existsSync(path + '.tracks'), false);
  assert.equal(existsSync(path), false);
  await assert.rejects(run('bili-flv-short', 'audio', {}, bilibili), /complete/);
  assert.equal(existsSync(path + '.tracks'), false);
  assert.equal(existsSync(path), false);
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
