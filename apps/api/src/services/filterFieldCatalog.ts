/**
 * The device filter field catalog and the checks on a filter's definition
 * that need no database: fields, operators, custom field keys, software
 * version values and pattern length. `filterEngine.validateFilter` adds the
 * enum value check against the schema. Kept free of database imports so
 * approval text can describe and check a rule wherever it is built.
 */
import type {
  FilterOperator,
  FilterFieldCategory,
  FilterFieldType,
  FilterFieldDefinition,
  FilterCondition,
  FilterConditionGroup,
} from '@breeze/shared/types/filters';
import { DEVICE_FACT_KEYS } from '@breeze/shared';
import { DEVICE_FUNCTION_KEYS, softwareVersionValueSchema } from '@breeze/shared/validators';
import { readyDeviceFactField } from './deviceFacts/ready';
import { normalizeSoftwareVersion } from './softwareVersionCompare';

const OPERATORS_BY_TYPE: Record<FilterFieldType, FilterOperator[]> = {
  string: ['equals', 'notEquals', 'contains', 'notContains', 'startsWith', 'endsWith', 'matches', 'in', 'notIn', 'isNull', 'isNotNull'],
  number: ['equals', 'notEquals', 'greaterThan', 'greaterThanOrEquals', 'lessThan', 'lessThanOrEquals', 'between', 'isNull', 'isNotNull'],
  boolean: ['equals', 'notEquals', 'isNull', 'isNotNull'],
  date: ['equals', 'notEquals', 'before', 'after', 'between', 'withinLast', 'notWithinLast', 'isNull', 'isNotNull'],
  datetime: ['equals', 'notEquals', 'before', 'after', 'between', 'withinLast', 'notWithinLast', 'isNull', 'isNotNull'],
  array: ['hasAny', 'hasAll', 'isEmpty', 'isNotEmpty', 'contains'],
  enum: ['equals', 'notEquals', 'in', 'notIn']
};

const CUSTOM_FIELD_KEY_PATTERN = /^[a-z][a-z0-9_]*$/;

// Upper bound on a user-supplied `matches` (regex) pattern. Postgres regex is
// susceptible to catastrophic backtracking; capping the pattern length is a
// cheap guard against query-time DoS (issue #1044, item 2).
export const MAX_REGEX_PATTERN_LENGTH = 250;

export function getCustomFieldKey(field: string): string | null {
  if (!field.startsWith('custom.')) {
    return null;
  }
  const customField = field.slice('custom.'.length);
  if (!CUSTOM_FIELD_KEY_PATTERN.test(customField)) {
    return null;
  }
  return customField;
}

export const FILTER_FIELDS: FilterFieldDefinition[] = [
  // Core Device fields
  { key: 'hostname', label: 'Hostname', category: 'core', type: 'string', operators: OPERATORS_BY_TYPE.string },
  { key: 'displayName', label: 'Display Name', category: 'core', type: 'string', operators: OPERATORS_BY_TYPE.string },
  { key: 'status', label: 'Status', category: 'core', type: 'enum', operators: OPERATORS_BY_TYPE.enum, enumValues: ['online', 'offline', 'maintenance', 'decommissioned', 'quarantined', 'updating', 'pending'] },
  { key: 'agentVersion', label: 'Agent Version', category: 'core', type: 'string', operators: OPERATORS_BY_TYPE.string },
  // #6751 — installed Breeze Assist helper version (devices.helper_version).
  { key: 'helperVersion', label: 'Helper Version', category: 'core', type: 'string', operators: OPERATORS_BY_TYPE.string },
  { key: 'enrolledAt', label: 'Enrolled At', category: 'core', type: 'datetime', operators: OPERATORS_BY_TYPE.datetime },
  { key: 'lastSeenAt', label: 'Last Seen At', category: 'core', type: 'datetime', operators: OPERATORS_BY_TYPE.datetime },
  { key: 'tags', label: 'Tags', category: 'core', type: 'array', operators: OPERATORS_BY_TYPE.array },
  { key: 'deviceRole', label: 'Device Role', category: 'core', type: 'enum', operators: OPERATORS_BY_TYPE.enum,
    enumValues: ['workstation', 'server', 'printer', 'router', 'switch', 'firewall', 'access_point', 'phone', 'iot', 'camera', 'nas', 'unknown'] },
  // Fleet Designer W02 (#5652): the ACTIVE device function projection. Known
  // keys come from the shared SSOT; a custom:<slug> key is matchable through
  // equals/in with the value typed by hand.
  { key: 'deviceFunction', label: 'Device Function', category: 'core', type: 'enum', operators: OPERATORS_BY_TYPE.enum,
    enumValues: [...DEVICE_FUNCTION_KEYS] },
  { key: 'lastUser', label: 'Last User', category: 'core', type: 'string', operators: OPERATORS_BY_TYPE.string },
  { key: 'isHeadless', label: 'Headless', category: 'core', type: 'boolean', operators: OPERATORS_BY_TYPE.boolean },
  // Workload host inventory (#8193): denormalised from device_workload_runtimes
  // by the agent-report ingest; devices.hosts_workloads / devices.workload_runtimes.
  { key: 'hostsWorkloads', label: 'Hosts Workloads', category: 'core', type: 'boolean', operators: OPERATORS_BY_TYPE.boolean, description: 'Device is a container/VM host (Docker, Podman, Hyper-V, Proxmox, containerd)' },
  { key: 'workloadRuntimes', label: 'Workload Runtimes', category: 'core', type: 'array', operators: OPERATORS_BY_TYPE.array, description: 'Workload runtimes detected on the device (docker, podman, hyperv, proxmox, containerd)' },
  { key: 'uptimeSeconds', label: 'Uptime (seconds)', category: 'core', type: 'number', operators: OPERATORS_BY_TYPE.number },
  { key: 'watchdogStatus', label: 'Watchdog Status', category: 'core', type: 'enum', operators: OPERATORS_BY_TYPE.enum, enumValues: ['connected', 'failover', 'offline'] },
  { key: 'quarantinedAt', label: 'Quarantined At', category: 'core', type: 'datetime', operators: OPERATORS_BY_TYPE.datetime },
  { key: 'lastSeenIp', label: 'Last Seen IP', category: 'network', type: 'string', operators: OPERATORS_BY_TYPE.string },

  // OS fields
  { key: 'osType', label: 'OS Type', category: 'os', type: 'enum', operators: OPERATORS_BY_TYPE.enum, enumValues: ['windows', 'macos', 'linux'] },
  { key: 'osVersion', label: 'OS Version', category: 'os', type: 'string', operators: OPERATORS_BY_TYPE.string },
  { key: 'osBuild', label: 'OS Build', category: 'os', type: 'string', operators: OPERATORS_BY_TYPE.string },
  { key: 'architecture', label: 'Architecture', category: 'os', type: 'enum', operators: OPERATORS_BY_TYPE.enum, enumValues: ['x64', 'x86', 'arm64'] },

  // Hardware fields
  { key: 'hardware.manufacturer', label: 'Manufacturer', category: 'hardware', type: 'string', operators: OPERATORS_BY_TYPE.string },
  { key: 'hardware.model', label: 'Model', category: 'hardware', type: 'string', operators: OPERATORS_BY_TYPE.string },
  { key: 'hardware.serialNumber', label: 'Serial Number', category: 'hardware', type: 'string', operators: OPERATORS_BY_TYPE.string },
  { key: 'hardware.cpuModel', label: 'CPU Model', category: 'hardware', type: 'string', operators: OPERATORS_BY_TYPE.string },
  { key: 'hardware.cpuCores', label: 'CPU Cores', category: 'hardware', type: 'number', operators: OPERATORS_BY_TYPE.number },
  { key: 'hardware.ramTotalMb', label: 'RAM (MB)', category: 'hardware', type: 'number', operators: OPERATORS_BY_TYPE.number },
  { key: 'hardware.diskTotalGb', label: 'Disk Size (GB)', category: 'hardware', type: 'number', operators: OPERATORS_BY_TYPE.number },
  { key: 'hardware.gpuModel', label: 'GPU Model', category: 'hardware', type: 'string', operators: OPERATORS_BY_TYPE.string },
  { key: 'hardware.health', label: 'Hardware Health', category: 'hardware', type: 'enum', operators: OPERATORS_BY_TYPE.enum, enumValues: ['ok', 'warning', 'critical', 'unknown'], description: 'Storage/RAID health rollup; devices with no hardware report match none' },
  // #9863 — stored device_warranty.status (the value the Warranty card shows).
  { key: 'warranty.status', label: 'Warranty Status', category: 'hardware', type: 'enum', operators: OPERATORS_BY_TYPE.enum, enumValues: ['active', 'expiring', 'expired', 'unknown', 'subscription_active'], description: 'Warranty status from the last warranty sync; devices with no warranty record count as unknown, so "not expired" includes them' },

  // Network fields
  { key: 'network.ipAddress', label: 'IP Address', category: 'network', type: 'string', operators: OPERATORS_BY_TYPE.string },
  { key: 'network.publicIp', label: 'Public IP', category: 'network', type: 'string', operators: OPERATORS_BY_TYPE.string },
  { key: 'network.macAddress', label: 'MAC Address', category: 'network', type: 'string', operators: OPERATORS_BY_TYPE.string },

  // Metrics fields (from latest metrics)
  { key: 'metrics.cpuPercent', label: 'CPU %', category: 'metrics', type: 'number', operators: OPERATORS_BY_TYPE.number },
  { key: 'metrics.ramPercent', label: 'RAM %', category: 'metrics', type: 'number', operators: OPERATORS_BY_TYPE.number },
  { key: 'metrics.diskPercent', label: 'Disk %', category: 'metrics', type: 'number', operators: OPERATORS_BY_TYPE.number },

  // Software fields (EXISTS against software_inventory)
  { key: 'software.installed', label: 'Has Software Installed', category: 'software', type: 'string', operators: ['contains', 'notContains', 'equals', 'in', 'hasAny', 'hasAll'], description: 'Match devices with matching installed software' },
  { key: 'software.notInstalled', label: 'Missing Software', category: 'software', type: 'string', operators: ['contains', 'equals', 'in', 'hasAny'], description: 'Match devices missing the named software' },
  { key: 'software.version', label: 'Software Version', category: 'software', type: 'string', operators: ['below', 'atLeast', 'equals'], description: 'Match any install by exact name and numeric version; value is { name, version }' },
  { key: 'software.vendor', label: 'Software Vendor', category: 'software', type: 'string', operators: ['contains', 'equals'], description: 'Match devices with software from a vendor' },

  // Device-state predicates (virtual EXISTS fields against related tables)
  { key: 'networkIsolation.active', label: 'Network Isolated', category: 'core', type: 'boolean', operators: ['equals', 'notEquals'], description: 'Device has an unresolved network isolation episode' },
  { key: 'patches.pending', label: 'Has Pending Patches', category: 'core', type: 'boolean', operators: ['equals', 'notEquals'], description: 'Device has at least one pending patch' },
  { key: 'alerts.critical', label: 'Has Critical Alerts', category: 'core', type: 'boolean', operators: ['equals', 'notEquals'], description: 'Device has an active critical alert' },
  // #14129: an open "missing app after update" record (device_broken_installs).
  { key: 'hasBrokenInstall', label: 'App Missing After Update', category: 'core', type: 'boolean', operators: ['equals', 'notEquals'], description: 'Device has an app that went missing after an update and is still missing' },
  { key: 'system.rebootRequired', label: 'Reboot Required', category: 'core', type: 'boolean', operators: ['equals', 'notEquals'], description: 'Device OS reports a reboot is pending' },
  // #8611: online device whose log shipping has been failing for >= 30 min
  // (same verdict as deriveLogShipping; see logShippingFailingPredicate).
  { key: 'logShippingFailing', label: 'Log Shipping Failing', category: 'core', type: 'boolean', operators: ['equals', 'notEquals'], description: 'Online device whose log shipping has been failing for at least 30 minutes' },

  // Hierarchy fields
  { key: 'orgId', label: 'Organization', category: 'hierarchy', type: 'string', operators: ['equals', 'in'] },
  // #8957: notIn with an empty list is refused by validateFilter (it would match every device).
  { key: 'siteId', label: 'Site', category: 'hierarchy', type: 'string', operators: ['equals', 'notEquals', 'in', 'notIn'] },
  { key: 'groupId', label: 'Device Group', category: 'hierarchy', type: 'string', operators: ['equals', 'notEquals', 'in', 'notIn'], description: 'Group membership. Excluding a dynamic group uses its last evaluated membership.' },

  // Computed fields
  { key: 'daysSinceLastSeen', label: 'Days Since Last Seen', category: 'computed', type: 'number', operators: OPERATORS_BY_TYPE.number, computed: true },
  { key: 'daysSinceEnrolled', label: 'Days Since Enrolled', category: 'computed', type: 'number', operators: OPERATORS_BY_TYPE.number, computed: true }
];

/** The definition of a device fact whose family this server can filter by (`@breeze/shared`, `deviceFacts`). */
function factDefinition(fieldKey: string): FilterFieldDefinition | undefined {
  const fact = readyDeviceFactField(fieldKey);
  return fact && {
    key: fact.key,
    label: fact.label,
    category: 'computed',
    type: fact.type,
    operators: [...fact.operators],
    ...(fact.values ? { enumValues: [...fact.values] } : {}),
  };
}

function readyFactDefinitions(): FilterFieldDefinition[] {
  return DEVICE_FACT_KEYS.flatMap((key) => factDefinition(key) ?? []);
}

export function getFieldDefinition(fieldKey: string): FilterFieldDefinition | undefined {
  // Check for custom fields
  const customFieldKey = getCustomFieldKey(fieldKey);
  if (customFieldKey) {
    return {
      key: fieldKey,
      label: customFieldKey,
      category: 'custom',
      type: 'string', // Default type, actual type determined at runtime
      operators: OPERATORS_BY_TYPE.string
    };
  }
  return FILTER_FIELDS.find(f => f.key === fieldKey) ?? factDefinition(fieldKey);
}

export function getFieldsByCategory(category: FilterFieldCategory): FilterFieldDefinition[] {
  return getAllFilterableFields().filter(f => f.category === category);
}

export function getAllFilterableFields(): FilterFieldDefinition[] {
  return [...FILTER_FIELDS, ...readyFactDefinitions()];
}

/**
 * The checks on a filter's definition. `extraConditionCheck` runs on each
 * condition after these and may add one error.
 */
export function validateFilterDefinition(
  filter: FilterConditionGroup | FilterCondition,
  extraConditionCheck?: (condition: FilterCondition) => string | null,
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];

  if ('conditions' in filter) {
    // Validate group
    if (!['AND', 'OR'].includes(filter.operator)) {
      errors.push(`Invalid group operator: ${filter.operator}`);
    }
    if (!Array.isArray(filter.conditions) || filter.conditions.length === 0) {
      errors.push('Group must have at least one condition');
    }

    // Validate nested conditions
    for (const condition of filter.conditions) {
      const nested = validateFilterDefinition(condition as FilterConditionGroup | FilterCondition, extraConditionCheck);
      errors.push(...nested.errors);
    }
  } else if ('field' in filter) {
    // Validate single condition
    const fieldDef = getFieldDefinition(filter.field);
    if (filter.field.startsWith('custom.') && !getCustomFieldKey(filter.field)) {
      errors.push(`Invalid custom field key: ${filter.field}`);
    }
    if (!fieldDef && !filter.field.startsWith('custom.')) {
      errors.push(`Unknown field: ${filter.field}`);
    }
    if (fieldDef && !fieldDef.operators.includes(filter.operator)) {
      errors.push(`Operator ${filter.operator} not valid for field ${filter.field}`);
    }
    if (filter.field === 'software.version') {
      const parsed = softwareVersionValueSchema.safeParse(filter.value);
      if (!parsed.success) {
        errors.push('software.version requires a non-empty name (max 500 characters) and version (max 100 characters)');
      } else if (normalizeSoftwareVersion(parsed.data.version) === null) {
        // A target with no numeric prefix normalises to NULL in SQL and would
        // silently match nothing; refuse it so the rule author sees why.
        errors.push('software.version version must start with a number, for example 10.0.5');
      }
    }
    if (filter.field === 'software.vendor' && typeof filter.value !== 'string') {
      errors.push('software.vendor requires a string');
    }
    if (
      filter.operator === 'matches' &&
      typeof filter.value === 'string' &&
      filter.value.length > MAX_REGEX_PATTERN_LENGTH
    ) {
      errors.push(`Regex pattern too long for field ${filter.field} (max ${MAX_REGEX_PATTERN_LENGTH} characters)`);
    }
    const extra = extraConditionCheck?.(filter);
    if (extra) errors.push(extra);
  } else {
    errors.push('Invalid filter structure');
  }

  return { valid: errors.length === 0, errors };
}
