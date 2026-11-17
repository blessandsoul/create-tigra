import { getRedis } from '@libs/redis.js';
import { hashToken } from '@libs/token-hash.js';

const ttlSeconds = 3_600;

// Keep the existing token and pointer formats for coordinated upgrades. The
// order key outlives consumption so a retry cannot resurrect a redeemed link.
const issueCurrent = `
local previous = redis.call('GET', KEYS[3])
if previous then
  local oldMs, oldSeq = string.match(previous, '^(%d+)-(%d+)$')
  local newMs, newSeq = string.match(ARGV[3], '^(%d+)-(%d+)$')
  oldMs, oldSeq, newMs, newSeq = tonumber(oldMs), tonumber(oldSeq), tonumber(newMs), tonumber(newSeq)
  if oldMs > newMs or (oldMs == newMs and oldSeq > newSeq) then return 0 end
  if previous == ARGV[3] then
    if redis.call('GET', KEYS[2]) == ARGV[2] and redis.call('GET', KEYS[1]) == ARGV[1] then return 1 end
    return 0
  end
end
local current = redis.call('GET', KEYS[2])
if current then redis.call('DEL', ARGV[5] .. current) end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[4])
redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[4])
redis.call('SET', KEYS[3], ARGV[3], 'EX', ARGV[4])
return 1
`;

const consumeCurrent = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] or redis.call('GET', KEYS[2]) ~= ARGV[2] then return 0 end
redis.call('DEL', KEYS[1], KEYS[2])
return 1
`;

interface AuthLinkStore {
  issue(userId: string, token: string, deliveryId: string): Promise<boolean>;
  findOwner(token: string): Promise<string | null>;
  consume(userId: string, token: string): Promise<boolean>;
}

/** Each feature keeps its existing fingerprint and per-account pointer namespace. */
export function authLinkStore(tokenPrefix: string, currentPrefix: string, orderPrefix: string): AuthLinkStore {
  return {
    async issue(userId: string, token: string, deliveryId: string): Promise<boolean> {
      const fingerprint = hashToken(token);
      return await getRedis().eval(
        issueCurrent, 3, tokenPrefix + fingerprint, currentPrefix + userId, orderPrefix + userId,
        userId, fingerprint, deliveryId, ttlSeconds, tokenPrefix,
      ) === 1;
    },

    // This lookup grants no authority. Consumption rechecks the live pointer.
    findOwner(token: string): Promise<string | null> {
      return getRedis().get(tokenPrefix + hashToken(token));
    },

    async consume(userId: string, token: string): Promise<boolean> {
      const fingerprint = hashToken(token);
      return await getRedis().eval(
        consumeCurrent, 2, tokenPrefix + fingerprint, currentPrefix + userId,
        userId, fingerprint,
      ) === 1;
    },
  };
}
