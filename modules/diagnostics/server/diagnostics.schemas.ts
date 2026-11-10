import { z } from 'zod';
import { DIAGNOSTIC_WINDOW_MS } from './diagnostics.collector.js';

const maxRange = 7 * 24 * 60 * 60_000;
const groupId = z.string().regex(/^[a-f0-9]{64}$/);
const boundary = z.iso.datetime({ offset: true }).transform((value) => new Date(value))
  .pipe(z.date().min(new Date('1000-01-01T00:00:00Z')).max(new Date('9999-12-31T23:59:59.999Z')))
  .refine((date) => +date % DIAGNOSTIC_WINDOW_MS === 0, 'Use five-minute boundaries');
const position = z.tuple([z.number().int().positive(), groupId]);
const cursor = z.string().max(160).regex(/^[a-zA-Z0-9_-]+$/).transform((value, ctx) => {
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')); } catch { /* invalid cursor */ }
  const result = position.safeParse(parsed);
  if (result.success) return result.data;
  ctx.addIssue({ code: 'custom', message: 'Invalid diagnostics cursor' });
  return z.NEVER;
});

export const diagnosticsQuerySchema = z.strictObject({
  from: boundary,
  to: boundary,
  severity: z.enum(['error', 'warning']).optional(),
  groupId: groupId.optional(),
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.number().int().min(1).max(100)).default(20),
  cursor: cursor.optional(),
}).superRefine(({ from, to }, ctx) => {
  if (!(from instanceof Date) || !(to instanceof Date)) return;
  if (+to - +from <= 0 || +to - +from > maxRange) {
    ctx.addIssue({ code: 'custom', path: ['to'], message: 'The interval must be positive and at most seven days' });
  }
});

export type DiagnosticsQuery = z.output<typeof diagnosticsQuerySchema>;
