import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { recordDiagnostic } from '../diagnostics.context.js';
import type { DiagnosticBucket } from '../diagnostics.collector.js';
import { registerDiagnostics } from '../diagnostics.service.js';

const store = vi.hoisted(() => ({ write: vi.fn<(rows: DiagnosticBucket[]) => Promise<void>>() }));
vi.mock('../diagnostics.repo.js', () => ({ persistDiagnosticBuckets: store.write }));

it('returns healthy replies while an unavailable store cannot hold shutdown open', async () => {
  const app = Fastify();
  registerDiagnostics(app);
  app.get('/warning', async () => {
    recordDiagnostic({ severity: 'warning', operation: 'fixture.retry', reason: 'DEPENDENCY_TIMEOUT' });
    return { ok: true };
  });
  store.write.mockImplementationOnce(() => new Promise<void>(() => {}));
  expect((await app.inject('/warning')).statusCode).toBe(200);
  expect(store.write).not.toHaveBeenCalled();

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      app.close(),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error('Shutdown blocked on the store')), 5_000);
      }),
    ]);
  } finally { clearTimeout(timeout); }
  expect(store.write).toHaveBeenCalledTimes(1);
});
