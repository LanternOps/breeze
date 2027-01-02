/**
 * The confirm step of "select all matching" on the device list (spec §3.3,
 * contract C7): what the server resolved for one action, read in one
 * statement at confirm time, so the counts are the ones the ids came from.
 *
 * - Included: the eligible count. Skipped: one line per reason the server gave.
 * - Lock also says an offline device is locked only if it reconnects within
 *   the wait, as the per-page Lock confirm does (#14375). Reboot says that it
 *   waits for a device that is not online (#14905); the server does not say how
 *   many of them there are.
 * - Over the action's cap, blocked (`mixedOrg`, `belowMin`) or with nothing
 *   eligible, the dialog says why and Confirm stays disabled (no ids came back).
 * - When fields devices report about themselves chose the set, it says which
 *   (field labels), or the generic note for a device group whose rule the
 *   user cannot read (owner answer 1, 2026-12-12).
 * - A device group decision lists the exact devices it will be made on, each
 *   with its organization, site and enrollment time (what a person checks a
 *   proposal by, since the device reports none of them) and the start of its
 *   id, which tells apart devices that look the same (#14079).
 */
import type { JSX, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { LOCK_MIN_AGENT_VERSION, LOCK_OFFLINE_WAIT_MINUTES } from '@breeze/shared';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { formatDateTime } from '../../../lib/dateTimeFormat';
import { formatNumber } from '../../../lib/i18n/format';
import { admissionStateLabel } from '../admissions/AdmissionCell';
import type { MatchingResolution, MatchingSkipReason } from '../../shared/list/types';
import { useFilterFieldLookup } from '../pageFilterFields';
import type { DeviceAction } from './deviceActions';

/** The marker the server sends for a device group whose rule the user cannot read. */
export const GROUP_HIDDEN_FIELD = 'group:hidden';

/** Fields only a projection adds, which the filter catalog has no label for. */
const PROJECTION_FIELD_LABEL_KEYS: Readonly<Record<string, string>> = {
  'software.app.installed': 'deviceListV2.matching.projectionFields.softwareInstalled',
  'patch.missing': 'deviceListV2.matching.projectionFields.patchMissing',
  'software.app.version': 'deviceListV2.matching.projectionFields.softwareVersion',
};

const SKIP_ORDER: readonly MatchingSkipReason[] = [
  'excluded', 'notAgent', 'notManual', 'decommissioned', 'status', 'admissionState',
  'lockMacos', 'lockOsNotSupported', 'lockAgentUpgrade',
  'noApprovedPatches',
];

export interface MatchingConfirmDialogProps {
  action: DeviceAction;
  resolution: MatchingResolution;
  /** Replaces the generic title. */
  title?: string;
  /** What confirming changes, said first. */
  effect?: string;
  onClose(): void;
  onConfirm(): void;
  testId: string;
  /** A question the action asks before it runs, e.g. a restart's BitLocker box (#13204). */
  children?: ReactNode;
}

/** Why the resolved selection cannot run, or null when it can. */
function blockedReason(
  action: DeviceAction,
  resolution: MatchingResolution,
  t: ReturnType<typeof useTranslation>['t'],
): string | null {
  if (resolution.overCap) {
    return t('common:list.bulk.overCap', {
      action: action.label,
      max: formatNumber(resolution.maxTargets),
      eligible: formatNumber(resolution.eligibleCount),
    });
  }
  if (resolution.blockReason === 'mixedOrg') return t('common:list.bulk.mixedOrg');
  if (resolution.blockReason === 'belowMin') {
    return t('common:list.bulk.belowMin', { action: action.label, min: formatNumber(action.minTargets ?? 1) });
  }
  if (resolution.eligibleIds.length === 0) return t('common:list.bulk.noneEligible', { action: action.label });
  return null;
}

export function MatchingConfirmDialog({ action, resolution, title, effect, onClose, onConfirm, testId, children }: MatchingConfirmDialogProps): JSX.Element {
  const { t } = useTranslation('devices');
  const fieldLookup = useFilterFieldLookup();
  const blocked = blockedReason(action, resolution, t);
  const skipped = SKIP_ORDER.filter((reason) => (resolution.skipped[reason] ?? 0) > 0);
  const groupHidden = resolution.deviceReportedFields.includes(GROUP_HIDDEN_FIELD);
  const fieldLabels = resolution.deviceReportedFields
    .filter((field) => field !== GROUP_HIDDEN_FIELD)
    .map((field) => {
      const key = PROJECTION_FIELD_LABEL_KEYS[field];
      return key ? t(/* i18n-dynamic */ key) : (fieldLookup.get(field)?.label ?? field);
    });

  const message = (
    <>
    {effect && <span className="mb-1 block">{effect}</span>}
    <span data-testid={`${testId}-eligible`}>
      {t('deviceListV2.matching.included', { formatted: formatNumber(resolution.eligibleCount) })}
    </span>
    {action.id === 'lock' && (
      <span className="mt-1 block" data-testid={`${testId}-lock-offline`}>
        {t('deviceListV2.matching.lockOfflineExpiry', { minutes: LOCK_OFFLINE_WAIT_MINUTES })}
      </span>
    )}
    {action.id === 'reboot' && (
      <span className="mt-1 block" data-testid={`${testId}-reboot-offline`}>
        {t('deviceListV2.matching.rebootOffline')}
      </span>
    )}
    </>
  );

  const devices = resolution.reviewDevices ?? [];
  const details = (
    <div className="space-y-3 text-sm">
      {devices.length > 0 && (
        <ul
          className="max-h-64 divide-y overflow-y-auto rounded-md border"
          aria-label={t('deviceListV2.matching.devices')}
          tabIndex={0}
          data-testid={`${testId}-devices`}
        >
          {devices.map((device) => (
            <li key={device.id} className="px-3 py-2">
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-medium">{device.name}</span>
                <span className="font-mono text-[11px] text-muted-foreground" title={device.id}>{device.id.slice(0, 8)}</span>
              </div>
              <div className="text-xs text-muted-foreground">
                {[
                  device.orgName,
                  device.siteName,
                  device.enrolledAt && t('admissions.review.enrolled', { date: formatDateTime(device.enrolledAt) }),
                  admissionStateLabel(t, device.state),
                ].filter(Boolean).join(' · ')}
              </div>
            </li>
          ))}
        </ul>
      )}
      {skipped.length > 0 && (
        <div>
          <p className="font-medium">{t('deviceListV2.matching.skippedHeading')}</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5" data-testid={`${testId}-skipped`}>
            {skipped.map((reason) => (
              <li key={reason} data-testid={`${testId}-skipped-${reason}`}>
                {t(/* i18n-dynamic */ `deviceListV2.matching.skipped.${reason}`, {
                  formatted: formatNumber(resolution.skipped[reason] ?? 0),
                  version: LOCK_MIN_AGENT_VERSION,
                })}
              </li>
            ))}
          </ul>
        </div>
      )}
      {(fieldLabels.length > 0 || groupHidden) && (
        <p className="text-muted-foreground" data-testid={`${testId}-device-reported`}>
          {fieldLabels.length > 0 && t('deviceListV2.matching.deviceReported', { fields: fieldLabels.join(', ') })}
          {fieldLabels.length > 0 && groupHidden && ' '}
          {groupHidden && t('deviceListV2.matching.groupHidden')}
        </p>
      )}
      {children}
      {blocked && (
        <p className="font-medium text-destructive" role="alert" data-testid={`${testId}-blocked`}>
          {blocked}
        </p>
      )}
    </div>
  );

  return (
    <ConfirmDialog
      open
      onClose={onClose}
      onConfirm={onConfirm}
      title={title ?? t('deviceListV2.matching.title', { action: action.label })}
      message={message}
      confirmLabel={action.label}
      variant={action.confirm === 'destructive' ? 'destructive' : 'warning'}
      confirmDisabled={blocked !== null}
      confirmTestId={`${testId}-confirm-button`}
      dialogTestId={`${testId}-confirm`}
    >
      {details}
    </ConfirmDialog>
  );
}
