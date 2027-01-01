/**
 * Brings the result of an action to Breeze. The action itself ran once and is
 * never repeated; when only its message failed, the same message goes again
 * until it arrives or Breeze has stopped waiting for it.
 */
import { ApiError } from '../api/client';
import { APPROVAL_WINDOW_MS } from '../approval/approvalStore';
import type { ToolResultBody } from '../api/types';

const DELAYS_MS = [2000, 4000, 8000, 15_000, 30_000];

/** Breeze no longer waits for this action: answered, closed, or timed out. */
export function isNoLongerWanted(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404 && err.code === 'unknown_tool_request';
}

/**
 * 401: the sign-in was lost, and the same person may be back in time. The request itself checks whose
 * conversation it is, so the session of another person never sends it.
 */
function canPass(err: unknown): boolean {
  return !(err instanceof ApiError) || err.status >= 500 || [401, 408, 429].includes(err.status);
}

export type ResultSenderHooks = {
  post: (sessionId: string, result: ToolResultBody) => Promise<void>;
  /** The message failed. `willRetry`: it goes again by itself. Called for the first failure and the last. */
  onFailed: (result: ToolResultBody, willRetry: boolean) => void;
  /** A message that had failed has arrived. */
  onArrived: (result: ToolResultBody) => void;
  onNoLongerWanted: (result: ToolResultBody) => void;
};

export class ResultSender {
  private timers = new Set<ReturnType<typeof setTimeout>>();
  /** Raised by stop(), so that an attempt under way ends there. */
  private run = 0;

  constructor(private hooks: ResultSenderHooks) {}

  async send(sessionId: string, result: ToolResultBody): Promise<void> {
    const run = this.run;
    try {
      await this.hooks.post(sessionId, result);
    } catch (err) {
      if (run === this.run) this.failed(err, sessionId, result);
    }
  }

  /** The first attempt was made elsewhere and failed with `err`. */
  failed(err: unknown, sessionId: string, result: ToolResultBody): void {
    this.handle(err, sessionId, result, 0, Date.now());
  }

  /** The chat changed: nothing more is sent for the old one. */
  stop(): void {
    this.run += 1;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  private handle(err: unknown, sessionId: string, result: ToolResultBody, attempt: number, since: number): void {
    if (isNoLongerWanted(err)) {
      // eslint-disable-next-line no-console
      console.debug('client-ai: the server no longer waits for this tool result', err);
      this.hooks.onNoLongerWanted(result);
      return;
    }
    // eslint-disable-next-line no-console
    console.error('client-ai: failed to post tool result to server', err);
    const willRetry = canPass(err) && Date.now() - since < APPROVAL_WINDOW_MS;
    if (attempt === 0 || !willRetry) this.hooks.onFailed(result, willRetry);
    if (!willRetry) return;
    const run = this.run;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.hooks.post(sessionId, result).then(
        () => {
          if (run === this.run) this.hooks.onArrived(result);
        },
        (next: unknown) => {
          if (run === this.run) this.handle(next, sessionId, result, attempt + 1, since);
        },
      );
    }, DELAYS_MS[Math.min(attempt, DELAYS_MS.length - 1)]!);
    this.timers.add(timer);
  }
}
