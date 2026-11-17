import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { v4 as uuidv4 } from 'uuid';
import { env } from '@config/env.js';
import { prisma } from '@libs/prisma.js';
import { UnauthorizedError, ForbiddenError, BadRequestError } from '@shared/errors/errors.js';
import { clearAuthCookies } from '@libs/cookies.js';
import { assertAccountCanSignIn } from '@libs/account-status.js';
import { parseDurationMs } from '@libs/duration.js';
import { preventPrivateCaching } from '@libs/private-cache.js';
import type { JwtPayload, UserRole } from '@shared/types/index.js';

// Re-export so existing consumers of `parseDurationMs` from '@libs/auth.js'
// keep working. The implementation lives in the import-free leaf module
// duration.ts to avoid the cookies.ts ↔ auth.ts circular import (TDZ crash).
export { parseDurationMs } from '@libs/duration.js';

let app: FastifyInstance | null = null;

export function initAuth(fastify: FastifyInstance): void {
  app = fastify;
}

function getApp(): FastifyInstance {
  if (!app) {
    throw new Error('Auth not initialized. Call initAuth(fastify) before using auth helpers.');
  }
  return app;
}

export function signAccessToken(payload: JwtPayload): string {
  return getApp().jwt.sign(
    { userId: payload.userId, role: payload.role, sessionId: payload.sessionId },
    { expiresIn: env.JWT_ACCESS_EXPIRY },
  );
}

export function generateRefreshToken(): string {
  return uuidv4();
}

export function getRefreshTokenExpiresAt(now: Date = new Date()): Date {
  const ms = parseDurationMs(env.JWT_REFRESH_EXPIRY, 7 * 24 * 60 * 60 * 1000);
  return new Date(now.getTime() + ms);
}

export async function authenticate(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  preventPrivateCaching(reply);
  try {
    await request.jwtVerify();
  } catch {
    throw new UnauthorizedError('Invalid or expired token');
  }

  // The token is only as alive as its login session: one query fetches the
  // session (must exist, belong to this user and be unexpired) together with
  // the account state. A session ended by logout, logout-all, a password
  // change or reset, or an admin revoke therefore stops this token at once,
  // not when its 15 minutes run out. A token without a session id (signed
  // before tokens carried one) is refused the same way; the client refreshes.
  //
  // When the session or account is definitively dead, clear auth cookies on
  // the response so the browser stops replaying stale credentials. Without
  // this, middleware keeps seeing the (still-unexpired) JWT cookie and bounces
  // /login → /dashboard → 401 → /login in an infinite loop.
  const { userId, sessionId } = request.user;
  const session =
    typeof sessionId === 'string' && sessionId
      ? await prisma.session.findFirst({
          where: { id: sessionId, userId, expiresAt: { gt: new Date() } },
          select: { user: { select: { isActive: true, emailVerifiedAt: true, deletedAt: true, role: true } } },
        })
      : null;
  if (!session) {
    clearAuthCookies(reply);
    // A ban deletes every session of the account (admin.service toggleUserStatus),
    // so a banned user's still-unexpired token lands here. Say so, as before
    // tokens were bound to sessions: 403 ACCOUNT_DEACTIVATED lets the app explain
    // why, instead of a bare "session ended". One extra query, on this path only.
    const account = await prisma.user.findUnique({
      where: { id: userId },
      select: { isActive: true, emailVerifiedAt: true, deletedAt: true },
    });
    if (account && !account.deletedAt) assertAccountCanSignIn(account);
    throw new UnauthorizedError('Session ended', 'SESSION_EXPIRED');
  }
  const { user } = session;

  if (!user || user.deletedAt) {
    clearAuthCookies(reply);
    throw new UnauthorizedError('Account is deactivated or deleted');
  }
  try {
    assertAccountCanSignIn(user);
  } catch (error) {
    clearAuthCookies(reply);
    throw error;
  }

  // The role decides authorization, so take it from the database, not from the
  // token. A JWT keeps the role it was signed with until it expires (15 min by
  // default); trusting it let a demoted admin keep admin rights for that window.
  // Same query as above, so this costs nothing extra. authorize() and
  // resolveTargetUser() read request.user.role after this runs.
  request.user.role = user.role;
}

/**
 * Verifies the token's signature ONLY: no session, ban or deletion check. Use
 * it to personalise public responses, never to authorize anything (use
 * authenticate for that).
 */
export async function optionalAuth(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  try {
    await request.jwtVerify();
  } catch {
    // Not authenticated — that's okay for optional auth
    return;
  }
  preventPrivateCaching(reply);
}

export function authorize(...roles: UserRole[]) {
  return async function authorizeHandler(
    request: FastifyRequest,
    _reply: FastifyReply,
  ): Promise<void> {
    if (!request.user) {
      throw new UnauthorizedError('Authentication required');
    }

    if (!roles.includes(request.user.role)) {
      throw new ForbiddenError('Insufficient permissions');
    }
  };
}

type AdminAuthorization = { allowed: true } | { allowed: false; error: unknown };
const adminAuthorization = new WeakMap<FastifyRequest, AdminAuthorization>();

/** A request qualifies only after the admin scope verifies its live session and current role. */
export function isAuthorizedAdminRequest(request: FastifyRequest): boolean {
  return adminAuthorization.get(request)?.allowed === true;
}

/** Install only inside the admin route plugin, including its optional routes. */
export function registerAdminAuthorization(app: FastifyInstance): void {
  const requireAdmin = authorize('ADMIN');
  // Scoped onRequest hooks run before route-level rate limiting. Save failures
  // until preValidation so denied requests still go through the existing quota.
  app.addHook('onRequest', async (request, reply) => {
    try {
      await authenticate(request, reply);
      await requireAdmin(request, reply);
      adminAuthorization.set(request, { allowed: true });
    } catch (error) {
      adminAuthorization.set(request, { allowed: false, error });
    }
  });

  app.addHook('preValidation', async (request) => {
    const decision = adminAuthorization.get(request);
    if (!decision) throw new UnauthorizedError('Authentication required');
    if (!decision.allowed) throw decision.error;
  });
}

/**
 * Middleware: resolves targetUserId from the authenticated user's JWT.
 * Used for /users/me routes.
 * Must run AFTER authenticate.
 */
export async function resolveMe(
  request: FastifyRequest,
  _reply: FastifyReply,
): Promise<void> {
  request.targetUserId = request.user.userId;
  request.isAdminAction = false;
}

/**
 * Middleware: resolves targetUserId from :userId param.
 * Allows access if the authenticated user is the owner OR has ADMIN role.
 * Must run AFTER authenticate.
 *
 * Sets:
 * - request.targetUserId: the resolved user ID from params
 * - request.isAdminAction: true if admin is acting on a different user
 */
export async function resolveTargetUser(
  request: FastifyRequest,
  _reply: FastifyReply,
): Promise<void> {
  const params = request.params as { userId?: string };
  const targetUserId = params.userId;

  if (!targetUserId) {
    throw new BadRequestError('Missing userId parameter', 'MISSING_USER_ID');
  }

  const isOwner = request.user.userId === targetUserId;
  const isAdmin = request.user.role === 'ADMIN';

  if (!isOwner && !isAdmin) {
    throw new ForbiddenError('You do not have permission to perform this action');
  }

  request.targetUserId = targetUserId;
  request.isAdminAction = !isOwner && isAdmin;
}

