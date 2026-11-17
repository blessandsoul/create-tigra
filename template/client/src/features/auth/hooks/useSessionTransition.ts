'use client';

import { useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';

import { hardRedirect } from '@/lib/api/hard-redirect';
import { publishSessionChange, sessionRevision } from '@/lib/api/session-events';
import { ROUTES } from '@/lib/constants/routes';
import { useAppDispatch } from '@/store/hooks';
import type { AppDispatch } from '@/store';
import { authService } from '../services/auth.service';
import { blockSession, logout, markLogoutFailed } from '../store/authSlice';

/** Clear all account data before the next protected screen can mount. */
export function clearSessionState(dispatch: AppDispatch, queries: QueryClient, block = false): void {
  void queries.cancelQueries();
  queries.clear();
  dispatch(block ? blockSession() : logout());
}

export function useSessionTransition(): {
  completeSessionChange: (path: string) => void;
  signOut: () => Promise<void>;
} {
  const dispatch = useAppDispatch();
  const queries = useQueryClient();

  const completeSessionChange = useCallback((path: string): void => {
    clearSessionState(dispatch, queries, true);
    publishSessionChange();
    // The new document boots from the shared cookies. This also discards
    // the Next.js route cache for the previous account.
    hardRedirect(path);
  }, [dispatch, queries]);

  const signOut = useCallback(async (): Promise<void> => {
    const revision = sessionRevision();
    clearSessionState(dispatch, queries, true);
    try {
      await authService.logout();
      if (revision === sessionRevision()) completeSessionChange(ROUTES.LOGIN);
    } catch {
      // A network failure cannot revoke HttpOnly cookies. Keep this tab
      // blocked and let the user retry before notifying its peers.
      if (revision === sessionRevision()) dispatch(markLogoutFailed());
    }
  }, [completeSessionChange, dispatch, queries]);

  return { completeSessionChange, signOut };
}
