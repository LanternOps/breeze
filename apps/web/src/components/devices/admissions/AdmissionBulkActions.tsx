// The review-list decisions for a reviewed device group (#13824 A3b): admit,
// dismiss, remove, keep and undo a dismissal for the selected devices of the
// Devices list. Each action sends only the selected devices in a state it
// applies to, at the group revision the list was read at. Admit and Remove
// change which devices the group's jobs run on, so they ask first.
//
// The POST needs devices:write and devices:execute, an interactive session and,
// where the deployment requires it, MFA. A 403 that is not about one device
// (session, MFA, permission, site) keeps the actions visible but disabled, with
// the server's reason under them.
import { useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MAX_GROUP_ADMISSION_DEVICE_IDS, type GroupAdmissionAction, type GroupAdmissionOutcome, type GroupAdmissionState } from '@breeze/shared';
import { usePermissions } from '@/lib/permissions';
import { ActionError } from '@/lib/runAction';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { showToast } from '../../shared/Toast';
import { PartialAdmissionDecisionError, decideAdmissions, type AdmissionDecisionResult } from './admissionApi';

export interface AdmissionBulkActionsProps {
  groupId: string;
  groupName: string;
  /** The group revision the review list was read at; sent back with every decision. */
  groupRevision: number;
  /** The selected devices with their state in the review list (null = not in the review list). */
  selected: ReadonlyArray<{ id: string; state: GroupAdmissionState | null }>;
  /** A decision landed: reload the review list and counts. */
  onDecided(result: AdmissionDecisionResult): void;
  /**
   * The loaded list is out of date: 409 GROUP_REVISION_CHANGED (the rule changed
   * since it loaded), 409 GROUP_NOT_REVIEWED, or a failed later batch of a
   * decision over 1,000 devices. Reload it.
   */
  onRevisionChanged(): void;
}

/** The review-list states each action applies to, in button order. */
const ACTION_STATES: ReadonlyArray<readonly [GroupAdmissionAction, readonly GroupAdmissionState[]]> = [
  ['admit', ['proposed', 'pinned_unmatched', 'dismissed']],
  ['dismiss', ['proposed', 'pinned_unmatched']],
  ['remove', ['admitted', 'removal_proposed']],
  ['keep', ['removal_proposed']],
  ['undismiss', ['dismissed']],
];

/** Actions that change which devices the group's jobs run on: confirmed first. */
type ConfirmedAction = Extract<GroupAdmissionAction, 'admit' | 'remove'>;
const isConfirmed = (action: GroupAdmissionAction): action is ConfirmedAction => action === 'admit' || action === 'remove';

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

export function AdmissionBulkActions({
  groupId,
  groupName,
  groupRevision,
  selected,
  onDecided,
  onRevisionChanged,
}: AdmissionBulkActionsProps) {
  const { t, i18n } = useTranslation('devices');
  const { can } = usePermissions();
  const reasonId = useId();
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<ConfirmedAction | null>(null);
  const [blockedReason, setBlockedReason] = useState<string | null>(null);

  const eligible = useMemo(() => {
    const byAction = new Map<GroupAdmissionAction, string[]>();
    for (const [action, states] of ACTION_STATES) {
      byAction.set(action, selected.filter((d) => d.state !== null && states.includes(d.state)).map((d) => d.id));
    }
    return byAction;
  }, [selected]);

  if (!can('devices', 'write') || !can('devices', 'execute')) return null;
  const offered = ACTION_STATES.filter(([action]) => (eligible.get(action)?.length ?? 0) > 0);
  if (offered.length === 0) return null;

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

  const decide = async (action: GroupAdmissionAction) => {
    const deviceIds = eligible.get(action) ?? [];
    if (busy || deviceIds.length === 0) return;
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
          if (isSessionRefusal(err)) setBlockedReason(err.message);
          if (batched) onRevisionChanged();
        }
        return;
      }
      showToast({ type: 'error', message: t('admissions.bulk.errorFallback') });
      if (batched) onRevisionChanged();
    } finally {
      setBusy(false);
      setConfirming(null);
    }
  };

  const disabled = busy || blockedReason !== null;
  const total = selected.length;
  const confirmCount = confirming ? (eligible.get(confirming)?.length ?? 0) : 0;

  return (
    <div className="flex flex-col gap-1">
      <div role="group" aria-label={t('admissions.bulk.groupLabel', { group: groupName })} className="flex flex-wrap items-center gap-2">
        {offered.map(([action]) => {
          const count = eligible.get(action)?.length ?? 0;
          return (
            <button
              key={action}
              type="button"
              data-testid={`admission-bulk-${action}`}
              disabled={disabled}
              aria-describedby={blockedReason ? reasonId : undefined}
              onClick={() => (isConfirmed(action) ? setConfirming(action) : void decide(action))}
              className="flex items-center rounded-md border bg-background px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t(/* i18n-dynamic */ `admissions.bulk.${action}`)}
              {count < total && (
                <span className="ml-1 text-xs text-muted-foreground">
                  ({t('deviceList.eligibleOfSelected', { count, total })})
                </span>
              )}
            </button>
          );
        })}
      </div>
      {blockedReason && (
        <p id={reasonId} data-testid="admission-bulk-blocked-reason" className="text-xs text-muted-foreground">
          {blockedReason}
        </p>
      )}
      <ConfirmDialog
        open={confirming !== null}
        onClose={() => setConfirming(null)}
        onConfirm={() => { if (confirming) void decide(confirming); }}
        title={confirming === 'remove'
          ? t('admissions.bulk.confirmRemoveTitle', { count: confirmCount, group: groupName })
          : t('admissions.bulk.confirmAdmitTitle', { count: confirmCount, group: groupName })}
        message={confirming === 'remove'
          ? t('admissions.bulk.confirmRemoveMessage', { count: confirmCount })
          : t('admissions.bulk.confirmAdmitMessage', { count: confirmCount })}
        confirmLabel={confirming === 'remove' ? t('admissions.bulk.remove') : t('admissions.bulk.admit')}
        variant={confirming === 'remove' ? 'destructive' : 'warning'}
        isLoading={busy}
        confirmTestId="admission-bulk-confirm"
      />
    </div>
  );
}
