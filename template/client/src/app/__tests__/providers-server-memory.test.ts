import { createElement, type ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { useQuery } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// They need the Next router and add nothing to this question.
vi.mock('@/components/common/SmoothNavigationProvider', () => ({
  SmoothNavigationProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/features/auth/components/AuthInitializer', () => ({
  AuthInitializer: ({ children }: { children: ReactNode }) => children,
}));

import { Providers } from '../providers';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function PageWithData(): ReactNode {
  useQuery({ queryKey: ['item'], queryFn: async () => 'item' });
  return 'page';
}

/*
 * On the server every page gets its own query client. A `gcTime` in minutes starts a timer there, and the timer keeps
 * the finished page in memory until it fires: a crawler on a live site made that hundreds of MB (28 Dec 2026).
 */
it('leaves no timer behind after a page is rendered on the server', () => {
  const html = renderToString(createElement(Providers, null, createElement(PageWithData)));

  expect(html).toContain('page');
  expect(vi.getTimerCount()).toBe(0);
});
