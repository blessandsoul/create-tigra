/**
 * Privacy filter for browser and Next.js server Sentry events. Keep this
 * contract in step with the API server under src/libs/observability/sentry.ts.
 * The type-only import keeps the SDK out of this module's bundle.
 */
import type { Event } from '@sentry/nextjs';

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
