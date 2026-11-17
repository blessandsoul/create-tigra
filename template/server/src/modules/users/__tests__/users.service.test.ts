/**
 * Password confirmation in users.service: a wrong password is wrong INPUT
 * (422 with its own code), never 401. A 401 tells the client "your session
 * expired", which made it run a pointless token refresh.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { usersService } from '../users.service.js';
import * as authRepo from '@modules/auth/auth.repo.js';
import { usersRepository } from '../users.repo.js';
import { hashPassword, verifyPassword } from '@libs/password.js';
import { queueReplacedAvatar, tryAvatarCleanup } from '../avatar-cleanup.js';
import { testUsers } from '@/test/setup.js';
import { prisma } from '@libs/prisma.js';
import { env } from '@config/env.js';

const tx = vi.hoisted(() => ({
  user: { findUnique: vi.fn(), count: vi.fn(), update: vi.fn() },
  session: { findFirst: vi.fn(), deleteMany: vi.fn() },
  refreshToken: { deleteMany: vi.fn() },
}));

vi.mock('@modules/auth/auth.repo.js');
vi.mock('@libs/prisma.js', () => ({ prisma: { $transaction: vi.fn() }, isPrismaWriteConflict: vi.fn() }));
vi.mock('../users.repo.js');
vi.mock('@libs/password.js');
vi.mock('../avatar-cleanup.js');
vi.mock('@libs/storage/image-optimizer.service.js', () => ({ imageOptimizerService: {} }));

const user = testUsers.validUser;
const actor = { userId: user.id, sessionId: 'session-here' };
const avatar = { userId: user.id, filename: 'avatar-fixture.webp' };

describe('users.service password confirmation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authRepo.findUserById).mockResolvedValue(user);
    vi.mocked(authRepo.lockUser).mockResolvedValue(user);
    vi.mocked(prisma.$transaction).mockImplementation(write => write(tx as never));
    tx.user.findUnique.mockResolvedValue(user);
    tx.user.count.mockResolvedValue(0);
    tx.session.findFirst.mockResolvedValue({ id: actor.sessionId });
    tx.session.deleteMany.mockResolvedValue({ count: 1 });
    vi.mocked(hashPassword).mockResolvedValue('new-hash');
    vi.mocked(queueReplacedAvatar).mockResolvedValue(null);
  });

  it('changePassword with a wrong current password answers 422 INVALID_CURRENT_PASSWORD and changes nothing', async () => {
    vi.mocked(verifyPassword).mockResolvedValue(false);
    await expect(
      usersService.changePassword(user.id, { currentPassword: 'wrong', newPassword: 'New-Passw0rd-123!' }, actor),
    ).rejects.toMatchObject({ statusCode: 422, code: 'INVALID_CURRENT_PASSWORD', message: 'Current password is incorrect' });
    expect(tx.user.update).not.toHaveBeenCalled();
    expect(tx.session.deleteMany).not.toHaveBeenCalled();
  });

  it('changes the password through the transaction and retains just the requesting session', async () => {
    // First call: current password matches; second: the new one differs from it.
    vi.mocked(verifyPassword).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await usersService.changePassword(user.id, { currentPassword: 'right', newPassword: 'New-Passw0rd-123!' }, actor);
    expect(tx.user.update).toHaveBeenCalledWith({ where: { id: user.id }, data: { password: 'new-hash' } });
    expect(tx.session.deleteMany).toHaveBeenCalledWith({ where: { userId: user.id, id: { not: actor.sessionId } } });
  });

  it('deleteAccount with a wrong password answers 422 INVALID_PASSWORD and deletes nothing', async () => {
    vi.mocked(verifyPassword).mockResolvedValue(false);
    await expect(usersService.deleteAccount(user.id, actor, 'wrong')).rejects.toMatchObject({
      statusCode: 422,
      code: 'INVALID_PASSWORD',
      message: 'Incorrect password',
    });
    expect(usersRepository.softDeleteUser).not.toHaveBeenCalled();
  });

  it('deleteAccount with the right password still soft-deletes and ends all sessions', async () => {
    vi.mocked(verifyPassword).mockResolvedValue(true);
    await usersService.deleteAccount(user.id, actor, 'right');
    expect(usersRepository.softDeleteUser).toHaveBeenCalledWith(tx, user.id);
    expect(tx.session.deleteMany).toHaveBeenCalledWith({ where: { userId: user.id } });
  });

  it('deleteAccount removes the public avatar at once, after the soft delete', async () => {
    vi.mocked(verifyPassword).mockResolvedValue(true);
    vi.mocked(queueReplacedAvatar).mockResolvedValueOnce(avatar);
    await usersService.deleteAccount(user.id, actor, 'right');
    expect(tryAvatarCleanup).toHaveBeenCalledWith(avatar);
    const softDeletedAt = vi.mocked(usersRepository.softDeleteUser).mock.invocationCallOrder[0];
    expect(vi.mocked(tryAvatarCleanup).mock.invocationCallOrder[0]).toBeGreaterThan(softDeletedAt);
  });

  it('an admin deleting an account removes its public avatar too', async () => {
    const admin = { userId: 'admin-user', sessionId: 'admin-session' };
    tx.user.findUnique.mockResolvedValueOnce({ ...user, id: admin.userId, role: 'ADMIN' });
    vi.mocked(queueReplacedAvatar).mockResolvedValueOnce(avatar);
    await usersService.deleteAccount(user.id, admin);
    expect(tryAvatarCleanup).toHaveBeenCalledWith(avatar);
  });

  it("an owner's password change keeps the asking device signed in and ends every other session", async () => {
    vi.mocked(verifyPassword).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await usersService.changePassword(user.id, { currentPassword: 'right', newPassword: 'New-Passw0rd-123!' }, actor);
    expect(tx.refreshToken.deleteMany).toHaveBeenCalledWith({ where: {
      userId: user.id, OR: [{ sessionId: null }, { sessionId: { not: actor.sessionId } }],
    } });
  });

  it('an admin-forced password change still ends every session of that user', async () => {
    vi.mocked(verifyPassword).mockResolvedValue(false); // only the "same as current" check runs
    tx.user.findUnique.mockResolvedValueOnce({ ...user, role: 'ADMIN' });
    await usersService.changePassword(user.id, { newPassword: 'New-Passw0rd-123!' }, {
      userId: 'admin', sessionId: 'admins-own-session',
    });
    expect(tx.session.deleteMany).toHaveBeenCalledWith({ where: { userId: user.id } });
    expect(tx.refreshToken.deleteMany).toHaveBeenCalledWith({ where: { userId: user.id } });
  });

  it('the last active admin cannot delete their own account (409 LAST_ADMIN), and nothing is deleted', async () => {
    vi.mocked(authRepo.findUserById).mockResolvedValue({ ...user, role: 'ADMIN' });
    tx.user.findUnique.mockResolvedValue({ ...user, role: 'ADMIN' });
    vi.mocked(verifyPassword).mockResolvedValue(true);
    await expect(usersService.deleteAccount(user.id, actor, 'right')).rejects.toMatchObject({ statusCode: 409, code: 'LAST_ADMIN' });
    expect(usersRepository.softDeleteUser).not.toHaveBeenCalled();
  });

  it('an admin can delete their own account when another active admin exists', async () => {
    vi.mocked(authRepo.findUserById).mockResolvedValue({ ...user, role: 'ADMIN' });
    tx.user.findUnique.mockResolvedValue({ ...user, role: 'ADMIN' });
    vi.mocked(verifyPassword).mockResolvedValue(true);
    tx.user.count.mockResolvedValue(1);
    await usersService.deleteAccount(user.id, actor, 'right');
    expect(usersRepository.softDeleteUser).toHaveBeenCalledWith(tx, user.id);
  });

  it('a wrong password still answers 422 first, even for the last admin', async () => {
    vi.mocked(authRepo.findUserById).mockResolvedValue({ ...user, role: 'ADMIN' });
    vi.mocked(verifyPassword).mockResolvedValue(false);
    await expect(usersService.deleteAccount(user.id, actor, 'wrong')).rejects.toMatchObject({ code: 'INVALID_PASSWORD' });
    expect(tx.user.count).not.toHaveBeenCalled();
  });

  it('a normal user never triggers the admin check', async () => {
    vi.mocked(verifyPassword).mockResolvedValue(true);
    await usersService.deleteAccount(user.id, actor, 'right');
    expect(tx.user.count).not.toHaveBeenCalled();
  });

  it('checks that the password hash still matches inside the write transaction', async () => {
    vi.mocked(verifyPassword).mockResolvedValue(true);
    tx.user.findUnique.mockResolvedValue({ ...user, password: 'changed' });
    await expect(usersService.deleteAccount(user.id, actor, 'right')).rejects.toMatchObject({ code: 'INVALID_PASSWORD' });
    expect(usersRepository.softDeleteUser).not.toHaveBeenCalled();
  });

  it('only counts verified admins toward the last-admin rule when verification is required', async () => {
    const requireVerification = env.REQUIRE_USER_VERIFICATION;
    try {
      env.REQUIRE_USER_VERIFICATION = true;
      tx.user.findUnique.mockResolvedValue({ ...user, role: 'ADMIN', emailVerifiedAt: new Date() });
      vi.mocked(verifyPassword).mockResolvedValue(true);
      await expect(usersService.deleteAccount(user.id, actor, 'right')).rejects.toMatchObject({ code: 'LAST_ADMIN' });
      expect(tx.user.count).toHaveBeenCalledWith({ where: {
        id: { not: user.id }, role: 'ADMIN', isActive: true, deletedAt: null, emailVerifiedAt: { not: null },
      } });
    } finally {
      env.REQUIRE_USER_VERIFICATION = requireVerification;
    }
  });
});

describe('profile and avatar authorization at write time', () => {
  const operator = { userId: 'admin-user', sessionId: 'admin-session' };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.$transaction).mockImplementation(write => write(tx as never));
    tx.user.findUnique.mockResolvedValue(user);
    tx.session.findFirst.mockResolvedValue({ id: actor.sessionId });
    vi.mocked(usersRepository.getUserById).mockResolvedValue(user);
    vi.mocked(usersRepository.updateUserProfile).mockResolvedValue(user);
  });

  it('rejects a pending profile write when the actor session is gone', async () => {
    tx.session.findFirst.mockResolvedValueOnce(null);
    await expect(usersService.updateProfile(user.id, { firstName: 'Updated' }, actor))
      .rejects.toMatchObject({ statusCode: 401, code: 'SESSION_EXPIRED' });
    expect(usersRepository.updateUserProfile).not.toHaveBeenCalled();
  });

  it('requires the current admin role before removing another account’s avatar', async () => {
    tx.user.findUnique.mockResolvedValueOnce({ ...user, id: operator.userId, role: 'USER' });
    await expect(usersService.deleteAvatar(user.id, operator)).rejects.toMatchObject({ statusCode: 403 });
    expect(usersRepository.setAvatarUrl).not.toHaveBeenCalled();
  });

  it('rejects an admin profile update if the target is absent from the undeleted account lookup', async () => {
    tx.user.findUnique.mockResolvedValueOnce({ ...user, id: operator.userId, role: 'ADMIN' });
    vi.mocked(usersRepository.getUserById).mockResolvedValueOnce(null);
    await expect(usersService.updateProfile(user.id, { firstName: 'Updated' }, operator))
      .rejects.toMatchObject({ statusCode: 404, code: 'USER_NOT_FOUND' });
    expect(usersRepository.updateUserProfile).not.toHaveBeenCalled();
  });
});
