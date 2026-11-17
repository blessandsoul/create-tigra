-- CreateTable
CREATE TABLE `avatar_cleanup` (
    `userId` VARCHAR(191) NOT NULL,
    `filename` VARCHAR(191) NOT NULL,
    `dueAt` DATETIME(3) NOT NULL,

    INDEX `avatar_cleanup_dueAt_idx`(`dueAt`),
    PRIMARY KEY (`userId`, `filename`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
