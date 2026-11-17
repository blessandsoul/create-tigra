/**
 * Cleanup Deleted Accounts Job
 *
 * Permanently purges soft-deleted user accounts after a 30-day retention period.
 * Claims the account before deleting its media (public AND private tier), then
 * hard-deletes the user record (cascades to refresh tokens and sessions;
 * IP blocks the user created as an admin are kept, with blockedBy set to NULL).
 *
 * The claim and restore compete on the same row. After a claim commits, a
 * failed or interrupted media deletion leaves a retryable row that cannot be
 * restored with missing files.
 *
 * Runs about a minute after start, then once a day (jobs/schedule.ts): a
 * deploy or restart never pushes the purge back by another day.
 * `purgeDeletedAccounts()` is exported so it can also be run on demand (tests,
 * an operator script) without waiting for the schedule.
 */

import type { FastifyInstance } from 'fastify';
import { prisma } from '@libs/prisma.js';
import { logger } from '@libs/logger.js';
import { fileStorageService } from '@libs/storage/file-storage.service.js';
import { startRecurringJob } from './schedule.js';

const INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours
const FIRST_RUN_DELAY_MS = 60 * 1000;
/** Days a soft-deleted account is kept (restorable by an admin) before the purge. */
export const RETENTION_DAYS = 30;
export const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;

export interface PurgeResult {
  found: number;
  purged: number;
  failed: number;
}

/**
 * Purge every account soft-deleted more than RETENTION_DAYS ago.
 *
 * One failing account is logged and skipped; it never stops the others. A
 * failure here is a real problem (data kept past its promised deletion), so it
 * is logged at error level with the user id.
 */
export async function purgeDeletedAccounts(now: Date = new Date()): Promise<PurgeResult> {
  const cutoffDate = new Date(now.getTime() - RETENTION_MS);

  // Claims stay due even if the next worker starts with an earlier clock.
  const usersToDelete = await prisma.user.findMany({
    where: {
      deletedAt: { not: null },
      OR: [{ deletedAt: { lt: cutoffDate } }, { purgeStartedAt: { not: null } }],
    },
    select: { id: true, purgeStartedAt: true },
  });

  const result: PurgeResult = { found: usersToDelete.length, purged: 0, failed: 0 };

  for (const user of usersToDelete) {
    try {
      if (!user.purgeStartedAt) {
        await prisma.user.updateMany({
          where: { id: user.id, deletedAt: { lt: cutoffDate }, purgeStartedAt: null },
          data: { purgeStartedAt: now },
        });
      }
      const purged = await prisma.$transaction(async (tx) => {
        // A row lock prevents simultaneous workers from touching its media.
        // Skipped rows stay eligible for retry without blocking other purges.
        const rows = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM users WHERE id = ${user.id}
            AND deletedAt IS NOT NULL AND purgeStartedAt IS NOT NULL
          FOR UPDATE SKIP LOCKED
        `;
        if (!rows.length) return false;
        await fileStorageService.deleteUserMedia(user.id);
        await tx.user.delete({ where: { id: user.id } });
        return true;
      }, { timeout: 30_000 });
      if (purged) result.purged++;
    } catch (error) {
      result.failed++;
      logger.error({ err: error, userId: user.id }, 'Failed to purge deleted account');
    }
  }

  // One line per run, also when nothing was due: the log then shows the purge
  // really runs (it used to say nothing unless it found an account).
  logger.info(
    { purgedCount: result.purged, failedCount: result.failed, totalFound: result.found },
    'Deleted accounts purge complete',
  );
  return result;
}

export function startCleanupDeletedAccountsJob(app: FastifyInstance): void {
  startRecurringJob(app, {
    name: 'purge-deleted-accounts',
    intervalMs: INTERVAL_MS,
    firstRunDelayMs: FIRST_RUN_DELAY_MS,
    run: () => purgeDeletedAccounts(),
  });
}
