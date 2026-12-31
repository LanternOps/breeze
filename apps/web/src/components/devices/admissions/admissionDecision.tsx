// Sends a person's decision about devices of a reviewed group, says what it did
// and what the list should do next (#13824 A3b, #14079). The review bar of the
// old Devices list and the shared device list both decide through it, so a
// refusal, a stale revision and a partly saved decision read the same on both.
//
// The POST needs devices:write and devices:execute, an interactive session and,
// where the deployment requires it, MFA. A 403 that is not about one device
// (session, MFA, permission, site) is kept as `blockedReason`: the caller keeps
// its actions visible but disabled, with the server's reason.
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MAX_GROUP_ADMISSION_DEVICE_IDS, type GroupAdmissionAction, type GroupAdmissionOutcome } from '@breeze/shared';
import { ActionError } from '@/lib/runAction';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { showToast } from '../../shared/Toast';
import { PartialAdmissionDecisionError, decideAdmissions, type AdmissionDecisionResult } from './admissionApi';

export interface AdmissionDecisionOptions {
  groupId: string;
  /** A decision landed: reload the review list and counts. */
  onDecided(result: AdmissionDecisionResult): void;
  /**
   * The loaded list is out of date: 409 GROUP_REVISION_CHANGED (the rule changed
   * since it loaded), 409 GROUP_NOT_REVIEWED, or a failed later batch of a
   * decision over 1,000 devices. Reload it.
   */
  onRevisionChanged(): void;
}

/** Actions that change which devices the group's jobs run on: confirmed first. */
export type ConfirmedAction = Extract<GroupAdmissionAction, 'admit' | 'remove'>;
export const isConfirmedAdmission = (action: GroupAdmissionAction): action is ConfirmedAction => action === 'admit' || action === 'remove';

/** Outcomes in summary order; `ok` reads as the action's own past tense. */
const OUTCOME_ORDER: readonly GroupAdmissionOutcome[] = ['ok', 'not_member', 'no_access', 'not_admitted', 'not_dismissed'];
const OUTCOME_KEY: Record<Exclude<GroupAdmissionOutcome, 'ok'>, string> = {
  not_member: 'notMember',
  no_access: 'noAccess',
  not_admitted: 'notAdmitted',
  not_dismissed: 'notDismissed',
};

/**
 * 403s that disable the actions for this session: MFA_REQUIRED and any 403
 * without a code (the interactive-session refusal carries none). The server's
 * message is shown as the reason.
 */
function isSessionRefusal(err: ActionError): boolean {
  return err.status === 403 && (err.code === undefined || err.code === 'MFA_REQUIRED');
}

/**
 * `decide` sends one decision for `groupId` at the revision its devices were
 * read at. It settles when the decision has, and never throws. One decision at
 * a time: one asked for while another is being saved is not sent, also from a
 * dialog opened before that one started.
 */
export function useAdmissionDecision({ groupId, onDecided, onRevisionChanged }: AdmissionDecisionOptions) {
  const { t, i18n } = useTranslation('devices');
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  // A refusal is about this session and this group: another group may allow it.
  const [refusal, setRefusal] = useState<{ groupId: string; reason: string } | null>(null);

  const summarize = (action: GroupAdmissionAction, outcomes: AdmissionDecisionResult['outcomes']): string => {
    const parts = OUTCOME_ORDER.filter((o) => outcomes[o] > 0).map((o) =>
      // i18n-dynamic: one key per action / outcome, all under admissions.bulk.outcome.
      t(/* i18n-dynamic */ `admissions.bulk.outcome.${o === 'ok' ? action : OUTCOME_KEY[o]}`, { count: outcomes[o] }),
    );
    if (parts.length === 0) return t('admissions.bulk.noneDecided');
    // The UI language's list separator ("120 admitted, 13 not members").
    try {
      return new Intl.ListFormat(i18n.resolvedLanguage ?? i18n.language, { type: 'unit', style: 'short' }).format(parts);
    } catch {
      return parts.join(', ');
    }
  };

  const decide = async (action: GroupAdmissionAction, deviceIds: readonly string[], groupRevision: number) => {
    if (deviceIds.length === 0) return;
    if (saving.current) {
      showToast({ type: 'warning', message: t('devicesPage.toasts.matchingBusy') });
      return;
    }
    saving.current = true;
    setBusy(true);
    try {
      const result = await decideAdmissions(
        groupId,
        { action, deviceIds, groupRevision },
        { errorFallback: t('admissions.bulk.errorFallback') },
      );
      showToast({ type: result.outcomes.ok > 0 ? 'success' : 'warning', message: summarize(action, result.outcomes) });
      onDecided(result);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      // A decision over 1,000 devices is sent in batches, each committed on its
      // own: after a failed later batch the list no longer shows what was saved.
      const batched = deviceIds.length > MAX_GROUP_ADMISSION_DEVICE_IDS;
      if (err instanceof PartialAdmissionDecisionError) {
        // runAction toasted the failed batch; say what the saved batches did.
        showToast({ type: 'warning', message: t('admissions.bulk.partial', { summary: summarize(action, err.committed.outcomes) }) });
      }
      if (err instanceof ActionError) {
        // runAction has toasted the server's coded copy, which says why.
        if (err.status === 409 && (err.code === 'GROUP_REVISION_CHANGED' || err.code === 'GROUP_NOT_REVIEWED')) {
          onRevisionChanged();
        } else {
          if (isSessionRefusal(err)) setRefusal({ groupId, reason: err.message });
          if (batched) onRevisionChanged();
        }
        return;
      }
      showToast({ type: 'error', message: t('admissions.bulk.errorFallback') });
      if (batched) onRevisionChanged();
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  return { busy, blockedReason: refusal?.groupId === groupId ? refusal.reason : null, decide };
}

/** Asks before Admit or Remove, naming the count, the group and the effect on its jobs. */
export function AdmissionConfirmDialog({ action, count, groupName, busy, onClose, onConfirm }: {
  action: ConfirmedAction | null;
  count: number;
  groupName: string;
  busy: boolean;
  onClose(): void;
  onConfirm(): void;
}) {
  const { t } = useTranslation('devices');
  const remove = action === 'remove';
  return (
    <ConfirmDialog
      open={action !== null}
      onClose={onClose}
      onConfirm={onConfirm}
      title={remove
        ? t('admissions.bulk.confirmRemoveTitle', { count, group: groupName })
        : t('admissions.bulk.confirmAdmitTitle', { count, group: groupName })}
      message={remove ? t('admissions.bulk.confirmRemoveMessage', { count }) : t('admissions.bulk.confirmAdmitMessage', { count })}
      confirmLabel={remove ? t('admissions.bulk.remove') : t('admissions.bulk.admit')}
      variant={remove ? 'destructive' : 'warning'}
      isLoading={busy}
      confirmTestId="admission-bulk-confirm"
    />
  );
}
