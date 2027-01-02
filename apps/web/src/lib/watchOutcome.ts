import { i18n } from './i18n';
import { isUnknownOutcome } from './unknownOutcome';
import { wasNeverSent } from './neverSent';
import { showToast } from '../components/shared/Toast';

/**
 * For a write that must not be repeated blindly (time, parts, a reply, several
 * tickets at once): keeps "refused" apart from
 * "no answer came". Pass `suppressErrorToast` to `runAction`; in the catch,
 * `saidNotKnown()` says that the result is not known and answers true. The
 * caller then reads the entries again and does not repeat the request. The
 * default message speaks of time and parts; pass another for anything else.
 * A caller that says it on the page itself asks `isNotKnown()` in its place.
 * `toastText`: see `runAction`.
 */
export function watchOutcome(toastText: (message: string) => string = (message) => message) {
  let unknown = false;
  let neverSent = false;
  return {
    /** Around the request: one that was never sent (the session could not be renewed) is known to have done nothing. */
    sent: (request: () => Promise<Response>) => async (): Promise<Response> => {
      try {
        return await request();
      } catch (err) {
        neverSent = wasNeverSent(err);
        throw err;
      }
    },
    suppressErrorToast: (status: number, code: string | undefined, body?: unknown): boolean =>
      (unknown = !neverSent && isUnknownOutcome(status, code, body)),
    isNotKnown: (): boolean => unknown,
    saidNotKnown: (message?: string): boolean => {
      if (unknown) showToast({ type: 'warning', message: toastText(message ?? i18n.t('tickets:ticketTimeBilling.toast.notKnown')) });
      return unknown;
    },
  };
}
