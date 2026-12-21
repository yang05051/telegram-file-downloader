import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { open, stat } from 'node:fs/promises';
import { basename, parse } from 'node:path';
import { createInterface } from 'node:readline';
import { UserError } from './errors.mjs';

const PHOTO_LIMIT = 10_000_000;
const images = {
  jpeg_pipe: ['jpg', 'image/jpeg'],
  png_pipe: ['png', 'image/png'],
  bmp_pipe: ['bmp', 'image/bmp'],
  tiff_pipe: ['tiff', 'image/tiff'],
  webp_pipe: ['webp', 'image/webp'],
};
const containers = {
  gif: ['gif', 'image/gif'],
  apng: ['apng', 'image/apng'],
  mp3: ['mp3', 'audio/mpeg'],
  flac: ['flac', 'audio/flac'],
  aac: ['aac', 'audio/aac'],
  wav: ['wav', 'audio/wav'],
  aiff: ['aiff', 'audio/aiff'],
  avi: ['avi', 'video/x-msvideo'],
  flv: ['flv', 'video/x-flv'],
  mpeg: ['mpg', 'video/mpeg'],
  mpegts: ['ts', 'video/mp2t'],
};
const formats = [...Object.keys(images), ...Object.keys(containers), 'mov', 'matroska', 'asf', 'ogg'];

// Only the already-open input descriptor is readable by the demuxers. It is
// seekable (important for MP4), but cannot resolve external files or playlists.
const input = [
  '-v', 'error', '-max_alloc', '268435456', '-threads', '2', '-max_pixels', '67108864',
  '-max_streams', '32', '-protocol_whitelist', 'fd', '-format_whitelist', formats.join(','),
  '-i', 'fd:',
];

async function run(program, args, path, signal, output) {
  signal?.throwIfAborted();
  const file = await open(path, 'r');
  try {
    const child = spawn(program, args, {
      stdio: [file.fd, 'pipe', 'ignore'],
      env: { PATH: process.env.PATH },
      timeout: program === 'ffprobe' ? 20_000 : 3_600_000,
      signal, killSignal: 'SIGKILL',
    });
    createInterface({ input: child.stdout }).on('line', output);
    const [code] = await once(child, 'close');
    if (code !== 0) throw new Error('Media process failed');
  } finally {
    await file.close();
  }
}

function named(filename, [extension, contentType]) {
  const stem = parse(basename(filename || '')).name
    .replace(/[\p{Cc}\p{Cf}\\/:"<>|?*]/gu, '').trim().replace(/^\.+/, '').slice(0, 120);
  return { filename: `${stem || 'media'}.${extension}`, contentType };
}

function fileType(format, brand, audio, filename) {
  if (format === 'mov') {
    if (brand === 'avif') return ['avif', 'image/avif'];
    if (['heic', 'heix', 'mif1'].includes(brand)) return ['heic', 'image/heic'];
    if (brand === 'qt') return ['mov', 'video/quicktime'];
    if (brand.startsWith('3g')) return ['3gp', audio ? 'audio/3gpp' : 'video/3gpp'];
    return audio ? ['m4a', 'audio/mp4'] : ['mp4', 'video/mp4'];
  }
  if (format === 'matroska') {
    if (/\.webm$/i.test(filename)) return ['webm', audio ? 'audio/webm' : 'video/webm'];
    return audio ? ['mka', 'audio/x-matroska'] : ['mkv', 'video/x-matroska'];
  }
  if (format === 'asf') return audio ? ['wma', 'audio/x-ms-wma'] : ['wmv', 'video/x-ms-wmv'];
  if (format === 'ogg') return audio ? ['ogg', 'audio/ogg'] : ['ogv', 'video/ogg'];
  return images[format] || containers[format];
}

export async function inspectMedia({ path, filename, size, signal }) {
  const invalid = new UserError('Please send a link to a supported photo, video or audio file.');
  let metadata;
  let json = '';
  try {
    await run('ffprobe', [
      '-of', 'json', '-show_entries',
      'format=format_name,duration:format_tags=major_brand:stream=codec_type,codec_name,width,height,channels:stream_disposition=attached_pic',
      ...input,
    ], path, signal, line => { json += line; });
    metadata = JSON.parse(json);
  } catch (error) {
    signal?.throwIfAborted();
    if (error.code === 'ENOENT') throw new UserError('Media inspection is unavailable on this server.');
    throw invalid;
  }

  const { format, streams } = metadata;
  if (!format?.format_name || !streams?.length) throw invalid;
  const container = format.format_name.split(',')[0];
  const video = streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic && s.width && s.height);
  const audio = streams.find(s => s.codec_type === 'audio' && s.channels);
  if (!video && !audio) throw invalid;
  const brand = format.tags?.major_brand?.trim() || '';
  const type = fileType(container, brand, !video, filename);
  if (!type) throw invalid;
  const [ext, mime] = type;
  const { width, height } = video || {};
  let kind, needsConversion;
  if (ext === 'gif' || ext === 'apng') {
    kind = 'animation';
    needsConversion = ext !== 'gif';
  } else if (mime.startsWith('image/')) {
    kind = 'photo';
    needsConversion = !['jpg', 'png'].includes(ext) || size > PHOTO_LIMIT ||
      width + height > 10_000 || Math.max(width, height) > Math.min(width, height) * 20;
  } else if (video) {
    kind = 'video';
    needsConversion = ext !== 'mp4';
  } else {
    kind = 'audio';
    needsConversion = !['mp3', 'm4a'].includes(ext);
  }

  return {
    kind, ...named(filename, type), needsConversion, width, height,
    duration: Number(format.duration) || null,
    videoCodec: video?.codec_name, audioCodec: audio?.codec_name,
  };
}

function conversion(media) {
  if (media.kind === 'photo') {
    const resize = "scale='min(2560,iw)':'min(2560,ih)':force_original_aspect_ratio=decrease";
    const pad = "pad='max(iw,ceil(ih/20))':'max(ih,ceil(iw/20))':(ow-iw)/2:(oh-ih)/2";
    return [['jpg', 'image/jpeg'], ['-frames:v', '1', '-vf', resize + ',' + pad, '-q:v', '3']];
  }
  const audio = media.audioCodec === 'aac' ? ['-c:a', 'copy'] :
    ['-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-ar', '48000'];
  if (media.kind === 'audio') return [['m4a', 'audio/mp4'], ['-map', '0:a:0', ...audio]];
  const video = media.videoCodec === 'h264' ? ['-c:v', 'copy'] : [
    '-vf', "scale='min(1920,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', '23',
  ];
  return [['mp4', 'video/mp4'], ['-map', '0:V:0', '-map', '0:a:0?', ...video, ...audio, '-movflags', '+faststart']];
}

export async function prepareMedia(media, { path, size, maxBytes, signal, onProgress }) {
  signal?.throwIfAborted();
  if (size > maxBytes) throw new UserError('The file exceeds the upload limit.');
  const { kind: field, duration } = media;
  const method = 'send' + field[0].toUpperCase() + field.slice(1);
  const params = {};
  if (duration && field !== 'photo') params.duration = Math.ceil(duration);
  if (field === 'video' && media.needsConversion) params.supports_streaming = true;
  if (!media.needsConversion) {
    return { path, size, filename: media.filename, contentType: media.contentType, method, field, params };
  }

  const [type, args] = conversion(media);
  const output = `${path}.media.${type[0]}`;
  const limit = field === 'photo' ? Math.min(PHOTO_LIMIT, maxBytes) : maxBytes;
  try {
    await run('ffmpeg', [
      '-nostdin', '-n', '-xerror', '-progress', 'pipe:1', '-nostats', '-filter_threads', '2',
      ...input, '-map_metadata', '-1', '-map_chapters', '-1', ...args, '-threads', '2',
      '-fs', String(limit), output,
    ], path, signal, line => {
      const match = /^out_time_us=(\d+)$/.exec(line);
      if (match) onProgress?.(Number(match[1]) / 1e6, duration);
    });
    const converted = await stat(output);
    // -fs can exit successfully with a truncated output at or just above the limit.
    if (!converted.size || converted.size >= limit) throw new Error('Invalid conversion size');
    return { path: output, size: converted.size, ...named(media.filename, type), method, field, params };
  } catch {
    signal?.throwIfAborted();
    throw new UserError('This file could not be converted for Telegram playback.');
  }
}
