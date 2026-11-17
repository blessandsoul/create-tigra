# Performance metrics

The optional metrics module collects HTTP latency, Node process measurements,
named operation timings, and browser LCP, INP and CLS. Install with the Tigra
wizard or `npx create-tigra add metrics`, then apply the new Prisma migration
and regenerate the client before starting the server.

Set `METRICS_ENABLED=false` on the server to pause collection. Administrators
can still read earlier buckets. `NEXT_PUBLIC_METRICS_SAMPLE_RATE` is the
fraction of browser visits sampled, from 0 to 1, and defaults to 1. Set it
at client build time. Zero stops browser submissions.

## Reading stored measurements

`GET /api/v1/admin/metrics?from=2026-11-10T00:00:00Z&to=2026-11-11T00:00:00Z`
requires the normal admin session. The range includes the start and excludes
the end and may span at most seven days. Filter with `kind` and paginate with
`limit` (1–100) and the returned `nextCursor`. Use the same filters on later
pages. The response data has `buckets` and `nextCursor`.

One row represents one process's contribution to a five-minute UTC window.
Rows become visible after the window closes and the flush succeeds. Shutdown
attempts a final partial flush. A retry uses the original row IDs. Multiple
rows with the same time and labels may be contributions from separate process
lifetimes. Combine their counts, sums and histogram bins when bounds and
units match. Bounds are inclusive and the final count is for overflow.
A null release means the commit was unknown. Browser metrics do not inherit
the server's release identity.

Stored buckets have no automatic expiry. Each process caps active series and
pending windows. When storage stays unavailable beyond that buffer, newer
samples can be dropped. Missing buckets can mean inactivity or lost samples.

## Extending coverage

New Fastify routes are timed automatically by registered route template and
method. Measurements cover completed replies from the earliest request hook
through response completion. Aborts and timeouts that end before a reply
are excluded. Probes, CORS preflights and metrics endpoints are excluded.

Use `measureOperation` in the server metrics service for meaningful operations
such as a database call, worker job or time to first streamed chunk. Give the
operation a stable name such as `search.database`. Do not include identifiers
or duplicate the request timer. The operation's return value and errors still
reach its caller.

For new browser page groups, update the client metrics page matcher and the
server metrics page allowlist together. Match dynamic routes to a fixed group.
Web Vitals describe a document visit, so client navigation does not relabel
earlier observations. Browser delivery is best-effort. Each vital is sent at
most once per document, including when Back restores that document from
cache. Sends omit credentials and referrers and are not automatically retried.
Node event-loop delay records one mean per sample period.

Verify new measurements in a running generated app and check stored buckets
through the admin API. Keep user data and secrets out of metric labels.
