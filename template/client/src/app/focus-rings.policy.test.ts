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

  it('keyboard focus is one style everywhere: a 1px accent edge on the element and a faint tint, never outside it', () => {
    const rule = globals.match(/\nhtml\[data-input='keyboard'\] :focus-visible:not\(([^{]+)\) \{([^}]+)\}/u);
    expect(rule).not.toBeNull();
    const [, excluded, body] = rule!;
    expect(body).toContain('outline: 1px solid var(--ring) !important;');
    expect(body).toContain('outline-offset: -1px !important;');
    // `transparent` first: Tailwind's build copies the FIRST colour of a color-mix() into a fallback for browsers
    // without it; `var(--ring)` first would fill the whole control with the accent there.
    expect(body).toMatch(/box-shadow: inset 0 0 0 100vmax color-mix\(in srgb, transparent \d+%, var\(--ring\)\) !important;/u);
    // Menus and select options keep their highlight only; programmatic focus targets are not tab stops.
    for (const part of ["[role='menuitem']", "[role='option']", "[tabindex='-1']", 'textarea']) expect(excluded).toContain(part);
    const before = globals.slice(0, rule!.index);
    expect((before.match(/\{/gu) ?? []).length).toBe((before.match(/\}/gu) ?? []).length);
  });

  it('filled controls add a page-coloured line inside the edge instead of the tint', () => {
    // The primary fill equals --ring here, so the accent edge alone would vanish on a primary button.
    const filled = globals.match(/\nhtml\[data-input='keyboard'\] :is\(([^{]+)\):focus-visible \{([^}]+)\}/u);
    expect(filled).not.toBeNull();
    for (const part of ["[data-slot='button'][data-variant='default']", "[data-slot='button'][data-variant='destructive']"]) {
      expect(filled![1]).toContain(part);
    }
    expect(filled![2].trim()).toBe('box-shadow: inset 0 0 0 2px var(--background) !important;');
    // Same specificity as the general rule, so it must come after it to win.
    expect(filled!.index).toBeGreaterThan(globals.indexOf("\nhtml[data-input='keyboard'] :focus-visible:not("));
  });

  it('no UI kit component draws a ring on plain :focus (it would show on every mouse click)', () => {
    const offenders = readdirSync(join(src, 'components/ui')).filter((file) => file.endsWith('.tsx'))
      .filter((file) => /(^|[\s"'`])focus:(ring|outline-(?!hidden|none))/u.test(read(`components/ui/${file}`)));
    expect(offenders).toEqual([]);
  });
});
