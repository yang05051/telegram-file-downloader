import assert from 'node:assert/strict';
import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { download, parseUrl, redirectTarget, WebPageError } from '../src/download.mjs';
import { UserError } from '../src/errors.mjs';

const source = 'http://media.example/song.mp3?signature=secret';

async function setup(t, ...responses) {
  const dir = await mkdtemp(join(tmpdir(), 'download-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Mock just the HTTP boundary. Keep real filesystem writes and backpressure.
  const get = t.mock.method(http, 'get', () => {
    const request = new EventEmitter();
    const { statusCode = 200, headers = {}, chunks = [] } = responses.shift();
    const body = Readable.from(chunks.map(chunk => Buffer.from(chunk)));
    queueMicrotask(() => request.emit('response', Object.assign(body, { statusCode, headers })));
    return request;
  });
  return { path: join(dir, 'payload'), get };
}

test('accepts public URLs, rejects local IPs, URL credentials and non-HTTP URLs', () => {
  assert.equal(parseUrl('  https://example.org:8443/a  ').port, '8443');
  assert.equal(parseUrl('http://[2606:4700::1111]/').hostname, '[2606:4700::1111]');
  for (const url of [
    'file:///etc/passwd', 'ftp://example.com', 'https://me:p@example.com', 'http://localhost.',
    'http://127.1', 'http://2130706433', 'http://0x7f000001', 'http://169.254.169.254/',
    'http://10.0.0.1', 'http://192.168.0.1', 'http://100.64.0.1', 'http://172.31.1.2',
    'http://[::1]', 'http://[::ffff:127.0.0.1]', 'http://[2002:7f00:1::]', 'http://[fc00::1]',
    'https://one.example https://two.example',
  ]) {
    assert.throws(() => parseUrl(url), UserError, url);
  }
});

test('socket lookup rejects DNS responses containing a private address', async t => {
  t.mock.method(dns, 'lookup', (host, options, callback) => {
    queueMicrotask(() => callback(null, [
      { family: 4, address: '1.1.1.1' },
      { family: 4, address: '127.0.0.1' },
    ]));
  });
  await assert.rejects(download(source, 'unused', { maxBytes: 10 }), /public HTTP/);
  await assert.rejects(redirectTarget(source), /public HTTP/);
});

test('short links return a single hop and reject missing or malformed destinations', async t => {
  const { get } = await setup(t,
    { statusCode: 308, headers: { location: '/watch' } },
    { statusCode: 302, headers: { location: 'file:///tmp/item' } },
    { statusCode: 302, headers: { location: 'https://[invalid?secret' } },
    { statusCode: 200, chunks: ['a page'] },
    { statusCode: 301 },
  );
  assert.equal((await redirectTarget(source)).href, 'http://media.example/watch');
  assert.equal(get.mock.callCount(), 1);
  for (let i = 0; i < 4; i++) {
    await assert.rejects(redirectTarget(source), error =>
      error instanceof UserError && !error.message.includes('secret'));
  }
});

test('short links propagate cancellation and sanitize transport errors', async t => {
  const controller = new AbortController();
  t.mock.method(http, 'get', (url, { signal }) => {
    const request = new EventEmitter();
    queueMicrotask(() => {
      if (signal) controller.abort(new UserError('Cancelled by caller'));
      request.emit('error', new Error('Failed to fetch ' + url));
    });
    return request;
  });
  await assert.rejects(redirectTarget(source, controller.signal), /Cancelled by caller/);
  await assert.rejects(redirectTarget(source), error =>
    error instanceof UserError && !error.message.includes('secret'));
});

test('follows relative redirects and streams a file at the exact limit', async t => {
  const { path, get } = await setup(t,
    { statusCode: 302, headers: { location: '/music/track' } },
    {
      headers: {
        'content-type': 'Audio/MPEG; charset=binary',
        'content-length': '6',
        'content-disposition': "attachment; filename=backup; filename*=UTF-8''..%2Fcaf%C3%A9%0D%0A.mp3",
      },
      chunks: ['abc', 'def'],
    },
  );
  const progress = [];
  const result = await download(source, path, { maxBytes: 6, onProgress: (...entry) => progress.push(entry) });
  assert.equal(get.mock.callCount(), 2);
  assert.equal(result.finalUrl.href, 'http://media.example/music/track');
  assert.equal(result.contentType, 'audio/mpeg');
  assert.equal(result.filename, 'café__.mp3');
  assert.equal(result.size, 6);
  assert.equal(await readFile(path, 'utf8'), 'abcdef');
  assert.deepEqual(progress, [[3, 6], [6, 6]]);
});

test('validates redirects before making the next request', async t => {
  const { path, get } = await setup(t, { statusCode: 307, headers: { location: '//127.0.0.1:8081/' } });
  await assert.rejects(download(source, path, { maxBytes: 6 }), /public HTTP/);
  assert.equal(get.mock.callCount(), 1);
});

test('resolves a single embedded media link relative to the final page URL, reading at most 1 MiB', async t => {
  const { path } = await setup(t,
    { statusCode: 301, headers: { location: '/pages/watch' } },
    {
      headers: { 'content-type': 'text/html', 'content-length': String(2 ** 21) },
      chunks: ['<video>', 'x'.repeat(2 ** 21 - 7)],
    },
    { headers: { 'content-type': 'video/mp4' }, chunks: ['data'] },
  );
  const resolvePage = t.mock.fn(() => 'clip.mp4');
  const result = await download(source, path, { maxBytes: 4, resolvePage });
  const [html, pageUrl] = resolvePage.mock.calls[0].arguments;
  assert.equal(html.length, 2 ** 20);
  assert.ok(html.startsWith('<video>'));
  assert.equal(pageUrl.href, 'http://media.example/pages/watch');
  assert.equal(result.finalUrl.href, 'http://media.example/pages/clip.mp4');
  assert.equal(await readFile(path, 'utf8'), 'data');
});

test('rejects unsafe, missing or nested media links from pages', async t => {
  const page = { headers: { 'content-type': 'application/xhtml+xml' }, chunks: ['<html>'] };
  const { path } = await setup(t, page, page, page, page);
  const resolve = resolvePage => download(source, path, { maxBytes: 6, resolvePage });
  await assert.rejects(resolve(() => 'http://[::1]/internal'), /public HTTP/);
  await assert.rejects(resolve(() => null), WebPageError);
  const nested = t.mock.fn(() => '/another-page');
  await assert.rejects(resolve(nested), WebPageError);
  assert.equal(nested.mock.callCount(), 1);
});

test('rejects HTML, source errors and oversized headers before opening a file', async t => {
  const { path } = await setup(t,
    { headers: { 'content-type': 'text/html; charset=UTF-8' } },
    { headers: { 'content-type': 'text/plain' } },
    { statusCode: 403 },
    { headers: { 'content-length': '7' } },
  );
  for (const error of [WebPageError, /direct link/, /HTTP 403/, /2 GB/]) {
    await assert.rejects(download(source, path, { maxBytes: 6 }), error);
  }
  await assert.rejects(readFile(path), { code: 'ENOENT' });
});

test('enforces the byte limit even when the total is unknown', async t => {
  const { path } = await setup(t, { chunks: ['abc', 'def'] });
  const progress = [];
  await assert.rejects(download(source, path, {
    maxBytes: 5,
    onProgress: (...entry) => progress.push(entry),
  }), /2 GB/);
  assert.deepEqual(progress, [[3, null]]);
});

test('unknown lengths work, query strings are omitted from suggested names', async t => {
  const { path } = await setup(t, { chunks: ['abc'] });
  const result = await download(new URL(source), path, { maxBytes: 10 });
  assert.equal(result.filename, 'song.mp3');
  assert.equal(result.size, 3);
});

test('caller can cancel a download in progress', async t => {
  const { path } = await setup(t, { chunks: ['abc', 'def'] });
  const controller = new AbortController();
  await assert.rejects(download(source, path, {
    signal: controller.signal,
    maxBytes: 10,
    onProgress: () => controller.abort(),
  }), { name: 'AbortError' });
});
