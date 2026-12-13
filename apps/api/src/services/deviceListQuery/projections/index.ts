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
import type { SQL } from 'drizzle-orm';
import type { z } from 'zod';
import { softwareProjection } from './software';

export interface DeviceListProjectionFilterField {
  /**
   * The value comes from what the device reports about itself, so a "select
   * all matching" confirmation names the field (contract C7,
   * `deviceReportedFields`).
   */
  deviceReported: boolean;
  /**
   * One self-contained condition on `devices` for the parsed args: it also
   * runs in the count statement, which has no projection join. Throws
   * `FilterValueError` for an operator or value it does not take (a 400).
   */
  compile(operator: string, value: unknown, args: unknown): SQL;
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
   * so the statement that orders the rows adds the lateral too.
   */
  sortKeys?: Record<string, SQL>;
  /**
   * The SQL type of each sort key's value. Class `all` orders a `UNION ALL`
   * whose network and manual branches have no value for the key, so they carry
   * a NULL of this type (blanks last in both directions).
   */
  sortKeyTypes?: Record<string, string>;
  filterFields?: Record<string, DeviceListProjectionFilterField>;
}

export const DEVICE_LIST_PROJECTIONS: Readonly<Record<string, DeviceListProjection>> = Object.freeze({
  software: softwareProjection,
});
