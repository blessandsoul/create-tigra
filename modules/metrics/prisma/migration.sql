-- Additive: existing application tables and migration history are untouched.
CREATE TABLE `metric_buckets` (
    `id` CHAR(64) NOT NULL,
    `bucket_start` DATETIME(3) NOT NULL,
    `kind` VARCHAR(24) NOT NULL,
    `label` VARCHAR(191) NOT NULL,
    `method` VARCHAR(16) NOT NULL,
    `unit` VARCHAR(12) NOT NULL,
    `count` INTEGER UNSIGNED NOT NULL,
    `sum` DOUBLE NOT NULL,
    `bounds` JSON NOT NULL,
    `histogram` JSON NOT NULL,
    `release` VARCHAR(64) NULL,
    INDEX `metric_buckets_bucket_start_id_idx`(`bucket_start`, `id`),
    INDEX `metric_buckets_kind_bucket_start_id_idx`(`kind`, `bucket_start`, `id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
