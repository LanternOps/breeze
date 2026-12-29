/**
 * Minimum agent versions for command payload shapes that an older agent would
 * mishandle silently.
 *
 * `notify_user_messaging` (#8293 W1): an agent below this ignores the
 * endpoint-message keys of a `notify_user` payload, shows a transient toast and
 * reports success. The send route never queues to such an agent; it marks the
 * device `failed:agent_unsupported` instead. The value lives in
 * `@breeze/shared` so the web compose dialog's capability column reads the
 * same gate.
 *
 * `retract_message` (#8742 W2): a W1-era agent has no retract handler, so the
 * retract route refuses it (`agent_unsupported`) rather than queueing a
 * command that would only fail as an unknown type.
 */
import {
  ENDPOINT_CHAT_MIN_AGENT_VERSION,
  ENDPOINT_MESSAGE_RETRACT_MIN_AGENT_VERSION,
  ENDPOINT_MESSAGING_MIN_AGENT_VERSION,
  agentSupportsEndpointMessageRetract,
  agentSupportsEndpointMessaging,
  OEM_UPDATE_MIN_AGENT_VERSION,
  OEM_UPDATE_RELEASE_MIN_AGENT_VERSION,
  OEM_OBSERVE_MIN_AGENT_VERSION,
  GUARDED_COMMAND_TYPES,
  LOCK_MIN_AGENT_VERSION,
  semverCompare,
} from '@breeze/shared';

/**
 * Learned networks (#12369 E7): the first agent release with the guarded discovery scan handler.
 * `999.0.0` is a placeholder no agent reaches, so nothing can be sent guarded until W03c sets the
 * real release. Kept in this file so that change is one line.
 */
export const GUARDED_DISCOVERY_MIN_AGENT_VERSION = '999.0.0';

/**
 * The agent release that a restore of a quarantined file needs: it puts the
 * file back in the folder it came from, under its own name, with its mode and
 * owner (agent/internal/security/quarantine.go). Equal to the release that
 * carries this restore.
 */
export const THREAT_RESTORE_MIN_AGENT_VERSION = '0.134.0';

/**
 * Learned networks (#12369 E7): the first agent release with the guarded SNMP poll and network
 * checks. A placeholder like the one above. The checks have their own value because they ship in
 * a later release than the scan.
 */
export const GUARDED_PROBES_MIN_AGENT_VERSION = '999.0.0';

export const COMMAND_MIN_AGENT_VERSION: Readonly<Record<string, string>> = Object.freeze({
  notify_user_messaging: ENDPOINT_MESSAGING_MIN_AGENT_VERSION,
  retract_message: ENDPOINT_MESSAGE_RETRACT_MIN_AGENT_VERSION,
  // Endpoint live chat (#8743 W03): chat_open / chat_message / chat_close.
  chat: ENDPOINT_CHAT_MIN_AGENT_VERSION,
  // Vendor updates (#11065): checked fail-closed by the dispatch seam
  // (services/oemUpdates/dispatch.ts, agentSupportsOemUpdates) before queueing.
  oem_update_run: OEM_UPDATE_MIN_AGENT_VERSION,
  oem_update_release: OEM_UPDATE_RELEASE_MIN_AGENT_VERSION,
  oem_observe: OEM_OBSERVE_MIN_AGENT_VERSION,
  // Learned networks (#12369 E7). Computed key: this file names no discovery command literal
  // (services/learnedNetworks/scanCommand.contract.test.ts).
  [GUARDED_COMMAND_TYPES.network_discovery]: GUARDED_DISCOVERY_MIN_AGENT_VERSION,
  snmp_poll_guarded: GUARDED_PROBES_MIN_AGENT_VERSION,
  network_ping_guarded: GUARDED_PROBES_MIN_AGENT_VERSION,
  network_tcp_check_guarded: GUARDED_PROBES_MIN_AGENT_VERSION,
  network_http_check_guarded: GUARDED_PROBES_MIN_AGENT_VERSION,
  network_dns_check_guarded: GUARDED_PROBES_MIN_AGENT_VERSION,
  // #14375: an older agent runs lock from its service, which can report
  // success without locking. Read by admission and, on the device's current
  // agent version, again at delivery (services/deviceLock.ts lockRefusal /
  // lockDeliveryCancel, applied in partitionClaimable).
  lock: LOCK_MIN_AGENT_VERSION,
  // Read before a restore is queued and again when it is delivered
  // (services/threatActions.ts).
  security_threat_restore: THREAT_RESTORE_MIN_AGENT_VERSION,
});

/** Fails closed: null, unparseable and older versions are all false. */
export function agentSupportsMessaging(agentVersion: string | null | undefined): boolean {
  return agentSupportsEndpointMessaging(agentVersion);
}

/** Fails closed, like agentSupportsMessaging. */
export function agentSupportsRetract(agentVersion: string | null | undefined): boolean {
  return agentSupportsEndpointMessageRetract(agentVersion);
}

/**
 * Fails closed: null, blank, unparseable and older versions are all false; a prerelease of the
 * minimum counts. Same rule as the endpoint-messaging gates in `@breeze/shared`.
 */
export function agentSupportsGuardedCommand(
  commandType: keyof typeof GUARDED_COMMAND_TYPES,
  agentVersion: string | null | undefined,
): boolean {
  const min = COMMAND_MIN_AGENT_VERSION[GUARDED_COMMAND_TYPES[commandType]];
  if (!min) return false;
  if (typeof agentVersion !== 'string' || agentVersion.trim() === '') return false;
  const cmp = semverCompare(agentVersion.trim(), min);
  return cmp !== null && cmp >= 0;
}
