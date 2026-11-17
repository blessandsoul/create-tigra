import { describe, it, expect } from 'vitest';
import type { Event } from '@sentry/node';
import { scrubSentryEvent } from '../observability/sentry.js';

// Error events must never carry passwords, tokens or cookies to Sentry.

describe('scrubSentryEvent', () => {
  it('removes request body, cookies, auth headers and query strings', () => {
    const event: Event = {
      request: {
        url: 'https://api.example.test/api/v1/auth/reset-password?token=secret-reset-token',
        method: 'POST',
        data: '{"email":"a@example.test","password":"Plaintext-Passw0rd"}',
        cookies: { access_token: 'jwt-value', refresh_token: 'refresh-value' },
        query_string: 'token=secret-reset-token',
        headers: {
          Cookie: 'access_token=jwt-value; refresh_token=refresh-value',
          authorization: 'Bearer jwt-value',
          'X-Origin-Verify': 'origin-secret-value',
          'user-agent': 'vitest',
        },
      },
      breadcrumbs: [
        { category: 'http', data: { url: 'https://x.test/verify-account?token=abc', 'http.query': 'token=abc' } },
      ],
    };

    const scrubbed = scrubSentryEvent(event);
    const serialized = JSON.stringify(scrubbed);

    expect(serialized).not.toContain('Plaintext-Passw0rd');
    expect(serialized).not.toContain('jwt-value');
    expect(serialized).not.toContain('refresh-value');
    expect(serialized).not.toContain('origin-secret-value');
    expect(serialized).not.toContain('secret-reset-token');
    expect(serialized).not.toContain('token=abc');
    // Useful, non-secret context survives
    expect(scrubbed.request?.method).toBe('POST');
    expect(scrubbed.request?.url).toBe('https://api.example.test');
    expect(scrubbed.request?.headers).toEqual({});
  });

  it('strips tokens from the Referer header, trace data, span attributes and the transaction name', () => {
    // The browser SDK copies the page URL and the Referer into request headers
    // and span/trace attributes; reset/verify pages carry ?token=… there.
    const event: Event = {
      transaction: '/verify-account?token=txn-secret',
      request: { headers: { Referer: 'https://app.example.test/reset-password?token=referer-secret' } },
      contexts: {
        trace: {
          trace_id: 't',
          span_id: 's',
          data: {
            'url.full': 'https://app.example.test/reset-password?token=trace-secret',
            'http.request.header.referer': 'https://app.example.test/verify-account?token=trace-ref-secret',
            'http.query': 'token=trace-query-secret',
          },
        },
      },
      spans: [
        {
          span_id: 'x',
          trace_id: 't',
          start_timestamp: 0,
          data: { 'http.request.header.referer': 'https://app.example.test/x?token=span-secret' },
        },
      ],
    };

    const serialized = JSON.stringify(scrubSentryEvent(event));

    for (const secret of ['txn-secret', 'referer-secret', 'trace-secret', 'trace-ref-secret', 'trace-query-secret', 'span-secret']) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).toContain('https://app.example.test');
  });

  it('preserves event severity without forwarding a free-form message', () => {
    const event: Event = { message: 'boom', level: 'error' };
    expect(scrubSentryEvent(event)).toEqual({ level: 'error' });
  });

  it('keeps error structure and discards free-form private values', () => {
    const secret = 'fixture-private-diagnostic-data';
    const event: Event = {
      request: { url: `https://api.example.test/files/${secret}`, headers: { 'X-Custom-Credential': secret } },
      transaction: `GET /files/${secret}`,
      extra: { result: { password: secret } },
      user: { email: secret },
      exception: { values: [{ type: 'TypeError', value: secret }] },
      breadcrumbs: [{ category: 'console', message: secret, data: { payload: { token: secret } } }],
      spans: [{ trace_id: 'trace', span_id: 'span', start_timestamp: 1, description: secret, data: { 'db.statement': secret } }],
    };
    expect(JSON.stringify(scrubSentryEvent(event))).not.toContain(secret);
    expect(event.exception?.values?.[0]).toMatchObject({ type: 'TypeError' });
    expect(event.spans?.[0]).toMatchObject({ trace_id: 'trace', span_id: 'span' });
  });
});
