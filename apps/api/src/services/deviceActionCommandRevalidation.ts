/**
 * Delivery-time authority re-derivation for device actions and software
 * installs.
 *
 * Reboot, shutdown, safe-mode and forced reboot, session lock, incident containment,
 * software install, uninstall and update, service restart and CIS fixes are queued on
 * `devices:execute` (the device command, force-reboot, device software,
 * software deployment, software policy, CIS and remediation routes, and the AI
 * tools' permission map). Such a row can wait for an offline device, and a scheduled
 * software deployment writes its rows under its creator when it fires. At
 * claim the requester-active check alone accepted a requester who had since
 * lost `devices:execute`, the device's org or its site. This registers the same
 * live re-check scripts have (scriptCommandRevalidation.ts), with
 * `devices:execute` as the grant. An automation's install carries the
 * automation's creator as requester, so it is re-checked the same way. A row
 * with no requester (the maintenance reboot sweep, a policy-owned or
 * configuration-policy automation install) is left alone, except an automatic
 * software policy uninstall: its authority is the policy, which is asked again
 * (softwareUninstallRevalidation.ts).
 */
import {
  auditClaimCancels,
  registerCommandRevalidation,
  type CommandRevalidationReader,
  type CommandRevalidationResult,
  type CommandRevalidationRow,
  type ClaimCancelReason,
} from './commandClaimEligibility';
import { PERMISSIONS } from './permissions';
import { revalidateRequesterPermission } from './scriptCommandRevalidation';

export const DEVICE_ACTION_REVALIDATED_TYPES: readonly string[] = [
  'reboot',
  'shutdown',
  'reboot_safe_mode',
  'force_reboot',
  // #14375: lock a device's signed-in session, queued on devices:execute.
  'lock',
  'execute_containment',
  'software_install',
  // The device software tab and the assistant's device software tool queue
  // these on devices:execute, as does a manual software policy remediation
  // (uninstall); an automatic remediation's uninstall has no requester.
  'software_uninstall',
  'software_update',
  // Fleet remediation's other command, also queued on devices:execute by the
  // system-tools route, the fix-memory built-in action and the assistant's
  // service tool. A service monitor's restart runs on the agent's own watch
  // and queues nothing here.
  'restart_service',
  // #14129: the broken-install Repair route queues repair_package and the
  // Re-check route verify_packages, both on devices:execute. A sweep-queued
  // verify_packages has no requester and is left alone.
  'repair_package',
  'verify_packages',
  // #15470: a CIS fix waits for its device for days. Its requester (the CIS
  // routes and the assistant's tool, all on devices:execute) is checked here;
  // its approver is checked when jobs/cisJobs.ts dispatches it.
  'apply_cis_remediation',
];

export async function revalidateDeviceActionAuthority(
  reader: CommandRevalidationReader,
  row: CommandRevalidationRow,
): Promise<ClaimCancelReason | null> {
  return revalidateRequesterPermission(reader, row, PERMISSIONS.DEVICES_EXECUTE);
}

export async function revalidateSoftwareUninstall(
  reader: CommandRevalidationReader,
  row: CommandRevalidationRow,
): Promise<CommandRevalidationResult> {
  if (row.createdBy != null) return revalidateDeviceActionAuthority(reader, row);
  // DYNAMIC, as in installPatchesRevalidation: this module is on the claim
  // module's load path and the policy resolver must not be.
  const { automaticUninstallRefusal } = await import('./softwareUninstallRevalidation');
  return automaticUninstallRefusal(reader, row);
}

for (const type of DEVICE_ACTION_REVALIDATED_TYPES) {
  registerCommandRevalidation(type, type === 'software_uninstall' ? revalidateSoftwareUninstall : revalidateDeviceActionAuthority);
}
// Every claim-time cancel of these types is audited and names its reason on
// the deployment result or automation action it owned.
auditClaimCancels(DEVICE_ACTION_REVALIDATED_TYPES);
