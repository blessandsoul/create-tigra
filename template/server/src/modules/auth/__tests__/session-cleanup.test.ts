/**
 * "Sign out everywhere except here" (an owner's password change): the session
 * and refresh-token deletes keep exactly the asking session. Tokens without a
 * session always go: SQL `sessionId <> x` alone would skip NULL rows.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '@libs/prisma.js';
import { revokeAccountCredentials } from '@libs/account-mutation.js';

vi.mock('@libs/prisma.js', () => ({
  prisma: { session: { deleteMany: vi.fn() }, refreshToken: { deleteMany: vi.fn() } },
  isPrismaNotFound: (): boolean => false,
  isPrismaWriteConflict: (): boolean => false,
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(prisma.session.deleteMany).mockResolvedValue({ count: 2 });
});

describe('keeping one session', () => {
  it('deletes the other sessions and also revokes legacy refresh records', async () => {
    await expect(revokeAccountCredentials(prisma, 'u1', 's-keep')).resolves.toBe(2);
    expect(prisma.session.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1', id: { not: 's-keep' } } });
    expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'u1', OR: [{ sessionId: null }, { sessionId: { not: 's-keep' } }] },
    });
  });

  it('revokes all sessions and refresh credentials when no session is retained', async () => {
    await revokeAccountCredentials(prisma, 'u1');
    expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1' } });
  });
});
