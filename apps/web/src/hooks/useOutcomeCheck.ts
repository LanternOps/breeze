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
 * there yet; the button works, too. `saved`: it is there, but the form was
 * changed since it was sent, so it stays open.
 */
export type NoticeState = CheckState | 'open' | 'absent' | 'saved';

/** A second press could do it twice, so the button waits (`heldBy`). */
const isWaiting = (state: NoticeState | null) => state === 'checking' || state === 'unread' || state === 'retrying';

/** What was made, for a form that can be changed after "not there yet". */
export interface Found {
  name: string;
  /** As after an answer: say so, close the form. */
  done(): void;
  /** The form is no longer what was sent, and stays open with it: read the list behind it. */
  keep(): void;
  /**
   * The next press with this form changes what was made; without it, or when
   * false, it makes another one. 'name': which the server takes only under
   * another name. Asked again while the form changes.
   */
  changes?(form: unknown): boolean | 'name';
  /** Closes the form without what was changed, where `done` leaves it open. */
  close?(): void;
}

/**
 * Looks for what was made where it would show. Answers what to do when it is
 * there, null when it is not, and throws when it could not be read (`assertRead`).
 */
export type LookForIt = () => Promise<Found | (() => void) | null>;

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
  const looks = useRef<{ look: LookForIt; sent?: string; say?: () => void }[]>([]);
  /** What the form holds, set by `LostAnswerFields`: to see whether it was changed since it was sent. */
  const content = useRef<(() => unknown) | undefined>(undefined);
  const pressed = useRef<string | undefined>(undefined);
  const [saved, setSaved] = useState<Pick<Found, 'name' | 'changes' | 'done'> | null>(null);
  /** The sign-outs when the form was opened, or when its last answer was lost. */
  const before = useRef(signOuts);
  const mounted = useRef(true);

  const seek = useCallback(async (send?: () => unknown, once = send !== undefined): Promise<unknown> => {
    let failed = false;
    const answer = await run(async () => {
      try {
        // The newest first: the older ones can fit its entry, too.
        for (const from of [...looks.current].reverse()) {
          const there = await from.look();
          if (there) return { there, from };
        }
        return null;
      } catch (err) {
        failed = true;
        throw err;
      }
    }, (found) => once || found !== null);
    if (answer === 'gone' || answer === 'stopped') return undefined;
    if (answer === null) return show('open');
    if (answer.value) {
      const { there, from } = answer.value;
      if (typeof there !== 'function' && from.sent !== undefined && from.sent !== JSON.stringify(content.current?.())) {
        const others = looks.current.filter((item) => item !== from);
        // None while `keep` runs: it can call `clear`, and nothing is unknown about this one.
        looks.current = [];
        there.keep();
        setSaved({ name: there.name, changes: there.changes, done: there.close ?? there.done });
        looks.current = others;
        return show('saved');
      }
      looks.current = [];
      show(null);
      return typeof there === 'function' ? there() : there.done();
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
      if (before.current === signOuts) whenClosed?.();
      return;
    }
    before.current = signOuts;
    looks.current = [...looks.current, { look, sent: pressed.current, say: whenClosed }];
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
    pressed.current = content.current && JSON.stringify(content.current());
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
    // While `saved` the newest was found: an older one is still not known.
    const unknown = isWaiting(shown.current) || shown.current === 'open' || shown.current === 'saved' ? looks.current.at(-1) : undefined;
    looks.current = [];
    stop(how);
    if (before.current === signOuts) unknown?.say?.();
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

  return { state, waiting: isWaiting(state), saved, content, check, retry, stop, leaveOpen, begin, press, lookAgain, clear };
}

export type OutcomeChecker = ReturnType<typeof useOutcomeCheck>;
