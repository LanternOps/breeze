import { useCallback, useEffect, useRef, useState } from 'react';
import { readUntilAnswered, type CheckState, type OutcomeCheck } from '../lib/outcomeCheck';

/**
 * `gone`: the component left before an answer came. `stopped`: the person gave
 * it up. Null: it may not be read.
 */
export type CheckAnswer<T> = { value: T } | null | 'gone' | 'stopped';

/**
 * `readUntilAnswered` for a component: `state` is null while nothing is being
 * checked. `OutcomeNotice` shows it. The check ends with the component.
 */
export function useOutcomeCheck() {
  const [state, setState] = useState<CheckState | null>(null);
  const current = useRef<OutcomeCheck<unknown> | null>(null);
  const ended = useRef(new WeakMap<OutcomeCheck<unknown>, 'gone' | 'stopped'>());
  const stop = useCallback((how: 'gone' | 'stopped' = 'stopped') => {
    const check = current.current;
    if (!check) return;
    current.current = null;
    ended.current.set(check, how);
    check.stop();
    setState(null);
  }, []);
  useEffect(() => () => stop('gone'), [stop]);
  const check = useCallback(async <T>(read: () => Promise<T>): Promise<CheckAnswer<T>> => {
    stop();
    const mine = readUntilAnswered(read, setState);
    current.current = mine;
    const answer = await mine.answer;
    const how = ended.current.get(mine);
    if (how) return how;
    current.current = null;
    setState(null);
    return answer;
  }, [stop]);
  const retry = useCallback(() => current.current?.retry(), []);
  return { state, check, retry, stop };
}
