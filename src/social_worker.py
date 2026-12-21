"""One anonymous yt-dlp job. Input and progress use JSON, paths stay local."""

import contextlib
import errno
import ipaddress
import json
import os
import resource
import shutil
import sys
import time
from urllib.parse import urlsplit

try:
    from yt_dlp import YoutubeDL
except ImportError:
    print('{"error":"setup"}')
    raise SystemExit(1)
from yt_dlp.utils import DownloadError, ExtractorError

EXTRACTORS = [
    'youtube', 'youtubeytbe', 'youtube:clip', 'youtube:consent',
    'instagram', 'tiktok', r'vm\.tiktok', 'facebook', 'facebook:reel',
    'facebookredirecturl', 'twitter', 'twitter:shortener', 'twitter:broadcast',
]
PROTOCOLS = {'https', 'http', 'm3u8_native', 'm3u8', 'http_dash_segments'}
NODE = shutil.which('node')


class Unavailable(Exception):
    """Only these short codes are sent back to the bot."""


class PublicDownloader(YoutubeDL):
    def build_request_director(self, handlers, preferences=None):
        # Native networking libraries could bypass the socket policy.
        return super().build_request_director(
            [handler for handler in handlers if handler.RH_KEY == 'Urllib'], preferences)

    def urlopen(self, request):
        url = urlsplit(request if isinstance(request, str) else request.url)
        if url.scheme not in ('https', 'http') or url.username is not None:
            raise Unavailable('blocked')
        return super().urlopen(request)

    def to_screen(self, message, *args, **kwargs):
        # HTTP downloads with a Content-Length over max_filesize otherwise
        # return only a boolean, indistinguishable from a network failure.
        if 'larger than max-filesize' in message:
            raise Unavailable('size')


def public_address(host):
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return False
    if not address.is_global or address.is_multicast or address.is_reserved:
        return False
    if address.version == 4:
        return host != '168.63.129.16'
    return (address in ipaddress.ip_network('2000::/3')
            and address not in ipaddress.ip_network('2002::/16')
            and address not in ipaddress.ip_network('2001::/23'))


def guard(event, args):
    # The minimal install uses urllib. Check the resolved address passed to
    # connect itself, including redirects, manifests and every media fragment.
    if event == 'socket.connect':
        endpoint = args[1]
        if (not isinstance(endpoint, tuple) or endpoint[1] not in (80, 443)
                or not public_address(endpoint[0])):
            raise Unavailable('blocked')
    # The only child we need is the bundled YouTube JS component's runtime.
    # Never let a downloader hand a remote URL to FFmpeg or another program.
    elif event == 'subprocess.Popen' and (not NODE or args[0] not in (NODE, 'node')):
        # Native HLS probes FFmpeg availability even for plain segments.
        raise FileNotFoundError('External downloaders are disabled')


def emit(**event):
    print(json.dumps(event), file=sys.__stdout__, flush=True)


def options():
    return {
        'allowed_extractors': EXTRACTORS, 'format': 'best*', 'noplaylist': True,
        'playlistend': 1, 'playlist_items': '1', 'cachedir': False, 'proxy': '',
        'quiet': True, 'no_warnings': True, 'noprogress': True, 'geo_bypass': False,
        'socket_timeout': 30, 'retries': 1, 'extractor_retries': 1, 'fragment_retries': 1,
        'skip_unavailable_fragments': False, 'hls_prefer_native': True,
        'js_runtimes': {'node': {}}, 'remote_components': set(),
        'continuedl': False, 'nopart': True, 'updatetime': False,
    }


def extract(ydl, url):
    # Share URLs often redirect to a post that has a dedicated extractor.
    # Resolve just the redirect, without enabling the generic site extractor.
    parsed = urlsplit(url)
    if (parsed.hostname in ('fb.watch', 'www.fb.watch', 'fb.com', 'www.fb.com')
            or (parsed.path.startswith('/share/') and parsed.hostname.endswith(('instagram.com', 'facebook.com')))):
        with ydl.urlopen(url) as response:
            url = response.url
    info = ydl.extract_info(url, download=False)
    if info and info.get('_type') in ('playlist', 'multi_video'):
        info = next(iter(info.get('entries') or []), None)
    if not info or info.get('_type', 'video') != 'video':
        raise Unavailable('unsupported')
    if info.get('availability') not in (None, 'public') or (info.get('age_limit') or 0) >= 18:
        raise Unavailable('restricted')
    if info.get('is_live') or info.get('live_status') in ('is_live', 'is_upcoming', 'post_live'):
        raise Unavailable('live')
    return info


def tracks(info, mode, limit):
    # yt-dlp orders formats from worst to best. Keep videos with sound ahead
    # of silent streams, and prefer standalone audio over extracting a video.
    formats = [f for f in reversed(info.get('formats') or [info])
               if f.get('protocol') in PROTOCOLS and not f.get('has_drm')
               and urlsplit(f.get('url') or '').scheme in ('https', 'http')]
    audio = [f for f in formats if f.get('vcodec') == 'none' and f.get('acodec') != 'none']
    video = [f for f in formats if f.get('vcodec') != 'none']
    muxed = [f for f in video if f.get('acodec') != 'none']
    oversized = False

    def choices():
        if mode == 'audio':
            for f in audio + muxed:
                yield [f]
        else:
            for f in video:
                if f.get('acodec') != 'none' or not (audio or muxed):
                    yield [f]
                else:
                    for sound in audio:
                        yield [f, sound]

    for choice in choices():
        if sum(f.get('filesize') or 0 for f in choice) <= limit:
            return choice
        oversized = True
    raise Unavailable('size' if oversized else 'no_track')


def download(ydl, selected, limit):
    completed = 0
    last_update = 0
    sizes = [f.get('filesize') for f in selected]

    def progress(status):
        nonlocal last_update
        current = status.get('downloaded_bytes') or 0
        if status.get('total_bytes'):
            sizes[index] = status['total_bytes']
        if completed + current > limit or sum(size or 0 for size in sizes) > limit:
            raise Unavailable('size')
        now = time.monotonic()
        if now - last_update >= .4 or status['status'] == 'finished':
            total = sum(sizes) if all(sizes) else None
            emit(progress=completed + current, total=total)
            last_update = now

    ydl.add_progress_hook(progress)
    for index, fmt in enumerate(selected):
        remaining = limit - completed
        if remaining <= 0 or (fmt.get('filesize') or 0) > remaining:
            raise Unavailable('size')
        # Enforce the remaining budget in the kernel even when progress hooks
        # are sparse, lengths are absent or a media server misstates the size.
        resource.setrlimit(resource.RLIMIT_FSIZE, (remaining, remaining))
        ydl.params['max_filesize'] = remaining
        name = f'track{index}'
        ok, _ = ydl.dl(name, fmt)
        if not ok:
            raise Unavailable('size' if os.path.isfile(name) and os.path.getsize(name) >= remaining else 'download')
        size = sizes[index] = os.path.getsize(name)
        if size < 1:
            raise Unavailable('download')
        completed += size
        if completed > limit:
            raise Unavailable('size')


def error_code(error):
    if isinstance(error, Unavailable):
        return str(error)
    message = str(error).lower()
    if getattr(error, 'errno', None) == errno.EFBIG or any(
            word in message for word in ('max-filesize', 'file too large', 'larger than max')):
        return 'size'
    if any(word in message for word in ('http error 429', 'http 429', 'rate-limit', 'rate limit', 'too many requests')):
        return 'rate'
    if any(word in message for word in ('login', 'log in', 'sign in', 'private', 'protected',
                                        'age-restricted', 'authentication', 'members-only', 'drm')):
        return 'restricted'
    if 'unsupported url' in message or 'no video' in message or 'no suitable extractor' in message:
        return 'unsupported'
    return 'download'


def main():
    sys.addaudithook(guard)
    job = json.load(sys.stdin)
    try:
        with PublicDownloader(options()) as ydl:
            info = extract(ydl, job['url'])
            selected = tracks(info, job['mode'], job['limit'])
            download(ydl, selected, job['limit'])
            emit(parts=len(selected), title=str(info.get('title') or 'media')[:120],
                 ext=selected[0].get('ext') or 'mp4')
    except (Unavailable, DownloadError, ExtractorError, OSError) as error:
        emit(error=error_code(error))


if __name__ == '__main__':
    with contextlib.redirect_stdout(sys.stderr):
        main()
