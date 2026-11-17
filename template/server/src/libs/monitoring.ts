/**
 * Health checks. Two audiences:
 * - the public probes (/health, /ready, /live in libs/health-routes.ts) answer
 *   only up/down-style status, nothing about the internals;
 * - the full report (performHealthCheck) is served to admins only, at
 *   GET /api/v1/admin/health.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { getHeapStatistics } from 'node:v8';
import { prisma } from '@libs/prisma.js';
import { getRedis } from '@libs/redis.js';
import { env } from '@config/env.js';
import { logger } from '@libs/logger.js';

export interface HealthCheckResult {
  status: 'healthy' | 'degraded' | 'unhealthy';
  checks: {
    database: CheckStatus;
    redis: CheckStatus;
    memory: CheckStatus;
    uptime: CheckStatus;
  };
  timestamp: string;
  /** When the database and Redis were last actually checked (the answer can be up to 5 s old). */
  checkedAt: string;
  /** package.json "version" of the running build, or 'unknown'. */
  version: string;
  /** The deployed commit (SOURCE_COMMIT, first 12 characters), or null when not set. */
  commit: string | null;
  environment: string;
}

export interface CheckStatus {
  status: 'up' | 'down' | 'degraded';
  message?: string;
  responseTime?: number;
  details?: Record<string, unknown>;
}

const startTime = Date.now();

/**
 * Check database connectivity and response time
 */
async function checkDatabase(): Promise<CheckStatus> {
  const start = Date.now();
  try {
    await prisma.$queryRaw`SELECT 1`;
    const responseTime = Date.now() - start;

    return {
      status: responseTime < 100 ? 'up' : 'degraded',
      message: responseTime < 100 ? 'Database is healthy' : 'Database responding slowly',
      responseTime,
      // No pool details: the pool is sized by connection_limit inside DATABASE_URL, which
      // no answer may echo, the admin report included.
    };
  } catch (error) {
    const responseTime = Date.now() - start;
    logger.error({ err: error }, 'Database health check failed');
    return {
      status: 'down',
      message: 'Database connection failed',
      responseTime,
    };
  }
}

/**
 * Check Redis connectivity and response time
 */
async function checkRedis(): Promise<CheckStatus> {
  const start = Date.now();
  try {
    const redis = getRedis();
    await redis.ping();
    const responseTime = Date.now() - start;

    return {
      status: responseTime < 50 ? 'up' : 'degraded',
      message: responseTime < 50 ? 'Redis is healthy' : 'Redis responding slowly',
      responseTime,
      details: {
        maxRetries: env.REDIS_MAX_RETRIES,
        connectTimeout: env.REDIS_CONNECT_TIMEOUT,
      },
    };
  } catch (error) {
    const responseTime = Date.now() - start;
    logger.warn({ err: error }, 'Redis health check failed');
    return {
      status: 'down',
      message: 'Redis connection failed (non-fatal)',
      responseTime,
    };
  }
}

/**
 * How long one database + Redis check answers every probe (/health,
 * /admin/health, /ready). The probes are public and unlimited (MONITORING_PATHS),
 * so without this each request would run a query: a flood of /health calls
 * would become a flood of database work. 5 s is far below any monitor's
 * interval, so an outage still shows within one probe.
 */
export const DEPENDENCY_CHECK_TTL_MS = 5_000;
const DEPENDENCY_CHECK_WAIT_MS = 1_000;

interface CheckedDependency {
  result: CheckStatus;
  checkedAt: number;
}

interface CachedDependency {
  read(): Promise<CheckedDependency>;
  reset(): void;
}

/**
 * Share one real query or ping per dependency. Answer callers at the deadline,
 * but keep ownership of the underlying operation until it actually completes.
 * A stalled Redis check cannot delay a fresh database result or readiness.
 */
function cacheDependency(name: string, check: () => Promise<CheckStatus>): CachedDependency {
  let cached: CheckedDependency | undefined;
  let inFlight: Promise<CheckedDependency> | undefined;
  return {
    read(): Promise<CheckedDependency> {
      if (cached && Date.now() - cached.checkedAt < DEPENDENCY_CHECK_TTL_MS) return Promise.resolve(cached);
      if (inFlight) return inFlight;

      let timer: ReturnType<typeof setTimeout>;
      const deadline = new Promise<CheckedDependency>((resolve) => {
        timer = setTimeout(() => {
          logger.warn({ dependency: name, timeoutMs: DEPENDENCY_CHECK_WAIT_MS }, 'Health check exceeded its deadline');
          resolve({
            result: { status: 'down', message: `${name} health check timed out`, responseTime: DEPENDENCY_CHECK_WAIT_MS },
            checkedAt: Date.now(),
          });
        }, DEPENDENCY_CHECK_WAIT_MS);
        timer.unref();
      });
      const actual = check().then((result) => ({ result, checkedAt: Date.now() }));
      const pending = Promise.race([actual, deadline]);
      inFlight = pending;
      void actual.then((result) => {
        clearTimeout(timer);
        if (inFlight !== pending) return;
        cached = result;
        inFlight = undefined;
      });
      return pending;
    },
    reset(): void {
      cached = undefined;
      inFlight = undefined;
    },
  };
}

const databaseCheck = cacheDependency('Database', checkDatabase);
const redisCheck = cacheDependency('Redis', checkRedis);

/** Forget the cached checks, so each test starts with a real check. */
export function resetHealthCacheForTests(): void {
  databaseCheck.reset();
  redisCheck.reset();
}

/** Heap use above this share of the heap LIMIT counts as degraded. */
export const HEAP_DEGRADED_RATIO = 0.85;

/**
 * Check memory usage against the heap LIMIT (v8 heap_size_limit), the point
 * where the process would crash with "heap out of memory".
 *
 * Not against heapTotal: V8 grows heapTotal just ahead of use, so
 * heapUsed/heapTotal sits at 70-99% in a perfectly healthy process (a fresh
 * one already reads 72%), and the old rule reported "degraded" constantly.
 * RSS is reported too: it is what the container's memory limit sees.
 */
export function checkMemory(
  heap: { used_heap_size: number; heap_size_limit: number } = getHeapStatistics(),
  usage: { rss: number; external: number } = process.memoryUsage(),
): CheckStatus {
  const mb = (bytes: number): number => Math.round(bytes / 1024 / 1024);
  const ratio = heap.heap_size_limit > 0 ? heap.used_heap_size / heap.heap_size_limit : 0;
  const heapUsagePercent = Math.round(ratio * 100);
  const status = ratio > HEAP_DEGRADED_RATIO ? 'degraded' : 'up';

  return {
    status,
    message:
      status === 'degraded'
        ? `High memory usage: ${heapUsagePercent}% of the heap limit`
        : `Memory usage normal: ${heapUsagePercent}% of the heap limit`,
    details: {
      heapUsedMB: mb(heap.used_heap_size),
      heapLimitMB: mb(heap.heap_size_limit),
      heapUsagePercent,
      rssMB: mb(usage.rss),
      externalMB: mb(usage.external),
    },
  };
}

/**
 * Check server uptime
 */
function checkUptime(): CheckStatus {
  const uptimeSeconds = Math.floor((Date.now() - startTime) / 1000);
  const uptimeMinutes = Math.floor(uptimeSeconds / 60);
  const uptimeHours = Math.floor(uptimeMinutes / 60);
  const uptimeDays = Math.floor(uptimeHours / 24);

  let uptimeFormatted: string;
  if (uptimeDays > 0) {
    uptimeFormatted = `${uptimeDays}d ${uptimeHours % 24}h`;
  } else if (uptimeHours > 0) {
    uptimeFormatted = `${uptimeHours}h ${uptimeMinutes % 60}m`;
  } else if (uptimeMinutes > 0) {
    uptimeFormatted = `${uptimeMinutes}m ${uptimeSeconds % 60}s`;
  } else {
    uptimeFormatted = `${uptimeSeconds}s`;
  }

  return {
    status: 'up',
    message: `Server running for ${uptimeFormatted}`,
    details: {
      uptimeSeconds,
      startTime: new Date(startTime).toISOString(),
    },
  };
}

/**
 * The "version" from package.json in `dir` (the server folder: npm scripts run
 * there, and the Docker image copies package.json into WORKDIR /app), or
 * 'unknown' when it cannot be read. Read once; it cannot change while running.
 */
export function readAppVersion(dir: string = process.cwd()): string {
  try {
    const { version } = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof version === 'string' && version.trim() ? version.trim() : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** A commit SHA shortened to 12 characters (enough to be unique), or null when empty. */
export function shortCommit(raw: string | undefined): string | null {
  const commit = raw?.trim();
  return commit ? commit.slice(0, 12) : null;
}

const APP_VERSION = readAppVersion();

/**
 * Full health report (admins only). Database and Redis use their shared 5 s
 * caches. Memory and uptime are read fresh.
 */
export async function performHealthCheck(): Promise<HealthCheckResult> {
  const [databaseStatus, redisStatus] = await Promise.all([databaseCheck.read(), redisCheck.read()]);
  const database = databaseStatus.result;
  const redis = redisStatus.result;
  const checkedAt = Math.max(databaseStatus.checkedAt, redisStatus.checkedAt);
  const memory = checkMemory();
  const uptime = checkUptime();

  // Determine overall status
  let status: 'healthy' | 'degraded' | 'unhealthy';
  if (database.status === 'down') {
    status = 'unhealthy'; // Critical: DB is required
  } else if (
    database.status === 'degraded' ||
    // Redis down is non-fatal (the app keeps serving and reconnects on its
    // own), but rate limits, IP blocks and login lockout are off meanwhile, so
    // monitoring must see it instead of a green "healthy".
    redis.status !== 'up' ||
    memory.status === 'degraded'
  ) {
    status = 'degraded';
  } else {
    status = 'healthy';
  }

  return {
    status,
    checks: {
      database,
      redis,
      memory,
      uptime,
    },
    timestamp: new Date().toISOString(),
    checkedAt: new Date(checkedAt).toISOString(),
    version: APP_VERSION,
    commit: shortCommit(env.SOURCE_COMMIT),
    environment: env.NODE_ENV,
  };
}

/**
 * Readiness (for load balancers): ready while the database answers, slow or
 * not. Shares the cached check with /health, so it adds no query of its own.
 */
export async function checkReadiness(): Promise<boolean> {
  const { result } = await databaseCheck.read();
  return result.status !== 'down';
}

/**
 * Simple liveness check (for container orchestration)
 */
export function checkLiveness(): boolean {
  // Server is alive if this function executes
  return true;
}
