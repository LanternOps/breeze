// The fields and one-click filters of the runs list's filter bar.
import type { TFunction } from 'i18next';
import {
  AI_AGENT_RUN_STATUSES, AI_AGENT_RUN_VERDICT_FILTERS, AI_AGENT_TRIGGER_KINDS, type FilterFieldDefinition,
} from '@breeze/shared';
import type { QuickFilter } from '../shared/filter/types';
import { statusLabel, triggerLabel, verdictName } from './runLabels';

type T = TFunction<'settings'>;

const labelled = <V extends string>(values: readonly V[], label: (value: V) => string) => ({
  enumValues: [...values],
  enumLabels: Object.fromEntries(values.map((v) => [v, label(v)])),
});

/** A well-formed id, so that the bar can ask whether a device may be chosen before one is. */
const SOME_ID = '00000000-0000-4000-8000-000000000000';

/** What a run can be filtered by. `RunFilterBar` gives the agents, organizations and devices to choose from. */
export function runFilterFields(t: T): FilterFieldDefinition[] {
  const own = { category: 'aiAgentRun', categoryLabel: t('settings:aiAgentsRuns.filters.category') };
  return [
    // Text fields, so that adding one waits for a choice instead of taking the first name.
    { ...own, key: 'agentId', label: t('settings:aiAgentsPage.runs.filters.agent'), type: 'string', operators: ['equals'] },
    { ...own, key: 'status', label: t('settings:aiAgentsPage.runs.filters.status'), type: 'enum', operators: ['equals'], ...labelled(AI_AGENT_RUN_STATUSES, (v) => statusLabel(t, v)) },
    { ...own, key: 'orgId', label: t('common:labels.organization'), type: 'string', operators: ['equals'] },
    { ...own, key: 'triggerKind', label: t('settings:aiAgentsPage.runs.columns.trigger'), type: 'enum', operators: ['equals', 'in'], ...labelled(AI_AGENT_TRIGGER_KINDS, (v) => triggerLabel(t, v)) },
    { ...own, key: 'verdict', label: t('settings:aiAgentsPage.runs.columns.verdict'), type: 'enum', operators: ['equals', 'in'], ...labelled(AI_AGENT_RUN_VERDICT_FILTERS, (v) => verdictName(t, v)) },
    { ...own, key: 'deviceId', label: t('common:labels.device'), type: 'string', operators: ['equals'], ...labelled([SOME_ID], () => t('common:labels.device')) },
    { ...own, key: 'queuedAt', label: t('settings:aiAgentsRuns.filters.queued'), type: 'datetime', operators: ['withinLast', 'between'] },
  ];
}

export function runQuickFilters(t: T): QuickFilter[] {
  const within = (id: string, label: string, amount: number, unit: 'hours' | 'days'): QuickFilter => ({
    id, label, condition: { field: 'queuedAt', operator: 'withinLast', value: { amount, unit } },
  });
  const ranges = [
    within('last-24h', t('settings:aiAgentsRuns.filters.last24Hours'), 24, 'hours'),
    within('last-7d', t('settings:aiAgentsRuns.filters.last7Days'), 7, 'days'),
    within('last-30d', t('settings:aiAgentsRuns.filters.last30Days'), 30, 'days'),
  ];
  // Inside one another: one at a time.
  return ranges.map((range) => ({ ...range, excludes: ranges.filter((other) => other !== range).map((other) => other.id) }));
}
