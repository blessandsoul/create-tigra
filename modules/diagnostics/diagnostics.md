# Investigating server errors and warnings

Start with the most recent completed UTC hour unless the user gives a range.
Check errors first and repeat for warnings when relevant. Use the app checkout
and its configured instance. Read the diagnostics through either path below.
Report observed counts and samples separately from what the source suggests
caused them. Use the recorded release to locate the matching source revision.

## Read with SQL

Connect with any read-only MySQL client (the `mysql` command line, a database GUI, or your own read-only tool) to
the application's database, and query the `diagnostic_hourly_top` view. Set the UTC hour you are investigating; the
hour format is `YYYY-MM-DD HH:00:00`.

```sql
SELECT hour_start, severity, group_rank, group_id, occurrence_count, first_seen, last_seen,
       source, label, code, message, frames, `release`
FROM diagnostic_hourly_top
WHERE hour_start = '2026-07-21 12:00:00'
  AND severity = 'error'
ORDER BY group_rank
LIMIT 10;
```

Use `severity = 'warning'` for warnings. The view returns at most ten groups for each exact hour and severity. Use
the admin API for custom intervals and for groups outside the hourly top ten.

A reader with read access to the whole schema can use the view as it is. For a diagnostics-only SQL account, grant
`SELECT` on `diagnostic_hourly_top` alone. Its fixed projection runs as the app's stable migration account. Use the
bundled `modules/diagnostics/prisma/diagnostic-hourly-view.sql` as a new migration when retrofitting an installed
diagnostics view. Keep the applied migration and run the new one with a schema-scoped account that will retain read
access to `diagnostic_buckets`.

## Read with an existing admin session

Use the project's existing admin session cookie jar. Do not print or copy the
cookies into diagnostic evidence. Replace the server origin and times below.

```sh
curl -fsS --cookie "$ADMIN_COOKIE_JAR" --get "$API_ORIGIN/api/v1/admin/diagnostics" \
  --data-urlencode 'from=2026-07-21T12:00:00Z' \
  --data-urlencode 'to=2026-07-21T13:00:00Z' \
  --data-urlencode 'severity=error' --data-urlencode 'limit=10'
```

`data.groups` is ranked by count, then group ID. Use `groupId` for one group
and `nextCursor` for more results with the same filters. `from` is inclusive,
`to` is exclusive, and both must identify five-minute boundaries with an
explicit timezone. A range can span up to seven days. Counts can change if
more batches arrive between requests. A valid empty range returns no groups.
MySQL can cancel a read at 1.5 seconds. On `503 DIAGNOSTICS_QUERY_TIMEOUT`,
retry with a narrower interval or a specific `groupId`.

Read `label`, `code`, `message`, and the first entry in `frames`. Open that
application-relative source file and inspect the function and line when known.
A null line means the stack came from compiled code without source maps. A
null release means the server commit was unavailable. The displayed sample and
release belong to the latest occurrence in the requested group and range.
When the commit is available locally, `git show <release>:server/<frame.file>`
opens the source at that release without switching branches.

## Maintain coverage

Unexpected request failures and failed recurring jobs are captured where the
scaffold handles them. Use `recordDiagnostic` from the diagnostics context
inside a request or job for a handled failure or an actionable warning. Use
a static operation name and add application-owned reason text to
`diagnosticMessages` when needed. Pass the original Error if it may be
rethrown. Keep all customer data and variable text out of labels and messages.

Counts persist in five-minute contributions. Writes normally flush within 15
seconds. Outages and shutdown can delay or drop samples after the bounded
buffer fills. Missing data alone does not establish that no failures occurred.
Diagnostics has no automatic expiry.
