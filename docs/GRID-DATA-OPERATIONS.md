# Grid data operations

## Release states

`started → downloaded → parsing → staged → validating → published`

Any run can instead become `failed` or `rejected`. A dataset release becomes visible only after
its validation report has `valid=true` and the service-role-only activation function succeeds.
The previously active release becomes `superseded` in the same database transaction.

## MaStR daily operation

### Read-only source monitoring

`Data · Source health` runs daily and can be dispatched manually. It does not publish
data or use database credentials. Its three independent checks continue after another
source fails, then always write an Actions summary and upload `grid-source-health`.

- MaStR and national Geofabrik discovery are required. Connection/read failures and
  HTTP 408, 429, 500, 502, 503 and 504 receive at most three attempts, with a 20-second
  socket timeout per attempt and 2/4-second backoff. The job remains capped at 15 minutes.
- Permanent HTTP errors (including 403/404), TLS errors and invalid/missing release
  checksums do not receive retries. Geofabrik exhaustion remains blocking.
- MaStR archive HEAD exhaustion may be advisory for a single daily check only when
  the preceding main-branch check passed, the verified metadata is under 48 hours
  old and the dated publisher archive is under 72 hours old. A repeated failure,
  missing/expired cache, permanent error or invalid metadata blocks. The last
  verified discovery manifest is retained separately and explicitly marked stale;
  it is not a new accepted data release. No ingestion or publication is changed.
- Operator snapshots remain advisory, matching the existing snapshot command. Partial
  evidence is explicitly `degraded` in the summary, with an Actions warning per failed
  endpoint. A green run does not mean every operator page is accessible.
- Each source has a `*.status.json` artifact. Successful raw manifests retain their
  existing schema. Failed discovery writes an unaccepted diagnostic in place of its
  raw manifest, including the failing request, exception and each failed attempt.
  Consumers must require the normal manifest schema before treating it as an input.

Reproduce the exact monitoring checks without downloading the large exports:

```powershell
$env:PYTHONPATH = "services/grid-data/src"
python -m grid_data.source_monitor check mastr --output-dir .codex-tmp/source-health
python -m grid_data.source_monitor check geofabrik --output-dir .codex-tmp/source-health
python -m grid_data.source_monitor check operators --output-dir .codex-tmp/source-health
python -m grid_data.source_monitor summary --output-dir .codex-tmp/source-health
```

For `Network is unreachable`, compare a fresh runner attempt before changing source URLs
or IP-family settings: the final socket error alone does not identify which addresses
failed. For operator HTTP 403, retain the endpoint and report the restriction; do not
replace it with an unrelated page or infer missing capacity values.

### Ingestion

1. Run `grid-data check-mastr` and compare URL, ETag, Last-Modified and content length.
2. If unchanged, finish without downloading.
3. Download to a `.part` file and resume with HTTP Range after interruption.
4. Calculate SHA-256 and preserve the source manifest.
5. Stream only relevant electrical-unit XML members and resolve MaStR catalogue identifiers.
6. Filter the accepted geographic scope.
7. Quarantine malformed coordinates; retain assets whose location is municipality-only.
8. Stage rows against a non-active dataset release.
9. Reconcile staged and parsed record counts.
10. Activate the release.
11. Refresh node/radius metrics in batches of 25 nodes through
    `refresh_grid_node_asset_context_batch`; each batch remains below the API timeout.

## Rollback

Rollback is a database operation, not a file overwrite:

1. Select the most recent valid `superseded` release for the source.
2. Mark the current release `rolled_back`.
3. Mark the selected release `active`.
4. Refresh spatial metrics.
5. Record the reason and operator in the validation report.

Do not delete ingestion history or source artifacts during rollback.

## Failure rules

- A changed XML schema fails before publication.
- An empty geographic extract is rejected.
- A record-count mismatch is rejected.
- Unknown catalogue values are retained as unknown and reported.
- Invalid coordinates do not become map points.
- Missing capacity evidence remains `not established`; it never becomes zero.
- Registered unit MW is asset context, never connection headroom.

## Secrets

`SUPABASE_SERVICE_ROLE_KEY` is required only by the trusted batch publisher. It must not use a
`VITE_` prefix, enter browser bundles, appear in command output, or be committed. Raw artifacts
belong in private object storage with checksums and retention controls.

## External operational gate

Cloudflare R2 is not enabled on the current Cloudflare account. Enable it in the Cloudflare
dashboard before creating the `gridpulse-grid-artifacts` bucket. This may require accepting
Cloudflare billing terms and cannot be completed safely by application code.

## Current official release

- Scope: Germany-wide exact public generation and storage locations
- Source publication: 2026-08-10, MaStR export version 26.1
- Compressed bytes: 3,130,298,194
- SHA-256: `e8f2203b90e77f1a52b5be82c18cb11b6358fc27c1acd0f7e4e794c78e8b8b1c`
- Parsed and published map rows: 364,663
- Exact generation locations: 357,703
- Exact storage locations: 6,960
- Active release: `94ce31d6-3b18-4d81-a301-8503f77b586c`

The accepted national map release retains only generation and storage units with public exact
coordinates. Municipality-only and withheld locations remain absent rather than being placed at
invented coordinates. The bundled OSM fallback remains the south-Berlin/Brandenburg pilot and is
used only when the live national API is unavailable.

## National OSM operation

1. Discover the 14 state extracts with `discover-geofabrik-states`.
2. Download each PBF with resumable `.part` handling and retain its manifest.
3. Verify the advertised MD5 before parsing; a mismatch stops the state run.
4. Stream nodes, ways and assembled multipolygons with `parse-osm-pbf`.
5. Review the rejected-record NDJSON and mandatory validation gates.
6. Generate COPY files with `write-osm-copy`; do not generate per-row migrations.
7. Stage into the existing canonical tables under a non-active artifact/release.
8. Validate counts, geometry, boundaries, duplicates, metadata and GiST indexes.
9. Aggregate accepted state reports and atomically activate through existing release governance.
10. Project only accepted topology and release lineage to Neo4j, then reconcile counts and IDs.

The national CI workflow deliberately fails at staging if immutable artifact storage or batch
database credentials are absent. That failure is truthful: fixtures and the Brandenburg artifact
are never promoted as Germany-wide coverage.

## Monitoring and CI runner usage

The production monitor retains hourly application, endpoint, data-boundary and tile
checks. Browser map and enabled public MILP checks run every four hours (00:17,
04:17, 08:17, 12:17, 16:17 and 20:17 UTC), on manual dispatch, and remain mandatory
after deployment where enabled. A browser-only regression may therefore take up
to four hours to detect between deployments; API failures still surface hourly.

Baseline from Actions run 51115053259: roughly 141 seconds for the full check,
including about 119 seconds after the HTTP checks completed. Removing the browser
setup and execution from 18 of 24 scheduled checks per day projects roughly
1,070 runner-minutes saved per 30 days (assuming the observed enabled MILP and
similar timings). These are runtime estimates, not measured post-change savings
or a bill reduction. Standard Linux runners for the public repository are free.

In candidate validation, Finder and shared browser suites share dependency
installation and the exact sealed candidate artifact. Each still runs separately
with its original config, separate report artifact, independent failure result,
and an artifact verification between suites. The Operations browser suite remains
isolated on its required compatibility artifact. Run 49175053967 showed about
47 seconds of duplicated checkout, install, download and browser preparation in
the shared job, which is the expected per-validation saving. All release and
schema gates remain unchanged, and superseded PR runs already cancel automatically.

Core `npm run grid:*` Python entrypoints now use the same cross-platform wrapper;
set `GRIDPULSE_PYTHON` to an interpreter path if it is not on PATH as `python`.
`npm run verify:canonical` uses the sibling GridPulse-Fullb repository's virtual
environment (`.venv/Scripts/python.exe` on Windows, `.venv/bin/python` elsewhere;
override with `GRIDPULSE_BACKTEST_PYTHON`). Slow and deployed-security gates retain
their explicit opt-in environment variables. The Windows-specific memory profiler
remains Windows-specific.
