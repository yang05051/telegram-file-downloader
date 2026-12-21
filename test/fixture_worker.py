"""Substitute site responses, keeping yt-dlp selection, transport and file handling."""

import io
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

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


def urlopen(self, request):
    if isinstance(request, str) and '/share/' in request:
        return Response(io.BytesIO(), url='https://www.facebook.com/reel/123/', headers={})
    assert case not in ('declared-cap', 'locked', 'live', 'silent'), 'unexpected media request'
    url = request.url
    assert urlsplit(url).hostname == 'media.example'
    if url.endswith('m3u8'):
        body = b'#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nmixed.mp4\n#EXT-X-ENDLIST\n'
    else:
        body = (root / Path(url).name).read_bytes()
    headers = {} if case == 'cap' else {'Content-Length': str(len(body))}
    return Response(io.BytesIO(body), url=url, headers=headers)


worker.PublicDownloader.extract_info = extract_info
worker.PublicDownloader.urlopen = urlopen
worker.main()
