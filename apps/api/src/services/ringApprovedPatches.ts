/**
 * Patches an update ring approves by its own rules, for the ring's patch list.
 *
 * Nobody decides these patches one by one: the ring's rules approve them when a
 * patch job runs, and no approval row is written. The list showed them as
 * "Pending" with a Review button although they install by themselves.
 *
 * No approval rule lives here. Rows go through `judgeOutstandingPatches`, the
 * gates a patch job applies. A patch counts as approved by the ring only when
 * those gates approve it on every device of the ring that still needs it, in the
 * caller's scope: a patch some devices still wait for (its window runs, a
 * version hold, another category) stays pending. Three things are not votes:
 * a device that has the patch (its report carries no severity and no release
 * date, so the rules could not judge it), a policy that does not cover the
 * patch's source, and a per-user install, which the agent never installs. Who delivers a driver (a vendor lane) is not
 * a question of approval either.
 *
 * Read-only, in the caller's DB context (RLS); the caller has access-checked
 * the ring.
 */
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { OUTSTANDING_DEVICE_PATCH_STATUSES, devicePatches, devices, patches } from '../db/schema';
import { resolvePatchPolicyReference } from './configPolicyPatching';
import { loadHeldVersions } from './patchHolds/resolver';
import {
  candidateAttributeSelection,
  judgeOutstandingPatches,
  ringEvaluationConfig,
  type OutstandingPatchRow,
} from './patchEligibility';
import { ringSourceCohorts } from './ringHeldIndefinitely';

type RingRow = OutstandingPatchRow & { deviceIds: string[]; orgId: string };

/** One row per distinct set of patch attributes, so the judging cost follows the patches and not the devices. */
async function loadRingRows(patchIds: string[], deviceIds: string[], deviceScope: SQL[]): Promise<RingRow[]> {
  const attributes = { patchId: devicePatches.patchId, ...candidateAttributeSelection() };
  // By position: the attributes are expressions, one with a subquery.
  const groupBy = Object.keys(attributes).map((_, i) => sql.raw(String(i + 1)));
  return db
    .select({
      ...attributes,
      deviceIds: sql<string[]>`array_agg(${devicePatches.deviceId})`,
      // The youngest report: a window measured from first-seen is over for all of them when it is over for that one.
      firstSeenAt: sql<Date>`max(${devicePatches.createdAt})`.mapWith(devicePatches.createdAt),
      // Version holds are the partner's; any of the ring's organizations answers for all of them.
      orgId: sql<string>`min(${devicePatches.orgId}::text)`,
    })
    .from(devicePatches)
    .innerJoin(patches, eq(devicePatches.patchId, patches.id))
    .innerJoin(devices, eq(devices.id, devicePatches.deviceId))
    .where(and(
      sql`${devicePatches.patchId} = ANY(${sql.param([...patchIds])}::uuid[])`,
      sql`${devicePatches.deviceId} = ANY(${sql.param([...deviceIds])}::uuid[])`,
      inArray(devicePatches.status, [...OUTSTANDING_DEVICE_PATCH_STATUSES]),
      sql`${devicePatches.scope} IS DISTINCT FROM 'user'`,
      ...deviceScope,
    ))
    .groupBy(...groupBy);
}

export async function loadRingApprovedPatchIds(args: {
  ring: { id: string; partnerId: string; deferralDays: number };
  /** The patches to judge: the ones of a page nobody decided. */
  patchIds: string[];
  /** The ring's devices by the config policy that links them (`resolveRingDevicesByPolicy`). */
  devicesByPolicy: ReadonlyMap<string, readonly string[]>;
  /** The caller's device predicates (`resolveOutstandingDeviceScope`); null = sees no devices. */
  deviceScope: SQL[] | null;
}): Promise<Set<string>> {
  const { ring, patchIds, devicesByPolicy, deviceScope } = args;
  const deviceIds = [...devicesByPolicy.values()].flat();
  if (patchIds.length === 0 || deviceIds.length === 0 || !deviceScope) return new Set();

  const resolution = await resolvePatchPolicyReference(ring.partnerId, ring.id);
  // A disabled ring approves nothing.
  if (!resolution.valid) return new Set();

  const rows = await loadRingRows(patchIds, deviceIds, deviceScope);
  if (rows.length === 0) return new Set();

  const approved = new Set<string>();
  const waiting = new Set<string>();
  for (const { sources, devices: cohort } of await ringSourceCohorts(devicesByPolicy)) {
    const cohortRows = rows.filter((row) => row.deviceIds.some((id) => cohort.has(id)));
    if (cohortRows.length === 0) continue;
    const verdict = await judgeOutstandingPatches(cohortRows, {
      partnerId: ring.partnerId,
      config: { ...ringEvaluationConfig(resolution, sources), deferralDays: ring.deferralDays, ringPartnerId: ring.partnerId },
      logLabel: null,
      loadHeldVersions: (keys, includeAutomatic) => loadHeldVersions(cohortRows[0]!.orgId, keys, { includeAutomatic }),
      loadVendorLaneDelivery: async () => () => ({ lane: null, classes: new Set() }),
    });
    for (const { row, approvalReason } of verdict.eligible) {
      (approvalReason === 'manual' ? waiting : approved).add(row.patchId);
    }
    for (const { row, reason } of verdict.ineligible) {
      if (reason !== 'blocked_by_source') waiting.add(row.patchId);
    }
  }
  for (const id of waiting) approved.delete(id);
  return approved;
}
