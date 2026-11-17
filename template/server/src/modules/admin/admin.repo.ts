/**
 * Admin Repository
 *
 * Data access layer for admin-specific queries.
 */

import { prisma } from '@libs/prisma.js';
import type { Prisma } from '@prisma/client';

import { calculateOffset } from '@shared/schemas/pagination.schema.js';
import type { UserRole } from '@shared/types/index.js';

// ─── Select Shapes ──────────────────────────────────────────────────────────

const adminUserSelect = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  role: true,
  avatarUrl: true,
  isActive: true,
  emailVerifiedAt: true,
  deletedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

const sessionUserSelect = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
} as const;

// ─── Types ──────────────────────────────────────────────────────────────────

export type AdminUser = {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  role: UserRole;
  avatarUrl: string | null;
  isActive: boolean;
  emailVerifiedAt: Date | null;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export type AdminUserDetail = AdminUser & {
  sessionCount: number;
  /**
   * Most recent activity of a session that still exists (its lastActiveAt).
   * Null once every session has ended or expired and been cleaned up: this is
   * NOT a stored last-login time (it was called lastLogin, which misled).
   */
  lastActiveAt: Date | null;
};

export type AdminSession = {
  id: string;
  userId: string;
  deviceInfo: string | null;
  ipAddress: string | null;
  lastActiveAt: Date;
  expiresAt: Date;
  createdAt: Date;
  user: {
    id: string;
    email: string;
    firstName: string;
    lastName: string;
  };
};

export type DashboardStats = {
  totalUsers: number;
  activeUsers: number;
  adminCount: number;
  recentSignups: number;
  activeSessions: number;
};

// ─── Repository ─────────────────────────────────────────────────────────────

class AdminRepository {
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
  }): Promise<{ items: AdminUser[]; totalItems: number }> {
    const { page, limit, search, role, isActive, sortBy, sortOrder, deleted = false } = params;
    const offset = calculateOffset(page, limit);

    // Live accounts by default; `deleted` lists only soft-deleted ones instead.
    const where: Prisma.UserWhereInput = {
      deletedAt: deleted ? { not: null } : null,
    };

    if (search) {
      // Prisma binds this as a value, but MySQL still interprets LIKE wildcards.
      // Escape them so the search box always finds literal text.
      const contains = search.replace(/[\\%_]/g, '\\$&');
      where.OR = [
        { email: { contains } },
        { firstName: { contains } },
        { lastName: { contains } },
      ];
    }

    if (role) {
      where.role = role;
    }

    if (isActive !== undefined) {
      where.isActive = isActive;
    }

    const [items, totalItems] = await Promise.all([
      prisma.user.findMany({
        where,
        select: adminUserSelect,
        orderBy: [{ [sortBy]: sortOrder }, { id: 'asc' }],
        skip: offset,
        take: limit,
      }),
      prisma.user.count({ where }),
    ]);

    return { items, totalItems };
  }

  /**
   * Lightweight user lookup for write operations (existence + role check).
   * Use getUserDetail() when you need session count and last login.
   */
  async findUserById(tx: Prisma.TransactionClient, userId: string): Promise<AdminUser | null> {
    return tx.user.findUnique({
      where: { id: userId, deletedAt: null },
      select: adminUserSelect,
    });
  }

  /**
   * Get detailed user info including session count and last activity
   */
  async getUserDetail(userId: string): Promise<AdminUserDetail | null> {
    const now = new Date();

    const user = await prisma.user.findUnique({
      where: { id: userId, deletedAt: null },
      select: {
        ...adminUserSelect,
        _count: {
          select: {
            sessions: {
              where: { expiresAt: { gt: now } },
            },
          },
        },
      },
    });

    if (!user) return null;

    // Last activity of the most recently used session that still exists
    const latestSession = await prisma.session.findFirst({
      where: { userId },
      orderBy: { lastActiveAt: 'desc' },
      select: { lastActiveAt: true },
    });

    const { _count, ...userData } = user;

    return {
      ...userData,
      sessionCount: _count.sessions,
      lastActiveAt: latestSession?.lastActiveAt ?? null,
    };
  }

  /**
   * Update the admin ban switch (isActive).
   * `approveEmail` also marks the email verified — used when an admin activates
   * a user who never verified, i.e. the admin vouches for them.
   */
  async updateUserStatus(tx: Prisma.TransactionClient, userId: string, isActive: boolean, approveEmail = false): Promise<AdminUser> {
    return tx.user.update({
      where: { id: userId },
      data: approveEmail ? { isActive, emailVerifiedAt: new Date() } : { isActive },
      select: adminUserSelect,
    });
  }

  /**
   * Undo a soft delete: one conditional update, so only a deleted account
   * changes. A committed purge claim makes restoration ineligible before
   * the worker touches any retained files.
   */
  async restoreUser(tx: Prisma.TransactionClient, userId: string): Promise<boolean> {
    const { count } = await tx.user.updateMany({
      where: { id: userId, deletedAt: { not: null }, purgeStartedAt: null },
      data: { deletedAt: null, isActive: true },
    });
    return count === 1;
  }

  /**
   * The account state make-admin needs, by email, INCLUDING deleted accounts
   * (so it can say "restore it first" instead of "no such account").
   */
  async findAccountStateByEmail(
    tx: Prisma.TransactionClient,
    email: string,
  ): Promise<{ id: string; role: UserRole; isActive: boolean; deletedAt: Date | null; emailVerifiedAt: Date | null } | null> {
    return tx.user.findUnique({
      where: { email },
      select: { id: true, role: true, isActive: true, deletedAt: true, emailVerifiedAt: true },
    });
  }

  /** Make an account ADMIN, marking its email verified if it was not (the operator vouches). */
  async promoteToAdmin(tx: Prisma.TransactionClient, userId: string, emailVerifiedAt: Date): Promise<void> {
    await tx.user.update({ where: { id: userId }, data: { role: 'ADMIN', emailVerifiedAt } });
  }

  /** Distinguish an absent user from a claim that still has media to remove. */
  async getPurgeState(tx: Prisma.TransactionClient, userId: string): Promise<{ purgeStartedAt: Date | null } | null> {
    return tx.user.findUnique({ where: { id: userId }, select: { purgeStartedAt: true } });
  }

  /**
   * Update user role
   */
  async updateUserRole(tx: Prisma.TransactionClient, userId: string, role: UserRole): Promise<AdminUser> {
    return tx.user.update({
      where: { id: userId },
      data: { role },
      select: adminUserSelect,
    });
  }

  /**
   * Get dashboard statistics
   */
  async getDashboardStats(): Promise<DashboardStats> {
    const now = new Date();
    const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

    const [totalUsers, activeUsers, adminCount, recentSignups, activeSessions] =
      await Promise.all([
        prisma.user.count({ where: { deletedAt: null } }),
        prisma.user.count({ where: { deletedAt: null, isActive: true } }),
        prisma.user.count({ where: { deletedAt: null, role: 'ADMIN' } }),
        prisma.user.count({
          where: { deletedAt: null, createdAt: { gte: sevenDaysAgo } },
        }),
        prisma.session.count({ where: { expiresAt: { gt: now } } }),
      ]);

    return { totalUsers, activeUsers, adminCount, recentSignups, activeSessions };
  }

  /**
   * Get paginated list of active sessions with user info
   */
  async getAllSessions(params: {
    page: number;
    limit: number;
    userId?: string;
  }): Promise<{ items: AdminSession[]; totalItems: number }> {
    const { page, limit, userId } = params;
    const offset = calculateOffset(page, limit);
    const now = new Date();

    const where: Prisma.SessionWhereInput = {
      expiresAt: { gt: now },
    };

    if (userId) {
      where.userId = userId;
    }

    const [items, totalItems] = await Promise.all([
      prisma.session.findMany({
        where,
        include: { user: { select: sessionUserSelect } },
        orderBy: [{ lastActiveAt: 'desc' }, { id: 'asc' }],
        skip: offset,
        take: limit,
      }),
      prisma.session.count({ where }),
    ]);

    return { items, totalItems };
  }

  /** The row count decides success, and the foreign key revokes its refresh tokens. */
  async deleteLiveSession(tx: Prisma.TransactionClient, sessionId: string): Promise<boolean> {
    const { count } = await tx.session.deleteMany({ where: { id: sessionId, expiresAt: { gt: new Date() } } });
    return count === 1;
  }
}

export const adminRepository = new AdminRepository();
