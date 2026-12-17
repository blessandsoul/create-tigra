import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyError, type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import type { Redis } from 'ioredis';
import { registerRateLimiting, registerNotFoundHandler } from '../rate-limiting.js';
import { TRUSTED_PROXY_RANGES } from '../client-ip.js';
import { recordRateLimitViolation } from '../ip-block.js';
import { isAppError } from '@shared/errors/AppError.js';
import { describeWait } from '@shared/errors/errors.js';
import { errorResponse } from '@shared/responses/successResponse.js';
import { DEFAULT_LIMIT } from '@config/rate-limit.config.js';

// Strikes are asserted, never stored: no Redis in unit tests.
vi.mock('../ip-block.js', () => ({ recordRateLimitViolation: vi.fn() }));

const VISITOR = '93.184.216.34';
const OTHER_VISITOR = '93.184.216.35';

/**
 * A bare Fastify wired exactly like app.ts (same trustProxy, the same rate-limit module and
 * an error handler that serializes AppErrors the same way), with the in-memory store.
 */
async function buildTestApp(redis?: Redis): Promise<FastifyInstance> {
  const app = Fastify({ trustProxy: TRUSTED_PROXY_RANGES });
  app.setErrorHandler((error: FastifyError, _request, reply) => {
    if (isAppError(error)) {
      return reply.status(error.statusCode).send(errorResponse(error.code, error.message, error.retryAfterSeconds));
    }
    return reply.status(500).send(errorResponse('INTERNAL_ERROR', error.message));
  });
  // Stand-in for registerGuardPerson (libs/request-person.ts, tested on its own with real sessions):
  // `Bearer person-*` is a signed-in person. app.ts registers the real one before the IP-block check.
  app.decorateRequest('guardPerson', null);
  app.addHook('onRequest', async (request) => {
    const named = /^Bearer (person-\S+)$/u.exec(request.headers.authorization ?? '')?.[1];
    request.guardPerson = named ? `user:${named}` : null;
  });
  await registerRateLimiting(app, redis ? { redis } : {});
  registerNotFoundHandler(app);
  app.get('/api/v1/live', { config: { rateLimit: false } }, async () => ({ ok: true }));
  app.get('/api/v1/plain-a', async () => ({ ok: true })); // no own limit → DEFAULT
  app.get('/api/v1/plain-b', async () => ({ ok: true }));
  app.get('/api/v1/own', { config: { rateLimit: { max: 2, timeWindow: 60_000 } } }, async () => ({ ok: true }));
  app.post('/api/v1/own-write', { config: { rateLimit: { max: 2, timeWindow: 60_000 } } }, async () => ({ ok: true }));
  app.get('/api/v1/auth/me', { config: { rateLimit: { max: 2, timeWindow: 60_000 } } }, async () => ({ ok: true }));
  app.post('/api/v1/auth/login', { config: { rateLimit: { max: 2, timeWindow: 60_000 } } }, async () => ({ ok: true }));
  app.get('/uploads/*', async (_request, reply) => reply.callNotFound()); // stands in for @fastify/static
  await app.ready();
  return app;
}

function hit(
  app: FastifyInstance,
  url: string,
  ip = VISITOR,
  method: 'GET' | 'POST' = 'GET',
  bearer?: string,
): Promise<LightMyRequestResponse> {
  return app.inject({ method, url, remoteAddress: ip, ...(bearer ? { headers: { authorization: `Bearer ${bearer}` } } : {}) });
}

async function hitTimes(app: FastifyInstance, url: string, times: number, ip = VISITOR): Promise<number[]> {
  const statuses: number[] = [];
  for (let i = 0; i < times; i++) statuses.push((await hit(app, url, ip)).statusCode);
  return statuses;
}

describe('rate limiting wiring (src/libs/rate-limiting.ts)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  it('ships the default limit of 200 per minute', () => {
    expect(DEFAULT_LIMIT).toEqual({ max: 200, timeWindow: 60_000 });
  });

  it('gives a route without its own limit DEFAULT_LIMIT: request 201 → 429 with retryAfterSeconds', async () => {
    const statuses = await hitTimes(app, '/api/v1/plain-a', 200);
    expect(statuses.every((s) => s === 200)).toBe(true);
    const over = await hit(app, '/api/v1/plain-a');
    expect(over.statusCode).toBe(429);
    const body = over.json();
    expect(body.error.code).toBe('RATE_LIMIT_EXCEEDED');
    expect(body.error.retryAfterSeconds).toBeGreaterThan(0);
    expect(body.error.message).toBe(`Too many requests. Try again in ${describeWait(body.error.retryAfterSeconds)}.`);
  });

  it('keeps a separate counter per route, and per visitor', async () => {
    await hitTimes(app, '/api/v1/plain-a', 201);
    expect((await hit(app, '/api/v1/plain-b')).statusCode).toBe(200); // another route
    expect((await hit(app, '/api/v1/plain-a', OTHER_VISITOR)).statusCode).toBe(200); // another visitor
  });

  it("uses a route's own limit instead of the default", async () => {
    expect(await hitTimes(app, '/api/v1/own', 3)).toEqual([200, 200, 429]);
  });

  it('answers unknown URLs with the error envelope and limits them under DEFAULT_LIMIT', async () => {
    const first = await hit(app, '/api/v1/nope');
    expect(first.statusCode).toBe(404);
    expect(first.json()).toEqual({ success: false, error: { code: 'NOT_FOUND', message: 'Route not found' } });
    await hitTimes(app, '/api/v1/also-nope', 199); // all unknown URLs share one counter
    const over = await hit(app, '/api/v1/third-nope');
    expect(over.statusCode).toBe(429);
    expect(over.json().error.code).toBe('RATE_LIMIT_EXCEEDED');
  });

  it('never limits health probes, static /uploads/* or a missing upload', async () => {
    expect((await hitTimes(app, '/api/v1/live', 500)).every((s) => s === 200)).toBe(true);
    expect((await hitTimes(app, '/uploads/users/1/avatar/missing.webp', 500)).every((s) => s === 404)).toBe(true);
  });

  it('records an auto-block strike, naming the route, for an anonymous over-limit write', async () => {
    for (let i = 0; i < 4; i++) await hit(app, '/api/v1/own-write', VISITOR, 'POST');
    expect(recordRateLimitViolation).toHaveBeenCalledTimes(2); // requests 3 and 4
    expect(recordRateLimitViolation).toHaveBeenCalledWith(VISITOR, { method: 'POST', route: '/api/v1/own-write' });
  });

  // Request guard rule 2 (Tornike 17 Dec 2026): reads are slowed down, never escalated to an IP ban.
  it('records no strike for anonymous over-limit reads', async () => {
    expect(await hitTimes(app, '/api/v1/own', 4)).toEqual([200, 200, 429, 429]);
    expect(recordRateLimitViolation).not.toHaveBeenCalled();
  });

  it('records no strike for over-limit requests on auth routes', async () => {
    for (let i = 0; i < 4; i++) await hit(app, '/api/v1/auth/login', VISITOR, 'POST');
    expect((await hit(app, '/api/v1/auth/login', VISITOR, 'POST')).statusCode).toBe(429);
    expect(recordRateLimitViolation).not.toHaveBeenCalled();
  });
});

// IPv6 /64 counting (18 Dec 2026): Cloudflare passes the visitor's full IPv6 address, and anyone with a /64 can send
// each request from a new address in it. Anonymous visitors are therefore counted by their /64.
describe('an IPv6 visitor is counted by their /64', () => {
  const CF_EDGE_V6 = '2400:cb00::1'; // a Cloudflare edge as the TCP peer: CF-Connecting-IP is believed
  let app: FastifyInstance;

  const viaCloudflare = async (visitor: string): Promise<number> => (await app.inject({
    method: 'POST', url: '/api/v1/own-write', remoteAddress: CF_EDGE_V6, headers: { 'cf-connecting-ip': visitor },
  })).statusCode;

  beforeEach(async () => {
    vi.clearAllMocks();
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  it('gives a new address of the same /64 no fresh allowance', async () => {
    expect(await viaCloudflare('2a01:4f8:1:2::1')).toBe(200);
    expect(await viaCloudflare('2a01:4f8:1:2::2')).toBe(200);
    expect(await viaCloudflare('2a01:4f8:1:2::3')).toBe(429);
    expect(recordRateLimitViolation).toHaveBeenCalledOnce();
  });

  it('keeps another /64 on its own allowance', async () => {
    await viaCloudflare('2a01:4f8:1:2::1');
    await viaCloudflare('2a01:4f8:1:2::2');
    expect(await viaCloudflare('2a01:4f8:1:3::1')).toBe(200);
  });
});

describe('rate limiting when Redis is down', () => {
  it('serves every request (fail open) instead of crashing', async () => {
    // A store whose every call fails, as a lost Redis connection does.
    const brokenRedis = {
      rateLimit: (...args: unknown[]) => (args.at(-1) as (err: Error) => void)(new Error('Connection is closed')),
    } as unknown as Redis;
    const app = await buildTestApp(brokenRedis);
    try {
      expect((await hitTimes(app, '/api/v1/own', 10)).every((s) => s === 200)).toBe(true);
    } finally {
      await app.close();
    }
  });
});

describe('describeWait', () => {
  it('words a wait for people, rounding minutes up', () => {
    expect(describeWait(1)).toBe('1 second');
    expect(describeWait(45)).toBe('45 seconds');
    expect(describeWait(60)).toBe('1 minute');
    expect(describeWait(61)).toBe('2 minutes');
    expect(describeWait(900)).toBe('15 minutes');
    expect(describeWait(0)).toBe('1 second');
  });
});

// Request guard rule 1 (Tornike 17 Dec 2026): XG's office (one shared address) was banned on the aiCHATS server because
// staff counted as one visitor. A signed-in person has their own allowance and never earns a ban strike; anonymous
// traffic is still counted by address.
describe('signed-in people are limited as people, not as their address', () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    vi.clearAllMocks();
    app = await buildTestApp();
  });
  afterEach(async () => { await app.close(); });

  const write = async (ip: string, bearer?: string): Promise<number> => (await hit(app, '/api/v1/own-write', ip, 'POST', bearer)).statusCode;

  it('slows a fast signed-in person down without earning a ban strike', async () => {
    expect([await write(VISITOR, 'person-a'), await write(VISITOR, 'person-a'), await write(VISITOR, 'person-a')]).toEqual([200, 200, 429]);
    expect(recordRateLimitViolation).not.toHaveBeenCalled();
  });

  it('gives two colleagues at one address their own allowance', async () => {
    await write(VISITOR, 'person-a');
    await write(VISITOR, 'person-a');
    expect(await write(VISITOR, 'person-a')).toBe(429);
    expect(await write(VISITOR, 'person-b')).toBe(200);
  });

  it('keeps one allowance for one person on two addresses', async () => {
    await write(VISITOR, 'person-a');
    await write(VISITOR, 'person-a');
    expect(await write(OTHER_VISITOR, 'person-a')).toBe(429);
  });

  it('treats a Bearer token that names nobody as anonymous (counted by address, strikes recorded)', async () => {
    await write(VISITOR, 'junk');
    await write(VISITOR, 'junk');
    expect(await write(VISITOR, 'junk')).toBe(429);
    expect(recordRateLimitViolation).toHaveBeenCalledOnce();
  });

  it('counts GET /auth/me per person (a whole office shared one count before)', async () => {
    await hit(app, '/api/v1/auth/me', VISITOR, 'GET', 'person-a');
    await hit(app, '/api/v1/auth/me', VISITOR, 'GET', 'person-a');
    expect((await hit(app, '/api/v1/auth/me', VISITOR, 'GET', 'person-a')).statusCode).toBe(429);
    expect((await hit(app, '/api/v1/auth/me', VISITOR, 'GET', 'person-b')).statusCode).toBe(200);
  });

  // Holding a session must never buy more password guesses: every write under /api/v1/auth/ counts per address.
  it("counts a signed-in caller's logins together with everyone else's at that address", async () => {
    await hit(app, '/api/v1/auth/login', VISITOR, 'POST', 'person-a');
    await hit(app, '/api/v1/auth/login', VISITOR, 'POST', 'person-b');
    expect((await hit(app, '/api/v1/auth/login', VISITOR, 'POST')).statusCode).toBe(429);
    expect((await hit(app, '/api/v1/auth/login', OTHER_VISITOR, 'POST', 'person-a')).statusCode).toBe(200);
    expect(recordRateLimitViolation).not.toHaveBeenCalled();
  });
});

// Security review of the request guard (17 Dec 2026): the router decodes the path (`%61uth` → `auth`) and accepts an
// absolute target (`http://host/api/v1/auth/login`), so a raw-URL check could miss a real sign-in route and give a
// signed-in caller a per-person login allowance. Sign-in routes are recognised by the route the router matched.
describe('sign-in routes are recognised by the matched route, not the raw URL', () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    vi.clearAllMocks();
    app = await buildTestApp();
  });
  afterEach(async () => { await app.close(); });

  it('counts an encoded sign-in path per address for a signed-in caller', async () => {
    await hit(app, '/api/v1/%61uth/login', VISITOR, 'POST', 'person-a');
    await hit(app, '/api/v1/%61uth/login', VISITOR, 'POST', 'person-a');
    expect((await hit(app, '/api/v1/auth/login', VISITOR, 'POST')).statusCode).toBe(429);
  });

  it('records no strike for an encoded sign-in path over its limit', async () => {
    for (let i = 0; i < 4; i++) await hit(app, '/api/v1/%61uth/login', VISITOR, 'POST');
    expect(recordRateLimitViolation).not.toHaveBeenCalled();
  });
});
