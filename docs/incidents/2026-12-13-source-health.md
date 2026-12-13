# Source-health failure on 13 December 2026

## Finding and impact

[Run 49156941800](https://github.com/SinaDevCool/gridpulse/actions/runs/49156941800)
at production commit `4bba8a21b3201ceef7e6ea1a006d71452cef620c` failed because the
runner could not connect to Geofabrik. MaStR passed. This workflow performs source
discovery and snapshots only: it did not deploy the application, replace an accepted
dataset or write to the database. The failure itself is not evidence that the map
or an accepted dataset was unavailable.

| Check | Original attempt | Fresh runner, same commit |
| --- | --- | --- |
| MaStR | Passed; 3,349,055,971-byte advertised ZIP | Passed; same size |
| Geofabrik | Failed before HTTP response: `URLError: [Errno 101] Network is unreachable` | Passed; 4,901,569,324-byte advertised PBF |
| Operator snapshots | 2/3, `valid=false`; command exited successfully | 2/3, `valid=false`; command exited successfully |
| Workflow | Failed | Passed |

The [original job log](https://github.com/SinaDevCool/gridpulse/actions/runs/49156941800/job/151216580707)
places the failure in the first Geofabrik request, fetching the Germany index page.
It occurred before dated-release parsing, PBF metadata or checksum retrieval.
The uploaded artifact contained only MaStR and operator results: the failing source
had no JSON diagnostic because its exception escaped before writing a report.

The artifact identifies the operator failure as HTTP 403 for E.DIS
`high-voltage-demand`. Both 50Hertz's connection-process page and the E.DIS
generation monitor responded successfully. The operator report establishes source
accessibility only; neither successful endpoint establishes numeric demand capacity.

## Root-cause assessment

The original implementation made one request per discovery stage. A single routing,
connection or read failure immediately failed required discovery, without bounded
retry or a source-specific failure artifact.

The [fresh-runner attempt](https://github.com/SinaDevCool/gridpulse/actions/runs/49156941800/job/151271852127)
passed Geofabrik at the same SHA without a code change. Local discovery also passed.
This supports a transient connectivity incident. It does **not** identify the failed
network hop, establish an IPv6-only fault, or prove that the publisher itself was
down. Python's final connection exception is insufficient to identify every address
attempted. No global resolver, address-family, TLS or security settings were changed.

The E.DIS 403 is a separate access restriction, not a transient-server response.
The existing operator command intentionally retained partial evidence and returned
success, but the workflow did not expose that advisory result prominently.

## Correction plan and implementation

1. Use a standard-library HTTP helper for monitored MaStR, national Geofabrik and
   operator requests. Retry connection/read errors and HTTP 408/429/500/502/503/504
   up to three times, with 20-second socket timeouts and 2/4-second backoff. Preserve
   request method, publisher URL, normal address resolution and TLS verification.
2. Keep permanent HTTP/TLS failures and release/checksum validation failures explicit.
   Do not fall back to an old release or accept an unverified dataset. Large exports
   are checked with HEAD; GET reads remain bounded to metadata/page sizes.
3. Wrap each scheduled check in a small read-only monitor. Write a status artifact
   for every completed check and a diagnostic manifest on failure, including each
   failed request attempt. Replace previous success artifacts on a failed local rerun.
4. Continue independent checks after failures, always summarize each source and
   retain artifacts. Required-source failures remain blocking. Partial operator
   snapshots retain their existing advisory policy, with explicit `degraded` status
   and warning annotations identifying inaccessible endpoints.
5. Add deterministic regression tests for recovery, exhaustion, permanent failures,
   checksum rejection, partial operator evidence, stale-artifact replacement and
   missing summary inputs. Include the new source modules in existing Python CI lint
   and formatting checks.

## Verification and release

The original run has been rerun successfully on a fresh GitHub runner. That recovery
used the original code and is evidence about the incident, not validation of the fix.
Local verification of the proposed code:

- 31 focused Python tests passed: HTTP retry/error handling, monitor reports,
  MaStR/Geofabrik discovery, operator snapshots and publishing contracts, and national
  release validation.
- 10 workflow-contract tests passed, including independent checks, summary/artifact
  retention and the absence of production credentials or source publication.
- Ruff lint/format checks, text encoding and Git whitespace checks passed.
- The updated monitor's live commands passed MaStR and Geofabrik, wrote all status
  artifacts, and explicitly reported E.DIS high-voltage HTTP 403 as advisory degradation.

Validation ran sequentially. An unrelated application build/browser regression was
not needed for this source-monitoring change.

Merge the focused change through normal PR review. After merge, manually dispatch
`Data · Source health` against `main` and inspect all three rows plus the retained
artifacts. A deliberately simulated network failure belongs in regression tests,
not an outage injected into production. No application deployment or database
migration is needed for this monitoring-only correction.

If Geofabrik still fails after retries on multiple fresh runners, use the captured
URL, error types and attempt history to investigate runner/publisher connectivity.
If E.DIS keeps returning 403, retain the advisory restriction until the operator
provides an accessible official endpoint or supported access method; do not mask
it by changing the source to an unrelated page.
