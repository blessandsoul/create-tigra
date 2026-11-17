// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';

import { onPeerSessionChange, sessionRevision } from '../session-events';

it('detects peer changes and a missed revision when the tab returns', () => {
  localStorage.clear();
  const changed = vi.fn();
  const stop = onPeerSessionChange(changed);
  const key = 'tigra:session-revision';
  localStorage.setItem(key, 'first-change');
  window.dispatchEvent(new StorageEvent('storage', { key }));
  window.dispatchEvent(new StorageEvent('storage', { key }));
  expect(changed).toHaveBeenCalledTimes(1);
  localStorage.setItem(key, 'missed-change');
  window.dispatchEvent(new Event('pageshow'));
  expect(changed).toHaveBeenCalledTimes(2);
  expect(sessionRevision()).toBe('missed-change');
  stop();
  localStorage.setItem(key, 'after-cleanup');
  window.dispatchEvent(new Event('focus'));
  expect(changed).toHaveBeenCalledTimes(2);
});
