// What the list of network checks can be filtered by: GET /monitors takes one
// type and one status.
import type { TFunction } from 'i18next';
import type { FilterCondition, FilterFieldDefinition } from '@breeze/shared';
import { legacyKey } from '../networkAssets/legacyAssetKeys';
import type { LegacyFilterKeys } from '../shared/filter';

export const CHECK_TYPES = ['icmp_ping', 'tcp_port', 'http_check', 'dns_check'] as const;
export const CHECK_STATUSES = ['online', 'offline', 'degraded', 'unknown'] as const;

export const CHECK_FILTER_VALUES = { type: CHECK_TYPES, status: CHECK_STATUSES };

/** The prefix of the list's keys in the address: the Assets tab of the page has the plain ones. */
export const CHECKS_HASH_PREFIX = 'checks';

/** A type this page does not know yet keeps its own word. */
export function checkTypeLabel(t: TFunction, type: string): string {
  const labels: Record<string, string> = {
    icmp_ping: t('common:longTail.monitors.NetworkMonitorList.types.icmpPing'),
    tcp_port: t('common:longTail.monitors.NetworkMonitorList.types.tcpPort'),
    http_check: t('common:longTail.monitors.NetworkMonitorList.types.httpCheck'),
    dns_check: t('common:longTail.monitors.NetworkMonitorList.types.dnsCheck'),
  };
  return Object.hasOwn(labels, type) ? labels[type]! : type;
}

export function checkStatusLabel(t: TFunction, status: string): string {
  const labels: Record<string, string> = {
    online: t('common:states.online'),
    offline: t('common:states.offline'),
    degraded: t('common:longTail.monitors.NetworkMonitorList.status.degraded'),
  };
  return Object.hasOwn(labels, status) ? labels[status]! : t('common:states.unknown');
}

export function networkCheckFilterFields(t: TFunction): FilterFieldDefinition[] {
  const own = { category: 'networkCheck', categoryLabel: t('common:longTail.monitors.NetworkMonitorList.regionLabel'), type: 'enum' as const, operators: ['equals' as const] };
  const labelled = (values: readonly string[], label: (value: string) => string) => ({
    enumValues: [...values],
    enumLabels: Object.fromEntries(values.map((value) => [value, label(value)])),
  });
  return [
    { ...own, key: 'status', label: t('common:labels.status'), ...labelled(CHECK_STATUSES, (value) => checkStatusLabel(t, value)) },
    { ...own, key: 'type', label: t('common:labels.type'), ...labelled(CHECK_TYPES, (value) => checkTypeLabel(t, value)) },
  ];
}

/** The old keys of the Results tab. A value that the page never knew narrowed nothing there. */
const oldKey = (field: keyof typeof CHECK_FILTER_VALUES) => legacyKey((value): FilterCondition | undefined => (
  (CHECK_FILTER_VALUES[field] as readonly string[]).includes(value) ? { field, operator: 'equals', value } : undefined
));
export const CHECK_LEGACY_KEYS: LegacyFilterKeys = { checkType: oldKey('type'), checkStatus: oldKey('status') };
