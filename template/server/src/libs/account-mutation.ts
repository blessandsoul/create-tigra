import type { Prisma, User } from '@prisma/client';
import { env } from '@config/env.js';
import { assertAccountCanSignIn, needsEmailVerification } from '@libs/account-status.js';
import { isPrismaWriteConflict, prisma } from '@libs/prisma.js';
import { ConflictError, ForbiddenError, ServiceUnavailableError, UnauthorizedError } from '@shared/errors/errors.js';
import type { JwtPayload, UserRole } from '@shared/types/index.js';

export type MutationActor = Pick<JwtPayload, 'userId' | 'sessionId'>;
type AccountState = Pick<User, 'id' | 'role' | 'isActive' | 'deletedAt' | 'emailVerifiedAt'>;

/** A retry repeats every authorization and eligibility read before writing. */
export async function runAccountMutation<T>(write: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(write, { isolationLevel: 'Serializable' });
    } catch (error) {
      if (!isPrismaWriteConflict(error)) throw error;
      if (attempt === 3) {
        throw new ServiceUnavailableError('Account changes are busy. Please try again.');
      }
    }
  }
}

/** Lock reads inside the transaction keep an actor valid through the write. */
export async function assertMutationActor(
  tx: Prisma.TransactionClient,
  actor: MutationActor,
  requiredRole?: UserRole,
): Promise<void> {
  const account = await tx.user.findUnique({
    where: { id: actor.userId, deletedAt: null },
    select: { role: true, isActive: true, emailVerifiedAt: true },
  });
  if (!account) throw new UnauthorizedError('Session ended', 'SESSION_EXPIRED');
  assertAccountCanSignIn(account);
  const session = await tx.session.findFirst({
    where: { id: actor.sessionId, userId: actor.userId, expiresAt: { gt: new Date() } },
    select: { id: true },
  });
  if (!session) throw new UnauthorizedError('Session ended', 'SESSION_EXPIRED');
  if (requiredRole && account.role !== requiredRole) throw new ForbiddenError('Insufficient permissions');
}

/** Check only removals of eligible admins. Bootstrap and repair can add one. */
export async function assertAnotherSignInAdmin(tx: Prisma.TransactionClient, account: AccountState): Promise<void> {
  if (account.role !== 'ADMIN' || !account.isActive || account.deletedAt || needsEmailVerification(account)) return;
  // Serializable InnoDB reads protect the matching admin set until commit,
  // including against writers on another API replica.
  const others = await tx.user.count({
    where: {
      id: { not: account.id },
      role: 'ADMIN',
      isActive: true,
      deletedAt: null,
      ...(env.REQUIRE_USER_VERIFICATION ? { emailVerifiedAt: { not: null } } : {}),
    },
  });
  if (others === 0) {
    throw new ConflictError('Keep at least one admin who can sign in before making this change.', 'LAST_ADMIN');
  }
}

/** Session-bound rows cascade. Legacy refresh credentials can have no session. */
export async function revokeAccountCredentials(
  tx: Prisma.TransactionClient, userId: string, keepSessionId?: string,
): Promise<number> {
  const { count } = await tx.session.deleteMany({
    where: keepSessionId ? { userId, id: { not: keepSessionId } } : { userId },
  });
  await tx.refreshToken.deleteMany({
    where: keepSessionId
      ? { userId, OR: [{ sessionId: null }, { sessionId: { not: keepSessionId } }] }
      : { userId },
  });
  return count;
}
