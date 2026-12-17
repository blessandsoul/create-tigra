/**
 * Sentry (error tracking) — env-gated, INERT by default.
 *
 * With no `SENTRY_DSN` set, `initSentry()` short-circuits and the SDK is never
 * initialized. `Sentry.captureException(...)` elsewhere is a safe no-op when the
 * SDK is uninitialized, so the rest of the app needs no DSN-presence guards.
 *
 * Never hardcode a DSN here or anywhere — it comes only from the environment.
 */
import * as Sentry from '@sentry/node';
import type { Event } from '@sentry/node';
import { env } from '@config/env.js';
import { logger } from '@libs/logger.js';

let initialized = false;

const URL_FIELDS = new Set([
  'url', 'url.full', 'http.url', 'http.target', 'referer', 'referrer',
  'http.request.header.referer', 'http.request.header.referrer', 'from', 'to',
]);
const HTTP_FIELDS = new Set(['http.request.method', 'http.method', 'http.response.status_code', 'http.status_code', 'status_code']);
const SAFE_REQUEST_HEADERS = new Set(['referer', 'referrer']);

/** A raw URL can carry private path segments as well as query parameters. */
function safeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.origin;
  } catch { /* Relative or malformed URL. */ }
  return '(url omitted)';
}

/** Keep HTTP dimensions and sanitized URLs. Arbitrary bags may hold bodies or SQL. */
function scrubData(data: Record<string, unknown> | undefined): void {
  if (!data) return;
  for (const [key, value] of Object.entries(data)) {
    const lower = key.toLowerCase();
    if (typeof value === 'string' && URL_FIELDS.has(lower)) {
      data[key] = safeUrl(value);
    } else if (!HTTP_FIELDS.has(lower) || (typeof value !== 'number' && typeof value !== 'string')) {
      delete data[key];
    }
  }
}

/** Shared privacy contract for the generated API server and Next.js app. */
export function scrubSentryEvent<T extends Event>(event: T): T {
  delete event.user;
  delete event.extra;
  delete event.message;
  delete event.logentry;

  const request = event.request;
  if (request) {
    delete request.data;
    delete request.cookies;
    delete request.query_string;
    delete request.env;
    if (request.url) request.url = safeUrl(request.url);
    if (request.headers) {
      for (const [name, value] of Object.entries(request.headers)) {
        if (SAFE_REQUEST_HEADERS.has(name.toLowerCase())) request.headers[name] = safeUrl(value);
        else delete request.headers[name];
      }
    }
  }

  if (event.tags) {
    const { reqId, route } = event.tags;
    event.tags = { reqId, route };
  }
  if (event.transaction && event.transaction_info?.source !== 'route') event.transaction = '(request)';
  for (const exception of event.exception?.values ?? []) {
    exception.value = 'Exception details omitted';
    delete exception.mechanism?.data;
    for (const frame of exception.stacktrace?.frames ?? []) {
      delete frame.vars;
      delete frame.abs_path;
      delete frame.pre_context;
      delete frame.context_line;
      delete frame.post_context;
    }
  }
  for (const crumb of event.breadcrumbs ?? []) {
    delete crumb.message;
    scrubData(crumb.data as Record<string, unknown> | undefined);
  }
  for (const span of event.spans ?? []) {
    // Descriptions can hold SQL or a path assembled from customer data.
    delete span.description;
    scrubData(span.data as Record<string, unknown> | undefined);
  }
  const trace = event.contexts?.trace;
  if (event.contexts) event.contexts = trace ? { trace } : undefined;
  scrubData(trace?.data as Record<string, unknown> | undefined);
  return event;
}

/**
 * Initialize Sentry only when a DSN is configured.
 *
 * Call this as early as possible in the process lifecycle (top of server.ts),
 * BEFORE the app is built, so error capture is active before any request is
 * handled. A missing DSN is a clean no-op (no throw).
 */
export function initSentry(): void {
  if (initialized) return;

  if (!env.SENTRY_DSN) {
    // No DSN → stay inert. One quiet debug line; nothing in prod logs at info.
    logger.debug('[OBSERVABILITY] Sentry disabled (no DSN)');
    return;
  }

  Sentry.init({
    dsn: env.SENTRY_DSN,
    tracesSampleRate: env.SENTRY_TRACES_SAMPLE_RATE,
    environment: env.SENTRY_ENVIRONMENT,
    // Never attach IPs/user identity automatically.
    sendDefaultPii: false,
    // Don't even buffer incoming request bodies (default 'medium' = 10 KB,
    // which would include login/register/password-change payloads).
    integrations: [
      Sentry.httpIntegration({ maxIncomingRequestBodySize: 'none' }),
      // Keep tracing, but let our handler capture the exception with the route
      // and request ID. An automatic capture wins the SDK's deduplication race.
      Sentry.fastifyIntegration({ shouldHandleError: () => false }),
    ],
    // Last line of defence for anything another integration still attaches.
    // Telemetry of the ops alert's Telegram call is dropped whole: its bot token sits in the URL path
    // (libs/observability/ops-alert.ts).
    beforeSend: (event) => (containsTelegramBotUrl(event) ? null : scrubSentryEvent(event)),
    beforeSendTransaction: (event) => (containsTelegramBotUrl(event) ? null : scrubSentryEvent(event)),
    beforeBreadcrumb: (breadcrumb) => (containsTelegramBotUrl(breadcrumb) ? null : breadcrumb),
  });

  initialized = true;
  logger.info(`[OBSERVABILITY] Sentry enabled [${env.SENTRY_ENVIRONMENT}]`);
}

export { Sentry };

/**
 * Telemetry of a Telegram Bot API call. The bot token is part of the URL path (`/bot<token>/sendMessage`), so any
 * breadcrumb, span or event naming that host could carry it. Unserializable context fails closed.
 */
export function containsTelegramBotUrl(value: unknown): boolean {
  try { return /api\.telegram\.org/i.test(JSON.stringify(value) ?? ''); }
  catch { return true; }
}
