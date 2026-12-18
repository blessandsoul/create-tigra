'use client';

import type React from 'react';
import { useCallback } from 'react';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { isAxiosError } from 'axios';

import { apiClient } from '@/lib/api/axios.config';
import { cn } from '@/lib/utils';

import { askHealth, deriveStatus, type Probe, type StatusRow } from '../welcome-status';

/** Give up on a health route after this long: a dead API should not keep the card "checking" for 30 s. */
const PROBE_TIMEOUT_MS = 5000;

/**
 * Ask one public health route and time the answer. Never throws: a refused, failed or timed-out request becomes a
 * Probe with the HTTP status it got (503 for "not ready") or null for no answer at all.
 */
async function probe(path: string): Promise<Probe> {
  const started = performance.now();
  const ms = (): number => Math.round(performance.now() - started);
  try {
    const response = await apiClient.get<{ data?: unknown }>(path, { timeout: PROBE_TIMEOUT_MS, skipLimitToast: true });
    return { state: 'done', httpStatus: response.status, data: response.data?.data, ms: ms() };
  } catch (error) {
    const response = isAxiosError<{ data?: unknown }>(error) ? error.response : undefined;
    return { state: 'done', httpStatus: response?.status ?? null, data: response?.data?.data, ms: ms() };
  }
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One health route as a React Query: asked when the page opens and again on "Check again", never retried by React
 * Query. /health alone gets one second ask after a "degraded" answer (askHealth: a slow moment is not a warning).
 */
function useProbe(path: string): Probe {
  const { data } = useQuery({
    queryKey: ['welcome-status', path],
    queryFn: () => (path === '/health' ? askHealth(() => probe(path), pause) : probe(path)),
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  return data ?? { state: 'pending' };
}

/**
 * The welcome page's live check of the project: is the API up, is the database connected, is everything else
 * (Redis, memory) healthy. Rows and wording come from deriveStatus (welcome-status.ts, unit-tested).
 */
export function StackStatus(): React.ReactElement {
  const queryClient = useQueryClient();
  const status = deriveStatus({ live: useProbe('/live'), ready: useProbe('/ready'), health: useProbe('/health') });
  const checking = status.rows.some((row) => row.kind === 'checking');

  const checkAgain = useCallback((): void => {
    void queryClient.resetQueries({ queryKey: ['welcome-status'] });
  }, [queryClient]);

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card" aria-live="polite">
      <div className="divide-y divide-border">
        {status.rows.map((row) => (
          <StatusLine key={row.key} row={row} />
        ))}
      </div>
      <div className="flex items-center justify-between gap-3 border-t border-border bg-muted px-4 py-2.5 text-[13px] text-muted-foreground">
        <span>{status.summary}</span>
        <button
          type="button"
          onClick={checkAgain}
          disabled={checking}
          className="font-medium text-foreground underline-offset-4 disabled:opacity-50 md:hover:underline"
        >
          Check again
        </button>
      </div>
    </div>
  );
}

function StatusLine({ row }: { row: StatusRow }): React.ReactElement {
  const state =
    row.kind === 'ok'
      ? row.ms === null ? 'Running' : `${row.ms} ms`
      : row.kind === 'checking'
        ? 'Checking'
        : row.label;
  return (
    <div className="grid grid-cols-[14px_1fr_auto] items-center gap-x-3 gap-y-2 px-4 py-2.5 text-[13.5px]">
      <span
        aria-hidden="true"
        className={cn(
          'ml-0.5 size-2 rounded-full',
          row.kind === 'ok' && 'bg-success',
          row.kind === 'warn' && 'bg-warning',
          row.kind === 'down' && 'bg-destructive',
          row.kind === 'skipped' && 'bg-muted-foreground/30',
          row.kind === 'checking' && 'size-3 animate-spin border-[1.5px] border-muted-foreground border-t-transparent bg-transparent',
        )}
      />
      <span className="font-medium">
        {row.name}
        <span className="sr-only">, {state}</span>
      </span>
      <span aria-hidden="true" className="text-[12.5px] text-muted-foreground tabular-nums">{state}</span>
      {(row.kind === 'warn' || row.kind === 'down') && (
        <p className="col-span-2 col-start-2 rounded-lg bg-muted px-3 py-2 text-[13px] leading-relaxed text-foreground">
          {row.fix}
        </p>
      )}
    </div>
  );
}
