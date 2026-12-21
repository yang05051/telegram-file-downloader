import { Parser } from 'htmlparser2';

const PLAYLIST_OR_PLAYER = /mpegurl|dash\+xml|text\/html|shockwave-flash/i;
const KEYS = /^(?:og:(?:type|(?:audio|video|image)(?::(?:url|secure_url|type))?)|twitter:(?:card|player|player:stream|image|image:src))$/;

// Read only explicit media references. The downloader validates the selected
// URL, its DNS answers and any redirects before saving the media.
export function resolvePage(html, finalUrl) {
  const meta = new Map();
  const sources = [];
  let base, player;
  let hasPlayer = false;
  let depth = 0;
  const parser = new Parser({
    onopentag(name, attrs) {
      if (++depth > 128) return parser.pause();
      if (name === 'base' && attrs.href) base ??= URL.parse(attrs.href, finalUrl);
      if (name === 'meta' && attrs.content) {
        const key = (attrs.property || attrs.name || '').toLowerCase();
        if (KEYS.test(key) && !meta.has(key)) meta.set(key, attrs.content.trim());
      }
      if (name === 'video' || name === 'audio') {
        hasPlayer = true;
        player = name;
      }
      if (player && (name === player || name === 'source') && attrs.src &&
          sources.length < 16 && !PLAYLIST_OR_PLAYER.test(attrs.type)) {
        sources.push(attrs.src);
      }
    },
    onclosetag(name) {
      depth--;
      if (name === player) player = undefined;
    },
  });
  parser.end(html.slice(0, 1024 * 1024));

  function candidate(value) {
    if (!value || !value.trim() || value.trim().startsWith('#')) return null;
    const url = URL.parse(value, base || finalUrl);
    if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) return null;
    return /\.(?:m3u8?|mpd|html?)$/i.test(url.pathname) ? null : url;
  }

  function openGraph(kind) {
    if (PLAYLIST_OR_PLAYER.test(meta.get(`og:${kind}:type`))) return null;
    return candidate(meta.get(`og:${kind}:secure_url`)) ||
      candidate(meta.get(`og:${kind}:url`)) || candidate(meta.get(`og:${kind}`));
  }

  for (const source of sources) {
    const url = candidate(source);
    if (url) return url;
  }
  const stream = candidate(meta.get('twitter:player:stream')) || openGraph('video') || openGraph('audio');
  if (stream) return stream;

  // A player page's preview image is usually a poster or album cover.
  if (hasPlayer || /^(?:video|audio|music)/i.test(meta.get('og:type')) ||
      /player/i.test(meta.get('twitter:card')) ||
      [...meta.keys()].some(key => /^(og:video|og:audio|twitter:player)/.test(key))) return null;
  const image = openGraph('image') || candidate(meta.get('twitter:image')) || candidate(meta.get('twitter:image:src'));
  if (!image || /(?:^|[\/_.-])(?:logo|favicon|icon)(?:[\/_.-]|$)/i.test(image.pathname)) return null;
  return image;
}
