import type { CancelState, ExecutionStatus } from '@breeze/shared';
import { fetchWithAuth } from '@/stores/auth';
import { fetchForOrg } from './orgFetch';
import { ActionError, runAction } from './runAction';

/**
 * Single client-side path for stopping a script execution (#4767, #5318).
 *
 * ScriptExecutionsPage and the device page's Scripts tab both offer Stop; this
 * keeps them on one request shape, one runAction contract and one translation
 * of the route's dynamic 409 body, rather than a second cancel path that
 * drifts. The API re-checks scripts:execute — the UI gate is UX only.
 */

/**
 * Mirrors the API's own default (apps/api/src/services/scriptCancellation.ts).
 * Force stop always sends 0 regardless of this constant.
 */
export const SCRIPT_CANCEL_DEFAULT_GRACE_SECONDS = 5;

export type CancelScriptExecutionOptions = {
  executionId: string;
  graceSeconds: number;
  /** Toast copy for any failure without a friendlier mapping below. */
  errorFallback: string;
  /** Toast copy for the route's "already finished" 409. */
  noLongerCancellableMessage: string;
  onUnauthorized?: () => void;
  /**
   * The organization of the record the run is shown on; without it the header's
   * applies. Null: all organizations, whatever the header stands on by then.
   */
  orgId?: string | null;
  /** The caller reports the failure itself: no toast for it here. */
  quiet?: boolean;
};

export function requestScriptExecutionCancel({
  executionId,
  graceSeconds,
  errorFallback,
  noLongerCancellableMessage,
  onUnauthorized,
  orgId,
  quiet = false,
}: CancelScriptExecutionOptions): Promise<unknown> {
  return runAction({
    request: () => {
      const path = `/scripts/executions/${executionId}/cancel`;
      const init = { method: 'POST', body: JSON.stringify({ graceSeconds }) };
      return orgId === null ? fetchWithAuth(path, { ...init, orgIdOverride: null }) : fetchForOrg(orgId, path, init);
    },
    errorFallback,
    // The route's 409 body is a dynamic message ("Cannot cancel execution with
    // status: completed"), not a machine token — matched by prefix rather than
    // exact-equality against a `code` field the route never sends.
    friendly: (token) =>
      typeof token === 'string' && token.startsWith('Cannot cancel execution with status')
        ? noLongerCancellableMessage
        : undefined,
    onUnauthorized,
    suppressErrorToast: () => quiet,
  });
}

/**
 * What became of the stop requests of several runs. Each run is in one count,
 * unless the session ended on the way. A 200 of the route is no proof of a
 * stop, so the counts go by the state in its answer.
 */
export type CancelManyResult = {
  /** The device is asked, or will be when it is back. */
  asked: number;
  /** The run is `cancelled`: it was taken back before the device had it, or its stop was confirmed. */
  stopped: number;
  /** Not sent: a stop was under way by then. */
  alreadyStopping: number;
  ended: number;
  /** The server recorded the request, but holds no proof that the run stopped. */
  unconfirmed: number;
  /** Refused, or the device could not stop it. */
  failed: number;
  /** Every different reason for `failed`. */
  reasons: string[];
  /** No answer came: the run may have been asked to stop. */
  noAnswer: number;
  unauthorized: boolean;
};

export type CancelManyOptions = Omit<CancelScriptExecutionOptions, 'executionId' | 'quiet'> & {
  /** The status known last, read again right before each request. */
  statusNow: (executionId: string) => ExecutionStatus | undefined;
  /** The reason for a run that the device could not stop. */
  deviceFailedMessage: string;
};

const CANCELS_AT_ONCE = 5;
const FINISHED: ReadonlySet<ExecutionStatus | undefined> = new Set<ExecutionStatus>(['completed', 'failed', 'timeout', 'cancelled']);
// A gateway answered in place of the server, which may have taken the request.
const NO_ANSWER: ReadonlySet<number> = new Set([0, 502, 503, 504]);

type CancelAnswer = { execution?: { status?: ExecutionStatus; cancelState?: CancelState | null } } | null;

/** Asks for each run on its own, and shows nothing: the caller says in one message what became of them. */
export async function requestScriptExecutionCancels(
  executionIds: readonly string[],
  { statusNow, deviceFailedMessage, ...options }: CancelManyOptions,
): Promise<CancelManyResult> {
  const result: CancelManyResult = {
    asked: 0, stopped: 0, alreadyStopping: 0, ended: 0, unconfirmed: 0, failed: 0, reasons: [], noAnswer: 0, unauthorized: false,
  };
  const fail = (reason: string) => {
    result.failed += 1;
    if (!result.reasons.includes(reason)) result.reasons.push(reason);
  };
  const count = (answer: CancelAnswer) => {
    const { status, cancelState } = answer?.execution ?? {};
    if (status === undefined || status === 'cancelling') result.asked += 1;
    else if (status === 'cancelled') result.stopped += 1;
    else if (FINISHED.has(status)) result.ended += 1;
    else if (cancelState === 'failed') fail(deviceFailedMessage);
    else result.unconfirmed += 1;
  };
  const waiting = [...executionIds];
  const work = async () => {
    for (let id = waiting.shift(); id !== undefined && !result.unauthorized; id = waiting.shift()) {
      const status = statusNow(id);
      if (FINISHED.has(status)) { result.ended += 1; continue; }
      if (status === 'cancelling') { result.alreadyStopping += 1; continue; }
      try {
        count(await requestScriptExecutionCancel({ ...options, executionId: id, quiet: true }) as CancelAnswer);
      } catch (err) {
        if (!(err instanceof ActionError)) fail(options.errorFallback);
        else if (err.status === 401) result.unauthorized = true;
        else if (err.message === options.noLongerCancellableMessage) result.ended += 1;
        else if (NO_ANSWER.has(err.status)) result.noAnswer += 1;
        else fail(err.message);
      }
    }
  };
  await Promise.all(Array.from({ length: CANCELS_AT_ONCE }, work));
  return result;
}
