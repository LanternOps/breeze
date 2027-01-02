import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

type Kind = 'read' | 'preview' | 'revoke' | 'bundle';

export interface TokenRequests {
  /** Whether a request of this kind runs for this token. Another token's requests do not count. */
  isRunning(kind: Kind, tokenId: string): boolean;
  /** Runs `work` and holds the token's buttons for as long as it takes. */
  run<R>(kind: Kind, tokenId: string, work: () => Promise<R>): Promise<R>;
  /** Call before a read is sent; hand the number to `takes` with its answer. */
  ask(): number;
  /** Whether an answer may be shown. One asked for before the token's newest change is dropped. */
  takes(tokenId: string, asked: number): boolean;
  /** The token was changed here, now: every read still under way is older. */
  changed(tokenId: string): void;
}

/** The requests of the recovery tokens on screen, each token on its own. */
export function useTokenRequests(): TokenRequests {
  const [running, setRunning] = useState<readonly string[]>([]);
  const clock = useRef(0);
  const newest = useRef(new Map<string, number>());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const run = useCallback(async <R,>(kind: Kind, tokenId: string, work: () => Promise<R>): Promise<R> => {
    const key = `${kind}:${tokenId}`;
    setRunning((all) => [...all, key]);
    try {
      return await work();
    } finally {
      // One of two equal requests that ends leaves the other one running.
      if (mounted.current) {
        setRunning((all) => {
          const first = all.indexOf(key);
          return all.filter((_, index) => index !== first);
        });
      }
    }
  }, []);
  const ask = useCallback(() => ++clock.current, []);
  const takes = useCallback((tokenId: string, asked: number) => {
    if (asked < (newest.current.get(tokenId) ?? 0)) return false;
    newest.current.set(tokenId, asked);
    return true;
  }, []);
  const changed = useCallback((tokenId: string) => {
    newest.current.set(tokenId, ++clock.current);
  }, []);
  const isRunning = useCallback((kind: Kind, tokenId: string) => running.includes(`${kind}:${tokenId}`), [running]);

  return useMemo(() => ({ isRunning, run, ask, takes, changed }), [isRunning, run, ask, takes, changed]);
}
