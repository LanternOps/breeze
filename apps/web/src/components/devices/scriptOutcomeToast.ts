import type { TFunction } from 'i18next';
import { navigateTo } from '@/lib/navigation';
import { UnknownOutcomeError } from '@/lib/unknownOutcome';
import { showToast } from '../shared/Toast';

/** After no answer to a script run: says that the result is not known and where to look. False for any other error. */
export function toastUnknownScriptOutcome(err: unknown, scriptId: string, t: TFunction): boolean {
  if (!(err instanceof UnknownOutcomeError)) return false;
  showToast({
    type: 'warning',
    message: err.message,
    duration: 0,
    action: {
      label: t('devices:devicesPage.toasts.openScriptRuns'),
      onClick: () => void navigateTo(`/scripts/${scriptId}/executions`),
    },
  });
  return true;
}
