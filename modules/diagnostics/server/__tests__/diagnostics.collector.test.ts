import { expect, it } from 'vitest';
import { DiagnosticCollector, type DiagnosticBucket } from '../diagnostics.collector.js';
import { diagnosticSample } from '../diagnostics.sample.js';

const start = Date.UTC(2026, 6, 20, 12);
const context = { severity: 'error', source: 'request', label: 'GET /fixture/:id' } as const;

function failedLookup(text: string): Error {
  return Object.assign(new Error(text), { code: 'ETIMEDOUT' });
}

it('keeps safe diagnostic messages and application frames while ignoring variable error text', () => {
  const secret = 'fixture-customer@example.test https://private.example/?token=fake';
  const first = diagnosticSample(context, failedLookup(secret));
  const second = diagnosticSample(context, failedLookup('other private input'));
  expect(first.groupId).toBe(second.groupId);
  expect(first.message).toBe('A dependency operation timed out');
  expect(first.frames[0].file).toBe('src/modules/diagnostics/__tests__/diagnostics.collector.test.ts');
  expect(JSON.stringify(first)).not.toContain(secret);
  const unknown = diagnosticSample(context, new Error(`raw message ${secret}`));
  expect(unknown.message).toBe('Unexpected request failure');
  expect(JSON.stringify(unknown)).not.toContain(secret);
  expect(unknown.groupId).not.toBe(first.groupId);
});

it('retries the same sealed contribution and keeps replicas and time windows independent', async () => {
  let now = start;
  const stored = new Map<string, DiagnosticBucket>();
  let disconnectAfterCommit = true;
  const write = async (rows: DiagnosticBucket[]): Promise<void> => {
    for (const row of rows) if (!stored.has(row.id)) stored.set(row.id, row);
    if (disconnectAfterCommit) {
      disconnectAfterCommit = false;
      throw new Error('connection closed after commit');
    }
  };
  const first = new DiagnosticCollector(write, { clock: (): number => now, release: 'abcdef0' });
  const replica = new DiagnosticCollector(write, { clock: (): number => now, release: null });
  const sample = diagnosticSample(context, failedLookup('fixture'));
  first.record(sample);
  now += 100;
  first.record(sample);
  await expect(first.flush()).rejects.toThrow('after commit');
  replica.record(sample);
  await Promise.all([first.flush(), replica.flush()]);
  expect(stored.size).toBe(2);
  expect([...stored.values()].map(({ occurrences }) => occurrences).sort()).toEqual([1, 2]);
  const row = [...stored.values()].find(({ release }) => release === 'abcdef0');
  expect(row).toMatchObject({ firstSeen: new Date(start), lastSeen: new Date(start + 100), hourStart: new Date(start) });
  now += 300_000;
  first.record(sample);
  await first.close();
  expect([...stored.values()].map(({ bucketStart }) => +bucketStart).sort()).toEqual([start, start, start + 300_000]);
});

it('caps outage buffering while preserving queued contributions', async () => {
  let failing = true;
  const counts: number[] = [];
  const collector = new DiagnosticCollector(async (rows) => {
    if (failing) throw new Error('offline');
    counts.push(...rows.map(({ occurrences }) => occurrences));
  }, { clock: (): number => start, release: null, maxPending: 1, maxSeries: 1 });
  const sample = diagnosticSample(context, failedLookup('fixture'));
  collector.record(sample);
  await expect(collector.flush()).rejects.toThrow('offline');
  for (let i = 0; i < 30; i++) collector.record(sample);
  await expect(collector.flush()).rejects.toThrow('offline');
  failing = false;
  await collector.close();
  expect(counts).toEqual([1]);
  expect(collector.droppedSamples).toBe(30);
});
