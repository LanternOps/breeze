/**
 * Patch install eligibility — the ONE database-facing gate for "may this
 * patch go on this device right now" (AI patch agent W02, #5748).
 *
 * Three entry points, one decision:
 *
 *  - `evaluatePatchInstallEligibility` — the core. Takes an
 *    `ApprovalEvaluationConfig` the CALLER already holds (the job executor's
 *    frozen snapshot, or the live one resolved below) and issues the same
 *    three reads `resolveApprovedPatchesForDevice` has always issued: org →
 *    partner, outstanding `device_patches ⋈ patches` pinned to the org, the
 *    partner's manual approvals. Every candidate ends in `eligible` or in
 *    `ineligible` WITH a reason.
 *  - `resolveApprovedPatchesForDevice` — the job executor's entry point
 *    (`jobs/patchJobExecutor.ts`), a thin adapter that keeps its exact
 *    `ApprovedPatch[]` shape and ordering. Without a requested patch list,
 *    superseded patches are NOT excluded here (parity with the pre-extraction
 *    evaluator; recorded as a follow-up). With one (an AI-initiated install
 *    job), the caller narrows to those patches and excludes superseded ones.
 *  - `resolvePatchInstallEligibility` — the LIVE composition the AI path
 *    (`aiAgents/patchPlan.ts`) and the release-time effect digest
 *    (`actionIntents/effectDigest.ts` `manage_patches:install`) share: device
 *    ∈ org → the device's CURRENT effective patch policy and ring → the core,
 *    with superseded patches excluded. What the approver saw and what the
 *    release re-checks are, by construction, the same function.
 *
 * Read-only. This module never writes.
 *
 * PRECONDITION for the live path: the caller's DB context can SELECT the
 * device-org partner's `patch_policies` / `patch_approvals` rows — the bare
 * reads below rely on it. A system context can (the run finalizer,
 * `createActionIntent`'s transaction, the release worker); so can, since
 * #7647, any context whose own partner is that partner, via those tables'
 * own-partner SELECT branch (the device Patches tab, through
 * `readOwnPartnerAxisRows`). Anything else reads zero rows, silently.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { DevicePatchEffectiveApproval, PatchIneligibleReason } from '@breeze/shared';
import { DEFAULT_RING_FEATURE_UPDATES, featureUpdateGate } from '@breeze/shared/validators';
import { db } from '../db';
import {
  devicePatches, devices, organizations, patches, patchPolicies,
  OUTSTANDING_DEVICE_PATCH_STATUSES,
} from '../db/schema';
import { loadPolicyLocalPatchConfig, type PatchRingResolution } from './configPolicyPatching';
import { resolvePatchConfigPolicyForDevice } from './featureConfigResolver';
import { getVendorLaneDelivery, type VendorLaneDelivery, type VendorManagedClass } from './oemUpdates/laneDelivery';
import { captureException } from './sentry';
import { loadHeldVersions } from './patchHolds/resolver';
import { holdOriginOf, type HeldVersionIndex } from './patchHolds/match';
import { leftOutReasonOf } from './patchDecisionLeftOut';
import { patchProviderKey, type ProviderKey } from './patchOutcomes/providerKey';
import { resolveLatestManualDecisions, selectManualDecisionRows } from './patchManualDecisions';
import { EFFECTIVE_PATCH_CATEGORY_SQL, EFFECTIVE_PATCH_SEVERITY_SQL } from './patchSeverityOverlay';
import {
  EFFECTIVE_PATCH_PACKAGE_ID_SQL,
  EFFECTIVE_PATCH_RELEASE_DATE_SQL,
  EFFECTIVE_PATCH_REQUIRES_REBOOT_SQL,
  EFFECTIVE_PATCH_TITLE_SQL,
  PATCH_TITLE_REPORTED_SQL,
  EFFECTIVE_PATCH_VERSION_SQL,
} from './patchReportedAttributes';
import {
  buildAllowedPatchSources,
  buildAppRuleMap,
  buildCategoryRuleMap,
  canonicalizePatchCategory,
  decidePatchApproval,
  evaluateAppRuleSets,
  heldVersionVerdict,
  isCategoryAllowed,
  isThirdPartyPatchSource,
  parseRingAutoApprove,
  type ApprovalEvaluationConfig,
  type ApprovalReason,
  type ApprovedPatch,
  type CategoryRule,
} from './patchApprovalEvaluator';

export type { PatchIneligibleReason };

export interface PatchEligibleEntry {
  patchId: string;
  devicePatchId: string;
  externalId: string;
  title: string;
  category: string | null;
  severity: string | null;
  requiresReboot: boolean;
  approvalReason: ApprovalReason;
}

export interface PatchIneligibleEntry {
  patchId: string;
  reason: PatchIneligibleReason;
  /**
   * For `held_by_deferral`: ISO time the deferral window ends,
   * or null when the patch cannot prove its age (#7625). For
   * `deferred_by_decision`: the date chosen, or null without one. And for
   * `held_version`: when the hold expires, or null when it lasts until
   * released (#14133).
   */
  holdUntil?: string | null;
  /** For `held_version`: why the version is held, and who holds it (#14627). */
  hold?: DevicePatchEffectiveApproval['hold'];
}

export interface PatchInstallEligibility {
  eligible: PatchEligibleEntry[];
  ineligible: PatchIneligibleEntry[];
  /** The ring the decision was made against, after the cross-partner guard. */
  ringId: string | null;
  /** ISO — when this verdict was computed. */
  resolvedAt: string;
}

// Built lazily, not at module scope: effectDigest.ts imports this module, so
// every unit suite that mocks '../db/schema' without this export would
// otherwise fail at import time.
const isOutstanding = (status: string): boolean => (OUTSTANDING_DEVICE_PATCH_STATUSES as readonly string[]).includes(status);

/**
 * The update class a vendor lane could own this patch under, or null when it stays
 * with Windows Update whatever a lane does (spec 4.6). Goes by what this device says
 * the update is, so a NULL from an older agent is never left to a lane. Nor is an
 * update no lane owns: a Surface run leaves an Intel driver to Windows Update, and a
 * printer driver is not in a PC vendor's catalog. A security classification beats
 * the type: such an update is not the lane's to withhold.
 */
export function vendorManagedClassOf(patch: {
  source: string;
  category: string | null;
  reportedUpdateType: string | null;
  reportedUpdateOwner: string | null;
}): VendorManagedClass | null {
  if (patch.source !== 'microsoft' || !patch.reportedUpdateOwner) return null;
  if (patch.reportedUpdateType !== 'driver' && patch.reportedUpdateType !== 'firmware') return null;
  if (patch.category && canonicalizePatchCategory(patch.category) === 'security') return null;
  return patch.reportedUpdateType;
}

/**
 * The patch attributes the gates below read, for the `device_patches ⋈ patches`
 * row in scope. Everything the judgement needs except who the row belongs to
 * and when it was first seen, so a fleet-wide reader (ringHeldIndefinitely.ts)
 * can group identical rows by exactly these values.
 */
export function candidateAttributeSelection() {
  return {
    externalId: patches.externalId,
    // THIS device's own title unless the curated catalog names the row
    // (patchReportedAttributes.ts). The feature-update policy reads it.
    title: EFFECTIVE_PATCH_TITLE_SQL,
    // Whether that title is this device's own (or curated), not the shared one.
    titleReported: PATCH_TITLE_REPORTED_SQL,
    // Effective values: the shared, trusted classification when known, else
    // THIS device's own reported severity/category (device_patches is
    // already scoped to deviceId+orgId in the WHERE below, so this can
    // never pull in another tenant's report) — see patchSeverityOverlay.ts.
    category: EFFECTIVE_PATCH_CATEGORY_SQL,
    severity: EFFECTIVE_PATCH_SEVERITY_SQL,
    // THIS device's own release date: the anchor of its deferral window.
    releaseDate: EFFECTIVE_PATCH_RELEASE_DATE_SQL,
    source: patches.source,
    // THIS device's own package id, for app-rule matching.
    packageId: EFFECTIVE_PATCH_PACKAGE_ID_SQL,
    supersededBy: patches.supersededBy,
    // Pins use THIS device's observed version, so another tenant's agent cannot move the global version out from under a pin.
    version: EFFECTIVE_PATCH_VERSION_SQL,
    // THIS device's own reported version and nothing else (no shared-row
    // fallback): what a version hold is judged on (#14133). NULL = unknown.
    offeredVersion: devicePatches.availableVersion,
    // 'machine' | 'user' | NULL (#2727). A 'user' row is detection-only.
    scope: devicePatches.scope,
    // This device's own report (#11073), never the shared row's.
    reportedUpdateType: devicePatches.reportedUpdateType,
    reportedUpdateOwner: devicePatches.reportedUpdateOwner,
  };
}

/** One outstanding patch row as the gates read it. */
export interface OutstandingPatchRow {
  patchId: string;
  source: string;
  externalId: string;
  title: string;
  titleReported: boolean;
  category: string | null;
  severity: string | null;
  releaseDate: string | null;
  packageId: string | null;
  supersededBy: string | null;
  version: string | null;
  offeredVersion: string | null;
  firstSeenAt: Date | string | null;
  scope: string | null;
  reportedUpdateType: string | null;
  reportedUpdateOwner: string | null;
}

export interface OutstandingPatchVerdict<R> {
  eligible: Array<{ row: R; approvalReason: ApprovalReason }>;
  /** `holdUntil` as on {@link PatchIneligibleEntry}. */
  ineligible: Array<{ row: R; reason: PatchIneligibleReason; holdUntil?: string | null; hold?: PatchIneligibleEntry['hold'] }>;
}

/**
 * Every gate between "outstanding" and "a job may install it", over rows the
 * caller already read: ring reference, policy sources, category lists,
 * feature-update policy, app rules, version holds, vendor lane, manual
 * decisions, then `decidePatchApproval`.
 *
 * Shared by the per-device core below and by the fleet-wide count of patches a
 * ring holds forever (ringHeldIndefinitely.ts), so the count cannot drift from
 * what a job does. `config` is after the cross-partner ring guard.
 */
export async function judgeOutstandingPatches<R extends OutstandingPatchRow>(
  rows: R[],
  ctx: {
    partnerId: string;
    config: ApprovalEvaluationConfig;
    /** Prefix of the log lines; null logs nothing per patch. */
    logLabel: string | null;
    loadHeldVersions: (keys: ProviderKey[], includeAutomatic: boolean) => Promise<HeldVersionIndex>;
    /** Called once, with the rows a vendor lane could own; answers for each of them. */
    loadVendorLaneDelivery: (rows: R[]) => Promise<(row: R) => VendorLaneDelivery>;
  },
): Promise<OutstandingPatchVerdict<R>> {
  const { partnerId, config: ringConfig, logLabel } = ctx;
  const eligible: OutstandingPatchVerdict<R>['eligible'] = [];
  const ineligible: OutstandingPatchVerdict<R>['ineligible'] = [];
  const deny = (row: R, reason: PatchIneligibleReason) => { ineligible.push({ row, reason }); };
  const warn = (message: string) => { if (logLabel !== null) console.warn(`[PatchApproval] ${logLabel}: ${message}`); };

  // An unresolvable ring reference fails closed (#8186): the ring owns the
  // app rules, so evaluating as "no ring" could install an app the ring
  // blocks. The scheduler already refuses these policies.
  if (ringConfig.ringReferenceInvalid) {
    for (const p of rows) deny(p, 'ring_reference_invalid');
    return { eligible, ineligible };
  }

  // Apply policy-level source filtering ('os' vs 'third_party' etc.).
  const allowedSources = buildAllowedPatchSources(ringConfig.sources);
  const candidatePatches = allowedSources
    ? rows.filter((p) => {
      if (allowedSources.has(p.source)) return true;
      deny(p, 'blocked_by_source');
      return false;
    })
    : rows;

  if (candidatePatches.length === 0) {
    warn(
      `all ${rows.length} pending patches excluded by policy sources [${(ringConfig.sources ?? []).join(', ')}]`
    );
    return { eligible, ineligible };
  }

  // Ring category include/exclude filtering (#2117). These stored ring arrays
  // previously had no approval-path consumer, so excluding a category did
  // nothing. Like source and app-rule filtering they only narrow the candidate
  // set — so, consistently with those gates, they also override an explicit
  // manual approval (an excluded category is never installed). A row whose
  // device has not reported a category passes neither list until it does.
  const hasCategoryFilter =
    (ringConfig.categories?.length ?? 0) > 0 || (ringConfig.excludeCategories?.length ?? 0) > 0;
  const categoryFiltered = hasCategoryFilter
    ? candidatePatches.filter((p) => {
      if (isCategoryAllowed(p.category, ringConfig.categories, ringConfig.excludeCategories)) {
        return true;
      }
      warn(
        `patch ${p.patchId} (category=${p.category ?? 'null'}) excluded by ring category filter (include=[${(ringConfig.categories ?? []).join(', ')}] exclude=[${(ringConfig.excludeCategories ?? []).join(', ')}])`
      );
      deny(p, 'blocked_by_category');
      return false;
    })
    : candidatePatches;

  if (categoryFiltered.length === 0) return { eligible, ineligible };

  // Windows feature releases ("Windows 11, version 25H2") follow the ring's
  // feature-update policy: block (default, and what an absent value means),
  // allow, or pin to one release. Like the source/category/app-rule gates it
  // only narrows the candidate set and therefore overrides a manual approval —
  // a blocked or off-pin release is never installed. Non-feature patches pass.
  // A Windows Update row with no category of its own and a release title
  // counts as a feature release here until its device reports a category. A
  // Windows Update row with no title of its own and no category of its own
  // (or the `feature` category) has only the shared title, which decides
  // nothing: under block or pin it is not scheduled until its device's next
  // scan. It stays a candidate so a
  // decline or a missing approval keeps its own reason; one that would
  // otherwise be scheduled is denied as awaiting_device_report below. The
  // shared helper (featureUpdateGate) holds the rule.
  const featurePolicy = ringConfig.featureUpdates ?? DEFAULT_RING_FEATURE_UPDATES;
  const awaitingFeatureReport = new Set<R>();
  const featureFiltered = categoryFiltered.filter((p) => {
    const verdict = featureUpdateGate(featurePolicy, p);
    if (verdict === 'pass') return true;
    if (verdict === 'awaiting_device_report') {
      awaitingFeatureReport.add(p);
      return true;
    }
    const policyLabel = featurePolicy.mode === 'pin'
      ? `pin ${featurePolicy.product} ${featurePolicy.targetVersion}`
      : featurePolicy.mode;
    warn(
      `feature update ${p.patchId} ("${p.title}") excluded by ring feature-update policy (${policyLabel})`
    );
    deny(p, 'blocked_by_feature_update_policy');
    return false;
  });

  if (featureFiltered.length === 0) return { eligible, ineligible };

  // App rules filter before manual approvals are loaded — a block/pin
  // overrides even an explicit manual approval in the job flow; manual
  // per-device installs bypass this evaluator entirely. The live path fills
  // only `ringAppRules` (#8186); `apps` arrives only from job snapshots and
  // is still enforced, with the stricter verdict winning.
  const appRuleMaps = [buildAppRuleMap(ringConfig.ringAppRules), buildAppRuleMap(ringConfig.apps)]
    .filter((m) => m.size > 0);
  const appRuleFiltered = appRuleMaps.length > 0
    ? featureFiltered.filter((p) => {
      if (!p.packageId && isThirdPartyPatchSource(p.source)) {
        // Deliberate allow-with-warn: holding every unidentified third-party
        // patch because one unrelated app is pinned/blocked would be
        // disproportionate.
        warn(
          `patch ${p.patchId} (${p.source}) cannot be matched against app rules — missing packageId`
        );
        return true;
      }
      const verdict = evaluateAppRuleSets(p, appRuleMaps);
      if (verdict !== 'allowed') {
        warn(
          `patch ${p.patchId} (${p.source}/${p.packageId ?? '?'} v${p.version ?? '?'}) excluded by app rule (${verdict})`
        );
        deny(p, 'blocked_by_app_rule');
        return false;
      }
      return true;
    })
    : featureFiltered;

  if (appRuleFiltered.length === 0) return { eligible, ineligible };

  // Version holds (#14133, spec §8.4.1-2): a version held for the partner is
  // not installed, whatever approves it. Judged on THIS device's own offered
  // version, so two devices offered different versions of one package are
  // judged apart, and another tenant's report never decides. One resolver read
  // for every winget candidate (manual holds always; automatic ones when the
  // ring follows them). Only a device with such a candidate pays for it, and a
  // failed read throws as the reads above do.
  const heldKeys = appRuleFiltered.flatMap((p) => {
    const key = patchProviderKey({ source: p.source, externalId: p.externalId });
    return key ? [key] : [];
  });
  const heldIndex = heldKeys.length > 0
    ? await ctx.loadHeldVersions(heldKeys, ringConfig.holdFailingVersions !== false)
    : null;
  const unheld = heldIndex
    ? appRuleFiltered.filter((p) => {
      const { hold } = heldVersionVerdict({ source: p.source, externalId: p.externalId, version: p.offeredVersion }, heldIndex);
      if (!hold) return true;
      warn(
        `patch ${p.patchId} (${p.externalId} v${p.offeredVersion ?? '?'}) excluded by a version hold (${hold.origin}, ${hold.reasonCode})`
      );
      ineligible.push({
        row: p,
        reason: 'held_version',
        holdUntil: hold.expiresAt ? hold.expiresAt.toISOString() : null,
        hold: { reasonCode: hold.reasonCode, origin: holdOriginOf(hold) },
      });
      return false;
    })
    : appRuleFiltered;

  if (unheld.length === 0) return { eligible, ineligible };

  // One owner per update class (spec 4.6): a driver or firmware update a vendor lane
  // is really delivering here is left to it. Read now and never frozen in a job's
  // snapshot, so a lane that goes Overdue hands the class back on the next job. Like
  // the gates above it only narrows, so it also beats a manual approval; a tech's
  // install on the device (routes/devices/patches.ts) bypasses this evaluator. Only
  // a device with such a candidate pays for the read, and a failed read throws as
  // the reads above do, rather than guessing either way.
  const laneCandidates = unheld.filter((p) => vendorManagedClassOf(p) !== null);
  const deliveryFor = laneCandidates.length > 0 ? await ctx.loadVendorLaneDelivery(laneCandidates) : null;
  const finalCandidates = unheld.filter((p) => {
    const vendorClass = vendorManagedClassOf(p);
    const delivery = vendorClass && deliveryFor ? deliveryFor(p) : null;
    if (!delivery?.lane || !vendorClass || !delivery.classes.has(vendorClass) || p.reportedUpdateOwner !== delivery.lane) {
      return true;
    }
    warn(`patch ${p.patchId} (${vendorClass}) left to the ${delivery.lane} vendor lane`);
    deny(p, 'managed_by_vendor_updates');
    return false;
  });

  if (finalCandidates.length === 0) return { eligible, ineligible };

  // 2. Load manual approvals for this partner (optionally scoped to ring).
  //    partner-wide (ring_id NULL) AND ring-specific rows are both returned.
  const patchIds = [...new Set(finalCandidates.map((p) => p.patchId))];
  const manualApprovals = await selectManualDecisionRows(partnerId, patchIds);

  // A decline ('rejected') is a TERMINAL deny (#9369) — it must beat ring
  // auto-approve, which never sees it otherwise. Latest decision wins among
  // this ring's rows and partner-wide (null ringId) rows; see
  // patchManualDecisions.ts.
  const now = new Date();
  const { approved: manualApprovalSet, declined: declinedSet, deferred } =
    resolveLatestManualDecisions(manualApprovals, { ringId: ringConfig.ringId }, now);

  // 3. Build category rules index
  const categoryRuleMap = buildCategoryRuleMap(ringConfig.categoryRules);

  // 4. Parse ring-level auto-approve config (#1317): enabled + severities +
  //    deferral. Backward-compatible with the legacy boolean / no-deferral shapes.
  const ringAutoApprove = parseRingAutoApprove(
    ringConfig.autoApprove,
    ringConfig.ringId ? `ring ${ringConfig.ringId}` : undefined
  );

  for (const patch of finalCandidates) {
    const decision = decidePatchApproval(patch, ringConfig, manualApprovalSet, categoryRuleMap, ringAutoApprove, now, declinedSet, { quiet: logLabel === null, deferred });
    if ('approved' in decision && awaitingFeatureReport.has(patch)) {
      warn(
        `patch ${patch.patchId} has no title from this device to say which release it is; the ring feature-update policy (${featurePolicy.mode}) leaves it out until its next scan`
      );
      deny(patch, 'awaiting_device_report');
    } else if ('approved' in decision) {
      eligible.push({ row: patch, approvalReason: decision.approved });
    } else if (decision.denied === 'held_by_deferral' || decision.denied === 'deferred_by_decision') {
      ineligible.push({
        row: patch,
        reason: decision.denied,
        holdUntil: decision.holdUntil ? decision.holdUntil.toISOString() : null,
      });
    } else {
      deny(patch, decision.denied);
    }
  }

  return { eligible, ineligible };
}

/** The config with another partner's ring turned into an invalid reference; otherwise as given. */
export function refuseForeignRing(config: ApprovalEvaluationConfig, partnerId: string): ApprovalEvaluationConfig {
  if (!config.ringId || !config.ringPartnerId || config.ringPartnerId === partnerId) return config;
  return { ...config, ringId: null, ringAppRules: [], ringReferenceInvalid: true };
}

/** The core: config injected, three reads, a reason for every exclusion. */
export async function evaluatePatchInstallEligibility(args: {
  deviceId: string;
  orgId: string;
  config: ApprovalEvaluationConfig;
  /** Undefined = every outstanding patch on the device. */
  patchIds?: string[];
  /** The AI path passes true; the job executor keeps its historical behaviour. */
  excludeSuperseded?: boolean;
}): Promise<PatchInstallEligibility> {
  const { deviceId, orgId } = args;
  const requested = args.patchIds ? [...new Set(args.patchIds)] : null;
  const resolvedAt = new Date().toISOString();
  const eligible: PatchEligibleEntry[] = [];
  const ineligible: PatchIneligibleEntry[] = [];
  const deny = (patchId: string, reason: PatchIneligibleReason) => { ineligible.push({ patchId, reason }); };

  // Resolve the device-org's partner. Approvals are partner-scoped; an org
  // without a partner cannot have approvals — and cannot have a ring either.
  const [orgRow] = await db
    .select({ partnerId: organizations.partnerId })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  const partnerId = orgRow?.partnerId ?? null;
  if (!partnerId) {
    for (const id of requested ?? []) deny(id, 'not_outstanding');
    return { eligible, ineligible, ringId: null, resolvedAt };
  }

  // Cross-partner ring guard: a config policy could reference a ring owned by
  // a different partner (featurePolicyId is an unconstrained uuid). If the
  // ring's partner != this device-org's partner, it is an invalid reference
  // and fails closed like any other (#8186): the ring owns the app rules, so
  // treating it as "no ring" could let a manual approval install a blocked app.
  const ringConfig = refuseForeignRing(args.config, partnerId);

  // 1. The device's device_patches rows joined with patch details, pinned to
  //    the ORG (the tenant boundary — a device id alone is not one). With a
  //    requested id list every listed row is read regardless of status so a
  //    non-outstanding one can be named as such; without one only outstanding
  //    rows are read. 'missing' is a stale tombstone (see
  //    OUTSTANDING_DEVICE_PATCH_STATUSES); automation must never install it.
  const rows = await db
    .select({
      devicePatchId: devicePatches.id,
      patchId: devicePatches.patchId,
      status: devicePatches.status,
      ...candidateAttributeSelection(),
      // THIS device's own report of whether the update needs a restart; the
      // shared value only for a row it has not reported since the per-device
      // column existed (patchReportedAttributes.ts). Feeds the patch job's
      // per-patch reboot flag.
      requiresReboot: EFFECTIVE_PATCH_REQUIRES_REBOOT_SQL,
      // First-seen timestamp for this device+patch. Third-party (#2218) and
      // Linux (#7800) entries have no vendor releaseDate, so deferral windows
      // anchor on when we first saw the patch instead of failing closed.
      firstSeenAt: devicePatches.createdAt,
    })
    .from(devicePatches)
    .innerJoin(patches, eq(devicePatches.patchId, patches.id))
    .where(
      and(
        eq(devicePatches.deviceId, deviceId),
        eq(devicePatches.orgId, orgId),
        requested
          ? inArray(devicePatches.patchId, requested)
          : inArray(devicePatches.status, [...OUTSTANDING_DEVICE_PATCH_STATUSES])
      )
    );

  const seen = new Set<string>();
  const pendingPatches: typeof rows = [];
  const requestedSet = requested ? new Set(requested) : null;
  for (const row of rows) {
    // Belt and braces over the query's own inArray: never widen past the ask.
    if (requestedSet && !requestedSet.has(row.patchId)) continue;
    seen.add(row.patchId);
    // Without a requested list the query itself is status-filtered; with one,
    // every listed row came back and its status decides.
    if (requested && !isOutstanding(row.status)) { deny(row.patchId, 'not_outstanding'); continue; }
    // A per-user WinGet install (#2727) cannot be applied by the SYSTEM agent:
    // dispatching it fails the job, or — after an agent restart wiped its
    // in-memory user-scope set — installs a second, machine-wide copy. Deny it
    // here, before any approval rule, so every dispatcher (patch jobs, the AI
    // patch plan, the release-time effect digest) agrees with the web UI's
    // disabled Install button (#10249).
    if (row.scope === 'user') { deny(row.patchId, 'unsupported_user_scope'); continue; }
    if (args.excludeSuperseded && row.supersededBy) { deny(row.patchId, 'superseded'); continue; }
    pendingPatches.push(row);
  }
  for (const id of requested ?? []) if (!seen.has(id)) deny(id, 'not_outstanding');

  if (pendingPatches.length === 0) return { eligible, ineligible, ringId: ringConfig.ringId, resolvedAt };

  const verdict = await judgeOutstandingPatches(pendingPatches, {
    partnerId,
    config: ringConfig,
    logLabel: `device ${deviceId}`,
    loadHeldVersions: (keys, includeAutomatic) => loadHeldVersions(orgId, keys, { includeAutomatic }),
    loadVendorLaneDelivery: async () => {
      const delivery = await getVendorLaneDelivery(deviceId);
      return () => delivery;
    },
  });
  for (const { row, approvalReason } of verdict.eligible) {
    eligible.push({
      patchId: row.patchId,
      devicePatchId: row.devicePatchId,
      externalId: row.externalId,
      title: row.title,
      category: row.category,
      severity: row.severity,
      requiresReboot: row.requiresReboot,
      approvalReason,
    });
  }
  for (const { row, ...entry } of verdict.ineligible) ineligible.push({ patchId: row.patchId, ...entry });

  return {
    eligible,
    ineligible,
    ringId: ringConfig.ringReferenceInvalid ? null : ringConfig.ringId,
    resolvedAt,
  };
}

/**
 * The job executor's entry point (`jobs/patchJobExecutor.ts`). A thin adapter
 * over `evaluatePatchInstallEligibility` that preserves the exact
 * `ApprovedPatch[]` shape and candidate ordering the executor has always
 * consumed.
 *
 * Without `requested`, every outstanding patch on the device is judged and
 * superseded patches are deliberately NOT excluded (historical behaviour of
 * scheduled and policy-driven jobs). With `requested` (a job that names its
 * patches: `patch_jobs.patches.patchIds`), only those patches are judged,
 * under the same gates; an empty list resolves to nothing without a read.
 */
export async function resolveApprovedPatchesForDevice(
  deviceId: string,
  orgId: string,
  ringConfig: ApprovalEvaluationConfig,
  requested?: {
    patchIds: string[];
    excludeSuperseded: boolean;
    /** Told once, with every requested patch the gates left out and why. */
    onLeftOut?: (entries: PatchIneligibleEntry[]) => void;
  }
): Promise<ApprovedPatch[]> {
  // Belt and braces: an empty list means "install nothing", never "everything".
  if (requested && requested.patchIds.length === 0) return [];
  const verdict = await evaluatePatchInstallEligibility(requested
    ? { deviceId, orgId, config: ringConfig, patchIds: requested.patchIds, excludeSuperseded: requested.excludeSuperseded }
    : { deviceId, orgId, config: ringConfig });
  requested?.onLeftOut?.(verdict.ineligible);
  return verdict.eligible.map((e) => ({
    patchId: e.patchId,
    devicePatchId: e.devicePatchId,
    externalId: e.externalId,
    title: e.title,
    category: e.category,
    severity: e.severity,
    requiresReboot: e.requiresReboot,
    approvalReason: e.approvalReason,
  }));
}

/**
 * The one cause that keeps EVERY pending update of the device out, or null when
 * there is none (nothing pending, or different causes). The executor asks this
 * only after `resolveApprovedPatchesForDevice` came back empty, so the job
 * history does not say "nothing approved" when that is not why:
 *  - `vendor_lane`: all left to a vendor lane (#11243);
 *  - `decisions`: all declined or deferred by somebody.
 * Any other reason among them (no approval, a ring rule, ...) is one a tech can
 * act on, so the answer stays null.
 */
export async function whyNoPendingPatchInstalls(
  deviceId: string,
  orgId: string,
  ringConfig: ApprovalEvaluationConfig
): Promise<'vendor_lane' | 'decisions' | null> {
  const { eligible, ineligible } = await evaluatePatchInstallEligibility({ deviceId, orgId, config: ringConfig });
  if (eligible.length > 0 || ineligible.length === 0) return null;
  if (ineligible.every((i) => i.reason === 'managed_by_vendor_updates')) return 'vendor_lane';
  return ineligible.every((i) => leftOutReasonOf(i.reason) !== null) ? 'decisions' : null;
}

// Strict shape for one stored ring categoryRules entry — the same shape the
// job executor validates its snapshot with. severityFilter is the legacy
// stored alias for autoApproveSeverities (pre-2026-08 rows), both read-only.
// Keep the field list in step with the executor's (#12626 drift guard in
// jobs/patchJobExecutor.categoryRules.test.ts).
export const storedCategoryRuleSchema = z.object({
  category: z.string().min(1),
  autoApprove: z.boolean(),
  autoApproveSeverities: z.array(z.string()).optional(),
  severityFilter: z.array(z.string()).optional(),
  // A present non-boolean fails the parse, and coerceCategoryRules turns the rule into a deny.
  autoApproveUnrated: z.boolean().optional(),
  deferralDaysOverride: z.number().int().min(0).nullable().optional(),
});

/**
 * Coerce a ring's stored `category_rules` jsonb to typed rules, with the
 * executor's fail-closed posture: a rule with a usable category but a bad
 * shape becomes an explicit deny (what the evaluator's `!rule.autoApprove`
 * does), a rule with no usable category is dropped.
 */
function coerceCategoryRules(raw: unknown[], ringId: string): CategoryRule[] {
  const rules: CategoryRule[] = [];
  for (const entry of raw) {
    const parsed = storedCategoryRuleSchema.safeParse(entry);
    if (parsed.success) { rules.push(parsed.data); continue; }
    const e = entry as { category?: unknown } | null;
    if (e !== null && typeof e === 'object' && typeof e.category === 'string' && e.category.length > 0) {
      console.warn(`[patchEligibility] ring ${ringId}: coercing malformed category rule to deny (fail-closed)`);
      rules.push({ category: e.category, autoApprove: false });
    } else {
      console.warn(`[patchEligibility] ring ${ringId}: dropping malformed category rule with unusable category`);
    }
  }
  return rules;
}

/** Manual approvals only: the config for a device with no patch policy at all. */
const NO_POLICY_CONFIG: ApprovalEvaluationConfig = {
  ringId: null,
  categoryRules: [],
  autoApprove: {},
  deferralDays: 0,
  // No ring → the switches' column default (on), #14133.
  holdFailingVersions: true,
  restorePreviousOnMissing: true,
};

/**
 * A VALID ring resolution plus the linking policy's sources, as evaluator
 * config. `deferralDays` and `ringPartnerId` come off the ring row and are the
 * caller's to fill in.
 */
export function ringEvaluationConfig(
  ring: PatchRingResolution,
  sources: ApprovalEvaluationConfig['sources'],
): ApprovalEvaluationConfig {
  const { ringId } = ring;
  return {
    ringId,
    ringPartnerId: null,
    categoryRules: ringId ? coerceCategoryRules(ring.categoryRules, ringId) : [],
    autoApprove: ringId ? ring.autoApprove : {},
    deferralDays: 0,
    categories: ringId ? ring.categories : undefined,
    excludeCategories: ringId ? ring.excludeCategories : undefined,
    sources,
    // The ring owns the app rules (#8186); the resolver already normalised
    // them (coerceRingAppRules). The policy's inline `apps` is not read.
    ringAppRules: ringId ? ring.appRules : [],
    // The ring's Windows feature-release policy; no ring → block.
    featureUpdates: ringId ? ring.featureUpdates : DEFAULT_RING_FEATURE_UPDATES,
    // The ring's outcome switches (#14133); no ring, or a resolution without
    // them, means on (the column default).
    holdFailingVersions: ringId ? ring.holdFailingVersions !== false : true,
    restorePreviousOnMissing: ringId ? ring.restorePreviousOnMissing !== false : true,
  };
}

/**
 * The device's CURRENT effective patch config, resolved through the same
 * hierarchy the scheduler uses (`resolvePatchConfigPolicyForDevice` →
 * `loadPolicyLocalPatchConfig`), in the shape the evaluator takes. No policy,
 * or a policy with no ring → manual approvals only. App rules come from the
 * ring alone (#8186); a policy's own inline `apps` list is no longer read.
 * An invalid ring reference → `ringReferenceInvalid`, which denies everything.
 */
export async function resolveDevicePatchEvaluationConfig(deviceId: string): Promise<ApprovalEvaluationConfig> {
  return (await resolveDevicePatchEvaluation(deviceId)).config;
}

/**
 * `resolveDevicePatchEvaluationConfig` plus the linked ring's display name,
 * for read-only views that need to say WHICH ring decided (#7625, the device
 * Patches tab). `ringName` is null whenever `config.ringId` is.
 *
 * `ringUnavailable` is true when the config is `ringReferenceInvalid` because
 * the linked ring is disabled or deleted (a delete is a soft delete), as
 * opposed to a reference that never pointed at a usable ring. The verdict is
 * the same either way; the job executor uses it only to record the reason.
 */
export async function resolveDevicePatchEvaluation(deviceId: string): Promise<PolicyPatchEvaluation> {
  // Timezone-free on purpose (#7647): the evaluator needs only the winning
  // policy, and the timezone read would open a second pooled connection.
  const resolved = await resolvePatchConfigPolicyForDevice(deviceId);
  return resolvePolicyPatchEvaluation(resolved?.configPolicyId ?? null, `device ${deviceId}`);
}

export interface PolicyPatchEvaluation {
  config: ApprovalEvaluationConfig;
  ringName: string | null;
  ringUnavailable: boolean;
  /** The ring's `deadline_days`; null without a usable ring, or when it sets none. */
  deadlineDays: number | null;
}

/**
 * `resolveDevicePatchEvaluation` for the policy that wins, so that a reader of many
 * devices (patchCompliance/evaluate.ts) resolves it once for all of them. `subject`
 * names them in the log. Null = no patch policy at all.
 */
export async function resolvePolicyPatchEvaluation(configPolicyId: string | null, subject: string): Promise<PolicyPatchEvaluation> {
  const none: PolicyPatchEvaluation = { config: NO_POLICY_CONFIG, ringName: null, ringUnavailable: false, deadlineDays: null };
  const policyLocal = configPolicyId ? await loadPolicyLocalPatchConfig(configPolicyId) : null;
  if (!policyLocal) return none;

  const { settings, ring } = policyLocal;
  const ringId = ring.valid ? ring.ringId : null;
  if (!ring.valid) {
    // missing / legacy / config-policy uuid / disabled: not the `null` no-ring case.
    return {
      config: { ...NO_POLICY_CONFIG, sources: settings.sources, ringAppRules: [], ringReferenceInvalid: true },
      ringName: null,
      ringUnavailable: ring.classification === 'disabled_ring',
      deadlineDays: null,
    };
  }
  const config = ringEvaluationConfig(ring, settings.sources);
  let deadlineDays: number | null = null;

  if (ringId) {
    // deferralDays and partnerId come off the ring row itself, exactly as the
    // executor threads them (jobs/patchJobExecutor.ts) — partnerId feeds the
    // cross-partner ring guard in the evaluator.
    const [ringRow] = await db
      .select({
        deferralDays: patchPolicies.deferralDays,
        deadlineDays: patchPolicies.deadlineDays,
        partnerId: patchPolicies.partnerId,
        enabled: patchPolicies.enabled,
      })
      .from(patchPolicies)
      .where(and(eq(patchPolicies.id, ringId), eq(patchPolicies.kind, 'ring')))
      .limit(1);
    if (ringRow && ringRow.enabled === true) {
      config.deferralDays = ringRow.deferralDays;
      config.ringPartnerId = ringRow.partnerId;
      deadlineDays = ringRow.deadlineDays ?? null;
    } else {
      // The ring resolved as valid a moment ago and is gone now: deleted or
      // disabled between the two reads (a delete is a soft delete, so the row
      // survives with `enabled = false`; #8909). Keeping its
      // category/auto-approve rules with a zeroed deferral window would fail
      // OPEN — the direction `disabledForMalformedField` refuses — and
      // treating it as "no ring" would drop its app rules, the only ones there
      // are (#8186). Fail closed: deny everything, as for any unresolvable
      // ring, and say so.
      const message = `[patchEligibility] ${subject}: ring ${ringId} vanished between resolution and read (${ringRow ? 'disabled' : 'missing'}) — denying every candidate (ring_reference_invalid)`;
      console.warn(message);
      captureException(new Error(message));
      return {
        config: { ...NO_POLICY_CONFIG, sources: config.sources, ringAppRules: [], ringReferenceInvalid: true },
        ringName: null,
        ringUnavailable: true,
        deadlineDays: null,
      };
    }
  }
  return { config, ringName: ringId ? ring.ringName : null, ringUnavailable: false, deadlineDays };
}

/**
 * The live gate: is each of these patches installable on this device RIGHT
 * NOW, under the policy and ring the device currently resolves to? Used to
 * build an install proposal (W02 Task 3) and re-run verbatim at release
 * (Task 4) so a patch deferred, superseded, blocked or un-approved in between
 * — or a device that changed ring or org — changes the verdict.
 */
export async function resolvePatchInstallEligibility(args: {
  deviceId: string;
  orgId: string;
  /** Undefined = every outstanding patch on the device. */
  patchIds?: string[];
}): Promise<PatchInstallEligibility> {
  const { deviceId, orgId } = args;
  const [device] = await db
    .select({ id: devices.id, orgId: devices.orgId })
    .from(devices)
    .where(and(eq(devices.id, deviceId), eq(devices.orgId, orgId)))
    .limit(1);
  if (!device) {
    return {
      eligible: [],
      ineligible: [...new Set(args.patchIds ?? [])].map((patchId) => ({ patchId, reason: 'device_not_in_org' as const })),
      ringId: null,
      resolvedAt: new Date().toISOString(),
    };
  }
  const config = await resolveDevicePatchEvaluationConfig(deviceId);
  return evaluatePatchInstallEligibility({ deviceId, orgId, config, patchIds: args.patchIds, excludeSuperseded: true });
}
