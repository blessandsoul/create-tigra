/**
 * Admin service rules with the repositories mocked: a ban or a demotion ends
 * the account's sessions at once, an admin can never ban themselves or change
 * their own role (either could leave the project without an admin), and a
 * force-expired session takes its refresh tokens with it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { adminService } from '../admin.service.js';
import { adminRepository } from '../admin.repo.js';
import { prisma } from '@libs/prisma.js';

const tx = vi.hoisted(() => ({
  user: { findUnique: vi.fn(), count: vi.fn() },
  session: { findFirst: vi.fn(), deleteMany: vi.fn() },
  refreshToken: { deleteMany: vi.fn() },
}));

vi.mock('../admin.repo.js');
vi.mock('@libs/prisma.js', () => ({
  prisma: { $transaction: vi.fn() },
  isPrismaWriteConflict: (error: unknown): boolean => (error as { code?: string })?.code === 'P2034',
}));
vi.mock('@libs/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const ADMIN_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const actor = { userId: ADMIN_ID, sessionId: 'actor-session' };

function adminUser(overrides: Record<string, unknown> = {}): never {
  return {
    id: USER_ID, email: 'u@example.test', firstName: 'Us', lastName: 'Er', role: 'USER', avatarUrl: null,
    isActive: true, emailVerifiedAt: new Date(), deletedAt: null, createdAt: new Date(), updatedAt: new Date(),
    ...overrides,
  } as never;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(prisma.$transaction).mockImplementation(write => write(tx as never));
  tx.user.findUnique.mockResolvedValue(adminUser({ id: ADMIN_ID, role: 'ADMIN' }));
  tx.user.count.mockResolvedValue(1);
  tx.session.findFirst.mockResolvedValue({ id: actor.sessionId });
  tx.session.deleteMany.mockResolvedValue({ count: 1 });
  vi.mocked(adminRepository.findUserById).mockResolvedValue(adminUser());
  vi.mocked(adminRepository.updateUserStatus).mockResolvedValue(adminUser());
  vi.mocked(adminRepository.updateUserRole).mockResolvedValue(adminUser());
});

describe('ban and unban', () => {
  it("banning another user ends that user's sessions and refresh tokens", async () => {
    await adminService.toggleUserStatus(USER_ID, false, actor);
    expect(adminRepository.updateUserStatus).toHaveBeenCalledWith(tx, USER_ID, false, false);
    expect(tx.session.deleteMany).toHaveBeenCalledWith({ where: { userId: USER_ID } });
    expect(tx.refreshToken.deleteMany).toHaveBeenCalledWith({ where: { userId: USER_ID } });
  });

  it('an admin cannot ban themselves (403 CANNOT_BAN_SELF), and nothing changes', async () => {
    await expect(adminService.toggleUserStatus(ADMIN_ID, false, actor)).rejects.toMatchObject({
      statusCode: 403,
      code: 'CANNOT_BAN_SELF',
    });
    expect(adminRepository.updateUserStatus).not.toHaveBeenCalled();
    expect(tx.session.deleteMany).not.toHaveBeenCalled();
  });

  it('activating an unverified user also approves the email; no sessions are touched', async () => {
    vi.mocked(adminRepository.findUserById).mockResolvedValue(adminUser({ emailVerifiedAt: null, isActive: false }));
    await adminService.toggleUserStatus(USER_ID, true, actor);
    expect(adminRepository.updateUserStatus).toHaveBeenCalledWith(tx, USER_ID, true, true);
    expect(tx.session.deleteMany).not.toHaveBeenCalled();
  });

  it('banning an unknown or deleted user answers 404', async () => {
    vi.mocked(adminRepository.findUserById).mockResolvedValue(null);
    await expect(adminService.toggleUserStatus(USER_ID, false, actor)).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('role changes', () => {
  it('an admin cannot change their own role', async () => {
    await expect(adminService.changeUserRole(ADMIN_ID, 'USER', actor)).rejects.toMatchObject({ statusCode: 403 });
    expect(adminRepository.updateUserRole).not.toHaveBeenCalled();
  });

  it("demoting another admin ends that admin's sessions", async () => {
    vi.mocked(adminRepository.findUserById).mockResolvedValue(adminUser({ id: USER_ID, role: 'ADMIN' }));
    await adminService.changeUserRole(USER_ID, 'USER', actor);
    expect(tx.session.deleteMany).toHaveBeenCalledWith({ where: { userId: USER_ID } });
    expect(tx.refreshToken.deleteMany).toHaveBeenCalledWith({ where: { userId: USER_ID } });
  });

  it('promoting a user keeps their sessions (the role is re-read on every request)', async () => {
    await adminService.changeUserRole(USER_ID, 'ADMIN', actor);
    expect(adminRepository.updateUserRole).toHaveBeenCalledWith(tx, USER_ID, 'ADMIN');
    expect(tx.session.deleteMany).not.toHaveBeenCalled();
  });

  it('refuses a role change if the actor was demoted before the write', async () => {
    tx.user.findUnique.mockResolvedValue(adminUser({ id: ADMIN_ID, role: 'USER' }));
    await expect(adminService.changeUserRole(USER_ID, 'ADMIN', actor)).rejects.toMatchObject({ statusCode: 403 });
    expect(adminRepository.updateUserRole).not.toHaveBeenCalled();
  });

  it('refuses a role change from a revoked session', async () => {
    tx.session.findFirst.mockResolvedValue(null);
    await expect(adminService.changeUserRole(USER_ID, 'ADMIN', actor)).rejects.toMatchObject({ statusCode: 401 });
    expect(adminRepository.updateUserRole).not.toHaveBeenCalled();
  });

  it('returns 503 after exhausting three write conflict attempts', async () => {
    vi.mocked(prisma.$transaction).mockRejectedValue(Object.assign(new Error('conflict'), { code: 'P2034' }));
    await expect(adminService.changeUserRole(USER_ID, 'ADMIN', actor)).rejects.toMatchObject({ statusCode: 503 });
    expect(prisma.$transaction).toHaveBeenCalledTimes(3);
  });

  it('rechecks target state after a transient write conflict', async () => {
    vi.mocked(adminRepository.updateUserRole).mockRejectedValueOnce(Object.assign(new Error('conflict'), { code: 'P2034' }));
    vi.mocked(adminRepository.findUserById).mockResolvedValueOnce(adminUser()).mockResolvedValueOnce(null);
    await expect(adminService.changeUserRole(USER_ID, 'ADMIN', actor)).rejects.toMatchObject({ statusCode: 404 });
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
  });
});

describe('force-expire a session', () => {
  it('answers 404 when no live session was removed', async () => {
    vi.mocked(adminRepository.deleteLiveSession).mockResolvedValue(false);
    await expect(adminService.forceExpireSession('expired', actor)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('reports success when the selected session was removed', async () => {
    vi.mocked(adminRepository.deleteLiveSession).mockResolvedValue(true);
    await expect(adminService.forceExpireSession('s1', actor)).resolves.toBeUndefined();
    expect(adminRepository.deleteLiveSession).toHaveBeenCalledWith(tx, 's1');
  });
});

describe('deleted accounts and restore', () => {
  it('lists deleted accounts with purgeAt = deletedAt + 30 days', async () => {
    const deletedAt = new Date('2026-10-01T10:00:00Z');
    vi.mocked(adminRepository.getUsers).mockResolvedValue({ items: [adminUser({ deletedAt })], totalItems: 1 });
    const { items } = await adminService.getUsers({ page: 1, limit: 10, sortBy: 'createdAt', sortOrder: 'desc', deleted: true });
    expect(items[0]?.purgeAt?.toISOString()).toBe('2026-10-31T10:00:00.000Z');
  });

  it('the normal list carries no purgeAt', async () => {
    vi.mocked(adminRepository.getUsers).mockResolvedValue({ items: [adminUser()], totalItems: 1 });
    const { items } = await adminService.getUsers({ page: 1, limit: 10, sortBy: 'createdAt', sortOrder: 'desc' });
    expect(items[0]).not.toHaveProperty('purgeAt');
  });

  it('restores a deleted account and returns it', async () => {
    vi.mocked(adminRepository.restoreUser).mockResolvedValue(true);
    await expect(adminService.restoreUser(USER_ID, actor)).resolves.toMatchObject({ id: USER_ID, isActive: true });
  });

  it('answers 409 USER_NOT_DELETED for an account that is not deleted', async () => {
    vi.mocked(adminRepository.restoreUser).mockResolvedValue(false);
    vi.mocked(adminRepository.getPurgeState).mockResolvedValue({ purgeStartedAt: null });
    await expect(adminService.restoreUser(USER_ID, actor)).rejects.toMatchObject({ statusCode: 409, code: 'USER_NOT_DELETED' });
  });

  it('answers 404 USER_NOT_FOUND when there is no such account (or it was purged)', async () => {
    vi.mocked(adminRepository.restoreUser).mockResolvedValue(false);
    vi.mocked(adminRepository.getPurgeState).mockResolvedValue(null);
    await expect(adminService.restoreUser(USER_ID, actor)).rejects.toMatchObject({ statusCode: 404, code: 'USER_NOT_FOUND' });
  });

  it('answers 409 when permanent deletion has started', async () => {
    vi.mocked(adminRepository.restoreUser).mockResolvedValue(false);
    vi.mocked(adminRepository.getPurgeState).mockResolvedValue({ purgeStartedAt: new Date() });
    await expect(adminService.restoreUser(USER_ID, actor)).rejects.toMatchObject({
      statusCode: 409, code: 'USER_PURGE_IN_PROGRESS',
    });
  });
});

describe('promoteToAdmin (make-admin)', () => {
  const state = (overrides: Record<string, unknown> = {}): never =>
    ({ id: USER_ID, role: 'USER', isActive: true, deletedAt: null, emailVerifiedAt: new Date('2026-01-01'), ...overrides }) as never;

  it('promotes an existing account, looked up by its lower-cased email, and keeps its verification date', async () => {
    vi.mocked(adminRepository.findAccountStateByEmail).mockResolvedValue(state());
    await expect(adminService.promoteToAdmin('  Owner@Example.TEST ')).resolves.toBe('promoted');
    expect(adminRepository.findAccountStateByEmail).toHaveBeenCalledWith(tx, 'owner@example.test');
    expect(adminRepository.promoteToAdmin).toHaveBeenCalledWith(tx, USER_ID, new Date('2026-01-01'));
  });

  it('marks an unverified account verified when promoting it', async () => {
    vi.mocked(adminRepository.findAccountStateByEmail).mockResolvedValue(state({ emailVerifiedAt: null }));
    await adminService.promoteToAdmin('owner@example.test');
    expect(vi.mocked(adminRepository.promoteToAdmin).mock.calls[0]?.[2]).toBeInstanceOf(Date);
  });

  it.each([
    ['no account', null, 'not-found'],
    ['a deleted account', state({ deletedAt: new Date() }), 'deleted'],
    ['a banned account', state({ isActive: false }), 'banned'],
    ['an admin already', state({ role: 'ADMIN' }), 'already-admin'],
  ])('changes nothing for %s', async (_label, account, outcome) => {
    vi.mocked(adminRepository.findAccountStateByEmail).mockResolvedValue(account as never);
    await expect(adminService.promoteToAdmin('owner@example.test')).resolves.toBe(outcome);
    expect(adminRepository.promoteToAdmin).not.toHaveBeenCalled();
  });
});

