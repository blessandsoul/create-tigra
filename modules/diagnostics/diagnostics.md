# Investigating server errors and warnings

Start with the most recent completed UTC hour unless the user gives a range.
Check errors first and repeat for warnings when relevant. Use the app checkout
and its configured instance. Read the diagnostics through either path below.
Report observed counts and samples separately from what the source suggests
caused them. Use the recorded release to locate the matching source revision.

## Read with the shared MySQL skill

Use `seed-mysql-control` with the application's existing read-only access.
The example uses PowerShell. Set the checkout, instance and UTC hour for the
project under investigation. The hour format is `YYYY-MM-DD HH:00:00`.

```powershell
$tool = 'C:/Users/seed/Documents/GitHub/seed-plugins/mysql/mysql_control.py'
$app = 'C:/path/to/generated-app'
$instance = 'kotiko'
$hour = (Get-Date).ToUniversalTime().AddHours(-1).ToString('yyyy-MM-dd HH:00:00')
uv run --script $tool select $instance --repo-root $app --table diagnostic_hourly_top --columns hour_start,severity,group_rank,group_id,occurrence_count,first_seen,last_seen,source,label,code,message,frames,release --where "hour_start=$hour" --where 'severity=error' --limit 10
```

Sort returned rows by `group_rank`. Use `severity=warning` for warnings. The
view returns at most ten groups for each exact hour and severity. Use the
admin API for custom intervals and for groups outside the hourly top ten.

The shared toolkit's existing reader has schema-wide read access. For a
diagnostics-only SQL principal, grant `SELECT` on `diagnostic_hourly_top`
alone. Its fixed projection runs as the app's stable migration account. Use
the bundled `modules/diagnostics/prisma/diagnostic-hourly-view.sql` as a new
migration when retrofitting an installed diagnostics view. Keep the applied
migration and run the new one with a schema-scoped account that will retain
read access to `diagnostic_buckets`.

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
