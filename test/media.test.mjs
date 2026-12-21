import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { UserError } from '../src/errors.mjs';
import { assembleMedia, inspectMedia, prepareMedia } from '../src/media.mjs';

const maxBytes = 2_000_000_000;
const skip = spawnSync('ffmpeg', ['-version']).error && 'Install FFmpeg or run the Docker test stage';
const video = ['-f', 'lavfi', '-i', 'color=red:size=64x48:duration=0.3'];
const audio = ['-f', 'lavfi', '-i', 'sine=duration=0.3'];

async function fixture(t, ext, args) {
  const dir = await mkdtemp(join(tmpdir(), 'media-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'content');
  const filename = 'sample.' + ext;
  execFileSync('ffmpeg', ['-v', 'error', ...args, '-threads', '1', join(dir, filename)]);
  await rename(join(dir, filename), path);
  return { path, filename, size: (await stat(path)).size, maxBytes };
}

test('an already cancelled request never launches an inspection or conversion', async () => {
  const signal = AbortSignal.abort();
  await assert.rejects(inspectMedia({ signal }), { name: 'AbortError' });
  await assert.rejects(prepareMedia({}, { signal }), { name: 'AbortError' });
  await assert.rejects(assembleMedia({ signal }), { name: 'AbortError' });
});

test('forwards native formats to the appropriate Telegram method without copying', { skip }, async t => {
  for (const [ext, args, method, field] of [
    ['png', [...video, '-frames:v', '1'], 'sendPhoto', 'photo'],
    ['jpg', [...video, '-frames:v', '1'], 'sendPhoto', 'photo'],
    ['gif', video, 'sendAnimation', 'animation'],
    ['mp4', [...video, ...audio], 'sendVideo', 'video'],
    ['m4a', audio, 'sendAudio', 'audio'],
    ['mp3', [...audio, ...video, '-c:v', 'mjpeg', '-frames:v', '1', '-disposition:v', 'attached_pic'], 'sendAudio', 'audio'],
  ]) {
    await t.test(ext, async t => {
      const input = await fixture(t, ext, args);
      const media = await inspectMedia({ ...input, filename: '../test\r\n".exe', contentType: 'text/html' });
      assert.equal(media.kind, field);
      assert.equal(media.filename, 'test.' + ext);
      const upload = await prepareMedia(media, input);
      assert.equal(upload.method, method);
      assert.equal(upload.field, field);
      assert.equal(upload.path, input.path);
      assert.equal(upload.size, input.size);
    });
  }
});

test('converts non-native media in the job folder and preserves the original', { skip }, async t => {
  for (const [ext, args, target] of [
    ['bmp', [...video, '-frames:v', '1'], 'jpg'],
    ['wav', audio, 'm4a'],
    ['webm', [...video, ...audio, '-c:v', 'libvpx', '-c:a', 'libopus'], 'mp4'],
  ]) {
    await t.test(ext, async t => {
      const input = await fixture(t, ext, args);
      const media = await inspectMedia(input);
      assert.equal(media.needsConversion, true);
      const progress = [];
      const upload = await prepareMedia(media, {
        ...input, onProgress: (seconds, duration) => progress.push([seconds, duration]),
      });
      assert.notEqual(upload.path, input.path);
      assert.equal((await stat(input.path)).size, input.size);
      assert.equal(upload.filename, 'sample.' + target);
      assert.equal(upload.field, media.kind);
      assert.equal((await inspectMedia(upload)).needsConversion, false);
      if (media.duration) assert.ok(progress.some(([s, d]) => s > 0 && d === media.duration));
    });
  }
});

test('prepares large photos and refuses truncated conversions', { skip }, async t => {
  const photo = await fixture(t, 'png', [...video, '-frames:v', '1']);
  assert.equal((await inspectMedia({ ...photo, size: 10_000_001 })).needsConversion, true);
  await assert.rejects(prepareMedia(await inspectMedia(photo), { ...photo, maxBytes: 10 }), UserError);
  const input = await fixture(t, 'ogg', [...audio, '-c:a', 'libopus', '-b:a', '24k']);
  const media = await inspectMedia(input);
  await assert.rejects(prepareMedia(media, { ...input, maxBytes: input.size }), /could not be converted/);
});

test('rejects non-media and playlist inputs regardless of their declared type', { skip }, async t => {
  const input = await fixture(t, 'mp4', video);
  for (const invalid of ['<html></html>', '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\nsegment.ts\n#EXT-X-ENDLIST\n']) {
    await writeFile(input.path, invalid);
    await assert.rejects(inspectMedia({ ...input, contentType: 'video/mp4' }), UserError);
  }
});

function packets(path, stream, format) {
  return execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-map', stream, '-c', 'copy', '-f', format, 'pipe:1']);
}

test('joins separate MP4 and M4A tracks and extracts AAC without re-encoding', { skip }, async t => {
  const { path: videoPath } = await fixture(t, 'mp4', video);
  const { path: audioPath } = await fixture(t, 'm4a', audio);
  const path = videoPath + '-merged';
  const progress = [];
  const merged = await assembleMedia({
    videoPath, audioPath, path, maxBytes, onProgress: (s, d) => progress.push([s, d]),
  });
  assert.deepEqual(merged, { size: (await stat(path)).size, contentType: 'video/mp4', extension: 'mp4' });
  assert.ok(progress.some(([s, d]) => s > 0 && d > 0));
  assert.deepEqual(packets(path, '0:v', 'h264'), packets(videoPath, '0:v', 'h264'));
  assert.deepEqual(packets(path, '0:a', 'adts'), packets(audioPath, '0:a', 'adts'));

  const output = path + '-audio';
  const extracted = await assembleMedia({ audioPath: path, path: output, maxBytes });
  assert.deepEqual(extracted, { size: (await stat(output)).size, contentType: 'audio/mp4', extension: 'm4a' });
  const track = await inspectMedia({ path: output });
  assert.equal(track.kind, 'audio');
  assert.equal(track.videoCodec, undefined);
  assert.deepEqual(packets(output, '0:a', 'adts'), packets(audioPath, '0:a', 'adts'));
});

test('transcodes VP8 and Opus tracks to H.264 and AAC when merging', { skip }, async t => {
  const { path: videoPath } = await fixture(t, 'webm', [...video, '-c:v', 'libvpx']);
  const { path: audioPath } = await fixture(t, 'webm', [...audio, '-c:a', 'libopus']);
  const path = videoPath + '-merged';
  await assembleMedia({ videoPath, audioPath, path, maxBytes });
  const merged = await inspectMedia({ path });
  assert.equal(merged.kind, 'video');
  assert.equal(merged.videoCodec, 'h264');
  assert.equal(merged.audioCodec, 'aac');
  assert.equal(merged.width, 64);
  assert.equal(merged.height, 48);
  await assert.rejects(assembleMedia({ audioPath, path: path + '-small', maxBytes: 100 }), UserError);
});

test('rejects missing audio and video streams before assembly', { skip }, async t => {
  const { path: silent } = await fixture(t, 'mp4', video);
  const { path: audioPath } = await fixture(t, 'wav', audio);
  const path = silent + '-output';
  await assert.rejects(assembleMedia({ audioPath: silent, path, maxBytes }), /no audio track/);
  await assert.rejects(assembleMedia({ videoPath: audioPath, audioPath, path, maxBytes }), /no video track/);
  await assert.rejects(stat(path), { code: 'ENOENT' });
});
