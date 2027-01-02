import { useCallback, useEffect, useState } from 'react';

/**
 * Code that is loaded when it is first needed, and then stays. `load` is one
 * function for the whole file, such as `() => import('./Panel')`.
 *
 * Not `React.lazy`, which keeps a failed load for good: when a new version was
 * installed after the page was opened, the file is gone, and the place where the
 * code belongs has to say so. `retry` asks for it again, and so does the next need
 * after `needed` was false.
 */
export function useLoadedCode<T>(load: () => Promise<T>, needed: boolean): { code: T | null; failed: boolean; retry(): void } {
  const [code, setCode] = useState<T | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!needed) setFailed(false);
  }, [needed]);

  useEffect(() => {
    if (!needed || failed || code !== null) return;
    let gone = false;
    load().then(
      // In a function: the code is often a component, and a state setter calls a function.
      (loaded) => { if (!gone) setCode(() => loaded); },
      (err: unknown) => {
        console.error('[useLoadedCode] could not load a part of the page', err);
        if (!gone) setFailed(true);
      },
    );
    return () => { gone = true; };
  }, [load, needed, failed, code]);

  const retry = useCallback(() => setFailed(false), []);
  return { code, failed, retry };
}
