/**
 * Patches an update ring holds forever (#13079).
 *
 * A deferral window is measured from a patch's release date. A Windows Update
 * or Apple patch with none cannot start the window, so the evaluator holds it
 * with no end date (`deferralHold`, `until: null`) until someone approves it by
 * hand. This module counts those patches for one ring.
 *
 * What is counted: DISTINCT patches that are outstanding on at least one of the
 * ring's devices and that the evaluator answers `held_by_deferral` with no end
 * date for there, and the DISTINCT devices they are outstanding on. A patch
 * that is approved, declined, blocked, left to a vendor lane, or simply waiting
 * for manual approval is not held by the window and is not counted.
 *
 * No approval rule lives here. Rows go through `judgeOutstandingPatches`, the
 * gates a patch job applies. SQL only narrows to rows that could be held
 * forever (no effective release date, a source without the first-seen
 * fallback) and folds devices that report a patch identically into one row, so
 * the judging cost follows the number of distinct patches and not of devices.
 *
 * Read-only. Runs in the caller's DB context (RLS), and only over devices in
 * `deviceScope`; the caller has access-checked the ring.
 */
import { and, inArray, isNull, eq, sql, type SQL } from 'drizzle-orm';
import { mergeRingAutoApproveWrite, type RingFeatureUpdates } from '@breeze/shared/validators';
import { db } from '../db';
import { devicePatches, devices, patches, patchSourceEnum, OUTSTANDING_DEVICE_PATCH_STATUSES } from '../db/schema';
import { loadPatchPolicySources, resolvePatchPolicyReference, type PatchRingResolution } from './configPolicyPatching';
import { getVendorLaneDeliveries } from './oemUpdates/laneDelivery';
import { coerceAppRuleList, usesFirstSeenDeferralFallback } from './patchApprovalEvaluator';
import {
  candidateAttributeSelection,
  judgeOutstandingPatches,
  ringEvaluationConfig,
  vendorManagedClassOf,
  type OutstandingPatchRow,
} from './patchEligibility';
import { EFFECTIVE_PATCH_RELEASE_DATE_SQL } from './patchReportedAttributes';

/** Unsaved ring settings to judge with in place of the stored ones. */
export interface RingHeldDraft {
  deferralDays?: number;
  autoApprove?: Parameters<typeof mergeRingAutoApproveWrite>[0];
  categoryRules?: PatchRingResolution['categoryRules'];
  appRules?: unknown[];
  featureUpdates?: RingFeatureUpdates;
}

export interface RingHeldIndefinitely {
  /** Distinct patches held with no end date. */
  patchIds: string[];
  /** Distinct devices with at least one of them outstanding. */
  deviceCount: number;
}

type HeldCandidate = OutstandingPatchRow & { deviceIds: string[] };

/**
 * The rows that could be held forever, one per distinct set of patch
 * attributes. The device ids are one bound array, so a large ring stays under
 * PostgreSQL's bind-parameter limit.
 */
async function loadUndatedCandidates(deviceIds: string[], deviceScope: SQL[]): Promise<HeldCandidate[]> {
  const sources = patchSourceEnum.enumValues.filter((source) => !usesFirstSeenDeferralFallback(source));
  const attributes = { patchId: devicePatches.patchId, ...candidateAttributeSelection() };
  // By position: the attributes are expressions, one with a subquery.
  const groupBy = Object.keys(attributes).map((_, i) => sql.raw(String(i + 1)));
  const rows = await db
    .select({ ...attributes, deviceIds: sql<string[]>`array_agg(${devicePatches.deviceId})` })
    .from(devicePatches)
    .innerJoin(patches, eq(devicePatches.patchId, patches.id))
    .innerJoin(devices, eq(devices.id, devicePatches.deviceId))
    .where(and(
      sql`${devicePatches.deviceId} = ANY(${sql.param([...deviceIds])}::uuid[])`,
      inArray(devicePatches.status, [...OUTSTANDING_DEVICE_PATCH_STATUSES]),
      inArray(patches.source, sources),
      isNull(EFFECTIVE_PATCH_RELEASE_DATE_SQL),
      ...deviceScope,
    ))
    .groupBy(...groupBy);
  // These sources never anchor on first-seen, so it is not read.
  return rows.map((row) => ({ ...row, firstSeenAt: null }));
}

/** A ring's devices by the patch sources their policy covers: policies differ in nothing else, so each set is judged once. */
export async function ringSourceCohorts(
  devicesByPolicy: ReadonlyMap<string, readonly string[]>,
): Promise<Array<{ sources: string[]; devices: Set<string> }>> {
  const sourcesByPolicy = await loadPatchPolicySources([...devicesByPolicy.keys()]);
  const cohorts = new Map<string, { sources: string[]; devices: Set<string> }>();
  for (const [policyId, ids] of devicesByPolicy) {
    const sources = sourcesByPolicy.get(policyId);
    if (!sources) continue;
    const key = [...sources].sort().join(',');
    const cohort = cohorts.get(key) ?? { sources: [...sources], devices: new Set<string>() };
    for (const id of ids) cohort.devices.add(id);
    cohorts.set(key, cohort);
  }
  return [...cohorts.values()];
}

export async function loadRingHeldIndefinitely(args: {
  ring: { id: string; partnerId: string; deferralDays: number };
  /** The ring's devices by the config policy that links them (`resolveRingDevicesByPolicy`). */
  devicesByPolicy: ReadonlyMap<string, readonly string[]>;
  /** The caller's device predicates (`resolveOutstandingDeviceScope`); null = sees no devices. */
  deviceScope: SQL[] | null;
  draft?: RingHeldDraft;
}): Promise<RingHeldIndefinitely> {
  const { ring, devicesByPolicy, deviceScope, draft = {} } = args;
  const none: RingHeldIndefinitely = { patchIds: [], deviceCount: 0 };
  const deviceIds = [...devicesByPolicy.values()].flat();
  if (deviceIds.length === 0 || !deviceScope) return none;

  const stored = await resolvePatchPolicyReference(ring.partnerId, ring.id);
  // A disabled ring denies everything as an invalid reference: nothing waits on a window.
  if (!stored.valid) return none;

  const candidates = await loadUndatedCandidates(deviceIds, deviceScope);
  if (candidates.length === 0) return none;

  const resolution = {
    ...stored,
    ...(draft.autoApprove ? { autoApprove: mergeRingAutoApproveWrite(draft.autoApprove, stored.autoApprove) } : {}),
    ...(draft.categoryRules ? { categoryRules: draft.categoryRules } : {}),
    ...(draft.appRules ? { appRules: coerceAppRuleList(draft.appRules, `[ringHeldIndefinitely] ring ${ring.id}:`) ?? [] } : {}),
    ...(draft.featureUpdates ? { featureUpdates: draft.featureUpdates } : {}),
  };

  const cohorts = await ringSourceCohorts(devicesByPolicy);

  const heldPatches = new Set<string>();
  const heldDevices = new Set<string>();
  for (const { sources, devices: cohortDevices } of cohorts) {
    const rows = candidates.flatMap((candidate): HeldCandidate[] => {
      const ids = candidate.deviceIds.filter((id) => cohortDevices.has(id));
      if (ids.length === 0) return [];
      // A vendor lane is a property of the device, so such a row is judged per device.
      if (vendorManagedClassOf(candidate)) return ids.map((id) => ({ ...candidate, deviceIds: [id] }));
      return [{ ...candidate, deviceIds: ids }];
    });
    if (rows.length === 0) continue;

    const config = {
      ...ringEvaluationConfig(resolution, sources),
      deferralDays: draft.deferralDays ?? ring.deferralDays,
      ringPartnerId: ring.partnerId,
    };
    const verdict = await judgeOutstandingPatches(rows, {
      partnerId: ring.partnerId,
      config,
      logLabel: null,
      // Holds are kept for winget packages, which anchor on first-seen and are never among these rows.
      loadHeldVersions: async () => new Map(),
      loadVendorLaneDelivery: async (laneRows) => {
        const deliveries = await getVendorLaneDeliveries(laneRows.map((row) => row.deviceIds[0]!));
        return (row) => deliveries.get(row.deviceIds[0]!) ?? { lane: null, classes: new Set() };
      },
    });
    for (const { row, reason, holdUntil } of verdict.ineligible) {
      if (reason !== 'held_by_deferral' || holdUntil) continue;
      heldPatches.add(row.patchId);
      for (const id of row.deviceIds) heldDevices.add(id);
    }
  }

  return { patchIds: [...heldPatches], deviceCount: heldDevices.size };
}
