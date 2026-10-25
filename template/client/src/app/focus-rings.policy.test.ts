import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Guard: focus rings show only for keyboard users. jsdom cannot evaluate `:focus-visible` or cascade layers, so this
 * pins the wiring and the CSS (proven in a real browser on iAI, 2026-10-25); lib/input-modality.test.ts covers the
 * mode switching itself.
 */
const src = join(__dirname, '..');
const read = (path: string): string => readFileSync(join(src, path), 'utf8').replace(/\r\n/g, '\n');
const globals = read('app/globals.css');

describe('focus rings are keyboard-only', () => {
  it('the root layout starts in pointer mode and mounts the tracker', () => {
    const layout = read('app/layout.tsx');
    expect(layout).toMatch(/<html[^>]*data-input="pointer"/u);
    expect(layout).toMatch(/<InputModalityTracker\s*\/>/u);
  });

  it('Tailwind focus-visible utilities never fire in pointer mode, except on text fields', () => {
    const variant = globals.match(/@custom-variant focus-visible \(([^\n]+)\);/u)?.[1] ?? '';
    expect(variant).toContain('&:focus-visible');
    expect(variant).toContain(":not([data-input='pointer'] *)");
    for (const field of ['textarea', 'select', "[contenteditable]:not([contenteditable='false'])", 'input:not(']) {
      expect(variant).toContain(field);
    }
  });

  it('a global rule outside every cascade layer drops plain-CSS focus outlines in pointer mode', () => {
    const rule = globals.match(/\nhtml\[data-input='pointer'\] :focus:not\([^{]+\{\s*outline: none !important;\s*\}/u);
    expect(rule).not.toBeNull();
    const before = globals.slice(0, rule!.index);
    expect((before.match(/\{/gu) ?? []).length).toBe((before.match(/\}/gu) ?? []).length);
  });

  it('no UI kit component draws a ring on plain :focus (it would show on every mouse click)', () => {
    const offenders = readdirSync(join(src, 'components/ui')).filter((file) => file.endsWith('.tsx'))
      .filter((file) => /(^|[\s"'`])focus:(ring|outline-(?!hidden|none))/u.test(read(`components/ui/${file}`)));
    expect(offenders).toEqual([]);
  });
});
