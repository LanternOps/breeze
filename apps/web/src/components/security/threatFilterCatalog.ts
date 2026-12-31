// The fields and one-click filters of the two threat lists, the Threats page and
// the Threats tab of IOC Scans: one catalog, so both offer the same.
import type { TFunction } from 'i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
import type { QuickFilter } from '../shared/filter/types';
import { severityLabel, threatCategoryLabel, threatStatusLabel } from './securityLabels';
import { THREAT_CATEGORIES, THREAT_SEVERITIES, THREAT_STATUSES } from './threatsHash';

type T = TFunction<'security'>;

const labelled = (values: readonly string[], label: (value: string) => string) => ({
  enumValues: [...values],
  enumLabels: Object.fromEntries(values.map((v) => [v, label(v)])),
});

/** A well-formed id, so that the bar can ask whether a device may be chosen before one is. */
const SOME_ID = '00000000-0000-4000-8000-000000000000';

/** What a threat can be filtered by: what `GET /security/threats` takes, one value each. */
export function threatFilterFields(t: T): FilterFieldDefinition[] {
  const own = { category: 'threat', categoryLabel: t('security:securityThreatList.threat') };
  const device = t('security:securityThreatList.device');
  return [
    { ...own, key: 'severity', label: t('security:securityThreatList.severity'), type: 'enum', operators: ['equals'], ...labelled(THREAT_SEVERITIES, (v) => severityLabel(v, t)) },
    { ...own, key: 'status', label: t('security:securityThreatList.status'), type: 'enum', operators: ['equals'], ...labelled(THREAT_STATUSES, (v) => threatStatusLabel(v, t)) },
    { ...own, key: 'category', label: t('security:securityVulnerabilitiesPage.category'), type: 'enum', operators: ['equals'], ...labelled(THREAT_CATEGORIES, (v) => threatCategoryLabel(v, t)) },
    // A text field, so that adding it waits for a choice (`ThreatFilterBar` has its editor).
    { ...own, key: 'deviceId', label: device, type: 'string', operators: ['equals'], ...labelled([SOME_ID], () => device) },
    // The operators that include the day they name, as the request does.
    { ...own, key: 'detectedAt', label: t('security:securityThreatList.detected'), type: 'date', operators: ['between', 'greaterThanOrEquals', 'lessThanOrEquals'] },
  ];
}

export function threatQuickFilters(t: T): QuickFilter[] {
  const status = (value: string): QuickFilter => ({ id: value, label: threatStatusLabel(value, t), condition: { field: 'status', operator: 'equals', value } });
  const severity = (value: string): QuickFilter => ({ id: value, label: severityLabel(value, t), condition: { field: 'severity', operator: 'equals', value } });
  return [status('active'), status('quarantined'), severity('critical'), severity('high')];
}
