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
from urllib.parse import parse_qs, urlsplit

try:
    from yt_dlp import YoutubeDL
except ImportError:
    print('{"error":"setup"}')
    raise SystemExit(1)
from yt_dlp.extractor import bilibili
from yt_dlp.utils import DownloadError, ExtractorError, traverse_obj

EXTRACTORS = [
    'youtube', 'youtubeytbe', 'youtube:clip', 'youtube:consent',
    'instagram', 'tiktok', r'vm\.tiktok', 'facebook', 'facebook:reel',
    'facebookredirecturl', 'twitter', 'twitter:shortener', 'twitter:broadcast',
]
PROTOCOLS = {'https', 'http', 'm3u8_native', 'm3u8', 'http_dash_segments'}
NODE = shutil.which('node')
MAX_FRAGMENTS = 256


class Unavailable(Exception):
    """Only these short codes are sent back to the bot."""


class BiliBiliIE(bilibili.BiliBiliIE):
    """Retain information that yt-dlp omits from its final video result."""

    def __init__(self, url):
        super().__init__()
        self.part = int(parse_qs(urlsplit(url).query).get('p', [0])[0])
        self.fragmented = []

    def _search_json(self, *args, **kwargs):
        data = super()._search_json(*args, **kwargs)
        video = data.get('videoData') if isinstance(data, dict) else None
        if video:
            # A supporter-only post may return playable preview formats.
            check_access(video)
            if video.get('is_upower_exclusive'):
                raise Unavailable('restricted')
            if (video.get('rights') or {}).get('is_stein_gate'):
                raise Unavailable('unsupported')
            pages = video.get('pages') or []
            if self.part and (self.part > len(pages) or not pages[self.part - 1].get('cid')):
                raise Unavailable('part')
        return data

    def extract_formats(self, play_info):
        if not play_info:
            raise Unavailable('download')
        check_access(play_info)
        if '试看' in (play_info.get('accept_description') or []):
            raise Unavailable('restricted')
        # yt-dlp's format conversion drops stream-level access flags. FLAC
        # audio is a single object, while the other streams are lists.
        for stream in traverse_obj(play_info, (
                'dash', (None, 'dolby', 'flac'), ('video', 'audio'), (None, ...), {dict})):
            check_access(stream)
        parts = play_info.get('durl') or []
        for index, part in enumerate(parts, 1):
            if part.get('order', index) != index:
                raise Unavailable('download')
            check_access(part)
        formats = super().extract_formats(play_info)
        # The extractor drops all but one fragmented quality, or all of them
        # when a single-file MP4 exists. Keep alternatives for the size check.
        if len(parts) > 1:
            fragmented = next((f for f in formats if f.get('fragments')), None)
            if not fragmented or len(fragmented['fragments']) != len(parts):
                raise Unavailable('download')
            self.fragmented.append(fragmented)
            if play_info.get('dash') and len(formats) > 1:
                formats.remove(fragmented)  # Never byte-concatenate timestamped FLVs.
        return formats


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


def options(bilibili_video=False):
    return {
        'allowed_extractors': ['bilibili'] if bilibili_video else EXTRACTORS,
        'format': 'best*', 'noplaylist': True,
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
    check_access(info)
    return info


def check_access(info, allowed=('video',)):
    if not info or info.get('_type', 'video') not in allowed:
        raise Unavailable('unsupported')
    if (info.get('availability') not in (None, 'public') or (info.get('age_limit') or 0) >= 18
            or info.get('has_drm') or info.get('is_preview')):
        raise Unavailable('restricted')
    if info.get('is_live') or info.get('live_status') in ('is_live', 'is_upcoming', 'post_live'):
        raise Unavailable('live')


def minimum_bytes(formats):
    # Even a track of unknown size has to contain at least one byte.
    return sum(max(1, f.get('filesize') or 0) for f in formats)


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
        if minimum_bytes(choice) <= limit:
            return choice
        oversized = True
    raise Unavailable('size' if oversized else 'no_track')


def bilibili_tracks(ydl, url, mode, limit):
    ie = BiliBiliIE(url)
    ydl.add_info_extractor(ie)
    # Never follow a redirect result, walk an interactive playlist, or let
    # playlist_items=1 truncate a legacy video to its opening fragment.
    info = ydl.extract_info(url, download=False, process=False)
    check_access(info, ('video', 'multi_video'))
    entries = []
    single = None
    if info.get('_type') != 'multi_video':
        video = ydl.process_ie_result(info, download=False)
        check_access(video)
        try:
            single = tracks(video, mode, limit)
        except Unavailable as error:
            if str(error) != 'size' or not ie.fragmented:
                raise
        # Prefer a standalone soundtrack for audio-only requests. For video,
        # a legacy quality may be higher than the available single-file MP4.
        if single and (mode == 'audio' or not ie.fragmented):
            return video, single
    else:
        entries = info['entries']
        for entry in entries:
            check_access(entry)
            if len(entry.get('formats') or []) != 1:
                raise Unavailable('unsupported')
            if entry['formats'][0].get('has_drm'):
                raise Unavailable('restricted')

    # FLV pieces are independently timestamped videos. Choose a complete
    # rendition, never individual pieces from different qualities.
    failure = 'unsupported'
    for fmt in sorted(ie.fragmented, key=lambda f: f.get('quality') or 0, reverse=True):
        if single and (single[0].get('quality') or 0) >= (fmt.get('quality') or 0):
            break
        pieces = fmt['fragments']
        if len(pieces) > MAX_FRAGMENTS:
            failure = 'fragments'
            continue
        if minimum_bytes(pieces) > limit:
            failure = 'size'
            continue
        if [item['formats'][0]['url'] for item in entries] != [p['url'] for p in pieces]:
            # A lower quality can have a different number of pieces.
            entries = [{
                'id': f'{info["id"]}_{index}', 'title': info['title'],
                'http_headers': info['http_headers'],
                'formats': [{**piece, 'format_id': fmt.get('format_id'),
                             'downloader_options': fmt['downloader_options']}],
            } for index, piece in enumerate(pieces)]
        selected = []
        for item in entries:
            entry = ydl.process_ie_result(item, download=False)
            check_access(entry)
            selected.extend(tracks(entry, mode, limit))
        return {'_type': 'multi_video', 'title': info['title'],
                'duration': fmt.get('duration') or info.get('duration')}, selected
    if single:
        return video, single
    raise Unavailable(failure)


def download(ydl, selected, limit, *, fragments=False, verify_sizes=False):
    completed = 0
    last_update = 0
    sizes = [max(0, f.get('filesize') or 0) for f in selected]
    if minimum_bytes(selected) > limit:
        raise Unavailable('size')

    def progress(status):
        nonlocal last_update
        current = status.get('downloaded_bytes') or 0
        if status.get('total_bytes'):
            sizes[index] = status['total_bytes']
        if current > remaining or sum(sizes) > limit:
            raise Unavailable('size')
        now = time.monotonic()
        if now - last_update >= .4 or status['status'] == 'finished':
            total = sum(sizes) if all(sizes) else None
            detail = {'fragment': index + 1, 'fragments': len(selected)} if fragments else {}
            emit(progress=completed + current, total=total, **detail)
            last_update = now

    ydl.add_progress_hook(progress)
    for index, fmt in enumerate(selected):
        # Reserve the declared sizes of later pieces when the current one
        # is unknown. The hard ceiling still decreases with every download.
        remaining = limit - completed - minimum_bytes(selected[index + 1:])
        if remaining <= 0 or sizes[index] > remaining:
            raise Unavailable('size')
        # Enforce the remaining budget in the kernel even when progress hooks
        # are sparse, lengths are absent or a media server misstates the size.
        resource.setrlimit(resource.RLIMIT_FSIZE, (remaining, limit - completed))
        ydl.params['max_filesize'] = remaining
        name = f'track{index}'
        ok, _ = ydl.dl(name, fmt)
        if not ok:
            raise Unavailable('size' if os.path.isfile(name) and os.path.getsize(name) >= remaining else 'download')
        size = sizes[index] = os.path.getsize(name)
        if size < 1 or (verify_sizes and size < (fmt.get('filesize') or 0)):
            raise Unavailable('download')
        completed += size
        if size > remaining:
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
        url, mode, limit = job['url'], job['mode'], job['limit']
        bilibili_video = url.startswith('https://www.bilibili.com/video/')
        with PublicDownloader(options(bilibili_video)) as ydl:
            if bilibili_video:
                info, selected = bilibili_tracks(ydl, url, mode, limit)
            else:
                info = extract(ydl, url)
                selected = tracks(info, mode, limit)
            fragmented = info.get('_type') == 'multi_video'
            download(ydl, selected, limit, fragments=fragmented, verify_sizes=bilibili_video)
            detail = {}
            if fragmented:
                durations = [f.get('duration') for f in selected]
                detail = {'fragments': True, 'durations': durations,
                          'duration': info.get('duration') or (sum(durations) if all(durations) else None)}
            emit(parts=len(selected), title=str(info.get('title') or 'media')[:120],
                 ext=selected[0].get('ext') or 'mp4', **detail)
    except (Unavailable, DownloadError, ExtractorError, OSError) as error:
        emit(error=error_code(error))


if __name__ == '__main__':
    with contextlib.redirect_stdout(sys.stderr):
        main()
