// What the Requests tab keeps in the address:
//
//   #requests&status=all&flow=uac_intercept&device=<uuid>&org=<uuid>&q=setup&page=2
//
// A key that is absent or cannot be read stands for its default.
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { PAM_TABS } from './pamTabs';
import { FLOW_LABELS, STATUS_LABELS, type ElevationFlowType, type ElevationStatus } from './types';

export interface RequestFilters {
  /** Empty for every status. */
  status: ElevationStatus | '';
  flowType: ElevationFlowType | '';
  deviceId: string;
  /** The organization and the search look at the page that is loaded: the server has no such filter. */
  orgId: string;
  search: string;
  page: number;
}

/** The tab opens on what waits for a decision. */
export const DEFAULT_REQUEST_FILTERS: RequestFilters = { status: 'pending', flowType: '', deviceId: '', orgId: '', search: '', page: 1 };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseRequestsHash(hash: string): RequestFilters {
  const { params } = parseHashGrammar(hash, PAM_TABS);
  const status = params.status?.[0] ?? '';
  const flow = params.flow?.[0] ?? '';
  const device = params.device?.[0] ?? '';
  const page = Number(params.page?.[0]);
  return {
    status: status === 'all' ? '' : Object.hasOwn(STATUS_LABELS, status) ? (status as ElevationStatus) : DEFAULT_REQUEST_FILTERS.status,
    flowType: Object.hasOwn(FLOW_LABELS, flow) ? (flow as ElevationFlowType) : '',
    // The server refuses an id that is none.
    deviceId: UUID.test(device) ? device : '',
    orgId: params.org?.[0] ?? '',
    // The grammar splits a value at its commas.
    search: params.q?.join(',') ?? '',
    page: Number.isInteger(page) && page > 1 ? page : 1,
  };
}

export function writeRequestsHash(current: string, f: RequestFilters): string {
  const named = parseHashGrammar(current, PAM_TABS).tab !== null;
  return writeHashKeys(named ? current : '#requests', {
    status: f.status === DEFAULT_REQUEST_FILTERS.status ? null : [f.status || 'all'],
    flow: f.flowType ? [f.flowType] : null,
    device: f.deviceId ? [f.deviceId] : null,
    org: f.orgId ? [f.orgId] : null,
    q: f.search ? [f.search] : null,
    page: f.page > 1 ? [String(f.page)] : null,
  }, PAM_TABS);
}
