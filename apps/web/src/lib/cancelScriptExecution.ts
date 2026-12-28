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
  /** The organization of the record the run is shown on; without it the header's applies. */
  orgId?: string;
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
    request: () =>
      fetchForOrg(orgId, `/scripts/executions/${executionId}/cancel`, {
        method: 'POST',
        body: JSON.stringify({ graceSeconds }),
      }),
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

/** What became of the stop requests of several runs. Their sum is the number of runs, unless the session ended. */
export type CancelManyResult = { asked: number; ended: number; failed: number; reason: string | null; unauthorized: boolean };

const CANCELS_AT_ONCE = 5;

/** Asks for each run on its own, and shows nothing: the caller says in one message what became of them. */
export async function requestScriptExecutionCancels(
  executionIds: readonly string[],
  options: Omit<CancelScriptExecutionOptions, 'executionId' | 'quiet'>,
): Promise<CancelManyResult> {
  const result: CancelManyResult = { asked: 0, ended: 0, failed: 0, reason: null, unauthorized: false };
  const waiting = [...executionIds];
  const work = async () => {
    for (let id = waiting.shift(); id !== undefined && !result.unauthorized; id = waiting.shift()) {
      try {
        await requestScriptExecutionCancel({ ...options, executionId: id, quiet: true });
        result.asked += 1;
      } catch (err) {
        const message = err instanceof ActionError ? err.message : options.errorFallback;
        if (err instanceof ActionError && err.status === 401) result.unauthorized = true;
        else if (message === options.noLongerCancellableMessage) result.ended += 1;
        else {
          result.failed += 1;
          result.reason ??= message;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: CANCELS_AT_ONCE }, work));
  return result;
}
