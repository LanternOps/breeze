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
  /** No answer came to a request that makes something. False when the form is gone: nothing is looked up or said then. */
  begin(look: LookForIt): boolean;
  /** Retry. */
  lookAgain(): void;
  /** The form is closed, or sent once more. */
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
  const look = useRef<LookForIt | null>(null);
  const reading = useRef(false);
  /** An answer for a form that was closed since says nothing. */
  const turn = useRef(0);
  const mounted = useRef(true);

  /** `quiet`: nobody asked for this read, so the page says nothing of it until it knows more. */
  const read = useCallback(({ twice = false, quiet = false }) => {
    if (!look.current) return;
    if (!quiet) setState('reading');
    if (reading.current) return;
    const mine = ++turn.current;
    reading.current = true;
    const ask = look.current;
    const answer = ask().then(async (first) => {
      if (first || !twice) return first;
      await new Promise((resolve) => { setTimeout(resolve, SECOND_LOOK_MS); });
      return mine === turn.current ? ask() : null;
    });
    void answer.then(
      (found) => () => {
        if (!found) return setState('absent');
        look.current = null;
        setState(null);
        found();
      },
      (err: unknown) => () => {
        console.warn('[useLostAnswer] the list could not be read', err);
        setState('unread');
      },
    ).then((show) => {
      if (mine !== turn.current) return;
      reading.current = false;
      show();
    });
  }, []);
  const lookAgain = useCallback(() => read({}), [read]);

  const clear = useCallback(() => {
    turn.current += 1;
    look.current = null;
    reading.current = false;
    setState(null);
  }, []);

  const begin = useCallback((next: LookForIt) => {
    if (!mounted.current) return false;
    clear();
    look.current = next;
    read({ twice: true });
    return true;
  }, [clear, read]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; turn.current += 1; };
  }, []);

  const unread = state === 'unread';
  const readQuietly = useCallback(() => {
    if (document.visibilityState === 'visible') read({ quiet: true });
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

  return { state, waiting: state === 'reading' || unread, begin, lookAgain, clear };
}
