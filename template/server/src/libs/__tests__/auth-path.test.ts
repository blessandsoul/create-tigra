import { describe, it, expect } from 'vitest';
import { isAuthPath } from '../auth-path.js';

describe('isAuthPath', () => {
  it('returns true for an auth route', () => {
    expect(isAuthPath({ url: '/api/v1/auth/login' })).toBe(true);
  });

  it('returns true when the auth route has a query string', () => {
    expect(isAuthPath({ url: '/api/v1/auth/login?next=/dashboard' })).toBe(true);
  });

  it('returns false for a non-auth route (it still feeds the auto-ban)', () => {
    expect(isAuthPath({ url: '/api/v1/widget/chat' })).toBe(false);
  });

  it('returns false for the bare /api/v1/auth prefix without a sub-path', () => {
    expect(isAuthPath({ url: '/api/v1/auth' })).toBe(false);
  });

  it('returns false for a non-auth path that only starts with "auth"', () => {
    expect(isAuthPath({ url: '/api/v1/auth-internal/health' })).toBe(false);
  });
});

describe('isAuthPath on a routed request (request guard security review, 17 Dec 2026)', () => {
  it('trusts the route the router matched over the raw URL (encoded or absolute targets)', () => {
    expect(isAuthPath({ url: '/api/v1/%61uth/login', routeOptions: { url: '/api/v1/auth/login' } } as never)).toBe(true);
    expect(isAuthPath({ url: 'http://example.test/api/v1/auth/login', routeOptions: { url: '/api/v1/auth/login' } } as never)).toBe(true);
  });

  it('is false for a matched route outside /api/v1/auth/, whatever the raw URL says', () => {
    expect(isAuthPath({ url: '/api/v1/auth/../users/me', routeOptions: { url: '/api/v1/users/me' } } as never)).toBe(false);
  });

  it('falls back to the raw path when nothing matched (404)', () => {
    expect(isAuthPath({ url: '/api/v1/auth/nope', routeOptions: { url: undefined } } as never)).toBe(true);
  });
});
