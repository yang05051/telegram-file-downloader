import subprocess
import unittest
from importlib import metadata

# Use the venv's pip parser without adding packages to the worker image.
from pip._vendor.packaging.requirements import Requirement
from pip._vendor.packaging.utils import canonicalize_name
from yt_dlp_ejs.yt import solver


class DependencyTests(unittest.TestCase):
    def test_ejs_matches_yt_dlp(self):
        # The minimal install omits the default extra, so pip won't enforce this.
        requirements = [
            req for req in map(Requirement, metadata.requires('yt-dlp') or [])
            if canonicalize_name(req.name) == 'yt-dlp-ejs'
            and (not req.marker or req.marker.evaluate({'extra': 'default'}))
        ]
        self.assertTrue(any(req.specifier for req in requirements),
                        'yt-dlp no longer declares an EJS version constraint')
        installed = metadata.version('yt-dlp-ejs')
        for req in requirements:
            self.assertIn(installed, req.specifier, f'yt-dlp requires {req}, installed {installed}')

    def test_node_can_parse_bundled_scripts(self):
        for bundle in (solver.lib, solver.core):
            with self.subTest(bundle=bundle.__name__):
                script = bundle()
                self.assertTrue(script.strip())
                subprocess.run(['node', '--check'], input=script, text=True, check=True)

    def test_integration_prerequisites(self):
        # Missing tools would otherwise skip the Node integration tests.
        subprocess.run(['python3', '-I', '-B', '-c', 'import yt_dlp, yt_dlp_ejs'], check=True)
        for tool in ('ffmpeg', 'ffprobe'):
            subprocess.run([tool, '-version'], stdout=subprocess.DEVNULL, check=True)
