import type { FastifyInstance } from 'fastify';
import { env } from '@config/env.js';
import { logger } from '@libs/logger.js';
import { DiagnosticCollector } from './diagnostics.collector.js';
import { bindDiagnostics } from './diagnostics.context.js';
import { persistDiagnosticBuckets } from './diagnostics.repo.js';

/** Run the writer outside request and job scopes. Its own failures are
 * operational logs only, which avoids feeding an outage back into the queue. */
export function registerDiagnostics(app: FastifyInstance): void {
  const commit = env.SOURCE_COMMIT?.trim();
  const collector = new DiagnosticCollector(persistDiagnosticBuckets, {
    release: commit && /^[a-f0-9]{7,64}$/i.test(commit) ? commit.toLowerCase() : null,
  });
  bindDiagnostics(app, collector);
  let failing = false;
  const timer = setInterval(() => {
    void collector.flush().then(() => { failing = false; }, () => {
      if (!failing) logger.warn('[DIAGNOSTICS] Storage unavailable. Pending contributions will be retried.');
      failing = true;
    });
  }, 15_000);
  timer.unref();

  app.addHook('onClose', async () => {
    clearInterval(timer);
    const stop = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        collector.close(stop.signal),
        new Promise<never>((_resolve, reject) => {
          // Leave time for the optional metrics flush and infrastructure cleanup.
          timeout = setTimeout(() => { stop.abort(); reject(new Error('Diagnostics flush deadline')); }, 2_000);
        }),
      ]);
    } catch {
      logger.warn('[DIAGNOSTICS] Pending contributions could not be flushed before shutdown');
    } finally {
      clearTimeout(timeout);
      if (collector.droppedSamples) logger.warn({ droppedSamples: collector.droppedSamples }, '[DIAGNOSTICS] Buffer limit reached');
    }
  });
}
