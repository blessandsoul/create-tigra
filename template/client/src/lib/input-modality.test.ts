// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { installInputModality } from './input-modality';

/**
 * Focus rings are for keyboard users. Radix menus and selects move focus by script after a mouse click
 * whose default they cancel, so Chrome reports `:focus-visible` and every keyboard ring showed for mouse users. The
 * page records how the owner last interacted (`<html data-input>`) and the CSS hides focus rings in "pointer" mode.
 */
let uninstall: () => void;
const mode = (): string | null => document.documentElement.getAttribute('data-input');
const key = (target: Element, keyName: string, init: KeyboardEventInit = {}): void => {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: keyName, bubbles: true, ...init }));
};

beforeEach(() => {
  document.body.innerHTML = '<button id="b">B</button><textarea id="t"></textarea><input id="i" type="text">'
    + '<input id="c" type="checkbox"><div id="e" contenteditable="true"></div>';
  document.documentElement.removeAttribute('data-input');
  uninstall = installInputModality(document);
});
afterEach(() => { uninstall(); });

describe('installInputModality', () => {
  it('starts in pointer mode, so nothing shows a ring before the first key press', () => {
    expect(mode()).toBe('pointer');
  });

  it('switches to keyboard on Tab and on navigation keys outside text fields', () => {
    key(document.getElementById('b')!, 'Tab');
    expect(mode()).toBe('keyboard');
    document.getElementById('b')!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(mode()).toBe('pointer');
    for (const name of ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Escape']) {
      document.documentElement.setAttribute('data-input', 'pointer');
      key(document.getElementById('b')!, name);
      expect(mode(), name).toBe('keyboard');
    }
    // A checkbox is not a text field: arrows there are focus navigation.
    document.documentElement.setAttribute('data-input', 'pointer');
    key(document.getElementById('c')!, 'ArrowDown');
    expect(mode()).toBe('keyboard');
  });

  it('typing, arrows and Enter inside a text field never switch to keyboard', () => {
    for (const id of ['t', 'i', 'e']) {
      for (const name of ['a', 'Enter', ' ', 'ArrowLeft', 'ArrowDown', 'Home', 'Escape', 'Backspace']) {
        key(document.getElementById(id)!, name);
        expect(mode(), `${id} ${name}`).toBe('pointer');
      }
    }
    // Tab moves focus out of the field: that is keyboard navigation.
    key(document.getElementById('t')!, 'Tab');
    expect(mode()).toBe('keyboard');
  });

  it('ignores shortcuts with Ctrl, Alt or Meta and lone modifier keys', () => {
    for (const init of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
      key(document.getElementById('b')!, 'ArrowDown', init);
      expect(mode()).toBe('pointer');
    }
    for (const name of ['Shift', 'Control', 'Alt', 'Meta']) key(document.getElementById('b')!, name);
    expect(mode()).toBe('pointer');
  });

  it('a pointer press anywhere returns to pointer mode (mouse, touch or pen)', () => {
    key(document.getElementById('b')!, 'Tab');
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(mode()).toBe('pointer');
  });

  it('uninstall removes the listeners', () => {
    uninstall();
    key(document.getElementById('b')!, 'Tab');
    expect(mode()).toBe('pointer');
    uninstall = (): void => undefined;
  });
});
