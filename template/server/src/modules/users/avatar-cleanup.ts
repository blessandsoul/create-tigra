import type { FastifyInstance } from 'fastify';
import type { Prisma } from '@prisma/client';
import { startRecurringJob } from '@/jobs/schedule.js';
import { prisma } from '@libs/prisma.js';
import { runAccountMutation } from '@libs/account-mutation.js';
import { logger } from '@libs/logger.js';
import { avatarFileFromUrl, avatarFileUrl, fileStorageService, type AvatarFile } from '@libs/storage/file-storage.service.js';
import { lockUser } from '@modules/auth/auth.repo.js';

export function avatarCleanupKey(file: AvatarFile): Prisma.AvatarCleanupWhereUniqueInput {
  return { userId_filename: { userId: file.userId, filename: file.filename } };
}

export async function protectPendingAvatar(file: AvatarFile): Promise<void> {
  // This record exists independently of the publish transaction, so an
  // interruption after writing bytes still leaves work for another replica.
  await prisma.avatarCleanup.create({ data: { ...file, dueAt: new Date(Date.now() + 10 * 60_000) } });
}

export async function queueReplacedAvatar(
  tx: Prisma.TransactionClient, userId: string, url: string | null,
): Promise<AvatarFile | null> {
  const file = avatarFileFromUrl(userId, url);
  if (!file) {
    if (url) logger.warn({ userId }, 'Avatar URL does not name a local file for this account');
    return null;
  }
  const dueAt = new Date();
  await tx.avatarCleanup.upsert({
    where: avatarCleanupKey(file), create: { ...file, dueAt }, update: { dueAt },
  });
  return file;
}

export async function tryAvatarCleanup(file: AvatarFile | null, immediate = true): Promise<void> {
  if (!file) return;
  try {
    await runAccountMutation(async tx => {
      // Writers and workers take the same owner lock before touching the
      // queue. A locking queue read also protects entries for purged users.
      await lockUser(tx, file.userId);
      const [queued] = await tx.$queryRaw<{ dueAt: Date }[]>`
        SELECT dueAt FROM avatar_cleanup
        WHERE userId = ${file.userId} AND filename = ${file.filename} FOR UPDATE
      `;
      if (!queued || (!immediate && queued.dueAt.getTime() > Date.now())) return;
      const owner = await tx.user.findUnique({ where: { id: file.userId }, select: { avatarUrl: true } });
      if (owner?.avatarUrl !== avatarFileUrl(file)) await fileStorageService.removeAvatarFile(file);
      await tx.avatarCleanup.delete({ where: avatarCleanupKey(file) });
    });
  } catch {
    // A failed unlink keeps its durable entry. Moving its due time forward
    // prevents this file from starving other work in the next bounded batch.
    logger.warn({ userId: file.userId }, 'Avatar cleanup deferred');
    await prisma.avatarCleanup.updateMany({
      where: { userId: file.userId, filename: file.filename }, data: { dueAt: new Date(Date.now() + 60_000) },
    }).catch(() => {});
  }
}

export async function cleanupDueAvatars(): Promise<void> {
  const files = await prisma.avatarCleanup.findMany({
    where: { dueAt: { lte: new Date() } }, orderBy: [{ dueAt: 'asc' }, { userId: 'asc' }, { filename: 'asc' }], take: 50,
  });
  for (const file of files) await tryAvatarCleanup(file, false);
}

export function startAvatarCleanupJob(app: FastifyInstance): void {
  startRecurringJob(app, { name: 'avatar-cleanup', firstRunDelayMs: 60_000, intervalMs: 60_000, run: cleanupDueAvatars });
}
