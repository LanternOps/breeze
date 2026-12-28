/**
 * The Encryption, Firewall, Password policy and Antivirus pages' summary tiles
 * (#13852): counts over each page's own list, read from
 * `POST /devices/query/counts` with the list's query for the switcher's scope
 * (the `securityStatus` projection, class agent, no user filter or search).
 * Each tile is the list's total under one condition, the same condition as the
 * page's quick filter of that name, so clicking the filter shows the tile's
 * number. A device with no security report is in "Not reported" only.
 */
import { useCallback, useMemo } from 'react';
import type { DeviceListCountsRequest, FilterCondition } from '@breeze/shared';
import { useOrgStore } from '../../stores/orgStore';
import { loadDeviceListCounts, toDeviceListQuery, type DeviceListContext } from '../../lib/deviceList/deviceListClient';
import { SECURITY_STATUS_INCLUDE, useSummaryRead, type SecuritySummaryState } from './securityDeviceList';

export { NOT_REPORTED_CONDITION, NOT_REPORTED_QUICK_FILTER_ID } from './securityDeviceList';

/** A tile: the list's total under its condition, or the whole list's total (null). */
export type TileConditions<K extends string> = Readonly<Record<K, FilterCondition | null>>;

/** The most counts one request takes (`POST /devices/query/counts`). */
export const MAX_TILES_PER_REQUEST = 8;

/** The switcher's scope, as the page's list reads it. */
export function useSecurityListContext(): DeviceListContext {
  const currentOrgId = useOrgStore((state) => state.currentOrgId);
  return useMemo<DeviceListContext>(
    () => (currentOrgId ? { scope: 'org', orgId: currentOrgId } : { scope: 'all' }),
    [currentOrgId],
  );
}

/** The tiles' counts request: the page's list query for the scope, one count per tile. */
export function securityTilesRequest<K extends string>(context: DeviceListContext, tiles: TileConditions<K>): DeviceListCountsRequest {
  const keys = Object.keys(tiles) as K[];
  if (keys.length > MAX_TILES_PER_REQUEST) throw new Error(`A tiles request takes at most ${MAX_TILES_PER_REQUEST} counts`);
  const query = toDeviceListQuery(
    { filter: null, search: '', sort: null, page: 1, pageSize: 25, cls: 'agent' },
    context,
    { include: SECURITY_STATUS_INCLUDE },
  );
  return {
    query,
    counts: keys.map((key) => {
      const condition = tiles[key];
      return condition ? { key, filter: { operator: 'AND' as const, conditions: [condition] } } : { key };
    }),
  };
}

/** The requests that read every tile, in the tiles' order: one per `MAX_TILES_PER_REQUEST` of them. */
export function securityTilesRequests<K extends string>(context: DeviceListContext, tiles: TileConditions<K>): DeviceListCountsRequest[] {
  const entries = Object.entries(tiles) as Array<[K, FilterCondition | null]>;
  const requests: DeviceListCountsRequest[] = [];
  for (let i = 0; i < entries.length; i += MAX_TILES_PER_REQUEST) {
    requests.push(securityTilesRequest(context, Object.fromEntries(entries.slice(i, i + MAX_TILES_PER_REQUEST)) as TileConditions<string>));
  }
  return requests;
}

/**
 * The page's tiles for the switcher's scope. `tiles` must be stable (a
 * module-level constant). As every summary read: null until it loads and after
 * a failure (a tile then shows an em dash), cleared when the organization
 * changes, kept while a reload reads; a 403 is `denied`. A page with more tiles
 * than one request takes reads them together: one that fails fails them all, so
 * a sum of tiles never mixes counts with gaps.
 */
export function useSecurityTiles<K extends string>(
  tiles: TileConditions<K>,
  logTag: string,
): SecuritySummaryState<Record<K, number>> {
  const context = useSecurityListContext();
  const requests = useMemo(() => securityTilesRequests(context, tiles), [context, tiles]);
  const read = useCallback(
    async (signal: AbortSignal) => {
      const counts = await Promise.all(requests.map((request) => loadDeviceListCounts(request, signal)));
      return Object.assign({}, ...counts) as Record<K, number>;
    },
    [requests],
  );
  const scope = context.scope === 'org' ? context.orgId : '';
  return useSummaryRead<Record<K, number>>(`${logTag}-tiles|${scope}`, read, logTag);
}

/** The devices a page counts that sent a security report: the denominator of its percentage. */
export const reportingDevices = (counts: { total: number; notReported: number }): number => Math.max(0, counts.total - counts.notReported);

/** `part` of `whole`, rounded; 0 of none. */
export const percentOf = (part: number, whole: number): number => (whole > 0 ? Math.round((part / whole) * 100) : 0);
