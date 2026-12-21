import assert from 'node:assert/strict';
import test from 'node:test';
import { UserError } from '../src/errors.mjs';
import { socialPlatform } from '../src/platforms.mjs';

const examples = {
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
    'https://youtube.com.example.com/watch?v=abc', 'https://fakeinstagram.com/p/abc',
    'https://example.com:8443/clip.mp4?url=https://x.com/user/status/123',
    'https://video.twimg.com/clip.mp4', 'https://i.ytimg.com/vi/abc/default.jpg',
    'https://cdn.instagram.com/photo.jpg', 'https://cdn.tiktok.com/track.mp3',
    'https://scontent.fbcdn.net/a.jpg',
  ]) {
    assert.equal(socialPlatform(url), null, url);
  }
});
