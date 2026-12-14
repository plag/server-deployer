import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from infrastructure import nginx


SITE = """# Example site
server {
    listen 443 ssl;
    location ^~ /hosting-upload-files/ {
        alias /var/www/html/builds/;
    }
    location / {
        proxy_pass http://localhost:8080;
    }
}
"""


class SiteTests(unittest.TestCase):
    def test_patch_once(self):
        output = nginx.patched(SITE)
        self.assertEqual(nginx.patched(output), output)
        self.assertEqual(output.replace('    ' + nginx.INCLUDE + '\n', ''), SITE)

    def test_unknown_layout(self):
        for original in (SITE + SITE, SITE.replace('builds/', 'other/'),
                         SITE.replace('location / {', 'location /surf-deployer/ {')):
            with self.assertRaises(ValueError):
                nginx.patched(original)

    def test_revert(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            site = root / 'default'
            snippet = root / 'surf-deployer.conf'
            config = root / 'projects.json'
            site.write_text(SITE)
            config.write_text('[{"zip_url":"https://deploy.example.org/hosting-upload-files/build.zip"}]')
            with patch.multiple(nginx, SITE=site, SNIPPET=snippet,
                                BACKUPS=root / 'backup', CONFIG=config), \
                    patch.object(nginx, 'nginx') as command, \
                    patch.object(nginx, 'check', side_effect=[True, True, False]):
                with self.assertRaises(RuntimeError):
                    nginx.apply()
                self.assertEqual(site.read_text(), SITE)
                self.assertFalse(snippet.exists())
                self.assertEqual(command.call_count, 5)
                self.assertEqual(next((root / 'backup').glob('*/default')).read_text(), SITE)


if __name__ == '__main__':
    unittest.main()
