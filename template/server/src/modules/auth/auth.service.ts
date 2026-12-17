import crypto from 'node:crypto';
import { signAccessToken, generateRefreshToken, getRefreshTokenExpiresAt } from '@libs/auth.js';
import { hashPassword, verifyPassword } from '@libs/password.js';
import { getRedis } from '@libs/redis.js';
import { addressKey } from '@libs/ip-address.js';
import { enqueueRecovery } from './recovery.queue.js';
import { logger } from '@libs/logger.js';
import { env } from '@config/env.js';
import { assertAccountCanSignIn } from '@libs/account-status.js';
import {
  ConflictError,
  UnauthorizedError,
  NotFoundError,
  BadRequestError,
  TooManyRequestsError,
  describeWait,
} from '@shared/errors/errors.js';
import { consumeRecoveryToken, findRecoveryOwner } from './recovery.store.js';
import { assertRedisReady } from '@libs/redis-required.js';
import type { UserRole } from '@shared/types/index.js';
import type { MutationActor } from '@libs/account-mutation.js';
import * as authRepo from './auth.repo.js';
import { sessionRepository } from './session.repo.js';
import type { RegisterInput, LoginInput } from './auth.schemas.js';

/** A refresh that lost a race with a parallel one (see refresh()); its cookies must stay. */
export const REFRESH_TOKEN_ROTATED = 'REFRESH_TOKEN_ROTATED';

// --- Account lockout (scoped to email + IP) ---
// Failed-login attempts are tracked in Redis keyed by the (email, IP) PAIR.
// Keying by email alone let anyone lock a victim out remotely by spamming bad
// passwords at the victim's email (lockout DoS). Scoped to email+IP, an
// attacker only ever locks out their own address; distributed attempts are
// still throttled by the per-IP rate limit on the login route.
// Unknown emails are counted and locked exactly like real ones, so a locked
// answer (429 LOGIN_LOCKED with the wait time) never reveals that an account
// exists. Redis failures fail OPEN (no lockout) — consistent with ip-block.ts:
// availability over lockout, and rate limiting still applies.
const LOGIN_FAIL_PREFIX = 'login-fail:';
const LOGIN_LOCK_PREFIX = 'login-lock:';
// The failure count is forgotten an hour after the LAST failure (refreshed on each one).
const LOGIN_FAIL_WINDOW_SECONDS = 60 * 60;

// Lock ladder: the 15th failure locks for 15 minutes; the 30th (and every 15th
// after it) locks for 1 hour. Failures between those steps do not re-lock, so a
// user whose 15-minute lock ended gets another 14 tries before the long lock.
export const FIRST_LOCK_AT = 15;
const FIRST_LOCK_SECONDS = 15 * 60;
const LONG_LOCK_SECONDS = 60 * 60;

/** Lock length (seconds) that this failure count starts, or null for none. */
export function lockSecondsForFailure(failedAttempts: number): number | null {
  if (failedAttempts === FIRST_LOCK_AT) return FIRST_LOCK_SECONDS;
  if (failedAttempts >= FIRST_LOCK_AT * 2 && failedAttempts % FIRST_LOCK_AT === 0) return LONG_LOCK_SECONDS;
  return null;
}

/**
 * The Redis key of one (email, address) lockout counter. The address is its counting key (libs/ip-address.ts
 * addressKey): an IPv6 attacker counts as their /64, so a new address of the same /64 per attempt never starts a
 * fresh lockout (IPv6 /64 counting, 18 Dec 2026).
 */
function lockoutKey(prefix: string, email: string, ipAddress?: string): string {
  return `${prefix}${email.toLowerCase()}:${ipAddress ? addressKey(ipAddress) : 'unknown'}`;
}

function loginLockedError(seconds: number): TooManyRequestsError {
  return new TooManyRequestsError(
    `Too many failed sign-in attempts. Try again in ${describeWait(seconds)}.`,
    'LOGIN_LOCKED',
    seconds,
  );
}

/** Seconds left on this email+IP lock, or 0 when not locked (also on Redis failure). */
async function loginLockSeconds(email: string, ipAddress?: string): Promise<number> {
  try {
    const ttl = await getRedis().ttl(lockoutKey(LOGIN_LOCK_PREFIX, email, ipAddress));
    return ttl > 0 ? ttl : 0;
  } catch {
    return 0; // fail open — Redis down must not block all logins
  }
}

/** Count one failure; returns the lock length (seconds) it started, or 0. */
async function recordFailedLogin(email: string, ipAddress?: string): Promise<number> {
  try {
    const redis = getRedis();
    const failKey = lockoutKey(LOGIN_FAIL_PREFIX, email, ipAddress);

    const attempts = await redis.incr(failKey);
    await redis.expire(failKey, LOGIN_FAIL_WINDOW_SECONDS);

    const lockSeconds = lockSecondsForFailure(attempts);
    if (lockSeconds) {
      await redis.set(lockoutKey(LOGIN_LOCK_PREFIX, email, ipAddress), '1', 'EX', lockSeconds);
      return lockSeconds;
    }
    return 0;
  } catch {
    // Non-critical: don't break the login error path if tracking fails
    logger.warn('[AUTH] Failed to record failed login attempt');
    return 0;
  }
}

// Hash checked for unknown emails, so they take as long as a wrong password on a real
// account (no timing hint about which emails are registered). Computed once, on first use.
// A failed computation is not cached: otherwise every later unknown-email login would
// answer 500 while real accounts answer 401, revealing which emails are registered.
let dummyPasswordHash: Promise<string> | undefined;
function getDummyPasswordHash(): Promise<string> {
  dummyPasswordHash ??= hashPassword(crypto.randomBytes(32).toString('hex')).catch((error: unknown) => {
    dummyPasswordHash = undefined;
    throw error;
  });
  return dummyPasswordHash;
}

async function clearFailedLogins(email: string, ipAddress?: string): Promise<void> {
  try {
    await getRedis().del(
      lockoutKey(LOGIN_FAIL_PREFIX, email, ipAddress),
      lockoutKey(LOGIN_LOCK_PREFIX, email, ipAddress),
    );
  } catch {
    // Non-critical: keys expire on their own
  }
}

interface SanitizedUser {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  avatarUrl: string | null;
  role: UserRole;
  isActive: boolean;
  /** ISO timestamp of email verification, or null while unverified. */
  emailVerifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface AuthResult {
  user: SanitizedUser;
  accessToken: string;
  refreshToken: string;
}

interface RegisterResult {
  user: SanitizedUser;
  accessToken?: string;
  refreshToken?: string;
  requiresVerification: boolean;
}

function sanitizeUser(user: {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  avatarUrl?: string | null;
  role: UserRole;
  isActive: boolean;
  emailVerifiedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): SanitizedUser {
  return {
    id: user.id,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
    avatarUrl: user.avatarUrl ?? null,
    role: user.role,
    isActive: user.isActive,
    emailVerifiedAt: user.emailVerifiedAt ? user.emailVerifiedAt.toISOString() : null,
    createdAt: user.createdAt.toISOString(),
    updatedAt: user.updatedAt.toISOString(),
  };
}

export async function register(
  input: RegisterInput,
  deviceInfo?: string,
  ipAddress?: string,
): Promise<RegisterResult> {
  const existingUser = await authRepo.findUserByEmail(input.email);
  if (existingUser) {
    throw new ConflictError('Email already registered', 'EMAIL_ALREADY_EXISTS');
  }

  // Keep the email reserved while the soft-deleted account is retained.
  const deletedUser = await authRepo.findDeletedUserByEmail(input.email);
  if (deletedUser) {
    throw new ConflictError(
      'An account with this email was recently deleted and cannot be registered yet.',
      'EMAIL_ALREADY_EXISTS',
    );
  }

  const hashedPassword = await hashPassword(input.password);
  // A new account is never banned (isActive stays at its default true). When
  // verification is required it starts unverified and gets no session until it
  // proves its email; otherwise it counts as verified from the start.
  const requiresVerification = env.REQUIRE_USER_VERIFICATION;

  const user = await authRepo.createUser({
    email: input.email,
    password: hashedPassword,
    firstName: input.firstName,
    lastName: input.lastName,
    emailVerifiedAt: requiresVerification ? null : new Date(),
  });

  // If verification is required, don't issue tokens — user must verify first
  if (requiresVerification) {
    return {
      user: sanitizeUser(user),
      requiresVerification: true,
    };
  }

  // Session first: the access token carries its id (see authenticate()).
  const refreshToken = generateRefreshToken();
  const refreshTokenExpiresAt = getRefreshTokenExpiresAt();

  const session = await sessionRepository.createSession({
    userId: user.id,
    deviceInfo,
    ipAddress,
    expiresAt: refreshTokenExpiresAt,
  });

  const accessToken = signAccessToken({
    userId: user.id,
    role: user.role,
    sessionId: session.id,
  });

  await authRepo.createRefreshToken({
    token: refreshToken,
    userId: user.id,
    sessionId: session.id,
    expiresAt: refreshTokenExpiresAt,
  });

  return {
    user: sanitizeUser(user),
    accessToken,
    refreshToken,
    requiresVerification: false,
  };
}

export async function login(
  input: LoginInput,
  deviceInfo?: string,
  ipAddress?: string,
): Promise<AuthResult> {
  // Check the lock FIRST, for any email (registered or not), so a locked
  // answer looks the same whether or not the account exists. Scoped to this
  // email+IP pair, so an attacker spamming bad passwords only locks out their
  // OWN address and cannot remotely lock the real user out (lockout DoS).
  const lockedFor = await loginLockSeconds(input.email, ipAddress);
  if (lockedFor > 0) {
    throw loginLockedError(lockedFor);
  }

  const user = await authRepo.findUserByEmail(input.email);
  // Unknown email: same password-check cost and same failure counting as a
  // wrong password, so neither timing nor the lock reveals registered emails.
  const valid = user
    ? await verifyPassword(input.password, user.password)
    : (await verifyPassword(input.password, await getDummyPasswordHash()), false);

  if (!user || !valid) {
    const lockStarted = await recordFailedLogin(input.email, ipAddress);
    if (lockStarted > 0) {
      throw loginLockedError(lockStarted); // tell the user now, not on the next try
    }
    throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
  }

  // Successful login — clear the email+IP failure counter.
  await clearFailedLogins(input.email, ipAddress);

  // Reveal account state only now that the password is proven, so an anonymous
  // caller cannot learn whether an email is banned or unverified.
  assertAccountCanSignIn(user);

  // Login rechecks the verified hash under the same lock used by recovery.
  const refreshToken = generateRefreshToken();
  const session = await authRepo.createLoginSession({
    userId: user.id,
    verifiedPasswordHash: user.password,
    refreshToken,
    deviceInfo,
    ipAddress,
    expiresAt: getRefreshTokenExpiresAt(),
  });
  if (!session) throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
  const accessToken = signAccessToken({ userId: user.id, role: user.role, sessionId: session.id });

  return {
    user: sanitizeUser(user),
    accessToken,
    refreshToken,
  };
}

export async function refresh(refreshToken: string): Promise<{ accessToken: string; refreshToken: string }> {
  const newRefreshToken = generateRefreshToken();
  const result = await authRepo.rotateRefreshToken(refreshToken, newRefreshToken, getRefreshTokenExpiresAt);
  if (result.kind === 'issued') {
    return { accessToken: signAccessToken(result.claims), refreshToken: newRefreshToken };
  }
  const [message, code] = {
    rotated: ['Refresh token already used by a parallel request', REFRESH_TOKEN_ROTATED],
    invalid: ['Invalid refresh token', 'INVALID_REFRESH_TOKEN'],
    'expired-token': ['Refresh token expired', 'REFRESH_TOKEN_EXPIRED'],
    'expired-session': ['Session expired', 'SESSION_EXPIRED'],
  }[result.kind];
  throw new UnauthorizedError(message, code);
}

export function logout(refreshToken?: string, accessSession?: MutationActor): Promise<void> {
  return authRepo.revokeSession(refreshToken, accessSession);
}

export async function getCurrentUser(userId: string): Promise<SanitizedUser> {
  const user = await authRepo.findUserById(userId);
  if (!user) {
    throw new NotFoundError('User not found', 'USER_NOT_FOUND');
  }

  return sanitizeUser(user);
}

interface SessionInfo {
  id: string;
  deviceInfo: string | null;
  ipAddress: string | null;
  lastActiveAt: string;
  expiresAt: string;
  createdAt: string;
}

export async function getUserSessions(userId: string): Promise<SessionInfo[]> {
  const sessions = await sessionRepository.getUserSessions(userId);
  return sessions.map((session) => ({
    id: session.id,
    deviceInfo: session.deviceInfo,
    ipAddress: session.ipAddress,
    lastActiveAt: session.lastActiveAt.toISOString(),
    expiresAt: session.expiresAt.toISOString(),
    createdAt: session.createdAt.toISOString(),
  }));
}

export function logoutAllSessions(actor: MutationActor): Promise<number> {
  return authRepo.revokeAllSessions(actor);
}

export async function forgotPassword(email: string): Promise<void> {
  assertRedisReady('Password reset');
  await enqueueRecovery(email);
}

export async function resetPassword(token: string, newPassword: string): Promise<void> {
  assertRedisReady('Password reset');
  const invalid = (): BadRequestError => new BadRequestError('Invalid or expired reset token', 'INVALID_RESET_TOKEN');

  // Read the password before consumption. The SQL transaction checks this
  // same version under lock before changing it and revoking its sessions.
  const userId = await findRecoveryOwner(token);
  if (!userId) throw invalid();
  const user = await authRepo.findUserById(userId);
  if (!user || !await consumeRecoveryToken(userId, token)) throw invalid();

  const hashedPassword = await hashPassword(newPassword);
  if (!await authRepo.commitPasswordRecovery(userId, user.password, hashedPassword)) throw invalid();
  logger.info({ userId }, '[AUTH] Password reset completed');
}
