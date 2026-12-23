from __future__ import annotations

import errno
import json
import tempfile
import unittest
import urllib.error
from datetime import datetime, timedelta, timezone
from http.client import RemoteDisconnected
from pathlib import Path
from unittest.mock import MagicMock, patch

from grid_data import source_monitor


class SourceMonitorTests(unittest.TestCase):
    def test_exhausted_network_failure_writes_artifacts_and_nonzero_exit(self):
        error = urllib.error.URLError(OSError(errno.ENETUNREACH, "Network is unreachable"))
        with (
            tempfile.TemporaryDirectory() as directory,
            patch("urllib.request.urlopen", side_effect=error) as open_url,
            patch("grid_data.source_http.time.sleep"),
        ):
            output = Path(directory)
            # A prior success in a reused directory must not survive this failure.
            (output / "geofabrik-germany.json").write_text('{"expected_md5":"stale"}')
            code = source_monitor.main(["check", "geofabrik", "--output-dir", directory])
            report = json.loads((output / "geofabrik-germany.json").read_text())
            status = json.loads((output / "geofabrik.status.json").read_text())
        self.assertEqual(code, 1)
        self.assertEqual(open_url.call_count, 3)
        self.assertFalse(report["accepted"])
        self.assertNotIn("expected_md5", report)
        self.assertEqual(status["status"], "failed")
        self.assertEqual(len(report["errors"][0]["request"]["attempts"]), 3)

    def test_mastr_one_transient_archive_failure_then_blocks(self):
        now = datetime.now(timezone.utc)
        archive = (
            f"https://download.marktstammdatenregister.de/Gesamtdatenexport_{now:%Y%m%d}_26.2.zip"
        )
        page = MagicMock()
        page.__enter__.return_value = page
        page.read.return_value = f'<a href="{archive}">export</a>'.encode()
        prior = {
            "url": archive,
            "checked_at": (now - timedelta(hours=24)).isoformat(),
            "status": 200,
            "content_length": 100,
        }
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "output"
            state = Path(directory) / "state.json"
            source_monitor._write_json(state, {"status": "passed", "manifest": prior})
            for expected in ("degraded", "failed"):
                with (
                    patch(
                        "urllib.request.urlopen", side_effect=[page] + [RemoteDisconnected()] * 3
                    ),
                    patch("grid_data.source_http.time.sleep"),
                ):
                    result = source_monitor.run_check("mastr", output, state)
                self.assertEqual(result["status"], expected)
                self.assertFalse(json.loads((output / "mastr.json").read_text())["accepted"])
                self.assertEqual(json.loads(state.read_text())["status"], expected)
                if expected == "degraded":
                    self.assertEqual(
                        json.loads((output / "mastr.last-verified.json").read_text()), prior
                    )
                else:
                    self.assertFalse((output / "mastr.last-verified.json").exists())

    def test_mastr_grace_rejects_stale_or_invalid_evidence_and_permanent_failure(self):
        now = datetime.now(timezone.utc)
        url = f"https://download.marktstammdatenregister.de/Gesamtdatenexport_{now:%Y%m%d}_26.2.zip"
        prior = {"url": url, "checked_at": now.isoformat(), "status": 200, "content_length": 100}
        error = source_monitor.SourceRequestError(
            urllib.request.Request(url, method="HEAD"),
            [{"retryable": True, "message": "disconnect"}] * 3,
        )
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / "state.json"
            self.assertIsNone(source_monitor._prior_mastr(state, error, now))
            for bad in (
                {**prior, "checked_at": (now - timedelta(hours=49)).isoformat()},
                {**prior, "url": url.replace(f"{now:%Y%m%d}", "20000101")},
                {**prior, "content_length": 0},
                {**prior, "checked_at": "bad"},
            ):
                source_monitor._write_json(state, {"status": "passed", "manifest": bad})
                self.assertIsNone(source_monitor._prior_mastr(state, error, now))
            source_monitor._write_json(state, {"status": "passed", "manifest": prior})
            error.failures[-1] = {"retryable": False, "message": "403"}
            self.assertIsNone(source_monitor._prior_mastr(state, error, now))

    def test_validation_failure_is_not_retried_or_replaced_with_an_old_release(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch.dict(
                source_monitor._SOURCES,
                {"geofabrik": ("Geofabrik", "geofabrik-germany.json", self._bad_checksum)},
            ):
                result = source_monitor.run_check("geofabrik", Path(directory))
            self.assertEqual(result["status"], "failed")
            self.assertEqual(result["errors"][0]["error"], "invalid Geofabrik checksum")

    @staticmethod
    def _bad_checksum(_path):
        raise RuntimeError("invalid Geofabrik checksum")

    def test_partial_operator_evidence_is_visible_and_remains_advisory(self):
        error = urllib.error.HTTPError("https://operator.example/", 403, "Forbidden", {}, None)
        response = MagicMock()
        response.__enter__.return_value = response
        response.read.return_value = b"<html><title>Netzanschluss</title></html>"
        response.status = 200
        response.headers = {}
        with (
            tempfile.TemporaryDirectory() as directory,
            patch("urllib.request.urlopen", side_effect=[response, response, error]) as open_url,
            patch("grid_data.source_http.time.sleep") as sleep,
            patch("builtins.print") as output,
        ):
            result = source_monitor.run_check("operators", Path(directory))
            report = json.loads((Path(directory) / "operator-evidence.json").read_text())
        self.assertEqual(result["status"], "degraded")
        self.assertFalse(report["valid"])
        self.assertEqual(report["record_count"], 2)
        self.assertEqual(len(report["errors"]), 1)
        self.assertTrue(all(record["capacity_observations"] == [] for record in report["records"]))
        self.assertEqual(open_url.call_count, 3)  # one request per endpoint, no 403 retry
        sleep.assert_not_called()
        self.assertTrue(any("::warning::" in call.args[0] for call in output.call_args_list))
        self.assertEqual(report["errors"][0]["request"]["attempts"][0]["http_status"], 403)

    def test_missing_status_is_reported_as_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            summary, failed = source_monitor.summarize(Path(directory))
        self.assertTrue(failed)
        self.assertEqual(summary.count("No readable status artifact"), 3)

    def test_summary_separates_success_failure_and_advisory_and_escapes_errors(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory)
            for source, status in (
                ("mastr", "passed"),
                ("geofabrik", "failed"),
                ("operators", "degraded"),
            ):
                source_monitor._write_json(
                    output / f"{source}.status.json",
                    {
                        "status": status,
                        "artifact": f"{source}.json",
                        "errors": []
                        if status == "passed"
                        else [{"error": "403 | <blocked>\nnext"}],
                    },
                )
            summary, failed = source_monitor.summarize(output)
        self.assertTrue(failed)
        self.assertIn("| MaStR export | passed |", summary)
        self.assertIn("| Geofabrik Germany | failed |", summary)
        self.assertIn("(advisory) | degraded |", summary)
        self.assertIn("403 &#124; &lt;blocked&gt; next", summary)

    def test_summary_with_advisory_only_is_successful_and_appends_to_actions_summary(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory)
            for source in source_monitor._SOURCES:
                source_monitor._write_json(
                    output / f"{source}.status.json",
                    {
                        "status": "degraded" if source == "operators" else "passed",
                        "errors": [],
                        "artifact": f"{source}.json",
                    },
                )
            summary_path = output / "summary.md"
            summary_path.write_text("existing\n")
            with patch.dict("os.environ", {"GITHUB_STEP_SUMMARY": str(summary_path)}):
                code = source_monitor.main(["summary", "--output-dir", directory])
            text = summary_path.read_text()
        self.assertEqual(code, 0)
        self.assertTrue(text.startswith("existing\n"))
        self.assertIn("Official source health", text)


if __name__ == "__main__":
    unittest.main()
