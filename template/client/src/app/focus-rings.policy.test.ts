import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const src = join(__dirname, '..');
const read = (path: string): string => readFileSync(join(src, path), 'utf8');

/** Guard the scaffold wiring and keep the primitives from reintroducing a second focus indicator.
 * Computed outlines, geometry, and transitions are checked in Chromium because jsdom cannot render them. */
describe('shared inset focus outline', () => {
  it('starts in pointer mode and mounts the input modality tracker', () => {
    const layout = read('app/layout.tsx');
    expect(layout).toMatch(/<html[^>]*data-input="pointer"/u);
    expect(layout).toMatch(/<InputModalityTracker\s*\/>/u);
  });

  it('keeps the default outline width and style together on the root', () => {
    const globals = read('app/globals.css');
    expect(globals).toMatch(/:root[ \t]*\{[ \t]*--tigra-focus-width:[^;\r\n]+;[ \t]*--tigra-focus-style:[^;\r\n]+;[ \t]*\}/u);
  });

  it('keeps competing focus rings, outlines and shadows out of the UI primitives', () => {
    const directory = 'components/ui';
    const focusPaint = /(?:^|[\s"'`])(?:[\w-]+:)*(?:focus|focus-visible|focus-within|aria-invalid):(?:ring|outline|shadow)(?=[-\s"'`])/u;
    const offenders = readdirSync(join(src, directory))
      .filter(file => file.endsWith('.tsx') && focusPaint.test(read(directory + '/' + file)));
    expect(offenders).toEqual([]);
  });
});
