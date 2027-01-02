// What the findings list's filter means to GET /fleet/findings: which filters
// it can be asked for, the request of one that it can, and the page's hash:
//
//   #<finding id>[&run=<run id>][&filters=<filter>][&members.<key>=…]
//
// `filters` is the shared filter bar's key, `members.*` belong to the device
// list inside the drawer and `run` is the remediation run open over it. The endpoint joins its parameters with AND and takes
// one value of each, except of the status. It has no search.
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { writeHashKeys } from '@/lib/hashParams';
import type { FleetFindingFilters, FleetFindingKind, FleetFindingSeverity, FleetFindingStatus } from '@/services/fleetFindings';
import { isAnyOf, isGroup } from '../shared/filter/filterGroup';
import type { FilterSupports } from '../shared/filter/types';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import { parseListHash } from '../shared/list/useListHashState';
import { FINDING_KINDS, FINDING_SEVERITIES, FINDING_STATUSES } from './findingLabels';
import { FINDING_MEMBERS_HASH_PREFIX } from './findingMembers';

type Entry = FilterConditionGroup['conditions'][number];
type Translate = (key: string) => string;

/** What the list shows without a condition on the status; the API's own default. */
export const ACTIVE_STATUSES: readonly FleetFindingStatus[] = ['open', 'acknowledged'];

/** How many findings the API reads for a list of resolved ones (`RESOLVED_HISTORY_FETCH_CAP`). */
export const RESOLVED_WINDOW = 500;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const among = (known: readonly string[], value: unknown): boolean => (known as readonly unknown[]).includes(value);

/** Whether the endpoint has a parameter for the condition as it is. */
function isSendable({ field, operator, value }: FilterCondition): boolean {
  if (field === 'status' && operator === 'in') {
    return Array.isArray(value) && value.length > 0 && (value as unknown[]).every((v) => among(FINDING_STATUSES, v));
  }
  if (operator !== 'equals') return false;
  if (field === 'status') return among(FINDING_STATUSES, value);
  if (field === 'kind') return among(FINDING_KINDS, value);
  if (field === 'severity') return among(FINDING_SEVERITIES, value);
  return field === 'organization' && typeof value === 'string' && UUID.test(value);
}

/**
 * Of a request that names `resolved`, the API reads only the newest findings
 * (`RESOLVED_WINDOW`), whatever their status: beside resolved ones, others would
 * be left out without a word.
 */
const mixesResolved = ({ field, value }: FilterCondition): boolean =>
  field === 'status' && Array.isArray(value) && (value as unknown[]).includes('resolved') && (value as unknown[]).some((v) => v !== 'resolved');

/**
 * Whether the list can be asked for the whole filter; one rule for what the bar
 * offers and what the list accepts. `byOrganization`: false while the
 * organization switcher names one, which is then the only one the list is of.
 */
export function findingFilterSupports(t: Translate, { byOrganization }: { byOrganization: boolean }): FilterSupports {
  return (filter) => {
    const unsupported: Array<{ path: number[]; reason: string }> = [];
    const refuse = (path: number[], reason: string) => unsupported.push({ path, reason });
    const seen = new Set<string>();
    const walk = (entry: Entry, path: number[], nested: boolean): void => {
      if (isGroup(entry)) entry.conditions.forEach((c, i) => walk(c, [...path, i], true));
      else if (nested) refuse(path, t('common:fleetFindingFilters.refused.nested'));
      else if (seen.has(entry.field)) refuse(path, t('common:fleetFindingFilters.refused.twice'));
      else {
        seen.add(entry.field);
        if (!isSendable(entry)) refuse(path, t('common:fleetFindingFilters.refused.notHere'));
        else if (mixesResolved(entry)) refuse(path, t('common:fleetFindingFilters.refused.resolvedAlone'));
        else if (entry.field === 'organization' && !byOrganization) refuse(path, t('common:fleetFindingFilters.refused.organization'));
      }
    };
    filter.conditions.forEach((entry, i) => walk(entry, [i], isAnyOf(filter)));
    return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
  };
}

/** The request for a filter that `findingFilterSupports` takes, without the page. */
export function findingListQuery(filter: FilterConditionGroup | null, switcherOrgId: string | null): FleetFindingFilters & { statuses: FleetFindingStatus[] } {
  const valueOf = (field: string): unknown =>
    filter?.conditions.find((c): c is FilterCondition => !isGroup(c) && c.field === field)?.value;
  const orgId = switcherOrgId ?? (valueOf('organization') as string | undefined);
  const kind = valueOf('kind') as FleetFindingKind | undefined;
  const severity = valueOf('severity') as FleetFindingSeverity | undefined;
  const status = valueOf('status') as FleetFindingStatus | FleetFindingStatus[] | undefined;
  return {
    ...(orgId && { orgId }),
    ...(kind && { kind }),
    ...(severity && { severity }),
    statuses: status === undefined ? [...ACTIVE_STATUSES] : [status].flat(),
  };
}

/** The filter without its condition on the organization. One that is joined with OR stays as it is, and held. */
export function withoutOrganization(filter: FilterConditionGroup): FilterConditionGroup | null {
  if (isAnyOf(filter)) return filter;
  const conditions = filter.conditions.filter((entry) => isGroup(entry) || entry.field !== 'organization');
  return conditions.length > 0 ? { ...filter, conditions } : null;
}

const segments = (hash: string): string[] => hash.replace(/^#/, '').split('&').filter((s) => s !== '');
const isId = (segment: string): boolean => !segment.includes('=');
const isMembersKey = (segment: string): boolean => segment.startsWith(`${FINDING_MEMBERS_HASH_PREFIX}.`);

/** The finding the hash names: the one segment that is no `key=value`. */
export function findingIdFromHash(hash: string): string | null {
  const segment = segments(hash).find(isId);
  if (segment === undefined) return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** The hash without the finding and its device list's keys; every other key stays. */
export function hashWithoutFinding(hash: string): string {
  const rest = segments(hash).filter((s) => !isId(s) && !isMembersKey(s)).join('&');
  return rest ? `#${rest}` : '';
}

/** The hash with this finding open. Another finding's device list starts afresh. */
export function hashWithFinding(hash: string, id: string): string {
  if (findingIdFromHash(hash) === id) return hash;
  const rest = hashWithoutFinding(hash).slice(1);
  return `#${encodeURIComponent(id)}${rest ? `&${rest}` : ''}`;
}

const isRunKey = (segment: string): boolean => segment.startsWith('run=');

/** The open remediation run, or null. */
export function runIdFromHash(hash: string): string | null {
  const id = segments(hash).find(isRunKey)?.slice('run='.length);
  if (!id) return null;
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

/** The hash with this run open, or none; every other key stays. */
export function hashWithRun(hash: string, runId: string | null): string {
  const rest = segments(hash).filter((s) => !isRunKey(s));
  if (runId) rest.splice(rest.findIndex(isId) + 1, 0, `run=${encodeURIComponent(runId)}`);
  return rest.length > 0 ? `#${rest.join('&')}` : '';
}

/**
 * What of the hash means the same in another organization (no leading `#`), or
 * null. A filter that cannot be read is kept as it is, so the list goes on holding.
 */
export function findingHashAcrossOrgSwitch(hash: string): string | null {
  const { filter, unreadableFilter } = parseListHash(hash);
  const kept = unreadableFilter ?? encodeListFilter(filter && withoutOrganization(filter));
  return writeHashKeys('', { filters: kept ? [kept] : null }, []).replace(/^#/, '') || null;
}
