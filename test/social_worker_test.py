import json
import unittest
from unittest.mock import Mock, patch

from src.social_worker import (
    MAX_FRAGMENTS, BiliBiliIE, PublicDownloader, Unavailable, bilibili_tracks, download,
    extract, guard, options, tracks,
)


class PublicAccessTests(unittest.TestCase):
    def test_rechecks_each_connection_and_only_allows_public_web_ports(self):
        for endpoint in [('127.0.0.1', 80), ('::1', 443), ('::ffff:192.168.0.1', 80),
                         ('169.254.169.254', 80), ('168.63.129.16', 80), ('172.17.0.2', 8081),
                         ('10.0.0.3', 443), ('fd00::2', 443), ('2002:7f00:1::', 80),
                         ('1.1.1.1', 8081), ('telegram-api', 80), '/tmp/example.sock']:
            with self.subTest(endpoint=endpoint), self.assertRaises(Unavailable):
                guard('socket.connect', (None, endpoint))
        guard('socket.connect', (None, ('1.1.1.1', 443)))
        guard('socket.connect', (None, ('2606:4700:4700::1111', 443, 0, 0)))

    def test_no_generic_downloader_local_files_or_supplied_credentials(self):
        with PublicDownloader(options()) as ydl:
            self.assertNotIn('Generic', ydl._ies)
            self.assertNotIn('YoutubePlaylist', ydl._ies)
            for url in ('file:///example', 'http://a:b@example.com/', 'ftp://example.com/movie'):
                with self.assertRaises(Unavailable):
                    ydl.urlopen(url)
        with self.assertRaises(FileNotFoundError):
            guard('subprocess.Popen', ('ffmpeg',))

    def test_rejects_private_unlisted_live_and_age_restricted_content(self):
        ydl = Mock()
        for entry in [{'availability': 'private'}, {'availability': 'unlisted'},
                      {'availability': 'needs_auth'}, {'age_limit': 18}, {'is_live': True}]:
            ydl.extract_info.return_value = entry
            with self.assertRaises(Unavailable):
                extract(ydl, 'https://example.com/watch')

    def test_selects_the_best_fitting_non_drm_combination(self):
        fmt = {'protocol': 'https', 'url': 'https://example.com/video', 'filesize': 10}
        sound = {**fmt, 'vcodec': 'none', 'filesize': 3}
        video = {**fmt, 'acodec': 'none', 'filesize': 8}
        encrypted = {**fmt, 'has_drm': True}
        info = {'formats': [sound, fmt, video, encrypted]}
        self.assertEqual(tracks(info, 'video', 11), [video, sound])
        self.assertEqual(tracks(info, 'video', 10), [fmt])
        self.assertEqual(tracks(info, 'audio', 3), [sound])
        with self.assertRaisesRegex(Unavailable, 'size'):
            tracks(info, 'video', 9)
        with self.assertRaisesRegex(Unavailable, 'no_track'):
            tracks({'formats': [encrypted]}, 'video', 11)


class BiliBiliTests(unittest.TestCase):
    url = 'https://www.bilibili.com/video/BV1bK411W797'

    def test_extractor_only_available_on_bilibili_jobs(self):
        with PublicDownloader(options()) as ydl:
            self.assertNotIn('BiliBili', ydl._ies)
        with PublicDownloader(options(bilibili_video=True)) as ydl:
            self.assertEqual(list(ydl._ies), ['BiliBili'])
            for path in ('/video/BV1bK411W797?p=2', '/video/av123'):
                self.assertTrue(ydl._ies['BiliBili'].suitable('https://www.bilibili.com' + path))

    def test_rejects_interactive_and_supporter_only_video_data(self):
        with PublicDownloader(options(bilibili_video=True)) as ydl:
            ie = BiliBiliIE(self.url)
            ydl.add_info_extractor(ie)
            for video, error in [({'rights': {'is_stein_gate': 1}}, 'unsupported'),
                                 ({'is_upower_exclusive': True}, 'restricted')]:
                with self.subTest(video=video), self.assertRaisesRegex(Unavailable, error):
                    ie._search_json('state=', 'state=' + json.dumps({'videoData': video}), 'state', '123')

    def test_rejects_redirects_playlists_and_restricted_fragments_before_processing(self):
        ydl = Mock()
        for result in [{'_type': 'url', 'url': self.url}, {'_type': 'playlist'},
                       {'_type': 'multi_video', 'entries': [{'availability': 'needs_auth'}]},
                       {'_type': 'multi_video', 'entries': [{'formats': [{'has_drm': True}]}]}]:
            ydl.extract_info.return_value = result
            with self.subTest(result=result), self.assertRaises(Unavailable):
                bilibili_tracks(ydl, self.url, 'audio', 100)
            ydl.process_ie_result.assert_not_called()

    def test_does_not_accept_previews_or_skip_malformed_legacy_pieces(self):
        ie = BiliBiliIE(self.url)
        first = {'url': 'https://media.example/1.flv', 'order': 1}
        for data, error in [({'accept_description': ['试看']}, 'restricted'),
                            ({'is_preview': True}, 'restricted'),
                            ({'durl': [first, {'has_drm': True}]}, 'restricted'),
                            ({'durl': [first, {'order': 2}]}, 'download'),
                            ({'durl': [first, {**first, 'order': 3}]}, 'download')]:
            with self.subTest(data=data), self.assertRaisesRegex(Unavailable, error):
                ie.extract_formats(data)

    def test_rejects_drm_before_dash_formats_lose_their_flags(self):
        stream = {'baseUrl': 'https://media.example/track.m4s', 'has_drm': True}
        for dash in [{'video': [stream]}, {'audio': [stream]},
                     {'dolby': {'audio': [stream]}}, {'flac': {'audio': stream}}]:
            with self.subTest(dash=dash), self.assertRaisesRegex(Unavailable, 'restricted'):
                BiliBiliIE(self.url).extract_formats({'dash': dash})

    def test_chooses_the_highest_fitting_quality_across_mp4_and_fragments(self):
        with PublicDownloader(options(bilibili_video=True)) as ydl:
            def extract_info(url, download, process):
                self.assertFalse(download or process)
                ie = ydl.get_info_extractor('BiliBili')
                # yt-dlp omits multi-file qualities when an MP4 is available.
                ie.extract_formats({'quality': 32, 'durl': [
                    {'url': 'https://media.example/1.flv', 'size': 6},
                    {'url': 'https://media.example/2.flv', 'size': 4},
                ]})
                return {'id': '1', 'title': 'Title', 'http_headers': {'Referer': url},
                        'formats': [
                            {'url': 'https://media.example/sd.mp4', 'quality': 16, 'filesize': 7},
                            {'url': 'https://media.example/hd.mp4', 'quality': 64, 'filesize': 11},
                        ]}

            ydl.extract_info = extract_info
            info, selected = bilibili_tracks(ydl, self.url, 'video', 10)
            self.assertEqual(info['_type'], 'multi_video')
            self.assertEqual([f['filesize'] for f in selected], [6, 4])
            self.assertTrue(all(f['http_headers']['Referer'] == self.url for f in selected))
            for limit, expected in [(11, 11), (9, 7)]:
                _, selected = bilibili_tracks(ydl, self.url, 'video', limit)
                self.assertEqual([f['filesize'] for f in selected], [expected])

    def test_rejects_excessive_fragments_without_truncating_the_result(self):
        with PublicDownloader(options(bilibili_video=True)) as ydl:
            def extract_info(url, download, process):
                parts = [{'url': f'https://media.example/{i}.flv'} for i in range(MAX_FRAGMENTS + 1)]
                ydl.get_info_extractor('BiliBili').extract_formats({'durl': parts})
                return {'_type': 'multi_video', 'entries': [{'formats': [p]} for p in parts]}

            ydl.extract_info = extract_info
            with self.assertRaisesRegex(Unavailable, 'fragments'):
                bilibili_tracks(ydl, self.url, 'video', 1000)

    def test_rejects_short_downloads_even_if_downloader_returns_success(self):
        for count, fragments in [(1, False), (2, False), (2, True)]:
            ydl = Mock(params={})
            ydl.dl.return_value = (True, True)
            with (self.subTest(count=count, fragments=fragments),
                  patch('src.social_worker.resource.setrlimit'),
                  patch('src.social_worker.os.path.getsize', return_value=3),
                  self.assertRaisesRegex(Unavailable, 'download')):
                download(ydl, [{'filesize': 4}] * count, 10, fragments=fragments, verify_sizes=True)
            ydl.dl.assert_called_once()

    @patch('src.social_worker.resource.setrlimit')
    def test_unknown_size_reserves_bytes_for_later_pieces(self, setrlimit):
        ydl = Mock(params={})

        def overrun(name, fmt):
            self.assertEqual(ydl.params['max_filesize'], 4)
            progress = ydl.add_progress_hook.call_args.args[0]
            progress({'downloaded_bytes': 5, 'status': 'downloading'})

        ydl.dl.side_effect = overrun
        with self.assertRaisesRegex(Unavailable, 'size'):
            download(ydl, [{}, {'filesize': 6}], 10, fragments=True)
        self.assertEqual(setrlimit.call_args.args[1], (4, 10))
        ydl.dl.assert_called_once()
