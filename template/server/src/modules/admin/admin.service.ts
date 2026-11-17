/**
 * Admin Service
 *
 * Business logic for admin operations.
 */

import { logger } from '@libs/logger.js';
import { NotFoundError, ForbiddenError, ConflictError } from '@shared/errors/errors.js';
import { RETENTION_MS } from '@/jobs/cleanup-deleted-accounts.job.js';
import { adminRepository } from './admin.repo.js';
import {
  assertAnotherSignInAdmin, assertMutationActor, revokeAccountCredentials, runAccountMutation,
  type MutationActor,
} from '@libs/account-mutation.js';

import type { UserRole } from '@shared/types/index.js';
import type { AdminUser, AdminUserDetail, AdminSession, DashboardStats } from './admin.repo.js';

class AdminService {
  /**
   * Get paginated list of users with optional filters
   */
  async getUsers(params: {
    page: number;
    limit: number;
    search?: string;
    role?: UserRole;
    isActive?: boolean;
    sortBy: 'createdAt' | 'email' | 'firstName';
    sortOrder: 'asc' | 'desc';
    deleted?: boolean;
  }): Promise<{ items: (AdminUser & { purgeAt?: Date })[]; totalItems: number }> {
    const result = await adminRepository.getUsers(params);
    if (!params.deleted) return result;
    // Deleted accounts say when the nightly purge removes them for good.
    return {
      ...result,
      items: result.items.map((user) => ({
        ...user,
        purgeAt: new Date(user.deletedAt!.getTime() + RETENTION_MS),
      })),
    };
  }

  /**
   * Restore a soft-deleted account (before the purge removes it). It can sign
   * in again with its old password: isActive is set back to true, since the
   * deletion overwrote it (a ban from before the deletion is not kept; ban
   * again if needed). No sessions come back, and no avatar (removed at
   * deletion). The email was reserved while deleted, so it never conflicts.
   *
   * @throws NotFoundError 404 USER_NOT_FOUND if the account does not exist (or was purged)
   * @throws ConflictError 409 USER_NOT_DELETED if the account is not deleted
   * @throws ConflictError 409 USER_PURGE_IN_PROGRESS once a purge has claimed the account
   */
  async restoreUser(userId: string, actor: MutationActor): Promise<AdminUser> {
    const user = await runAccountMutation(async tx => {
      await assertMutationActor(tx, actor, 'ADMIN');
      if (!(await adminRepository.restoreUser(tx, userId))) {
        const state = await adminRepository.getPurgeState(tx, userId);
        if (!state) {
          throw new NotFoundError('User not found', 'USER_NOT_FOUND');
        }
        if (state.purgeStartedAt) {
          throw new ConflictError('Permanent deletion has already started for this account.', 'USER_PURGE_IN_PROGRESS');
        }
        throw new ConflictError('This account is not deleted', 'USER_NOT_DELETED');
      }
      const restored = await adminRepository.findUserById(tx, userId);
      if (!restored) throw new NotFoundError('User not found', 'USER_NOT_FOUND');
      return restored;
    });

    logger.info({ msg: 'Deleted account restored', userId });
    return user;
  }

  /**
   * Get detailed user info
   */
  async getUserDetail(userId: string): Promise<AdminUserDetail> {
    const user = await adminRepository.getUserDetail(userId);

    if (!user) {
      throw new NotFoundError('User not found');
    }

    return user;
  }

  /**
   * Ban (isActive=false) or unban (isActive=true) a user.
   * Banning invalidates all sessions and refresh tokens. A ban can only be
   * lifted here: email verification no longer touches isActive.
   * Activating a user who never verified their email also approves the email,
   * so admins keep the ability to let a user in manually.
   * An admin can never ban themselves (like changing their own role): it would
   * end their own sessions and could leave the project with no admin at all.
   */
  async toggleUserStatus(userId: string, isActive: boolean, actor: MutationActor): Promise<AdminUser> {
    if (!isActive && userId === actor.userId) {
      throw new ForbiddenError('You cannot ban your own account', 'CANNOT_BAN_SELF');
    }

    const { updatedUser, deletedSessions } = await runAccountMutation(async tx => {
      await assertMutationActor(tx, actor, 'ADMIN');
      const user = await adminRepository.findUserById(tx, userId);
      if (!user) throw new NotFoundError('User not found');
      if (!isActive) await assertAnotherSignInAdmin(tx, user);
      const updatedUser = await adminRepository.updateUserStatus(tx, userId, isActive, isActive && !user.emailVerifiedAt);
      const deletedSessions = isActive ? 0 : await revokeAccountCredentials(tx, userId);
      return { updatedUser, deletedSessions };
    });

    if (!isActive) {
      logger.info({
        msg: 'User deactivated and sessions invalidated',
        userId,
        deletedSessions,
      });
    } else {
      logger.info({ msg: 'User activated', userId });
    }

    return updatedUser;
  }

  /**
   * Change user role.
   * Prevents self-demotion. On demotion from ADMIN, invalidates sessions.
   */
  async changeUserRole(
    userId: string,
    role: UserRole,
    actor: MutationActor,
  ): Promise<AdminUser> {
    if (userId === actor.userId) {
      throw new ForbiddenError('Cannot change your own role');
    }

    const { updatedUser, deletedSessions } = await runAccountMutation(async tx => {
      await assertMutationActor(tx, actor, 'ADMIN');
      const user = await adminRepository.findUserById(tx, userId);
      if (!user) throw new NotFoundError('User not found');
      const demotion = user.role === 'ADMIN' && role === 'USER';
      if (demotion) await assertAnotherSignInAdmin(tx, user);
      const updatedUser = await adminRepository.updateUserRole(tx, userId, role);
      const deletedSessions = demotion ? await revokeAccountCredentials(tx, userId) : undefined;
      return { updatedUser, deletedSessions };
    });

    // If demoting from ADMIN to USER, invalidate sessions so new role takes effect
    if (deletedSessions !== undefined) {
      logger.info({
        msg: 'User demoted from ADMIN and sessions invalidated',
        userId,
        deletedSessions,
      });
    } else {
      logger.info({ msg: 'User role updated', userId, role });
    }

    return updatedUser;
  }

  /**
   * Promote an EXISTING account to ADMIN by email (src/scripts/make-admin.ts).
   * The way to get the first admin in production, and to recover when no admin
   * is left. It never creates an account and never touches a password: the
   * person signs up in the app with their own password first.
   * Refuses a deleted account (restore it first) and a banned one (unban it
   * first). Marks the email verified if it was not. Sessions are kept: the role
   * is re-read on every request, so the new rights apply at once.
   */
  async promoteToAdmin(rawEmail: string): Promise<'promoted' | 'already-admin' | 'not-found' | 'deleted' | 'banned'> {
    const email = rawEmail.trim().toLowerCase(); // register stores emails lower-cased
    return runAccountMutation(async tx => {
      const account = await adminRepository.findAccountStateByEmail(tx, email);
      if (!account) return 'not-found';
      if (account.deletedAt) return 'deleted';
      if (!account.isActive) return 'banned';
      if (account.role === 'ADMIN') return 'already-admin';
      await adminRepository.promoteToAdmin(tx, account.id, account.emailVerifiedAt ?? new Date());
      return 'promoted';
    });
  }

  /**
   * Get dashboard statistics
   */
  async getDashboardStats(): Promise<DashboardStats> {
    return adminRepository.getDashboardStats();
  }

  /**
   * Get paginated list of active sessions
   */
  async getAllSessions(params: {
    page: number;
    limit: number;
    userId?: string;
  }): Promise<{ items: AdminSession[]; totalItems: number }> {
    return adminRepository.getAllSessions(params);
  }

  /**
   * Force-expire a specific session.
   * Deletes the session and any associated refresh tokens.
   */
  async forceExpireSession(sessionId: string, actor: MutationActor): Promise<void> {
    await runAccountMutation(async tx => {
      await assertMutationActor(tx, actor, 'ADMIN');
      if (!await adminRepository.deleteLiveSession(tx, sessionId)) throw new NotFoundError('Session not found');
    });
    logger.info({ msg: 'Session force-expired by admin', sessionId, adminUserId: actor.userId });
  }
}

export const adminService = new AdminService();
