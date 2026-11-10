import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildTestApp, call, db, registerAdmin, registerUser } from '@/test/integration-helpers.js';

const from = '2000-01-01T00:00:00Z';
const to = '2000-01-02T00:00:00Z';
const range = `/admin/metrics?from=${from}&to=${to}`;
let app: FastifyInstance;
let admin: Awaited<ReturnType<typeof registerAdmin>>;
let user: Awaited<ReturnType<typeof registerUser>>;

beforeAll(async () => {
  app = await buildTestApp();
  [admin, user] = await Promise.all([registerAdmin(app, 'metrics-admin'), registerUser(app, 'metrics-user')]);
});
afterAll(async () => { await app?.close(); });

describe('metrics trust boundaries', () => {
  it('only lets admins read stored metrics and validates their query', async () => {
    expect((await call(app, 'GET', range)).status).toBe(401);
    expect((await call(app, 'GET', range, { jar: user.jar })).status).toBe(403);
    expect((await call(app, 'GET', range, { jar: admin.jar })).body?.data).toEqual({ buckets: [], nextCursor: null });
    for (const query of ['from=2000-01-01&to=2000-01-02', `from=${to}&to=${from}`, `from=${from}&to=2000-02-01T00:00:00Z`, `from=${from}&to=${to}&limit=101`]) {
      expect((await call(app, 'GET', `/admin/metrics?${query}`, { jar: admin.jar })).code).toBe('VALIDATION_FAILED');
    }
  });

  it('pages ordered buckets across an inclusive start and exclusive end', async () => {
    const prisma = await db();
    await prisma.metricBucket.createMany({ data: [
      { id: 'a'.repeat(64), bucketStart: new Date(from), kind: 'request', label: '/fixture/:id', method: 'GET', unit: 'ms', count: 2, sum: 30, bounds: [25], histogram: [2, 0], release: null },
      { id: 'b'.repeat(64), bucketStart: new Date(from), kind: 'request', label: '/other', method: 'GET', unit: 'ms', count: 1, sum: 10, bounds: [25], histogram: [1, 0], release: null },
      { id: 'c'.repeat(64), bucketStart: new Date(to), kind: 'request', label: '/end', method: 'GET', unit: 'ms', count: 1, sum: 10, bounds: [25], histogram: [1, 0], release: null },
    ] });
    const first = await call(app, 'GET', `${range}&limit=1`, { jar: admin.jar });
    expect(first.status).toBe(200);
    expect(first.body?.data.buckets.map((row: { label: string }) => row.label)).toEqual(['/fixture/:id']);
    const second = await call(app, 'GET', `${range}&limit=1&cursor=${first.body?.data.nextCursor}`, { jar: admin.jar });
    expect(second.body?.data.buckets.map((row: { label: string }) => row.label)).toEqual(['/other']);
    expect(second.body?.data.nextCursor).toBeNull();
  });

  it('accepts bounded vitals without a session and rejects extra labels or oversized input', async () => {
    const endpoint = '/metrics/web-vitals';
    const payload = { page: 'home', samples: [{ kind: 'lcp', value: 124 }] };
    const headers = { origin: 'http://localhost:3000' };
    expect((await call(app, 'POST', endpoint, { headers, payload })).status).toBe(204);
    expect((await call(app, 'POST', endpoint, { payload })).status).toBe(403);
    expect((await call(app, 'POST', endpoint, { headers: { origin: 'https://other.example.test' }, payload })).status).toBe(403);
    expect((await call(app, 'POST', endpoint, { headers, payload: { ...payload, url: '/profile/123' } })).status).toBe(422);
    expect((await call(app, 'POST', endpoint, { headers, payload: { ...payload, page: 'arbitrary' } })).status).toBe(422);
    expect((await call(app, 'POST', endpoint, { headers, payload: { ...payload, samples: [{ kind: 'cls', value: -1 }] } })).status).toBe(422);
    expect((await call(app, 'POST', endpoint, { headers, payload: { ...payload, padding: 'x'.repeat(5000) } })).status).toBe(413);
  });

  it('persists one contribution per replica and retries immutable bucket IDs safely', async () => {
    const { persistMetricBuckets } = await import('../metrics.repo.js');
    const first = { id: 'd'.repeat(64), bucketStart: new Date(to), kind: 'operation' as const, label: 'fixture.retry', method: '', unit: 'ms', count: 2, sum: 30, bounds: [25], histogram: [2, 0], release: null };
    const second = { ...first, id: 'e'.repeat(64), count: 1, sum: 50, histogram: [0, 1] };
    await Promise.all([persistMetricBuckets([first]), persistMetricBuckets([second])]);
    await persistMetricBuckets([first]);
    const rows = await (await db()).metricBucket.findMany({ where: { label: 'fixture.retry' } });
    expect(rows).toHaveLength(2);
    expect(rows.reduce((count, row) => count + row.count, 0)).toBe(3);
    expect(rows.reduce((sum, row) => sum + row.sum, 0)).toBe(80);
  });

  it('collects new route templates and named operations through the root hook', async () => {
    const { buildApp } = await import('@/app.js');
    const { measureOperation } = await import('../metrics.service.js');
    const fixture = await buildApp();
    fixture.get('/api/v1/metrics-fixture/:id', async () => measureOperation('fixture.delay', async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { ok: true };
    }));
    try {
      expect((await call(fixture, 'GET', '/metrics-fixture/a?test=private')).status).toBe(200);
      expect((await call(fixture, 'GET', '/metrics-fixture/b')).status).toBe(200);
    } finally {
      await fixture.close();
    }
    const rows = await (await db()).metricBucket.findMany({
      where: { label: { in: ['/api/v1/metrics-fixture/:id', 'fixture.delay'] } },
    });
    expect(rows.map(({ kind, count }) => [kind, count]).sort()).toEqual([['operation', 2], ['request', 2]]);
    for (const row of rows) expect(row.sum).toBeGreaterThanOrEqual(40);
  });
});
