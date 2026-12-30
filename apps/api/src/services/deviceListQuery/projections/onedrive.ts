/**
 * The `onedrive` projection of `POST /devices/query` (feature #13852 W6b): each
 * listed device's reported OneDrive state, for the OneDrive page's device list.
 *
 * Source: `onedrive_device_state` (`ods`), keyed by `device_id`, so a device
 * has at most one row. Every read is pinned to the listed device and to its
 * organization (`ods.org_id IS NOT DISTINCT FROM devices.org_id`): a row stamped with another
 * organization (the device moved since its last report) never counts, as if
 * nothing were reported. No args.
 *
 * `projections.onedrive` (`DeviceListOneDriveProjection` in `@breeze/shared`):
 * `reported` (a state row exists), then what the page's columns show:
 * `signedIn`, `filesOnDemandOn`, `oneDriveVersion`, the Known Folder Move
 * folders reported (`kfmFolders`), redirected (`kfmRedirected`) and whether
 * every one is (`kfmProtected`, also false when none is reported), and the
 * counts of mounted libraries, entitled libraries and drift entries, plus
 * `lastReportedAt`. Every filter field is device-reported: the agent chooses
 * what it reports and whether it sends a state at all. Without a state row
 * every field but `reported` is null. The signed-in accounts are never read.
 *
 * Read permission: the list route requires `devices:read` in organization,
 * partner or system scope, as `GET /onedrive/state` (the OneDrive page's
 * endpoint) does, so the projection adds no read the caller could not make
 * there.
 *
 * `onedrive.kfmShare` orders by the share of the reported folders that are
 * redirected, which is no value of its own: the page has both counts.
 *
 * The values, the filter fields and the read they share are the OneDrive facts
 * (`services/deviceFacts/onedrive.ts`), which every device list and the rules
 * of device groups compile with the same functions. This file adds what only a
 * list has: the sorts, the empty value and the words of the export.
 *
 * Sort keys are read without the projection's lateral: one join of the
 * matching devices (`list_candidates`) to their state rows, and the lateral
 * runs for the page's rows only. All are built from the same value expressions
 * as the lateral and the filters, so a filter, a sort and a column cannot
 * disagree.
 */
import { sql, type SQL } from 'drizzle-orm';
import type { DeviceListOneDriveProjection } from '@breeze/shared';
import { devices, onedriveDeviceState } from '../../../db/schema';
import { ONEDRIVE_VALUES, onedriveFacts, onedriveValuesRead, onRow, stateOf, type OnedriveValueName } from '../../deviceFacts/onedrive';
import { LIST_CANDIDATES } from '../candidates';
import { nameExpr } from '../sort';
import type { DeviceListProjection, DeviceListProjectionFilterField } from './index';

export { ONEDRIVE_PROJECTION_ALIAS } from '../../deviceFacts/onedrive';

// ---------------------------------------------------------------------------
// Sort values
// ---------------------------------------------------------------------------

/** The sort keys and the value each orders by. */
const SORT_VALUES: Readonly<Record<string, { value: OnedriveValueName; type: string }>> = {
  'onedrive.signedIn': { value: 'signedIn', type: 'boolean' },
  'onedrive.filesOnDemandOn': { value: 'filesOnDemandOn', type: 'boolean' },
  'onedrive.kfmRedirected': { value: 'kfmRedirected', type: 'integer' },
  'onedrive.mountedCount': { value: 'mountedCount', type: 'integer' },
  'onedrive.entitledCount': { value: 'entitledCount', type: 'integer' },
  'onedrive.driftCount': { value: 'driftCount', type: 'integer' },
  'onedrive.lastReportedAt': { value: 'lastReportedAt', type: 'timestamp' },
};

/** One row per candidate: its id and the value, NULL for a device with no state row. */
const sortValue = (name: OnedriveValueName): SQL =>
  sql`SELECT c.id, ${ONEDRIVE_VALUES[name](onRow)} AS sort_value
    FROM ${sql.raw(LIST_CANDIDATES)} c LEFT JOIN ${onedriveDeviceState} ods ON ${stateOf(sql`c.id`, sql`c.org_id`)}`;

const KFM_SHARE_KEY = 'onedrive.kfmShare';

/**
 * The place of each candidate by the share of its folders that are redirected,
 * equal shares by the name shown, then by id. The list orders by one value and
 * then by id, so the place carries the name. NULL, last in both directions,
 * without a share: no state row, no folder, or a count stored as unknown.
 */
const kfmSharePlace = (): SQL =>
  sql`SELECT k.id, CASE WHEN k.share IS NOT NULL THEN row_number() OVER (ORDER BY k.share ASC NULLS LAST, k.name ASC NULLS LAST, k.id ASC) END AS sort_value
    FROM (SELECT c.id, ${ONEDRIVE_VALUES.kfmRedirected(onRow)}::double precision / nullif(${ONEDRIVE_VALUES.kfmFolders(onRow)}, 0) AS share, ${nameExpr()} AS name
      FROM ${sql.raw(LIST_CANDIDATES)} c
      LEFT JOIN ${onedriveDeviceState} ods ON ${stateOf(sql`c.id`, sql`c.org_id`)}
      LEFT JOIN ${devices} ON ${devices.id} = c.id) k`;

/** The SQL type of each sort key's value (a typed NULL for network and manual rows in a class union). */
export const ONEDRIVE_SORT_KEY_TYPES: Readonly<Record<string, string>> = Object.freeze(
  { ...Object.fromEntries(Object.entries(SORT_VALUES).map(([key, { type }]) => [key, type])), [KFM_SHARE_KEY]: 'bigint' },
);

// ---------------------------------------------------------------------------
// The projection
// ---------------------------------------------------------------------------

/** `projections.onedrive` of a row with no reported state (also every network and manual row). */
export const ONEDRIVE_PROJECTION_EMPTY: Readonly<DeviceListOneDriveProjection> = Object.freeze({
  reported: false,
  signedIn: null,
  filesOnDemandOn: null,
  oneDriveVersion: null,
  kfmFolders: null,
  kfmRedirected: null,
  kfmProtected: null,
  mountedCount: null,
  entitledCount: null,
  driftCount: null,
  lastReportedAt: null,
});

/** Every fact is what the agent reports, or whether and when it reported at all. */
const filterFields: Readonly<Record<string, DeviceListProjectionFilterField>> = Object.fromEntries(
  Object.entries(onedriveFacts.compilers).map(([key, { compile, sharedRead }]) =>
    [key, { deviceReported: true, compile, ...(sharedRead ? { sharedRead } : {}) }]),
);

/** The words the lists show for a fact without a value. */
const missingValue = ({ reported }: Readonly<Record<string, unknown>>): string | null =>
  (reported === true ? 'Unknown' : reported === false ? 'Not reported' : null);
const exportEmpty = Object.freeze(Object.fromEntries(
  Object.keys(filterFields).filter((key) => key !== 'onedrive.reported').map((key) => [key.slice('onedrive.'.length), missingValue]),
));

export const onedriveProjection: DeviceListProjection & {
  empty: Readonly<DeviceListOneDriveProjection>;
  sortKeyTypes: Readonly<Record<string, string>>;
} = {
  ...onedriveValuesRead,
  empty: ONEDRIVE_PROJECTION_EMPTY,
  candidateSortKeys: {
    ...Object.fromEntries(Object.entries(SORT_VALUES).map(([key, { value }]) => [key, () => sortValue(value)])),
    [KFM_SHARE_KEY]: kfmSharePlace,
  },
  sortKeyTypes: ONEDRIVE_SORT_KEY_TYPES,
  filterRead: () => onedriveFacts.read!(),
  filterFields,
  exportEmpty,
};
