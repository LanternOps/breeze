import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { i18n } from '@/lib/i18n';
import { ActionError, handleActionError, runAction } from '@/lib/runAction';
import { fetchWithAuth } from '../../../stores/auth';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { EntityLink } from '../../shared/EntityLink';
import { fetchReach, type ConfigPolicyReach } from '../appliesTo/appliesToApi';
import type { PolicyStatus } from './PolicyHeader';
import { deviceCountPhrase } from './ReachLine';

type DeletePolicyDialogProps = {
  policy: { id: string; name: string; status: PolicyStatus };
  onClose: () => void;
  /** The policy is gone (and the user was told so). */
  onDeleted: () => void | Promise<void>;
};

type Blocker = { id: string; name: string };

/** The policies that inherit from this one, when the server refused the delete because of them (#5080). */
function blockersOf(err: unknown): Blocker[] | null {
  if (!(err instanceof ActionError) || err.status !== 409 || !err.body || typeof err.body !== 'object') return null;
  const body = err.body as { error?: unknown; children?: unknown };
  if (body.error !== 'POLICY_HAS_CHILDREN') return null;
  return Array.isArray(body.children) ? (body.children as Blocker[]) : [];
}

/** What deleting changes on devices, in words. Reach is what the caller can see. */
function impact(status: PolicyStatus, reach: ConfigPolicyReach | null | undefined): string | null {
  if (status !== 'active') return i18n.t('policies:configurationPolicies.deletePolicy.notActive');
  if (reach === undefined) return null;
  if (reach === null) return i18n.t('policies:configurationPolicies.deletePolicy.devicesUnknown');
  const partial = reach.partial === true;
  if (reach.direct === 0 && !partial) return i18n.t('policies:configurationPolicies.policyStateActions.deactivateImpactNoneVisible');
  return i18n.t('policies:configurationPolicies.policyStateActions.deactivateImpactDirect', {
    devices: deviceCountPhrase(reach.direct, partial),
  });
}

/** The question before a policy is deleted, for the list and for the policy's own page. */
export default function DeletePolicyDialog({ policy, onClose, onDeleted }: DeletePolicyDialogProps) {
  useTranslation('policies');
  const [busy, setBusy] = useState(false);
  const [blockers, setBlockers] = useState<Blocker[] | null>(null);
  // undefined = being read, null = could not be read.
  const [reach, setReach] = useState<ConfigPolicyReach | null | undefined>();
  useEffect(() => {
    let current = true;
    fetchReach([policy.id]).then(
      (answer) => current && setReach(answer[policy.id] ?? null),
      () => current && setReach(null),
    );
    return () => {
      current = false;
    };
  }, [policy.id]);

  const confirm = async () => {
    setBusy(true);
    setBlockers(null);
    const fallback = i18n.t('policies:configurationPolicies.configurationPoliciesPage.failedToDeletePolicy');
    try {
      await runAction({
        request: () => fetchWithAuth(`/configuration-policies/${policy.id}`, { method: 'DELETE' }),
        errorFallback: fallback,
        successMessage: i18n.t('policies:configurationPolicies.deletePolicy.deleted', { name: policy.name }),
        // The 409 carries only a code: say the same as the list of blockers below.
        friendly: (code) =>
          code === 'POLICY_HAS_CHILDREN'
            ? i18n.t('policies:configurationPolicies.configurationPoliciesPage.deleteBlockedByChildren')
            : undefined,
      });
    } catch (err) {
      const found = blockersOf(err);
      if (found) setBlockers(found);
      else handleActionError(err, fallback);
      setBusy(false);
      return;
    }
    await onDeleted();
  };

  const devices = impact(policy.status, reach);
  return (
    <ConfirmDialog
      open
      onClose={() => !busy && onClose()}
      onConfirm={() => void confirm()}
      title={i18n.t('policies:configurationPolicies.configurationPoliciesPage.deletePolicy')}
      message={
        <>
          {i18n.t('policies:configurationPolicies.deletePolicy.message', { name: policy.name })}
          {devices && <span data-testid="config-policy-delete-impact"> {devices}</span>}
        </>
      }
      confirmLabel={i18n.t('common:actions.delete')}
      isLoading={busy}
      dialogTestId="config-policy-delete-modal"
      confirmTestId="config-policy-delete-confirm"
    >
      {blockers && blockers.length > 0 && (
        <div
          role="alert"
          className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm"
          data-testid="config-policy-delete-children"
        >
          <p className="font-medium text-destructive">
            {i18n.t('policies:configurationPolicies.configurationPoliciesPage.deleteBlockedByChildren')}
          </p>
          <ul className="mt-2 list-disc space-y-0.5 pl-5">
            {blockers.map((child) => (
              <li key={child.id}>
                <EntityLink kind="policy" id={child.id} name={child.name} />
              </li>
            ))}
          </ul>
        </div>
      )}
    </ConfirmDialog>
  );
}
