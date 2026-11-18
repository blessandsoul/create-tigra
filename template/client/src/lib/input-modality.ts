/**
 * How the visitor last interacted with the page, kept on `<html data-input="pointer" | "keyboard">`.
 * The shared focus policy uses this for navigation controls. Text entry keeps its outline in either mode.
 *
 * Why the browser's own `:focus-visible` is not enough: Radix menus and selects cancel the default of the mouse press
 * on their trigger and then move focus by script (into the menu, then to the item under the pointer). Chrome then has
 * no record of mouse use and reports `:focus-visible`, so every keyboard ring appeared for mouse users until their
 * first ordinary click on the page (reproduced in Chrome, also on a blank page without Radix).
 *
 * Rules:
 * - Any pointer press (mouse, touch, pen) means "pointer".
 * - Tab means "keyboard" everywhere; arrows, Home/End, PageUp/PageDown and Escape mean "keyboard" outside text fields,
 *   where they navigate focus (menus, tabs, radio groups). Typing, Enter and caret keys in a text field do not: the
 *   owner is writing, not navigating. Shortcuts with Ctrl/Alt/Meta and lone modifier keys change nothing.
 * - The server renders "pointer" (app/layout.tsx), so nothing shows a ring before the first key press; a keyboard
 *   user's first Tab switches the mode before focus moves (keydown precedes the focus change).
 */
export type InputModality = 'pointer' | 'keyboard';

const NAVIGATION_KEYS = new Set(['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Escape']);
/** Input types that are not text fields: arrows there move focus or a value, like any other control. */
const NON_TEXT_INPUTS = new Set(['button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'file', 'color', 'image']);

/** True for elements where keys type or move a caret (they keep their focus look in every mode). */
function isTextField(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  if (target instanceof HTMLInputElement) return !NON_TEXT_INPUTS.has(target.type);
  // The attribute, not `isContentEditable` (missing in jsdom); `closest` also covers keys from inside an editor.
  return target.closest('[contenteditable]:not([contenteditable="false"])') !== null;
}

/** Starts tracking on `doc` (capture phase, so a component that stops propagation cannot hide the interaction) and
 * returns a function that stops it. Sets "pointer" at once. */
export function installInputModality(doc: Document): () => void {
  const root = doc.documentElement;
  const set = (mode: InputModality): void => {
    if (root.getAttribute('data-input') !== mode) root.setAttribute('data-input', mode);
  };
  const onPointerDown = (): void => set('pointer');
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    if (event.key === 'Tab' || (NAVIGATION_KEYS.has(event.key) && !isTextField(event.target))) set('keyboard');
  };
  set('pointer');
  doc.addEventListener('pointerdown', onPointerDown, true);
  doc.addEventListener('keydown', onKeyDown, true);
  return () => {
    doc.removeEventListener('pointerdown', onPointerDown, true);
    doc.removeEventListener('keydown', onKeyDown, true);
  };
}
