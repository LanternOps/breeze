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
 */
import { registerTypeHold, type TypeHoldRow } from './commandClaimEligibility';
import { checkDeviceMaintenanceWindow } from './featureConfigResolver';

/** The automatic-policy-uninstall predicate, without the window lookup. */
function isAutomaticPolicyUninstall(row: TypeHoldRow): boolean {
  if (row.type !== 'software_uninstall' || row.createdBy != null) return false;
  const payload = row.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  return (payload as Record<string, unknown>).source === 'software_policy';
}

export async function softwareUninstallClaimHold(row: TypeHoldRow): Promise<boolean> {
  // Decide on the row first: only automatic uninstalls pay for the window read.
  if (!isAutomaticPolicyUninstall(row)) return false;
  const maintenance = await checkDeviceMaintenanceWindow(row.deviceId);
  return maintenance.active && maintenance.suppressAutomations;
}

// Registered at module load. `commandResultHandlers` imports this module, and
// `agentWs` imports that, so the hold is installed at boot on every process
// that can serve a heartbeat claim (the same path as `patchJobFinalizer`).
registerTypeHold('software_uninstall', softwareUninstallClaimHold);
