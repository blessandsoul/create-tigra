import type { FastifyInstance } from 'fastify';
import { RATE_LIMITS } from '@config/rate-limit.config.js';
import { successResponse } from '@shared/responses/successResponse.js';
import { DIAGNOSTICS_PATH } from './diagnostics.context.js';
import { readDiagnosticGroups } from './diagnostics.repo.js';
import { diagnosticsQuerySchema, type DiagnosticsQuery } from './diagnostics.schemas.js';

/** Register inside the existing authenticated ADMIN scope. */
export function registerAdminDiagnosticsRoute(app: FastifyInstance): void {
  app.get<{ Querystring: DiagnosticsQuery }>(DIAGNOSTICS_PATH, {
    schema: { querystring: diagnosticsQuerySchema },
    config: { rateLimit: RATE_LIMITS.ADMIN_DEFAULT },
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return successResponse('Diagnostic groups', await readDiagnosticGroups(request.query));
  });
}
