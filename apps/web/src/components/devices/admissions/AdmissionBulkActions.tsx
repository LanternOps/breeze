// The review-list decisions for a reviewed device group (#13824 A3b): admit,
// dismiss, remove, keep and undo a dismissal for the selected devices of the
// Devices list. Each action sends only the selected devices in a state it
// applies to, at the group revision the list was read at. Admit and Remove
// change which devices the group's jobs run on, so they ask first. What a
// refusal does is in `admissionDecision.tsx`.
import { useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { GROUP_ADMISSION_ACTION_STATES, type GroupAdmissionAction, type GroupAdmissionState } from '@breeze/shared';
import { usePermissions } from '@/lib/permissions';
import {
  AdmissionConfirmDialog,
  isConfirmedAdmission,
  useAdmissionDecision,
  type AdmissionDecisionOptions,
  type ConfirmedAction,
} from './admissionDecision';

export interface AdmissionBulkActionsProps extends AdmissionDecisionOptions {
  groupName: string;
  /** The group revision the review list was read at; sent back with every decision. */
  groupRevision: number;
  /** The selected devices with their state in the review list (null = not in the review list). */
  selected: ReadonlyArray<{ id: string; state: GroupAdmissionState | null }>;
}

/** Button order. */
export const ADMISSION_ACTION_ORDER: readonly GroupAdmissionAction[] = ['admit', 'dismiss', 'remove', 'keep', 'undismiss'];

export function AdmissionBulkActions({
  groupId,
  groupName,
  groupRevision,
  selected,
  onDecided,
  onRevisionChanged,
}: AdmissionBulkActionsProps) {
  const { t } = useTranslation('devices');
  const { can } = usePermissions();
  const reasonId = useId();
  const [confirming, setConfirming] = useState<ConfirmedAction | null>(null);
  const { busy, blockedReason, decide } = useAdmissionDecision({ groupId, onDecided, onRevisionChanged });

  const eligible = useMemo(() => {
    const byAction = new Map<GroupAdmissionAction, string[]>();
    for (const action of ADMISSION_ACTION_ORDER) {
      const states = GROUP_ADMISSION_ACTION_STATES[action];
      byAction.set(action, selected.filter((d) => d.state !== null && states.includes(d.state)).map((d) => d.id));
    }
    return byAction;
  }, [selected]);

  if (!can('devices', 'write') || !can('devices', 'execute')) return null;
  const offered = ADMISSION_ACTION_ORDER.filter((action) => (eligible.get(action)?.length ?? 0) > 0);
  if (offered.length === 0) return null;

  const run = async (action: GroupAdmissionAction) => {
    await decide(action, eligible.get(action) ?? [], groupRevision);
    setConfirming(null);
  };

  const disabled = busy || blockedReason !== null;
  const total = selected.length;
  const confirmCount = confirming ? (eligible.get(confirming)?.length ?? 0) : 0;

  return (
    <div className="flex flex-col gap-1">
      <div role="group" aria-label={t('admissions.bulk.groupLabel', { group: groupName })} className="flex flex-wrap items-center gap-2">
        {offered.map((action) => {
          const count = eligible.get(action)?.length ?? 0;
          return (
            <button
              key={action}
              type="button"
              data-testid={`admission-bulk-${action}`}
              disabled={disabled}
              aria-describedby={blockedReason ? reasonId : undefined}
              onClick={() => (isConfirmedAdmission(action) ? setConfirming(action) : void run(action))}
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
      <AdmissionConfirmDialog
        action={confirming}
        count={confirmCount}
        groupName={groupName}
        busy={busy}
        onClose={() => setConfirming(null)}
        onConfirm={() => { if (confirming) void run(confirming); }}
      />
    </div>
  );
}
