import { useCallback, useEffect, useRef, useState } from 'react';
import { useOnWindowReturn } from '../hooks/useOnWindowReturn';
import { SECOND_LOOK_MS } from './lostAnswerPause';
import { ActionError } from './runAction';
import { isUnknownOutcome } from './unknownOutcome';

/** `err` of a `runAction` says that nobody knows whether the server did it. Pair it with `suppressErrorToast: isUnknownOutcome`. */
export const isLostAnswer = (err: unknown): boolean =>
  err instanceof ActionError && isUnknownOutcome(err.status, err.code, err.body);

/** A server that restarts tells nobody when it is back: a read that failed is repeated this often. */
const READ_AGAIN_MS = 15_000;

/** `reading`: the list is read. `unread`: that failed, too. `absent`: it was read, and what was made is not in it. */
export type LostAnswerState = 'reading' | 'unread' | 'absent';

/**
 * Looks for what was made where it would show. Answers what to do when it is
 * there (say so, close the form), null when it is not, and throws when the list
 * could not be read.
 */
export type LookForIt = () => Promise<(() => void) | null>;

export interface LostAnswer {
  state: LostAnswerState | null;
  /** The button that makes it waits: a second press could make a second one. */
  waiting: boolean;
  /**
   * No answer came to a request that makes something. `closed` is called when
   * the form goes, or is gone, before it is known: say so, and read the list
   * that the person goes back to.
   */
  begin(look: LookForIt, closed?: () => void): void;
  /**
   * The button that makes it. Once an answer was lost it looks for that one
   * before `send`, and sends nothing when it is there, or when the list cannot
   * be read. Without a lost answer it sends at once.
   */
  press(send: () => unknown): unknown;
  /** Retry. */
  lookAgain(): void;
  /** The form is closed, or what it made is known. While it waits, `closed` is called. */
  clear(): void;
}

/**
 * After a request that makes something got no answer: reads the list that would
 * show the result, and holds the button until that read has come back. A read
 * that fails is repeated every 15 seconds, when the browser is online again and
 * when the person comes back to the window. Drawn by `LostAnswerNotice`.
 */
export function useLostAnswer(): LostAnswer {
  const [state, setState] = useState<LostAnswerState | null>(null);
  /** One for each answer that was lost: the first can turn up after the second was sent. */
  const looks = useRef<LookForIt[]>([]);
  const unreadRef = useRef(false);
  const closed = useRef<(() => void) | undefined>(undefined);
  const show = useCallback((next: LostAnswerState | null) => {
    unreadRef.current = next === 'unread';
    setState(next);
  }, []);
  const reading = useRef(false);
  /** An answer for a form that was closed since says nothing. */
  const turn = useRef(0);
  const mounted = useRef(true);

  /** `quiet`: nobody asked for this read, so the page says nothing of it until it knows more. */
  const read = useCallback(async ({ twice, quiet, send }: { twice?: boolean; quiet?: boolean; send?: () => unknown }): Promise<unknown> => {
    if (looks.current.length === 0) return undefined;
    if (!quiet) show('reading');
    if (reading.current) return undefined;
    const mine = ++turn.current;
    reading.current = true;
    const ask = async () => {
      for (const look of looks.current) {
        const there = await look();
        if (there) return there;
      }
      return null;
    };
    let found: (() => void) | null = null;
    let failed = false;
    try {
      found = await ask();
      if (!found && twice) {
        await new Promise((resolve) => { setTimeout(resolve, SECOND_LOOK_MS); });
        if (mine === turn.current) found = await ask();
      }
    } catch (err) {
      console.warn('[useLostAnswer] the list could not be read', err);
      failed = true;
    }
    if (mine !== turn.current) return undefined;
    reading.current = false;
    if (failed) return show('unread');
    if (!found && !send) return show('absent');
    show(null);
    if (!found) return send?.();
    looks.current = [];
    return found();
  }, [show]);
  const lookAgain = useCallback(() => { void read({}); }, [read]);

  const press = useCallback((send: () => unknown) => {
    if (looks.current.length === 0) return send();
    // Held.
    if (reading.current || unreadRef.current) return undefined;
    return read({ send });
  }, [read]);

  const leave = useCallback(() => {
    const unknown = reading.current || unreadRef.current;
    turn.current += 1;
    looks.current = [];
    reading.current = false;
    unreadRef.current = false;
    if (unknown) closed.current?.();
  }, []);
  const clear = useCallback(() => {
    setState(null);
    leave();
  }, [leave]);

  const begin = useCallback((next: LookForIt, whenClosed?: () => void) => {
    if (!mounted.current) {
      whenClosed?.();
      return;
    }
    closed.current = whenClosed;
    looks.current = [...looks.current, next];
    void read({ twice: true });
  }, [read]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      leave();
    };
  }, [leave]);

  const unread = state === 'unread';
  const readQuietly = useCallback(() => {
    if (document.visibilityState === 'visible') void read({ quiet: true });
  }, [read]);
  useOnWindowReturn(() => { if (unread) readQuietly(); });
  useEffect(() => {
    if (!unread) return undefined;
    const timer = window.setInterval(readQuietly, READ_AGAIN_MS);
    window.addEventListener('online', readQuietly);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('online', readQuietly);
    };
  }, [unread, readQuietly]);

  return { state, waiting: state === 'reading' || unread, begin, press, lookAgain, clear };
}
