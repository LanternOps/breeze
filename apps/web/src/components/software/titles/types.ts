/**
 * Software Inventory titles on the shared list (#7947 W2): the row, the query
 * the list sends and the row id. Contract C5 of
 * docs/superpowers/plans/web-ui/2026-12-19-multi-select-non-device-lists.md.
 */

export type PolicyStatus = 'allowed' | 'blocked' | 'audit' | 'no_policy';

export interface SoftwareTitleVersion {
  version: string;
  count: number;
}

/** One row of `GET /software-inventory`. */
export interface SoftwareTitleRow {
  name: string;
  vendor: string | null;
  deviceCount: number;
  versions: SoftwareTitleVersion[];
  firstSeen: string | null;
  lastSeen: string | null;
  policyStatus: PolicyStatus;
  /** Set by the API once titles can be permitted without being required (#7947 W1). */
  allowedRequired?: boolean;
  /** Devices with a copy that one user installed for themselves; no policy or removal reaches it. */
  perUserDeviceCount?: number;
  /** A Microsoft Store app: no policy or removal reaches it. */
  storeApp?: boolean;
}

/**
 * A title as the default lists match it: name and vendor. Mirrors
 * `SoftwareTitleKey` of contract C1 in the multi-select plan; switch to the
 * shared type when it exists (#14653).
 */
export interface SoftwareTitleKey {
  name: string;
  vendor: string | null;
}

/** What the inventory hands to the policy editor: a new policy, or `policyId` with the titles added. Nothing is saved by it. */
export interface PolicyPrefill {
  titles: SoftwareTitleKey[];
  mode?: 'allowlist' | 'blocklist' | 'audit';
  policyId?: string;
}

/** The orders `GET /software-inventory` accepts (`sortBy`). */
export type SoftwareTitleSortKey = 'name' | 'vendor' | 'deviceCount' | 'lastSeen';

export const SOFTWARE_TITLE_SORT_KEYS: readonly SoftwareTitleSortKey[] = ['name', 'vendor', 'deviceCount', 'lastSeen'];

/** What the titles list asks the server for. */
export interface SoftwareTitleQuery {
  orgId: string | null;
  siteId?: string;
  search?: string;
  policyStatus?: PolicyStatus[];
  sort: { by: SoftwareTitleSortKey; order: 'asc' | 'desc' };
  limit: number;
  offset: number;
}

/**
 * The row id of a title: its name and vendor (a missing vendor as ''), as JSON
 * so a name holding any separator still reads back as the same title.
 */
export function titleRowId(row: SoftwareTitleKey): string {
  return JSON.stringify([row.name, row.vendor ?? '']);
}

/** The title a row id names; throws on an id `titleRowId` did not write. */
export function titleKeyFromRowId(id: string): SoftwareTitleKey {
  let parsed: unknown;
  try {
    parsed = JSON.parse(id);
  } catch {
    parsed = null;
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 2 ||
    typeof parsed[0] !== 'string' ||
    typeof parsed[1] !== 'string'
  ) {
    throw new Error(`Not a software title row id: ${id}`);
  }
  return { name: parsed[0], vendor: parsed[1] === '' ? null : parsed[1] };
}
