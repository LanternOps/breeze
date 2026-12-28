/**
 * The drawer's Removal column (feature #14640 W5, spec §4.2 "Application
 * drawer"): the latest removal state of the title on each device, read from
 * the `softwareRemoval` projection of `POST /devices/query`, with a short hint
 * derived from the stored (redacted) agent reason and the reason itself as the
 * cell's title. The server keeps no hint of its own, so the hint is only
 * offered for reasons softwareRemovalReasonHint recognizes; the server cuts a
 * long reason so that it still gets its hint (#14839). An uninstall a software policy
 * queued by itself (keep removing) belongs to no removal and is said on its
 * own line of the cell (#14796); one that a maintenance window holds says so,
 * with the time the window ends (#14841).
 */
import {
  SOFTWARE_REMOVAL_AUTOMATIC_STATES,
  SOFTWARE_REMOVAL_DEVICE_STATES,
  softwareRemovalReasonHint,
  type DeviceListSoftwareRemovalProjection,
  type FilterFieldDefinition,
  type FilterOperator,
  type SoftwareRemovalAutomaticState,
  type SoftwareRemovalDeviceState,
  type SoftwareRemovalReasonHint,
} from '@breeze/shared';
import type { TFunction } from 'i18next';
import { i18n } from '@/lib/i18n';
import { formatDateTime } from '@/lib/dateTimeFormat';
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
  return value && (value.status || value.automatic) ? value : null;
}

export type RemovalHint = SoftwareRemovalReasonHint | 'deviceLeft' | 'expired';

const HINTED_STATUSES: ReadonlySet<SoftwareRemovalDeviceState> = new Set(['failed', 'expired', 'cancelled']);

/** A short explanation of why a removal did not finish, or null when the reason is not a recognized one. */
export function removalHint(status: SoftwareRemovalDeviceState | null, reason: string | null): RemovalHint | null {
  if (!status || !HINTED_STATUSES.has(status)) return null;
  if (reason?.trim() === DEVICE_LEFT_REASON) return 'deviceLeft';
  if (status === 'expired') return 'expired';
  if (!reason) return null;
  return softwareRemovalReasonHint(reason);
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
export function removalStatusLabel(status: SoftwareRemovalDeviceState, t: TFunction): string {
  switch (status) {
    case 'queued': return t('policies:software.removal.status.queued');
    case 'running': return t('policies:software.removal.status.running');
    case 'uninstalled': return t('policies:software.removal.status.uninstalled');
    case 'removed': return t('policies:software.removal.status.removed');
    case 'found_again': return t('policies:software.removal.status.found_again');
    case 'still_present': return t('policies:software.removal.status.still_present');
    case 'failed': return t('policies:software.removal.status.failed');
    case 'expired': return t('policies:software.removal.status.expired');
    case 'cancelled': return t('policies:software.removal.status.cancelled');
    case 'skipped': return t('policies:software.removal.status.skipped');
  }
}

function automaticLabel(state: SoftwareRemovalAutomaticState): string {
  switch (state) {
    case 'queued': return i18n.t('policies:software.removal.automatic.queued');
    case 'waiting': return i18n.t('policies:software.removal.automatic.waiting');
    case 'running': return i18n.t('policies:software.removal.automatic.running');
    case 'failed': return i18n.t('policies:software.removal.automatic.failed');
  }
}

const TONE: Partial<Record<SoftwareRemovalDeviceState, string>> = {
  failed: 'text-destructive',
  still_present: 'text-destructive',
  expired: 'text-destructive',
  removed: 'text-success',
  found_again: 'text-warning',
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
      if (!removal) {
        return <span data-testid="software-removal-state" className="text-muted-foreground">-</span>;
      }
      const { status, automatic } = removal;
      // A queued uninstall on an offline device waits for its next check-in.
      const label = status === 'queued' && row.status === 'offline'
        ? i18n.t('policies:software.removal.status.waiting')
        : status && removalStatusLabel(status, i18n.t);
      const hint = removalHint(status, removal.reason);
      return (
        <span data-testid="software-removal-state" title={removal.reason ?? undefined} className="block min-w-0">
          {status && <span className={`block ${TONE[status] ?? ''}`}>{label}</span>}
          {hint && <span className="block text-xs text-muted-foreground">{hintLabel(hint)}</span>}
          {automatic && (
            <span className={`block ${automatic === 'failed' ? 'text-destructive' : ''}`}>{automaticLabel(automatic)}</span>
          )}
          {automatic === 'waiting' && removal.automaticUntil && (
            <span className="block text-xs text-muted-foreground">
              {i18n.t('policies:software.removal.automatic.windowEnds', { time: formatDateTime(removal.automaticUntil) })}
            </span>
          )}
        </span>
      );
    },
    exportProjection: { projection: 'softwareRemoval', field: 'status' },
    exportValue: (row) => removalOf(row)?.status ?? null,
  };
}

const STATUS_OPERATORS: FilterOperator[] = ['in', 'notIn', 'equals', 'notEquals', 'isNull', 'isNotNull'];

/**
 * The projection's filter fields (`deviceListQuery/projections/softwareRemoval.ts`
 * in the API), labelled with the page's `t`. `removed` is not offered: every
 * device of the drawer's list reports the application.
 */
export function softwareRemovalFilterFields(t: TFunction<'policies'>): FilterFieldDefinition[] {
  return [{
    key: 'softwareRemoval.status',
    label: t('policies:software.removal.column'),
    category: 'software',
    type: 'enum',
    operators: STATUS_OPERATORS,
    enumValues: SOFTWARE_REMOVAL_DEVICE_STATES.filter((s) => s !== 'removed'),
    enumLabels: Object.fromEntries(SOFTWARE_REMOVAL_DEVICE_STATES.map((s) => [s, removalStatusLabel(s, t)])),
  }, {
    key: 'softwareRemoval.automatic',
    label: t('policies:software.removal.automatic.label'),
    category: 'software',
    type: 'enum',
    operators: STATUS_OPERATORS,
    enumValues: [...SOFTWARE_REMOVAL_AUTOMATIC_STATES],
    enumLabels: Object.fromEntries(SOFTWARE_REMOVAL_AUTOMATIC_STATES.map((s) => [
      s, s === 'waiting' ? t('policies:software.removal.status.waitingForWindow') : removalStatusLabel(s, t),
    ])),
  }];
}
