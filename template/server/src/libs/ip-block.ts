/**
 * IP Blocking Service
 *
 * Two-tier IP blocking:
 * - Permanent blocks: DB (source of truth) + Redis SET (hot cache). Admin-managed via API.
 * - Auto-blocks: Redis ZSET with expiry timestamps (triggered by excessive rate-limit violations
 *   from anonymous writes)
 * - What each kind stops (request guard fix, 17 Dec 2026, `ipBlockRefusal`): a permanent block stops
 *   everyone; an automatic block stops only anonymous traffic, so signed-in people behind a banned
 *   office address keep working. A ban tells the internal ops Telegram chat once (if configured).
 *
 * Design decisions:
 * - DB is the source of truth for permanent blocks — survives Redis restarts
 * - Redis is the hot cache — all runtime checks hit Redis only (O(1))
 * - Boot, reconnect, and admin edits publish complete DB snapshots to Redis
 * - Fails open: if Redis is down, requests are NOT blocked (availability > security for rate limiting)
 * - Lazy cleanup: expired auto-blocks are removed on check, no separate cleanup job needed
 * - One spelling: every stored or removed block is the canonical form
 *   (normalizeIp, libs/ip-address.ts), the same string the visitor's requests
 *   are checked with. A block typed as `2001:DB8::1` used to never match.
 * - No self-lockout: a block applies to every route, the unblock route
 *   included, so an admin may not block the address they are using, nor a
 *   private/reserved address (a proxy or Docker address would block everyone).
 * - One key per visitor (IPv6 /64 counting, 18 Dec 2026): strikes, automatic
 *   bans and manual blocks all work on the counting key (addressKey,
 *   libs/ip-address.ts). IPv4 is the address itself; IPv6 is its /64, because a
 *   visitor can send each request from a new address in their /64. A block typed
 *   as one IPv6 address is stored, and blocks, as its /64; a row stored as a full
 *   IPv6 address before this change also blocks its /64.
 */

import { randomUUID } from 'node:crypto';
import { env } from '@config/env.js';
import { prisma, isPrismaUniqueViolation } from '@libs/prisma.js';
import { getRedis } from '@libs/redis.js';
import { logger } from '@libs/logger.js';
import { ConflictError, ForbiddenError, ValidationError, describeWait } from '@shared/errors/errors.js';
import { sendOpsAlert } from '@libs/observability/ops-alert.js';
import { isPrivateOrReservedIp } from '@libs/url-safety.js';
import { addressKey, normalizeIp } from '@libs/ip-address.js';

/** The ops alert is sent with `parse_mode: HTML`; anything request-derived (a route) must not be read as markup. */
function escapeTelegramHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Which app the alert is about (several apps can share one ops chat): CLIENT_URL's host, if set. */
function alertSourceName(): string {
  try {
    return env.CLIENT_URL ? new URL(env.CLIENT_URL).host : 'This server';
  } catch {
    return 'This server';
  }
}

/**
 * The stored block rows that mean this counting key: every row whose own key matches (for IPv6 any address of the
 * /64, as stored before /64 counting), plus a row holding exactly `text` (an old value that is not an address).
 * The table holds only addresses admins typed by hand, so reading it whole is cheap.
 */
async function rowsWithKey(key: string, text = key): Promise<{ ip: string }[]> {
  const rows = await prisma.blockedIp.findMany({ select: { ip: true } });
  return rows.filter((row) => row.ip === text || addressKey(row.ip) === key);
}

// Redis keys
const BLOCKED_IPS_KEY = 'blocked_ips';
const BLOCKED_IPS_REVISION = 'blocked_ips:revision';
const AUTO_BLOCKED_KEY = 'auto_blocked_ips';
const VIOLATION_PREFIX = 'rl_violations:';
const BLOCK_SYNC_ATTEMPTS = 3;

// An expiry observed before a concurrent renewal is stale. Recheck and
// remove in Redis together so cleaning one IP cannot drop its active block.
const REMOVE_EXPIRED_BLOCK = `
  local expiry = redis.call('ZSCORE', KEYS[1], ARGV[1])
  if not expiry then return false end
  if tonumber(expiry) > tonumber(ARGV[2]) then return expiry end
  redis.call('ZREM', KEYS[1], ARGV[1])
  return false
`;

// The revision check and replacement are atomic. Batch SADD to stay within
// Lua's argument stack even when a project has a large block list.
const REPLACE_PERMANENT_BLOCKS = `
  if (redis.call('GET', KEYS[2]) or '') ~= ARGV[1] then return 0 end
  redis.call('DEL', KEYS[1])
  for i = 3, #ARGV, 500 do
    redis.call('SADD', KEYS[1], unpack(ARGV, i, math.min(i + 499, #ARGV)))
  end
  redis.call('SET', KEYS[2], ARGV[2])
  return 1
`;

// Auto-block thresholds — env-configurable (see .env.example).
// The threshold default is deliberately high (20): auto-block must catch
// SUSTAINED abuse, not a single burst. Rate-limit counting happens before
// validation, so a retry-looping but legitimate client (or a NAT'd office
// sharing one egress IP) can rack up violations quickly — see the self-ban
// interaction note in src/config/rate-limit.config.ts before lowering it.
const AUTO_BLOCK_THRESHOLD = env.IP_AUTO_BLOCK_THRESHOLD;                 // violations before auto-block (default 20)
const AUTO_BLOCK_WINDOW_SECONDS = env.IP_AUTO_BLOCK_WINDOW_SECONDS;       // sliding window (default 300 = 5 min)
const AUTO_BLOCK_DURATION_SECONDS = env.IP_AUTO_BLOCK_DURATION_SECONDS;   // block duration (default 3600 = 1 hour)

/**
 * Publish the committed MySQL block list. Read the revision before fetching
 * the rows so a concurrent publication forces a fresh snapshot. Admin edits
 * use this same path after committing, even when two replicas edit one IP.
 */
export async function syncBlockedIpsToRedis(): Promise<void> {
  try {
    const redis = getRedis();
    for (let attempt = 0; attempt < BLOCK_SYNC_ATTEMPTS; attempt++) {
      const revision = (await redis.get(BLOCKED_IPS_REVISION)) ?? '';
      const blockedIps = await prisma.blockedIp.findMany({ select: { ip: true } });
      // Published as counting keys, once each: a row stored as a full IPv6 address before /64 counting blocks its /64.
      // Never a private or reserved key (blockIp refuses those): an old row `::2` has the key `::`, loopback `::1`'s
      // too, and publishing it would refuse the server's own local health checks.
      const keys = [...new Set(blockedIps.map(({ ip }) => addressKey(ip)))].filter((key) => !isPrivateOrReservedIp(key));
      const published = await redis.eval(
        REPLACE_PERMANENT_BLOCKS, 2, BLOCKED_IPS_KEY, BLOCKED_IPS_REVISION,
        revision, randomUUID(), ...keys,
      );
      if (published === 1) {
        logger.info(`[IP-BLOCK] Synced ${blockedIps.length} blocked IPs from DB to Redis`);
        return;
      }
    }
    // After the first conflict, contenders on the new revision read their
    // snapshots after this caller's DB edit committed.
    logger.debug('[IP-BLOCK] Concurrent replicas published the permanent block list');
  } catch (error) {
    logger.warn('[IP-BLOCK] Failed to sync blocked IPs from DB to Redis — will retry on the next edit or reconnect');
    logger.debug(error);
  }
}

/**
 * Block state of one IP.
 * - `permanent`: an admin block, no end time.
 * - `retryAfterSeconds`: set for an automatic block, the whole seconds until it
 *   ends, so the 403 can tell the visitor when to come back.
 */
export type IpBlock =
  | { blocked: false }
  | { blocked: true; permanent: true }
  | { blocked: true; permanent: false; retryAfterSeconds: number };

/**
 * Check if an IP is blocked (permanent or auto-blocked). Both lists hold counting keys, so an IPv6 visitor is checked
 * by their /64.
 *
 * @param rawIp - the visitor's address (getClientIp)
 * @returns the block state; `{ blocked: false }` also on Redis failures (fail open)
 */
export async function getIpBlock(rawIp: string): Promise<IpBlock> {
  const ip = addressKey(rawIp);
  try {
    const redis = getRedis();

    // Check permanent block list
    const permanent = await redis.sismember(BLOCKED_IPS_KEY, ip);
    if (permanent === 1) return { blocked: true, permanent: true };

    // Check auto-block list (score = expiry Unix timestamp)
    const score = await redis.zscore(AUTO_BLOCKED_KEY, ip);
    if (score === null) return { blocked: false };
    const nowSeconds = Date.now() / 1000;
    const expiry = Number(score) <= nowSeconds
      ? await redis.eval(REMOVE_EXPIRED_BLOCK, 1, AUTO_BLOCKED_KEY, ip, nowSeconds)
      : score;
    if (typeof expiry === 'string') {
      return { blocked: true, permanent: false, retryAfterSeconds: Math.max(1, Math.ceil(Number(expiry) - nowSeconds)) };
    }

    return { blocked: false };
  } catch {
    // Fail open: if Redis is down, don't block
    logger.warn('[IP-BLOCK] Redis unavailable, skipping IP block check');
    return { blocked: false };
  }
}

/**
 * What the door (app.ts IP-block check) answers for a block, or null to let the request through.
 * - A manual, permanent block is an admin's deliberate decision: it stops everyone.
 * - An automatic ban answers anonymous abuse; it never stops a signed-in person at the same address (an office or a
 *   mobile carrier shares one address; on 17 Dec 2026 that took a customer's whole team down for 49 minutes).
 *   An anonymous caller is told when to come back (`retryAfterSeconds`).
 *
 * @param signedIn - the request carries a valid session (libs/request-person.ts)
 */
export function ipBlockRefusal(block: IpBlock, signedIn: boolean): ForbiddenError | null {
  if (!block.blocked) return null;
  if (block.permanent) return new ForbiddenError('Access from your network is blocked.', 'IP_BLOCKED');
  if (signedIn) return null;
  return new ForbiddenError(
    `Too many requests from your network. Try again in ${describeWait(block.retryAfterSeconds)}.`,
    'IP_BLOCKED',
    block.retryAfterSeconds,
  );
}

/**
 * Block an IP permanently. Writes to DB (source of truth) + Redis (hot cache).
 * Stored as its counting key: an IPv6 address blocks its whole /64, because a visitor can use any address in it.
 * "Already blocked" and "your own address" are judged by that key too: an admin on IPv6 may not block a neighbour in
 * their own /64 (a manual block stops everyone, the admin included).
 *
 * @param rawIp - IP address to block, in any spelling (stored canonical, IPv6 as its /64)
 * @param blockedBy - Admin user ID who initiated the block
 * @param reason - Optional reason for the block
 * @param requesterIp - The admin's own resolved address (getClientIp), never blockable
 * @throws ValidationError 422 CANNOT_BLOCK_OWN_IP / IP_NOT_BLOCKABLE / INVALID_IP
 * @throws ConflictError 409 IP_ALREADY_BLOCKED (also for a parallel duplicate)
 */
export async function blockIp(
  rawIp: string,
  blockedBy: string,
  reason: string | undefined,
  requesterIp: string,
): Promise<{ id: string; ip: string; reason: string | null; blockedBy: string | null; createdAt: Date }> {
  const ip = normalizeIp(rawIp);
  if (!ip) {
    throw new ValidationError('Invalid IP address', 'INVALID_IP');
  }
  const key = addressKey(ip);
  if (key === addressKey(requesterIp)) {
    throw new ValidationError('You cannot block the address you are using', 'CANNOT_BLOCK_OWN_IP');
  }
  if (isPrivateOrReservedIp(ip) || isPrivateOrReservedIp(key)) {
    throw new ValidationError('Private and reserved addresses cannot be blocked', 'IP_NOT_BLOCKABLE');
  }

  // Write to DB (source of truth). Any row of the same key (also one stored as a full IPv6 address) already blocks it.
  if ((await rowsWithKey(key)).length > 0) {
    throw new ConflictError('IP is already blocked', 'IP_ALREADY_BLOCKED');
  }

  let blocked;
  try {
    blocked = await prisma.blockedIp.create({
      data: { ip: key, blockedBy, reason: reason ?? null },
    });
  } catch (error) {
    // A parallel request blocked the same address between our check and insert.
    if (isPrismaUniqueViolation(error)) {
      throw new ConflictError('IP is already blocked', 'IP_ALREADY_BLOCKED');
    }
    throw error;
  }

  await syncBlockedIpsToRedis();

  logger.info({ ip: key, blockedBy, reason }, '[IP-BLOCK] IP permanently blocked');
  return blocked;
}

/**
 * Unblock an IP. Removes from DB + Redis + auto-block list every row and entry of its counting key: for IPv6 the whole
 * /64, including a row stored as a full IPv6 address before /64 counting (left behind, it would block the /64 again
 * at the very next publication).
 *
 * @param rawIp - IP address to unblock, in any spelling (matched canonical); a stored value that is not an address is
 *   matched by its exact text
 */
export async function unblockIp(rawIp: string): Promise<void> {
  const ip = normalizeIp(rawIp) ?? rawIp.trim();
  const key = addressKey(ip);
  // Remove from DB
  const rows = await rowsWithKey(key, ip);
  if (rows.length > 0) {
    await prisma.blockedIp.deleteMany({ where: { ip: { in: rows.map((row) => row.ip) } } });
  }

  // Publish the permanent list and clear any automatic block for this address: under its key, and under the address
  // itself (an automatic ban started before /64 counting was stored under the full address).
  await syncBlockedIpsToRedis();
  try {
    await getRedis().zrem(AUTO_BLOCKED_KEY, ...new Set([key, ip]));
  } catch {
    logger.warn({ ip }, '[IP-BLOCK] Failed to clear automatic block — it will expire on schedule');
  }

  logger.info({ ip }, '[IP-BLOCK] IP unblocked');
}

/**
 * Remove every automatic block whose end time has passed. getIpBlock removes
 * an expired entry only when that same IP comes back, so IPs that never return
 * would stay in the list forever. Called by the hourly cleanup job
 * (jobs/cleanup-expired-auth.job.ts). Fail-open: with Redis down it does
 * nothing and reports 0.
 *
 * @returns how many expired entries were removed
 */
export async function pruneExpiredAutoBlocks(nowSeconds: number = Date.now() / 1000): Promise<number> {
  try {
    return await getRedis().zremrangebyscore(AUTO_BLOCKED_KEY, '-inf', nowSeconds);
  } catch {
    logger.warn('[IP-BLOCK] Redis unavailable, expired automatic blocks not pruned this time');
    return 0;
  }
}

/**
 * List all currently blocked IPs (permanent from DB + active auto-blocks from Redis).
 */
export async function getBlockedIps(): Promise<{
  // blockedBy is null once the admin who created the block has been purged.
  permanent: { id: string; ip: string; reason: string | null; blockedBy: string | null; createdAt: Date }[];
  autoBlocked: string[];
}> {
  // Permanent blocks from DB (source of truth)
  const permanent = await prisma.blockedIp.findMany({
    select: { id: true, ip: true, reason: true, blockedBy: true, createdAt: true },
    orderBy: { createdAt: 'desc' },
  });

  // Auto-blocks from Redis
  let autoBlocked: string[] = [];
  try {
    const redis = getRedis();
    const nowSeconds = Date.now() / 1000;
    autoBlocked = await redis.zrangebyscore(AUTO_BLOCKED_KEY, nowSeconds, '+inf');
  } catch {
    logger.warn('[IP-BLOCK] Redis unavailable, cannot retrieve auto-blocked IPs');
  }

  return { permanent, autoBlocked };
}

/**
 * Record a rate-limit violation for an IP.
 *
 * If the IP exceeds AUTO_BLOCK_THRESHOLD violations within
 * AUTO_BLOCK_WINDOW_SECONDS, it gets auto-blocked for
 * AUTO_BLOCK_DURATION_SECONDS.
 *
 * Called from the rate-limit `onExceeded` callback, for ANONYMOUS writes only: signed-in people, `/auth/*` and reads
 * never earn strikes (libs/rate-limiting.ts). When a ban starts, the ops Telegram chat is told once (deduped per
 * address; a silent no-op without TELEGRAM_ALERT_*).
 *
 * @param rawIp - the visitor address that violated the rate limit (getClientIp); counted under its key (addressKey)
 * @param hit - the request that was refused (method + route pattern), named in the log and the alert
 */
export async function recordRateLimitViolation(rawIp: string, hit?: { method: string; route: string }): Promise<void> {
  // Strikes and bans count per counting key: an IPv6 visitor per /64 (IPv6 /64 counting, 18 Dec 2026).
  const ip = addressKey(rawIp);
  // Never auto-block infrastructure addresses (loopback / private / link-local /
  // Traefik-Docker internal). A shared proxy IP getting auto-blocked would lock
  // out every real user behind it. Public client IPs proceed as normal.
  if (isPrivateOrReservedIp(ip)) {
    return;
  }

  try {
    const redis = getRedis();
    const key = `${VIOLATION_PREFIX}${ip}`;

    const count = await redis.incr(key);

    // Set TTL on first violation (sliding window)
    if (count === 1) {
      await redis.expire(key, AUTO_BLOCK_WINDOW_SECONDS);
    }

    if (count >= AUTO_BLOCK_THRESHOLD) {
      // Auto-block: add to ZSET with expiry timestamp as score
      const expiresAt = Math.floor(Date.now() / 1000) + AUTO_BLOCK_DURATION_SECONDS;
      await redis.zadd(AUTO_BLOCKED_KEY, expiresAt, ip);
      await redis.del(key); // Reset violation counter

      const lastHit = hit ? `${hit.method} ${hit.route}` : 'unknown';
      logger.warn(
        { ip, violations: count, blockedForSeconds: AUTO_BLOCK_DURATION_SECONDS, lastHit },
        '[IP-BLOCK] Auto-blocked IP due to excessive rate-limit violations',
      );
      // sendOpsAlert never throws and is a silent no-op where the alert bot is not configured (dev, CI).
      await sendOpsAlert(
        `🚫 <b>${escapeTelegramHtml(alertSourceName())} auto-banned an address</b>\n`
          + `IP: <code>${escapeTelegramHtml(ip)}</code>\n`
          + `For ${Math.round(AUTO_BLOCK_DURATION_SECONDS / 60)} min after ${count} refused anonymous writes in `
          + `${Math.round(AUTO_BLOCK_WINDOW_SECONDS / 60)} min\n`
          + `Last: <code>${escapeTelegramHtml(lastHit)}</code>\n`
          + 'Signed-in people at this address still get through. Lift it early from the admin blocked-IP list.',
        { dedupeKey: `ip-block:${ip}` },
      );
    }
  } catch {
    // Non-critical: don't break the request if violation tracking fails
    logger.warn('[IP-BLOCK] Failed to record rate-limit violation');
  }
}
