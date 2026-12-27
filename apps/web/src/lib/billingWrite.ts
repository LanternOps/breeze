import { i18n } from './i18n';
import { isUnknownOutcome } from './unknownOutcome';
import { showToast } from '../components/shared/Toast';

/**
 * For a write that must not be repeated blindly (time, parts, several tickets
 * at once): keeps "refused" apart from
 * "no answer came". Pass `suppressErrorToast` to `runAction`; in the catch,
 * `saidNotKnown()` says that the result is not known and answers true. The
 * caller then reads the entries again and does not repeat the request. The
 * default message speaks of time and parts; pass another for anything else.
 * `toastText`: see `runAction`.
 */
export function watchOutcome(toastText: (message: string) => string = (message) => message) {
  let unknown = false;
  return {
    suppressErrorToast: (status: number, code: string | undefined, body?: unknown): boolean =>
      (unknown = isUnknownOutcome(status, code, body)),
    saidNotKnown: (message?: string): boolean => {
      if (unknown) showToast({ type: 'warning', message: toastText(message ?? i18n.t('tickets:ticketTimeBilling.toast.notKnown')) });
      return unknown;
    },
  };
}
