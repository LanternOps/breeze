import { i18n } from './i18n';
import { isUnknownOutcome } from './unknownOutcome';
import { showToast } from '../components/shared/Toast';

/**
 * For a write that ends on an invoice (time, parts): keeps "refused" apart from
 * "no answer came". Pass `suppressErrorToast` to `runAction`; in the catch,
 * `saidNotKnown()` says that the result is not known and answers true. The
 * caller then reads the entries again and does not repeat the request.
 */
export function watchOutcome() {
  let unknown = false;
  return {
    suppressErrorToast: (status: number, code: string | undefined, body?: unknown): boolean =>
      (unknown = isUnknownOutcome(status, code, body)),
    saidNotKnown: (): boolean => {
      if (unknown) showToast({ type: 'warning', message: i18n.t('tickets:ticketTimeBilling.toast.notKnown') });
      return unknown;
    },
  };
}
