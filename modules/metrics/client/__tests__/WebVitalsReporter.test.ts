// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { WebVitalsReporter } from '../WebVitalsReporter';

type Sample = { name: string; id: string; value: number };
const fixture = vi.hoisted(() => ({
  callback: undefined as ((sample: Sample) => void) | undefined,
  env: { NEXT_PUBLIC_API_BASE_URL: 'http://localhost:8000/api/v1', NEXT_PUBLIC_METRICS_SAMPLE_RATE: 1 },
}));
vi.mock('next/web-vitals', () => ({
  useReportWebVitals: (callback: (sample: Sample) => void) => { fixture.callback = callback; },
}));
vi.mock('@/lib/env', () => ({ env: fixture.env }));

async function mount(rate: number) {
  fixture.env.NEXT_PUBLIC_METRICS_SAMPLE_RATE = rate;
  window.history.replaceState({}, '', '/');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const send = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', send);
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  await act(async () => root.render(createElement(WebVitalsReporter)));
  return { send, unmount: async () => {
    await act(async () => root.unmount());
    element.remove();
  } };
}

afterEach(() => vi.unstubAllGlobals());

it('sends one anonymous measurement per vital and retains its document page group', async () => {
  const { send, unmount } = await mount(1);
  try {
    window.history.pushState({}, '', '/account/a-private-id?token=local-fixture');
    fixture.callback?.({ name: 'LCP', id: 'fixture-1', value: 160 });
    fixture.callback?.({ name: 'LCP', id: 'fixture-1', value: 180 });
    // React development effect replay can attach two observers with
    // different metric IDs to the same document.
    fixture.callback?.({ name: 'LCP', id: 'second-observer', value: 160 });
    fixture.callback?.({ name: 'TTFB', id: 'fixture-2', value: 30 });
    expect(send).toHaveBeenCalledExactlyOnceWith('http://localhost:8000/api/v1/metrics/web-vitals', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      keepalive: true,
      body: '{"page":"home","samples":[{"kind":"lcp","value":160}]}',
    });
  } finally {
    await unmount();
  }
});

it('keeps browser collection off at a zero sample rate', async () => {
  const { send, unmount } = await mount(0);
  try {
    fixture.callback?.({ name: 'LCP', id: 'fixture-1', value: 160 });
    expect(send).not.toHaveBeenCalled();
  } finally {
    await unmount();
  }
});
