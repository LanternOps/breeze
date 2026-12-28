import type { AuthenticatedConnectionParams } from '@breeze/remote-desktop-ui';

export type LaunchStep = 'create' | 'mint' | 'exchange';

/**
 * `refused`: the server said no. `unreachable`: no answer came.
 * `bad-answer`: it said yes without what the next step needs.
 */
export type LaunchFailureReason = 'refused' | 'unreachable' | 'bad-answer';

/**
 * How a step fails. It has no message and no cause on purpose: the request of
 * the exchange holds the connect code, and its answer the viewer token.
 */
export class LaunchStepError extends Error {
  constructor(
    readonly reason: LaunchFailureReason,
    readonly status?: number,
    /** The server's machine-readable error code, never its prose. */
    readonly code?: string,
  ) {
    super(`Remote desktop launch: ${reason}`);
    this.name = 'LaunchStepError';
  }
}

export interface LaunchDeps {
  /**
   * Takes no abort signal: a cancelled request could leave a session whose id
   * nobody learns. One that answers after this rejected ends its session itself.
   */
  createSession(deviceId: string): Promise<{ id: string }>;
  mintCode(sessionId: string): Promise<{ code: string }>;
  /** Sent once per code, whatever comes back: the server uses the code up before it decides. */
  exchange(sessionId: string, code: string): Promise<{
    accessToken: string;
    hostname?: string | null;
    osType?: string | null;
  }>;
  /** With the dashboard login. Called without waiting, also while the page is going away. */
  endSession(sessionId: string): Promise<void>;
  /** The same with the viewer token, for when the operator signed out and `endSession` failed. */
  endWithViewerToken(sessionId: string, accessToken: string): Promise<void>;
  apiUrl: string;
}

export type LaunchOutcome =
  /** The caller owns the session from here on. `auth` holds the viewer token: keep it in memory only. */
  | { kind: 'connected'; auth: AuthenticatedConnectionParams; hostname?: string; osType?: string }
  /** No text for the person: the page words it from these. */
  | { kind: 'failed'; step: LaunchStep; reason: LaunchFailureReason; status?: number; code?: string }
  | { kind: 'aborted' };

export interface LaunchController {
  /** Always creates a new session. A launch still running is aborted first. */
  connect(intent: { deviceId: string }): Promise<LaunchOutcome>;
  /** Aborts the launch in flight; the session it created, or still creates, is ended. */
  abort(): void;
}

interface Attempt {
  settled: boolean;
  sessionId: string | null;
  /** Set once End was sent: whether it worked. */
  ended: Promise<boolean> | null;
  settle(outcome: LaunchOutcome): void;
}

function failure(step: LaunchStep, error: unknown): LaunchOutcome {
  // Anything else thrown may carry the request, so none of it is passed on.
  if (!(error instanceof LaunchStepError)) return { kind: 'failed', step, reason: 'unreachable' };
  return {
    kind: 'failed',
    step,
    reason: error.reason,
    ...(error.status !== undefined ? { status: error.status } : {}),
    ...(error.code !== undefined ? { code: error.code } : {}),
  };
}

/** Fixed text: the error may carry the request. */
export function warnNotEnded(): void {
  console.warn('Could not end the unused remote desktop session; the server ends it later.');
}

/** The one-tab launch: create a session, mint its connect code, exchange the code for a viewer token. */
export function createLaunchController(deps: LaunchDeps): LaunchController {
  let current: Attempt | null = null;
  /** Settles once no create request is on its way. */
  let creating: Promise<void> = Promise.resolve();

  const end = async (sessionId: string) => {
    try {
      await deps.endSession(sessionId);
      return true;
    } catch {
      warnNotEnded();
      return false;
    }
  };

  const run = async (attempt: Attempt, deviceId: string) => {
    let step: LaunchStep = 'create';
    try {
      // A new session ends the older one for the same device, so two creates
      // that overtake each other would leave the wrong one alive.
      const previous = creating;
      let created!: () => void;
      creating = new Promise((resolve) => { created = resolve; });
      let id: string;
      try {
        await previous;
        if (attempt.settled) return;
        ({ id } = await deps.createSession(deviceId));
      } finally {
        created();
      }
      if (!id) throw new LaunchStepError('bad-answer');
      if (attempt.settled) {
        void end(id);
        return;
      }
      attempt.sessionId = id;

      step = 'mint';
      const { code } = await deps.mintCode(id);
      if (attempt.settled) return;
      if (!code) throw new LaunchStepError('bad-answer');

      step = 'exchange';
      const { accessToken, hostname, osType } = await deps.exchange(id, code);
      if (attempt.settled) {
        if (accessToken && await attempt.ended === false) {
          await deps.endWithViewerToken(id, accessToken).catch(warnNotEnded);
        }
        return;
      }
      if (!accessToken) throw new LaunchStepError('bad-answer');
      attempt.settle({
        kind: 'connected',
        auth: { sessionId: id, apiUrl: deps.apiUrl, accessToken, deviceId },
        ...(hostname ? { hostname } : {}),
        ...(osType ? { osType } : {}),
      });
    } catch (error) {
      attempt.settle(failure(step, error));
    }
  };

  const abort = () => current?.settle({ kind: 'aborted' });

  return {
    abort,
    connect({ deviceId }) {
      abort();
      return new Promise((resolve) => {
        const attempt: Attempt = {
          settled: false,
          sessionId: null,
          ended: null,
          settle(outcome) {
            if (attempt.settled) return;
            attempt.settled = true;
            if (current === attempt) current = null;
            if (outcome.kind !== 'connected' && attempt.sessionId) attempt.ended = end(attempt.sessionId);
            resolve(outcome);
          },
        };
        current = attempt;
        void run(attempt, deviceId);
      });
    },
  };
}
