/**
 * Users Repository
 *
 * Data access layer for user operations.
 */

import type { Prisma } from '@prisma/client';
import type { UserRole } from '@shared/types/index.js';

/**
 * User selection fields (excludes sensitive data)
 */
const userSelect = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  role: true,
  avatarUrl: true,
  isActive: true,
  emailVerifiedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

export type SafeUser = {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  role: UserRole;
  avatarUrl: string | null;
  isActive: boolean;
  emailVerifiedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

/**
 * Users Repository Class
 *
 * Handles all database operations for users.
 */
class UsersRepository {
  /**
   * Gets a user by ID
   */
  async getUserById(userId: string, tx: Prisma.TransactionClient): Promise<SafeUser | null> {
    return tx.user.findUnique({
      where: { id: userId, deletedAt: null },
      select: userSelect,
    });
  }

  /** Read and write avatar state under the caller's account lock. */
  async setAvatarUrl(tx: Prisma.TransactionClient, userId: string, avatarUrl: string | null): Promise<void> {
    await tx.user.update({ where: { id: userId, deletedAt: null }, data: { avatarUrl } });
  }

  async updateUserProfile(
    tx: Prisma.TransactionClient, userId: string, data: { firstName?: string; lastName?: string },
  ): Promise<SafeUser> {
    return tx.user.update({ where: { id: userId, deletedAt: null }, data, select: userSelect });
  }

  /**
   * Soft-deletes the user and detaches the avatar. The caller queues the
   * detached file for cleanup in the same transaction.
   */
  async softDeleteUser(tx: Prisma.TransactionClient, userId: string): Promise<void> {
    await tx.user.update({
      where: { id: userId },
      data: {
        deletedAt: new Date(),
        isActive: false,
        avatarUrl: null,
      },
    });
  }
}

// Export singleton instance
export const usersRepository = new UsersRepository();
