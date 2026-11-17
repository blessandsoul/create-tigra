import { beforeEach, expect, it, vi } from 'vitest';
import { fileStorageService } from '@libs/storage/file-storage.service.js';
import { cleanupDueAvatars, tryAvatarCleanup } from '../avatar-cleanup.js';

const db = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  user: { findUnique: vi.fn() },
  avatarCleanup: { findMany: vi.fn(), delete: vi.fn(), updateMany: vi.fn() },
}));
vi.mock('@libs/prisma.js', () => ({ prisma: db }));
vi.mock('@libs/account-mutation.js', () => ({
  runAccountMutation: async (write: (transaction: typeof db) => Promise<unknown>): Promise<unknown> => write(db),
}));
vi.mock('@modules/auth/auth.repo.js', () => ({ lockUser: vi.fn() }));
vi.mock('@libs/storage/file-storage.service.js', async importOriginal => ({
  ...await importOriginal<typeof import('@libs/storage/file-storage.service.js')>(),
  fileStorageService: { removeAvatarFile: vi.fn() },
}));

const file = { userId: 'user-test', filename: 'old.webp' };
beforeEach(() => {
  vi.resetAllMocks();
  db.$queryRaw.mockResolvedValue([{ dueAt: new Date(0) }]);
  db.user.findUnique.mockResolvedValue(null);
  db.avatarCleanup.updateMany.mockResolvedValue({ count: 1 });
});

it('leaves a cleanup record when unlink fails and schedules a retry', async () => {
  vi.mocked(fileStorageService.removeAvatarFile).mockRejectedValueOnce(new Error('disk'));
  await tryAvatarCleanup(file);
  expect(db.avatarCleanup.delete).not.toHaveBeenCalled();
  expect(db.avatarCleanup.updateMany).toHaveBeenCalledWith({
    where: file, data: { dueAt: expect.any(Date) },
  });
});

it('drops stale cleanup work for the file still selected in the database', async () => {
  db.user.findUnique.mockResolvedValue({ avatarUrl: '/uploads/users/user-test/avatar/old.webp' });
  await tryAvatarCleanup(file);
  expect(fileStorageService.removeAvatarFile).not.toHaveBeenCalled();
  expect(db.avatarCleanup.delete).toHaveBeenCalledOnce();
});

it('processes a bounded batch of eligible cleanup records', async () => {
  db.avatarCleanup.findMany.mockResolvedValue([file]);
  await cleanupDueAvatars();
  expect(db.avatarCleanup.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 50 }));
  expect(fileStorageService.removeAvatarFile).toHaveBeenCalledExactlyOnceWith(file);
});
