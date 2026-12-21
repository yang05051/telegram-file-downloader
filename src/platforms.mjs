import { parseUrl, redirectTarget } from './download.mjs';
import { UserError } from './errors.mjs';

const BILIBILI_LINK = 'Send a link to one public Bilibili video.';

function bilibiliLink(url) {
  const host = url.hostname.replace(/\.$/, '');
  const short = host === 'b23.tv';
  if (!short && !['bilibili.com', 'www.bilibili.com', 'm.bilibili.com'].includes(host)) return null;
  const validPath = short
    ? /^\/[\w-]+\/?$/
    : /^\/video\/(?:BV[a-zA-Z0-9]{10}|av[1-9]\d*)\/?$/;
  if (url.port || !validPath.test(url.pathname)) throw new UserError(BILIBILI_LINK);
  const parts = url.searchParams.getAll('p');
  if (parts.length > 1 || parts.some(p => !/^[1-9]\d*$/.test(p) || !Number.isSafeInteger(Number(p)))) {
    throw new UserError('Please specify one positive Bilibili part number, for example ?p=2.');
  }
  return { short, part: parts[0] };
}

// Resolve share links only after format selection. Never fetch the destination
// page here. The worker receives a single video URL without tracking parameters.
export async function bilibiliUrl(input, signal) {
  let url = parseUrl(input);
  let part;
  for (let redirects = 0; ; redirects++) {
    signal?.throwIfAborted();
    const link = bilibiliLink(url);
    if (!link) throw new UserError(BILIBILI_LINK);
    if (part && link.part && part !== link.part) {
      throw new UserError('The Bilibili part numbers conflict. Please send the full video link.');
    }
    part ??= link.part;
    if (!link.short) {
      const video = new URL(url.pathname.replace(/\/$/, ''), 'https://www.bilibili.com');
      if (part) video.searchParams.set('p', part);
      return video;
    }
    if (redirects >= 5) throw new UserError('The link redirected too many times.');
    url = await redirectTarget(new URL(url.pathname, 'https://b23.tv'), signal);
  }
}

// Match individual posts on known web hosts only. Files on unrelated sites
// and CDN subdomains continue through the regular HTTP downloader.
export function socialPlatform(input) {
  const url = parseUrl(input);
  if (bilibiliLink(url)) return 'Bilibili';
  const host = url.hostname.replace(/\.$/, '').replace(/^(?:www|mobile|m)\./, '');
  const path = url.pathname.replace(/\/$/, '');
  const param = key => url.searchParams.get(key) || '';
  const shortCode = /^\/[\w-]+$/.test(path) && !/^\/(?:playlist|search|profile|watch)$/.test(path);

  function single(platform, matches) {
    if (url.port) throw new UserError('Please use a standard HTTP or HTTPS port for social links.');
    if (!matches) throw new UserError(`Send a link to one public ${platform} video or post.`);
    return platform;
  }

  switch (host) {
    case 'bilibili.tv':
    case 'live.bilibili.com':
    case 'space.bilibili.com':
    case 'search.bilibili.com':
    case 'bangumi.bilibili.com':
    case 't.bilibili.com':
      throw new UserError(BILIBILI_LINK);
    case 'youtu.be':
      return single('YouTube', shortCode);
    case 'music.youtube.com':
    case 'youtube.com':
      return single('YouTube',
        (path === '/watch' && /^[\w-]+$/.test(param('v'))) ||
        /^\/(?:shorts|live|embed|v|clip)\/(?!videoseries$)[\w-]+$/.test(path));
    case 'instagr.am':
    case 'instagram.com':
      return single('Instagram', /^\/(?:[\w.]+\/)?(?:reels?|p|tv|share)\/[\w-]+$/.test(path));
    case 'vm.tiktok.com':
    case 'vt.tiktok.com':
      return single('TikTok', shortCode);
    case 'tiktok.com':
      return single('TikTok',
        /^\/(?:@[\w.]+|share)\/(?:video|photo)\/\d+$/.test(path) ||
        /^\/(?:t\/[\w-]+|v\/\d+(?:\.html)?)$/.test(path));
    case 'fb.watch':
      return single('Facebook', shortCode);
    case 'fb.com':
    case 'web.facebook.com':
    case 'mbasic.facebook.com':
    case 'facebook.com':
      return single('Facebook',
        /^\/share\/(?:[prv]\/)?[\w-]+$/.test(path) ||
        /^\/(?:[\w.]+\/)?(?:reels?|videos)\/\d+$/.test(path) ||
        /^\/(?:groups\/)?[\w.]+\/posts\/[\w-]+$/.test(path) ||
        (/^\/(?:watch(?:\/live)?|video\.php)$/.test(path) && /^\d+$/.test(param('v'))) ||
        (/^\/photo(?:\.php)?$/.test(path) && /^\d+$/.test(param('fbid'))) ||
        (/^\/(?:story|permalink)\.php$/.test(path) && /^[\w-]+$/.test(param('story_fbid'))));
    case 't.co':
      return single('X', shortCode);
    case 'x.com':
    case 'twitter.com':
      return single('X', /^\/(?:\w+|i\/web)\/status(?:es)?\/\d+(?:\/(?:video|photo)\/\d+)?$/.test(path));
    default:
      return null;
  }
}
