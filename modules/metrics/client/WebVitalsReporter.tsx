'use client';

import { useCallback, useRef, useState } from 'react';
import { useReportWebVitals } from 'next/web-vitals';
import { env } from '@/lib/env';
import { metricsPageGroup } from './metrics.pages';

export function WebVitalsReporter(): null {
  // Web Vitals describe a document visit. A subsequent SPA navigation must
  // not relabel an earlier navigation's LCP or interaction measurements.
  const [visit] = useState(() => typeof window === 'undefined' ? null : {
    page: metricsPageGroup(window.location.pathname),
    sampled: Math.random() < env.NEXT_PUBLIC_METRICS_SAMPLE_RATE,
  });
  const seen = useRef(new Set<string>());
  const send = useCallback<Parameters<typeof useReportWebVitals>[0]>(({ name, value }) => {
    if (!visit?.sampled || (name !== 'LCP' && name !== 'INP' && name !== 'CLS')) return;
    // React may replay the observer effect and create a new ID for the same
    // navigation. Count each vital once per document, including bfcache restores.
    if (seen.current.has(name)) return;
    seen.current.add(name);

    // Anonymous, best-effort delivery: skip the credentialed client and its
    // refresh/retry hooks. Retrying an uncertain send would double count.
    void fetch(`${env.NEXT_PUBLIC_API_BASE_URL.replace(/\/$/, '')}/metrics/web-vitals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'omit',
      // Same-origin submissions can otherwise send the page, including its query.
      referrerPolicy: 'no-referrer',
      keepalive: true,
      body: JSON.stringify({ page: visit.page, samples: [{ kind: name.toLowerCase(), value }] }),
    }).catch(() => {});
  }, [visit]);
  useReportWebVitals(send);
  return null;
}
