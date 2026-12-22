/**
 * Why the device Backup and Verification tabs cannot start work on a device
 * right now (#13805).
 *
 * - `offline`: the agent is not connected (`offline`, or `decommissioned`,
 *   which never reconnects). Only this case may say "Device is offline".
 * - `not_online`: any other status that is not `online`, such as `updating`
 *   or `maintenance`. The agent may well be connected and even mid-backup, so
 *   calling it offline is false. The API still refuses to start a backup or a
 *   verification unless the status is `online` (`Device is <status>`, 409),
 *   so the actions stay disabled, with a reason that names the real rule.
 * - `null`: online, or a status the tab was not given.
 */
export type DeviceStartBlock = 'offline' | 'not_online';

const AGENT_NOT_CONNECTED = new Set(['offline', 'decommissioned']);

export function deviceStartBlock(status: string | null | undefined): DeviceStartBlock | null {
  if (status == null || status === 'online') return null;
  return AGENT_NOT_CONNECTED.has(status) ? 'offline' : 'not_online';
}
