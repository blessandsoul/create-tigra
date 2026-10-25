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
    // Hand-styled fills count too (the welcome page's links are `bg-primary` anchors, not the UI kit's Button).
    for (const part of ["[data-slot='button'][data-variant='default']", "[data-slot='button'][data-variant='destructive']",
      '.bg-primary', '.bg-destructive']) {
      expect(filled![1]).toContain(part);
    }
    expect(filled![2].trim()).toBe('box-shadow: inset 0 0 0 2px var(--background) !important;');
    // Same specificity as the general rule, so it must come after it to win.
    expect(filled!.index).toBeGreaterThan(globals.indexOf("\nhtml[data-input='keyboard'] :focus-visible:not("));
  });

  it('text fields show focus by their border turning accent, never a glow outside the field', () => {
    // Text fields keep a focus look for mouse users too (you need to see where you type), so it follows the same
    // "nothing outside the element" rule: accent border on focus, red border when invalid, no ring.
    const input = read('components/ui/input.tsx');
    expect(input).toContain('focus-visible:border-ring');
    expect(input).toContain('aria-invalid:border-destructive');
    expect(input).not.toMatch(/focus-visible:ring|aria-invalid:ring/u);
  });

  it('a focused invalid field keeps its red border and gets a faint red tint, so focus stays visible', () => {
    // The red border is the same with or without focus; without the old red glow, the tint is what marks focus.
    const rule = globals.match(/\n:is\(([^{]+)\)\[aria-invalid='true'\]:focus-visible \{([^}]+)\}/u);
    expect(rule).not.toBeNull();
    for (const field of ['textarea', 'select', 'input:not(']) expect(rule![1]).toContain(field);
    expect(rule![2]).toMatch(/box-shadow: inset 0 0 0 100vmax color-mix\(in srgb, transparent \d+%, var\(--destructive\)\) !important;/u);
  });

  it('no UI kit component draws a ring on plain :focus (it would show on every mouse click)', () => {
    const offenders = readdirSync(join(src, 'components/ui')).filter((file) => file.endsWith('.tsx'))
      .filter((file) => /(^|[\s"'`])focus:(ring|outline-(?!hidden|none))/u.test(read(`components/ui/${file}`)));
    expect(offenders).toEqual([]);
  });
});
