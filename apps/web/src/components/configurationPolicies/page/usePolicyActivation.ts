import { useCallback, useRef } from 'react';
import { i18n } from '@/lib/i18n';
import { ActionError } from '@/lib/runAction';
import { showToast } from '../../shared/Toast';
import { applyAssignments } from '../appliesTo/appliesToApi';
import type { ApplyPayload } from '../appliesTo/appliesToDraft';
import type { EnsurePolicyResult } from '../featureTabs/policyCreateContext';
import type { AllowlistQuestion } from '../../software/useAllowlistConfirm';
import { readAddedImpact, readDirectImpact, readPolicySoftwareLink } from '../../software/allowlistReach';
import { changePolicyStatus } from './policyStatusApi';
import type { LostAnswer } from './useLostAnswer';

type Options = {
  /** The policy's id, creating it (inactive) when it does not exist yet. */
  ensurePolicy: (opts?: { successMessage?: string }) => Promise<EnsurePolicyResult>;
  /** Activate committed: the targets were applied and the status PATCH succeeded. */
  onActivated: (policyId: string) => void;
  /** The targets were applied but the activation was refused: the page re-reads where it applies. */
  onAppliedOnly: (policyId: string) => void;
  /** Don't apply yet: the policy exists, inactive and applied nowhere. */
  onLeftInactive: (policyId: string, created: boolean) => void;
  /** #3381: asks before a default-deny software allowlist reaches devices. */
  confirmAllowlist: (question: AllowlistQuestion) => Promise<boolean>;
};

const errorText = (err: unknown): string =>
  err instanceof Error && err.message ? err.message : i18n.t('policies:configurationPolicies.policyStateActions.changeFailed');

/** Repeats a read until it has an answer. Null: the person closed the drawer before. */
export type ReadUntilKnown = LostAnswer['readUntilKnown'];

/** The policy to go on with. After a create without an answer it is looked for until that is known. */
async function settled(ensured: EnsurePolicyResult, readUntilKnown: ReadUntilKnown): Promise<EnsurePolicyResult> {
  if (ensured.ok || !ensured.settle) return ensured;
  try {
    return (await readUntilKnown(ensured.settle)) ?? { ok: false, message: null };
  } finally {
    ensured.release?.();
  }
}

/**
 * Activate with an explicit applies-to decision (plan W03d C3; spec "Create:
 * inactive until activated"). Activate runs, in this order: create (if the
 * policy does not exist yet), Apply the staged targets, then the status
 * PATCH. A step that fails stops the sequence, so a failed Apply never
 * activates the policy. Each call resolves to an error message, '' when the
 * login redirect handles it, or null on success.
 */
export function usePolicyActivation({ ensurePolicy, onActivated, onAppliedOnly, onLeftInactive, confirmAllowlist }: Options) {
  // The change last applied, per policy. When the targets were applied but the
  // activation was refused, a retry of the same change only activates: sending
  // the same targets again would be refused as already assigned.
  const applied = useRef<{ policyId: string; change: string } | null>(null);
  const onActivate = useCallback(
    async (payload: ApplyPayload, readUntilKnown: ReadUntilKnown): Promise<string | null> => {
      const ensured = await settled(await ensurePolicy(), readUntilKnown);
      if (!ensured.ok) return ensured.message ?? '';
      const policyId = ensured.id;
      const change = JSON.stringify(payload);
      const alreadyApplied = applied.current?.policyId === policyId && applied.current.change === change;
      // After the create, so a policy that inherits its parent's allowlist is seen too.
      const go = await confirmAllowlist({
        softwarePolicyId: await readPolicySoftwareLink(policyId),
        readImpact: () => (alreadyApplied ? readDirectImpact(policyId) : readAddedImpact(policyId, payload)),
        confirmLabel: i18n.t('policies:configurationPolicies.policyStateActions.activateAction'),
      });
      if (!go) return '';
      try {
        if (!alreadyApplied) {
          await applyAssignments(policyId, payload, { silentSuccess: true, toastConflict: true });
          applied.current = { policyId, change };
        }
      } catch (err) {
        if (err instanceof ActionError && err.status === 401) return '';
        if (!(err instanceof ActionError)) {
          showToast({ type: 'error', message: i18n.t('policies:configurationPolicies.activation.applyFailedStaysInactive') });
        }
        return i18n.t('policies:configurationPolicies.activation.applyFailedStaysInactive');
      }
      try {
        await changePolicyStatus(policyId, 'active', 'inactive');
      } catch (err) {
        onAppliedOnly(policyId);
        if (err instanceof ActionError && err.status === 401) return '';
        if (!(err instanceof ActionError)) {
          showToast({ type: 'error', message: i18n.t('policies:configurationPolicies.policyStateActions.changeFailed') });
        }
        return i18n.t('policies:configurationPolicies.activation.activateFailedAfterApply', { reason: errorText(err) });
      }
      onActivated(policyId);
      return null;
    },
    [ensurePolicy, onActivated, onAppliedOnly, confirmAllowlist],
  );

  const onDontApply = useCallback(async (readUntilKnown: ReadUntilKnown): Promise<string | null> => {
    const ensured = await settled(
      await ensurePolicy({ successMessage: i18n.t('policies:configurationPolicies.policyCreate.savedInactiveToast') }),
      readUntilKnown,
    );
    if (!ensured.ok) return ensured.message ?? '';
    onLeftInactive(ensured.id, ensured.created);
    return null;
  }, [ensurePolicy, onLeftInactive]);

  return { onActivate, onDontApply };
}
