/**
 * The two avatar-related queries in users.repo: soft delete clears the avatar
 * URL, and the avatar/profile writes keep the deleted-account predicate.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '@libs/prisma.js';
import { usersRepository } from '../users.repo.js';

vi.mock('@libs/prisma.js', () => ({
  prisma: { user: { update: vi.fn(), updateMany: vi.fn() } },
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe('usersRepository', () => {
  it('softDeleteUser clears the avatar URL with the deletion', async () => {
    await usersRepository.softDeleteUser(prisma, 'u1');
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'u1' },
      data: { deletedAt: expect.any(Date), isActive: false, avatarUrl: null },
    });
  });

  it('updates the avatar and profile only for a live target in the transaction', async () => {
    await usersRepository.setAvatarUrl(prisma, 'u1', null);
    await usersRepository.updateUserProfile(prisma, 'u1', { firstName: 'New' });
    expect(prisma.user.update).toHaveBeenNthCalledWith(1, {
      where: { id: 'u1', deletedAt: null }, data: { avatarUrl: null },
    });
    expect(vi.mocked(prisma.user.update).mock.calls[1]?.[0].where).toEqual({ id: 'u1', deletedAt: null });
  });
});
