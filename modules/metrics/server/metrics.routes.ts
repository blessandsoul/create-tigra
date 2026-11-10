import type { FastifyInstance } from 'fastify';
import { env } from '@config/env.js';
import { RATE_LIMITS } from '@config/rate-limit.config.js';
import { isOriginAllowed } from '@libs/origin-check.js';
import { ForbiddenError } from '@shared/errors/errors.js';
import { successResponse } from '@shared/responses/successResponse.js';
import type { MetricCollector } from './metrics.collector.js';
import { readMetricBuckets } from './metrics.repo.js';
import { metricsQuerySchema, webVitalsSchema, type MetricsQuery, type WebVitalsInput } from './metrics.schemas.js';

const origins = new Set(env.CORS_ORIGINS);

export async function webVitalsRoutes(app: FastifyInstance, options: { collector?: MetricCollector }): Promise<void> {
  app.post<{ Body: WebVitalsInput }>('/metrics/web-vitals', {
    schema: { body: webVitalsSchema },
    bodyLimit: 2048,
    config: {
      // A busy shared IP may hit this endpoint's limit. It must not earn
      // IP-wide auto-block strikes from best-effort telemetry.
      rateLimit: { ...RATE_LIMITS.METRICS_INGESTION, onExceeded: () => {} },
    },
    onRequest: async (request) => {
      const origin = request.headers.origin;
      if (!origin || origin === 'null' || !isOriginAllowed(origin, request.headers.host, origins, env.NODE_ENV === 'development')) {
        throw new ForbiddenError('Origin not allowed', 'ORIGIN_NOT_ALLOWED');
      }
    },
  }, async (request, reply) => {
    for (const { kind, value } of request.body.samples) {
      options.collector?.record(kind, request.body.page, value);
    }
    return reply.code(204).send();
  });
}

/** Mount inside adminRoutes, whose authentication and role hooks guard this
 * read even when the collector is disabled. */
export function registerAdminMetricsRoute(app: FastifyInstance): void {
  app.get<{ Querystring: MetricsQuery }>('/admin/metrics', {
    schema: { querystring: metricsQuerySchema },
    config: { rateLimit: RATE_LIMITS.ADMIN_DEFAULT },
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return successResponse('Metric buckets', await readMetricBuckets(request.query));
  });
}
