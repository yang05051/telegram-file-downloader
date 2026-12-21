import dns from 'node:dns';
import { createWriteStream } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { pipeline } from 'node:stream/promises';
import { UserError } from './errors.mjs';

export class WebPageError extends UserError {}

const TIMEOUT = 30_000;
const PUBLIC_ONLY = 'Please send a public HTTP or HTTPS link.';
const TOO_LARGE = 'The file exceeds the 2 GB download limit.';
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

// Exclude special-purpose addresses, including mapped IPv4 and transition
// networks. The only accepted IPv6 range is global unicast (2000::/3).
const blocked = new BlockList();
for (const subnet of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.31.196.0/24',
  '192.52.193.0/24', '192.88.99.0/24', '192.168.0.0/16', '192.175.48.0/24',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3',
  '2001::/23', '2001:db8::/32', '2002::/16', '2620:4f:8000::/48', '3fff::/20',
]) {
  const [ip, bits] = subnet.split('/');
  blocked.addSubnet(ip, Number(bits), isIP(ip) === 6 ? 'ipv6' : 'ipv4');
}
blocked.addAddress('168.63.129.16'); // Azure platform virtual IP
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

function isPublic(ip) {
  if (isIP(ip) === 4) return !blocked.check(ip);
  return isIP(ip) === 6 && globalV6.check(ip, 'ipv6') && !blocked.check(ip, 'ipv6');
}

export function parseUrl(text) {
  const value = String(text).trim();
  const url = URL.parse(value);
  if (!url || !/^https?:\/\//i.test(value) || /\s/.test(value) || url.username || url.password) {
    throw new UserError(PUBLIC_ONLY);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  // Node bypasses lookup entirely for IP literals.
  if ((isIP(host) && !isPublic(host)) || /(^|\.)(localhost|local)\.?$/i.test(host)) {
    throw new UserError(PUBLIC_ONLY);
  }
  return url;
}

// Validate the same addresses that the socket will use, with no second DNS
// resolution between validation and connection. Run this on every redirect.
function publicLookup(host, options, callback) {
  dns.lookup(host, { ...options, all: true }, (error, records) => {
    if (error) return callback(error);
    if (!records.length || records.some(({ address }) => !isPublic(address))) {
      return callback(new UserError(PUBLIC_ONLY));
    }
    if (options.all) return callback(null, records);
    callback(null, records[0].address, records[0].family);
  });
}

function get(url, signal) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const request = client.get(url, {
      agent: false,
      lookup: publicLookup,
      signal,
      timeout: TIMEOUT,
      headers: { 'Accept-Encoding': 'identity', 'User-Agent': 'TelegramFileDownloader/1.0' },
    });
    const expire = () => request.destroy(new UserError('The source timed out. Please try again.'));
    // Socket idle timeouts alone do not cover DNS or slow response headers.
    const deadline = setTimeout(expire, TIMEOUT);
    request.once('timeout', expire);
    request.once('error', error => {
      clearTimeout(deadline);
      reject(error);
    });
    request.once('response', response => {
      clearTimeout(deadline);
      resolve(response);
    });
  });
}

// Resolve just one hop. The caller checks the destination against its own
// supported sites before deciding whether to make another request.
export async function redirectTarget(input, signal) {
  const url = parseUrl(input);
  let response;
  try {
    signal?.throwIfAborted();
    response = await get(url, signal);
    signal?.throwIfAborted();
    if (!REDIRECTS.has(response.statusCode) || !response.headers.location) {
      throw new UserError('The short link did not redirect. Please send the full video link.');
    }
    return parseUrl(new URL(response.headers.location, url));
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof UserError) throw error;
    throw new UserError('Could not resolve the short link. Please send the full video link.');
  } finally {
    response?.destroy();
  }
}

function decode(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

// Used only as a display name for Telegram. The on-disk path is caller-owned.
function suggestedName(url, disposition = '') {
  const utf8 = disposition.match(/;\s*filename\*\s*=\s*utf-8'[^']*'([^;]+)/i);
  const plain = disposition.match(/;\s*filename\s*=\s*(?:"([^"]*)"|([^;]+))/i);
  const name = (utf8 && decode(utf8[1])) || plain?.[1] || plain?.[2] || decode(url.pathname.split('/').pop());
  const base = name.normalize('NFKC').split(/[\\/]/).pop().replace(/[\p{C}<>:"|?*]/gu, '_');
  return Array.from(base).slice(-60).join('').trim().replace(/^\.+/, '') || 'download';
}

async function pagePrefix(response) {
  const prefix = Buffer.alloc(1024 * 1024);
  let used = 0;
  for await (const chunk of response) {
    used += chunk.copy(prefix, used);
    if (used === prefix.length) break;
  }
  return prefix.toString('utf8', 0, used);
}

async function save(response, url, path, contentType, { maxBytes, signal, onProgress }) {
  const headers = response.headers;
  const total = headers['content-length'] === undefined ? null : Number(headers['content-length']);
  if (total > maxBytes) throw new UserError(TOO_LARGE);
  let size = 0;
  await pipeline(
    response,
    async function* (chunks) {
      for await (const chunk of chunks) {
        size += chunk.length;
        if (size > maxBytes) throw new UserError(TOO_LARGE);
        onProgress?.(size, total);
        yield chunk;
      }
    },
    createWriteStream(path, { flags: 'wx', mode: 0o600 }),
    { signal },
  );
  if (!size || (total !== null && size !== total)) {
    throw new UserError('The download was empty or incomplete. Please try another link.');
  }
  return { filename: suggestedName(url, headers['content-disposition']), contentType, size, finalUrl: url };
}

export async function download(input, path, options) {
  let url = parseUrl(input);
  let { signal, resolvePage } = options;
  try {
    let redirects = 0;
    while (redirects <= 5) {
      signal?.throwIfAborted();
      const response = await get(url, signal);
      try {
        const { headers, statusCode } = response;
        if (REDIRECTS.has(statusCode) && headers.location) {
          url = parseUrl(new URL(headers.location, url));
          redirects++;
          continue;
        }
        if (statusCode !== 200) {
          throw new UserError(`The source returned HTTP ${statusCode}. Please try another link.`);
        }
        if (headers['content-encoding'] && headers['content-encoding'].toLowerCase() !== 'identity') {
          throw new UserError('The source returned compressed data. Please try another link.');
        }
        const type = headers['content-type']?.split(';')[0].trim().toLowerCase() || 'application/octet-stream';
        if (type === 'text/html' || type === 'application/xhtml+xml') {
          const media = resolvePage?.(await pagePrefix(response), url);
          if (!media) throw new WebPageError('That link opens a web page. Please send a direct media link.');
          resolvePage = undefined; // Follow at most one embedded media link.
          url = parseUrl(new URL(media, url));
          continue;
        }
        if (/^(text\/|application\/(json|xml)$)/.test(type)) {
          throw new UserError('Please send a direct link to an image, video or audio file.');
        }
        return await save(response, url, path, type, options);
      } finally {
        response.destroy();
      }
    }
    throw new UserError('The link redirected too many times.');
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof UserError) throw error;
    // Network and filesystem errors can include signed URLs or server paths.
    throw new UserError('Could not download the file. Please try another public link.');
  }
}
