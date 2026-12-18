'use client';

import type React from 'react';
import { useCallback } from 'react';

import { useTheme } from 'next-themes';
import { Sun, Moon } from 'lucide-react';

import { cn } from '@/lib/utils';

/**
 * A round light/dark switch: shows a moon in light mode and a sun in dark mode.
 *
 * Both icons are rendered and CSS picks one through the `dark` class (set by next-themes on <html>), so the server
 * render and the first client render are identical: next-themes only knows the real theme in the browser, and
 * choosing the icon from `resolvedTheme` in JavaScript would flash or mismatch on hydration. The click reads
 * `resolvedTheme` (a "system" preference resolves to light or dark) and switches to the other one.
 */
export function ThemeToggle({ className }: { className?: string }): React.ReactElement {
  const { resolvedTheme, setTheme } = useTheme();

  const toggle = useCallback((): void => {
    setTheme(resolvedTheme === 'dark' ? 'light' : 'dark');
  }, [resolvedTheme, setTheme]);

  return (
    <button
      type="button"
      onClick={toggle}
      aria-label="Switch between light and dark mode"
      className={cn(
        'inline-flex size-10 items-center justify-center rounded-full border border-border bg-background text-foreground transition-colors active:scale-[0.97] md:hover:bg-accent',
        className,
      )}
    >
      <Moon className="size-[18px] dark:hidden" aria-hidden="true" />
      <Sun className="hidden size-[18px] dark:block" aria-hidden="true" />
    </button>
  );
}
