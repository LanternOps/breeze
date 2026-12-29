import type { User } from './api';
import { classifyRefreshStatus, REFRESH_UNAVAILABLE_CODE, revalidationDelayMs } from './refreshVerdict';

/**
 * Cold-start revalidation of a restored session (#13507).
 *
 * The app mounts at once from the stored credentials and asks `/auth/me` in
 * the background. The answer decides:
 *  - a user: refresh the cached user (`onUser`);
 *  - a refusal (401/403, which the request core returns only after the
 *    refresh itself was refused): sign out (`onRefused`);
 *  - no verdict (the refresh answered 503 or 429, or nothing arrived): keep the
 *    stored credentials and retry, waiting 1s, 2s, 4s, 8s, 16s, then 30s, for
 *    at most MAX_AUTOMATIC_REVALIDATION_ATTEMPTS attempts; then wait for a
 *    manual Retry (`retryNow`). Never signs out.
 *  - anything else (a 404, a superseded session): stop quietly and keep the
 *    stored credentials, as before.
 */
export type RevalidationState =
  | { status: 'checking' }
  | { status: 'ok' }
  | { status: 'retrying'; attempt: number; nextAttemptAt: number }
  | { status: 'paused' }
  | { status: 'stopped' };

export const MAX_AUTOMATIC_REVALIDATION_ATTEMPTS = 7;

export interface SessionRevalidatorDeps {
  fetchUser: () => Promise<User>;
  onUser: (user: User) => void;
  onRefused: () => void;
  onState: (state: RevalidationState) => void;
}

type Outcome = 'user' | 'refused' | 'no_verdict' | 'other';

function classify(error: unknown): Exclude<Outcome, 'user'> {
  const e = error as { name?: unknown; code?: unknown; statusCode?: unknown } | null;
  if (e?.code === REFRESH_UNAVAILABLE_CODE) return 'no_verdict';
  if (e?.name !== 'ApiError') return 'no_verdict'; // never reached an HTTP answer
  if (e.code === 'session_superseded') return 'other';
  if (e.statusCode === 401 || e.statusCode === 403) return 'refused';
  if (typeof e.statusCode === 'number' && classifyRefreshStatus(e.statusCode) === 'no_verdict') return 'no_verdict';
  return 'other';
}

export function createSessionRevalidator(deps: SessionRevalidatorDeps) {
  let attempts = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let stopped = false;
  let last: RevalidationState['status'] | null = null;
  const emit = (state: RevalidationState) => {
    last = state.status;
    deps.onState(state);
  };

  const clearTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };

  async function attempt(): Promise<void> {
    if (stopped || running) return;
    running = true;
    attempts += 1;
    let outcome: Outcome;
    let user: User | null = null;
    try {
      user = await deps.fetchUser();
      outcome = 'user';
    } catch (error) {
      outcome = classify(error);
    } finally {
      running = false;
    }
    if (stopped) return;

    switch (outcome) {
      case 'user':
        deps.onUser(user!);
        emit({ status: 'ok' });
        return;
      case 'refused':
        stopped = true;
        deps.onRefused();
        return;
      case 'other':
        emit({ status: 'stopped' });
        return;
      case 'no_verdict': {
        if (attempts >= MAX_AUTOMATIC_REVALIDATION_ATTEMPTS) {
          emit({ status: 'paused' });
          return;
        }
        const delay = revalidationDelayMs(attempts - 1);
        emit({ status: 'retrying', attempt: attempts, nextAttemptAt: Date.now() + delay });
        clearTimer();
        timer = setTimeout(() => {
          timer = null;
          void attempt();
        }, delay);
      }
    }
  }

  function retryNow(): void {
    if (stopped || running) return;
    clearTimer();
    attempts = 0;
    emit({ status: 'checking' });
    void attempt();
  }

  return {
    start(): void {
      emit({ status: 'checking' });
      void attempt();
    },
    /** The banner's Retry: attempt now and give the automatic schedule a fresh budget. */
    retryNow,
    /**
     * The app came back to the foreground. While the banner is up (retrying
     * or paused), the network may well be back: try at once.
     */
    onAppActive(): void {
      if (last === 'retrying' || last === 'paused') retryNow();
    },
    /**
     * Some refresh minted a token: the session is alive. Clear the banner and
     * cancel the schedule; the next request uses the fresh token.
     */
    noteRefreshed(): void {
      if (stopped || (last !== 'retrying' && last !== 'paused' && last !== 'checking')) return;
      clearTimer();
      emit({ status: 'ok' });
    },
    stop(): void {
      stopped = true;
      clearTimer();
    },
  };
}
