-- The fixed projection lets a read-only principal hold SELECT on the view
-- alone. Run under the application's stable, schema-scoped migration account.
-- Both equality filters are window partition columns so MySQL can push them
-- down into the indexed aggregation. The sample tie breaks on immutable ID.
CREATE OR REPLACE SQL SECURITY DEFINER VIEW `diagnostic_hourly_top` AS
WITH summaries AS (
    SELECT hour_start, severity, group_id,
        CAST(SUM(occurrences) AS UNSIGNED) AS occurrence_count,
        MIN(first_seen) AS first_seen, MAX(last_seen) AS last_seen,
        MAX(CONCAT(DATE_FORMAT(last_seen, '%Y%m%d%H%i%s%f'), id)) AS sample_position
    FROM diagnostic_buckets
    GROUP BY hour_start, severity, group_id
), ranked AS (
    SELECT summaries.*, ROW_NUMBER() OVER (
        PARTITION BY hour_start, severity ORDER BY occurrence_count DESC, group_id ASC
    ) AS group_rank
    FROM summaries
)
SELECT ranked.hour_start, ranked.severity, ranked.group_rank, ranked.group_id,
    ranked.occurrence_count, ranked.first_seen, ranked.last_seen,
    sample.source, sample.label, sample.code, sample.message, sample.frames, sample.release
FROM ranked
JOIN diagnostic_buckets AS sample ON sample.id = RIGHT(ranked.sample_position, 64)
WHERE ranked.group_rank <= 10;
