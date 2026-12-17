import type { FastifyRequest } from 'fastify';

/**
 * Read-only (non-mutating) HTTP methods: GET, HEAD, OPTIONS.
 *
 * Why this exists (request guard rule 2, Tornike 17 Dec 2026; same helper as the aiCHATS server):
 * every rate-limit refusal used to count as an IP ban strike, reads included. Pages poll and refetch, an office
 * shares one address, so ordinary reading could add up to a one-hour ban of the whole API for that office.
 *
 * Reads are still rate-limited (429), so backpressure stays. What they must never do is ESCALATE to the cross-route
 * IP ban. The surface that deserves the ban is the mutating one (POST / PATCH / PUT / DELETE) from anonymous callers;
 * sign-in routes have their own per-route limit and lockout ladder and are exempted separately (`isAuthPath`).
 * HEAD and OPTIONS are non-mutating too (HEAD = GET without a body, OPTIONS = CORS preflight).
 *
 * Used by app.ts `onExceeded` to skip recording a strike. Exported for unit testing (read-only-method.test.ts).
 */
export function isReadOnlyMethod(request: Pick<FastifyRequest, 'method'>): boolean {
  return request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS';
}
