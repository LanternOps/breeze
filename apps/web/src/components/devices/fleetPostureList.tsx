/**
 * What the Fleet posture report's drill-down gives the shared device list: the
 * `managementPosture` projection for the clicked product, the locked preset,
 * its columns and filter fields, and the list's hash keys.
 * Plan: docs/superpowers/plans/web-ui/2026-12-11-shared-list-component.md, W6b item 5.
 */
import type { TFunction } from 'i18next';
import type {
  DeviceListManagementPostureProjection,
  DeviceListManagementPostureProjectionArgs,
  DeviceListManagementPostureStatus,
  DeviceListQuery,
  FilterConditionGroup,
  FilterFieldDefinition,
  FilterOperator,
} from '@breeze/shared';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { replaceUrl } from '@/lib/replaceUrl';
import { STATUS_BADGE, type CategoryKey } from '../../lib/postureCategories';
import type { DeviceRow } from '../../lib/deviceList/types';
import { MissingValue } from '../shared/states/MissingValue';
import type { ListColumn } from '../shared/list/types';
import { EMPTY_LIST_HASH_STATE, writeListHash } from '../shared/list/useListHashState';

// Keys are namespace-qualified (`devices:`) so the key-usage guard resolves them.
type T = TFunction<'devices'>;

/** Preference key of the drill-down list. */
export const FLEET_POSTURE_LIST_ID = 'devices.fleet-posture';

/** Prefix of the list's hash keys: the report's category is the hash's tab. */
export const FLEET_POSTURE_HASH_PREFIX = 'posture';

const STATUSES: readonly DeviceListManagementPostureStatus[] = ['active', 'installed', 'unknown'];

/** Whether the summary's status is one the scan defines (the projection takes no other). */
export function isPostureStatus(value: string): value is DeviceListManagementPostureStatus {
  return (STATUSES as readonly string[]).includes(value);
}

/** The scan's status as the report shows it; a status the scan does not define reads as itself. */
export function postureStatusLabel(t: T, status: string): string {
  switch (status) {
    case 'active': return t('devices:fleetPosture.statusActive');
    case 'installed': return t('devices:fleetPosture.statusInstalled');
    case 'unknown': return t('devices:fleetPosture.statusUnknown');
    default: return status;
  }
}

/** The projection request for one product row of the report. */
export function postureInclude(
  category: CategoryKey,
  product: string,
  status: DeviceListManagementPostureStatus,
): NonNullable<DeviceListQuery['include']> {
  const args: DeviceListManagementPostureProjectionArgs = { category, product, status };
  return [{ name: 'managementPosture', args }];
}

/**
 * The locked filter: devices whose last scan reports the product with the
 * status. The Devices page does not read the projection and the catalog has no
 * posture field, so the list offers no "Open in Devices" link.
 */
export function posturePreset(t: T, product: string, status: string) {
  const filter: FilterConditionGroup = {
    operator: 'AND',
    conditions: [{ field: 'managementPosture.detected', operator: 'equals', value: true }],
  };
  return {
    filter,
    label: t('devices:fleetPosture.presetDetected', { product, status: postureStatusLabel(t, status) }),
    openInDevicesFilter: null,
  };
}

/** The two sets of devices whose scan the report cannot rely on. */
export type PostureScanSet = 'neverScanned' | 'stale';

/** The preference key of the list behind the "Never scanned" and "Stale scans" counts. */
export const FLEET_POSTURE_SCAN_LIST_ID = 'devices.fleet-posture-scans';

/**
 * The locked filter behind a scan count: the condition the summary counts with
 * (`services/managementPostureReport.ts` in the API). The projection is asked
 * without a product, because the scan's age is not about one.
 */
export function postureScanPreset(t: T, set: PostureScanSet, stalenessDays: number) {
  const filter: FilterConditionGroup = {
    operator: 'AND',
    conditions: [
      set === 'neverScanned'
        ? { field: 'managementPosture.scannedAt', operator: 'isNull', value: '' }
        : { field: 'managementPosture.scannedAt', operator: 'notWithinLast', value: { amount: stalenessDays, unit: 'days' } },
    ],
  };
  const label = set === 'neverScanned'
    ? t('devices:fleetPosture.neverScanned')
    : t('devices:fleetPosture.presetStale', { count: stalenessDays });
  return { filter, label, openInDevicesFilter: null };
}

/** The row's detection; null for a row without the projection (a network or manual row). */
export function postureProjection(row: DeviceRow): DeviceListManagementPostureProjection | null {
  if (row.class !== 'agent') return null;
  return (row.projections?.managementPosture as DeviceListManagementPostureProjection | undefined) ?? null;
}

const TIME_OPERATORS: FilterOperator[] = ['withinLast', 'notWithinLast', 'before', 'after', 'isNull', 'isNotNull'];

/** The projection's filter fields (`deviceListQuery/projections/managementPosture.ts` in the API). */
export function postureFilterFields(t: T): FilterFieldDefinition[] {
  return [
    {
      key: 'managementPosture.detected',
      label: t('devices:fleetPosture.fieldDetected'),
      category: 'computed',
      type: 'boolean',
      operators: ['equals', 'notEquals'],
    },
    {
      key: 'managementPosture.scannedAt',
      label: t('devices:fleetPosture.colScannedAt'),
      category: 'computed',
      type: 'datetime',
      operators: TIME_OPERATORS,
    },
  ];
}

export const FLEET_POSTURE_SCAN_DEFAULT_COLUMNS: readonly string[] = [
  'hostname',
  'organization',
  'site',
  'status',
  'lastSeen',
  'postureScannedAt',
];

export const FLEET_POSTURE_DEFAULT_COLUMNS: readonly string[] = [
  'hostname',
  'postureStatus',
  'postureVersion',
  'postureScannedAt',
];

/** The report's date and time style for the scan (the API sends ISO 8601 UTC or null). */
const SCANNED_AT_FORMAT = { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' } as const;

/**
 * Why the scan gives no product or no version: no scan runs on this class of
 * row, the device was never scanned, or its scan did not find the product.
 */
function notDetected(row: DeviceRow) {
  const posture = postureProjection(row);
  if (!posture) return <MissingValue reason="notApplicable" />;
  return <MissingValue reason={posture.scannedAt && !posture.status ? 'none' : 'notReported'} />;
}

function badgeClass(status: string): string {
  return STATUS_BADGE[status as DeviceListManagementPostureStatus] ?? STATUS_BADGE.unknown;
}

/** Detection status, detected version and last scan, sorted on the server by the projection's keys. */
export function postureColumns(t: T): ListColumn<DeviceRow>[] {
  return [
    {
      id: 'postureStatus',
      label: t('devices:fleetPosture.colDetectionStatus'),
      sortKey: 'managementPosture.status',
      card: 'subtitle',
      testId: 'device-col-postureStatus',
      exportProjection: { projection: 'managementPosture', field: 'status' },
      exportValue: (row) => postureProjection(row)?.status ?? null,
      cell: (row) => {
        const status = postureProjection(row)?.status;
        if (!status) return <span data-testid={`posture-${row.id}-status`}>{notDetected(row)}</span>;
        return (
          <span className={`rounded border px-1.5 py-0.5 text-xs ${badgeClass(status)}`} data-testid={`posture-${row.id}-status`}>
            {postureStatusLabel(t, status)}
          </span>
        );
      },
    },
    {
      id: 'postureVersion',
      label: t('devices:fleetPosture.colDetectedVersion'),
      sortKey: 'managementPosture.version',
      card: 'field',
      testId: 'device-col-postureVersion',
      exportProjection: { projection: 'managementPosture', field: 'version' },
      exportValue: (row) => postureProjection(row)?.version ?? null,
      cell: (row) => <span data-testid={`posture-${row.id}-version`}>{postureProjection(row)?.version || notDetected(row)}</span>,
    },
    {
      id: 'postureScannedAt',
      label: t('devices:fleetPosture.colScannedAt'),
      sortKey: 'managementPosture.scannedAt',
      card: 'field',
      testId: 'device-col-postureScannedAt',
      exportProjection: { projection: 'managementPosture', field: 'scannedAt' },
      exportValue: (row) => postureProjection(row)?.scannedAt ?? null,
      cell: (row) => {
        const posture = postureProjection(row);
        const at = posture?.scannedAt;
        return (
          <span className="whitespace-nowrap" data-testid={`posture-${row.id}-scanned`}>
            {at
              ? formatDateTime(at, { ...SCANNED_AT_FORMAT, fallback: '' }) || <MissingValue reason="unknown" />
              : <MissingValue reason={posture ? 'notReported' : 'notApplicable'} />}
          </span>
        );
      },
    },
  ];
}

/**
 * Removes the drill-down list's keys from the URL. Each drill-down is its own
 * list: a filter, sort or page of the last one must not carry over to the next.
 */
export function clearPostureListHash(): void {
  if (typeof window === 'undefined') return;
  const next = writeListHash(window.location.hash, EMPTY_LIST_HASH_STATE, { hashPrefix: FLEET_POSTURE_HASH_PREFIX });
  if (next !== window.location.hash) {
    replaceUrl(`${window.location.pathname}${window.location.search}${next}`);
  }
}
