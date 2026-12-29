import { i18n } from '@/lib/i18n';
import { runAction } from '@/lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth } from '../../../stores/auth';
import type { PolicyStatus } from './PolicyHeader';

const EXECUTE_REQUIRED = 'oem_updates_execute_required';
// #13622: activating a policy whose automations run scripts or commands or
// deploy software (automationExecuteGate.ts).
const AUTOMATION_EXECUTE_REQUIRED = 'AUTOMATION_EXECUTE_REQUIRED';

function successMessage(next: PolicyStatus, from: PolicyStatus): string {
  if (next === 'active') return i18n.t('policies:configurationPolicies.policyStateActions.activatedToast');
  if (next === 'archived') return i18n.t('policies:configurationPolicies.policyStateActions.archivedToast');
  if (from === 'archived') return i18n.t('policies:configurationPolicies.policyStateActions.restoredToast');
  return i18n.t('policies:configurationPolicies.policyStateActions.deactivatedToast');
}

/**
 * The existing status PATCH (no new endpoint), through runAction. The
 * server's arming gates on activation (vendor updates, and device-acting
 * automations) answer with readable copy. Throws the ActionError runAction
 * raised (already toasted).
 */
export async function changePolicyStatus(policyId: string, next: PolicyStatus, from: PolicyStatus): Promise<void> {
  await runAction({
    request: () =>
      fetchWithAuth(`/configuration-policies/${policyId}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: next }),
      }),
    errorFallback: i18n.t('policies:configurationPolicies.policyStateActions.changeFailed'),
    friendly: (code) => {
      if (code === EXECUTE_REQUIRED) return i18n.t('policies:configurationPolicies.policyStateActions.activateExecuteRequired');
      if (code === AUTOMATION_EXECUTE_REQUIRED) {
        return i18n.t('policies:configurationPolicies.policyStateActions.activateAutomationExecuteRequired');
      }
      return undefined;
    },
    successMessage: successMessage(next, from),
    onUnauthorized: () => void navigateTo('/login', { replace: true }),
  });
}
