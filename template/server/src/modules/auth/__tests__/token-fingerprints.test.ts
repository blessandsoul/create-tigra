/**
 * Tokens at rest are fingerprints only (libs/token-hash.ts): refresh tokens in
 * MySQL, password-reset tokens in Redis. Callers keep passing the raw token;
 * nothing that is stored equals it, so reading the database or Redis yields no
 * usable login. (The email-verification module uses the same scheme.)
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { hashToken } from '@libs/token-hash.js';
import { issueRecoveryToken, findRecoveryOwner } from '../recovery.store.js';

const sha256 = (raw: string): string => createHash('sha256').update(raw).digest('hex');

const prismaMock = vi.hoisted(() => ({
  refreshToken: { create: vi.fn(), findUnique: vi.fn(), delete: vi.fn(), deleteMany: vi.fn() },
  retiredRefreshToken: { create: vi.fn(), findFirst: vi.fn() },
  session: { create: vi.fn(), findFirst: vi.fn(), update: vi.fn(), deleteMany: vi.fn() },
  user: { update: vi.fn() },
  $transaction: vi.fn(),
  $queryRaw: vi.fn().mockResolvedValue([{}]),
}));
// rotateRefreshToken runs an interactive transaction: hand it the same mock as `tx`.
vi.mock('@libs/prisma.js', () => ({
  prisma: prismaMock,
  isPrismaNotFound: (): boolean => false,
  isPrismaWriteConflict: (e: unknown): boolean => (e as { code?: string })?.code === 'P2034',
}));

const redisMock = vi.hoisted(() => ({ get: vi.fn(), eval: vi.fn() }));
vi.mock('@libs/redis.js', () => ({ getRedis: (): typeof redisMock => redisMock }));

const authRepo = await import('../auth.repo.js');

beforeEach(() => {
  vi.resetAllMocks();
});

describe('hashToken', () => {
  it('is the SHA-256 hex of the token: 64 characters, deterministic, never the input', () => {
    expect(hashToken('abc')).toBe(sha256('abc'));
    expect(hashToken('abc')).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToken('abc')).not.toBe('abc');
  });
});

describe('refresh tokens in MySQL', () => {
  const raw = '3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b90';

  it('stores only the fingerprint, and looks up and deletes by it', async () => {
    await authRepo.createRefreshToken({ token: raw, userId: 'u1', sessionId: 's1', expiresAt: new Date() });
    expect(prismaMock.refreshToken.create.mock.calls[0]?.[0].data.token).toBe(sha256(raw));

    await authRepo.findRefreshToken(raw);
    expect(prismaMock.refreshToken.findUnique).toHaveBeenCalledWith({ where: { token: sha256(raw) } });

    await authRepo.deleteRefreshToken(raw);
    expect(prismaMock.refreshToken.delete).toHaveBeenCalledWith({ where: { token: sha256(raw) } });
  });

  const inFuture = new Date('2099-01-01');
  const getExpiry = (): Date => inFuture;
  const active = { id: 'r1', userId: 'u1', sessionId: 's1', expiresAt: inFuture };
  const runTx = (): void => {
    prismaMock.$transaction.mockImplementation(async (fn: (tx: typeof prismaMock) => unknown) => fn(prismaMock));
    prismaMock.$queryRaw.mockResolvedValue([{ role: 'USER', isActive: true, deletedAt: null, emailVerifiedAt: new Date() }]);
    prismaMock.refreshToken.findUnique.mockResolvedValue(active);
    prismaMock.session.findFirst.mockResolvedValue({ id: 's1', expiresAt: inFuture });
  };

  it('rotation stores the new refresh and the committed old fingerprint in the same transaction', async () => {
    runTx();
    await expect(authRepo.rotateRefreshToken(raw, 'new-raw', getExpiry)).resolves.toEqual({
      kind: 'issued', claims: { userId: 'u1', sessionId: 's1', role: 'USER' },
    });
    expect(prismaMock.refreshToken.delete).toHaveBeenCalledWith({ where: { id: 'r1' } });
    expect(prismaMock.refreshToken.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ token: sha256('new-raw') }),
    });
    expect(prismaMock.retiredRefreshToken.create).toHaveBeenCalledWith({
      data: { fingerprint: sha256(raw), sessionId: 's1', expiresAt: expect.any(Date) },
    });
  });

  it('a losing rotation has no write and sees only a committed retirement', async () => {
    runTx();
    prismaMock.refreshToken.findUnique.mockResolvedValueOnce(active).mockResolvedValueOnce(null);
    prismaMock.retiredRefreshToken.findFirst.mockResolvedValue({ sessionId: 's1', session: { userId: 'u1' } });
    await expect(authRepo.rotateRefreshToken(raw, 'new-raw', getExpiry)).resolves.toEqual({ kind: 'rotated' });
    expect(prismaMock.refreshToken.create).not.toHaveBeenCalled();
    expect(prismaMock.session.update).not.toHaveBeenCalled();
  });

  it('checks expiry after the locks instead of relying on the initial token lookup', async () => {
    runTx();
    prismaMock.refreshToken.findUnique.mockResolvedValueOnce(active)
      .mockResolvedValueOnce({ ...active, expiresAt: new Date(0) });
    await expect(authRepo.rotateRefreshToken(raw, 'new-raw', getExpiry)).resolves.toEqual({ kind: 'expired-token' });
    expect(prismaMock.refreshToken.create).not.toHaveBeenCalled();
  });

  it('refuses a session that expired while the transaction waited', async () => {
    runTx();
    prismaMock.session.findFirst.mockResolvedValue({ id: 's1', expiresAt: new Date(0) });
    await expect(authRepo.rotateRefreshToken(raw, 'new-raw', getExpiry)).resolves.toEqual({ kind: 'expired-session' });
    expect(prismaMock.session.update).not.toHaveBeenCalled();
  });

  it('returns 503 after three write conflicts without labelling them as rotations', async () => {
    prismaMock.refreshToken.findUnique.mockResolvedValue(active);
    prismaMock.$transaction.mockRejectedValue(Object.assign(new Error('write conflict'), { code: 'P2034' }));
    await expect(authRepo.rotateRefreshToken(raw, 'new-raw', getExpiry)).rejects.toMatchObject({ statusCode: 503 });
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(3);
  });

  it('logs out the same session when its refresh token rotated during the request', async () => {
    runTx();
    prismaMock.refreshToken.findUnique.mockResolvedValueOnce(active).mockResolvedValueOnce(null);
    prismaMock.retiredRefreshToken.findFirst.mockResolvedValue({ sessionId: 's1', session: { userId: 'u1' } });
    await authRepo.revokeSession(raw);
    expect(prismaMock.session.deleteMany).toHaveBeenCalledWith({ where: { id: 's1', userId: 'u1' } });
    expect(prismaMock.refreshToken.deleteMany).not.toHaveBeenCalled();
  });

  it('uses the session and user from verified access claims for access-only logout', async () => {
    runTx();
    await authRepo.revokeSession(undefined, { userId: 'u1', sessionId: 's1' });
    expect(prismaMock.refreshToken.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.session.deleteMany).toHaveBeenCalledWith({ where: { id: 's1', userId: 'u1' } });
  });
});

describe('password-reset tokens in Redis', () => {
  const raw = 'private-fixture-token';
  const fingerprint = sha256(raw);

  it('issues a reset record and pointer without passing the raw token to Redis', async () => {
    redisMock.eval.mockResolvedValue(1);
    await expect(issueRecoveryToken('u1', raw, '100-0')).resolves.toBe(true);
    expect(JSON.stringify(redisMock.eval.mock.calls)).not.toContain(raw);
    expect(redisMock.eval).toHaveBeenCalledWith(
      expect.any(String), 3, `pw-reset:${fingerprint}`, 'pw-reset-user:u1', 'pw-reset-order:u1',
      'u1', fingerprint, '100-0', 3600, 'pw-reset:',
    );
  });

  it('looks up the account by the emailed token fingerprint', async () => {
    redisMock.get.mockResolvedValue('u1');
    await expect(findRecoveryOwner(raw)).resolves.toBe('u1');
    expect(redisMock.get).toHaveBeenCalledWith(`pw-reset:${fingerprint}`);
  });
});

describe('the password recovery transaction', () => {
  const userId = 'u1';
  const currentHash = 'current-hash';
  const nextHash = 'next-hash';

  function useTransaction(): void {
    prismaMock.$transaction.mockImplementation(async (run: (tx: typeof prismaMock) => unknown) => run(prismaMock));
    prismaMock.$queryRaw.mockResolvedValueOnce([{ password: currentHash, deletedAt: null }]);
  }

  it('uses the same transaction for the password and every session or refresh credential', async () => {
    useTransaction();
    await expect(authRepo.commitPasswordRecovery(userId, currentHash, nextHash)).resolves.toBe(true);
    expect(prismaMock.user.update).toHaveBeenCalledWith({ where: { id: userId }, data: { password: nextHash } });
    expect(prismaMock.session.deleteMany).toHaveBeenCalledWith({ where: { userId } });
    expect(prismaMock.refreshToken.deleteMany).toHaveBeenCalledWith({ where: { userId } });
  });

  it('preserves a password that changed before the lock was obtained', async () => {
    useTransaction();
    await expect(authRepo.commitPasswordRecovery(userId, 'outdated-hash', nextHash)).resolves.toBe(false);
    expect(prismaMock.user.update).not.toHaveBeenCalled();
  });

  it('stops after three transient transaction conflicts', async () => {
    prismaMock.$transaction.mockRejectedValue(Object.assign(new Error('write conflict'), { code: 'P2034' }));
    await expect(authRepo.commitPasswordRecovery(userId, currentHash, nextHash)).rejects.toThrow('write conflict');
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(3);
  });

  it('refuses a sign-in verified before the recovered password was committed', async () => {
    useTransaction();
    await expect(authRepo.createLoginSession({
      userId, verifiedPasswordHash: 'outdated-hash', refreshToken: 'fixture', expiresAt: new Date(),
    })).resolves.toBeNull();
    expect(prismaMock.session.create).not.toHaveBeenCalled();
  });
});
