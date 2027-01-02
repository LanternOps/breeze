import type { SQL } from 'drizzle-orm';

export interface DeviceFactCompiler {
  /**
   * One condition that stands on `devices`; with `sharedRead` it tests the
   * columns of the family's `read` instead. Throws `FilterValueError` for an
   * operator or value the fact does not take.
   */
  compile(operator: string, value: unknown): SQL;
  /** Tests the family's read. */
  sharedRead?: boolean;
}

/** What one family gives the filter engine and its own projection. */
export interface DeviceFactFamilyApi {
  /** By fact key. */
  compilers: Readonly<Record<string, DeviceFactCompiler>>;
  /**
   * `LEFT JOIN LATERAL (…) <alias> ON true`, one row per device, with
   * `OFFSET 0`: any number of conditions read the device once.
   */
  read?(): SQL;
}
