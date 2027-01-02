/**
 * Judges the pending patches of devices against their update ring's rules and
 * deadline (#15191). Read-only; the worker stores the result (store.ts).
 *
 * No approval rule lives here. Rows go through `judgeOutstandingPatches`, the gates
 * a patch job applies, so a patch counts as expected exactly when a job may install
 * it. Devices are judged per winning patch policy, so the policy, its ring, the
 * decisions, the version holds and the vendor lanes are read once for all of them.
 *
 * Runs in the caller's DB context, which must see the devices' partner rows: the
 * worker's system context.
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { PatchIneligibleReason } from '@breeze/shared';
import { db } from '../../db';
import {
  devicePatches, devices, organizations, patches,
  OUTSTANDING_DEVICE_PATCH_STATUSES, type PatchComplianceExceptions,
} from '../../db/schema';
import { resolvePatchPolicyWinnersForDevices } from '../featureConfigResolver';
import { getVendorLaneDeliveries } from '../oemUpdates/laneDelivery';
import {
  buildAllowedPatchSources,
  buildCategoryRuleMap,
  deferralDaysFor,
  isThirdPartyPatchSource,
  parseRingAutoApprove,
  THIRD_PARTY_PATCH_SOURCES,
} from '../patchApprovalEvaluator';
import {
  candidateAttributeSelection, judgeOutstandingPatches, refuseForeignRing, resolvePolicyPatchEvaluation,
} from '../patchEligibility';
import { loadHeldVersions } from '../patchHolds/resolver';
import { endedDeferrals, selectManualDecisionRows } from '../patchManualDecisions';
import { OS_PATCH_SOURCE_BY_OS_TYPE } from './scannedGroups';

const DAY_MS = 86_400_000;
/** Every device is judged again after this long, for the changes that mark no row. */
export const PATCH_COMPLIANCE_MAX_AGE_MS = DAY_MS;

/**
 * What a pending patch that no job may install counts as. A new reason does not
 * compile until it is placed here.
 *
 * - `awaiting`: nobody approved or declined it yet.
 * - `exception`: the rules, a person or the device keep it out for now.
 * - `ignored`: never the answer for a row judged here. Rows that are not pending or
 *   are superseded are not read, and a device without a usable ring is not judged.
 */
export const PATCH_REASON_COUNTS_AS: Record<PatchIneligibleReason, 'awaiting' | 'exception' | 'ignored'> = {
  awaiting_manual_approval: 'awaiting',
  explicitly_declined: 'exception',
  deferred_by_decision: 'exception',
  held_by_deferral: 'exception',
  held_version: 'exception',
  blocked_by_source: 'exception',
  blocked_by_category: 'exception',
  blocked_by_app_rule: 'exception',
  blocked_by_feature_update_policy: 'exception',
  managed_by_vendor_updates: 'exception',
  unsupported_user_scope: 'exception',
  awaiting_device_report: 'exception',
  not_outstanding: 'ignored',
  superseded: 'ignored',
  device_not_in_org: 'ignored',
  no_ring_resolved: 'ignored',
  ring_reference_invalid: 'ignored',
};

export interface PatchGroupResult {
  covered: boolean;
  expected: number;
  dueAt: Date | null;
  awaiting: number;
}

export interface DevicePatchComplianceResult {
  deviceId: string;
  /** The organization the device was in when it was judged. */
  orgId: string;
  /** Null = no usable ring: the device is not measured. */
  ringId: string | null;
  os: PatchGroupResult;
  thirdParty: PatchGroupResult;
  exceptions: PatchComplianceExceptions;
  nextEvaluationAt: Date;
}

/** Devices that one patch policy wins for, in one partner. */
export interface PatchComplianceCohort {
  configPolicyId: string | null;
  partnerId: string | null;
  devices: Array<{ id: string; orgId: string; osType: string }>;
}

/**
 * When an expected patch is due: start + deferral + deadline.
 *
 * It starts on the release date, or when the device first had it pending. An update
 * that was installed and came back starts when it came back, or it would be overdue
 * at once. A release date in the future is not one: some catalogs send 9999-12-31, and
 * Postgres takes no date past it. After a deferral that a person made, the deadline counts from its end if
 * that is later. No deadline = due when the deferral ends.
 */
export function patchDueAt(patch: {
  releaseDate: string | null;
  pendingSince: Date;
  cameBack: boolean;
  deferralDays: number;
  deadlineDays: number | null;
  personDeferralEnd: Date | undefined;
  now: Date;
}): Date {
  const released = patch.releaseDate && !patch.cameBack ? new Date(patch.releaseDate).getTime() : NaN;
  // A day of slack: the date has no time zone.
  const start = released <= patch.now.getTime() + DAY_MS ? released : patch.pendingSince.getTime();
  const holdEnd = start + Math.max(0, patch.deferralDays) * DAY_MS;
  const deadline = Math.max(0, patch.deadlineDays ?? 0) * DAY_MS;
  return new Date(Math.max(holdEnd, patch.personDeferralEnd?.getTime() ?? holdEnd) + deadline);
}

/** The devices by the patch policy that wins for each. A device that no longer exists is left out. */
export async function groupDevicesByPatchPolicy(deviceIds: readonly string[]): Promise<PatchComplianceCohort[]> {
  if (deviceIds.length === 0) return [];
  const rows = await db
    .select({ id: devices.id, orgId: devices.orgId, osType: devices.osType, partnerId: organizations.partnerId })
    .from(devices)
    .innerJoin(organizations, eq(organizations.id, devices.orgId))
    .where(inArray(devices.id, [...deviceIds]));
  const winners = await resolvePatchPolicyWinnersForDevices(rows.map((row) => row.id));
  const cohorts = new Map<string, PatchComplianceCohort>();
  for (const { partnerId, ...device } of rows) {
    const configPolicyId = winners.get(device.id)?.configPolicyId ?? null;
    const key = `${partnerId}:${configPolicyId}`;
    const cohort = cohorts.get(key) ?? { configPolicyId, partnerId, devices: [] };
    cohort.devices.push(device);
    cohorts.set(key, cohort);
  }
  return [...cohorts.values()];
}

/** The rows a job could install, but for superseded ones: the update that replaces them counts instead. */
async function loadPendingPatches(deviceIds: string[]) {
  return db
    .select({
      deviceId: devicePatches.deviceId,
      patchId: devicePatches.patchId,
      ...candidateAttributeSelection(),
      firstSeenAt: devicePatches.createdAt,
      pendingSince: devicePatches.pendingSince,
      // In SQL: a JS date has no microseconds to tell the two apart.
      cameBack: sql<boolean>`COALESCE(${devicePatches.pendingSince} > ${devicePatches.createdAt}, false)`,
    })
    .from(devicePatches)
    .innerJoin(patches, eq(patches.id, devicePatches.patchId))
    .innerJoin(devices, and(eq(devices.id, devicePatches.deviceId), eq(devices.orgId, devicePatches.orgId)))
    .where(and(
      sql`${devicePatches.deviceId} = ANY(${sql.param(deviceIds)}::uuid[])`,
      inArray(devicePatches.status, [...OUTSTANDING_DEVICE_PATCH_STATUSES]),
      isNull(patches.supersededBy),
    ));
}

export async function evaluatePatchComplianceCohort(
  cohort: PatchComplianceCohort,
  now: Date = new Date(),
): Promise<DevicePatchComplianceResult[]> {
  const { partnerId } = cohort;
  const evaluation = await resolvePolicyPatchEvaluation(cohort.configPolicyId, `patch policy ${cohort.configPolicyId}`);
  const config = partnerId ? refuseForeignRing(evaluation.config, partnerId) : evaluation.config;
  const ringId = partnerId && !config.ringReferenceInvalid ? config.ringId : null;

  const allowed = buildAllowedPatchSources(config.sources);
  const covers = (sources: readonly (string | undefined)[]) =>
    ringId !== null && sources.some((source) => source !== undefined && (!allowed || allowed.has(source)));
  const group = (covered: boolean): PatchGroupResult => ({ covered, expected: 0, dueAt: null, awaiting: 0 });

  const results = new Map(cohort.devices.map((device): [string, DevicePatchComplianceResult] => [device.id, {
    deviceId: device.id,
    orgId: device.orgId,
    ringId,
    os: group(covers([OS_PATCH_SOURCE_BY_OS_TYPE[device.osType]])),
    thirdParty: group(covers(THIRD_PARTY_PATCH_SOURCES)),
    exceptions: { os: {}, third_party: {} },
    nextEvaluationAt: new Date(now.getTime() + PATCH_COMPLIANCE_MAX_AGE_MS),
  }]));
  // Without rules there is nothing to measure against.
  if (!partnerId || ringId === null) return [...results.values()];

  const pending = await loadPendingPatches(cohort.devices.map((device) => device.id));
  type Row = (typeof pending)[number];
  const resultOf = (row: Row) => results.get(row.deviceId)!;
  const groupOf = (row: Row) => (isThirdPartyPatchSource(row.source) ? 'third_party' : 'os');
  const count = (row: Row, reason: PatchIneligibleReason) => {
    const as = PATCH_REASON_COUNTS_AS[reason];
    const result = resultOf(row);
    const name = groupOf(row);
    if (as === 'awaiting') (name === 'os' ? result.os : result.thirdParty).awaiting += 1;
    else if (as === 'exception') result.exceptions[name][reason] = (result.exceptions[name][reason] ?? 0) + 1;
  };

  // As in `evaluatePatchInstallEligibility`: no rule or approval can admit a per-user install.
  const judged = pending.filter((row) => row.scope !== 'user');
  for (const row of pending) if (row.scope === 'user') count(row, 'unsupported_user_scope');
  if (judged.length === 0) return [...results.values()];

  const verdict = await judgeOutstandingPatches(judged, {
    partnerId,
    config,
    logLabel: null,
    // Holds belong to the partner: any organization of the cohort names it.
    loadHeldVersions: (keys, includeAutomatic) => loadHeldVersions(cohort.devices[0]!.orgId, keys, { includeAutomatic }),
    loadVendorLaneDelivery: async (rows) => {
      const deliveries = await getVendorLaneDeliveries(rows.map((row) => row.deviceId));
      return (row) => deliveries.get(row.deviceId) ?? { lane: null, classes: new Set() };
    },
  });

  for (const { row, reason, holdUntil } of verdict.ineligible) {
    count(row, reason);
    // A hold that ends changes the answer at a known time.
    const ends = holdUntil ? new Date(holdUntil) : null;
    const result = resultOf(row);
    if (ends && ends > now && ends < result.nextEvaluationAt) result.nextEvaluationAt = ends;
  }

  if (verdict.eligible.length === 0) return [...results.values()];
  const categoryRules = buildCategoryRuleMap(config.categoryRules);
  const autoApprove = parseRingAutoApprove(config.autoApprove, `ring ${ringId}`);
  const deferrals = endedDeferrals(
    await selectManualDecisionRows(partnerId, [...new Set(verdict.eligible.map(({ row }) => row.patchId))]),
    ringId,
    now,
  );
  for (const { row } of verdict.eligible) {
    const result = resultOf(row);
    const target = groupOf(row) === 'os' ? result.os : result.thirdParty;
    const dueAt = patchDueAt({
      releaseDate: row.releaseDate,
      pendingSince: row.pendingSince ?? row.firstSeenAt,
      cameBack: row.cameBack,
      deferralDays: deferralDaysFor(row, config, categoryRules, autoApprove),
      deadlineDays: evaluation.deadlineDays,
      personDeferralEnd: deferrals.get(row.patchId),
      now,
    });
    target.expected += 1;
    if (!target.dueAt || dueAt < target.dueAt) target.dueAt = dueAt;
  }
  return [...results.values()];
}
