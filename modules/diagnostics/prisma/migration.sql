CREATE TABLE `diagnostic_buckets` (
    `id` CHAR(64) NOT NULL,
    `bucket_start` DATETIME(3) NOT NULL,
    `hour_start` DATETIME(3) NOT NULL,
    `group_id` CHAR(64) NOT NULL,
    `severity` VARCHAR(8) NOT NULL,
    `source` VARCHAR(12) NOT NULL,
    `label` VARCHAR(191) NOT NULL,
    `code` VARCHAR(64) NULL,
    `message` VARCHAR(255) NOT NULL,
    `frames` JSON NOT NULL,
    `occurrences` INTEGER UNSIGNED NOT NULL,
    `first_seen` DATETIME(3) NOT NULL,
    `last_seen` DATETIME(3) NOT NULL,
    `release` VARCHAR(64) NULL,
    INDEX `diagnostic_buckets_bucket_start_severity_group_id_idx`(`bucket_start`, `severity`, `group_id`),
    INDEX `diagnostic_buckets_hour_start_severity_group_id_idx`(`hour_start`, `severity`, `group_id`),
    INDEX `diagnostic_buckets_group_id_bucket_start_idx`(`group_id`, `bucket_start`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- Both equality filters are window partition columns so MySQL can push them
-- down into the indexed aggregation. The sample tie breaks on immutable ID.
CREATE SQL SECURITY INVOKER VIEW `diagnostic_hourly_top` AS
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
