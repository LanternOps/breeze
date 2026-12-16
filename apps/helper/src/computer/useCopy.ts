import { useEffect, useState } from 'react';

/**
 * Copy text to the clipboard on the person's press, and say "Copied" on the
 * button that did it for two seconds. A failure is logged, never thrown.
 */
export function useCopy(): { copied: string | null; copy: (which: string, text: string) => Promise<void> } {
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = async (which: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(which);
    } catch (err) {
      console.warn('[assist] could not copy', err);
    }
  };

  return { copied, copy };
}
