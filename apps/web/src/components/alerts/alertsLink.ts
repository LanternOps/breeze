// Writes the address of the Alerts page. Apart from `alertsHash.ts`, which reads it
// with the page's whole filter: the menu is on every page and only needs the link.
import type { FilterCondition } from '@breeze/shared';
import { writeHashKeys } from '../../lib/hashParams';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import type { AlertSeverity, AlertStatus } from './alertConfig';

/** One value is `equals` and several are `in`, as the bar writes them. */
export function choice(field: string, values: readonly string[]): FilterCondition {
  const chosen = [...new Set(values)];
  return chosen.length === 1 ? { field, operator: 'equals', value: chosen[0]! } : { field, operator: 'in', value: chosen };
}

export interface AlertsLink {
  status?: readonly AlertStatus[];
  severity?: readonly AlertSeverity[];
  site?: string;
}

/** The hash of a link to the Alerts page (`#filters=…&site=…`), '' when it names nothing. */
export function encodeAlertsHash({ status = [], severity = [], site }: AlertsLink): string {
  const conditions = [
    ...(status.length > 0 ? [choice('status', status)] : []),
    ...(severity.length > 0 ? [choice('severity', severity)] : []),
  ];
  const filters = encodeListFilter({ operator: 'AND', conditions });
  return writeHashKeys('', { filters: filters ? [filters] : null, site: site ? [site] : null }, []);
}
