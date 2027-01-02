import type { MonitorKind } from '@breeze/shared';

/**
 * Which pass decides whether a monitor kind's alert is still true.
 *
 *   - `device_sweep`: the per-minute, per-device sweep (`processEvaluateAll` in
 *     `jobs/alertWorker.ts`), which takes only `online` devices. While the
 *     device is offline nothing collects new evidence for the alert.
 *   - `offline_transition`: raised when the device goes offline
 *     (`services/offlineAlertEffects.ts`). The device being away is what the
 *     alert says, so it is current exactly while the device is offline. The
 *     sweep still evaluates the kind, which records the recovery on return.
 *   - `network_check`: the per-org sweep (#6353), probed from elsewhere and
 *     evaluated whether or not the alert device is online.
 *   - `disk_runway`: the nightly pass over stored forecasts (#13090), also
 *     evaluated for offline devices.
 *   - `device_sweep_and_offline`: the per-device sweep while the device is
 *     online, and its own sweep while it is not (#13899), for the devices and the
 *     check named by `OFFLINE_BACKUP_DEVICE_ROLE` and `OFFLINE_BACKUP_CHECK`. The
 *     evidence is the server's own job history, which ages without the device.
 *
 * Two readers share this table, so they cannot disagree about a kind: the
 * evaluator's rule selection (`ruleDisposition` in `alertService.ts`) and the
 * stale-alert predicate (`alertStaleness.ts`, #13532). It is a full `Record`:
 * a new monitor kind does not compile until it is placed here.
 */
export type MonitorEvaluationPass = 'device_sweep' | 'offline_transition' | 'network_check' | 'disk_runway' | 'device_sweep_and_offline';

export const MONITOR_EVALUATION_PASS: Record<MonitorKind, MonitorEvaluationPass> = {
  cpu: 'device_sweep',
  memory: 'device_sweep',
  disk: 'device_sweep',
  offline: 'offline_transition',
  event_log: 'device_sweep',
  patch_compliance: 'device_sweep',
  service: 'device_sweep',
  process: 'device_sweep',
  process_resource: 'device_sweep',
  cert_expiry: 'device_sweep',
  bandwidth: 'device_sweep',
  disk_io: 'device_sweep',
  network_errors: 'device_sweep',
  antivirus: 'device_sweep',
  software_presence: 'device_sweep',
  backup_continuity: 'device_sweep_and_offline',
  script: 'device_sweep',
  network_check: 'network_check',
  // A composite with an `offline` child is the exception; the stale predicate
  // reads the children, because the kind alone cannot tell.
  composite: 'device_sweep',
  hardware_health: 'device_sweep',
  time_sync: 'device_sweep',
  container_image_currency: 'device_sweep',
  disk_runway: 'disk_runway',
};

/** The offline sweep takes servers only: a laptop that is off for a weekend is no missed backup. */
export const OFFLINE_BACKUP_DEVICE_ROLE = 'server';
/** And only the age check: a run that an offline device missed is stored as failed, which would open a second alert. */
export const OFFLINE_BACKUP_CHECK = 'no_successful_backup';

/** The per-device sweep leaves this kind to its own pass (it only counts it as evaluated). */
export function hasOwnEvaluationPass(kind: MonitorKind | null | undefined): boolean {
  if (!kind) return false;
  const pass = MONITOR_EVALUATION_PASS[kind];
  return pass === 'network_check' || pass === 'disk_runway';
}

/**
 * Kinds only the online-device sweep evaluates: their alerts go stale while the device is
 * offline. So do those of `backup_continuity` that its offline sweep leaves out (alertStaleness.ts).
 */
export const STALE_WHILE_OFFLINE_MONITOR_KINDS = (Object.keys(MONITOR_EVALUATION_PASS) as MonitorKind[])
  .filter((kind) => MONITOR_EVALUATION_PASS[kind] === 'device_sweep');
