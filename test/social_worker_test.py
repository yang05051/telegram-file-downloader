import unittest
from unittest.mock import Mock

from src.social_worker import PublicDownloader, Unavailable, extract, guard, options, tracks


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
