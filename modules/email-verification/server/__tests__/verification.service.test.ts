import { beforeEach, expect, it, vi } from 'vitest';
import { testUsers } from '@/test/setup.js';
import { sendVerification, verifyAccount } from '../verification.service.js';

const fixture = vi.hoisted(() => ({
  redis: { eval: vi.fn(), get: vi.fn(), status: 'ready' },
  db: { user: { update: vi.fn() }, session: { create: vi.fn() } },
  transaction: vi.fn(),
  findEmail: vi.fn(),
  lockUser: vi.fn(),
  createRefreshToken: vi.fn(),
  sendEmail: vi.fn(),
}));
vi.mock('@libs/redis.js', () => ({ getRedis: (): typeof fixture.redis => fixture.redis }));
vi.mock('@libs/redis-required.js');
vi.mock('@libs/prisma.js', () => ({ prisma: { $transaction: fixture.transaction }, isPrismaWriteConflict: (): boolean => false }));
vi.mock('../auth.repo.js', () => ({
  findUserByEmail: fixture.findEmail,
  lockUser: fixture.lockUser,
  createRefreshToken: fixture.createRefreshToken,
}));
vi.mock('../session.repo.js', () => ({ sessionRepository: { createSession: fixture.db.session.create } }));
vi.mock('@libs/auth.js', () => ({
  signAccessToken: (): string => 'fixture-access',
  generateRefreshToken: (): string => 'fixture-refresh',
  getRefreshTokenExpiresAt: (): Date => new Date(),
}));
vi.mock('@libs/email.js', () => ({ sendEmail: fixture.sendEmail }));
vi.mock('../auth.service.js', () => ({ sanitizeUser: (user: unknown): unknown => user }));

const user = { ...testUsers.validUser, emailVerifiedAt: null };
beforeEach(() => {
  vi.resetAllMocks();
  fixture.findEmail.mockResolvedValue(user);
  fixture.lockUser.mockResolvedValue(user);
  fixture.redis.get.mockResolvedValue(user.id);
  fixture.db.session.create.mockResolvedValue({ id: 'fixture-session' });
  fixture.db.user.update.mockResolvedValue({ ...user, emailVerifiedAt: new Date() });
  fixture.transaction.mockImplementation(async write => write(fixture.db));
});

it('accepts a public resend without an account lookup or mail request', async () => {
  fixture.redis.eval.mockResolvedValue(0);
  await sendVerification(user.email);
  expect(fixture.findEmail).not.toHaveBeenCalled();
  expect(fixture.sendEmail).not.toHaveBeenCalled();
});

it('returns a safe resend error if the database write fails after link consumption', async () => {
  fixture.redis.eval.mockResolvedValue(1);
  const failure = new Error('private fixture');
  fixture.createRefreshToken.mockRejectedValueOnce(failure);
  const redeem = verifyAccount('current-fixture-link');
  await expect(redeem).rejects.toMatchObject({ statusCode: 503, code: 'VERIFICATION_RETRY' });
  expect(fixture.sendEmail).not.toHaveBeenCalled();
});

it('leaves account and session state untouched for a link that is no longer current', async () => {
  fixture.redis.eval.mockResolvedValue(0);
  await expect(verifyAccount('previous-fixture-link')).rejects.toMatchObject({
    statusCode: 400, code: 'INVALID_VERIFICATION_TOKEN',
  });
  expect(fixture.db.user.update).not.toHaveBeenCalled();
  expect(fixture.db.session.create).not.toHaveBeenCalled();
});

it('requires Redis admission when the verification queue is full', async () => {
  fixture.redis.eval.mockResolvedValue(-1);
  await expect(sendVerification(user.email)).rejects.toMatchObject({ statusCode: 503 });
  expect(fixture.findEmail).not.toHaveBeenCalled();
});
