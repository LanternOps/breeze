import { useCallback, useEffect, useState } from 'react';

/**
 * The question before a bulk action, with the records it was asked for: what is
 * sent is what the question named, also when rows are ticked, read again or
 * gone behind it. A question of another organization (`scope`) is closed.
 * `settled` is the shared list's `settledRows`: what an action was carried out on.
 */
export function useAskedRows<Kind extends string, Row>(scope: string, rowsOf: (ids: readonly string[]) => Row[]) {
  const [question, setQuestion] = useState<{ kind: Kind; ids: string[]; rows: Row[]; scope: string } | null>(null);
  const [settled, setSettled] = useState<{ rowIds: string[] } | null>(null);
  // For good: the question does not come back with the organization.
  useEffect(() => { setQuestion((q) => (q?.scope === scope ? q : null)); }, [scope]);
  const ask = useCallback((kind: Kind, ids: string[]) => setQuestion({ kind, ids, rows: rowsOf(ids), scope }), [scope, rowsOf]);
  const close = useCallback(() => setQuestion(null), []);
  const untick = useCallback((rowIds: string[]) => setSettled({ rowIds }), []);
  return { asked: question?.scope === scope ? question : null, ask, close, settled, untick };
}
