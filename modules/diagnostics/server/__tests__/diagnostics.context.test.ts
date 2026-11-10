import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { DiagnosticCollector, type DiagnosticBucket } from '../diagnostics.collector.js';
import { bindDiagnostics, captureJobFailure, captureRequestFailure, recordDiagnostic, withDiagnosticJob } from '../diagnostics.context.js';
import { diagnosticsQuerySchema } from '../diagnostics.schemas.js';

it('isolates requests and nested jobs and excludes the diagnostic read path', async () => {
  const rows: DiagnosticBucket[] = [];
  const app = Fastify();
  const collector = new DiagnosticCollector(async (batch) => { rows.push(...batch); }, { release: null });
  bindDiagnostics(app, collector);
  const shared = new Error('private dependency text');
  app.get('/feature/:id', async () => {
    recordDiagnostic({ severity: 'error', operation: 'feature.lookup', reason: 'DEPENDENCY_TIMEOUT', error: shared });
    captureRequestFailure(shared);
    return { ok: true };
  });
  app.get('/api/v1/admin/diagnostics', async () => {
    captureRequestFailure(shared);
    recordDiagnostic({ severity: 'warning', operation: 'read.failure', reason: 'DATABASE_UNAVAILABLE' });
    return { ok: true };
  });
  await app.register(async (child) => {
    await withDiagnosticJob(child, 'child-job', async () => {
      captureJobFailure(shared);
      captureJobFailure(shared);
    });
  });
  await Promise.all([app.inject('/feature/a'), app.inject('/feature/b'), app.inject('/api/v1/admin/diagnostics')]);
  await withDiagnosticJob(app, 'diagnostics-flush', async () => { captureJobFailure(shared); });
  await collector.close();
  await app.close();
  expect(rows.map(({ label, occurrences }) => [label, occurrences]).sort()).toEqual([
    ['child-job', 1], ['feature.lookup', 2],
  ]);
});

it('validates equivalent timestamps and rejects malformed or oversized inputs', () => {
  const query = { from: '2026-07-21T16:00:00+04:00', to: '2026-07-21T13:00:00Z' };
  const parsed = diagnosticsQuerySchema.parse(query);
  expect(parsed.from.toISOString()).toBe('2026-07-21T12:00:00.000Z');
  expect(parsed.limit).toBe(20);
  const cursor = Buffer.from(JSON.stringify([3, 'a'.repeat(64)])).toString('base64url');
  expect(diagnosticsQuerySchema.parse({ ...query, cursor }).cursor).toEqual([3, 'a'.repeat(64)]);
  for (const invalid of [
    { from: '2026-07-21T16:01:00+04:00' }, { from: '2026-07-21T12:00:00' },
    { to: '2026-07-21T11:00:00Z' }, { to: '2026-07-29T12:00:00Z' },
    { limit: '0' }, { limit: '1000' }, { severity: 'info' }, { groupId: 'unknown' },
    { cursor: '*'.repeat(200) }, { cursor: 'broken' }, { unknown: 'field' },
  ]) expect(diagnosticsQuerySchema.safeParse({ ...query, ...invalid }).success).toBe(false);
});
