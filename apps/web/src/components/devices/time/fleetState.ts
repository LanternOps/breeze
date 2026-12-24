import {
  TIME_SYNC_HEALTH,
  TIME_SYNC_FINDING_CODES,
  TIME_SYNC_DOMAIN_ROLES,
} from '@breeze/shared';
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
  page: 1,
};
/** The longest domain the API takes. */
const DOMAIN_MAX_LENGTH = 255;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function readFleetHash(raw: string): FleetState {
  const p = new URLSearchParams(raw),
    pick = (key: string, values: readonly string[]) =>
      values.includes(p.get(key) ?? '') ? p.get(key)! : '';
  const page = Number(p.get('page') ?? 1);
  const named = p.get('domain') ?? '';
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
  const params = new URLSearchParams({ page: String(state.page), limit: '50' });
  for (const key of ['health', 'finding', 'role', 'siteId', 'domain'] as const)
    if (state[key]) params.set(key, state[key]);
  if (state.noDomain) params.set('noDomain', 'true');
  const org = currentOrgId || state.orgId;
  if (org) params.set('orgId', org);
  return params;
}
