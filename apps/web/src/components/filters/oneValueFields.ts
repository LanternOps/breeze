import type { FilterFieldDefinition } from '@breeze/shared';
import { fieldBaseKey } from './fieldBaseKey';

// How many values one device has for each field of the device registry
// (`filterFields.ts`). Two choices on a field with one value match nothing under
// "and", so the filter bar reads them as "any of". A device can be in group A
// and in group B: there the two choices are two conditions, and stay so.
// `oneValueFields.test.ts` fails for a registry field that is in neither list.

/** A device has one value, or none. */
export const ONE_VALUE_FIELDS: ReadonlySet<string> = new Set([
  'hostname', 'displayName', 'status', 'agentVersion', 'helperVersion', 'enrolledAt', 'lastSeenAt',
  'deviceRole', 'deviceFunction', 'lastUser', 'isHeadless', 'hostsWorkloads', 'uptimeSeconds',
  'watchdogStatus', 'quarantinedAt', 'networkIsolation.active', 'patches.pending', 'alerts.critical',
  'system.rebootRequired', 'logShippingFailing', 'hasBrokenInstall',
  'osType', 'osVersion', 'osBuild', 'architecture',
  'hardware.manufacturer', 'hardware.model', 'hardware.serialNumber', 'hardware.cpuModel', 'hardware.cpuCores',
  'hardware.ramTotalMb', 'hardware.diskTotalGb', 'hardware.gpuModel', 'hardware.health', 'warranty.status',
  'lastSeenIp', 'metrics.cpuPercent', 'metrics.ramPercent', 'metrics.diskPercent',
  'orgId', 'siteId', 'daysSinceLastSeen', 'daysSinceEnrolled',
]);

/** A device can have several: its groups, its programs, its network adapters, its tags. */
export const SEVERAL_VALUE_FIELDS: ReadonlySet<string> = new Set([
  'groupId',
  'software.installed', 'software.notInstalled', 'software.version', 'software.vendor',
  'network.ipAddress', 'network.publicIp', 'network.macAddress',
  'tags', 'workloadRuntimes',
]);

/**
 * Whether a row has at most one value for `field`. A field under another key
 * follows its base key. A custom field holds one value (no type takes a list),
 * and so does a page's own field, unless its definition says `severalValues`.
 */
export const holdsOneValue = (field: FilterFieldDefinition): boolean => !field.severalValues && !SEVERAL_VALUE_FIELDS.has(fieldBaseKey(field));
