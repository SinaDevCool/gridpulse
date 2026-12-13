from __future__ import annotations

import errno
import ssl
import unittest
import urllib.error
import urllib.request
from email.message import Message
from http.client import IncompleteRead
from unittest.mock import MagicMock, patch

from grid_data.source_http import SourceRequestError, read_source


class SourceHttpTests(unittest.TestCase):
    def setUp(self):
        self.request = urllib.request.Request("https://download.geofabrik.de/europe/germany.html")
        self.response = MagicMock()
        self.response.__enter__.return_value = self.response
        self.response.read.return_value = b"index"
        self.response.headers = Message()
        self.response.status = 200
        self.response.geturl.return_value = self.request.full_url

    def test_unreachable_network_recovers_without_changing_request_or_resolution(self):
        error = urllib.error.URLError(OSError(errno.ENETUNREACH, "Network is unreachable"))
        with (
            patch("urllib.request.urlopen", side_effect=[error, self.response]) as open_url,
            patch("grid_data.source_http.time.sleep") as sleep,
        ):
            result = read_source(self.request, limit=1024)
        self.assertEqual(result.body, b"index")
        self.assertEqual(result.url, self.request.full_url)
        self.assertEqual(open_url.call_count, 2)
        for call in open_url.call_args_list:
            self.assertIs(call.args[0], self.request)
            self.assertEqual(call.kwargs["timeout"], 20)
        sleep.assert_called_once_with(2)

    def test_persistent_failure_is_bounded_and_keeps_each_attempt(self):
        with (
            patch("urllib.request.urlopen", side_effect=TimeoutError("timed out")) as open_url,
            patch("grid_data.source_http.time.sleep") as sleep,
            self.assertRaises(SourceRequestError) as raised,
        ):
            read_source(self.request, limit=100)
        self.assertEqual(open_url.call_count, 3)
        self.assertEqual([call.args[0] for call in sleep.call_args_list], [2, 4])
        self.assertEqual(len(raised.exception.details()["attempts"]), 3)
        self.assertEqual(raised.exception.details()["url"], self.request.full_url)

    def test_permanent_http_errors_and_tls_failures_are_not_retried(self):
        errors = [
            urllib.error.HTTPError(self.request.full_url, status, "failed", {}, None)
            for status in (400, 401, 403, 404)
        ] + [urllib.error.URLError(ssl.SSLCertVerificationError("invalid certificate"))]
        for error in errors:
            with (
                self.subTest(error=error),
                patch("urllib.request.urlopen", side_effect=error) as open_url,
                patch("grid_data.source_http.time.sleep") as sleep,
                self.assertRaises(SourceRequestError) as raised,
            ):
                read_source(self.request, limit=100)
            self.assertEqual(open_url.call_count, 1)
            sleep.assert_not_called()
            self.assertFalse(raised.exception.failures[0]["retryable"])

    def test_transient_http_errors_are_retried(self):
        for status in (408, 429, 500, 502, 503, 504):
            error = urllib.error.HTTPError(self.request.full_url, status, "failed", {}, None)
            with (
                self.subTest(status=status),
                patch("urllib.request.urlopen", side_effect=[error, self.response]),
                patch("grid_data.source_http.time.sleep"),
            ):
                self.assertEqual(read_source(self.request, limit=100).status, 200)

    def test_read_failure_closes_response_before_retry(self):
        self.response.read.side_effect = [IncompleteRead(b"partial"), b"complete"]
        with (
            patch("urllib.request.urlopen", return_value=self.response),
            patch("grid_data.source_http.time.sleep"),
        ):
            self.assertEqual(read_source(self.request, limit=100).body, b"complete")
        self.assertEqual(self.response.__exit__.call_count, 2)

    def test_head_never_downloads_extract(self):
        request = urllib.request.Request(self.request.full_url, method="HEAD")
        with patch("urllib.request.urlopen", return_value=self.response):
            self.assertEqual(read_source(request).body, b"")
        self.response.read.assert_not_called()

    def test_unbounded_get_and_mutation_methods_are_rejected(self):
        with patch("urllib.request.urlopen") as open_url:
            with self.assertRaises(ValueError):
                read_source(self.request)
            with self.assertRaises(ValueError):
                read_source(urllib.request.Request(self.request.full_url, method="POST"), limit=100)
        open_url.assert_not_called()


if __name__ == "__main__":
    unittest.main()
