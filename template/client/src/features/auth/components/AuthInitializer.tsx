'use client';

import type React from 'react';
import { useEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import { useQueryClient } from '@tanstack/react-query';

import { usePathname } from 'next/navigation';

import { toast } from 'sonner';

import { useAppDispatch, useAppSelector } from '@/store/hooks';
import { useAppRouter } from '@/hooks/useAppRouter';
import { onPeerSessionChange, onSessionEnded, publishSessionChange } from '@/lib/api/session-events';
import { ROUTES } from '@/lib/constants/routes';
import { isErrorCode, isLimitError, ERROR_CODES } from '@/lib/utils/error';
import { isAuthPath, isProtectedPath } from '@/lib/utils/paths';
import { getSafeRedirectPath } from '@/lib/utils/security';
import { hasSessionMarker } from '@/lib/utils/session-marker';
import { useCurrentUser } from '../hooks/useCurrentUser';
import { clearSessionState, useSessionTransition } from '../hooks/useSessionTransition';

const DEACTIVATED_MESSAGE = 'This account has been deactivated. Contact support if you think this is a mistake.';
// One toast however many places notice the ban at once.
const DEACTIVATED_TOAST_ID = 'account-deactivated';

// Protected pages and sign-in pages: one list each, shared with the proxy
// (lib/constants/routes.ts), matched by whole path segments (lib/utils/paths.ts).
// On sign-in pages getMe() never fires: there is no session to hydrate yet, and
// it would only start the 401 → refresh → fail chain.

interface AuthInitializerProps {
  children: React.ReactNode;
}

interface HttpLikeError {
  response?: { status?: number };
}

export const AuthInitializer = ({ children }: AuthInitializerProps): React.ReactElement => {
  const pathname = usePathname();
  const router = useAppRouter();
  const dispatch = useAppDispatch();
  const queries = useQueryClient();
  const { signOut } = useSessionTransition();
  const { isLoggingOut, logoutFailed } = useAppSelector((state) => state.auth);
  const reloading = useRef(false);

  useEffect(
    () => onPeerSessionChange(() => {
      if (reloading.current) return;
      reloading.current = true;
      // Remove the previous screen before requesting a fresh document.
      flushSync(() => clearSessionState(dispatch, queries, true));
      const { pathname: currentPath, search, hash } = window.location;
      if (isProtectedPath(currentPath) && !hasSessionMarker()) {
        const from = new URLSearchParams({ from: currentPath + search + hash });
        window.location.replace(ROUTES.LOGIN + '?' + from);
      } else if (isAuthPath(currentPath) && hasSessionMarker()) {
        const from = new URLSearchParams(search).get('from');
        window.location.replace(getSafeRedirectPath(from) ?? ROUTES.DASHBOARD);
      } else {
        window.location.reload();
      }
    }),
    [dispatch, queries],
  );

  // The API client reports a session that ended (expired, absent at start-up,
  // or the account banned mid-session; lib/api/session-events.ts). Clear the
  // signed-in user so every screen shows the signed-out state at once.
  useEffect(
    () =>
      onSessionEnded((reason) => {
        clearSessionState(dispatch, queries, reason !== 'signed-out');
        if (reason !== 'signed-out') publishSessionChange();
        if (reason === 'deactivated') toast.error(DEACTIVATED_MESSAGE, { id: DEACTIVATED_TOAST_ID });
        if (reason === 'deactivated' || (reason === 'signed-out' && isProtectedPath(window.location.pathname))) {
          window.location.replace(ROUTES.LOGIN);
        }
      }),
    [dispatch, queries]
  );

  // Skip getMe() on auth pages, during logout, and whenever this browser holds
  // no session marker: then there is no session to ask about, and an anonymous
  // visitor would pay two failing calls (me 401, refresh 401) per page view
  // and window focus, enough on a shared IP to hit the refresh rate limit.
  // React Query handles deduping, refetch-on-focus, and invalidation —
  // any mutation that touches the current user (profile update, role change,
  // avatar upload) should call:
  //   queryClient.invalidateQueries({ queryKey: authKeys.me() })
  // to refresh Redux state automatically.
  const enabled = !isAuthPath(pathname) && !isLoggingOut && hasSessionMarker();

  const { error } = useCurrentUser({ enabled });

  useEffect(() => {
    if (!error) return;
    if (!isProtectedPath(pathname)) return;
    // Rate limited or network blocked: the session may be fine, so stay put. The
    // global toast already says how long to wait (lib/api/axios.config.ts).
    if (isLimitError(error)) return;

    const status = (error as HttpLikeError)?.response?.status;
    if (status === 401 || status === 403) {
      if (isErrorCode(error, ERROR_CODES.ACCOUNT_DEACTIVATED)) {
        toast.error(DEACTIVATED_MESSAGE, { id: DEACTIVATED_TOAST_ID });
      } else if (isErrorCode(error, ERROR_CODES.EMAIL_NOT_VERIFIED)) {
        toast.error('Please verify your email address before signing in.');
      }
      router.push(ROUTES.LOGIN);
    }
  }, [error, pathname, router]);

  if (isLoggingOut) {
    return <main className="p-6" aria-live="polite">
      {logoutFailed
        ? <button type="button" onClick={() => void signOut()}>Sign-out failed. Retry sign-out</button>
        : <p>Updating your session…</p>}
    </main>;
  }

  return <>{children}</>;
};
