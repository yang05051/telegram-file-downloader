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

// Media inputs are already-open seekable descriptors. Only the bot can
// supply a concat script, generated entirely from descriptor numbers.
async function run(program, args, paths, signal, output, concat = false) {
  signal?.throwIfAborted();
  const files = [];
  try {
    for (const path of paths) files.push(await open(path, 'r'));
    const limits = [
      '-threads', '2', '-max_pixels', '67108864', '-max_streams', '32',
      '-protocol_whitelist', 'fd',
    ];
    const inputs = concat ? [
      ...limits, '-format_whitelist', 'concat,flv,mov', '-f', 'concat', '-safe', '0', '-fd', '0', '-i', 'fd:',
    ] : files.flatMap((_, index) => [
      ...limits, '-format_whitelist', formats.join(','), '-fd', String(3 + index), '-i', 'fd:',
    ]);
    const child = spawn(program, ['-v', 'error', '-max_alloc', '268435456', ...inputs, ...args], {
      stdio: [concat ? 'pipe' : 'ignore', 'pipe', 'ignore', ...files.map(file => file.fd)],
      env: { PATH: process.env.PATH },
      timeout: program === 'ffprobe' && !args.includes('-show_packets') ? 20_000 : 3_600_000,
      signal, killSignal: 'SIGKILL',
    });
    if (concat) {
      // FFmpeg requires -safe 0 for per-file options. Never interpolate
      // a remote string, filename or URL into this script.
      const entries = files.map((_, i) => `file fd:\noption fd ${3 + i}\noption format_whitelist flv,mov\n`);
      child.stdin.on('error', () => child.kill('SIGKILL'));
      child.stdin.end('ffconcat version 1.0\n' + entries.join(''));
    }
    createInterface({ input: child.stdout }).on('line', output);
    const [code] = await once(child, 'close');
    if (code !== 0) throw new Error('Media process failed');
  } finally {
    await Promise.all(files.map(file => file.close()));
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
      'format=format_name,duration:format_tags=major_brand:' +
      'stream=codec_type,codec_name,width,height,channels,sample_aspect_ratio:' +
      'stream_disposition=attached_pic:stream_side_data=rotation:stream_tags=rotate',
    ], [path], signal, line => { json += line; });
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
    sampleAspectRatio: video?.sample_aspect_ratio,
    rotation: video?.side_data_list?.find(data => data.rotation != null)?.rotation ?? video?.tags?.rotate,
    duration: Number(format.duration) || null,
    videoCodec: video?.codec_name, audioCodec: audio?.codec_name,
  };
}

function conversion(media, separateAudio) {
  if (media.kind === 'photo') {
    const resize = "scale='min(2560,iw)':'min(2560,ih)':force_original_aspect_ratio=decrease";
    const pad = "pad='max(iw,ceil(ih/20))':'max(ih,ceil(iw/20))':(ow-iw)/2:(oh-ih)/2";
    return [['jpg', 'image/jpeg'], ['-frames:v', '1', '-vf', resize + ',' + pad, '-q:v', '3', '-f', 'image2pipe']];
  }
  const audio = media.audioCodec === 'aac' ? ['-c:a', 'copy'] :
    ['-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-ar', '48000'];
  if (media.kind === 'audio') return [['m4a', 'audio/mp4'], ['-map', '0:a:0', ...audio, '-f', 'ipod']];
  const filter = separateAudio ? 'pad=ceil(iw/2)*2:ceil(ih/2)*2' :
    "scale='min(1920,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2";
  const video = media.videoCodec === 'h264' ? ['-c:v', 'copy'] : [
    '-vf', filter, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', '23',
  ];
  return [['mp4', 'video/mp4'], [
    '-map', '0:V:0', '-map', separateAudio ? '1:a:0' : '0:a:0?',
    ...video, ...audio, '-movflags', '+faststart', '-f', 'mp4',
  ]];
}

async function convert(media, { inputs, path, maxBytes, signal, onProgress, concat = false }) {
  const [[extension, contentType], args] = conversion(media, !concat && inputs.length === 2);
  const limit = media.kind === 'photo' ? Math.min(PHOTO_LIMIT, maxBytes) : maxBytes;
  try {
    await run('ffmpeg', [
      '-nostdin', '-n', '-xerror', '-abort_on', 'empty_output_stream', '-progress', 'pipe:1',
      '-nostats', '-filter_threads', '2', '-map_metadata', '-1', '-map_chapters', '-1',
      ...args, '-threads', '2', '-fs', String(limit + 1), path,
    ], inputs, signal, line => {
      const match = /^out_time_us=(\d+)$/.exec(line);
      if (match) onProgress?.(Number(match[1]) / 1e6, media.duration);
    }, concat);
    const { size } = await stat(path);
    // -fs may exit successfully on truncation. Its threshold is one byte
    // above our inclusive limit, so any size-triggered stop fails this check.
    if (size > limit) throw new UserError('This file could not be converted within the upload size limit.');
    if (!size) throw new Error('Empty output');
    return { size, extension, contentType };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof UserError) throw error;
    throw new UserError('This file could not be converted for Telegram playback.');
  }
}

// With two sources, use video from the first and audio from the second. With
// only an audio source, discard any video stream and produce standalone M4A.
export async function assembleMedia({ videoPath, audioPath, path, maxBytes, signal, onProgress }) {
  signal?.throwIfAborted();
  if (!audioPath) throw new UserError('An audio source is required.');
  const audio = await inspectMedia({ path: audioPath, signal });
  if (!audio.audioCodec) throw new UserError('This source has no audio track.');
  const video = videoPath && await inspectMedia({ path: videoPath, signal });
  if (video && video.kind !== 'video') throw new UserError('This source has no video track.');
  const media = {
    kind: video ? 'video' : 'audio',
    audioCodec: audio.audioCodec, videoCodec: video?.videoCodec,
    duration: Math.max(video?.duration ?? 0, audio.duration ?? 0) || null,
  };
  const inputs = video ? [videoPath, audioPath] : [audioPath];
  return convert(media, { inputs, path, maxBytes, signal, onProgress });
}

// A truncated FLV can keep the original duration in its header. Read the
// timestamps too, retaining only counts and time bounds for each stream.
async function probeFragment(path, signal) {
  const streams = [];
  const packets = new Map();
  let duration, container;
  await run('ffprobe', [
    '-of', 'compact', '-show_packets', '-show_entries',
    'packet=stream_index,pts_time,duration_time:format=format_name,duration:' +
    'stream=index,codec_type,codec_name,width,height,channels,sample_rate,time_base:stream_disposition=attached_pic',
  ], [path], signal, line => {
    const [section, ...pairs] = line.split('|');
    const fields = Object.fromEntries(pairs.map(pair => pair.split('=')));
    if (section === 'packet') {
      const pts = Number(fields.pts_time);
      if (!Number.isFinite(pts)) return;
      const stats = packets.get(fields.stream_index) ?? { count: 0, start: pts, end: pts };
      stats.count++;
      stats.start = Math.min(stats.start, pts);
      stats.end = Math.max(stats.end, pts + (Number(fields.duration_time) || 0));
      packets.set(fields.stream_index, stats);
    } else if (section === 'stream') {
      streams.push(fields);
    } else if (section === 'format') {
      container = fields.format_name?.split(',')[0];
      duration = Number(fields.duration);
    }
  });
  const video = streams.find(s => s.codec_type === 'video' && s['disposition:attached_pic'] !== '1');
  const audio = streams.find(s => s.codec_type === 'audio');
  const v = packets.get(video?.index);
  const a = packets.get(audio?.index);
  return {
    container, duration, layout: JSON.stringify(streams),
    videoCodec: video?.codec_name, audioCodec: audio?.codec_name,
    videoPackets: v?.count, audioPackets: a?.count,
    videoSpan: v && v.end - v.start, audioSpan: a && a.end - a.start,
  };
}

// Legacy Bilibili FLVs restart their timestamps at every boundary. The
// concat demuxer puts the packets on one timeline before copying/encoding.
export async function assembleFragments({ inputs, mode, duration, durations, path, maxBytes, signal, onProgress }) {
  signal?.throwIfAborted();
  const incomplete = new UserError('Could not assemble the complete Bilibili video. Please try another link.');
  if (inputs.length < 2 || inputs.length !== durations.length) throw incomplete;
  // Allow a few frames for timestamp rounding and audio encoder delay.
  const tooShort = (actual, expected) => expected > 0 && !(actual >= expected - Math.min(0.2, expected / 4));
  async function probe(file) {
    try {
      return await probeFragment(file, signal);
    } catch {
      signal?.throwIfAborted();
      throw incomplete;
    }
  }
  const pieces = [];
  for (const [index, input] of inputs.entries()) {
    const part = await probe(input);
    if (!['flv', 'mov'].includes(part.container) || !part.videoCodec ||
        (index && part.layout !== pieces[0].layout) ||
        !(part.duration > 0) || tooShort(part.duration, durations[index]) ||
        tooShort(part.videoSpan, part.duration) || (part.audioCodec && tooShort(part.audioSpan, part.duration))) {
      throw incomplete;
    }
    if (mode === 'audio' && !part.audioCodec) throw new UserError('This source has no audio track.');
    pieces.push(part);
  }
  const sum = key => pieces.reduce((n, piece) => n + piece[key], 0);
  const media = { ...pieces[0], kind: mode, duration: sum('duration') };
  const result = await convert(media, { inputs, path, maxBytes, signal, onProgress, concat: true });
  const output = await probe(path);
  // A successful FFmpeg exit alone doesn't establish that the last fragment
  // was read. Copied streams must also retain every input packet.
  if (output.container !== 'mov' || !(output.duration > 0) || tooShort(output.duration, duration) ||
      tooShort(output.duration, media.duration) || (media.audioCodec && tooShort(output.audioSpan, media.duration)) ||
      (mode === 'video' && tooShort(output.videoSpan, media.duration)) ||
      (media.audioCodec === 'aac' && output.audioPackets !== sum('audioPackets')) ||
      (mode === 'video' && media.videoCodec === 'h264' && output.videoPackets !== sum('videoPackets'))) {
    throw incomplete;
  }
  return result;
}

// Telegram lays out the player using display dimensions. Correct the encoded
// horizontal axis for non-square pixels before applying a quarter turn.
function videoDimensions({ width, height, sampleAspectRatio, rotation }) {
  const [num, den] = sampleAspectRatio?.split(':').map(Number) ?? [];
  if (num > 0 && den > 0) width = Math.max(1, Math.round(width * num / den));
  if (Math.abs(rotation % 180) === 90) [width, height] = [height, width];
  return { width, height };
}

export async function prepareMedia(media, { path, size, maxBytes, signal, onProgress }) {
  signal?.throwIfAborted();
  if (size > maxBytes) throw new UserError('The file exceeds the upload limit.');
  const { kind: field, duration } = media;
  const method = 'send' + field[0].toUpperCase() + field.slice(1);
  const params = {};
  if (duration && field !== 'photo') params.duration = Math.ceil(duration);

  let file = { path, size, filename: media.filename, contentType: media.contentType };
  if (media.needsConversion) {
    const output = path + '.media';
    const result = await convert(media, { inputs: [path], path: output, maxBytes, signal, onProgress });
    file = { path: output, size: result.size, ...named(media.filename, [result.extension, result.contentType]) };
  }

  if (field === 'video') {
    // FFmpeg can resize or auto-rotate the output during conversion.
    const video = media.needsConversion ? await inspectMedia({ path: file.path, signal }) : media;
    if (video.kind !== 'video') throw new UserError('This file could not be converted for Telegram playback.');
    Object.assign(params, videoDimensions(video));
    if (media.needsConversion) params.supports_streaming = true;
  }
  return { ...file, method, field, params };
}
