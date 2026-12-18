import { describe, expect, it } from 'vitest';
import { askHealth, deriveStatus, HEALTH_RECHECK_MS, type Probe } from '../welcome-status';

/*
 * What the welcome page's status card says for each answer of the API's public health routes
 * (server/src/libs/health-routes.ts): /live (the API process), /ready (the database), /health (overall).
 * The public /health names no failing part on purpose, so "degraded" is shown as a warning that is usually Redis,
 * never as a claim that Redis is down.
 */
const pending: Probe = { state: 'pending' };
const answer = (httpStatus: number | null, data: unknown, ms = 40): Probe => ({ state: 'done', httpStatus, data, ms });
const live = answer(200, { alive: true }, 38);
const ready = answer(200, { ready: true }, 64);
const healthy = answer(200, { status: 'healthy' }, 71);

describe('deriveStatus', () => {
  it('says everything is connected when all three answer well, with each response time', () => {
    const s = deriveStatus({ live, ready, health: healthy });
    expect(s.rows.map((r) => [r.key, r.kind, r.kind === 'ok' ? r.ms : null])).toEqual([
      ['web', 'ok', null], ['api', 'ok', 38], ['database', 'ok', 64], ['redis', 'ok', 71],
    ]);
    expect(s.summary).toBe('Everything is connected');
  });

  it('shows every row as checking while the answers are on their way', () => {
    const s = deriveStatus({ live: pending, ready: pending, health: pending });
    expect(s.rows.slice(1).map((r) => r.kind)).toEqual(['checking', 'checking', 'checking']);
    expect(s.summary).toBe('Checking your project');
  });

  it('shows a degraded health answer as a warning that usually means Redis, never as "Redis is down"', () => {
    const s = deriveStatus({ live, ready, health: answer(200, { status: 'degraded' }) });
    const redis = s.rows.find((r) => r.key === 'redis')!;
    expect(redis).toMatchObject({ kind: 'warn', label: 'Degraded' });
    expect(redis.kind === 'warn' && redis.fix).toMatch(/Usually Redis is not running/);
    expect(redis.kind === 'warn' && redis.fix).toMatch(/npm run docker:up/);
    expect(s.summary).toBe('1 of 4 parts needs attention');
  });

  it('marks the database when /ready answers 503, and leaves the overall check to it', () => {
    const s = deriveStatus({ live, ready: answer(503, { ready: false }), health: answer(503, { status: 'unhealthy' }) });
    expect(s.rows.find((r) => r.key === 'database')).toMatchObject({ kind: 'down', label: 'Not connected' });
    expect(s.rows.find((r) => r.key === 'redis')).toMatchObject({ kind: 'skipped', label: 'Waiting for the database' });
    expect(s.summary).toBe('1 of 4 parts needs attention');
  });

  it('when the API does not answer, marks it and checks nothing behind it', () => {
    const s = deriveStatus({ live: answer(null, undefined), ready: answer(null, undefined), health: answer(null, undefined) });
    const api = s.rows.find((r) => r.key === 'api')!;
    expect(api).toMatchObject({ kind: 'down', label: 'Not answering' });
    expect(api.kind === 'down' && api.fix).toMatch(/npm run dev/);
    expect(s.rows.filter((r) => r.kind === 'skipped').map((r) => r.key)).toEqual(['database', 'redis']);
    expect(s.summary).toBe('1 of 4 parts needs attention');
  });

  it('treats an unexpected answer from /live (wrong shape) as the API not answering', () => {
    const s = deriveStatus({ live: answer(200, { hello: 'world' }), ready, health: healthy });
    expect(s.rows.find((r) => r.key === 'api')).toMatchObject({ kind: 'down' });
  });

  it('counts a warning and a failure together', () => {
    const s = deriveStatus({ live, ready: answer(503, { ready: false }), health: answer(200, { status: 'degraded' }) });
    expect(s.summary).toBe('2 of 4 parts need attention');
  });
});

/*
 * The server calls itself "degraded" when a Redis ping takes 50 ms or a database ping 100 ms
 * (server/src/libs/monitoring.ts). A busy laptop compiling the first page crosses that for a moment, so one
 * "degraded" answer is asked again before the card shows a warning: a dead Redis stays degraded, a slow moment clears.
 */
describe('askHealth', () => {
  const degraded = answer(200, { status: 'degraded' });

  function script(...answers: Probe[]): { ask: () => Promise<Probe>; waits: number[]; asked: () => number } {
    let calls = 0;
    const waits: number[] = [];
    return {
      ask: async () => answers[Math.min(calls++, answers.length - 1)]!,
      waits,
      asked: () => calls,
    };
  }

  it('asks again after a pause when the first answer is degraded, and keeps the second answer', async () => {
    const s = script(degraded, healthy);
    const result = await askHealth(s.ask, async (ms) => { s.waits.push(ms); });
    expect(result).toBe(healthy);
    expect(s.asked()).toBe(2);
    expect(s.waits).toEqual([HEALTH_RECHECK_MS]);
  });

  it('keeps the warning when the second answer is still degraded', async () => {
    const s = script(degraded, degraded);
    expect(await askHealth(s.ask, async () => {})).toMatchObject({ data: { status: 'degraded' } });
    expect(s.asked()).toBe(2);
  });

  it('asks only once when the answer is healthy, unhealthy or missing', async () => {
    for (const first of [healthy, answer(503, { status: 'unhealthy' }), answer(null, undefined)]) {
      const s = script(first);
      expect(await askHealth(s.ask, async () => { s.waits.push(1); })).toBe(first);
      expect([s.asked(), s.waits.length]).toEqual([1, 0]);
    }
  });
});
