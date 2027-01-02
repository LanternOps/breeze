import { useCallback, useEffect, useRef, useState } from 'react';
import { readUntilAnswered, type CheckOptions, type CheckState, type OutcomeCheck } from '../lib/outcomeCheck';
import { registerLogoutHook } from '../stores/logoutHooks';

/**
 * `gone`: the component left before an answer came. `stopped`: the person gave
 * it up. Null: it may not be read.
 */
export type CheckAnswer<T> = { value: T } | null | 'gone' | 'stopped';

/** What was read, or null where nothing was: for a page to which the reason makes no difference. */
export const valueOf = <T,>(answer: CheckAnswer<T>): T | null =>
  (answer !== null && typeof answer === 'object' ? answer.value : null);

/**
 * `open`: the check is over and nobody knows; the notice stays until the next
 * press, and the button works. `absent`: it was read, and what was made is not
 * there yet; the button works, too.
 */
export type NoticeState = CheckState | 'open' | 'absent';

/** A second press could do it twice, so the button waits (`heldBy`). */
const isWaiting = (state: NoticeState | null) => state === 'checking' || state === 'unread' || state === 'retrying';

/**
 * Looks for what was made where it would show. Answers what to do when it is
 * there (say so, close the form), null when it is not, and throws when it could
 * not be read (`assertRead`).
 */
export type LookForIt = () => Promise<(() => void) | null>;

/** A message that waits for a page which is gone is not for the next person who signs in. */
let signOuts = 0;
registerLogoutHook(() => { signOuts += 1; });

/**
 * `readUntilAnswered` for a component: `state` is null while nothing is being
 * checked. `OutcomeNotice` shows it. The check ends with the component.
 *
 * `check` is for a page that decides itself what an answer means. A form that
 * makes something uses `begin`, `press` and `clear`.
 */
export function useOutcomeCheck() {
  const [state, setState] = useState<NoticeState | null>(null);
  const shown = useRef<NoticeState | null>(null);
  const show = useCallback((next: NoticeState | null) => {
    shown.current = next;
    setState(next);
  }, []);
  const current = useRef<OutcomeCheck<unknown> | null>(null);
  const ended = useRef(new WeakMap<OutcomeCheck<unknown>, 'gone' | 'stopped'>());
  const stop = useCallback((how: 'gone' | 'stopped' = 'stopped') => {
    const check = current.current;
    if (!check) { if (how === 'stopped') show(null); return; }
    current.current = null;
    ended.current.set(check, how);
    check.stop();
    show(null);
  }, [show]);
  /** Leaves the last state on the page: the caller says what comes after it. */
  const run = useCallback(async <T>(read: () => Promise<T>, isThere?: (value: T) => boolean, options?: CheckOptions): Promise<CheckAnswer<T>> => {
    stop();
    const mine = readUntilAnswered(read, show, isThere, options);
    current.current = mine;
    const answer = await mine.answer;
    const how = ended.current.get(mine);
    if (how) return how;
    current.current = null;
    return answer;
  }, [stop, show]);
  const check = useCallback(async <T>(read: () => Promise<T>, isThere?: (value: T) => boolean, options?: CheckOptions): Promise<CheckAnswer<T>> => {
    const answer = await run(read, isThere, options);
    if (answer !== 'gone' && answer !== 'stopped') show(null);
    return answer;
  }, [run, show]);
  const retry = useCallback(() => current.current?.retry(), []);
  const leaveOpen = useCallback(() => show('open'), [show]);

  /** One for each answer that was lost: the first can turn up after the second was sent. */
  const looks = useRef<LookForIt[]>([]);
  const closed = useRef<{ say?: () => void; signOuts: number }>({ signOuts });
  const mounted = useRef(true);

  const seek = useCallback(async (send?: () => unknown, once = send !== undefined): Promise<unknown> => {
    let failed = false;
    const answer = await run(async () => {
      try {
        for (const look of looks.current) {
          const there = await look();
          if (there) return there;
        }
        return null;
      } catch (err) {
        failed = true;
        throw err;
      }
    }, (there) => once || there !== null);
    if (answer === 'gone' || answer === 'stopped') return undefined;
    if (answer === null) return show('open');
    if (answer.value) {
      looks.current = [];
      show(null);
      return answer.value();
    }
    // After a read that failed the person no longer expects that it is sent.
    if (!send || failed) return show('absent');
    show(null);
    return send();
  }, [run, show]);

  /**
   * No answer came to a request that makes something: reads until it is known.
   * `whenClosed` is called once when the form goes, or is gone, before that: say
   * so, and read the list that the person goes back to.
   */
  const begin = useCallback((look: LookForIt, whenClosed?: () => void) => {
    if (!mounted.current) {
      if (closed.current.signOuts === signOuts) whenClosed?.();
      return;
    }
    closed.current = { say: whenClosed, signOuts };
    looks.current = [...looks.current, look];
    void seek();
  }, [seek]);

  /**
   * The button that makes it. Once an answer was lost it looks for that one
   * before `send`, and sends nothing when it is there, or when that cannot be
   * read. Without a lost answer, or when it may not be read, it sends at once.
   */
  const press = useCallback((send: () => unknown): unknown => {
    if (isWaiting(shown.current)) return undefined;
    if (shown.current === 'open') looks.current = [];
    if (looks.current.length > 0) return seek(send);
    show(null);
    return send();
  }, [seek, show]);

  /** Retry. */
  const lookAgain = useCallback(() => {
    if (current.current) current.current.retry();
    else if (looks.current.length > 0) void seek(undefined, true);
  }, [seek]);

  const leave = useCallback((how: 'gone' | 'stopped') => {
    const unknown = looks.current.length > 0 && (isWaiting(shown.current) || shown.current === 'open');
    looks.current = [];
    stop(how);
    if (unknown && closed.current.signOuts === signOuts) closed.current.say?.();
  }, [stop]);
  /** The form is closed, or what it made is known. */
  const clear = useCallback(() => leave('stopped'), [leave]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      leave('gone');
    };
  }, [leave]);

  return { state, waiting: isWaiting(state), check, retry, stop, leaveOpen, begin, press, lookAgain, clear };
}

export type OutcomeChecker = ReturnType<typeof useOutcomeCheck>;
