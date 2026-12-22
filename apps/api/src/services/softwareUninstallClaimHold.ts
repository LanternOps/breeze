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

/** The automatic-policy-uninstall predicate, without the window lookup. */
function isAutomaticPolicyUninstall(row: TypeHoldRow): boolean {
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
 * command id. Each device is read once, in order, all at one point in time.
 *
 * A display passes `maxDevices` and `budgetMs`: devices past either are left
 * out, so they read as not held. A removal passes neither.
 */
export async function heldAutomaticUninstalls(
  rows: readonly TypeHoldRow[],
  opts: { maxDevices?: number; budgetMs?: number; clock?: () => number } = {},
): Promise<Map<string, AutomaticUninstallHold>> {
  const held = new Map<string, AutomaticUninstallHold>();
  const byDevice = new Map<string, TypeHoldRow[]>();
  for (const row of rows) {
    if (!isAutomaticPolicyUninstall(row)) continue;
    byDevice.set(row.deviceId, [...(byDevice.get(row.deviceId) ?? []), row]);
  }
  if (byDevice.size === 0) return held;

  const clock = opts.clock ?? Date.now;
  const started = clock();
  const now = new Date();
  if (!(await anyAutomationSuppressingWindowOpen(now))) return held;
  // Sequential on purpose: these share the caller's connection.
  for (const [deviceId, commands] of [...byDevice].slice(0, opts.maxDevices)) {
    if (opts.budgetMs !== undefined && clock() - started >= opts.budgetMs) break;
    const hold = holdOf(await checkDeviceMaintenanceWindow(deviceId, now));
    if (hold) for (const command of commands) held.set(command.id, hold);
  }
  return held;
}

// Registered at module load. `commandResultHandlers` imports this module, and
// `agentWs` imports that, so the hold is installed at boot on every process
// that can serve a heartbeat claim (the same path as `patchJobFinalizer`).
registerTypeHold('software_uninstall', softwareUninstallClaimHold);
