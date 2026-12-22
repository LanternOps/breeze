/**
 * Named page fields of `POST /devices/query` (feature #13852, contract C2):
 * each projection adds one lateral join (one row per device), its values under
 * `projections.<name>`, and optionally sort keys and filter fields for the
 * request that includes it. An `include` naming anything else is a 400.
 *
 * A projection never widens the list: its join is a `LEFT JOIN LATERAL`
 * correlated on `devices.id` of rows the list statement already chose (scope,
 * exclusions, filter and search all apply first), and its filter fields compile
 * to conditions on that same device.
 */
import type { DeviceListQueryInput } from '@breeze/shared';
import type { SQL } from 'drizzle-orm';
import type { z } from 'zod';
import type { FilterQueryTx } from '../../filterEngine';
import type { DeviceListAuth, DeviceListPermissions } from '../scope';
import { admissionProjection } from './admission';
import { brokenInstallProjection } from './brokenInstall';
import { managementPostureProjection } from './managementPosture';
import { onedriveProjection } from './onedrive';
import { fleetFindingProjection } from './fleetFinding';
import { oemUpdateProjection } from './oemUpdate';
import { patchProjection } from './patch';
import { quarantineProjection } from './quarantine';
import { securityStatusProjection } from './securityStatus';
import { softwareProjection } from './software';
import { softwareRemovalProjection } from './softwareRemoval';

export interface DeviceListProjectionFilterField {
  /**
   * The value comes from what the device reports about itself, so a "select
   * all matching" confirmation names the field (contract C7,
   * `deviceReportedFields`).
   */
  deviceReported: boolean;
  /**
   * One self-contained condition on `devices` for the parsed args: it also
   * runs in the count statement, which has no projection join. With
   * `sharedRead` it tests the columns of the projection's `filterRead` instead,
   * which the filter joins around it. Throws
   * `FilterValueError` for an operator or value it does not take (a 400).
   */
  compile(operator: string, value: unknown, args: unknown): SQL;
  /** The condition tests a column of `filterRead`, so any number of such conditions read the device once. */
  sharedRead?: true;
}

/**
 * A check of one projection's parsed args against what the caller may read
 * (W6a: the `patch` ring). It runs inside the request's first read, with the
 * named groups' check, under the caller's row security, and throws a typed
 * 404 for anything the caller cannot read.
 */
export type DeviceListArgsCheck = (tx: FilterQueryTx, auth: DeviceListAuth) => Promise<void>;

/**
 * A device group's review list as a projection reads it (`admission`): what the
 * group decisions of the targets endpoint resolve against.
 */
export interface DeviceListReview {
  /** The device's review state as one text value on `devices`, NULL when it has none. */
  state: SQL;
  /** The projection's filter field that selects by that state. */
  field: string;
  /** The group whose rule decides the states, or null when the caller has no review list for the one it named. */
  groupId: string | null;
  /** The group's `filter_revision` the states were compiled for. */
  revision: number | null;
}

export interface DeviceListProjection {
  name: string;
  /** Parses `include[].args`; a failure is a 400 at `include.<i>.args`. */
  argsSchema: z.ZodTypeAny;
  /** `LEFT JOIN LATERAL (...) <alias> ON true`, one row per device, for the parsed args. */
  lateral(args: unknown): SQL;
  /** Becomes `projections.<name>`; each value reads the lateral's alias. */
  select: Record<string, SQL>;
  /**
   * `projections.<name>` of a row that has none of this projection's data:
   * what the lateral yields for an agent device with nothing to report, and
   * the value every network and manual row carries (feature #13852 W3a1: those
   * classes have no inventory, patch or policy rows).
   */
  empty: Readonly<Record<string, unknown>>;
  /**
   * Join the sort whitelist for this request. Each reads the lateral's alias,
   * so the statement that orders the rows adds the lateral too. A value that
   * aggregates many rows of a device belongs in `candidateSortKeys`.
   */
  sortKeys?: Record<string, SQL>;
  /**
   * Sort keys that also join the whitelist, each read without the lateral: a
   * statement selecting `id, sort_value` from `list_candidates`, one row per
   * candidate (`../candidates.ts`), equal to the lateral's value of that name
   * on every device.
   */
  candidateSortKeys?: Record<string, (args: unknown) => SQL>;
  /**
   * The SQL type of each sort key's value. Class `all` orders a `UNION ALL`
   * whose network and manual branches have no value for the key, so they carry
   * a NULL of this type (blanks last in both directions).
   */
  sortKeyTypes?: Record<string, string>;
  filterFields?: Record<string, DeviceListProjectionFilterField>;
  /**
   * `LEFT JOIN LATERAL (...) <alias> ON true`, at most one row per device: the
   * values the `sharedRead` filter fields test, for values that cost more than
   * a plain column to read (a stored JSON document, another table's rows). A
   * condition that made such a read itself would make it once per condition,
   * and a request may carry many. A filter joins it once around all of
   * its conditions that test it (`../filter.ts`), so the read runs once per
   * device however many there are. Its alias is not the lateral's.
   */
  filterRead?(args: unknown): SQL;
  /**
   * The read check the parsed args need, or `undefined` when they name
   * nothing to check (then the projection adds no read). Called while
   * compiling, which stays free of reads; the check itself runs in the
   * request's first read.
   */
  verifyArgs?(args: unknown): DeviceListArgsCheck | undefined;
  /**
   * Reads what the projection's SQL needs from the database (`admission`: the
   * group, its rule, and whether the caller may read its review list). Runs on
   * the ambient `db` inside the request's reference read; its answer replaces
   * the parsed args and the request is compiled again with it. Before that, and
   * when the caller may not read what the args name, the projection compiles to
   * its empty value and its filter fields to FALSE.
   */
  resolveArgs?(args: unknown, auth: DeviceListAuth, permissions: DeviceListPermissions, scope: DeviceListQueryInput['scope']): Promise<unknown>;
  /** The review list this projection reads, for the group decisions of the targets endpoint. */
  review?(args: unknown): DeviceListReview;
  /**
   * The CSV cell for a field whose value is empty, read from the row's whole
   * `projections.<name>` (`POST /devices/query/export`). A field with none, or
   * one that answers null, is a blank cell. The Firewall column writes
   * "Unknown" for a report without a reading, as the page shows it (#14388).
   */
  exportEmpty?: Readonly<Record<string, (values: Readonly<Record<string, unknown>>) => string | null>>;
  /**
   * The CSV cell for a field whose column draws more than that one value, read
   * from the row's whole `projections.<name>` and written in place of the
   * field's own value. The Removal column adds the automatic uninstall (#14840).
   */
  exportCell?: Readonly<Record<string, (values: Readonly<Record<string, unknown>>) => string | null>>;
}

export const DEVICE_LIST_PROJECTIONS: Readonly<Record<string, DeviceListProjection>> = Object.freeze({
  software: softwareProjection,
  softwareRemoval: softwareRemovalProjection,
  patch: patchProjection,
  quarantine: quarantineProjection,
  admission: admissionProjection,
  managementPosture: managementPostureProjection,
  onedrive: onedriveProjection,
  fleetFinding: fleetFindingProjection,
  securityStatus: securityStatusProjection,
  oemUpdate: oemUpdateProjection,
  brokenInstall: brokenInstallProjection,
});
