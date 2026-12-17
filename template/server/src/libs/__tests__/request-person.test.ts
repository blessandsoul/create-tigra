import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import jwt from '@fastify/jwt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerGuardPerson } from '../request-person.js';

/*
 * The request guard's "who is this" (request guard fix, 17 Dec 2026). On a server built on this template, an office's
 * whole staff (one shared address) was banned for 49 minutes because the guard only saw addresses. Before
 * authentication, `registerGuardPerson` names the person from a REAL check of the app's own session token (signature,
 * expiry, a named login session), so limits count per person and an automatic ban never stops them. It never throws
 * and grants nothing: each route's `authenticate` still decides. Everything it cannot vouch for is anonymous.
 *
 * Real Fastify with the same cookie and JWT setup as app.ts (cookie `access_token`, HS256).
 */
const SECRET = 'request-person-test-secret-'.repeat(2);
const SESSION = '44444444-4444-4444-8444-444444444444';

let app: FastifyInstance;
let other: FastifyInstance;

beforeAll(async () => {
  app = Fastify();
  await app.register(cookie);
  await app.register(jwt, { secret: SECRET, cookie: { cookieName: 'access_token', signed: false } });
  registerGuardPerson(app);
  app.get('/api/v1/whoami', async (request) => ({ person: request.guardPerson }));
  await app.ready();
  // Signs with a different secret: a forged session.
  other = Fastify();
  await other.register(jwt, { secret: 'some-other-secret-'.repeat(3) });
  await other.ready();
}, 30_000);
afterAll(async () => { await app?.close(); await other?.close(); });

type Sign = (payload: object) => string;
const sign = (claims: Record<string, unknown> = {}): string =>
  (app.jwt.sign as unknown as Sign)({ userId: 'user-1', role: 'USER', sessionId: SESSION, ...claims });

async function personFor(headers: Record<string, string>): Promise<string | null> {
  const response = await app.inject({ method: 'GET', url: '/api/v1/whoami', headers });
  expect(response.statusCode).toBe(200);
  return (response.json() as { person: string | null }).person;
}

describe('registerGuardPerson: who is behind a request, for the guard', () => {
  it('names the person behind the session cookie', async () => {
    expect(await personFor({ cookie: `access_token=${sign()}` })).toBe('user:user-1');
  });

  it('names the person behind a session sent as a Bearer token', async () => {
    expect(await personFor({ authorization: `Bearer ${sign()}` })).toBe('user:user-1');
  });

  it('names nobody for a token that names no login session', async () => {
    expect(await personFor({ cookie: `access_token=${sign({ sessionId: undefined })}` })).toBeNull();
  });

  it('names nobody for an expired session', async () => {
    expect(await personFor({ cookie: `access_token=${sign({ exp: Math.floor(Date.now() / 1000) - 60 })}` })).toBeNull();
  });

  it('names nobody for a forged session', async () => {
    const forged = (other.jwt.sign as unknown as Sign)({ userId: 'user-1', role: 'USER', sessionId: SESSION });
    expect(await personFor({ cookie: `access_token=${forged}` })).toBeNull();
  });

  it('judges a Bearer token alone: a bad one is anonymous even next to a good cookie', async () => {
    expect(await personFor({ authorization: 'Bearer not-a-session', cookie: `access_token=${sign()}` })).toBeNull();
  });

  it('names nobody without any credential', async () => {
    expect(await personFor({})).toBeNull();
  });
});
