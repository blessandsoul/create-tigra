import { beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * The ops alert bot token travels in the Telegram URL path (https://api.telegram.org/bot<token>/sendMessage). Sentry's
 * outbound-request tracing records URLs as breadcrumbs and spans, so on the day Sentry is switched on every alert would
 * hand the token to a third party. Anything naming api.telegram.org is dropped (request guard fix, 17 Dec 2026).
 */
const sentry = vi.hoisted(() => ({ init: vi.fn(), httpIntegration: vi.fn(() => ({})), fastifyIntegration: vi.fn(() => ({})) }));
vi.mock('@sentry/node', () => sentry);
vi.mock('@config/env.js', () => ({
  env: { SENTRY_DSN: 'https://public@example.invalid/1', SENTRY_TRACES_SAMPLE_RATE: 1, SENTRY_ENVIRONMENT: 'test' },
}));
vi.mock('@libs/logger.js', () => ({ logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { initSentry } from '../sentry.js';

type Filter = (value: Record<string, unknown>) => unknown;
let options: { beforeBreadcrumb: Filter; beforeSend: Filter; beforeSendTransaction: Filter };

beforeEach(() => {
  initSentry();
  options = sentry.init.mock.calls[0]![0] as typeof options;
});

const TELEGRAM_URL = 'https://api.telegram.org/bot111:ALERT-bottoken/sendMessage';

describe('Sentry never carries the Telegram alert URL', () => {
  it('drops a breadcrumb of the Telegram call', () => {
    expect(options.beforeBreadcrumb({ category: 'http', data: { url: TELEGRAM_URL, method: 'POST' } })).toBeNull();
  });

  it('drops a transaction whose spans include the Telegram call', () => {
    expect(options.beforeSendTransaction({ spans: [{ description: `POST ${TELEGRAM_URL}` }] })).toBeNull();
  });

  it('drops an error event that mentions the Telegram call', () => {
    expect(options.beforeSend({ breadcrumbs: [{ data: { url: TELEGRAM_URL } }] })).toBeNull();
  });

  it('keeps unrelated telemetry', () => {
    const crumb = { category: 'http', data: { url: 'https://graph.facebook.com/v26.0/me', method: 'GET' } };
    expect(options.beforeBreadcrumb(crumb)).toBe(crumb);
    // Kept (scrubbed by scrubSentryEvent, which removes free-text fields), never dropped.
    expect(options.beforeSend({ level: 'error', tags: { area: 'storage' } })).toMatchObject({ level: 'error' });
  });
});
