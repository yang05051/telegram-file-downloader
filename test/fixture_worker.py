"""Substitute site responses, keeping yt-dlp selection, transport and file handling."""

import io
import json
import sys
import time
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from yt_dlp.networking import Response
from yt_dlp.utils import DownloadError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
import social_worker as worker

root = Path.cwd().parent
case = (root / 'scenario').read_text()


def extract_info(self, url, download):
    assert download is False and 'list=' not in url
    assert any(ie.suitable(url) for ie in self._ies.values()), url
    assert list(self._request_director.handlers) == ['Urllib']
    assert self._js_runtimes['node'].info.supported
    assert len(self.cookiejar) == 0
    if case == 'rate':
        raise DownloadError('HTTP 429: private URL and other diagnostics')
    if case == 'slow':
        (root / 'running').touch()
        time.sleep(30)
    fmt = {'ext': 'mp4', 'vcodec': 'avc1', 'acodec': 'aac', 'url': 'https://media.example/mixed.mp4'}
    formats = [fmt]
    if case in ('split', 'cap', 'declared-cap'):
        formats = [
            {**fmt, 'acodec': 'none', 'url': 'https://media.example/video.mp4'},
            {**fmt, 'vcodec': 'none', 'ext': 'm4a', 'url': 'https://media.example/audio.m4a'},
        ]
        if case == 'declared-cap':
            for item in formats:
                item['filesize'] = (root / Path(item['url']).name).stat().st_size
    if case == 'hls':
        fmt.update(protocol='m3u8_native', url='https://media.example/music.m3u8')
    if case == 'silent':
        fmt.update(acodec='none')
    info = {'title': '../Test "movie"', 'id': '1', 'formats': formats, 'is_live': case == 'live',
            'availability': 'private' if case == 'locked' else 'public'}
    return self.process_ie_result(info, download=False)


def bilibili(url):
    pages = [{'page': 1, 'cid': 101, 'part': '开场'}, {'page': 2, 'cid': 102, 'part': '演奏'}]
    if url.hostname == 'www.bilibili.com':
        if case == 'bili-split':
            assert url.query == 'p=2'
        video = {'aid': 123, 'bvid': 'BV1bK411W797', 'title': '音乐会', 'cid': 101, 'pages': pages,
                 'is_upower_exclusive': case == 'bili-preview'}
        return ('<script>window.__INITIAL_STATE__=' + json.dumps({'videoData': video}) + ';</script>').encode()
    assert url.hostname == 'api.bilibili.com'
    if url.path == '/x/player/pagelist':
        data = pages
    elif url.path == '/x/web-interface/nav':
        data = {'wbi_img': {'img_url': 'a' * 32 + '.png', 'sub_url': 'b' * 32 + '.png'}}
    elif url.path == '/x/player/wbi/v2':
        data = {}
    else:
        assert url.path == '/x/player/wbi/playurl'
        if case == 'bili-split':
            assert parse_qs(url.query)['cid'] == ['102']
        if case.startswith('bili-flv'):
            data = {'quality': 32, 'timelength': 1200, 'durl': [
                {'url': f'https://media.example/{n}.flv', 'length': 400, 'order': n,
                 'size': None if case == 'bili-flv-unknown' else (root / f'{n}.flv').stat().st_size}
                for n in range(1, 4)]}
            if case == 'bili-flv-short':
                data['timelength'] = 3000  # The final pieces are missing from the response.
            if case == 'bili-flv-fallback' and parse_qs(url.query).get('qn') != ['32']:
                data.update(quality=64, accept_quality=[64, 32])
                for part in data['durl']:
                    part.update(size=20_000, url=f'https://media.example/hd-{part["order"]}.flv')
        else:
            data = {'dash': {
                'video': [{'baseUrl': 'https://media.example/video.mp4', 'codecs': 'avc1', 'id': 32}],
                'audio': [{'baseUrl': 'https://media.example/audio.m4a', 'codecs': 'mp4a', 'id': 30216}],
            }}
            if case == 'bili-preview':
                data['accept_description'] = ['试看']
    return json.dumps({'code': 0, 'data': data}).encode()


def urlopen(self, request):
    if isinstance(request, str) and '/share/' in request:
        return Response(io.BytesIO(), url='https://www.facebook.com/reel/123/', headers={})
    assert case not in ('declared-cap', 'locked', 'live', 'silent'), 'unexpected media request'
    url = request.url
    if case.startswith('bili-'):
        parsed = urlsplit(url)
        if parsed.hostname != 'media.example':
            return Response(io.BytesIO(bilibili(parsed)), url=url, headers={})
        assert request.headers['Referer'].startswith('https://www.bilibili.com/video/')
        assert request.headers['Range'].startswith('bytes=0-') and request.headers['Range'][-1].isdigit()
        assert not parsed.path.startswith('/hd-'), 'oversized quality requested'
        if case == 'bili-flv-failure' and parsed.path == '/2.flv':
            raise DownloadError('Fragment unavailable')
    assert urlsplit(url).hostname == 'media.example'
    if url.endswith('m3u8'):
        body = b'#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nmixed.mp4\n#EXT-X-ENDLIST\n'
    else:
        body = (root / Path(url).name).read_bytes()
    headers = {} if case in ('cap', 'bili-flv-unknown') else {'Content-Length': str(len(body))}
    return Response(io.BytesIO(body), url=url, headers=headers)


if not case.startswith('bili-'):
    worker.PublicDownloader.extract_info = extract_info
worker.PublicDownloader.urlopen = urlopen
worker.main()
