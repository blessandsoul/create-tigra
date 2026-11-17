/**
 * The admin repository queries behind the deleted-accounts list and restore:
 * the list shows live OR deleted accounts (never both), and restore changes
 * only a deleted row.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '@libs/prisma.js';
import { adminRepository } from '../admin.repo.js';

vi.mock('@libs/prisma.js', () => ({
  prisma: {
    user: { findMany: vi.fn(), findUnique: vi.fn(), count: vi.fn(), updateMany: vi.fn() },
    session: { findFirst: vi.fn(), deleteMany: vi.fn() },
  },
  isPrismaNotFound: (): boolean => false,
}));

const list = { page: 1, limit: 10, sortBy: 'createdAt', sortOrder: 'desc' } as const;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(prisma.user.findMany).mockResolvedValue([]);
  vi.mocked(prisma.user.count).mockResolvedValue(0);
});

describe('adminRepository', () => {
  it('lists only live accounts by default', async () => {
    await adminRepository.getUsers(list);
    expect(vi.mocked(prisma.user.findMany).mock.calls[0]?.[0]?.where).toMatchObject({ deletedAt: null });
  });

  it('lists only soft-deleted accounts with deleted: true', async () => {
    await adminRepository.getUsers({ ...list, deleted: true });
    expect(vi.mocked(prisma.user.findMany).mock.calls[0]?.[0]?.where).toMatchObject({ deletedAt: { not: null } });
  });

  it('searches for literal characters in name and email filters', async () => {
    await adminRepository.getUsers({ ...list, search: '100%_complete' });
    const contains = '100\\%\\_complete';
    const where = { OR: [{ email: { contains } }, { firstName: { contains } }, { lastName: { contains } }] };
    expect(prisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining(where) }));
    expect(prisma.user.count).toHaveBeenCalledWith({ where: expect.objectContaining(where) });
  });

  it('restore is one conditional update that touches only a deleted row', async () => {
    vi.mocked(prisma.user.updateMany).mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    await expect(adminRepository.restoreUser(prisma, 'u1')).resolves.toBe(true);
    await expect(adminRepository.restoreUser(prisma, 'u1')).resolves.toBe(false);
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: 'u1', deletedAt: { not: null }, purgeStartedAt: null },
      data: { deletedAt: null, isActive: true },
    });
  });

  it('reports deletion only when the selected session is still live', async () => {
    vi.mocked(prisma.session.deleteMany).mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    await expect(adminRepository.deleteLiveSession(prisma, 's1')).resolves.toBe(true);
    await expect(adminRepository.deleteLiveSession(prisma, 's1')).resolves.toBe(false);
    expect(prisma.session.deleteMany).toHaveBeenCalledWith({
      where: { id: 's1', expiresAt: { gt: expect.any(Date) } },
    });
  });

  it('user detail reports lastActiveAt (the latest still-existing session), not lastLogin', async () => {
    const seen = new Date('2026-10-19T08:00:00Z');
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: 'u1', _count: { sessions: 2 } } as never);
    vi.mocked(prisma.session.findFirst).mockResolvedValue({ lastActiveAt: seen } as never);
    const detail = await adminRepository.getUserDetail('u1');
    expect(detail).toMatchObject({ sessionCount: 2, lastActiveAt: seen });
    expect(detail).not.toHaveProperty('lastLogin');
  });
});
