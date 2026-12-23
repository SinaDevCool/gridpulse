from __future__ import annotations

import json
import tempfile
import unittest
from http.client import RemoteDisconnected
from pathlib import Path
from unittest.mock import MagicMock, patch

from grid_data.health import discover_mastr_export


class MastrSourceHealthTests(unittest.TestCase):
    def test_export_discovery_retries_without_downloading_the_zip(self):
        url = "https://download.marktstammdatenregister.de/Gesamtdatenexport_20261213_26.2.zip"
        page = MagicMock()
        page.__enter__.return_value = page
        page.read.return_value = f'<a href="{url}">export</a>'.encode()
        head = MagicMock()
        head.__enter__.return_value = head
        head.status = 200
        head.headers = {"content-length": "3349055971"}
        with (
            tempfile.TemporaryDirectory() as directory,
            patch(
                "urllib.request.urlopen",
                side_effect=[
                    page,
                    RemoteDisconnected("Remote end closed connection without response"),
                    head,
                ],
            ) as open_url,
            patch("grid_data.source_http.time.sleep"),
        ):
            output = Path(directory) / "mastr.json"
            report = discover_mastr_export(output)
            self.assertEqual(json.loads(output.read_text())["url"], url)
        self.assertEqual(report["content_length"], 3349055971)
        self.assertEqual(open_url.call_args_list[-1].args[0].get_method(), "HEAD")
        head.read.assert_not_called()

    def test_missing_export_link_fails_validation_without_retry(self):
        page = MagicMock()
        page.__enter__.return_value = page
        page.read.return_value = b"<html>No export link</html>"
        with (
            tempfile.TemporaryDirectory() as directory,
            patch("urllib.request.urlopen", return_value=page) as open_url,
            patch("grid_data.source_http.time.sleep") as sleep,
            self.assertRaisesRegex(RuntimeError, "export link was not found"),
        ):
            output = Path(directory) / "mastr.json"
            discover_mastr_export(output)
        self.assertFalse(output.exists())
        open_url.assert_called_once()
        sleep.assert_not_called()


if __name__ == "__main__":
    unittest.main()
