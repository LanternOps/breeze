import { useCallback, useEffect, useRef, useState } from 'react';
import { readUntilAnswered, type CheckState, type OutcomeCheck } from '../lib/outcomeCheck';

/** `gone`: the component has left, or the check was stopped; there is nothing more to do. Null: it may not be read. */
export type CheckAnswer<T> = { value: T } | null | 'gone';

/**
 * `readUntilAnswered` for a component: `state` is null while nothing is being
 * checked. `OutcomeNotice` shows it. The check ends with the component.
 */
export function useOutcomeCheck() {
  const [state, setState] = useState<CheckState | null>(null);
  const current = useRef<OutcomeCheck<unknown> | null>(null);
  const stop = useCallback(() => {
    const check = current.current;
    current.current = null;
    check?.stop();
    setState(null);
  }, []);
  useEffect(() => stop, [stop]);
  const check = useCallback(async <T>(read: () => Promise<T>): Promise<CheckAnswer<T>> => {
    stop();
    const mine = readUntilAnswered(read, setState);
    current.current = mine;
    const answer = await mine.answer;
    if (current.current !== mine) return 'gone';
    current.current = null;
    setState(null);
    return answer;
  }, [stop]);
  const retry = useCallback(() => current.current?.retry(), []);
  return { state, check, retry, stop };
}
