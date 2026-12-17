/**
 * Operator alert → the internal Telegram alert chat (the same bot and chat as the aiCHATS server).
 *
 * Added with the request guard fix (17 Dec 2026): on a server built on this template, a customer's whole office was
 * auto-banned for 49 minutes and the owner learned it from the customer. The first caller is the IP auto-block
 * (libs/ip-block.ts). Point TELEGRAM_ALERT_BOT_TOKEN / TELEGRAM_ALERT_CHAT_ID at your own ops chat.
 *
 * Contract (same as aiCHATS's libs/observability/ops-alert.ts):
 * - Never throws. Returns true when the alert went out (or an earlier one in the dedup window covers it), false when
 *   it is not configured or delivery failed. Callers may ignore the result.
 * - Config-gated silent no-op: with TELEGRAM_ALERT_BOT_TOKEN or TELEGRAM_ALERT_CHAT_ID unset nothing is sent, so dev,
 *   CI and tests raise no alert.
 * - `text` is sent verbatim with `parse_mode: HTML`; callers escape anything request-derived.
 * - Optional dedup: `opts.dedupeKey` collapses repeats to one alert per OPS_ALERT_DEDUP_WINDOW_SECONDS (Redis SET NX EX).
 *
 * Why native fetch and not libs/http.ts: the Bot API puts the bot token IN THE URL PATH. A self-contained sender
 * behaves the same whatever an httpClient logs: a failure logs only the HTTP status or the error's
 * class name, never the URL or the error object (a network error's message can quote the URL). Sentry drops
 * api.telegram.org telemetry for the same reason (libs/observability/sentry.ts).
 */

import { env } from '@config/env.js';
import { logger } from '@libs/logger.js';
import { getRedis } from '@libs/redis.js';

const TELEGRAM_API_BASE = 'https://api.telegram.org/bot';

/** An alert must never hold up the code that raised it for long; the caller does not wait for it anyway. */
const SEND_TIMEOUT_MS = 5_000;

// One alert per dedupeKey per this window. Short on purpose: it guards against the same event firing twice, not
// long-term suppression.
const OPS_ALERT_DEDUP_WINDOW_SECONDS = 60;

function dedupRedisKey(dedupeKey: string): string {
  return `ops-alert:notify:tg:${dedupeKey}`;
}

export interface SendOpsAlertOptions {
  /** When set, a second alert with the same key within the dedup window is skipped (Redis SET NX EX). */
  dedupeKey?: string;
}

/**
 * Send an operator alert to the internal Telegram alert chat. Never throws.
 *
 * @param text  Message body, sent verbatim with `parse_mode: HTML`. Pre-escape untrusted values.
 * @param opts  Optional `{ dedupeKey }` to suppress repeats within the dedup window.
 */
export async function sendOpsAlert(text: string, opts?: SendOpsAlertOptions): Promise<boolean> {
  try {
    const token = env.TELEGRAM_ALERT_BOT_TOKEN;
    const chatId = env.TELEGRAM_ALERT_CHAT_ID;
    if (!token || !chatId) return false;

    if (opts?.dedupeKey) {
      const acquired = await getRedis().set(dedupRedisKey(opts.dedupeKey), '1', 'EX', OPS_ALERT_DEDUP_WINDOW_SECONDS, 'NX');
      if (!acquired) {
        logger.debug({ dedupeKey: opts.dedupeKey, action: 'ops_alert_deduped' }, '[OPS-ALERT] Operator alert deduped (within window)');
        return true;
      }
    }

    const body: Record<string, unknown> = { chat_id: chatId, text, parse_mode: 'HTML' };
    if (typeof env.TELEGRAM_ALERT_TOPIC_ID === 'number' && env.TELEGRAM_ALERT_TOPIC_ID > 0) {
      body.message_thread_id = env.TELEGRAM_ALERT_TOPIC_ID;
    }

    const response = await fetch(`${TELEGRAM_API_BASE}${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!response.ok) {
      logger.warn({ status: response.status, action: 'ops_alert_error' }, '[OPS-ALERT] Telegram refused the operator alert');
      return false;
    }
    logger.info({ action: 'ops_alert_sent' }, '[OPS-ALERT] Operator alert sent');
    return true;
  } catch (err) {
    // Only the class name: a fetch error's message or cause can quote the URL, which carries the bot token.
    logger.warn(
      { errorName: err instanceof Error ? err.name : typeof err, action: 'ops_alert_error' },
      '[OPS-ALERT] Failed to send operator alert; the calling path is unaffected',
    );
    return false;
  }
}

// Re-exported only so tests can assert the chosen window without reaching into the module internals.
export const __OPS_ALERT_DEDUP_WINDOW_SECONDS = OPS_ALERT_DEDUP_WINDOW_SECONDS;
