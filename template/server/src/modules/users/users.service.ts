/**
 * Users Service
 *
 * Business logic for user operations.
 */

import { usersRepository } from './users.repo.js';
import type { SafeUser } from './users.repo.js';
import * as authRepo from '@modules/auth/auth.repo.js';
import { avatarFileUrl, fileStorageService } from '@libs/storage/file-storage.service.js';
import type { Prisma } from '@prisma/client';
import { avatarCleanupKey, protectPendingAvatar, queueReplacedAvatar, tryAvatarCleanup } from './avatar-cleanup.js';
import { imageOptimizerService } from '@libs/storage/image-optimizer.service.js';
import { verifyPassword, hashPassword } from '@libs/password.js';
import {
  assertAnotherSignInAdmin, assertMutationActor, revokeAccountCredentials, runAccountMutation,
  type MutationActor,
} from '@libs/account-mutation.js';
import { NotFoundError, BadRequestError, ValidationError, ConflictError, ServiceUnavailableError } from '@shared/errors/errors.js';
import { logger } from '@libs/logger.js';
import type { UpdateProfileInput, ChangePasswordInput, AdminChangePasswordInput } from './users.schemas.js';

/** Lock before checking the target so deletion and publishing have a single order. */
async function lockTarget(tx: Prisma.TransactionClient, userId: string, actor: MutationActor): Promise<SafeUser> {
  await authRepo.lockUser(tx, userId);
  await assertMutationActor(tx, actor, actor.userId === userId ? undefined : 'ADMIN');
  const user = await usersRepository.getUserById(userId, tx);
  if (!user) throw new NotFoundError('User not found', 'USER_NOT_FOUND');
  return user;
}

class UsersService {
  async uploadAvatar(
    userId: string, fileBuffer: Buffer, _originalFilename: string, actor: MutationActor,
  ): Promise<{ avatarUrl: string }> {
    const optimized = await imageOptimizerService.optimizeAvatar(fileBuffer);
    const file = fileStorageService.allocateAvatar(userId);
    const url = avatarFileUrl(file);
    await protectPendingAvatar(file);

    // If MySQL retries after the rename, reuse this exact immutable file.
    // The durable entry is removed only by the successful commit.
    let published = false;
    try {
      const previous = await runAccountMutation(async tx => {
        const target = await lockTarget(tx, userId, actor);
        const where = avatarCleanupKey(file);
        const pending = await tx.avatarCleanup.findUnique({ where });
        if (!pending || pending.dueAt.getTime() <= Date.now()) {
          throw new ServiceUnavailableError('Avatar upload expired. Please try again.', 'AVATAR_UPLOAD_EXPIRED');
        }
        if (!published) {
          await fileStorageService.publishAvatar(file, optimized);
          published = true;
        }
        await usersRepository.setAvatarUrl(tx, userId, url);
        await tx.avatarCleanup.delete({ where });
        return queueReplacedAvatar(tx, userId, target.avatarUrl);
      });
      await tryAvatarCleanup(previous);
      logger.info({ userId, avatarUrl: url }, 'Avatar uploaded');
      return { avatarUrl: url };
    } catch (error) {
      await tryAvatarCleanup(file);
      throw error;
    }
  }

  async deleteAvatar(userId: string, actor: MutationActor): Promise<void> {
    const previous = await runAccountMutation(async tx => {
      const target = await lockTarget(tx, userId, actor);
      if (!target.avatarUrl) throw new BadRequestError('User has no avatar to delete', 'NO_AVATAR');
      await usersRepository.setAvatarUrl(tx, userId, null);
      return queueReplacedAvatar(tx, userId, target.avatarUrl);
    });
    await tryAvatarCleanup(previous);
    logger.info({ userId }, 'Avatar deleted');
  }

  async updateProfile(userId: string, input: UpdateProfileInput, actor: MutationActor): Promise<SafeUser> {
    const { firstName, lastName } = input;
    const updatedUser = await runAccountMutation(async tx => {
      await lockTarget(tx, userId, actor);
      return usersRepository.updateUserProfile(tx, userId, { firstName, lastName });
    });
    logger.info({ userId }, 'User profile updated');
    return updatedUser;
  }

  /** Change the password and revoke credentials as one database operation. */
  async changePassword(
    userId: string,
    input: ChangePasswordInput | AdminChangePasswordInput,
    actor: MutationActor,
  ): Promise<void> {
    const user = await authRepo.findUserById(userId);
    if (!user) throw new NotFoundError('User not found', 'USER_NOT_FOUND');

    const selfChange = actor.userId === userId;
    const invalidPassword = (): ValidationError =>
      new ValidationError('Current password is incorrect', 'INVALID_CURRENT_PASSWORD');
    if (selfChange) {
      const { currentPassword } = input as ChangePasswordInput;
      if (!currentPassword || !await verifyPassword(currentPassword, user.password)) throw invalidPassword();
    }
    if (await verifyPassword(input.newPassword, user.password)) {
      throw new BadRequestError('New password must be different from current password', 'SAME_PASSWORD');
    }

    const hashedPassword = await hashPassword(input.newPassword);
    const keep = selfChange ? actor.sessionId : undefined;
    await runAccountMutation(async tx => {
      // Refresh and sign-ins that already checked the old password take this
      // same target lock. Password hashing stays outside the transaction.
      const current = await authRepo.lockUser(tx, userId);
      await assertMutationActor(tx, actor, selfChange ? undefined : 'ADMIN');
      if (!current || current.deletedAt) throw new NotFoundError('User not found', 'USER_NOT_FOUND');
      if (current.password !== user.password) {
        if (selfChange) throw invalidPassword();
        throw new ConflictError('The password has changed. Please try again.', 'PASSWORD_CHANGED');
      }
      await tx.user.update({ where: { id: userId }, data: { password: hashedPassword } });
      await revokeAccountCredentials(tx, userId, keep);
    });
    logger.info({ msg: 'Password changed and sessions invalidated', userId, keptCurrentSession: Boolean(keep) });
  }

  /**
   * Soft-deletes a user account
   *
   * @param userId - User's unique ID
   * @param password - Password confirmation
   * @throws NotFoundError if user not found
   * @throws ValidationError (422 INVALID_PASSWORD) if the password is wrong
   */
  async deleteAccount(
    userId: string,
    actor: MutationActor,
    password?: string,
  ): Promise<void> {
    const selfDelete = userId === actor.userId;
    let verifiedHash: string | undefined;
    if (selfDelete) {
      const user = await authRepo.findUserById(userId);
      if (!user) throw new NotFoundError('User not found', 'USER_NOT_FOUND');
      // 422, not 401 (see changePassword): a wrong confirmation is wrong input.
      if (!password || !await verifyPassword(password, user.password)) {
        throw new ValidationError('Incorrect password', 'INVALID_PASSWORD');
      }
      verifiedHash = user.password;
    }

    const previous = await runAccountMutation(async tx => {
      await assertMutationActor(tx, actor, selfDelete ? undefined : 'ADMIN');
      const user = await tx.user.findUnique({ where: { id: userId, deletedAt: null } });
      if (!user) throw new NotFoundError('User not found', 'USER_NOT_FOUND');
      // Password verification is expensive. Confirm the hash has not changed
      // under the transaction before acting on the result.
      if (selfDelete && user.password !== verifiedHash) {
        throw new ValidationError('Incorrect password', 'INVALID_PASSWORD');
      }
      await assertAnotherSignInAdmin(tx, user);
      await usersRepository.softDeleteUser(tx, userId);
      await revokeAccountCredentials(tx, userId);
      return queueReplacedAvatar(tx, userId, user.avatarUrl);
    });

    // Only the detached avatar is eligible for removal. A concurrent restore
    // and upload can publish a new file before this cleanup acquires the lock.
    await tryAvatarCleanup(previous);

    logger.info({ msg: 'User account deleted', userId });
  }
}

// Export singleton instance
export const usersService = new UsersService();
