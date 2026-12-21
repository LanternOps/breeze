/**
 * Bulk patch install (feature #13852 W6a2): install the approved pending
 * patches on up to `PATCH_INSTALL_MAX_DEVICES` devices at once, through the
 * patch job mechanism, for "select all matching" on the patch compliance list.
 *
 * Per device, the request applies the device install's own rule
 * (`POST /devices/:id/patches/install`): the caller can reach the device's
 * organization and site; the patch is pending on THIS device; a per-user
 * (`scope = 'user'`) row is never installed by the agent; and the latest manual
 * decision of the device partner, in any ring, is an approval
 * (`readManualInstallApprovedPatchIds`). A device with nothing left is skipped
 * with its reason and joins no job.
 *
 * The rest join ONE patch job per organization, in the shape the assistant's
 * install already uses (`patches.patchIds`, no configuration policy):
 *   - `patches.patchIds` is the union of that organization's approved pending
 *     patches. One organization has one partner, so the approval rule is the
 *     same for every device of the job; the executor installs on each device
 *     only what is outstanding on that device.
 *   - the executor then judges each device under its live patch policy and
 *     update ring (`jobs/patchJobExecutor.ts`, a job that names its patches),
 *     builds its restore point, and the delivery re-check
 *     (`installPatchesRevalidation.ts`) re-judges the patches and the
 *     requester's `devices:execute` before the agent receives the command. A
 *     maintenance window that suppresses patching holds the command at claim
 *     time, as for every `install_patches` command.
 *   - `targets.deployment.rebootPolicy` is `never`: like the device install,
 *     the bulk install queues the install and never a reboot.
 *   - `createdBy` is the caller, the requester the delivery re-check reads.
 *
 * The final per-device result of each install is on the job
 * (`GET /patches/jobs/:id`).
 */
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { devicePatches, organizations, patchApprovals, patchJobs } from '../db/schema';
import { readManualInstallApprovedPatchIds } from './patchManualDecisions';

export type BulkInstallSkipReason = 'notFound' | 'siteDenied' | 'decommissioned' | 'noApprovedPatches';

export interface BulkInstallDevice {
  id: string;
  orgId: string;
  status: string;
}

export type BulkInstallVerdict =
  | { deviceId: string; outcome: 'skipped'; reason: BulkInstallSkipReason }
  | { deviceId: string; outcome: 'install'; orgId: string; patchIds: string[] };

export interface BulkInstallOrgPlan {
  orgId: string;
  deviceIds: string[];
  /** The union of the organization's approved pending patches, sorted. */
  patchIds: string[];
}

export interface BulkInstallPlan {
  verdicts: BulkInstallVerdict[];
  jobs: BulkInstallOrgPlan[];
}

/**
 * The plan for devices the caller can reach. Two reads plus one approval read
 * per partner, whatever the number of devices.
 */
export async function planBulkPatchInstall(reachable: readonly BulkInstallDevice[]): Promise<BulkInstallPlan> {
  const verdicts: BulkInstallVerdict[] = [];
  const live = reachable.filter((device) => {
    if (device.status !== 'decommissioned') return true;
    verdicts.push({ deviceId: device.id, outcome: 'skipped', reason: 'decommissioned' });
    return false;
  });
  if (live.length === 0) return { verdicts, jobs: [] };

  // The device install binds to the device's own `pending` rows, and the agent
  // never installs a per-user row (#10249); a NULL scope is machine-wide.
  const pendingRows = await db
    .select({ deviceId: devicePatches.deviceId, patchId: devicePatches.patchId, scope: devicePatches.scope })
    .from(devicePatches)
    .where(and(
      inArray(devicePatches.deviceId, live.map((device) => device.id)),
      eq(devicePatches.status, 'pending'),
    ));
  const pendingByDevice = new Map<string, Set<string>>();
  for (const row of pendingRows) {
    if (row.scope === 'user') continue;
    const set = pendingByDevice.get(row.deviceId) ?? new Set<string>();
    set.add(row.patchId);
    pendingByDevice.set(row.deviceId, set);
  }

  const orgIds = [...new Set(live.map((device) => device.orgId))];
  const orgRows = await db
    .select({ id: organizations.id, partnerId: organizations.partnerId })
    .from(organizations)
    .where(inArray(organizations.id, orgIds));
  const partnerByOrg = new Map(orgRows.map((row) => [row.id, row.partnerId]));

  // One approval read per partner, over that partner's devices' pending patches.
  // An organization without a partner approves nothing (the device install's
  // fail-safe).
  const patchIdsByPartner = new Map<string, Set<string>>();
  for (const device of live) {
    const partnerId = partnerByOrg.get(device.orgId);
    if (!partnerId) continue;
    const set = patchIdsByPartner.get(partnerId) ?? new Set<string>();
    for (const patchId of pendingByDevice.get(device.id) ?? []) set.add(patchId);
    patchIdsByPartner.set(partnerId, set);
  }
  const approvedByPartner = new Map<string, Set<string>>();
  for (const [partnerId, patchIds] of patchIdsByPartner) {
    approvedByPartner.set(partnerId, await readManualInstallApprovedPatchIds(partnerId, [...patchIds]));
  }

  const byOrg = new Map<string, { deviceIds: string[]; patchIds: Set<string> }>();
  for (const device of live) {
    const partnerId = partnerByOrg.get(device.orgId);
    const approved = partnerId ? approvedByPartner.get(partnerId) : undefined;
    const patchIds = [...(pendingByDevice.get(device.id) ?? [])].filter((id) => approved?.has(id)).sort();
    if (patchIds.length === 0) {
      verdicts.push({ deviceId: device.id, outcome: 'skipped', reason: 'noApprovedPatches' });
      continue;
    }
    verdicts.push({ deviceId: device.id, outcome: 'install', orgId: device.orgId, patchIds });
    const group = byOrg.get(device.orgId) ?? { deviceIds: [], patchIds: new Set<string>() };
    group.deviceIds.push(device.id);
    for (const id of patchIds) group.patchIds.add(id);
    byOrg.set(device.orgId, group);
  }

  const jobs = [...byOrg].map(([orgId, group]) => ({ orgId, deviceIds: group.deviceIds, patchIds: [...group.patchIds].sort() }));
  return { verdicts, jobs };
}

/**
 * Whether {@link planBulkPatchInstall} would install anything on the device, as
 * one SQL condition, for counts that must name the devices the install then
 * takes: the "all matching" Install count (`deviceListQuery/targets.ts`) and the
 * patch projection's `installable`, which gates Install on ticked rows (#14586).
 *
 * The same rule, read the same way:
 *   - the device is not decommissioned;
 *   - a `pending` row of the device, under the caller's row security, whatever
 *     organization the row names (the plan does not pin it either);
 *   - not a per-user row (`scope = 'user'`); a NULL scope is machine-wide;
 *   - the latest approved-or-rejected decision of the partner of the device's
 *     organization, in any ring, is an approval (`resolveLatestManualDecisions`
 *     with `'any'`): latest by `updated_at` to the millisecond, as the plan reads
 *     it into a JavaScript Date, and a tie is the decline. No partner, nothing.
 *
 * It reads `patch_approvals` under the caller's row security, where the plan
 * uses `readOwnPartnerAxisRows`. Both see the same rows for a partner,
 * organization or system caller, whose context sees its own partner's
 * approvals (`ambientContextSeesOwnPartnerRows`). A context with no partner
 * would read none and count nothing, never more. The parity with the plan is
 * proved on real Postgres (`patchBulkActions.integration.test.ts`).
 */
export function bulkInstallableDeviceSql(device: { id: SQL; orgId: SQL; status: SQL }): SQL {
  return sql`(${device.status} IS DISTINCT FROM 'decommissioned' AND EXISTS (SELECT 1 FROM ${devicePatches} install_dp
    WHERE install_dp.device_id = ${device.id} AND install_dp.status = 'pending'
      AND install_dp.scope IS DISTINCT FROM 'user'
      AND (SELECT install_pa.status FROM ${patchApprovals} install_pa
            WHERE install_pa.partner_id = (SELECT install_o.partner_id FROM ${organizations} install_o WHERE install_o.id = ${device.orgId})
              AND install_pa.patch_id = install_dp.patch_id
              AND install_pa.status IN ('approved', 'rejected')
            ORDER BY date_trunc('milliseconds', install_pa.updated_at) DESC, (install_pa.status = 'rejected') DESC
            LIMIT 1) = 'approved'))`;
}

/** Writes one `scheduled` patch job per organization plan; returns the job ids in plan order. */
export async function insertBulkPatchInstallJobs(
  jobs: readonly BulkInstallOrgPlan[],
  createdBy: string,
  now: Date = new Date(),
): Promise<string[]> {
  const ids: string[] = [];
  for (const job of jobs) {
    const [row] = await db
      .insert(patchJobs)
      .values({
        orgId: job.orgId,
        name: `Bulk patch install - ${now.toISOString()}`,
        patches: { patchIds: job.patchIds },
        targets: { deviceIds: job.deviceIds, deployment: { rebootPolicy: 'never' } },
        status: 'scheduled',
        scheduledAt: now,
        devicesTotal: job.deviceIds.length,
        devicesPending: job.deviceIds.length,
        createdBy,
      })
      .returning({ id: patchJobs.id });
    if (!row) throw new Error('Failed to create the bulk patch install job');
    ids.push(row.id);
  }
  return ids;
}
