import { showToast } from '../components/shared/Toast';
import { i18n } from './i18n';
import { ActionError, handleActionError } from './runAction';
import { isUnknownOutcome } from './unknownOutcome';

/**
 * Catch handler for an action that must not run twice by accident (it makes an
 * invoice, sends mail or deletes). When no answer came it says that the result
 * is not known and returns true: the caller then reads the record again, and
 * never repeats the action by itself. Everything else is `handleActionError`.
 *
 * Pair it with `suppressErrorToast: isUnknownOutcome` and `requireApiAnswer`
 * on the runAction call, so the failure is not also toasted as a refusal.
 */
export function reportActionError(err: unknown, fallback: string): boolean {
  if (err instanceof ActionError && isUnknownOutcome(err.status, err.code, err.body)) {
    showToast({ type: 'warning', message: i18n.t('common:states.resultUnknown') });
    return true;
  }
  handleActionError(err, fallback);
  return false;
}
