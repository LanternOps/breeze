// When the agent of a remote session moves to another API process, the API ends
// the session and tells the viewer. The console then starts a NEW session by
// itself. Contract: apps/api/src/services/remoteSessionMove.ts.

/** WebSocket close code the API sends after the AGENT_MOVED error frame. */
export const AGENT_MOVED_CLOSE_CODE = 4043;
/** Close reason, and the `errorMessage` of a proxied page's tunnel row. */
export const AGENT_MOVED = 'agent_moved';
/** Code of the error frame that comes just before the close. */
export const AGENT_MOVED_FRAME_CODE = 'AGENT_MOVED';

/**
 * Waits before each start of a new session: 7 attempts, 60 s in total. The API
 * allows ten viewer sockets a minute per user, and an agent redials within 30 s
 * by default.
 */
export const RESTART_WAITS_MS: readonly number[] = [1000, 2000, 4000, 8000, 15000, 15000, 15000];

/** A restarted session that ended by another move sooner than this continues the schedule. */
export const MOVE_STREAK_MS = 30_000;

export type StatusError = Error & { status?: number };

export function statusError(message: string, status?: number): StatusError {
  const err: StatusError = new Error(message);
  if (status !== undefined) err.status = status;
  return err;
}

/** A refusal that no wait will change: not signed in, not allowed, not found. */
export function isFinalRefusal(err: unknown): boolean {
  const status = (err as StatusError | null | undefined)?.status;
  return status === 401 || status === 403 || status === 404;
}

export interface RestartRun {
  /** Clears the timer. After it, neither the attempt nor any callback runs. */
  cancel(): void;
}

export interface RestartScheduleOptions {
  /** One try. Resolve on success; reject on failure (give the error a `status` for HTTP). */
  attempt: (index: number) => Promise<void>;
  /** The index of the attempt that succeeded. */
  onSuccess?: (index: number) => void;
  /** Called once, with the last error, when the schedule is used up or a refusal is final. */
  onGiveUp: (lastError: unknown) => void;
  waits?: readonly number[];
  /** Continue a schedule part-way instead of from its start. */
  startAt?: number;
  isFinal?: (err: unknown) => boolean;
}

/** Runs `attempt` after each wait of the schedule, one at a time, until it succeeds or the schedule ends. */
export function runRestartSchedule(options: RestartScheduleOptions): RestartRun {
  const { attempt, onSuccess, onGiveUp, waits = RESTART_WAITS_MS, startAt = 0, isFinal = isFinalRefusal } = options;
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const schedule = (index: number, lastError: unknown) => {
    const delay = index >= waits.length ? 0 : waits[index]!;
    timer = setTimeout(() => {
      timer = null;
      if (cancelled) return;
      if (index >= waits.length) {
        onGiveUp(lastError);
        return;
      }
      attempt(index).then(
        () => {
          if (!cancelled) onSuccess?.(index);
        },
        (err: unknown) => {
          if (cancelled) return;
          if (isFinal(err) || index + 1 >= waits.length) {
            onGiveUp(err);
            return;
          }
          schedule(index + 1, err);
        },
      );
    }, delay);
  };

  schedule(Math.max(0, startAt), undefined);

  return {
    cancel() {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
