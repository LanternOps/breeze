import { useCallback, useEffect, useRef, useState } from 'react';
import { createCancellableRequest } from '../../../lib/cancellableRequest';
import { orgScopeStamp } from '../../../lib/orgScopeStamp';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from './loadError';

export interface Read<T> {
  /** What was read for the present key; null while it is not known, and after a failure (see `keepOnFailure`). */
  data: T | null;
  error: LoadError | null;
  loading: boolean;
  /** When `data` arrived. */
  loadedAt: Date | null;
  /** Reads again. What is shown stays until the answer, unless it is an error. */
  reload(): void;
}

interface Settled<T> {
  key: string;
  data: T | null;
  error: LoadError | null;
  loadedAt: Date | null;
  /** The organization in view when the read began: most keys do not name it. */
  scope: number;
}

export interface UseReadOptions<T> {
  /**
   * Which data stays when reading the same key again fails: `data` and `error` are then
   * both set, and the page draws a notice above what it keeps (`ReadRegion` does).
   * Answer false for an empty list, which would claim "nothing there" beside the
   * failure. After a refusal, when the thing is gone, or once another organization
   * is in view, nothing stays.
   */
  keepOnFailure?(data: T): boolean;
  /**
   * How long the whole read may take, all its requests together, before it counts as
   * failed: 30 seconds, as `fetchWithAuth` waits, which sets no limit of its own once it
   * is given a signal. Longer only where the server is known to need it.
   */
  timeoutMs?: number;
  /**
   * For a loader that sends one request after another and gives each of them the limit
   * (`withRequestLimit`, around the request and its body): the whole read then has none.
   */
  eachRequest?: boolean;
}

/** The parsed body of a response, or its `LoadError` thrown for `useRead` to draw. */
export async function readBody<T>(res: Response): Promise<T> {
  if (!res.ok) throw loadErrorFromStatus(res.status, await res.json().catch(() => null));
  return (await res.json()) as T;
}

/**
 * One read of one page part. `key` names what is read (its URL will do): what
 * was read for another key is never shown, and an answer that comes after the
 * key changed is dropped. A null key reads nothing. A read without an answer
 * fails as a timeout (`timeoutMs`, `eachRequest`).
 */
export function useRead<T>(key: string | null, load: (key: string, signal: AbortSignal) => Promise<T>, options: UseReadOptions<T> = {}): Read<T> {
  const [attempt, setAttempt] = useState(0);
  const [settled, setSettled] = useState<Settled<T> | null>(null);
  const [loading, setLoading] = useState(key !== null);
  const loadRef = useRef(load);
  loadRef.current = load;
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    // A failure is over once anything else is read: it must not stand in for the next read of its key.
    setSettled((prev) => (prev?.error && prev.data === null && prev.key !== key ? null : prev));
    if (key === null) {
      setLoading(false);
      return undefined;
    }
    const request = createCancellableRequest(optionsRef.current.timeoutMs);
    if (optionsRef.current.eachRequest) request.settle();
    const scope = orgScopeStamp();
    setLoading(true);
    // Once: what the loader says after the time was up is no answer any more.
    let over = false;
    const end = (show: () => void) => {
      if (over) return;
      over = true;
      request.settle();
      show();
    };
    const fail = (err: unknown) => {
      // Null: the session ended and the auth redirect takes over, so nothing is drawn.
      const error = loadErrorFromThrown(err);
      const gone = error?.kind === 'forbidden' || error?.kind === 'notFound';
      setSettled((prev) =>
        !gone && prev?.key === key && prev.scope === orgScopeStamp() && prev.data !== null && optionsRef.current.keepOnFailure?.(prev.data)
          ? { ...prev, error }
          : { key, data: null, error, loadedAt: null, scope });
      setLoading(error === null);
    };
    // Not left to the loader, which may not look at the signal.
    request.signal.addEventListener('abort', () => end(() => fail(request.signal.reason)));
    // Async, so a loader that throws at once is a failed read as well.
    void (async () => loadRef.current(key, request.signal))().then(
      (data) => end(() => {
        setSettled({ key, data, error: null, loadedAt: new Date(), scope });
        setLoading(false);
      }),
      (err: unknown) => end(() => fail(err)),
    );
    return () => {
      over = true;
      request.cancel();
    };
  }, [key, attempt]);

  const reload = useCallback(() => {
    // What was kept stays, with its notice, until the answer.
    setSettled((prev) => (prev?.error && prev.data === null ? null : prev));
    setAttempt((n) => n + 1);
  }, []);

  const current = key !== null && settled?.key === key ? settled : null;
  return {
    data: current?.data ?? null,
    error: current?.error ?? null,
    loading: key !== null && (loading || current === null),
    loadedAt: current?.loadedAt ?? null,
    reload,
  };
}
