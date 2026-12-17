import { describe, it, expect, vi, beforeEach } from 'vitest';
import { getRedis } from '@libs/redis.js';
import { prisma } from '@libs/prisma.js';
import { sendOpsAlert } from '@libs/observability/ops-alert.js';
import { blockIp, getIpBlock, ipBlockRefusal, pruneExpiredAutoBlocks, recordRateLimitViolation, syncBlockedIpsToRedis, unblockIp } from '../ip-block.js';

// Self-contained env so ip-block.ts can read its threshold constants at import
// time without loading/validating the real environment.
vi.mock('@config/env.js', () => ({
  env: {
    IP_AUTO_BLOCK_THRESHOLD: 20,
    IP_AUTO_BLOCK_WINDOW_SECONDS: 300,
    IP_AUTO_BLOCK_DURATION_SECONDS: 3600,
  },
}));

vi.mock('@libs/prisma.js', () => ({
  isPrismaUniqueViolation: (e: unknown): boolean => (e as { code?: string })?.code === 'P2002',
  prisma: {
    blockedIp: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      deleteMany: vi.fn(),
    },
  },
}));

vi.mock('@libs/redis.js');
// The Telegram sender is its own tested module; here only "was the ops chat told, once, with what" matters.
vi.mock('@libs/observability/ops-alert.js', () => ({ sendOpsAlert: vi.fn(async () => true) }));
vi.mock('@libs/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

const redisMock = {
  get: vi.fn(),
  eval: vi.fn(),
  del: vi.fn(),
  zadd: vi.fn(),
  incr: vi.fn(),
  expire: vi.fn(),
  sismember: vi.fn(),
  zscore: vi.fn(),
  zrem: vi.fn(),
  zremrangebyscore: vi.fn(),
};

describe('recordRateLimitViolation — infra-IP guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getRedis).mockReturnValue(redisMock as never);
  });

  it('never auto-blocks a private/reserved IP (skips Redis accounting entirely)', async () => {
    // A shared Traefik/Docker internal IP must never be auto-banned — that would
    // lock out every real user behind it.
    await recordRateLimitViolation('10.0.0.5');
    expect(redisMock.incr).not.toHaveBeenCalled();
    expect(redisMock.zadd).not.toHaveBeenCalled();
  });

  it('skips loopback addresses', async () => {
    await recordRateLimitViolation('127.0.0.1');
    expect(redisMock.incr).not.toHaveBeenCalled();
  });

  it('records a violation for a public client IP', async () => {
    redisMock.incr.mockResolvedValue(1);
    await recordRateLimitViolation('93.184.216.34');
    expect(redisMock.incr).toHaveBeenCalledTimes(1);
  });
});

describe('getIpBlock — block state with the time left', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getRedis).mockReturnValue(redisMock as never);
    redisMock.sismember.mockResolvedValue(0);
    redisMock.zscore.mockResolvedValue(null);
  });

  it('reports a permanent (admin) block without an end time', async () => {
    redisMock.sismember.mockResolvedValue(1);
    expect(await getIpBlock('93.184.216.34')).toEqual({ blocked: true, permanent: true });
  });

  it('reports an automatic block with the whole seconds until it ends', async () => {
    redisMock.zscore.mockResolvedValue(String(Date.now() / 1000 + 1799.2));
    expect(await getIpBlock('93.184.216.34')).toEqual({ blocked: true, permanent: false, retryAfterSeconds: 1800 });
  });

  it('cleans up an expired automatic block and reports no block', async () => {
    redisMock.zscore.mockResolvedValue(String(Date.now() / 1000 - 5));
    redisMock.eval.mockResolvedValueOnce(null);
    expect(await getIpBlock('93.184.216.34')).toEqual({ blocked: false });
    expect(redisMock.zrem).not.toHaveBeenCalled();
  });

  it('keeps an automatic block that was renewed during expiry cleanup', async () => {
    redisMock.zscore.mockResolvedValue(String(Date.now() / 1000 - 5));
    redisMock.eval.mockResolvedValueOnce(String(Date.now() / 1000 + 59.5));
    expect(await getIpBlock('93.184.216.34')).toEqual({
      blocked: true, permanent: false, retryAfterSeconds: 60,
    });
  });

  it('fails open when Redis is down', async () => {
    redisMock.sismember.mockRejectedValue(new Error('down'));
    expect(await getIpBlock('93.184.216.34')).toEqual({ blocked: false });
  });
});

// Admin blocks: stored and matched in the one canonical spelling (the visitor
// key uses the same), and an admin can never lock themselves or everyone out.
describe('blockIp / unblockIp — one spelling, no self-lockout', () => {
  const ADMIN_IP = '198.51.100.9';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getRedis).mockReturnValue(redisMock as never);
    redisMock.get.mockResolvedValue(null);
    redisMock.eval.mockResolvedValue(1);
    vi.mocked(prisma.blockedIp.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.blockedIp.findMany).mockResolvedValue([]);
    vi.mocked(prisma.blockedIp.create).mockImplementation((async ({ data }: { data: { ip: string } }) => ({
      id: 'b1', ip: data.ip, reason: null, blockedBy: 'admin-1', createdAt: new Date(),
    })) as never);
  });

  it('stores any spelling of an address in its canonical form (IPv6 as its /64), in the DB and in Redis', async () => {
    // First read: the "already blocked?" check (nothing yet); second: the list published after the insert.
    vi.mocked(prisma.blockedIp.findMany).mockResolvedValueOnce([]).mockResolvedValueOnce([{ ip: '2001:db8::' }] as never);
    const blocked = await blockIp('2001:0DB8:0000::0001', 'admin-1', undefined, ADMIN_IP);
    // Stored as its /64 (IPv6 /64 counting, 18 Dec 2026): the address and its canonical spelling both land there.
    expect(blocked.ip).toBe('2001:db8::');
    expect(redisMock.eval).toHaveBeenCalledWith(
      expect.any(String), 2, 'blocked_ips', 'blocked_ips:revision', '', expect.any(String), '2001:db8::',
    );

    await blockIp('::ffff:203.0.113.7', 'admin-1', undefined, ADMIN_IP);
    expect(vi.mocked(prisma.blockedIp.create).mock.calls[1]?.[0]).toMatchObject({ data: { ip: '203.0.113.7' } });
  });

  it("refuses the admin's own address, however it is written", async () => {
    await expect(blockIp(`::ffff:${ADMIN_IP}`, 'admin-1', undefined, ADMIN_IP)).rejects.toMatchObject({
      statusCode: 422,
      code: 'CANNOT_BLOCK_OWN_IP',
    });
    expect(prisma.blockedIp.create).not.toHaveBeenCalled();
  });

  it.each(['10.0.0.5', '192.168.1.1', '127.0.0.1', '::1'])('refuses the private/reserved address %s', async (ip) => {
    await expect(blockIp(ip, 'admin-1', undefined, ADMIN_IP)).rejects.toMatchObject({
      statusCode: 422,
      code: 'IP_NOT_BLOCKABLE',
    });
  });

  it('answers 409 for an address already blocked, and for a parallel duplicate insert', async () => {
    vi.mocked(prisma.blockedIp.findMany).mockResolvedValueOnce([{ id: 'b0', ip: '203.0.113.7' }] as never);
    await expect(blockIp('203.0.113.7', 'admin-1', undefined, ADMIN_IP)).rejects.toMatchObject({
      statusCode: 409,
      code: 'IP_ALREADY_BLOCKED',
    });

    vi.mocked(prisma.blockedIp.create).mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }));
    await expect(blockIp('203.0.113.8', 'admin-1', undefined, ADMIN_IP)).rejects.toMatchObject({
      statusCode: 409,
      code: 'IP_ALREADY_BLOCKED',
    });
  });

  it('unblocks by the canonical form, in the DB and both Redis lists', async () => {
    vi.mocked(prisma.blockedIp.findMany).mockResolvedValueOnce([{ id: 'b1', ip: '203.0.113.7' }] as never);
    await unblockIp('::FFFF:203.0.113.7');
    expect(prisma.blockedIp.deleteMany).toHaveBeenCalledWith({ where: { ip: { in: ['203.0.113.7'] } } });
    expect(redisMock.eval).toHaveBeenCalledWith(
      expect.any(String), 2, 'blocked_ips', 'blocked_ips:revision', '', expect.any(String),
    );
    expect(redisMock.zrem).toHaveBeenCalledWith('auto_blocked_ips', '203.0.113.7');
  });
});

// IPv6 /64 counting (18 Dec 2026): a visitor with a /64 can send every request from a new address in it, so every
// counter, ban and block works on the /64 (addressKey), never on the single address.
describe('IPv6: one /64 is one address for strikes, bans and blocks', () => {
  const NET = '2a01:4f8:1:2::';
  const ADMIN_IP6 = '2a01:4f8:9:9::1';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getRedis).mockReturnValue(redisMock as never);
    redisMock.get.mockResolvedValue(null);
    redisMock.eval.mockResolvedValue(1);
    redisMock.sismember.mockResolvedValue(0);
    redisMock.zscore.mockResolvedValue(null);
    vi.mocked(prisma.blockedIp.findMany).mockResolvedValue([]);
    vi.mocked(prisma.blockedIp.create).mockImplementation((async ({ data }: { data: { ip: string } }) => ({
      id: 'b1', ip: data.ip, reason: null, blockedBy: 'admin-1', createdAt: new Date(),
    })) as never);
  });

  it('counts strikes from every address of one /64 on one counter, and bans the /64', async () => {
    redisMock.incr.mockResolvedValueOnce(1).mockResolvedValueOnce(20);
    await recordRateLimitViolation('2a01:4f8:1:2::1');
    await recordRateLimitViolation('2a01:4f8:1:2:ffff::2', { method: 'POST', route: '/api/v1/x' });
    expect(redisMock.incr.mock.calls).toEqual([[`rl_violations:${NET}`], [`rl_violations:${NET}`]]);
    expect(redisMock.zadd).toHaveBeenCalledWith('auto_blocked_ips', expect.any(Number), NET);
    expect(vi.mocked(sendOpsAlert).mock.calls[0]?.[1]).toEqual({ dedupeKey: `ip-block:${NET}` });
  });

  it('checks a visitor by their /64 in both block lists', async () => {
    await getIpBlock('2a01:4f8:1:2::99');
    expect(redisMock.sismember).toHaveBeenCalledWith('blocked_ips', NET);
    expect(redisMock.zscore).toHaveBeenCalledWith('auto_blocked_ips', NET);
  });

  it('stores a block typed as one IPv6 address as its /64', async () => {
    const blocked = await blockIp('2a01:4f8:1:2::5', 'admin-1', undefined, ADMIN_IP6);
    expect(blocked.ip).toBe(NET);
  });

  it("refuses an address in the admin's own /64: a manual block stops everyone, the admin included", async () => {
    await expect(blockIp('2a01:4f8:9:9::77', 'admin-1', undefined, ADMIN_IP6)).rejects.toMatchObject({
      statusCode: 422,
      code: 'CANNOT_BLOCK_OWN_IP',
    });
    expect(prisma.blockedIp.create).not.toHaveBeenCalled();
  });

  it('answers 409 when a row from before this change already blocks an address of that /64', async () => {
    vi.mocked(prisma.blockedIp.findMany).mockResolvedValueOnce([{ id: 'b0', ip: '2a01:4f8:1:2::5' }] as never);
    await expect(blockIp('2a01:4f8:1:2::77', 'admin-1', undefined, ADMIN_IP6)).rejects.toMatchObject({
      statusCode: 409,
      code: 'IP_ALREADY_BLOCKED',
    });
  });

  it('unblocks every row of the /64 (an old full-address row would block it again) and only those', async () => {
    vi.mocked(prisma.blockedIp.findMany).mockResolvedValueOnce([
      { id: 'b1', ip: NET }, { id: 'b2', ip: '2a01:4f8:1:2::5' }, { id: 'b3', ip: '2a01:4f8:1:3::5' },
    ] as never);
    await unblockIp('2a01:4f8:1:2::77');
    expect(prisma.blockedIp.deleteMany).toHaveBeenCalledWith({ where: { ip: { in: [NET, '2a01:4f8:1:2::5'] } } });
    // The automatic list: the /64 key, and the address an automatic ban from before this change was stored under.
    expect(redisMock.zrem).toHaveBeenCalledWith('auto_blocked_ips', NET, '2a01:4f8:1:2::77');
  });

  // Review finding: an old row such as `::2` (blockable before) has the reserved key `::`, which is also loopback
  // `::1`'s key. Published, it would answer 403 to the server's own local health checks.
  it('never publishes a private or reserved key built from an old row', async () => {
    vi.mocked(prisma.blockedIp.findMany).mockResolvedValueOnce([{ ip: '::2' }, { ip: '203.0.113.7' }] as never);
    await syncBlockedIpsToRedis();
    expect(redisMock.eval).toHaveBeenCalledWith(
      expect.any(String), 2, 'blocked_ips', 'blocked_ips:revision', '', expect.any(String), '203.0.113.7',
    );
  });

  it('publishes each stored row as its /64, once', async () => {
    vi.mocked(prisma.blockedIp.findMany).mockResolvedValueOnce([{ ip: '2a01:4f8:1:2::5' }, { ip: NET }, { ip: '203.0.113.7' }] as never);
    await syncBlockedIpsToRedis();
    expect(redisMock.eval).toHaveBeenCalledWith(
      expect.any(String), 2, 'blocked_ips', 'blocked_ips:revision', '', expect.any(String), NET, '203.0.113.7',
    );
  });
});

it('reads MySQL again when another replica wins the block publication', async () => {
  vi.clearAllMocks();
  vi.mocked(getRedis).mockReturnValue(redisMock as never);
  redisMock.get.mockResolvedValueOnce('previous').mockResolvedValueOnce('current');
  redisMock.eval.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
  vi.mocked(prisma.blockedIp.findMany)
    .mockResolvedValueOnce([{ ip: '198.51.100.72' }] as never)
    .mockResolvedValueOnce([{ ip: '198.51.100.73' }] as never);

  await syncBlockedIpsToRedis();

  expect(redisMock.eval).toHaveBeenNthCalledWith(
    2, expect.any(String), 2, 'blocked_ips', 'blocked_ips:revision', 'current', expect.any(String), '198.51.100.73',
  );
});

describe('pruneExpiredAutoBlocks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getRedis).mockReturnValue(redisMock as never);
  });

  it('removes every automatic block whose end time has passed, and says how many', async () => {
    redisMock.zremrangebyscore.mockResolvedValue(3);
    await expect(pruneExpiredAutoBlocks(1_700_000_000)).resolves.toBe(3);
    expect(redisMock.zremrangebyscore).toHaveBeenCalledWith('auto_blocked_ips', '-inf', 1_700_000_000);
  });

  it('does nothing and reports 0 when Redis is down (fail-open)', async () => {
    redisMock.zremrangebyscore.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(pruneExpiredAutoBlocks()).resolves.toBe(0);
  });
});

// The request guard fix (Tornike, 17 Dec 2026): XG's office was banned on the aiCHATS server for 49 minutes and nobody
// knew until the client complained. A ban now tells the ops chat, and the door lets signed-in people through an
// automatic ban (a manual block still stops everyone).
describe('a ban tells the ops chat', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getRedis).mockReturnValue(redisMock as never);
  });

  it('tells the ops chat once when it bans, naming the server, the address and what was hit', async () => {
    redisMock.incr.mockResolvedValue(20);

    await recordRateLimitViolation('81.16.252.7', { method: 'POST', route: '/api/v1/users/me' });

    expect(redisMock.zadd).toHaveBeenCalledOnce();
    expect(sendOpsAlert).toHaveBeenCalledOnce();
    const [text, options] = vi.mocked(sendOpsAlert).mock.calls[0]!;
    expect(text).toContain('auto-banned an address');
    expect(text).toContain('81.16.252.7');
    expect(text).toContain('POST /api/v1/users/me');
    expect(text).toContain('60 min');
    expect(options).toEqual({ dedupeKey: 'ip-block:81.16.252.7' });
  });

  it('does not alert while an address is only collecting strikes', async () => {
    redisMock.incr.mockResolvedValue(3);
    await recordRateLimitViolation('81.16.252.7', { method: 'POST', route: '/api/v1/users/me' });
    expect(sendOpsAlert).not.toHaveBeenCalled();
  });

  it('escapes what it was hit with before it reaches Telegram HTML', async () => {
    redisMock.incr.mockResolvedValue(20);
    await recordRateLimitViolation('81.16.252.7', { method: 'POST', route: '/x/<b>bold</b>&' });
    const [text] = vi.mocked(sendOpsAlert).mock.calls[0]!;
    expect(text).toContain('/x/&lt;b&gt;bold&lt;/b&gt;&amp;');
    expect(text).not.toContain('<b>bold</b>');
  });
});

describe('ipBlockRefusal: what the door answers for a block', () => {
  it('lets everyone through when the address is not blocked', () => {
    expect(ipBlockRefusal({ blocked: false }, false)).toBeNull();
    expect(ipBlockRefusal({ blocked: false }, true)).toBeNull();
  });

  it('stops everyone, signed in or not, at a manual (permanent) block', () => {
    for (const signedIn of [false, true]) {
      const refusal = ipBlockRefusal({ blocked: true, permanent: true }, signedIn);
      expect(refusal).toMatchObject({ statusCode: 403, code: 'IP_BLOCKED', message: 'Access from your network is blocked.' });
    }
  });

  it('lets a signed-in person through an automatic ban', () => {
    expect(ipBlockRefusal({ blocked: true, permanent: false, retryAfterSeconds: 3600 }, true)).toBeNull();
  });

  it('refuses an anonymous caller at an automatic ban and says when to come back', () => {
    const refusal = ipBlockRefusal({ blocked: true, permanent: false, retryAfterSeconds: 3600 }, false);
    expect(refusal).toMatchObject({
      statusCode: 403, code: 'IP_BLOCKED', retryAfterSeconds: 3600,
      message: 'Too many requests from your network. Try again in 60 minutes.',
    });
  });
});
