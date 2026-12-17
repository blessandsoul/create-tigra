import type { FastifyRequest } from 'fastify';

/**
 * Auth routes (login / register / refresh / ...) have their own per-route rate
 * limit and an account-lockout ladder. Their 429s must NOT feed the
 * cross-endpoint 1-hour IP auto-ban, or a user mistyping a password would lock
 * themselves out of the entire API (widget included). Their writes are also
 * always counted per address, even for a signed-in caller (rateLimitKey in
 * libs/rate-limiting.ts), so a session never buys more password guesses.
 *
 * Decided by the route the router MATCHED, not the raw URL (request guard
 * security review, 17 Dec 2026): the router decodes the path (`/api/v1/%61uth/login`
 * reaches the login route) and accepts an absolute target
 * (`http://host/api/v1/auth/login`), while the raw URL keeps neither form. A
 * raw-URL check let such a request reach the login route without being treated
 * as one. The raw path is used only when nothing matched (a 404).
 *
 * Exported for unit testing (auth-path.test.ts).
 */
export function isAuthPath(
  request: Pick<FastifyRequest, 'url'> & { routeOptions?: { url?: string } },
): boolean {
  const pathname = request.routeOptions?.url ?? request.url.split('?')[0];
  return pathname.startsWith('/api/v1/auth/');
}
