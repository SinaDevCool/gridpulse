"""Read-only CI monitoring, with artifacts for both successful and failed checks."""

from __future__ import annotations

import argparse
import json
import os
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .geofabrik import discover_germany_pbf
from .health import discover_mastr_export
from .operator_evidence import fetch_operator_sources
from .source_http import SourceRequestError

_SOURCES = {
    "mastr": ("MaStR export", "mastr.json", discover_mastr_export),
    "geofabrik": ("Geofabrik Germany", "geofabrik-germany.json", discover_germany_pbf),
    "operators": (
        "Operator context endpoints (advisory)",
        "operator-evidence.json",
        fetch_operator_sources,
    ),
}


def _write_json(path: Path, value: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def _annotation(level: str, message: str) -> None:
    # External error text must not introduce additional Actions workflow commands.
    escaped = message.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")
    print(f"::{level}::{escaped}")


# Daily monitor: allow at most one missed check, and only on a recent
# publisher archive HEAD failure. This is discovery metadata, not accepted data.
_MAX_PRIOR_AGE = timedelta(hours=48)
_MAX_ARCHIVE_AGE = timedelta(hours=72)
_ARCHIVE = re.compile(
    r"https://download\.marktstammdatenregister\.de/Gesamtdatenexport_(\d{8})_\d+\.\d+\.zip"
)


def _recent_mastr_manifest(manifest: dict, now: datetime) -> bool:
    try:
        match = _ARCHIVE.fullmatch(manifest["url"])
        if not match:
            return False
        published = datetime.strptime(match.group(1), "%Y%m%d").replace(tzinfo=timezone.utc)
        checked = datetime.fromisoformat(manifest["checked_at"])
        return (
            manifest["status"] == 200
            and type(manifest["content_length"]) is int
            and manifest["content_length"] > 0
            and timedelta(0) <= now - checked < _MAX_PRIOR_AGE
            and timedelta(0) <= now - published < _MAX_ARCHIVE_AGE
        )
    except (KeyError, TypeError, ValueError, OverflowError):
        return False


def _prior_mastr(state_path: Path, error: Exception, now: datetime) -> dict | None:
    if (
        not isinstance(error, SourceRequestError)
        or error.method != "HEAD"
        or not _ARCHIVE.fullmatch(error.url)
        or len(error.failures) != 3
        or not all(item.get("retryable") is True for item in error.failures)
    ):
        return None
    try:
        prior = json.loads(state_path.read_text(encoding="utf-8"))
        manifest = prior["manifest"]
        if prior["status"] == "passed" and _recent_mastr_manifest(manifest, now):
            return manifest
    except (OSError, KeyError, TypeError, ValueError):
        pass
    return None


def run_check(source: str, output_dir: Path, state_path: Path | None = None) -> dict:
    label, filename, check = _SOURCES[source]
    output = output_dir / filename
    result = {
        "schema_version": "source-health-status-v1",
        "source": source,
        "label": label,
        "checked_at": datetime.now(timezone.utc).replace(microsecond=0).isoformat(),
        "status": "passed",
        "artifact": filename,
        "errors": [],
    }
    prior = None
    if source == "mastr":
        (output_dir / "mastr.last-verified.json").unlink(missing_ok=True)
    try:
        report = check(output)
        if source == "operators" and not report["valid"]:
            # Preserve the snapshot command's advisory policy. Make partial coverage visible.
            result["status"] = "degraded"
            result["errors"] = report["errors"]
            for error in report["errors"]:
                _annotation("warning", f"{label}: {error['endpoint_key']}: {error['error']}")
    except Exception as error:  # noqa: BLE001 - a failed check must still produce an artifact
        result["status"] = "failed"
        result["errors"] = [
            {
                "error_type": type(error).__name__,
                "error": str(error),
                **({"request": error.details()} if isinstance(error, SourceRequestError) else {}),
            }
        ]
        # Replace any previous success artifact so a reused output directory cannot lie.
        _write_json(output, {**result, "accepted": False})
        if source == "mastr" and state_path is not None:
            prior = _prior_mastr(state_path, error, datetime.now(timezone.utc))
            if prior is not None:
                result["status"] = "degraded"
                result["stale"] = True
                result["last_verified_at"] = prior["checked_at"]
                _write_json(output_dir / "mastr.last-verified.json", prior)
                _write_json(output, {**result, "accepted": False})
        _annotation(
            "warning" if result["status"] == "degraded" else "error",
            f"{label}: {error}"
            + (f"; stale discovery evidence from {prior['checked_at']}" if prior else ""),
        )
    if source == "mastr" and state_path is not None:
        # Never renew prior evidence on a failure; the next failed check blocks.
        _write_json(
            state_path,
            {
                "status": result["status"],
                "manifest": report if result["status"] == "passed" else prior,
            },
        )
    _write_json(output_dir / f"{source}.status.json", result)
    print(f"{label}: {result['status']}; evidence: {output}")
    return result


def _cell(value: str) -> str:
    return (
        value.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace("|", "&#124;")
        .replace("\r", " ")
        .replace("\n", " ")
        .replace("`", "&#96;")
    )


def summarize(output_dir: Path) -> tuple[str, bool]:
    lines = [
        "## Official source health",
        "",
        "| Source | Result | Detail |",
        "| --- | --- | --- |",
    ]
    failed = False
    for source, (label, _, _) in _SOURCES.items():
        try:
            result = json.loads((output_dir / f"{source}.status.json").read_text(encoding="utf-8"))
            status = result["status"]
            detail = "; ".join(error["error"] for error in result["errors"]) or result["artifact"]
            if result.get("stale"):
                detail += f"; stale evidence from {result['last_verified_at']}"
        except (OSError, ValueError, KeyError, TypeError):
            status, detail = "failed", "No readable status artifact; inspect the check logs."
        failed |= status not in {"passed", "degraded"}
        lines.append(f"| {_cell(label)} | {_cell(status)} | {_cell(detail)} |")
    lines.extend(
        [
            "",
            "Operator context checks are advisory; degraded means incomplete evidence, not healthy.",
            "MaStR permits one transient archive HEAD failure with recent prior evidence; repeated failures, stale/missing evidence and Geofabrik failures block.",
            "Discovery does not accept or publish a data release, or establish connection capacity.",
            "",
        ]
    )
    return "\n".join(lines), failed


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("check", "summary"))
    parser.add_argument("source", nargs="?", choices=tuple(_SOURCES))
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--mastr-state", type=Path)
    args = parser.parse_args(argv)
    if args.command == "check":
        if args.source is None:
            parser.error("check requires a source")
        return int(run_check(args.source, args.output_dir, args.mastr_state)["status"] == "failed")
    summary, failed = summarize(args.output_dir)
    if path := os.environ.get("GITHUB_STEP_SUMMARY"):
        with Path(path).open("a", encoding="utf-8") as stream:
            stream.write(summary)
    else:
        print(summary)
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
