// The filter of the list of SLA breach events: one state at a time.
import type { TFunction } from 'i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
import { writeHashKeys } from '@/lib/hashParams';
import { oneValuePerField } from '../patches/oneValueFilter';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import type { QuickFilter } from '../shared/filter/types';

/** The states of `GET /backup/sla/events`. */
const STATES = ['open', 'resolved'] as const;
type SlaEventState = (typeof STATES)[number];

const stateIs = (value: SlaEventState) => ({ field: 'state', operator: 'equals' as const, value });
const stateLabels = (t: TFunction): Record<SlaEventState, string> => ({ open: t('backup:sLADashboard.active'), resolved: t('backup:sLADashboard.resolved') });

/** The prefix of the list's keys in the address. */
export const SLA_EVENTS_HASH_PREFIX = 'events';

/** The address with the events that "Active Breaches" counts, from their first page. What else it holds stays, as the order of the configurations. */
export const activeBreachesHash = (hash: string): string => writeHashKeys(hash, {
  [`${SLA_EVENTS_HASH_PREFIX}.filters`]: [encodeListFilter({ operator: 'AND', conditions: [stateIs('open')] })],
  [`${SLA_EVENTS_HASH_PREFIX}.page`]: null,
}, []);

export const slaEventSupports = (reason: string) => oneValuePerField({ state: STATES }, reason);

export function slaEventFilterFields(t: TFunction): FilterFieldDefinition[] {
  return [{
    key: 'state', label: t('common:labels.status'), category: 'slaEvent', categoryLabel: t('backup:sLADashboard.breachEvents'),
    type: 'enum', operators: ['equals'], enumValues: [...STATES], enumLabels: stateLabels(t),
  }];
}

export function slaEventQuickFilters(t: TFunction): QuickFilter[] {
  const labels = stateLabels(t);
  return STATES.map((state) => ({ id: state, label: labels[state], condition: stateIs(state) }));
}
