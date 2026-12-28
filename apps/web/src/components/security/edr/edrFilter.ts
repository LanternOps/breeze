// The filters of the EDR page: what each tab can be asked for, the request of a
// filter, and the address that opens a tab with a filter and a finding.
import { EDR_DETECTION_STATUSES, EDR_SEVERITIES, type FilterCondition, type FilterConditionGroup, type FilterFieldDefinition } from '@breeze/shared';
import type { TFunction } from 'i18next';
import { isAnyOf, isGroup } from '../../shared/filter/filterGroup';
import type { FilterSupports, QuickFilter } from '../../shared/filter/types';
import { encodeListFilter } from '../../shared/list/listFilterCodec';
import { severityLabel, threatStatusLabel } from '../securityLabels';
import { threatFilterSupports, threatListPath } from '../threatFilterQuery';

export const EDR_TABS = ['sentinelone', 'huntress', 'other-edr'] as const;
export type EdrTab = (typeof EDR_TABS)[number];

type T = TFunction<'security'>;

const SEVERITIES: Record<EdrTab, readonly string[]> = {
  sentinelone: ['critical', 'high', 'medium', 'low'],
  huntress: ['critical', 'high', 'medium', 'low'],
  'other-edr': EDR_SEVERITIES,
};
/** `all` is a status of the other providers' route: it leaves the closed ones out until it is asked. */
const STATUSES: Record<EdrTab, readonly string[]> = {
  sentinelone: ['active', 'in_progress', 'quarantined', 'resolved'],
  huntress: ['open', 'in_progress', 'resolved', 'dismissed'],
  'other-edr': ['all', ...EDR_DETECTION_STATUSES],
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A well-formed id, so that the bar can ask whether an organization may be chosen before one is. */
const SOME_ID = '00000000-0000-4000-8000-000000000000';
const PROVIDER = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

const labelled = (values: readonly string[], label: (value: string) => string) => ({
  enumValues: [...values],
  enumLabels: Object.fromEntries(values.map((v) => [v, label(v)])),
});

/** Every field of the page; a tab offers those that its route takes (`fieldOfTab`). */
export function edrFilterFields(t: T): FilterFieldDefinition[] {
  const own = { category: 'finding', categoryLabel: t('security:edrFindings.finding'), operators: ['equals'] as FilterFieldDefinition['operators'] };
  const organization = t('common:fleetFindingFilters.organization');
  const statuses = [...new Set(Object.values(STATUSES).flat())];
  return [
    { ...own, key: 'severity', label: t('security:securityOtherEdr.table.severity'), type: 'enum', ...labelled(EDR_SEVERITIES, (v) => severityLabel(v, t)) },
    {
      ...own, key: 'status', label: t('security:securityOtherEdr.table.status'), type: 'enum',
      ...labelled(statuses, (v) => (v === 'all' ? t('security:securityOtherEdr.filters.allStatuses') : threatStatusLabel(v, t))),
    },
    { ...own, key: 'provider', label: t('security:securityOtherEdr.table.provider'), type: 'enum' },
    { ...own, key: 'detectedAt', label: t('security:securityOtherEdr.table.detected'), type: 'date', operators: ['between', 'greaterThanOrEquals', 'lessThanOrEquals'] },
    // A text field, so that adding it waits for a choice (`EdrFilterBar` has its editor).
    { ...own, key: 'organization', label: organization, type: 'string', ...labelled([SOME_ID], () => organization) },
  ];
}

/** The field as a tab offers it, or nothing. `providers` and `organizations`: name by key. */
export function fieldOfTab(
  t: T, tab: EdrTab, field: FilterFieldDefinition,
  { providers, organizations }: { providers: ReadonlyMap<string, string>; organizations: ReadonlyMap<string, string> },
): FilterFieldDefinition[] {
  switch (field.key) {
    case 'severity':
      return [{ ...field, enumValues: [...SEVERITIES[tab]] }];
    case 'status':
      return [{
        ...field,
        enumValues: [...STATUSES[tab]],
        // There, "open" is what the list shows without a status: the ones in progress and of unknown status as well.
        ...(tab === 'other-edr' && { enumLabels: { ...field.enumLabels, open: t('security:securityOtherEdr.filters.openDefault') } }),
      }];
    case 'provider':
      return tab === 'other-edr' ? [{ ...field, enumValues: [...providers.keys()], enumLabels: Object.fromEntries(providers) }] : [];
    case 'detectedAt':
      // Only SentinelOne's route takes a date.
      return tab === 'sentinelone' ? [field] : [];
    case 'organization':
      return [{ ...field, enumLabels: { ...field.enumLabels, ...Object.fromEntries(organizations) } }];
    default:
      return [];
  }
}

export function edrQuickFilters(t: T, tab: EdrTab): QuickFilter[] {
  const status = (value: string, label = threatStatusLabel(value, t)): QuickFilter => ({ id: value, label, condition: { field: 'status', operator: 'equals', value } });
  const severity = (value: string): QuickFilter => ({ id: value, label: severityLabel(value, t), condition: { field: 'severity', operator: 'equals', value } });
  const first = {
    sentinelone: () => status('active'),
    huntress: () => status('open'),
    'other-edr': () => status('all', t('security:securityOtherEdr.filters.allStatuses')),
  }[tab]();
  return [first, severity('critical'), severity('high')];
}

const alone = (condition: FilterCondition): FilterConditionGroup => ({ operator: 'AND', conditions: [condition] });

/**
 * What a tab can be asked for; one rule for what the bar offers and what the list
 * accepts. `viewOrgId`: the organization chosen at the top of the page, which is
 * then the only one the list is of.
 */
export function edrFilterSupports(t: T, tab: EdrTab, viewOrgId: string | null): FilterSupports {
  const datesOf = threatFilterSupports((key) => t(/* i18n-dynamic */ key));
  const refusal = (condition: FilterCondition): string | null => {
    const { field, operator, value } = condition;
    const notHere = t('security:edrFindings.refused.notHere');
    // The days mean what they mean on the Threats page.
    if (field === 'detectedAt' && tab === 'sentinelone') {
      const answer = datesOf(alone(condition));
      return answer.ok ? null : answer.unsupported[0]!.reason;
    }
    if (operator !== 'equals' || typeof value !== 'string') return notHere;
    if (field === 'severity') return SEVERITIES[tab].includes(value) ? null : notHere;
    if (field === 'status') return STATUSES[tab].includes(value) ? null : notHere;
    if (field === 'provider' && tab === 'other-edr') return PROVIDER.test(value) ? null : notHere;
    if (field === 'organization' && UUID.test(value)) {
      return viewOrgId === null || viewOrgId === value ? null : t('common:fleetFindingFilters.refused.organization');
    }
    return notHere;
  };
  return (filter) => {
    const seen = new Set<string>();
    const unsupported = filter.conditions.flatMap((entry, i) => {
      const reason = isGroup(entry) || isAnyOf(filter)
        ? t('security:edrFindings.refused.nested')
        : seen.has(entry.field)
          ? t('security:threatFilters.refused.twice')
          : refusal(entry);
      if (!isGroup(entry)) seen.add(entry.field);
      return reason === null ? [] : [{ path: [i], reason }];
    });
    return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
  };
}

export interface EdrRequest {
  orgId?: string;
  severity?: string;
  status?: string;
  provider?: string;
  start?: string;
  end?: string;
}

/** The request of a filter that `edrFilterSupports` takes, without its search and page. */
export function edrRequest(filter: FilterConditionGroup | null): EdrRequest {
  const on = (field: string) => filter?.conditions.find((entry): entry is FilterCondition => !isGroup(entry) && entry.field === field);
  const valueOf = (field: string) => on(field)?.value as string | undefined;
  const days = on('detectedAt');
  // The first and last moment of the days, as the Threats page reads them.
  const dates = days && new URLSearchParams(threatListPath({ filter: alone(days), search: '', deviceNames: [], limit: 1 }).split('?')[1]);
  return {
    orgId: valueOf('organization'),
    severity: valueOf('severity'),
    status: valueOf('status'),
    provider: valueOf('provider'),
    start: dates?.get('startDate') ?? undefined,
    end: dates?.get('endDate') ?? undefined,
  };
}

/** The hash that opens a tab with this filter and, with `open`, one finding: its id, or the id its provider gave it. */
export function edrHash(tab: EdrTab, { conditions = [], search, open }: { conditions?: FilterCondition[]; search?: string; open?: string }): string {
  const filters = encodeListFilter({ operator: 'AND', conditions });
  return [
    tab,
    ...(filters ? [`filters=${encodeURIComponent(filters)}`] : []),
    ...(search ? [`q=${encodeURIComponent(search)}`] : []),
    ...(open ? [`open=${encodeURIComponent(open)}`] : []),
  ].join('&');
}
