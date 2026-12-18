/**
 * What the welcome page's status card says (src/app/page.tsx, StackStatus). Pure: it only turns the answers of the
 * API's three public health routes into rows, so it is unit-tested without a browser or a server.
 *
 * The routes (server/src/libs/health-routes.ts):
 * - GET /live   the API process answers;
 * - GET /ready  the database answers (503 when it does not);
 * - GET /health overall: "healthy", "degraded" (Redis down, a slow database or high memory) or "unhealthy" (database
 *   down, 503). Anyone can call it, so it deliberately names no failing part. A "degraded" answer is therefore shown
 *   as a warning that is usually Redis, never as a claim that Redis is down, and only after a second ask
 *   (askHealth) so a moment of slowness does not count.
 *
 * Delete this folder together with the welcome page when you replace it.
 */

/** One request's outcome: still on its way, or answered (httpStatus null = no answer at all: network error, timeout). */
export type Probe =
  | { state: 'pending' }
  | { state: 'done'; httpStatus: number | null; data: unknown; ms: number };

export type RowKey = 'web' | 'api' | 'database' | 'redis';

export type StatusRow = { key: RowKey; name: string; where: string } & (
  | { kind: 'checking' }
  | { kind: 'ok'; ms: number | null }
  | { kind: 'warn'; label: string; fix: string }
  | { kind: 'down'; label: string; fix: string }
  | { kind: 'skipped'; label: string }
);

export interface StackStatus {
  rows: StatusRow[];
  summary: string;
}

const FIX_API = 'Start the API from the server folder with npm run dev, then reload this page.';
const FIX_DATABASE =
  'Start MySQL from the server folder with npm run docker:up, check DATABASE_URL in server/.env, then reload.';
const FIX_DEGRADED =
  'Usually Redis is not running: start it from the server folder with npm run docker:up, then reload. '
  + 'A slow database or high memory also shows here.';

/** The `data` field of the server's success envelope ({ success, message, data }), when it is an object. */
function field(data: unknown, key: string): unknown {
  return typeof data === 'object' && data !== null ? (data as Record<string, unknown>)[key] : undefined;
}

/** The pause before /health is asked a second time after a "degraded" answer. */
export const HEALTH_RECHECK_MS = 1500;

/**
 * Ask /health, and when it says "degraded" ask once more after a short pause and keep the second answer.
 *
 * Why: the server reports "degraded" as soon as a Redis ping takes 50 ms or a database ping 100 ms
 * (server/src/libs/monitoring.ts). A laptop busy compiling the first page crosses that for a moment, and a brand-new
 * project should not greet its owner with a warning that clears on its own. A dead Redis is still degraded the second
 * time. Healthy, unhealthy and missing answers are final and asked only once.
 */
export async function askHealth(ask: () => Promise<Probe>, wait: (ms: number) => Promise<void>): Promise<Probe> {
  const first = await ask();
  const degraded = first.state === 'done' && first.httpStatus === 200 && field(first.data, 'status') === 'degraded';
  if (!degraded) return first;
  await wait(HEALTH_RECHECK_MS);
  return ask();
}

export function deriveStatus(probes: { live: Probe; ready: Probe; health: Probe }): StackStatus {
  const { live, ready, health } = probes;
  const web: StatusRow = { key: 'web', name: 'Web app', where: 'This page', kind: 'ok', ms: null };

  const apiBase = { key: 'api' as const, name: 'API', where: '/api/v1/live' };
  const apiUp = live.state === 'done' && live.httpStatus === 200 && field(live.data, 'alive') === true;
  const api: StatusRow = live.state === 'pending'
    ? { ...apiBase, kind: 'checking' }
    : apiUp
      ? { ...apiBase, kind: 'ok', ms: live.ms }
      : { ...apiBase, kind: 'down', label: 'Not answering', fix: FIX_API };
  const apiDown = api.kind === 'down';

  const dbBase = { key: 'database' as const, name: 'Database', where: '/api/v1/ready' };
  const database: StatusRow = apiDown
    ? { ...dbBase, kind: 'skipped', label: 'Not checked' }
    : ready.state === 'pending'
      ? { ...dbBase, kind: 'checking' }
      : ready.httpStatus === 200 && field(ready.data, 'ready') === true
        ? { ...dbBase, kind: 'ok', ms: ready.ms }
        : { ...dbBase, kind: 'down', label: 'Not connected', fix: FIX_DATABASE };

  const redisBase = { key: 'redis' as const, name: 'Redis', where: '/api/v1/health' };
  const overall = health.state === 'done' ? field(health.data, 'status') : undefined;
  const redis: StatusRow = apiDown
    ? { ...redisBase, kind: 'skipped', label: 'Not checked' }
    : health.state === 'pending'
      ? { ...redisBase, kind: 'checking' }
      : overall === 'healthy'
        ? { ...redisBase, kind: 'ok', ms: health.ms }
        : overall === 'degraded'
          ? { ...redisBase, kind: 'warn', label: 'Degraded', fix: FIX_DEGRADED }
          // "unhealthy" (or no readable answer) means the database is down: its own row says so.
          : { ...redisBase, kind: 'skipped', label: 'Waiting for the database' };

  const rows = [web, api, database, redis];
  const attention = rows.filter((r) => r.kind === 'down' || r.kind === 'warn').length;
  const summary = rows.some((r) => r.kind === 'checking')
    ? 'Checking your project'
    : attention === 0
      ? 'Everything is connected'
      : `${attention} of ${rows.length} parts ${attention === 1 ? 'needs' : 'need'} attention`;
  return { rows, summary };
}
