// What an asset row says about SNMP collection and about monitoring as a whole.
// The network asset list filters, sorts and shows by this one rule. The record
// page and Printers use the API's `services/snmpCollectionState.ts`, which has
// no "partial".

import type { NetworkAssetMonitoring, SnmpCollectionState } from '../types/networkAssetList';

/** The last poll failed, also when none ever succeeded. */
const FAILED_STATUSES: ReadonlySet<string> = new Set(['offline', 'warning', 'asset_missing', 'asset_no_site']);

/** The states the "Collection needs attention" tile counts, in the sort order of `SNMP_COLLECTION_STATES`. */
export const SNMP_ATTENTION_STATES: readonly SnmpCollectionState[] = ['failing', 'no_agent', 'no_template', 'partial'];

/** `snmp`: the asset's one enrollment, or null without one. */
export function snmpCollectionState(
  snmp: { isActive: boolean; lastPolledAt: string | Date | null; lastStatus: string | null } | null,
): SnmpCollectionState {
  if (!snmp) return 'not_configured';
  const { isActive, lastPolledAt, lastStatus } = snmp;
  if (!isActive) return 'paused';
  if (lastStatus === 'no_template') return 'no_template';
  if (lastStatus === 'no_agent_in_site') return 'no_agent';
  if (!lastPolledAt && !(lastStatus && FAILED_STATUSES.has(lastStatus))) return 'never_polled';
  if (lastStatus === 'online') return 'collecting';
  // A warning brought no value; without an earlier one there is nothing partial.
  if (lastStatus === 'warning' && lastPolledAt) return 'partial';
  return 'failing';
}

/** `snmpActive` is null without an enrollment. Retired checks are left out of both counts by the caller. */
export function networkAssetMonitoring(i: {
  snmpActive: boolean | null;
  checksTotal: number;
  checksActive: number;
}): NetworkAssetMonitoring {
  if (i.snmpActive === true || i.checksActive > 0) return 'active';
  return i.snmpActive === false || i.checksTotal > 0 ? 'paused' : 'none';
}
