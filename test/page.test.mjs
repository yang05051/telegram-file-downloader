import assert from 'node:assert/strict';
import test from 'node:test';
import { resolvePage } from '../src/page.mjs';

const page = new URL('https://example.org/watch/123');
const resolve = html => resolvePage(html, page)?.href ?? null;

test('prefers a direct media source and respects the first base URL and HTML escaping', () => {
  assert.equal(resolve(`
    <base href="../files/"><base href="https://other.example/">
    <meta property="og:video" content="/embed">
    <video poster="/thumb.jpg">
      <source src="playlist.m3u8">
      <source src="movie.mp4?a=1&amp;b=2">
    </video>
  `), 'https://example.org/files/movie.mp4?a=1&b=2');
  assert.equal(resolve('<audio src="song.mp3"></audio>'), 'https://example.org/watch/song.mp3');
  assert.equal(resolve('<audio><source src="//cdn.example/song.flac"></audio>'), 'https://cdn.example/song.flac');
});

test('recognizes Open Graph video, music and image properties and Twitter streams', () => {
  for (const property of ['og:video', 'og:video:secure_url', 'og:audio:url', 'og:image', 'twitter:player:stream']) {
    assert.equal(resolve(`<META NAME="${property}" CONTENT="/content">`), 'https://example.org/content');
  }
});

test('does not send a poster or cover when the player has no downloadable source', () => {
  for (const player of [
    '<video src="blob:https://example.org/media"></video>',
    '<audio><source type="application/x-mpegurl" src="playlist"></audio>',
    '<meta property="og:type" content="video.movie">',
    '<meta property="og:video" content="/embed"><meta property="og:video:type" content="text/html">',
    '<meta name="twitter:card" content="player">',
  ]) {
    assert.equal(resolve(`<meta property="og:image" content="poster.jpg">${player}`), null);
  }
});

test('ignores unrelated images, scripts, invalid schemes and content beyond the parser limit', () => {
  for (const html of [
    '<picture><source src="other.jpg"></picture><img src="banner.jpg">',
    '<meta property="og:image" content="/img/site-logo.png">',
    '<script>const template = \'<video src="hidden.mp4">\';</script>',
    '<audio src="file:///private.mp3"></audio>',
    ' '.repeat(1024 * 1024) + '<video src="/late.mp4">',
  ]) {
    assert.equal(resolve(html), null);
  }
});
