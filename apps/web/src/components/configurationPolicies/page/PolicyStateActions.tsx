import { useState, useSyncExternalStore, type ReactNode } from 'react';
import { i18n } from '@/lib/i18n';
import { ActionError } from '@/lib/runAction';
import { showToast } from '../../shared/Toast';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { useAllowlistConfirm } from '../../software/useAllowlistConfirm';
import { readDirectImpact, readPolicySoftwareLink } from '../../software/allowlistReach';
import type { RecordAction } from '../../shared/record';
import type { ConfigPolicyReach } from '../appliesTo/appliesToApi';
import type { PolicyRef, PolicyStatus } from './PolicyHeader';
import { deviceCountPhrase, policyCountPhrase, reachPhrase } from './ReachLine';
import { changePolicyStatus } from './policyStatusApi';

/**
 * The policies whose status is being changed. Kept for each policy and not for each
 * control: a list draws two for the same policy, its row and its phone card.
 */
const changing = new Set<string>();
const listeners = new Set<() => void>();
const setChanging = (policyId: string, on: boolean) => {
  if (on) changing.add(policyId);
  else changing.delete(policyId);
  listeners.forEach((listener) => listener());
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export type PolicyStateActionsOptions = {
  /** Undefined while there is no policy (not read yet, or not created): no action. */
  policyId: string | undefined;
  /** Named in the question before Deactivate, where the page itself does not name the policy (a list). */
  policyName?: string;
  status: PolicyStatus | undefined;
  /** null = unknown: the actions state no count. */
  reach: ConfigPolicyReach | null;
  /** Policies based on this one that the caller can see. */
  childPolicyCount: number;
  /** A read-only viewer gets no control at all. */
  readOnly: boolean;
  /** The PATCH succeeded; the page shows the new status and re-reads the policy. */
  onChanged: (next: PolicyStatus) => void;
  /**
   * Set when the policy applies nowhere yet (W03d C3): Activate then asks for
   * an applies-to decision (stage a target, or Don't apply yet) instead of
   * switching on a policy that would reach no device.
   */
  onActivateRequest?: () => void;
};

export type PolicyStateActions = {
  /** For the record header: Activate in front, the others under More. */
  actions: RecordAction<PolicyRef>[];
  /** Why the last change was refused; the header shows it. */
  error: string | null;
  /** The question Deactivate asks. The page mounts it. */
  dialog: ReactNode;
};

/**
 * Activate and Deactivate (spec "Save model": state is an explicit action that
 * states its reach; plan W03c F3). They are the existing status PATCH, through
 * runAction: no new endpoint, and no client-side arming check. The server's
 * OEM-updates arming gate on activation stays the only gate, and its refusal
 * is shown here, not swallowed.
 *
 * The count is the policy's DIRECT reach: that is what changes on devices. A
 * parent is never inert, so the policies based on it keep its settings
 * whatever its status; Deactivate says so.
 *
 * Status used to sit in the details form; this is now its one home, so
 * Archive (from Inactive) and Restore (to Inactive) live here too.
 */
export function usePolicyStateActions({
  policyId,
  policyName,
  status,
  reach,
  childPolicyCount,
  readOnly,
  onChanged,
  onActivateRequest,
}: PolicyStateActionsOptions): PolicyStateActions {
  const busy = useSyncExternalStore(subscribe, () => policyId !== undefined && changing.has(policyId), () => false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDeactivate, setConfirmDeactivate] = useState(false);
  const allowlist = useAllowlistConfirm();

  if (readOnly || !policyId || !status) return { actions: [], error: null, dialog: null };

  const directReach = reach
    ? reachPhrase({ kind: 'reaches', devices: reach.direct, partial: reach.partial === true })
    : null;

  const change = async (next: PolicyStatus) => {
    if (changing.has(policyId)) return;
    setChanging(policyId, true);
    setError(null);
    let changed = false;
    try {
      // #3381: activating puts a default-deny software allowlist in front of devices.
      if (next === 'active' && !(await allowlist.confirm({
        softwarePolicyId: await readPolicySoftwareLink(policyId),
        readImpact: () => readDirectImpact(policyId),
        confirmLabel: i18n.t('policies:configurationPolicies.policyStateActions.activateAction'),
      }))) return;
      await changePolicyStatus(policyId, next, status);
      changed = true;
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (!(err instanceof ActionError)) {
        console.error('[configuration policies] status change failed', err);
        showToast({
          type: 'error',
          message: i18n.t('policies:configurationPolicies.policyStateActions.changeFailed'),
        });
      }
      // Shown under the header too, so a refused Activate (the arming gate)
      // is still readable after the toast has gone.
      setError(
        err instanceof Error && err.message
          ? err.message
          : i18n.t('policies:configurationPolicies.policyStateActions.changeFailed'),
      );
    } finally {
      setChanging(policyId, false);
    }
    if (!changed) return;
    try {
      onChanged(next);
    } catch (err) {
      console.error('[configuration policies] after the status change', err);
    }
  };

  const deactivateMessage = () => {
    const parts = [i18n.t('policies:configurationPolicies.policyStateActions.deactivateConfirmMessage')];
    if (reach) {
      if (reach.direct === 0 && reach.partial !== true) {
        parts.push(i18n.t('policies:configurationPolicies.policyStateActions.deactivateImpactNoneVisible'));
      } else {
        parts.push(
          i18n.t('policies:configurationPolicies.policyStateActions.deactivateImpactDirect', {
            devices: deviceCountPhrase(reach.direct, reach.partial === true),
          }),
        );
      }
      if (childPolicyCount > 0) {
        parts.push(
          i18n.t('policies:configurationPolicies.policyStateActions.deactivateImpactChildren', {
            policies: policyCountPhrase(childPolicyCount),
            devices: deviceCountPhrase(reach.throughChildren, reach.partial === true),
          }),
        );
      }
    }
    return parts.join(' ');
  };

  /** One state action; none of them can start while a change is under way. */
  const action = (id: string, label: string, run: () => void | Promise<void>) => ({
    id,
    label,
    appliesTo: () => true as const,
    blockedReason: busy ? i18n.t('policies:policyRecord.changingState') : undefined,
    run: async () => run(),
    surfaces: ['record' as const],
    testId: `config-policy-${id}`,
  });

  const actions: RecordAction<PolicyRef>[] = [];
  if (status !== 'active') {
    actions.push({
      ...action(
        'activate',
        directReach && !onActivateRequest
          ? i18n.t('policies:configurationPolicies.policyStateActions.activateWithReach', { reach: directReach })
          : i18n.t('policies:configurationPolicies.policyStateActions.activateAction'),
        () => (onActivateRequest ? onActivateRequest() : change('active')),
      ),
      primary: true,
    });
  }
  if (status === 'active') {
    actions.push({
      ...action('deactivate', i18n.t('policies:configurationPolicies.policyStateActions.deactivateAction'), () =>
        setConfirmDeactivate(true),
      ),
      confirm: 'warning',
      confirmation: 'own',
    });
  }
  if (status === 'inactive') {
    actions.push(
      action('archive', i18n.t('policies:configurationPolicies.policyStateActions.archiveAction'), () => change('archived')),
    );
  }
  if (status === 'archived') {
    actions.push({
      ...action('restore', i18n.t('policies:configurationPolicies.policyStateActions.restoreAction'), () => change('inactive')),
      hint: i18n.t('policies:configurationPolicies.policyStateActions.restoreHint'),
    });
  }

  return {
    actions,
    error,
    dialog: (
      <>
      {allowlist.dialog}
      <ConfirmDialog
        open={confirmDeactivate}
        onClose={() => setConfirmDeactivate(false)}
        onConfirm={() => {
          setConfirmDeactivate(false);
          void change('inactive');
        }}
        title={
          policyName
            ? i18n.t('policies:configurationPolicies.policyStateActions.deactivateNamedTitle', { name: policyName })
            : i18n.t('policies:configurationPolicies.policyStateActions.deactivateConfirmTitle')
        }
        message={deactivateMessage()}
        confirmLabel={i18n.t('policies:configurationPolicies.policyStateActions.deactivateAction')}
        variant="warning"
        confirmTestId="config-policy-deactivate-confirm"
      />
      </>
    ),
  };
}
