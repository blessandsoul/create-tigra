'use client';

import { useEffect } from 'react';

import { installInputModality } from '@/lib/input-modality';

/** Keeps `<html data-input>` current so focus rings show only for keyboard users (lib/input-modality.ts). Renders
 * nothing; mounted once in the root layout, which also server-renders the starting "pointer" mode. */
export function InputModalityTracker(): null {
  useEffect(() => installInputModality(document), []);
  return null;
}
