import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ─── Mocks ──────────────────────────────────────────────────
// The sender's own logic (config guard, optional dedup, optional topic id, error swallow, quiet logs) runs for real.
// Redis, the Bot API (global fetch) and env are stubbed at the boundaries. `mockEnv` is mutated per test so the same
// module can be exercised configured and unconfigured.
// The request guard fix (17 Dec 2026): sent with fetch, and nothing it logs may carry the URL, because the URL
// carries the bot token. Same file as the aiNOW servers built on this template.

const logged = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('@libs/logger.js', () => ({ logger: logged }));

const redisSet = vi.fn();
vi.mock('@libs/redis.js', () => ({
  getRedis: vi.fn(() => ({ set: redisSet })),
}));

const mockEnv: Record<string, unknown> = {};
vi.mock('@config/env.js', () => ({
  get env(): Record<string, unknown> {
    return mockEnv;
  },
}));

// ─── Imports (after mocks) ──────────────────────────────────

import { sendOpsAlert, __OPS_ALERT_DEDUP_WINDOW_SECONDS } from '../ops-alert.js';

const BOT_TOKEN = '111:ALERT-bottoken';
const fetchMock = vi.fn();

function sentBody(call = 0): Record<string, unknown> {
  const init = fetchMock.mock.calls[call]![1] as { body: string };
  return JSON.parse(init.body) as Record<string, unknown>;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', fetchMock);
  redisSet.mockResolvedValue('OK');
  fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
  // Default: fully configured.
  mockEnv.TELEGRAM_ALERT_BOT_TOKEN = BOT_TOKEN;
  mockEnv.TELEGRAM_ALERT_CHAT_ID = '-1001234567890';
  mockEnv.TELEGRAM_ALERT_TOPIC_ID = undefined;
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('sendOpsAlert: silent no-op when unconfigured', () => {
  it('returns without sending when the alert bot token is unset', async () => {
    mockEnv.TELEGRAM_ALERT_BOT_TOKEN = undefined;
    await expect(sendOpsAlert('hello')).resolves.toBe(false);
    expect(redisSet).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns without sending when the alert chat id is unset', async () => {
    mockEnv.TELEGRAM_ALERT_CHAT_ID = undefined;
    await expect(sendOpsAlert('hello')).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('sendOpsAlert: sends when configured', () => {
  it('posts the verbatim text to the alert bot sendMessage with HTML mode', async () => {
    await expect(sendOpsAlert('<b>boom</b> error')).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`);
    expect(init.method).toBe('POST');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(sentBody()).toEqual({ chat_id: '-1001234567890', text: '<b>boom</b> error', parse_mode: 'HTML' });
  });

  it('includes message_thread_id when a topic id is configured', async () => {
    mockEnv.TELEGRAM_ALERT_TOPIC_ID = 42;
    await sendOpsAlert('hi');
    expect(sentBody().message_thread_id).toBe(42);
  });

  it('does not touch Redis when no dedupeKey is given (always sends)', async () => {
    await sendOpsAlert('hi');
    expect(redisSet).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('sendOpsAlert: optional dedup', () => {
  it('acquires the dedup slot with SET NX EX and the chosen window', async () => {
    await sendOpsAlert('hi', { dedupeKey: 'ip-block:81.16.252.7' });
    const [key, val, exFlag, ttl, nxFlag] = redisSet.mock.calls[0]!;
    expect(String(key)).toContain('ip-block:81.16.252.7');
    expect([val, exFlag, ttl, nxFlag]).toEqual(['1', 'EX', __OPS_ALERT_DEDUP_WINDOW_SECONDS, 'NX']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not send when the dedup slot is already taken (SET NX returns null)', async () => {
    redisSet.mockResolvedValue(null);
    await expect(sendOpsAlert('hi', { dedupeKey: 'k' })).resolves.toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('sendOpsAlert: never throws, never leaks the bot token', () => {
  it('resolves false when Telegram refuses, and logs only the status', async () => {
    fetchMock.mockResolvedValue(new Response('{"ok":false}', { status: 401 }));
    await expect(sendOpsAlert('hi')).resolves.toBe(false);
    expect(JSON.stringify(logged.warn.mock.calls)).toContain('401');
    expect(JSON.stringify([logged.warn.mock.calls, logged.error.mock.calls, logged.info.mock.calls])).not.toContain(BOT_TOKEN);
  });

  it('resolves false when the network call fails, without logging the error object (it can carry the URL)', async () => {
    fetchMock.mockRejectedValue(new TypeError(`fetch failed for https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`));
    await expect(sendOpsAlert('hi')).resolves.toBe(false);
    const everything = JSON.stringify([logged.warn.mock.calls, logged.error.mock.calls, logged.info.mock.calls, logged.debug.mock.calls]);
    expect(everything).not.toContain(BOT_TOKEN);
  });

  it('resolves false when Redis throws (dedup path)', async () => {
    redisSet.mockRejectedValue(new Error('redis down'));
    await expect(sendOpsAlert('hi', { dedupeKey: 'k' })).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
