/**
 * Delivery-time authority re-derivation for device actions and software
 * installs.
 *
 * Reboot and its cancel, shutdown, safe-mode and forced reboot, session lock, incident containment,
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
 * (softwareUninstallRevalidation.ts). An install is also asked whether its
 * deployment was cancelled (softwareInstallRevalidation.ts). A CIS fix also
 * runs on its approval, so its approver is checked after its requester.
 */
import { and, eq } from 'drizzle-orm';
import { cisRemediationActions } from '../db/schema';
import { PG_UUID_REGEX } from '../utils/uuid';
import {
  auditClaimCancels,
  registerCommandRevalidation,
  resolveRequesterActive,
  type CommandRevalidationReader,
  type CommandRevalidationResult,
  type CommandRevalidationRow,
  type ClaimCancelReason,
} from './commandClaimEligibility';
import { PERMISSIONS } from './permissions';
import { revalidateRequesterPermission } from './scriptCommandRevalidation';
import { cancelledDeploymentRefusal } from './softwareInstallRevalidation';

export const DEVICE_ACTION_REVALIDATED_TYPES: readonly string[] = [
  'reboot',
  // #12848: the cancel-restart route queues it on devices:execute.
  'cancel_reboot',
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
  // #15470: a CIS fix waits for its device for days. It is requested on
  // devices:execute by the CIS routes and the assistant's tool, and approved on it.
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

/** Cancelled first: it is why nothing is sent, whoever asked for the install. */
export async function revalidateSoftwareInstall(
  reader: CommandRevalidationReader,
  row: CommandRevalidationRow,
): Promise<CommandRevalidationResult> {
  return await cancelledDeploymentRefusal(reader, row) ?? await revalidateDeviceActionAuthority(reader, row);
}

/**
 * A CIS fix: the requester as above, then the same check for the approver of
 * the action the command belongs to. An action that is not on this command, or
 * has no approver, is refused like an approver who no longer qualifies.
 *
 * Reads on the claim's own connection only. The agent's organization context
 * reads the action (same organization) but not a partner technician's user or
 * membership row, so the approver is resolved through the same two SECURITY
 * DEFINER resolvers as a requester: one says whether they are active, the other
 * what they hold. A failed read throws, and the claim holds the row.
 */
export async function revalidateCisRemediation(
  reader: CommandRevalidationReader,
  row: CommandRevalidationRow,
): Promise<ClaimCancelReason | null> {
  const requesterRefusal = await revalidateDeviceActionAuthority(reader, row);
  if (requesterRefusal) return requesterRefusal;

  const actionId = (row.payload as { actionId?: unknown } | null)?.actionId;
  if (typeof actionId !== 'string' || !PG_UUID_REGEX.test(actionId)) return 'approver_not_authorized';
  const [action] = await reader
    .select({ approvedBy: cisRemediationActions.approvedBy, orgId: cisRemediationActions.orgId })
    .from(cisRemediationActions)
    .where(and(
      eq(cisRemediationActions.id, actionId),
      eq(cisRemediationActions.commandId, row.id),
      eq(cisRemediationActions.deviceId, row.deviceId),
    ))
    .limit(1);
  if (!action?.approvedBy) return 'approver_not_authorized';
  // The same person: the claim checked that they are active, and the rest is above.
  if (action.approvedBy === row.createdBy) return null;

  if (!(await resolveRequesterActive(reader, action.approvedBy, action.orgId))) return 'approver_not_authorized';
  const refusal = await revalidateRequesterPermission(
    reader, { ...row, createdBy: action.approvedBy }, PERMISSIONS.DEVICES_EXECUTE,
  );
  return refusal && 'approver_not_authorized';
}

/** Types whose authority is more than their requester's. */
const OWN_REVALIDATION: Readonly<Record<string, typeof revalidateSoftwareUninstall>> = {
  software_install: revalidateSoftwareInstall,
  software_uninstall: revalidateSoftwareUninstall,
  apply_cis_remediation: revalidateCisRemediation,
};

for (const type of DEVICE_ACTION_REVALIDATED_TYPES) {
  registerCommandRevalidation(type, OWN_REVALIDATION[type] ?? revalidateDeviceActionAuthority);
}
// Every claim-time cancel of these types is audited and names its reason on
// the deployment result or automation action it owned.
auditClaimCancels(DEVICE_ACTION_REVALIDATED_TYPES);
