/**
 * The rate limits that guard the layer 3 and layer 8 promises, in the real
 * app with limits switched ON (they are off in every other integration
 * file): forgot-password emails one address at most 3 times an hour, and the
 * health probes are never limited while an ordinary route is.
 *
 * Kept short on purpose: an anonymous write refused with 429 counts as a
 * strike for the client's address, and enough of them would block it
 * automatically. The file deletes
 * its limiter keys at the end, and checks the address was never blocked.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildTestApp, call, db, redis, registerAdmin, registerUser, startEmailStub, uniqueEmail, type EmailStub } from '@/test/integration-helpers.js';

let app: FastifyInstance;
let mail: EmailStub;

beforeAll(async () => {
  process.env.RATE_LIMIT_ENABLED = 'true';
  process.env.RATE_LIMIT_OVERRIDES = 'DEFAULT=5/1m,ADMIN_DEFAULT=2/1m';
  mail = await startEmailStub();
  app = await buildTestApp();
});

afterAll(async () => {
  const r = await redis();
  const keys = await r.keys('rl:*');
  if (keys.length > 0) await r.del(...keys);
  await app?.close();
  await mail?.close();
});

describe('rate limits on', () => {
  it('exempts a currently authorized admin after the anonymous quota is reached; a signed-in member does not use that quota up', async () => {
    const admin = await registerAdmin(app, 'quota-admin');
    const member = await registerUser(app, 'quota-member');
    const url = '/admin/stats';
    // ADMIN_DEFAULT=2/1m. The member's request counts against the member (a signed-in person has their own
    // allowance, libs/request-person.ts), not against the address, so only the third anonymous call is refused.
    const unauthorized = [
      await call(app, 'GET', url),
      await call(app, 'GET', url, { jar: member.jar }),
      await call(app, 'GET', url),
      await call(app, 'GET', url),
    ];
    expect(unauthorized.map((result) => result.status)).toEqual([401, 403, 401, 429]);
    for (let request = 0; request < 3; request++) {
      expect((await call(app, 'GET', url, { jar: admin.jar })).status).toBe(200);
    }
  });

  it('refreshes permanent blocks without a separate deletion of the active cache', async () => {
    const database = await db();
    const connection = await redis();
    const ip = '198.51.100.72';
    const { syncBlockedIpsToRedis } = await import('@libs/ip-block.js');
    await database.blockedIp.create({ data: { ip } });
    const separateDeletion = vi.spyOn(connection, 'del');
    try {
      await syncBlockedIpsToRedis();
      expect(await connection.sismember('blocked_ips', ip)).toBe(1);
      expect(separateDeletion).not.toHaveBeenCalledWith('blocked_ips');
    } finally {
      separateDeletion.mockRestore();
      await database.blockedIp.delete({ where: { ip } });
      await syncBlockedIpsToRedis();
    }
  });

  it('the 4th forgot-password email to one address within the hour → 429', async () => {
    const email = uniqueEmail('cap');
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await call(app, 'POST', '/auth/forgot-password', { payload: { email } })).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
  });

  it('probes are never limited (40 calls → all 200), while an ordinary route is (DEFAULT 5/min → the 6th is 429)', async () => {
    const probes = await Promise.all([...Array(40)].map((_, i) => call(app, 'GET', ['/live', '/health', '/ready'][i % 3])));
    expect(probes.filter((p) => p.status !== 200)).toHaveLength(0);
    const ordinary: number[] = [];
    for (let i = 0; i < 6; i++) ordinary.push((await call(app, 'GET', '/no-such-route')).status);
    expect(ordinary.slice(0, 5)).toEqual([404, 404, 404, 404, 404]);
    expect(ordinary[5]).toBe(429);
  });

  it('the test client was never automatically blocked', async () => {
    expect(await (await redis()).zscore('auto_blocked_ips', '127.0.0.1')).toBeNull();
  });
});
