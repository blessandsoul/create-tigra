// Keep this matcher and the server's METRICS_PAGE_GROUPS allowlist in sync.
// Match dynamic routes to a stable group, never pass through a pathname.
export function metricsPageGroup(pathname: string): string {
  return pathname === '/' ? 'home' : 'other';
}
