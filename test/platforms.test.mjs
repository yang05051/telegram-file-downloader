import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import test from 'node:test';
import { UserError } from '../src/errors.mjs';
import { bilibiliUrl, socialPlatform } from '../src/platforms.mjs';

const examples = {
  Bilibili: [
    'www.bilibili.com/video/BV1xx411c7mD/', 'bilibili.com/video/av123456?p=2',
    'm.bilibili.com/video/BV1xx411c7mD?share_source=copy', 'b23.tv/Ab9cD0e',
  ],
  YouTube: [
    'www.youtube.com/watch?v=abc123-_456&list=PL123',
    'music.youtube.com/watch?v=abc123-_456',
    'm.youtube.com/shorts/abc123-_456?feature=share',
    'youtu.be/abc123-_456?t=15',
    'youtube.com/embed/abc123-_456',
  ],
  Instagram: [
    'instagram.com/reel/CDE_f1-/', 'www.instagram.com/p/abc/?img_index=2',
    'm.instagram.com/reels/abc', 'instagram.com/creator.name/p/abc/',
  ],
  TikTok: [
    'vm.tiktok.com/ZMxyz/', 'vt.tiktok.com/ZMxyz', 'www.tiktok.com/t/ZMxyz',
    'www.tiktok.com/@creator.name/video/12345', 'm.tiktok.com/@name/photo/12345',
  ],
  Facebook: [
    'fb.watch/abc-9/', 'm.facebook.com/watch/?v=123', 'www.facebook.com/reel/567/',
    'facebook.com/share/v/a2b/', 'facebook.com/share/r/a2b/', 'facebook.com/share/p/a2b/',
    'web.facebook.com/name/videos/123', 'facebook.com/groups/123/posts/456/',
    'facebook.com/photo.php?fbid=123', 'facebook.com/story.php?story_fbid=pfbidABC',
  ],
  X: [
    't.co/aBC9', 'x.com/user_name/status/123?s=20', 'mobile.twitter.com/author/status/456/video/1',
    'www.x.com/i/web/status/123', 'twitter.com/author/status/123/photo/2',
  ],
};

for (const [platform, urls] of Object.entries(examples)) {
  test(`recognizes individual ${platform} links`, () => {
    for (const url of urls) assert.equal(socialPlatform('https://' + url), platform, url);
  });
}

test('accepts a URL object with a standard port', () => {
  assert.equal(socialPlatform(new URL('https://WWW.YOUTUBE.COM:443/watch?v=abc123-_456')), 'YouTube');
});

test('rejects non-public links, nonstandard ports, profiles, searches and playlist pages', () => {
  for (const url of [
    'https://www.bilibili.com:8443/video/av123', 'https://b23.tv:444/token',
    'https://bilibili.com/video/BV1234', 'https://m.bilibili.com/video/av0',
    'https://bilibili.com/video/av123/more', 'https://b23.tv/abc/extra',
    'https://space.bilibili.com/123', 'https://live.bilibili.com/456',
    'https://search.bilibili.com/all?keyword=video', 'https://www.bilibili.com/bangumi/play/ep123',
    'https://www.bilibili.com/list/123', 'https://www.bilibili.tv/en/video/123',
    'http://127.0.0.1/page', 'https://someone:pass@x.com/user/status/123',
    'https://youtube.com:444/watch?v=abc123-_456', 'http://fb.watch:8080/abc',
    'https://youtube.com/playlist?list=PL123', 'https://youtube.com/watch?list=PL123',
    'https://youtu.be/playlist?list=PL123', 'https://vm.tiktok.com/search?q=music',
    'https://youtube.com/embed/videoseries?list=PL123', 'https://music.youtube.com/search?q=music',
    'https://www.instagram.com/creator/', 'https://www.tiktok.com/@user',
    'https://www.facebook.com/share.php?u=https://example.org', 'https://facebook.com/watch/',
    'https://m.facebook.com/profile.php?id=123', 'https://x.com/user', 'https://twitter.com/search?q=abc',
  ]) {
    assert.throws(() => socialPlatform(url), UserError, url);
  }
});

test('keeps unrelated hosts, lookalikes, and CDN files in the HTTP downloader', () => {
  for (const url of [
    'https://bilibili.com.example.org/video/av123', 'https://fakeb23.tv/Ab9cD0e',
    'https://i0.hdslb.com/image.jpg', 'https://cdn.bilibili.com/video.mp4',
    'https://youtube.com.example.com/watch?v=abc', 'https://fakeinstagram.com/p/abc',
    'https://example.com:8443/clip.mp4?url=https://x.com/user/status/123',
    'https://video.twimg.com/clip.mp4', 'https://i.ytimg.com/vi/abc/default.jpg',
    'https://cdn.instagram.com/photo.jpg', 'https://cdn.tiktok.com/track.mp3',
    'https://scontent.fbcdn.net/a.jpg',
  ]) {
    assert.equal(socialPlatform(url), null, url);
  }
});

test('normalizes Bilibili video links and preserves only the selected part', async () => {
  const url = new URL('http://m.bilibili.com/video/BV1xx411c7mD/?share_source=copy&p=4&t=5#anchor');
  assert.equal((await bilibiliUrl(url)).href, 'https://www.bilibili.com/video/BV1xx411c7mD?p=4');
  assert.equal((await bilibiliUrl('https://bilibili.com/video/av123?tracking=value')).href,
    'https://www.bilibili.com/video/av123');
  for (const base of ['https://bilibili.com/video/av123', 'https://b23.tv/Ab9cD0e']) {
    for (const part of ['', '0', '-2', '1.5', '1x', '1&p=2', '9007199254740992']) {
      assert.throws(() => socialPlatform(base + '?p=' + part), /part number/);
    }
  }
});

function shortLinks(t, ...locations) {
  return t.mock.method(https, 'get', () => {
    const request = new EventEmitter();
    const headers = { location: locations.shift() };
    queueMicrotask(() => request.emit('response', { statusCode: 302, headers, destroy() {} }));
    return request;
  });
}

test('resolves b23.tv only through short links and retains a part from either URL', async t => {
  const get = shortLinks(t, '/newCode', 'https://m.bilibili.com/video/av123?share_source=copy',
    '//www.bilibili.com/video/BV1xx411c7mD/?p=7&t=40');
  assert.equal((await bilibiliUrl('http://b23.tv/code?p=3&tracking=secret')).href,
    'https://www.bilibili.com/video/av123?p=3');
  assert.equal((await bilibiliUrl('https://b23.tv/other')).href,
    'https://www.bilibili.com/video/BV1xx411c7mD?p=7');
  assert.deepEqual(get.mock.calls.map(call => call.arguments[0].href),
    ['https://b23.tv/code', 'https://b23.tv/newCode', 'https://b23.tv/other']);
});

test('rejects invalid Bilibili short link targets before requesting them', async t => {
  const invalid = [
    'https://example.com/video/av123', 'https://youtu.be/other', 'https://b23.tv.example.org/code',
    'https://b23.tv:444/code', 'https://www.bilibili.com/bangumi/play/ep123',
    'https://bilibili.com/video/av123?p=0', 'https://bilibili.com/video/av123?p=2',
    'https://live.bilibili.com/123', 'http://127.0.0.1/abc', 'https://x:y@b23.tv/abc',
  ];
  const get = shortLinks(t, ...invalid);
  for (const target of invalid) {
    await assert.rejects(bilibiliUrl('https://b23.tv/test?p=1'), UserError, target);
  }
  assert.equal(get.mock.callCount(), invalid.length);
});

test('allows at most five b23.tv redirects and honors cancellation', async t => {
  const get = shortLinks(t, '/a', '/b', '/c', '/d', 'https://bilibili.com/video/av123',
    '/a', '/b', '/c', '/d', '/e');
  assert.equal((await bilibiliUrl('https://b23.tv/start')).pathname, '/video/av123');
  await assert.rejects(bilibiliUrl('https://b23.tv/loop'), /too many/);
  await assert.rejects(bilibiliUrl('https://b23.tv/start', AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(get.mock.callCount(), 10);
});
