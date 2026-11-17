import { prisma, isPrismaNotFound, isPrismaWriteConflict } from '@libs/prisma.js';
import { hashToken } from '@libs/token-hash.js';
import { assertAccountCanSignIn } from '@libs/account-status.js';
import { assertMutationActor, revokeAccountCredentials, runAccountMutation, type MutationActor } from '@libs/account-mutation.js';
import type { JwtPayload } from '@shared/types/index.js';
import type { User, RefreshToken, Prisma, Session } from '@prisma/client';

export async function findUserByEmail(email: string): Promise<User | null> {
  return prisma.user.findUnique({
    where: { email, deletedAt: null },
  });
}

export async function findDeletedUserByEmail(email: string): Promise<User | null> {
  return prisma.user.findFirst({
    where: { email, deletedAt: { not: null } },
  });
}

export async function findUserById(id: string): Promise<User | null> {
  return prisma.user.findUnique({
    where: { id, deletedAt: null },
  });
}

export async function createUser(data: {
  email: string;
  password: string;
  firstName: string;
  lastName: string;
  /** null = must verify email first; a Date = already verified. */
  emailVerifiedAt?: Date | null;
}): Promise<User> {
  return prisma.user.create({
    data,
  });
}

// Refresh tokens: callers pass the RAW token (from the cookie); the table only
// ever holds its fingerprint (libs/token-hash.ts), so reading the table gives
// nobody a usable login. Every function below hashes before touching it.

export async function createRefreshToken(data: {
  token: string;
  userId: string;
  sessionId?: string;
  expiresAt: Date;
}, db: Prisma.TransactionClient = prisma): Promise<RefreshToken> {
  return db.refreshToken.create({
    data: { ...data, token: hashToken(data.token) },
  });
}

export async function findRefreshToken(token: string): Promise<RefreshToken | null> {
  return prisma.refreshToken.findUnique({
    where: { token: hashToken(token) },
  });
}

export async function deleteRefreshToken(token: string): Promise<void> {
  try {
    await prisma.refreshToken.delete({
      where: { token: hashToken(token) },
    });
  } catch (error) {
    if (isPrismaNotFound(error)) return;
    throw error;
  }
}

type RefreshRotation =
  | { kind: 'issued'; claims: JwtPayload }
  | { kind: 'rotated' | 'invalid' | 'expired-token' | 'expired-session' };

async function retiredSession(
  db: Prisma.TransactionClient, fingerprint: string,
): Promise<MutationActor | null> {
  const now = new Date();
  const retired = await db.retiredRefreshToken.findFirst({
    where: { fingerprint, expiresAt: { gt: now }, session: { expiresAt: { gt: now } } },
    select: { sessionId: true, session: { select: { userId: true } } },
  });
  return retired ? { userId: retired.session.userId, sessionId: retired.sessionId } : null;
}

export async function rotateRefreshToken(
  oldToken: string, newToken: string, getExpiry: (now: Date) => Date,
): Promise<RefreshRotation> {
  const fingerprint = hashToken(oldToken);
  // This lookup only locates the user lock. The transaction reads current state
  // again after locking so time spent waiting counts against both deadlines.
  const candidate = await findRefreshToken(oldToken);
  if (!candidate) return { kind: await retiredSession(prisma, fingerprint) ? 'rotated' : 'invalid' };

  return runAccountMutation<RefreshRotation>(async tx => {
    const user = await lockUser(tx, candidate.userId);
    if (!user || user.deletedAt) return { kind: 'invalid' };
    const stored = await tx.refreshToken.findUnique({ where: { token: fingerprint } });
    if (!stored || stored.userId !== candidate.userId) {
      return { kind: await retiredSession(tx, fingerprint) ? 'rotated' : 'invalid' };
    }
    const session = stored.sessionId ? await tx.session.findFirst({
      where: { id: stored.sessionId, userId: stored.userId },
      select: { id: true, expiresAt: true },
    }) : null;
    const now = new Date();
    if (stored.expiresAt <= now) {
      await tx.refreshToken.delete({ where: { id: stored.id } });
      return { kind: 'expired-token' };
    }
    if (!session || session.expiresAt <= now) {
      await tx.refreshToken.delete({ where: { id: stored.id } });
      return { kind: 'expired-session' };
    }
    assertAccountCanSignIn(user);
    const expiresAt = getExpiry(now);
    await tx.refreshToken.delete({ where: { id: stored.id } });
    await tx.session.update({ where: { id: session.id }, data: { expiresAt, lastActiveAt: now } });
    await tx.refreshToken.create({
      data: { token: hashToken(newToken), userId: stored.userId, sessionId: session.id, expiresAt },
    });
    // This proof is published only if the new token commits. A retired
    // fingerprint can be used to end its session for sixty seconds.
    await tx.retiredRefreshToken.create({
      data: { fingerprint, sessionId: session.id, expiresAt: new Date(now.getTime() + 60_000) },
    });
    return { kind: 'issued', claims: { userId: stored.userId, sessionId: session.id, role: user.role } };
  });
}

export async function revokeSession(refreshToken?: string, accessSession?: MutationActor): Promise<void> {
  const fingerprint = refreshToken ? hashToken(refreshToken) : undefined;
  let userId = accessSession?.userId;
  if (!userId && fingerprint) {
    const current = await prisma.refreshToken.findUnique({ where: { token: fingerprint } });
    userId = current?.userId ?? (await retiredSession(prisma, fingerprint))?.userId;
  }
  if (!userId) return;
  const owner = userId;
  await runAccountMutation(async tx => {
    if (!await lockUser(tx, owner)) return;
    if (accessSession) {
      // A verified access cookie names exactly one session, even if another
      // browser cookie belongs to a different session.
      await tx.session.deleteMany({ where: { id: accessSession.sessionId, userId: owner } });
      return;
    }
    if (!fingerprint) return;
    const current = await tx.refreshToken.findUnique({ where: { token: fingerprint } });
    if (current?.userId === owner && !current.sessionId) {
      // Credentials from before session tracking have no session to cascade.
      await tx.refreshToken.deleteMany({ where: { token: fingerprint, userId: owner, sessionId: null } });
      return;
    }
    const retired = current ? null : await retiredSession(tx, fingerprint);
    const sessionId = current?.userId === owner ? current.sessionId : retired?.userId === owner ? retired.sessionId : null;
    if (sessionId) await tx.session.deleteMany({ where: { id: sessionId, userId: owner } });
  });
}

export function revokeAllSessions(actor: MutationActor): Promise<number> {
  return runAccountMutation(async tx => {
    await lockUser(tx, actor.userId);
    await assertMutationActor(tx, actor);
    return revokeAccountCredentials(tx, actor.userId);
  });
}

// Sign-in, refresh and recovery acquire locks in user → session/token order.
// Read the current row under the lock, not a transaction snapshot.
type LockedUser = Pick<User, 'password' | 'isActive' | 'emailVerifiedAt' | 'deletedAt' | 'role'>;

export async function lockUser(tx: Prisma.TransactionClient, userId: string): Promise<LockedUser | undefined> {
  const [user] = await tx.$queryRaw<LockedUser[]>`
    SELECT password, isActive, emailVerifiedAt, deletedAt, role FROM users WHERE id = ${userId} FOR UPDATE
  `;
  return user;
}

export async function createLoginSession(input: {
  userId: string;
  verifiedPasswordHash: string;
  refreshToken: string;
  expiresAt: Date;
  deviceInfo?: string;
  ipAddress?: string;
}): Promise<Session | null> {
  return prisma.$transaction(async tx => {
    const user = await lockUser(tx, input.userId);
    if (!user || user.deletedAt || user.password !== input.verifiedPasswordHash) return null;
    assertAccountCanSignIn(user);
    const session = await tx.session.create({
      data: {
        userId: input.userId, deviceInfo: input.deviceInfo, ipAddress: input.ipAddress,
        expiresAt: input.expiresAt,
      },
    });
    await tx.refreshToken.create({
      data: {
        userId: input.userId, sessionId: session.id, expiresAt: input.expiresAt,
        token: hashToken(input.refreshToken),
      },
    });
    return session;
  });
}

export async function commitPasswordRecovery(
  userId: string, expectedHash: string, replacementHash: string,
): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(async tx => {
        const user = await lockUser(tx, userId);
        if (!user || user.deletedAt || user.password !== expectedHash) return false;
        await tx.user.update({ where: { id: userId }, data: { password: replacementHash } });
        await tx.session.deleteMany({ where: { userId } });
        // Cascades handle session-bound rows. Older records may have no session.
        await tx.refreshToken.deleteMany({ where: { userId } });
        return true;
      });
    } catch (error) {
      if (attempt >= 3 || !isPrismaWriteConflict(error)) throw error;
    }
  }
}
