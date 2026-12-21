import { parseUrl } from './download.mjs';
import { UserError } from './errors.mjs';

// Match individual posts on known web hosts only. Files on unrelated sites
// and CDN subdomains continue through the regular HTTP downloader.
export function socialPlatform(input) {
  const url = parseUrl(input);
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
