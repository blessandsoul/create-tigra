import { describe, expect, it } from 'vitest';
import { metricsQuerySchema, webVitalsSchema } from '../metrics.schemas.js';

describe('metrics query', () => {
  const from = '2026-11-10T04:00:00+04:00';
  const to = '2026-11-17T00:00:00Z';

  it('normalizes offset timestamps at the inclusive seven-day limit', () => {
    const query = metricsQuerySchema.parse({ from, to });
    expect(query.from.toISOString()).toBe('2026-11-10T00:00:00.000Z');
    expect(query.to.toISOString()).toBe('2026-11-17T00:00:00.000Z');
    expect(query.limit).toBe(50);
  });

  it.each([
    { from: '2026-11-10' },
    { from: '0001-01-01T00:00:00Z' },
    { to: '2026-11-17T00:00:00.001Z' },
    { cursor: 'bad' },
    { cursor: Buffer.from(JSON.stringify([to, 'a'.repeat(64)])).toString('base64url') },
    { kind: 'constructor' },
    { limit: '101' },
  ])('rejects invalid query fields %j without throwing', (change) => {
    expect(metricsQuerySchema.safeParse({ from, to, ...change }).success).toBe(false);
  });
});

describe('browser metric batch', () => {
  it('rejects repeated metric kinds, arbitrary dimensions and unreasonable CLS', () => {
    const sample = { kind: 'cls', value: 0.2 };
    expect(webVitalsSchema.safeParse({ page: 'home', samples: [sample] }).success).toBe(true);
    expect(webVitalsSchema.safeParse({ page: 'home', samples: [sample, sample] }).success).toBe(false);
    expect(webVitalsSchema.safeParse({ page: 'home', samples: [{ ...sample, value: 101 }] }).success).toBe(false);
    expect(webVitalsSchema.safeParse({ page: '/users/42', samples: [sample] }).success).toBe(false);
  });
});
