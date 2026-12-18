'use client';

import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * A terminal-style command line with a Copy button (welcome page). Black in light mode, a raised near-black in dark
 * mode, from theme tokens only. The label turns into "Copied" for a moment after a successful copy; when the
 * clipboard refuses (rare on localhost, which is a secure context), the command stays selectable as plain text.
 */
export function CopyCommand({ command }: { command: string }): React.ReactElement {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const copy = useCallback(async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1400);
    } catch {
      // Clipboard unavailable: the command is still visible and selectable.
    }
  }, [command]);

  return (
    // On a narrow phone the command wraps at its spaces (min-w-0 lets it shrink), so nothing is hidden and the Copy
    // button stays in view; it always copies the exact one-line command.
    <div className="mt-2 flex items-center gap-3 rounded-[10px] bg-foreground py-2.5 pr-2.5 pl-4 font-mono text-[13px] text-background dark:border dark:border-border dark:bg-accent dark:text-foreground">
      <code className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <span aria-hidden="true" className="text-background/50 select-none dark:text-foreground/50">$ </span>
        {command}
      </code>
      <button
        type="button"
        onClick={copy}
        className="shrink-0 rounded-md bg-background/10 px-2.5 py-1.5 font-sans text-xs font-medium text-background transition-colors md:hover:bg-background/20 dark:bg-foreground/10 dark:text-foreground dark:md:hover:bg-foreground/20"
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}
