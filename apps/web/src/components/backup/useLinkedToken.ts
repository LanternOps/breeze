import { useCallback, useEffect, useRef, useState } from 'react';

/** What a read by ID came to. `missing`: the server has no such token for this organization. */
export type LinkedTokenRead = 'found' | 'missing' | 'failed';

/**
 * A token that the address names and that is not among the loaded ones: it can
 * lie behind them, so it is read by its ID, once. `ready`: the first read of
 * the list has ended.
 */
export function useLinkedToken({ id, loaded, ready, read }: {
  id: string;
  loaded: boolean;
  ready: boolean;
  read: (id: string) => Promise<LinkedTokenRead>;
}): { state: 'reading' | 'missing' | 'failed' | null; retry: () => void } {
  const [ended, setEnded] = useState<{ id: string; as: LinkedTokenRead } | null>(null);
  const newest = useRef(0);
  const start = useCallback(async (tokenId: string) => {
    const mine = ++newest.current;
    setEnded(null);
    const as = await read(tokenId);
    // Another token was opened meanwhile, or this one asked for again.
    if (mine === newest.current) setEnded({ id: tokenId, as });
  }, [read]);
  const wanted = ready && id !== '' && !loaded;
  useEffect(() => {
    if (wanted) void start(id);
    return () => { newest.current += 1; };
  }, [wanted, id, start]);

  const as = ended?.id === id ? ended.as : null;
  const state = id === '' || loaded || as === 'found' ? null : as ?? 'reading';
  return { state, retry: useCallback(() => void start(id), [start, id]) };
}
