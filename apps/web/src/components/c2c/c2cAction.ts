import { getOrgScope } from '@/hooks/useOrgScope';
import { i18n } from '@/lib/i18n';
import { ActionError, handleActionError, runAction } from '@/lib/runAction';
import { isUnknownOutcome, requireApiAnswer } from '@/lib/unknownOutcome';
import { useOrgStore } from '../../stores/orgStore';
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
  /** The organization that the request writes to. */
  orgId: string;
  request: () => Promise<Response>;
  errorFallback: string;
  /** Says that the result is not known, and names the record. */
  unknownMessage: string;
  successMessage?: string;
}

/**
 * A message about `orgId`. Once the page shows another organization, it says whose it is:
 * a connection of the first one would read as one of the second.
 */
function messageFor(orgId: string): (message: string) => string {
  const organization = useOrgStore.getState().organizations.find((entry) => entry.id === orgId)?.name;
  return (message) => {
    if (getOrgScope().orgId === orgId) return message;
    return organization
      ? i18n.t('common:longTail.c2c.C2CDashboard.inOrganization', { organization, message })
      : i18n.t('common:longTail.c2c.C2CDashboard.inAnotherOrganization', { message });
  };
}

/** One write of the Cloud Backup page, sent once, with its outcome shown. */
export async function runC2cAction<T extends object>(options: C2cActionOptions): Promise<C2cOutcome<T>> {
  const toastText = messageFor(options.orgId);
  try {
    const data = await runAction<T>({
      request: options.request,
      errorFallback: options.errorFallback,
      successMessage: options.successMessage,
      parseSuccess: (body) => requireApiAnswer(body) as T,
      suppressErrorToast: isUnknownOutcome,
      toastText,
    });
    return { kind: 'done', data };
  } catch (err) {
    if (err instanceof ActionError && err.status === 401) return { kind: 'signedOut' };
    if (err instanceof ActionError && !isUnknownOutcome(err.status, err.code, err.body)) {
      return { kind: 'refused', message: err.message };
    }
    if (!(err instanceof ActionError)) {
      handleActionError(err, toastText(options.errorFallback));
      return { kind: 'refused', message: options.errorFallback };
    }
    showToast({ type: 'warning', message: toastText(options.unknownMessage) });
    return { kind: 'unknown' };
  }
}
