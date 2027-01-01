import { useEffect, useRef, useState } from 'react';

/**
 * Copy text to the clipboard on the person's press, and say "Copied" on the
 * button that did it for two seconds. A failure is never thrown: `failed`
 * names the button until the next press, for the view to say so. Only the
 * newest press decides what is said.
 */
export function useCopy(): {
  copied: string | null;
  failed: string | null;
  copy: (which: string, text: string) => Promise<void>;
} {
  const [copied, setCopied] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const newest = useRef(0);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = async (which: string, text: string) => {
    const press = ++newest.current;
    setFailed(null);
    try {
      await navigator.clipboard.writeText(text);
      if (press === newest.current) setCopied(which);
    } catch (err) {
      console.warn('[assist] could not copy', err);
      if (press !== newest.current) return;
      setCopied(null);
      setFailed(which);
    }
  };

  return { copied, failed, copy };
}
