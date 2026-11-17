import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { EMAIL_PER_ADDRESS } from '@config/rate-limit.config.js';
import { emailQuotaExceeded, emailQuotaKey, type EmailQuotaBucket } from '@libs/email-quota.js';
import { logger } from '@libs/logger.js';
import { getRedis } from '@libs/redis.js';
import { startRecurringJob } from '@/jobs/schedule.js';
import { ServiceUnavailableError } from '@shared/errors/errors.js';

const maxAgeMs = 5 * 60_000;
// A healthy delivery finishes before another replica can claim its entry.
const retryAfterMs = 30_000;

// Capacity, normalized address quota and enqueue are one decision. A job can
// be accepted without a lookup, and failed admission never charges the quota.
const enqueue = `
if redis.call('XLEN', KEYS[1]) >= tonumber(ARGV[1]) then return -1 end
if #KEYS == 2 then
  local used = tonumber(redis.call('GET', KEYS[2]) or '0')
  if used >= tonumber(ARGV[2]) then
    local ttl = redis.call('PTTL', KEYS[2])
    if ttl < 0 then
      redis.call('PEXPIRE', KEYS[2], ARGV[3])
      ttl = tonumber(ARGV[3])
    end
    return math.max(1, ttl)
  end
end
redis.call('XADD', KEYS[1], '*', 'email', ARGV[4])
if #KEYS == 2 then
  redis.call('INCR', KEYS[2])
  if redis.call('PTTL', KEYS[2]) < 0 then redis.call('PEXPIRE', KEYS[2], ARGV[3]) end
end
return 0
`;

export async function enqueueAuthMail(
  stream: string, email: string, quota: EmailQuotaBucket | 'none', capacity: number, feature: string,
): Promise<void> {
  const keys = quota === 'none' ? [stream] : [stream, emailQuotaKey(email, quota)];
  const unavailable = (): ServiceUnavailableError =>
    new ServiceUnavailableError(feature + ' is temporarily unavailable. Please try again in a few minutes.');
  let status: number;
  try {
    status = Number(await getRedis().eval(
      enqueue, keys.length, ...keys, capacity, EMAIL_PER_ADDRESS.max, EMAIL_PER_ADDRESS.timeWindow, email,
    ));
  } catch {
    // Redis failures can echo command arguments including the address.
    throw unavailable();
  }
  if (status > 0) throw emailQuotaExceeded(status);
  if (status !== 0) throw unavailable();
}

type MailDelivery = (id: string, email: string) => Promise<void>;

type StreamEntry = [id: string, fields: string[]];
type PendingEntry = [id: string, consumer: string, idleMs: number, deliveries: number];

const finish = `
local mine = redis.call('XPENDING', KEYS[1], ARGV[1], ARGV[2], ARGV[2], 1)
if not mine[1] or mine[1][2] ~= ARGV[3] then return 0 end
redis.call('XACK', KEYS[1], ARGV[1], ARGV[2])
return redis.call('XDEL', KEYS[1], ARGV[2])
`;

export function startAuthMailWorker(app: FastifyInstance, stream: string, group: string, deliver: MailDelivery): void {
  const consumer = randomUUID();
  let initialized = false;
  let closing = false;
  let cursor = '0-0';
  app.addHook('preClose', async () => { closing = true; });

  startRecurringJob(app, {
    name: group,
    firstRunDelayMs: 250,
    intervalMs: 250,
    async run() {
      if (closing) return;
      try {
        const redis = getRedis();
        if (redis.status !== 'ready') return;
        if (!initialized) {
          try {
            await redis.xgroup('CREATE', stream, group, '0', 'MKSTREAM');
          } catch (error) {
            if (!(error instanceof Error) || !error.message.startsWith('BUSYGROUP')) throw error;
          }
          initialized = true;
        }
        const [nextCursor, pending] = await redis.xautoclaim(
          stream, group, consumer, retryAfterMs, cursor, 'COUNT', 1,
        ) as [string, StreamEntry[], string[]];
        cursor = nextCursor;
        const fresh = pending.length || closing ? null : await redis.xreadgroup(
          'GROUP', group, consumer, 'COUNT', 1, 'STREAMS', stream, '>',
        ) as [string, StreamEntry[]][] | null;
        const entry = pending[0] ?? fresh?.[0]?.[1][0];
        if (!entry || closing) return;
        const [id, fields] = entry;
        const claims = await redis.xpending(stream, group, id, id, 1) as PendingEntry[];
        const claim = claims[0];
        if (!claim || claim[1] !== consumer || closing) return;
        const deliveries = claim[3];
        if (deliveries <= 2 && Date.now() - Number(id.split('-')[0]) <= maxAgeMs) {
          try {
            if (fields.length === 2 && fields[0] === 'email' && fields[1]) await deliver(id, fields[1]);
          } catch {
            logger.warn({ job: group, attempt: deliveries }, '[AUTH] Mail delivery failed');
            if (deliveries < 2) return; // Leave pending for a later claim.
          }
        }
        await redis.eval(finish, 1, stream, group, id, consumer);
      } catch {
        // A Redis restart may remove the group. Recreate it on the next tick.
        if (initialized) {
          logger.warn({ job: group }, '[AUTH] Mail queue became unavailable');
          initialized = false;
        }
      }
    },
  });
}
