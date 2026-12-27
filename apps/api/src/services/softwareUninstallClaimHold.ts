/**
 * #8959 W2 (OD-4): an AUTOMATIC software policy uninstall waits out a
 * maintenance window that suppresses automations. A person's removal is never
 * held: a removal run (`source: 'software_inventory'`, with or without a
 * `policyId`), the device-tab uninstall, and a verified manual remediation (the
 * worker stamps the requester on the row) all carry a requester or a different
 * source.
 *
 * Like the `install_patches` hold, this leaves the row `pending` and is asked
 * again on the next claim; it never cancels, because the window will close.
 *
 * This module is the only place that decides "held". Whoever needs the answer
 * outside a claim (a person's removal that replaces a held uninstall, the
 * preview, the row and the drawer, #14841) asks `heldAutomaticUninstalls`,
 * which applies the same rule to the same row.
 */
import { registerTypeHold, type TypeHoldRow } from './commandClaimEligibility';
import { anyAutomationSuppressingWindowOpen, checkDeviceMaintenanceWindow } from './featureConfigResolver';
import { checkDeviceMaintenanceWindows } from './maintenanceWindowBatch';

/** The automatic-policy-uninstall predicate, without the window lookup. */
export function isAutomaticPolicyUninstall(row: Pick<TypeHoldRow, 'type' | 'payload'> & { createdBy?: string | null }): boolean {
  if (row.type !== 'software_uninstall' || row.createdBy != null) return false;
  const payload = row.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  return (payload as Record<string, unknown>).source === 'software_policy';
}

export interface AutomaticUninstallHold {
  /** When the window that holds it ends. */
  endsAt: Date | null;
}

/** The window rule: null when no window holds the device's automatic uninstalls. */
function holdOf(maintenance: Awaited<ReturnType<typeof checkDeviceMaintenanceWindow>>): AutomaticUninstallHold | null {
  return maintenance.active && maintenance.suppressAutomations ? { endsAt: maintenance.windowEndsAt } : null;
}

export async function softwareUninstallClaimHold(row: TypeHoldRow): Promise<boolean> {
  // Decide on the row first: only automatic uninstalls pay for the window read.
  if (!isAutomaticPolicyUninstall(row)) return false;
  return holdOf(await checkDeviceMaintenanceWindow(row.deviceId)) !== null;
}

/**
 * The rows among `rows` (pending commands) that the claim would hold now, by
 * command id, all judged at one point in time. The windows of all the devices
 * are read in batches (`checkDeviceMaintenanceWindows`), never per device. A
 * display passes `maxDevices`: devices past it are left out, so they read as
 * not held. A removal and its preview do not.
 */
export async function heldAutomaticUninstalls(
  rows: readonly TypeHoldRow[],
  opts: { maxDevices?: number } = {},
): Promise<Map<string, AutomaticUninstallHold>> {
  const held = new Map<string, AutomaticUninstallHold>();
  const byDevice = new Map<string, TypeHoldRow[]>();
  for (const row of rows) {
    if (!isAutomaticPolicyUninstall(row)) continue;
    byDevice.set(row.deviceId, [...(byDevice.get(row.deviceId) ?? []), row]);
  }
  if (byDevice.size === 0) return held;

  const now = new Date();
  if (!(await anyAutomationSuppressingWindowOpen(now))) return held;
  const asked = [...byDevice].slice(0, opts.maxDevices);
  const windows = await checkDeviceMaintenanceWindows(asked.map(([deviceId]) => deviceId), now);
  for (const [deviceId, commands] of asked) {
    const window = windows.get(deviceId);
    const hold = window ? holdOf(window) : null;
    if (hold) for (const command of commands) held.set(command.id, hold);
  }
  return held;
}

// Registered at module load. `commandResultHandlers` imports this module, and
// `agentWs` imports that, so the hold is installed at boot on every process
// that can serve a heartbeat claim (the same path as `patchJobFinalizer`).
registerTypeHold('software_uninstall', softwareUninstallClaimHold);
