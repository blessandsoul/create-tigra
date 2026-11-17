import { beforeEach, expect, it, vi } from 'vitest';
import { assertMutationActor } from '@libs/account-mutation.js';
import { fileStorageService } from '@libs/storage/file-storage.service.js';
import { testUsers } from '@/test/setup.js';
import { usersService } from '../users.service.js';
import { usersRepository } from '../users.repo.js';
import { protectPendingAvatar, queueReplacedAvatar, tryAvatarCleanup } from '../avatar-cleanup.js';

const tx = vi.hoisted(() => ({ avatarCleanup: { findUnique: vi.fn(), delete: vi.fn() } }));
vi.mock('@libs/account-mutation.js', () => ({
  assertMutationActor: vi.fn(),
  runAccountMutation: async (write: (transaction: typeof tx) => Promise<unknown>): Promise<unknown> => write(tx),
}));
vi.mock('@modules/auth/auth.repo.js');
vi.mock('../users.repo.js');
vi.mock('../avatar-cleanup.js');
vi.mock('@libs/storage/image-optimizer.service.js', () => ({
  imageOptimizerService: { optimizeAvatar: vi.fn(async (bytes: Buffer) => bytes) },
}));
vi.mock('@libs/storage/file-storage.service.js', async importOriginal => {
  const actual = await importOriginal<typeof import('@libs/storage/file-storage.service.js')>();
  return { ...actual, fileStorageService: { allocateAvatar: vi.fn(), publishAvatar: vi.fn() } };
});

const user = testUsers.validUser;
const actor = { userId: user.id, sessionId: 'fixture-session' };
const next = { userId: user.id, filename: 'avatar-1234567890abcdef.webp' };
const previous = { userId: user.id, filename: 'old.webp' };
const oldUrl = `/uploads/users/${user.id}/avatar/${previous.filename}`;
const newUrl = `/uploads/users/${user.id}/avatar/${next.filename}`;
const upload = (): Promise<{ avatarUrl: string }> =>
  usersService.uploadAvatar(user.id, Buffer.from('image fixture'), 'avatar.png', actor);

beforeEach(() => {
  vi.resetAllMocks();
  tx.avatarCleanup.findUnique.mockResolvedValue({ dueAt: new Date(Date.now() + 60_000) });
  vi.mocked(fileStorageService.allocateAvatar).mockReturnValue(next);
  vi.mocked(usersRepository.getUserById).mockResolvedValue({ ...user, avatarUrl: oldUrl });
  vi.mocked(queueReplacedAvatar).mockResolvedValue(previous);
});

it('protects the new file before publishing and cleans only the detached file after success', async () => {
  await expect(upload()).resolves.toEqual({ avatarUrl: newUrl });
  expect(vi.mocked(protectPendingAvatar).mock.invocationCallOrder[0]).toBeLessThan(
    vi.mocked(fileStorageService.publishAvatar).mock.invocationCallOrder[0]!,
  );
  expect(usersRepository.setAvatarUrl).toHaveBeenCalledWith(tx, user.id, newUrl);
  expect(queueReplacedAvatar).toHaveBeenCalledWith(tx, user.id, oldUrl);
  expect(tryAvatarCleanup).toHaveBeenCalledExactlyOnceWith(previous);
});

it('rejects a revoked actor before publishing and cleans up the unpublished file', async () => {
  vi.mocked(assertMutationActor).mockRejectedValueOnce(Object.assign(new Error('Ended'), { statusCode: 401 }));
  await expect(upload()).rejects.toMatchObject({ statusCode: 401 });
  expect(fileStorageService.publishAvatar).not.toHaveBeenCalled();
  expect(usersRepository.setAvatarUrl).not.toHaveBeenCalled();
  expect(tryAvatarCleanup).toHaveBeenCalledExactlyOnceWith(next);
});

it('preserves the old avatar when publishing fails', async () => {
  vi.mocked(fileStorageService.publishAvatar).mockRejectedValueOnce(new Error('disk'));
  await expect(upload()).rejects.toThrow('disk');
  expect(usersRepository.setAvatarUrl).not.toHaveBeenCalled();
  expect(tryAvatarCleanup).toHaveBeenCalledExactlyOnceWith(next);
});

it('refuses a pending upload whose cleanup deadline has arrived', async () => {
  tx.avatarCleanup.findUnique.mockResolvedValueOnce({ dueAt: new Date(0) });
  await expect(upload()).rejects.toMatchObject({ statusCode: 503, code: 'AVATAR_UPLOAD_EXPIRED' });
  expect(fileStorageService.publishAvatar).not.toHaveBeenCalled();
});