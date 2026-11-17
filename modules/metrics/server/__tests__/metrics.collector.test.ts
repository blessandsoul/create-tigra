import assert from 'node:assert/strict';
import { test } from 'vitest';
import { MetricCollector, type MetricBucket } from '../metrics.collector.js';

const start = Date.UTC(2026, 0, 1);
const windowMs = 300_000;

test('aggregates completed UTC windows with mergeable histogram counts and independent replicas', async () => {
  let now = start;
  const written = new Map<string, MetricBucket>();
  const writer = async (rows: MetricBucket[]): Promise<void> => {
    for (const row of rows) written.set(row.id, row);
  };
  const clock = (): number => now;
  const first = new MetricCollector(writer, { clock, release: 'abc1234' });
  const second = new MetricCollector(writer, { clock, release: null });
  first.record('request', '/api/v1/users/:id', 9, 'GET');
  first.record('request', '/api/v1/users/:id', 14, 'GET');
  first.record('request', '/api/v1/users/:id', 126, 'GET');
  second.record('request', '/api/v1/users/:id', 110, 'GET');
  await first.flush();
  assert.equal(written.size, 0);
  now += windowMs;
  await Promise.all([first.flush(), second.flush()]);
  const rows = [...written.values()];
  assert.equal(rows.length, 2);
  const a = rows.find((row) => row.release === 'abc1234')!;
  assert.equal(a.bucketStart.toISOString(), '2026-01-01T00:00:00.000Z');
  assert.equal(a.count, 3);
  assert.equal(a.sum, 149);
  assert.equal(a.histogram.reduce((sum, count) => sum + count, 0), 3);
  assert.equal(a.histogram[a.bounds.indexOf(10)], 1);
  assert.equal(a.histogram[a.bounds.indexOf(25)], 1);
  assert.equal(a.histogram[a.bounds.indexOf(250)], 1);
});

test('retries an uncertain write with the same identities and no double contribution', async () => {
  let now = start;
  const stored = new Map<string, MetricBucket>();
  const writes: string[][] = [];
  const collector = new MetricCollector(async (rows) => {
    writes.push(rows.map((row) => row.id));
    for (const row of rows) if (!stored.has(row.id)) stored.set(row.id, row);
    if (writes.length === 1) throw new Error('connection lost after commit');
  }, { clock: (): number => now, release: null });
  collector.record('operation', 'fixture.slow', 25);
  now += windowMs;
  await assert.rejects(collector.flush(), /connection lost/);
  await collector.flush();
  assert.deepEqual(writes[0], writes[1]);
  assert.equal(stored.size, 1);
  assert.equal([...stored.values()][0]?.count, 1);
});

test('bounds labels and pending windows during storage failure', async () => {
  let now = start;
  let recovered = false;
  const written: MetricBucket[] = [];
  const collector = new MetricCollector(async (rows) => {
    if (!recovered) throw new Error('offline');
    written.push(...rows);
  }, { clock: (): number => now, release: null, maxSeries: 2, maxPending: 1 });
  collector.record('operation', 'first', 10);
  collector.record('operation', 'second', 10);
  collector.record('operation', 'third', 10);
  for (let i = 0; i < 4; i++) {
    now += windowMs;
    collector.record('operation', 'first', 10);
    await assert.rejects(collector.flush(), /offline/);
  }
  recovered = true;
  await collector.close();
  assert.deepEqual(written.map((row) => row.label), ['first', 'second', 'first']);
  assert.ok(collector.droppedSamples >= 4);
});

test('stops draining future writes after the shutdown signal aborts', async () => {
  let now = start;
  let finish!: () => void;
  const firstWrite = new Promise<void>((resolve) => { finish = resolve; });
  const calls: MetricBucket[][] = [];
  const collector = new MetricCollector(async (rows) => {
    calls.push(rows);
    if (calls.length === 1) await firstWrite;
  }, { clock: (): number => now, release: null });
  collector.record('operation', 'first', 10);
  now += windowMs;
  void collector.flush();
  collector.record('operation', 'second', 10);
  const controller = new AbortController();
  const closing = collector.close(controller.signal);
  await Promise.resolve();
  controller.abort();
  finish();
  await closing;
  assert.equal(calls.length, 1);
});
