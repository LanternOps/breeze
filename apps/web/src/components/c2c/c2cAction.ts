import { ActionError, handleActionError, runAction } from '@/lib/runAction';
import { isUnknownOutcome, requireApiAnswer } from '@/lib/unknownOutcome';
import { showToast } from '../shared/Toast';

/**
 * How a write ended.
 * - `refused`: it failed or was refused; the server's message was shown.
 * - `unknown`: no answer that says whether it ran. Read again, never repeat it by itself.
 * - `signedOut`: the session ended; the auth redirect takes over.
 */
export type C2cOutcome<T> =
  | { kind: 'done'; data: T }
  | { kind: 'refused'; message: string }
  | { kind: 'unknown' }
  | { kind: 'signedOut' };

export interface C2cActionOptions {
  request: () => Promise<Response>;
  errorFallback: string;
  /** Says that the result is not known, and names the record. */
  unknownMessage: string;
  successMessage?: string;
}

/** One write of the Cloud Backup page, sent once, with its outcome shown. */
export async function runC2cAction<T extends object>(options: C2cActionOptions): Promise<C2cOutcome<T>> {
  try {
    const data = await runAction<T>({
      request: options.request,
      errorFallback: options.errorFallback,
      successMessage: options.successMessage,
      parseSuccess: (body) => requireApiAnswer(body) as T,
      suppressErrorToast: isUnknownOutcome,
    });
    return { kind: 'done', data };
  } catch (err) {
    if (err instanceof ActionError && err.status === 401) return { kind: 'signedOut' };
    if (err instanceof ActionError && !isUnknownOutcome(err.status, err.code, err.body)) {
      return { kind: 'refused', message: err.message };
    }
    if (!(err instanceof ActionError)) {
      handleActionError(err, options.errorFallback);
      return { kind: 'refused', message: options.errorFallback };
    }
    showToast({ type: 'warning', message: options.unknownMessage });
    return { kind: 'unknown' };
  }
}
