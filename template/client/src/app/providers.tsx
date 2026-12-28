'use client';

import type React from 'react';
import { useState } from 'react';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Provider as ReduxProvider } from 'react-redux';
import { ThemeProvider } from 'next-themes';
import { Toaster } from 'sonner';

import { SmoothNavigationProvider } from '@/components/common/SmoothNavigationProvider';
import { makeStore } from '@/store';
import { AuthInitializer } from '@/features/auth/components/AuthInitializer';
import { ERROR_CODES, isErrorCode, isLimitError } from '@/lib/utils/error';

export function Providers({
  children,
  nonce,
  hasSession = false,
}: {
  children: React.ReactNode;
  // Per-request CSP nonce from the proxy (src/proxy.ts, via the root layout). Forwarded to
  // next-themes so its inline anti-FOUC script is allowed under 'strict-dynamic'.
  nonce?: string;
  // The request carried the session marker (read by the root layout): seeds the
  // store so the first render, on the server too, is right (store/index.ts).
  hasSession?: boolean;
}): React.ReactElement {
  // Made once per visitor, never shared between requests (store/index.ts).
  const [store] = useState(() => makeStore({ hasSession }));
  // The state the server rendered with. react-redux hydrates from it, so a user
  // who arrives (the "who am I" answer) before part of the page has hydrated
  // cannot make that part disagree with the server HTML: without this a second
  // tab hit "Hydration failed: signed out vs signed in" (seen live). After
  // hydration the components re-render with the real state.
  const [serverState] = useState(() => store.getState());
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 30 * 1000,
            // No `gcTime` here. In the browser the default is already 5 minutes; on the server a
            // lifetime set by us starts a timer that keeps every finished page in memory until it
            // fires. Guarded by __tests__/providers-server-memory.test.ts.
            refetchOnWindowFocus: true,
            refetchOnMount: true,
            // One retry for flaky networks, but never for a "slow down" answer
            // (429 / IP_BLOCKED): a retry would only earn another strike toward
            // the server's IP auto-block. Nor for wrong input (422
            // VALIDATION_FAILED): the same request fails the same way.
            // Mutations never retry (React Query default).
            retry: (failureCount, error) =>
              !isLimitError(error) && !isErrorCode(error, ERROR_CODES.VALIDATION_FAILED) && failureCount < 1,
          },
        },
      })
  );

  return (
    <ReduxProvider store={store} serverState={serverState}>
      <QueryClientProvider client={queryClient}>
        <ThemeProvider
          attribute="class"
          defaultTheme="light"
          enableColorScheme={false}
          nonce={nonce}
        >
          <SmoothNavigationProvider>
            <AuthInitializer>
              {children}
            </AuthInitializer>
          </SmoothNavigationProvider>
          <Toaster position="top-right" richColors />
        </ThemeProvider>
      </QueryClientProvider>
    </ReduxProvider>
  );
}
