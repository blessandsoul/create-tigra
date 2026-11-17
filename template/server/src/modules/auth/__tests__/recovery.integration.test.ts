import { afterAll, beforeAll, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { buildTestApp, db, PASSWORD, redis, startEmailStub, tokenOf, uniqueEmail, type EmailStub } from '@/test/integration-helpers.js';

let app: FastifyInstance;
let mail: EmailStub;
let origin: string;
const client = 'https://recovery-client.example.test';
const newPassword = 'New-Fixture-Passw0rd-42';
const verification = process.env.TIGRA_LIVE_VERIFICATION === 'true';
const fingerprint = (token: string): string => createHash('sha256').update(token).digest('hex');

interface AuthResponse {
  status: number;
  data: { data?: { user?: { id: string }; id?: string }; error?: { code: string } };
  cookies: string;
}

beforeAll(async () => {
  process.env.CLIENT_URL = client;
  process.env.REQUIRE_USER_VERIFICATION = String(verification);
  process.env.RATE_LIMIT_ENABLED = 'true';
  mail = await startEmailStub();
  app = await buildTestApp();
  origin = await app.listen({ host: '127.0.0.1', port: 0 });
});

afterAll(async () => {
  await app?.close();
  await mail?.close();
});

async function request(route: string, body?: object, cookie?: string): Promise<AuthResponse> {
  const response = await fetch(`${origin}/api/v1/auth/${route}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(cookie ? { cookie } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json() as AuthResponse['data'];
  const cookies = response.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ');
  return { status: response.status, data, cookies };
}

async function register(tag: string): Promise<{ email: string; cookies: string; id?: string }> {
  const email = uniqueEmail(tag);
  const registration = await request('register', { email, password: PASSWORD, firstName: 'Test', lastName: 'User' });
  expect(registration.status).toBe(201);
  if (!verification) return { email, cookies: registration.cookies, id: registration.data.data?.user?.id };
  const inbox = await mail.waitFor(email, entry => Boolean(entry.link?.includes('/verify-account')));
  const result = await request('verify-account', { token: tokenOf(inbox[0]?.link ?? null) });
  expect(result.status).toBe(200);
  return { email, cookies: result.cookies, id: registration.data.data?.user?.id };
}

const isResetMail = (entry: { link: string | null }): boolean => Boolean(entry.link?.includes('/reset-password'));

async function resetMail(email: string, count: number): Promise<string> {
  const messages = await mail.waitFor(email, isResetMail, count);
  expect(messages.length).toBe(count);
  const message = messages.at(-1)!;
  expect(message.to).toBe(email);
  const url = new URL(message.link!);
  expect(url.origin).toBe(client);
  expect(url.pathname).toBe('/reset-password');
  return tokenOf(url.href);
}

it('keeps recovery scoped to the recipient and invalidates old credentials after commit', async () => {
  const account = await register('recover');
  const other = await register('unrelated');
  const secondLogin = await request('login', { email: account.email, password: PASSWORD });
  expect(secondLogin.status).toBe(200);
  expect((await request('forgot-password', { email: account.email })).status).toBe(200);
  const first = await resetMail(account.email, 1);
  expect((await request('forgot-password', { email: account.email })).status).toBe(200);
  const latest = await resetMail(account.email, 2);
  const cache = await redis();
  expect(await cache.exists('pw-reset:' + fingerprint(first))).toBe(0);
  expect(await cache.ttl('pw-reset:' + fingerprint(latest))).toBeGreaterThan(3_580);
  expect((await request('reset-password', { token: first, newPassword })).status).toBe(400);

  // Refresh rows from before session tracking have no session to cascade from.
  const database = await db();
  const legacy = await database.refreshToken.create({
    data: {
      token: fingerprint(uniqueEmail('legacy-refresh')),
      userId: account.id!,
      expiresAt: new Date(Date.now() + 60_000),
    },
  });
  const results = await Promise.all([
    request('reset-password', { token: latest, newPassword }),
    request('reset-password', { token: latest, newPassword }),
  ]);
  expect(results.map(result => result.status).sort()).toEqual([200, 400]);
  expect(await database.refreshToken.findUnique({ where: { id: legacy.id } })).toBeNull();
  expect((await request('reset-password', { token: latest, newPassword })).status).toBe(400);
  expect((await request('me', undefined, account.cookies)).status).toBe(401);
  expect((await request('refresh', {}, secondLogin.cookies)).status).toBe(401);
  expect((await request('login', { email: account.email, password: PASSWORD })).status).toBe(401);
  const recovered = await request('login', { email: account.email, password: newPassword });
  expect(recovered.data.data?.user?.id).toBe(account.id);
  expect((await request('me', undefined, other.cookies)).data.data?.id).toBe(other.id);
});

it('rejects an expired recovery record', async () => {
  const account = await register('expiry');
  expect((await request('forgot-password', { email: account.email })).status).toBe(200);
  const token = await resetMail(account.email, 1);
  const cache = await redis();
  await cache.pexpire('pw-reset:' + fingerprint(token), 1);
  await expect.poll(() => cache.exists('pw-reset:' + fingerprint(token))).toBe(0);
  const result = await request('reset-password', { token, newPassword });
  expect([result.status, result.data.error?.code]).toEqual([400, 'INVALID_RESET_TOKEN']);
});

it('honors a current link issued before the upgrade', async () => {
  const account = await register('legacy');
  // The pre-upgrade store held a fingerprint-to-user entry and a matching pointer.
  const token = 'legacy-reset-fixture';
  const key = fingerprint(token);
  const cache = await redis();
  await cache.set('pw-reset:' + key, account.id!, 'EX', 60);
  await cache.set('pw-reset-user:' + account.id, key, 'EX', 60);
  const result = await request('reset-password', { token, newPassword });
  expect(result.status).toBe(200);
  expect(await cache.exists('pw-reset:' + key, 'pw-reset-user:' + account.id)).toBe(0);
});

it('keeps a later issuance current when older work resumes', async () => {
  const { issueRecoveryToken } = await import('../recovery.store.js');
  const account = await register('ordering');
  const latest = 'latest-test-fixture';
  const userId = account.id!;
  await expect(issueRecoveryToken(userId, latest, '200-0')).resolves.toBe(true);
  await expect(issueRecoveryToken(userId, 'older-test-fixture', '150-2')).resolves.toBe(false);
  expect(await (await redis()).get('pw-reset-user:' + userId)).toBe(fingerprint(latest));
  expect((await request('reset-password', { token: latest, newPassword })).status).toBe(200);
  await expect(issueRecoveryToken(userId, latest, '200-0')).resolves.toBe(false);
});

it('shares quota across address casing and keeps the original registration', async () => {
  const account = await register('quota');
  const duplicate = await request('register', {
    email: account.email.toUpperCase(), password: newPassword, firstName: 'Test', lastName: 'User',
  });
  expect(duplicate.status).toBe(409);
  expect((await request('login', { email: account.email, password: PASSWORD })).data.data?.user?.id).toBe(account.id);
  for (const email of [account.email, account.email.toUpperCase(), account.email]) {
    expect((await request('forgot-password', { email })).status).toBe(200);
  }
  const refused = await request('forgot-password', { email: account.email.toUpperCase() });
  expect([refused.status, refused.data.error?.code]).toEqual([429, 'EMAIL_RATE_LIMITED']);
  await resetMail(account.email, 3);
});

it('acknowledges known and unknown recovery before a slow local provider responds', async () => {
  const account = await register('slow-mail');
  const unknown = uniqueEmail('unknown');
  mail.respond({ delayMs: 3_000 });
  const started = performance.now();
  const [known, absent] = await Promise.all([
    request('forgot-password', { email: account.email }),
    request('forgot-password', { email: unknown }),
  ]);
  expect(performance.now() - started).toBeLessThan(2_000);
  expect(known.status).toBe(200);
  expect(absent.status).toBe(200);
  expect(known.data).toEqual(absent.data);
  await resetMail(account.email, 1);
  expect(mail.to(unknown)).toHaveLength(0);
  mail.respond({});
});
