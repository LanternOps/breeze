import {
  TIME_SYNC_HEALTH,
  TIME_SYNC_FINDING_CODES,
  TIME_SYNC_DOMAIN_ROLES,
} from '@breeze/shared';
/** The columns the server can order the list by. */
export const FLEET_SORT_KEYS = ['device', 'organization', 'health', 'role', 'source', 'received'] as const;
export type FleetSortKey = (typeof FLEET_SORT_KEYS)[number];
export type FleetSort = `${FleetSortKey}.${'asc' | 'desc'}`;
export interface FleetState {
  view: 'list' | 'domain';
  health: string;
  finding: string;
  role: string;
  orgId: string;
  siteId: string;
  /** The AD domain a device reported, as the report names it. */
  domain: string;
  /** '1': the devices that report no AD domain. Never together with `domain`. */
  noDomain: '' | '1';
  /** Looked for in the display name and the hostname. */
  q: string;
  /** As the shared lists write it; '': the order of the server. */
  sort: '' | FleetSort;
  /** '1': removed devices are in the list, the numbers and the files too. */
  removed: '' | '1';
  page: number;
}
export const INITIAL_FLEET_STATE: FleetState = {
  view: 'list',
  health: '',
  finding: '',
  role: '',
  orgId: '',
  siteId: '',
  domain: '',
  noDomain: '',
  q: '',
  sort: '',
  removed: '',
  page: 1,
};
/** Devices, or domains, on one page. */
export const FLEET_PAGE_SIZE = 50;
/** The longest domain the API takes. */
const DOMAIN_MAX_LENGTH = 255;
/** The longest search the API takes. */
export const SEARCH_MAX_LENGTH = 255;
const SORTS: readonly string[] = FLEET_SORT_KEYS.flatMap((key) => [`${key}.asc`, `${key}.desc`]);
export function parseFleetSort(sort: FleetState['sort']): { key: FleetSortKey; dir: 'asc' | 'desc' } | null {
  if (!sort) return null;
  const [key, dir] = sort.split('.') as [FleetSortKey, 'asc' | 'desc'];
  return { key, dir };
}
/** A click on the column in use turns its order round; the worst health and the newest report come first. */
export function nextFleetSort(sort: FleetState['sort'], key: FleetSortKey): FleetSort {
  const current = parseFleetSort(sort);
  if (current?.key === key) return `${key}.${current.dir === 'asc' ? 'desc' : 'asc'}`;
  return `${key}.${key === 'health' || key === 'received' ? 'desc' : 'asc'}`;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function readFleetHash(raw: string): FleetState {
  const p = new URLSearchParams(raw),
    pick = (key: string, values: readonly string[]) =>
      values.includes(p.get(key) ?? '') ? p.get(key)! : '';
  const page = Number(p.get('page') ?? 1);
  const named = p.get('domain') ?? '';
  const q = p.get('q') ?? '';
  const domain = named.length <= DOMAIN_MAX_LENGTH ? named : '';
  return {
    view: p.get('view') === 'domain' ? 'domain' : 'list',
    health: pick('health', TIME_SYNC_HEALTH),
    finding: pick('finding', TIME_SYNC_FINDING_CODES),
    role: pick('role', TIME_SYNC_DOMAIN_ROLES),
    orgId: uuid.test(p.get('orgId') ?? '') ? p.get('orgId')! : '',
    siteId: uuid.test(p.get('siteId') ?? '') ? p.get('siteId')! : '',
    domain,
    noDomain: !domain && p.get('noDomain') === '1' ? '1' : '',
    q: q.length <= SEARCH_MAX_LENGTH ? q : '',
    sort: pick('sort', SORTS) as FleetState['sort'],
    removed: p.get('removed') === '1' ? '1' : '',
    page: Number.isSafeInteger(page) && page >= 1 ? page : 1,
  };
}
export function fleetHash(state: FleetState): string {
  const hash = new URLSearchParams();
  for (const [key, value] of Object.entries(state))
    if (value !== '') hash.set(key, String(value));
  return hash.toString();
}
export function fleetQuery(
  state: FleetState,
  currentOrgId: string | null,
): URLSearchParams {
  const params = new URLSearchParams({ page: String(state.page), limit: String(FLEET_PAGE_SIZE) });
  for (const key of ['health', 'finding', 'role', 'siteId', 'domain'] as const)
    if (state[key]) params.set(key, state[key]);
  if (state.noDomain) params.set('noDomain', 'true');
  const search = state.q.trim();
  if (search) params.set('search', search);
  if (!state.removed) params.set('includeDecommissioned', 'false');
  // The domains have an order of their own.
  const sort = state.view === 'list' ? parseFleetSort(state.sort) : null;
  if (sort) {
    params.set('sort', sort.key);
    params.set('sortDir', sort.dir);
  }
  const org = currentOrgId || state.orgId;
  if (org) params.set('orgId', org);
  return params;
}
