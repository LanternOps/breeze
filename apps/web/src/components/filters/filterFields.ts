// Canonical web mirror of the device filter catalog.
//
// THE single web copy of `apps/api/src/services/filterFieldCatalog.ts` FILTER_FIELDS
// (the backend is the source of truth; `validateFilter` enforces the
// field/operator set, so this must track it). Both the advanced FilterBuilder
// (`DEFAULT_FILTER_FIELDS`) and the chip bar (`V2_FILTER_FIELDS`) re-export this
// — do not maintain a second hand-copy.
//
// Operator lists mirror the backend per type, MINUS numeric `between`: the
// shared ValueInput renders `between` as a date-range picker only, so exposing
// it on a number field would render the wrong widget. Every operator listed
// here is both backend-valid and renderable by ValueInput/OperatorSelector.
import { i18n } from '@/lib/i18n';
import type { FilterFieldDefinition, FilterOperator } from '@breeze/shared';
import { DEVICE_FUNCTION_KEYS, WORKLOAD_RUNTIMES } from '@breeze/shared';

const S: FilterOperator[] = ['equals', 'notEquals', 'contains', 'notContains', 'startsWith', 'endsWith', 'matches', 'in', 'notIn', 'isNull', 'isNotNull'];
const N: FilterOperator[] = ['equals', 'notEquals', 'greaterThan', 'greaterThanOrEquals', 'lessThan', 'lessThanOrEquals', 'isNull', 'isNotNull'];
const B: FilterOperator[] = ['equals', 'notEquals'];
const DT: FilterOperator[] = ['equals', 'notEquals', 'before', 'after', 'between', 'withinLast', 'notWithinLast', 'isNull', 'isNotNull'];
const A: FilterOperator[] = ['hasAny', 'hasAll', 'isEmpty', 'isNotEmpty', 'contains'];
const E: FilterOperator[] = ['equals', 'notEquals', 'in', 'notIn'];

/**
 * The catalog with its English names. A name here is only the fallback: what a
 * person reads is the getter that `localized` puts in its place.
 */
const CATALOG: FilterFieldDefinition[] = [
  // Core
  { key: 'hostname', label: 'Hostname', category: 'core', type: 'string', operators: S },
  { key: 'displayName', label: 'Display Name', category: 'core', type: 'string', operators: S },
  { key: 'status', label: 'Status', category: 'core', type: 'enum', operators: E,
    enumValues: ['online', 'offline', 'maintenance', 'decommissioned', 'quarantined', 'updating', 'pending'] },
  { key: 'agentVersion', label: 'Agent Version', category: 'core', type: 'string', operators: S },
  { key: 'helperVersion', label: 'Assist version', category: 'core', type: 'string', operators: S },
  { key: 'enrolledAt', label: 'Enrolled At', category: 'core', type: 'datetime', operators: DT },
  { key: 'lastSeenAt', label: 'Last Seen At', category: 'core', type: 'datetime', operators: DT },
  { key: 'tags', label: 'Tags', category: 'core', type: 'array', operators: A },
  { key: 'deviceRole', label: 'Device Role', category: 'core', type: 'enum', operators: E,
    enumValues: ['workstation', 'server', 'printer', 'router', 'switch', 'firewall', 'access_point', 'phone', 'iot', 'camera', 'nas', 'unknown'] },
  // Fleet Designer W02 (#5652): the ACTIVE device function projection; keys from the shared SSOT.
  { key: 'deviceFunction', label: 'Device Function', category: 'core', type: 'enum', operators: E,
    enumValues: [...DEVICE_FUNCTION_KEYS] },
  { key: 'lastUser', label: 'Last User', category: 'core', type: 'string', operators: S },
  { key: 'isHeadless', label: 'Headless', category: 'core', type: 'boolean', operators: B },
  // Workload host inventory (#8193): devices.hosts_workloads / workload_runtimes.
  { key: 'hostsWorkloads', label: 'Hosts Workloads', category: 'core', type: 'boolean', operators: B },
  { key: 'workloadRuntimes', label: 'Workload Runtimes', category: 'core', type: 'array', operators: A,
    enumValues: [...WORKLOAD_RUNTIMES] },
  { key: 'uptimeSeconds', label: 'Uptime (seconds)', category: 'core', type: 'number', operators: N },
  // The API also lists `offline` (a value of the database enum). Nothing writes it
  // (the heartbeat knows `connected` and `failover`), so it is not offered here.
  { key: 'watchdogStatus', label: 'Watchdog Status', category: 'core', type: 'enum', operators: E, enumValues: ['connected', 'failover'] },
  { key: 'quarantinedAt', label: 'Quarantined At', category: 'core', type: 'datetime', operators: DT },
  // Device-state predicates — backend models these as booleans (EXISTS against
  // device_patches / alerts / patch_job_results); operators equals/notEquals so
  // the negative case ("is not") is expressible.
  { key: 'networkIsolation.active', label: 'Isolated', category: 'core', type: 'boolean', operators: B },
  { key: 'patches.pending', label: 'Needs Patches', category: 'core', type: 'boolean', operators: B },
  { key: 'alerts.critical', label: 'Critical Alert Active', category: 'core', type: 'boolean', operators: B },
  { key: 'system.rebootRequired', label: 'Reboot Required', category: 'core', type: 'boolean', operators: B },
  // Log-shipping health (#8611): online device whose log shipping has been
  // failing for >= 30 min. Refused as an execution-target field (see
  // lib/executionRefusedFields.ts).
  { key: 'logShippingFailing', label: 'Log Shipping Failing', category: 'core', type: 'boolean', operators: B },
  // An app went missing after an update and is still missing (#14129, an open
  // device_broken_installs row). Refused as an execution-target field.
  { key: 'hasBrokenInstall', label: 'App Missing After Update', category: 'core', type: 'boolean', operators: B },

  // OS
  { key: 'osType', label: 'OS Type', category: 'os', type: 'enum', operators: E, enumValues: ['windows', 'macos', 'linux'] },
  { key: 'osVersion', label: 'OS Version', category: 'os', type: 'string', operators: S },
  { key: 'osBuild', label: 'OS Build', category: 'os', type: 'string', operators: S },
  { key: 'architecture', label: 'Architecture', category: 'os', type: 'enum', operators: E, enumValues: ['x64', 'x86', 'arm64'] },

  // Hardware
  { key: 'hardware.manufacturer', label: 'Manufacturer', category: 'hardware', type: 'string', operators: S },
  { key: 'hardware.model', label: 'Model', category: 'hardware', type: 'string', operators: S },
  { key: 'hardware.serialNumber', label: 'Serial Number', category: 'hardware', type: 'string', operators: S },
  { key: 'hardware.cpuModel', label: 'CPU Model', category: 'hardware', type: 'string', operators: S },
  { key: 'hardware.cpuCores', label: 'CPU Cores', category: 'hardware', type: 'number', operators: N },
  { key: 'hardware.ramTotalMb', label: 'RAM (MB)', category: 'hardware', type: 'number', operators: N },
  { key: 'hardware.diskTotalGb', label: 'Disk Size (GB)', category: 'hardware', type: 'number', operators: N },
  { key: 'hardware.gpuModel', label: 'GPU Model', category: 'hardware', type: 'string', operators: S },
  // Storage/RAID health rollup (#6854) — device_hardware_health, not device_hardware.
  { key: 'hardware.health', label: 'Hardware Health', category: 'hardware', type: 'enum', operators: E,
    enumValues: ['ok', 'warning', 'critical', 'unknown'] },
  // Stored device_warranty.status (#9863); a device with no warranty record is 'unknown'.
  { key: 'warranty.status', label: 'Warranty Status', category: 'hardware', type: 'enum', operators: E,
    enumValues: ['active', 'expiring', 'expired', 'unknown', 'subscription_active'] },

  // Network
  { key: 'network.ipAddress', label: 'IP Address', category: 'network', type: 'string', operators: S },
  { key: 'network.publicIp', label: 'Public IP', category: 'network', type: 'string', operators: S },
  { key: 'network.macAddress', label: 'MAC Address', category: 'network', type: 'string', operators: S },
  { key: 'lastSeenIp', label: 'Last Seen IP', category: 'network', type: 'string', operators: S },

  // Metrics
  { key: 'metrics.cpuPercent', label: 'CPU %', category: 'metrics', type: 'number', operators: N },
  { key: 'metrics.ramPercent', label: 'RAM %', category: 'metrics', type: 'number', operators: N },
  { key: 'metrics.diskPercent', label: 'Disk %', category: 'metrics', type: 'number', operators: N },

  // Software — multi-select chip uses hasAny/hasAll; contains/notContains keep
  // the single-name form working.
  { key: 'software.installed', label: 'Software installed', category: 'software', type: 'string', operators: ['contains', 'notContains', 'equals', 'in', 'hasAny', 'hasAll'] },
  { key: 'software.notInstalled', label: 'Missing Software', category: 'software', type: 'string', operators: ['contains', 'equals', 'in', 'hasAny'] },

  { key: 'software.version', label: 'Software Version', category: 'software', type: 'string', operators: ['equals', 'atLeast', 'below'] },
  { key: 'software.vendor', label: 'Software Vendor', category: 'software', type: 'string', operators: ['contains', 'equals'] },

  // Hierarchy
  { key: 'orgId', label: 'Organization', category: 'hierarchy', type: 'string', operators: ['equals', 'in'] },
  { key: 'siteId', label: 'Site', category: 'hierarchy', type: 'string', operators: ['equals', 'notEquals', 'in', 'notIn'] },
  { key: 'groupId', label: 'Device Group', category: 'hierarchy', type: 'string', operators: ['equals', 'notEquals', 'in', 'notIn'], description: 'Group membership. Excluding a dynamic group uses its last evaluated membership.' },

  // Computed
  { key: 'daysSinceLastSeen', label: 'Days Since Last Seen', category: 'computed', type: 'number', operators: N, computed: true },
  { key: 'daysSinceEnrolled', label: 'Days Since Enrolled', category: 'computed', type: 'number', operators: N, computed: true },
];

/** Names that have a key of their own; every other field uses `devices:filterAddDropdown.fields.<key>`. */
const LABEL_KEYS: Record<string, string> = { 'networkIsolation.active': 'devices:networkIsolation.filterLabel' };

/**
 * The name and the description are read when they are shown, never when this
 * file loads: the language of the person is applied after the page was drawn.
 */
function localized(field: FilterFieldDefinition): FilterFieldDefinition {
  const { key, label, description } = field;
  const labelKey = LABEL_KEYS[key] ?? `devices:filterAddDropdown.fields.${key}`;
  return {
    ...field,
    get label() { return i18n.t(/* i18n-dynamic */ labelKey, { defaultValue: label }); },
    get description() {
      return description === undefined
        ? undefined
        : i18n.t(/* i18n-dynamic */ `devices:filterAddDropdown.descriptions.${key}`, { defaultValue: description });
    },
  };
}

export const FILTER_FIELDS: FilterFieldDefinition[] = CATALOG.map(localized);

/** The name of a field as the filter builder shows it; the key itself for one it does not know. */
export const fieldLabel = (key: string): string => FILTER_FIELDS.find((field) => field.key === key)?.label ?? key;
