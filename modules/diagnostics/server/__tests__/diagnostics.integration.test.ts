import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { buildTestApp, db, registerAdmin, registerUser } from '@/test/integration-helpers.js';

let app: FastifyInstance;
const base = '/api/v1/admin/diagnostics';
const from = '2026-07-20T12:00:00Z';
const to = '2026-07-20T13:00:00Z';
const url = `${base}?from=${from}&to=${to}`;

beforeAll(async () => { app = await buildTestApp(); });
afterAll(async () => { await app?.close(); });

it('allows only administrators to read stored diagnostics and validates bounded windows', async () => {
  const user = await registerUser(app, 'diagnostics-user');
  const admin = await registerAdmin(app, 'diagnostics-admin');

  expect((await app.inject(url)).statusCode).toBe(401);
  expect((await app.inject({ url, headers: { cookie: user.jar.header() } })).statusCode).toBe(403);
  const headers = { cookie: admin.jar.header() };
  const read = await app.inject({ url, headers });
  expect(read.statusCode).toBe(200);
  expect(read.headers['cache-control']).toBe('private, no-store');
  expect(read.json().data).toEqual({ groups: [], nextCursor: null });
  for (const query of [
    `from=invalid&to=${to}`,
    `from=2026-07-20T12:01:00Z&to=${to}`,
    `from=2026-07-20T12:00:00&to=${to}`,
    `from=${from}&to=2026-08-01T13:00:00Z`,
    `from=${from}&to=${to}&limit=101`,
    `from=${from}&to=${to}&cursor=broken`,
  ]) expect((await app.inject({ url: `${base}?${query}`, headers })).statusCode).toBe(422);
});

it('returns a safe retryable error when MySQL cancels an expensive diagnostic query', async () => {
  const { prisma } = await import('@libs/prisma.js');
  const admin = await registerAdmin(app, 'diagnostics-timeout');
  const query = vi.spyOn(prisma, '$queryRaw').mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('Fixture private detail', {
    code: 'P2010', clientVersion: 'fixture', meta: { code: '3024' },
  }));
  try {
    const read = await app.inject({ url, headers: { cookie: admin.jar.header() } });
    expect(query.mock.calls[0]?.[0].toString()).toContain('MAX_EXECUTION_TIME(1500)');
    expect(read.statusCode).toBe(503);
    expect(read.json().error.code).toBe('DIAGNOSTICS_QUERY_TIMEOUT');
    expect(read.body).not.toContain('Fixture private detail');
  } finally { query.mockRestore(); }
});

it('stores typed failures and jobs once and ignores expected errors and raw messages', async () => {
  const { buildApp } = await import('@/app.js');
  const { startRecurringJob } = await import('@/jobs/schedule.js');
  const { ServiceUnavailableError, NotFoundError } = await import('@shared/errors/errors.js');
  const { recordDiagnostic } = await import('../diagnostics.context.js');
  const fixture = await buildApp();
  const privateInput = 'fixture-user@example.test';
  const sharedError = new ServiceUnavailableError();
  fixture.get('/diagnostics-fixture/:id', async () => {
    recordDiagnostic({ severity: 'error', operation: 'fixture.lookup', reason: 'SERVICE_UNAVAILABLE', error: sharedError });
    throw sharedError;
  });
  fixture.get('/diagnostics-fixture-typed', async () => { throw new ServiceUnavailableError(); });
  fixture.get('/diagnostics-fixture-warning', async () => {
    recordDiagnostic({ severity: 'warning', operation: 'fixture.retry', reason: 'DEPENDENCY_TIMEOUT' });
    throw new NotFoundError();
  });
  let signal!: () => void;
  const ran = new Promise<void>((resolve) => { signal = resolve; });
  startRecurringJob(fixture, { name: 'diagnostics-fixture-job', firstRunDelayMs: 5, intervalMs: 600_000, run: async () => {
    signal();
    throw new Error(privateInput);
  } });
  try {
    expect((await fixture.inject('/diagnostics-fixture/a?private=one')).statusCode).toBe(503);
    expect((await fixture.inject('/diagnostics-fixture/b')).statusCode).toBe(503);
    expect((await fixture.inject('/diagnostics-fixture-typed')).statusCode).toBe(503);
    expect((await fixture.inject('/diagnostics-fixture-warning')).statusCode).toBe(404);
    await ran;
  } finally { await fixture.close(); }
  const rows = await (await db()).diagnosticBucket.findMany({ where: { label: { in: [
    'fixture.lookup', 'fixture.retry', 'diagnostics-fixture-job',
    'GET /diagnostics-fixture/:id', 'GET /diagnostics-fixture-typed', 'GET /diagnostics-fixture-warning',
  ] } } });
  expect(rows.map(({ label, occurrences, severity }) => [label, occurrences, severity]).sort()).toEqual([
    ['GET /diagnostics-fixture-typed', 1, 'error'], ['diagnostics-fixture-job', 1, 'error'],
    ['fixture.lookup', 2, 'error'], ['fixture.retry', 1, 'warning'],
  ]);
  expect(JSON.stringify(rows)).not.toContain(privateInput);
  expect(rows.find(({ label }) => label === 'diagnostics-fixture-job')?.message).toBe('Unexpected job failure');
});

it('returns stable pages and agrees with the indexed hourly top view', async () => {
  const prisma = await db();
  const start = new Date('2026-07-21T12:00:00Z');
  const end = new Date('2026-07-21T13:00:00Z');
  const { persistDiagnosticBuckets } = await import('../diagnostics.repo.js');
  const fixtures = Array.from({ length: 12 }, (_, i) => ({
    id: (i + 40).toString(16).padStart(64, '0'), groupId: i.toString(16).padStart(64, '0'),
    hourStart: start, bucketStart: start, firstSeen: start, lastSeen: start,
    label: `fixture-${i}`, source: 'job' as const, severity: 'error' as const, code: null,
    occurrences: i < 2 ? 5 : 1, message: 'Unexpected job failure', frames: [], release: null,
  }));
  const newer = { ...fixtures[0], id: 'a'.repeat(64), lastSeen: new Date(+start + 50), occurrences: 3, release: 'abcdef0' };
  const boundary = { ...fixtures[0], id: 'b'.repeat(64), bucketStart: end, hourStart: end, firstSeen: end, lastSeen: end };
  await Promise.all([persistDiagnosticBuckets([...fixtures, boundary]), persistDiagnosticBuckets([newer])]);
  await persistDiagnosticBuckets([newer]);
  const admin = await registerAdmin(app, 'diagnostics-page');
  const headers = { cookie: admin.jar.header() };
  const query = new URLSearchParams({ from: '2026-07-21T16:00:00+04:00', to: end.toISOString(), severity: 'error', limit: '10' });
  const first = (await app.inject({ url: `${base}?${query}`, headers })).json().data;
  expect(first.groups.map(({ count }: { count: number }) => count)).toEqual([8, 5, 1, 1, 1, 1, 1, 1, 1, 1]);
  expect(first.groups[0]).toMatchObject({ groupId: fixtures[0].groupId, rank: 1, release: 'abcdef0' });
  query.set('cursor', first.nextCursor);
  const second = (await app.inject({ url: `${base}?${query}`, headers })).json().data;
  expect(second.groups.map(({ rank }: { rank: number }) => rank)).toEqual([11, 12]);
  expect(second.nextCursor).toBeNull();
  const rows = await prisma.$queryRaw<{ group_id: string; occurrence_count: bigint }[]>`
    SELECT group_id, occurrence_count FROM diagnostic_hourly_top
    WHERE hour_start = ${start} AND severity = 'error' ORDER BY group_rank`;
  expect(rows.map(({ group_id, occurrence_count }) => [group_id, Number(occurrence_count)]))
    .toEqual(first.groups.map(({ groupId, count }: { groupId: string; count: number }) => [groupId, count]));
});
