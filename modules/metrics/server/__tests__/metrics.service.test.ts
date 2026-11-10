import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MetricBucket } from '../metrics.collector.js';
import { measureOperation, registerMetrics } from '../metrics.service.js';

const state = vi.hoisted(() => ({
  enabled: true,
  release: ' ABCDEF12 ' as string | undefined,
  persist: vi.fn<(rows: MetricBucket[]) => Promise<void>>(),
}));
vi.mock('@config/env.js', async (original) => ({
  env: {
    ...(await original<{ env: object }>()).env,
    get METRICS_ENABLED(): boolean { return state.enabled; },
    get SOURCE_COMMIT(): string | undefined { return state.release; },
  },
}));
vi.mock('../metrics.repo.js', () => ({ persistMetricBuckets: state.persist }));

beforeEach(() => {
  state.enabled = true;
  state.release = ' ABCDEF12 ';
  state.persist.mockReset().mockResolvedValue(undefined);
});
afterEach(() => { vi.useRealTimers(); });

it('measures future route templates and operations without leaking request paths', async () => {
  const app = Fastify();
  registerMetrics(app);
  app.get('/feature/:id', async () => measureOperation('feature.load', () => ({ ok: true })));
  app.get('/api/v1/live', async () => ({ ok: true }));
  app.options('/feature/:id', async () => ({}));
  try {
    await app.inject('/feature/one?token=fixture');
    await app.inject('/feature/two');
    await app.inject('/private-missing/a');
    await app.inject('/private-missing/b');
    await app.inject('/api/v1/live');
    await app.inject({ url: '/feature/a', method: 'OPTIONS' });
    await expect(measureOperation('feature.failure', () => { throw new Error('fixture failure'); })).rejects.toThrow('fixture failure');
    await expect(measureOperation('invalid/label', () => 'ok')).resolves.toBe('ok');
  } finally {
    await app.close();
  }
  const buckets = state.persist.mock.calls.flatMap(([rows]) => rows);
  expect(buckets.map(({ label, count, release }) => ({ label, count, release }))).toEqual([
    { label: 'feature.load', count: 2, release: 'abcdef12' },
    { label: '/feature/:id', count: 2, release: 'abcdef12' },
    { label: '(unmatched)', count: 2, release: 'abcdef12' },
    { label: 'feature.failure', count: 1, release: 'abcdef12' },
  ]);
  await expect(measureOperation('after.shutdown', () => 42)).resolves.toBe(42);
});

it('samples the runtime periodically and skips the collector when paused', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  state.release = undefined;
  const app = Fastify();
  registerMetrics(app);
  await vi.advanceTimersByTimeAsync(5_000);
  await app.close();
  const buckets = state.persist.mock.calls.flatMap(([rows]) => rows);
  expect(buckets).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'rss', release: null, count: 1, unit: 'bytes' }),
    expect.objectContaining({ kind: 'heap', release: null, count: 1, unit: 'bytes' }),
  ]));
  state.persist.mockClear();
  state.enabled = false;
  const paused = Fastify();
  expect(registerMetrics(paused)).toBeUndefined();
  await paused.close();
  expect(state.persist).not.toHaveBeenCalled();
});

it('bounds Fastify shutdown even if persistence never settles', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  state.persist.mockImplementation(() => new Promise<void>(() => {}));
  const app = Fastify();
  const collector = registerMetrics(app)!;
  collector.record('operation', 'fixture.pending', 25);
  const closing = app.close();
  await vi.advanceTimersByTimeAsync(2_600);
  await expect(closing).resolves.toBeUndefined();
});
