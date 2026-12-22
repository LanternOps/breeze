/**
 * The drawer's Removal column (feature #14640 W5, spec §4.2 "Application
 * drawer"): the latest removal state of the title on each device, read from
 * the `softwareRemoval` projection of `POST /devices/query`, with a short hint
 * derived from the stored (redacted) agent reason and the reason itself as the
 * cell's title. The server keeps no hint of its own, so the hint is only
 * offered for reasons this module recognizes.
 */
import {
  SOFTWARE_REMOVAL_TARGET_STATUSES,
  type DeviceListSoftwareRemovalProjection,
  type FilterFieldDefinition,
  type FilterOperator,
  type SoftwareRemovalTargetStatus,
} from '@breeze/shared';
import type { TFunction } from 'i18next';
import { i18n } from '@/lib/i18n';
import type { ListColumn } from '../../shared/list/types';
import type { DeviceRow } from '../../../lib/deviceList/types';

/** The column id (stored in the drawer's list preferences). */
export const SOFTWARE_REMOVAL_COLUMN_ID = 'software.removal';

/** The reason the API stores on an open target whose device left the run's organization. */
const DEVICE_LEFT_REASON = 'The device is no longer in this organization';

/** The projection request; an absent vendor matches only runs of a title without one, as the drawer's `software` projection does. */
export function softwareRemovalInclude(name: string, vendor: string | null | undefined) {
  return { name: 'softwareRemoval', args: { name, vendor: vendor ?? '' } };
}

export function removalOf(row: DeviceRow): DeviceListSoftwareRemovalProjection | null {
  const value = row.projections?.softwareRemoval as DeviceListSoftwareRemovalProjection | undefined;
  return value && value.status ? value : null;
}

export type RemovalHint =
  | 'noSilentUninstaller'
  | 'accessDenied'
  | 'unsupported'
  | 'stillPresent'
  | 'timedOut'
  | 'notFound'
  | 'deviceLeft'
  | 'expired';

const HINT_PATTERNS: Array<[RemovalHint, RegExp]> = [
  ['noSilentUninstaller', /refusing to guess silent switches|no QuietUninstallString/i],
  ['stillPresent', /still present/i],
  ['accessDenied', /access is denied|access denied|permission denied|operation not permitted/i],
  ['unsupported', /\b(?:unsupported|not supported) on\b/i],
  ['timedOut', /timed out|\btimeout\b/i],
  ['notFound', /no installed package|no package found|could not find|not found/i],
];

const HINTED_STATUSES: ReadonlySet<SoftwareRemovalTargetStatus> = new Set(['failed', 'expired', 'cancelled']);

/** A short explanation of why a removal did not finish, or null when the reason is not one this module recognizes. */
export function removalHint(status: SoftwareRemovalTargetStatus | null, reason: string | null): RemovalHint | null {
  if (!status || !HINTED_STATUSES.has(status)) return null;
  if (reason?.trim() === DEVICE_LEFT_REASON) return 'deviceLeft';
  if (status === 'expired') return 'expired';
  if (!reason) return null;
  return HINT_PATTERNS.find(([, pattern]) => pattern.test(reason))?.[0] ?? null;
}

export function hintLabel(hint: RemovalHint): string {
  switch (hint) {
    case 'noSilentUninstaller': return i18n.t('policies:software.removal.hints.noSilentUninstaller');
    case 'accessDenied': return i18n.t('policies:software.removal.hints.accessDenied');
    case 'unsupported': return i18n.t('policies:software.removal.hints.unsupported');
    case 'stillPresent': return i18n.t('policies:software.removal.hints.stillPresent');
    case 'timedOut': return i18n.t('policies:software.removal.hints.timedOut');
    case 'notFound': return i18n.t('policies:software.removal.hints.notFound');
    case 'deviceLeft': return i18n.t('policies:software.removal.hints.deviceLeft');
    case 'expired': return i18n.t('policies:software.removal.hints.expired');
  }
}

/** The column passes the app's `i18n.t`; the filter factory passes the page's own `t`. */
export function removalStatusLabel(status: SoftwareRemovalTargetStatus, t: TFunction): string {
  switch (status) {
    case 'queued': return t('policies:software.removal.status.queued');
    case 'running': return t('policies:software.removal.status.running');
    case 'uninstalled': return t('policies:software.removal.status.uninstalled');
    case 'removed': return t('policies:software.removal.status.removed');
    case 'still_present': return t('policies:software.removal.status.still_present');
    case 'failed': return t('policies:software.removal.status.failed');
    case 'expired': return t('policies:software.removal.status.expired');
    case 'cancelled': return t('policies:software.removal.status.cancelled');
    case 'skipped': return t('policies:software.removal.status.skipped');
  }
}

const TONE: Partial<Record<SoftwareRemovalTargetStatus, string>> = {
  failed: 'text-destructive',
  still_present: 'text-destructive',
  expired: 'text-destructive',
  removed: 'text-success',
};

export function softwareRemovalColumn(): ListColumn<DeviceRow> {
  return {
    id: SOFTWARE_REMOVAL_COLUMN_ID,
    label: i18n.t('policies:software.removal.column'),
    defaultVisible: true,
    card: 'field',
    testId: 'device-col-software-removal',
    cell: (row) => {
      const removal = removalOf(row);
      if (!removal?.status) {
        return <span data-testid="software-removal-state" className="text-muted-foreground">-</span>;
      }
      const status = removal.status;
      // A queued uninstall on an offline device waits for its next check-in.
      const label = status === 'queued' && row.status === 'offline'
        ? i18n.t('policies:software.removal.status.waiting')
        : removalStatusLabel(status, i18n.t);
      const hint = removalHint(status, removal.reason);
      return (
        <span data-testid="software-removal-state" title={removal.reason ?? undefined} className="block min-w-0">
          <span className={`block ${TONE[status] ?? ''}`}>{label}</span>
          {hint && <span className="block text-xs text-muted-foreground">{hintLabel(hint)}</span>}
        </span>
      );
    },
    exportProjection: { projection: 'softwareRemoval', field: 'status' },
    exportValue: (row) => removalOf(row)?.status ?? null,
  };
}

const STATUS_OPERATORS: FilterOperator[] = ['in', 'notIn', 'equals', 'notEquals', 'isNull', 'isNotNull'];

/** The projection's filter field (`deviceListQuery/projections/softwareRemoval.ts` in the API), labelled with the page's `t`. */
export function softwareRemovalFilterFields(t: TFunction<'policies'>): FilterFieldDefinition[] {
  return [{
    key: 'softwareRemoval.status',
    label: t('policies:software.removal.column'),
    category: 'software',
    type: 'enum',
    operators: STATUS_OPERATORS,
    enumValues: [...SOFTWARE_REMOVAL_TARGET_STATUSES],
    enumLabels: Object.fromEntries(SOFTWARE_REMOVAL_TARGET_STATUSES.map((s) => [s, removalStatusLabel(s, t)])),
  }];
}
