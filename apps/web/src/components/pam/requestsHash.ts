// What the Requests and the Audit tab keep in the address:
//
//   #requests&status=all&flow=uac_intercept&device=<uuid>&org=<uuid>&q=setup&page=2
//   #audit&auditStatus=denied&auditFlow=uac_intercept&auditFrom=2026-06-01&auditTo=2026-06-30&auditPage=2
//
// A key that is absent or cannot be read stands for its default.
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { endOfLocalDayIso } from '@/lib/localDate';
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

const readFlow = (value = ''): ElevationFlowType | '' => (Object.hasOwn(FLOW_LABELS, value) ? (value as ElevationFlowType) : '');
const readPage = (value: string | undefined): number => {
  const page = Number(value);
  return Number.isInteger(page) && page > 1 ? page : 1;
};

export function parseRequestsHash(hash: string): RequestFilters {
  const { params } = parseHashGrammar(hash, PAM_TABS);
  const status = params.status?.[0] ?? '';
  const device = params.device?.[0] ?? '';
  return {
    status: status === 'all' ? '' : Object.hasOwn(STATUS_LABELS, status) ? (status as ElevationStatus) : DEFAULT_REQUEST_FILTERS.status,
    flowType: readFlow(params.flow?.[0]),
    // The server refuses an id that is none.
    deviceId: UUID.test(device) ? device : '',
    orgId: params.org?.[0] ?? '',
    // The grammar splits a value at its commas.
    search: params.q?.join(',') ?? '',
    page: readPage(params.page?.[0]),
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

/** The requests that wait for a decision, all of them. */
export const WAITING_REQUESTS_HASH = writeRequestsHash('', DEFAULT_REQUEST_FILTERS);

export interface AuditFilters {
  /** Empty for every status. */
  status: ElevationStatus | '';
  flowType: ElevationFlowType | '';
  /** Whole days where the user is, `YYYY-MM-DD`; empty for no limit. */
  from: string;
  to: string;
  page: number;
}

export const DEFAULT_AUDIT_FILTERS: AuditFilters = { status: '', flowType: '', from: '', to: '', page: 1 };

/** A day that no calendar has, as one that is still being typed, counts as none. */
export const readDay = (value = ''): string => (endOfLocalDayIso(value) ? value : '');

export function parseAuditHash(hash: string): AuditFilters {
  const { params } = parseHashGrammar(hash, PAM_TABS);
  const status = params.auditStatus?.[0] ?? '';
  return {
    status: Object.hasOwn(STATUS_LABELS, status) ? (status as ElevationStatus) : '',
    flowType: readFlow(params.auditFlow?.[0]),
    from: readDay(params.auditFrom?.[0]),
    to: readDay(params.auditTo?.[0]),
    page: readPage(params.auditPage?.[0]),
  };
}

export function writeAuditHash(current: string, f: AuditFilters): string {
  const named = parseHashGrammar(current, PAM_TABS).tab !== null;
  const day = (value: string) => (readDay(value) ? [value] : null);
  return writeHashKeys(named ? current : '#audit', {
    auditStatus: f.status ? [f.status] : null,
    auditFlow: f.flowType ? [f.flowType] : null,
    auditFrom: day(f.from),
    auditTo: day(f.to),
    auditPage: f.page > 1 ? [String(f.page)] : null,
  }, PAM_TABS);
}
