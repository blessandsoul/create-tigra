import { z } from 'zod';
import { METRICS, type MetricKind } from './metrics.collector.js';
import { METRICS_PAGE_GROUPS } from './metrics.pages.js';

const sevenDays = 7 * 24 * 60 * 60_000;
const dateTime = z.iso.datetime({ offset: true }).transform((value) => new Date(value))
  .pipe(z.date().min(new Date('1000-01-01T00:00:00Z')).max(new Date('9999-12-31T23:59:59.999Z')));
const metricKind = z.custom<MetricKind>(
  (value) => typeof value === 'string' && Object.hasOwn(METRICS, value),
  'Unknown metric kind',
);

// The cursor identifies a position, not a capability or a database query.
const cursorSchema = z.tuple([dateTime, z.string().regex(/^[a-f0-9]{64}$/)]);
const cursor = z.string().max(192).regex(/^[A-Za-z0-9_-]+$/).transform((value, ctx) => {
  let decoded: unknown;
  try { decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')); } catch { /* invalid cursor */ }
  const result = cursorSchema.safeParse(decoded);
  if (result.success) return result.data;
  ctx.addIssue({ code: 'custom', message: 'Invalid metrics cursor' });
  return z.NEVER;
});

export const metricsQuerySchema = z.strictObject({
  from: dateTime,
  to: dateTime,
  kind: metricKind.optional(),
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.number().int().min(1).max(100)).default(50),
  cursor: cursor.optional(),
}).superRefine(({ from, to, cursor }, ctx) => {
  // Zod can run refinements after a field check fails, with its original input.
  if (!(from instanceof Date) || !(to instanceof Date)) return;
  const range = to.getTime() - from.getTime();
  if (range <= 0 || range > sevenDays) {
    ctx.addIssue({ code: 'custom', path: ['to'], message: 'The interval must be positive and at most seven days' });
  }
  if (Array.isArray(cursor) && (cursor[0] < from || cursor[0] >= to)) {
    ctx.addIssue({ code: 'custom', path: ['cursor'], message: 'The cursor must be inside the requested interval' });
  }
});
export type MetricsQuery = z.output<typeof metricsQuerySchema>;

export const webVitalsSchema = z.strictObject({
  page: z.enum(METRICS_PAGE_GROUPS),
  samples: z.array(z.strictObject({
    kind: z.enum(['lcp', 'inp', 'cls']),
    value: z.number().finite().min(0).max(86_400_000),
  })).min(1).max(3),
}).superRefine(({ samples }, ctx) => {
  if (new Set(samples.map((sample) => sample.kind)).size !== samples.length) {
    ctx.addIssue({ code: 'custom', path: ['samples'], message: 'Send each vital at most once per batch' });
  }
  if (samples.some(({ kind, value }) => kind === 'cls' && value > 100)) {
    ctx.addIssue({ code: 'custom', path: ['samples'], message: 'CLS must not exceed 100' });
  }
});
export type WebVitalsInput = z.output<typeof webVitalsSchema>;
