import type { FastifyReply } from 'fastify';
import { env } from '@config/env.js';
import { parseDurationMs } from '@libs/duration.js';
import { logger } from '@libs/logger.js';
import { preventPrivateCaching } from '@libs/private-cache.js';

const isProduction = env.NODE_ENV === 'production';

/**
 * Production cookies are Secure, and browsers drop Secure cookies that arrive
 * over plain http: a login "works" and the user is still signed out. env.ts
 * warns at boot about an http CORS_ORIGIN; this catches the API itself being
 * reached over http (request.protocol follows X-Forwarded-Proto from our own
 * proxy, see trustProxy in app.ts). Logged once per process. localhost is
 * exempt: browsers accept Secure cookies there.
 */
let warnedPlainHttp = false;

function warnIfPlainHttp(reply: FastifyReply): void {
  if (!isProduction || warnedPlainHttp) return;
  const request = (reply as { request?: { protocol?: string; hostname?: string } }).request;
  if (request?.protocol !== 'http') return;
  if (['localhost', '127.0.0.1', '[::1]'].includes(request.hostname ?? '')) return;
  warnedPlainHttp = true;
  logger.warn(
    '[COOKIES] Login cookies are Secure but this API was reached over plain http: browsers drop them, ' +
      'so users cannot stay signed in. Serve the API over https.',
  );
}

/** Test hook: let the next plain-http login warn again. */
export function resetPlainHttpWarningForTests(): void {
  warnedPlainHttp = false;
}

/**
 * SameSite per cookie. Sibling subdomains (app.example.com + api.example.com)
 * are the SAME site, and that is the only split deployment the template
 * supports (auth_session must be shared through COOKIE_DOMAIN), so no cookie
 * ever needs SameSite=None (sent along with requests from any website).
 *  - Token cookies: Strict. Only the client's own same-site fetches to the API
 *    need them, and Strict keeps every other website's requests bare.
 *  - auth_session: Lax. It is only a "signed in" marker read by the Next.js
 *    proxy (client src/proxy.ts, formerly middleware); Lax lets a link from
 *    another site (an email, a search result) carry it, so signed-in users
 *    are not bounced to /login on arrival.
 */
const TOKEN_SAME_SITE = 'strict' as const;
const SESSION_SAME_SITE = 'lax' as const;

/**
 * Cookie scope rules:
 *  - access_token / refresh_token are bearer credentials and are HOST-ONLY (no
 *    Domain attribute): the browser sends them only to the API host that set
 *    them. Only the API ever reads them — the client calls the API directly
 *    with credentials — so sharing them with every sibling subdomain would
 *    only leak live logins to hosts that don't need them (a CNAME'd help desk,
 *    another app on the same domain, a compromised subdomain).
 *  - auth_session ("1", no secret) is the one cookie that must be visible to
 *    the client host's Next.js proxy and JavaScript, so it alone uses COOKIE_DOMAIN
 *    (e.g. ".example.com" covers app.example.com + api.example.com).
 */
const sessionIndicatorDomain = env.COOKIE_DOMAIN || undefined;

const ACCESS_TOKEN_MAX_AGE_MS = parseDurationMs(env.JWT_ACCESS_EXPIRY, 15 * 60 * 1000);
const REFRESH_TOKEN_MAX_AGE_MS = parseDurationMs(env.JWT_REFRESH_EXPIRY, 7 * 24 * 60 * 60 * 1000);

const ACCESS_TOKEN_PATH = '/';
const REFRESH_TOKEN_PATH = '/api/v1/auth';

/**
 * Older versions of this template scoped the token cookies to COOKIE_DOMAIN.
 * Browsers that still hold those would send two access_token cookies after an
 * upgrade (the old domain-wide one can win and break auth), so whenever we set
 * or clear tokens we also expire domain-wide copies on scopes that the API host
 * can serve. Configured previous domains cover changes to COOKIE_DOMAIN.
 */
function expireLegacyDomainTokenCookies(reply: FastifyReply): void {
  const host = reply.request.hostname.toLowerCase();
  const current = sessionIndicatorDomain?.toLowerCase().replace(/^\./, '');
  const domains = [...(sessionIndicatorDomain ? [sessionIndicatorDomain] : []), ...env.COOKIE_LEGACY_DOMAINS];
  const seen = new Set<string>();
  for (const domain of domains) {
    const normalized = domain.toLowerCase().replace(/^\./, '');
    if (seen.has(normalized) || (host !== normalized && !host.endsWith('.' + normalized))) continue;
    seen.add(normalized);
    const legacy = { httpOnly: true, secure: isProduction, sameSite: TOKEN_SAME_SITE, domain };
    reply.clearCookie('access_token', { ...legacy, path: ACCESS_TOKEN_PATH });
    reply.clearCookie('refresh_token', { ...legacy, path: REFRESH_TOKEN_PATH });
    if (normalized !== current) clearSessionMarker(reply, domain);
  }
}

function clearSessionMarker(reply: FastifyReply, domain?: string): void {
  reply.clearCookie('auth_session', { secure: isProduction, sameSite: SESSION_SAME_SITE, domain, path: '/' });
}

export function setAuthCookies(
  reply: FastifyReply,
  accessToken: string,
  refreshToken: string,
): void {
  preventPrivateCaching(reply);
  warnIfPlainHttp(reply);
  expireLegacyDomainTokenCookies(reply);

  reply.setCookie('access_token', accessToken, {
    httpOnly: true,
    secure: isProduction,
    sameSite: TOKEN_SAME_SITE,
    path: ACCESS_TOKEN_PATH,
    maxAge: Math.floor(ACCESS_TOKEN_MAX_AGE_MS / 1000), // setCookie expects seconds
  });

  reply.setCookie('refresh_token', refreshToken, {
    httpOnly: true,
    secure: isProduction,
    sameSite: TOKEN_SAME_SITE,
    path: REFRESH_TOKEN_PATH,
    maxAge: Math.floor(REFRESH_TOKEN_MAX_AGE_MS / 1000),
  });

  // Non-sensitive session indicator visible to the Next.js proxy and client JS.
  // Lets the proxy distinguish "never logged in" from "access token expired but session alive."
  if (sessionIndicatorDomain) clearSessionMarker(reply);
  reply.setCookie('auth_session', '1', {
    httpOnly: false,
    secure: isProduction,
    sameSite: SESSION_SAME_SITE,
    domain: sessionIndicatorDomain,
    path: '/',
    maxAge: Math.floor(REFRESH_TOKEN_MAX_AGE_MS / 1000),
  });
}

export function clearAuthCookies(reply: FastifyReply): void {
  preventPrivateCaching(reply);
  expireLegacyDomainTokenCookies(reply);

  reply.clearCookie('access_token', {
    httpOnly: true,
    secure: isProduction,
    sameSite: TOKEN_SAME_SITE,
    path: ACCESS_TOKEN_PATH,
  });

  reply.clearCookie('refresh_token', {
    httpOnly: true,
    secure: isProduction,
    sameSite: TOKEN_SAME_SITE,
    path: REFRESH_TOKEN_PATH,
  });

  clearSessionMarker(reply);
  if (sessionIndicatorDomain) clearSessionMarker(reply, sessionIndicatorDomain);
}
