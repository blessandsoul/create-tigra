import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { env } from '@config/env.js';
import { startRecurringJob } from '@/jobs/schedule.js';
import { logger } from '@libs/logger.js';
import { MONITORING_PATHS } from '@libs/rate-limiting.js';
import { MetricCollector } from './metrics.collector.js';
import { persistMetricBuckets } from './metrics.repo.js';

const EXCLUDED = new Set([...MONITORING_PATHS, '/api/v1/metrics/web-vitals', '/api/v1/admin/metrics']);
let activeCollector: MetricCollector | undefined;

/** Time an explicitly named operation without changing its return or error
 * behavior. Names must describe code paths, never individual resources. */
export async function measureOperation<T>(name: string, run: () => T | Promise<T>): Promise<T> {
  const collector = activeCollector;
  if (!collector || !/^[a-z][a-z0-9._-]{0,79}$/.test(name)) return run();
  const start = performance.now();
  try {
    return await run();
  } finally {
    collector.record('operation', name, performance.now() - start);
  }
}

export function registerMetrics(app: FastifyInstance): MetricCollector | undefined {
  if (!env.METRICS_ENABLED) return undefined;
  const release = env.SOURCE_COMMIT?.trim();
  const collector = new MetricCollector(persistMetricBuckets, {
    release: release && /^[a-f0-9]{7,64}$/i.test(release) ? release.toLowerCase() : null,
  });
  activeCollector = collector;
  const starts = new WeakMap<FastifyRequest, number>();

  // Register at the root before route plugins so auth, validation and future
  // routes are covered. A socket abort/timeout without a reply is excluded.
  app.addHook('onRequest', async (request) => {
    if (request.method === 'OPTIONS' || EXCLUDED.has(request.routeOptions.url ?? '')) return;
    starts.set(request, performance.now());
  });
  app.addHook('onRequestAbort', async (request) => { starts.delete(request); });
  app.addHook('onTimeout', async (request) => { starts.delete(request); });
  app.addHook('onResponse', async (request) => {
    const start = starts.get(request);
    if (start === undefined) return;
    starts.delete(request);
    const route = request.is404 ? undefined : request.routeOptions.url;
    const label = route && route.length <= 191 ? route : '(unmatched)';
    collector.record('request', label, performance.now() - start, request.method);
  });

  const eventLoop = monitorEventLoopDelay({ resolution: 20 });
  eventLoop.enable();
  let cpu = process.cpuUsage();
  let sampledAt = performance.now();
  startRecurringJob(app, {
    name: 'metrics-flush',
    firstRunDelayMs: 5_000,
    intervalMs: 15_000,
    run: async () => {
      const now = performance.now();
      const spent = process.cpuUsage(cpu);
      cpu = process.cpuUsage();
      const memory = process.memoryUsage();
      collector.record('rss', 'process', memory.rss);
      collector.record('heap', 'process', memory.heapUsed);
      collector.record('cpu', 'process', (spent.user + spent.system) / (10 * (now - sampledAt)));
      // One mean-delay observation per sample period. This is not a histogram
      // of individual event-loop ticks, and the units here are milliseconds.
      collector.record('event-loop-delay', 'process', eventLoop.mean / 1_000_000);
      eventLoop.reset();
      sampledAt = now;
      await collector.flush();
    },
  });

  app.addHook('onClose', async () => {
    eventLoop.disable();
    if (activeCollector === collector) activeCollector = undefined;
    // The collector shares the app's shutdown budget with Redis and Prisma.
    // A stalled store must never keep the Fastify close hook waiting forever.
    const stop = new AbortController();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        collector.close(stop.signal),
        new Promise<never>((_resolve, reject) => {
          deadline = setTimeout(() => {
            stop.abort();
            reject(new Error('Metrics flush deadline'));
          }, 2_500);
        }),
      ]);
    } catch {
      logger.warn('[METRICS] Final batch could not be persisted before shutdown');
    } finally {
      clearTimeout(deadline);
      if (collector.droppedSamples) {
        logger.warn({ droppedSamples: collector.droppedSamples }, '[METRICS] Samples dropped at buffer limit');
      }
    }
  });
  return collector;
}
