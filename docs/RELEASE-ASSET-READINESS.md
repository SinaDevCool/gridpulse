# Release asset readiness

Production release 107 (run 51627438472) uploaded both of the JavaScript
chunks that later returned 404 during the Finder browser smoke test.
The Operations HTML already carried the candidate SHA and the HTTP health
suite passed. Browser startup then timed out; automatic Worker rollback
restored the previously recorded version. This is consistent with Cloudflare
deployment version skew/asset propagation, not a missing file in the
validated build. The precise edge location's internal routing cannot be
determined from the available logs.

See [Cloudflare's version skew and static assets
documentation](https://developers.cloudflare.com/workers/versions-and-deployments/version-skew/).

Both staging and production now require the exact candidate SHA on the
Operations, Finder and Sites documents and fetch each compiled browser
JavaScript/CSS asset in the previously verified sealed artifact. The response
must be 200, have the appropriate MIME type and match the artifact SHA-256.
A 404, 502, 503, 504, different HTML build or transport timeout can settle
within a single two-minute deadline. Only outstanding assets are fetched
again; final document identity is rechecked. Unexpected status, incorrect
content type or content hash fails immediately. Browser checks, environment
approval, release freezes, and automatic production rollback are unchanged.

This is a deployment-only readiness gate, not a guarantee of propagation to
every Cloudflare point of presence, or of availability for an old browser tab
after a new deployment. Persistent missing assets remain blocking. No extra
scheduled jobs, services, plan upgrades, or paid infrastructure are required.

The staging run 51635511650 exposed an intentional HTTP 307 on bare
`/operations`. The readiness gate now requests its canonical scenario URL,
`/operations?view=overview&window=today&mode=scenario`, directly. Unexpected
document or asset redirects still fail closed; no redirect to a different
host is accepted.
