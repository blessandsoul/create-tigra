import type { FastifyInstance, FastifyRequest } from 'fastify';

import type { JwtPayload } from '@shared/types/index.js';

/*
 * The request guard's "who is this" (request guard fix, 17 Dec 2026).
 *
 * The guard (rate limits + automatic IP bans, libs/rate-limiting.ts and app.ts) runs before authentication. It used to
 * know only the internet address, so an office (several staff, one address) counted as one visitor: on a server built
 * on this template, one person opening many records fast used up everyone's allowance, the refusals counted as abuse,
 * and the whole office was banned for an hour. With a person named here:
 *   - a signed-in person is rate-limited as that person (`person:<key>` bucket), not as their office;
 *   - a signed-in person never earns ban strikes;
 *   - an automatic ban never stops a signed-in person (a manual, permanent block still does).
 *
 * What must stay true:
 *   - Only the app's own valid session names a person: the access token's signature and expiry (app.jwt.verify) and a
 *     named login session (`sessionId`). Everything else is anonymous (null).
 *   - No database work and no throwing: this runs on every request at the door. A signed-out session can still be named
 *     until its access token expires; that only gives it its own allowance, as it had while live.
 *   - It never grants access. Each route's own `authenticate` still decides (it also checks the session is live).
 */

declare module 'fastify' {
  interface FastifyRequest {
    /** Who the request guard counts this request as; null = anonymous (counted by internet address). */
    guardPerson: string | null;
  }
}

/** The login cookie (libs/cookies.ts sets it; app.ts gives the same name to @fastify/jwt). */
const ACCESS_COOKIE = 'access_token';

/** `user:<userId>` for a valid session token, else null. */
function sessionPerson(request: FastifyRequest, token: string): string | null {
  try {
    const payload = request.server.jwt.verify<JwtPayload>(token);
    const named = typeof payload?.userId === 'string' && payload.userId.length > 0
      && typeof payload.sessionId === 'string' && payload.sessionId.length > 0;
    return named ? `user:${payload.userId}` : null;
  } catch {
    return null;
  }
}

/**
 * Names the person behind a request for the guard. An `Authorization` header is judged alone, as @fastify/jwt does (it
 * never falls back to the cookie when the header is present); otherwise the session cookie.
 */
export function resolveGuardPerson(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (typeof header === 'string' && header.length > 0) {
    const bearer = /^Bearer\s+(\S+)$/iu.exec(header.trim())?.[1];
    return bearer ? sessionPerson(request, bearer) : null;
  }
  const cookie = request.cookies?.[ACCESS_COOKIE];
  return cookie ? sessionPerson(request, cookie) : null;
}

/**
 * Sets `request.guardPerson` on every request in an application-level onRequest hook. Register it in app.ts AFTER the
 * cookie and JWT plugins (the cookie must already be parsed) and BEFORE the IP-block check; the route-level rate-limit
 * hooks always run after application hooks, so they see it too.
 */
export function registerGuardPerson(app: FastifyInstance): void {
  app.decorateRequest('guardPerson', null);
  app.addHook('onRequest', async (request) => {
    request.guardPerson = resolveGuardPerson(request);
  });
}
