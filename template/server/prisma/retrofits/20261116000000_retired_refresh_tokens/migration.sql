-- CreateTable
CREATE TABLE `retired_refresh_tokens` (
    `fingerprint` CHAR(64) NOT NULL,
    `sessionId` VARCHAR(191) NOT NULL,
    `expiresAt` DATETIME(3) NOT NULL,

    INDEX `retired_refresh_tokens_sessionId_idx`(`sessionId`),
    INDEX `retired_refresh_tokens_expiresAt_idx`(`expiresAt`),
    PRIMARY KEY (`fingerprint`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `retired_refresh_tokens` ADD CONSTRAINT `retired_refresh_tokens_sessionId_fkey` FOREIGN KEY (`sessionId`) REFERENCES `sessions`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
