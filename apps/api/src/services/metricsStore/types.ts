/** A time window, `from` inclusive, `to` exclusive. Both bounds are required: an open-ended read visits every partition. */
export interface TimeRange {
  from: Date;
  to: Date;
}

export type Grain = 'raw' | '5m' | '1h' | '1d';

/**
 * What the caller may see, resolved by the caller. A read applies every
 * restriction present before it aggregates, so a site-limited user never gets
 * an average over devices they cannot open.
 */
export interface TenantScope {
  /** Never empty: "no orgs" is the caller's answer to give, not a query to run. */
  orgIds: readonly string[];
  /** The caller's site restriction; absent means every site of `orgIds`. */
  siteIds?: readonly string[];
  /** The caller's device restriction; absent means every device in scope. */
  deviceIds?: readonly string[];
}
