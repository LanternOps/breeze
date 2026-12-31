import { useMemo, useRef, useState } from 'react';

export interface RowWrites {
  /** The rows with a write under way, or written and not read again. */
  busy: ReadonlySet<string>;
  /** False when the row has one already: the press before the row is drawn as busy counts too. */
  begin(id: string): boolean;
  /** Written: the row stays busy until the read that follows shows it. */
  written(id: string): void;
  /** Nothing follows: the write failed, or its list is not on screen any more. */
  end(id: string): void;
  /** The newest read has ended. */
  settle(): void;
}

/** One write at a time per row, so that a second quick press does not send the same value again. */
export function useRowWrites(): RowWrites {
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const state = useRef(new Map<string, 'writing' | 'written'>());
  const calls = useMemo(() => {
    const show = () => setBusy(new Set(state.current.keys()));
    return {
      begin: (id: string) => {
        if (state.current.has(id)) return false;
        state.current.set(id, 'writing');
        show();
        return true;
      },
      written: (id: string) => { state.current.set(id, 'written'); },
      end: (id: string) => {
        state.current.delete(id);
        show();
      },
      settle: () => {
        const done = [...state.current].filter(([, step]) => step === 'written');
        if (done.length === 0) return;
        for (const [id] of done) state.current.delete(id);
        show();
      },
    };
  }, []);
  return useMemo(() => ({ busy, ...calls }), [busy, calls]);
}
