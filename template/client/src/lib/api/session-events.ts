/**
 * How the API client tells the app that the session ended. The client never
 * imports the Redux store (each visitor gets their own store, see
 * store/index.ts); AuthInitializer listens here and clears the signed-in user.
 *
 * Reasons:
 *  - 'expired': a real call found the session dead (the refresh was refused).
 *    The API client also sends the browser to the sign-in page.
 *  - 'signed-out': the start-up "who am I" check found no live session.
 *  - 'deactivated': the account was banned while signed in (403
 *    ACCOUNT_DEACTIVATED); the cookies were cleared through the logout route.
 */
export type SessionEndReason = 'expired' | 'signed-out' | 'deactivated';

type Listener = (reason: SessionEndReason) => void;

const listeners = new Set<Listener>();

const REVISION_KEY = 'tigra:session-revision';
let inMemoryRevision: string | null = null;
let useMemoryRevision = false;

/** An opaque notification only. The API remains the source of identity. */
export function sessionRevision(): string | null {
  if (typeof window === 'undefined') return null;
  if (useMemoryRevision) return inMemoryRevision;
  try {
    return window.localStorage.getItem(REVISION_KEY) ?? inMemoryRevision;
  } catch {
    return inMemoryRevision;
  }
}

/** Call after credentials have changed, before navigating away. */
export function publishSessionChange(): void {
  const revision = crypto.randomUUID?.() ?? Date.now().toString(36) + Math.random().toString(36);
  inMemoryRevision = revision;
  try {
    window.localStorage.setItem(REVISION_KEY, revision);
  } catch {
    // Same-tab response cancellation still works when storage is disabled.
    useMemoryRevision = true;
  }
}

/** Storage covers active tabs. Checking on return covers suspended tabs. */
export function onPeerSessionChange(listener: () => void): () => void {
  let seen = sessionRevision();
  const check = (): void => {
    const current = sessionRevision();
    if (current === seen) return;
    seen = current;
    listener();
  };
  const onStorage = (event: StorageEvent): void => {
    if (event.key === REVISION_KEY) check();
  };
  const onVisible = (): void => {
    if (document.visibilityState === 'visible') check();
  };
  window.addEventListener('storage', onStorage);
  window.addEventListener('focus', check);
  window.addEventListener('pageshow', check);
  document.addEventListener('visibilitychange', onVisible);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener('focus', check);
    window.removeEventListener('pageshow', check);
    document.removeEventListener('visibilitychange', onVisible);
  };
}

/** Subscribe; returns the unsubscribe function (fits a useEffect cleanup). */
export function onSessionEnded(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function emitSessionEnded(reason: SessionEndReason): void {
  for (const listener of [...listeners]) listener(reason);
}
