/**
 * What the fleet finding drawer gives the shared device list: the finding's
 * `fleetFinding` projection, the locked "member" preset, the source and
 * last-seen columns and the list's hash keys.
 * Plan: docs/superpowers/plans/web-ui/2026-12-11-shared-list-component.md, W6b item 6.
 */
import type { TFunction } from 'i18next';
import type {
  DeviceListFleetFindingProjection,
  DeviceListFleetFindingProjectionArgs,
  DeviceListQuery,
  FilterConditionGroup,
} from '@breeze/shared';
import { formatRelativeTime } from '@/lib/utils';
import { replaceUrl } from '@/lib/replaceUrl';
import type { DeviceRow } from '../../lib/deviceList/types';
import { MissingValue } from '../shared/states/MissingValue';
import type { ListColumn } from '../shared/list/types';
import { EMPTY_LIST_HASH_STATE, writeListHash } from '../shared/list/useListHashState';

// Keys are namespace-qualified (`common:`) so the key-usage guard resolves them.
type T = TFunction<'common'>;

/** Preference key of the members list. */
export const FINDING_MEMBERS_LIST_ID = 'fleet.finding-members';

/** Prefix of the list's hash keys: the hash's first token is the open finding's id. */
export const FINDING_MEMBERS_HASH_PREFIX = 'members';

export const FINDING_MEMBER_SOURCE_COLUMN = 'findingSource';
export const FINDING_MEMBER_SEEN_COLUMN = 'findingLastSeen';

export const FINDING_MEMBERS_DEFAULT_COLUMNS: readonly string[] = [
  'hostname',
  FINDING_MEMBER_SOURCE_COLUMN,
  FINDING_MEMBER_SEEN_COLUMN,
];

/** The drawer's order: the member seen in the finding most recently first. */
export const FINDING_MEMBERS_DEFAULT_SORT: NonNullable<DeviceListQuery['sort']> = {
  key: 'fleetFinding.lastSeenAt',
  dir: 'desc',
};

/** The projection request for one finding. */
export function findingMembersInclude(findingId: string): NonNullable<DeviceListQuery['include']> {
  const args: DeviceListFleetFindingProjectionArgs = { findingId };
  return [{ name: 'fleetFinding', args }];
}

/**
 * The locked filter: the finding's current members. The Devices page does not
 * read the projection and the catalog has no membership field, so the list
 * offers no "Open in Devices" link.
 */
export function findingMembersPreset(t: T) {
  const filter: FilterConditionGroup = {
    operator: 'AND',
    conditions: [{ field: 'fleetFinding.member', operator: 'equals', value: true }],
  };
  return {
    filter,
    label: t('common:longTail.fleet.FindingDrawer.membersHeading'),
    openInDevicesFilter: null,
  };
}

/** The row's membership; null for a row without the projection (a network or manual row). */
export function findingMembership(row: DeviceRow): DeviceListFleetFindingProjection | null {
  if (row.class !== 'agent') return null;
  return (row.projections?.fleetFinding as DeviceListFleetFindingProjection | undefined) ?? null;
}

/** A device that is not in the finding has no source and no time in it. */
const NOT_A_MEMBER = <MissingValue reason="notApplicable" />;

/** The producers write three source codes; an unknown one is shown as it arrives. */
function sourceKindLabel(t: T, code: string): string {
  switch (code) {
    case 'metric_anomaly_episode':
      return t('common:longTail.fleet.FindingDrawer.sourceKinds.metric_anomaly_episode');
    case 'log_correlation':
      return t('common:longTail.fleet.FindingDrawer.sourceKinds.log_correlation');
    case 'device_reliability':
      return t('common:longTail.fleet.FindingDrawer.sourceKinds.device_reliability');
    default:
      return code;
  }
}

function memberSourceLabel(t: T, row: DeviceRow): string | null {
  const code = findingMembership(row)?.sourceKind;
  return code ? sourceKindLabel(t, code) : null;
}

/** Source and last seen in the finding, sorted on the server by the projection's keys. */
export function findingMemberColumns(t: T): ListColumn<DeviceRow>[] {
  return [
    {
      id: FINDING_MEMBER_SOURCE_COLUMN,
      label: t('common:longTail.fleet.FindingDrawer.table.source'),
      sortKey: 'fleetFinding.sourceKind',
      card: 'subtitle',
      testId: 'device-col-findingSource',
      exportProjection: { projection: 'fleetFinding', field: 'sourceKind' },
      exportValue: (row) => memberSourceLabel(t, row),
      cell: (row) => (
        <span className="text-muted-foreground" data-testid={`finding-member-${row.id}-source`}>
          {memberSourceLabel(t, row) ?? NOT_A_MEMBER}
        </span>
      ),
    },
    {
      id: FINDING_MEMBER_SEEN_COLUMN,
      label: t('common:longTail.fleet.FindingDrawer.table.memberLastSeen'),
      sortKey: 'fleetFinding.lastSeenAt',
      card: 'field',
      testId: 'device-col-findingLastSeen',
      exportProjection: { projection: 'fleetFinding', field: 'lastSeenAt' },
      exportValue: (row) => findingMembership(row)?.lastSeenAt ?? null,
      cell: (row) => {
        const at = findingMembership(row)?.lastSeenAt;
        return (
          <span className="whitespace-nowrap text-muted-foreground" data-testid={`finding-member-${row.id}-seen`}>
            {!at
              ? NOT_A_MEMBER
              : Number.isNaN(Date.parse(at))
                ? <MissingValue reason="unknown" />
                : formatRelativeTime(new Date(at))}
          </span>
        );
      },
    },
  ];
}

/**
 * Removes the members list's keys from the URL, keeping the finding id and
 * every other key. Each finding is its own list: a filter, sort or page of the
 * last one must not carry over to the next.
 */
export function clearFindingMembersHash(): void {
  if (typeof window === 'undefined') return;
  const next = writeListHash(window.location.hash, EMPTY_LIST_HASH_STATE, { hashPrefix: FINDING_MEMBERS_HASH_PREFIX });
  if (next !== window.location.hash) {
    replaceUrl(`${window.location.pathname}${window.location.search}${next}`);
  }
}
