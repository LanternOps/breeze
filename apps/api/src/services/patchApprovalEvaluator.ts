/**
 * Patch Approval Evaluator
 *
 * Single approval/filtering gate for patch job execution. For each device it
 * resolves the set of pending patches a job is allowed to install, covering:
 *  - manual approvals (partner-wide or ring-scoped)
 *  - non-Microsoft feature updates (e.g. macOS major upgrades): manual only (#13529)
 *  - ring category rules (exact OS category match; terminal on match)
 *  - ring-level auto-approve (enabled + severities + deferral window) — #1317
 *  - policy source filtering ('os' vs 'third_party', ...)
 *  - per-app block/pin rules
 *
 * Manual per-device installs do NOT pass through this evaluator.
 *
 * Since AI patch agent W02 (#5748) this module is the PURE rules half: the
 * priority-ordered decision (`decidePatchApproval` / `evaluatePatchApproval`),
 * the deferral rule (`isHeldByDeferral`) and the filter helpers. Everything
 * that reads the database — including `resolveApprovedPatchesForDevice`, the
 * job executor's entry point — lives in `patchEligibility.ts`, which imports
 * from here and never the other way round. Two implementations of the
 * deferral rule is the failure mode that split exists to prevent.
 */

import type { PatchIneligibleReason } from '@breeze/shared';
import { heldForDevice, type HeldVersion, type HeldVersionIndex } from './patchHolds/match';
import { patchProviderKey } from './patchOutcomes/providerKey';
import { canonicalAppRuleKey, isNonWindowsFeatureUpdate, policyAppRuleSchema, type RingFeatureUpdates } from '@breeze/shared/validators';
import { captureException } from './sentry';

// ============================================
// Types
// ============================================

export interface CategoryRule {
  category: string;
  autoApprove: boolean;
  /** Severity allowlist — the canonical field name the route/UI write (updateRings.ts categoryRuleSchema). */
  autoApproveSeverities?: string[];
  /** @deprecated Legacy stored alias for autoApproveSeverities (rows/snapshots written before 2026-08). Read-only. */
  severityFilter?: string[];
  /** Opt-in: also auto-approve patches with no severity rating (#3758). Default false (fail-closed). */
  autoApproveUnrated?: boolean;
  deferralDaysOverride?: number | null;
}

export type PolicyAppRule =
  | { source: string; packageId: string; action: 'block' }
  | { source: string; packageId: string; action: 'pin'; pinnedVersion: string };

export type AppRuleVerdict = 'allowed' | 'blocked' | 'held';

/**
 * Evaluator input. Carries the ring-level config plus the policy's patch
 * sources. Auto-approval and per-app rules are ring-owned (#8188).
 */
export interface ApprovalEvaluationConfig {
  ringId: string | null;
  /**
   * The partner that owns the ring referenced by ringId. Used to guard against
   * a config policy that links a ring from another partner (featurePolicyId is
   * an unconstrained uuid). If ringPartnerId !== device-org's partner, the
   * reference is invalid and fails closed: every candidate is denied with
   * 'ring_reference_invalid' (#8186). Never fall back to "no ring", or a manual
   * approval could install an app the ring blocks.
   */
  ringPartnerId?: string | null;
  categoryRules: CategoryRule[];
  autoApprove: unknown;
  deferralDays: number;
  /**
   * Ring category allowlist (include). Empty/absent = no include restriction.
   * API/AI-only field (the web UI uses categoryRules); see isCategoryAllowed (#2117).
   */
  categories?: string[];
  /**
   * Ring category denylist (exclude). Empty/absent = no exclusions.
   * API/AI-only field (the web UI uses categoryRules); see isCategoryAllowed (#2117).
   */
  excludeCategories?: string[];
  /** Policy-level source selections ('os', 'third_party', ...). Absent/empty = no filtering (legacy). */
  sources?: string[];
  /**
   * Legacy per-app block/pin rules, read only from frozen job snapshots: jobs
   * created before the #8186 cutover carry the policy's rules here, and
   * W02/W03 snapshots mirrored the ring rules here for older executors. New
   * snapshots stop writing it (#8188), but the executor keeps parsing it so
   * an in-flight job keeps its rules. Applied to every job approval path;
   * manual per-device installs do not pass through this evaluator.
   */
  apps?: PolicyAppRule[];
  /**
   * Update Ring per-app block/pin rules (`patch_policies.app_rules`, #8184).
   * Evaluated alongside `apps` with the stricter verdict winning
   * (`evaluateAppRuleSets`); same position in the pipeline and the same
   * "overrides a manual approval" semantics.
   */
  ringAppRules?: PolicyAppRule[];
  /**
   * The ring's Windows feature-release policy (`patch_policies.feature_updates`):
   * block | allow | pin. Absent = block (the pre-control behaviour, and what a
   * legacy job snapshot means). See patchEligibility's feature-update gate.
   */
  featureUpdates?: RingFeatureUpdates;
  /**
   * The policy links a ring reference that does not resolve (#8186). The
   * evaluator then denies every outstanding candidate with
   * 'ring_reference_invalid', manual approvals included.
   */
  ringReferenceInvalid?: boolean;
  /**
   * The ring's "hold a failing version" switch (`patch_policies.hold_failing_versions`,
   * #14133). True when there is no ring, and for a job snapshot or ring read
   * that predates the column (the column defaults to on).
   */
  holdFailingVersions: boolean;
  /**
   * The ring's "restore the previous version when an update removes the app"
   * switch (`patch_policies.restore_previous_on_missing`, #14133). Same
   * defaulting as `holdFailingVersions`.
   */
  restorePreviousOnMissing: boolean;
}

/** @deprecated Use ApprovalEvaluationConfig — kept for existing importers. */
export type RingConfig = ApprovalEvaluationConfig;

// 'ring_auto_approve' is the #1317 ring-owned auto-approval reason (enabled +
// severities + deferral). The historical 'legacy_auto_approve' name is kept as
// an alias so already-stored job rows / callers reading this string still work.
// 'policy_auto_approve' is never produced (policy-level auto-approve is retired,
// #8188) and is kept only so historical rows carrying it still type-check.
export type ApprovalReason =
  | 'manual'
  | 'category_rule'
  | 'ring_auto_approve'
  | 'legacy_auto_approve'
  | 'policy_auto_approve';

export interface ApprovedPatch {
  patchId: string;
  devicePatchId: string;
  externalId: string;
  title: string;
  category: string | null;
  severity: string | null;
  requiresReboot: boolean;
  approvalReason: ApprovalReason;
}

// ============================================
// Policy-source → patch-source mapping
// ============================================

/**
 * Reconcile category synonyms so ring category rules match the agent's emitted
 * `patches.category`. The Windows agent emits 'definitions' (plural, see
 * classifyWindowsUpdateCategory), while older ring rules / the ring UI stored
 * 'definition' (singular) — without this they never matched and the toggle was
 * dead. Applied to BOTH the stored rule keys and the patch category at lookup,
 * so legacy 'definition' rules and new 'definitions' rules both work. Keep in
 * sync with the agent classifier and the Update Ring category options
 * (apps/web/src/components/patches/UpdateRingForm.tsx).
 */
export function canonicalizePatchCategory(category: string): string {
  const c = category.toLowerCase();
  if (c === 'definition') return 'definitions';
  return c;
}

/** Canonicalize + dedupe a ring category list into a lookup set, dropping blanks. */
function normalizeCategorySet(list: string[] | undefined): Set<string> {
  const set = new Set<string>();
  for (const c of list ?? []) {
    if (typeof c === 'string' && c.trim().length > 0) set.add(canonicalizePatchCategory(c.trim()));
  }
  return set;
}

/**
 * Decide whether a patch survives the ring's include/exclude category filter.
 *
 * `categories` (include allowlist) and `excludeCategories` (exclude denylist)
 * are API/AI-only ring fields (the web UI drives categoryRules instead). Until
 * #2117 they were stored but had NO consumer in the approval/job path, so
 * excluding a category did nothing at approval time. Both only narrow the
 * candidate set (fail-safe: they never widen install scope), applied alongside
 * source and app-rule filtering before approval.
 *
 * Categories are canonicalized on both sides so 'definition'/'definitions'
 * reconcile, consistent with categoryRule matching. Semantics:
 *  - excludeCategories: a patch whose category is in it is dropped. A
 *    null-category patch (its device has not reported a category) may be in
 *    an excluded category, so an active exclude list drops it too until its
 *    device reports one.
 *  - categories (allowlist): when non-empty, only patches whose category is in
 *    it survive. A null-category patch matches no allowlist entry, so an active
 *    allowlist drops it — the same fail-closed narrowing posture as the other
 *    gates (a patch that can't prove it belongs is not auto-installed).
 *  Both override a manual approval, so an unknown category never carries a
 *  patch past either list.
 *  - both empty/absent: no filtering (legacy jobs).
 * Exclude wins over include if a category is (mis)configured in both.
 */
export function isCategoryAllowed(
  category: string | null,
  categories: string[] | undefined,
  excludeCategories: string[] | undefined
): boolean {
  const include = normalizeCategorySet(categories);
  const exclude = normalizeCategorySet(excludeCategories);
  if (include.size === 0 && exclude.size === 0) return true;

  const canon = category ? canonicalizePatchCategory(category) : null;

  // An active list and no category: the patch cannot show it is allowed.
  if (canon === null) return false;
  if (exclude.has(canon)) return false;
  if (include.size > 0) return include.has(canon);
  return true;
}

/** patches.source values that count as OS updates. Keep in sync with patchSourceEnum (db/schema/patches.ts). */
const OS_PATCH_SOURCES = ['microsoft', 'apple', 'linux'] as const;
/** patches.source values that count as third-party application updates. Keep in sync with patchSourceEnum (db/schema/patches.ts). */
export const THIRD_PARTY_PATCH_SOURCES = ['third_party', 'custom'] as const;

/**
 * Expand policy-level source selections ('os', 'third_party', ...) into the
 * set of patches.source values they allow. Returns null when no filtering
 * should be applied (legacy jobs created before sources were enforced).
 * 'firmware' / 'drivers' have no patch provider yet and expand to nothing.
 */
export function buildAllowedPatchSources(sources: string[] | undefined): Set<string> | null {
  if (!sources || sources.length === 0) return null;

  const allowed = new Set<string>();
  for (const source of sources) {
    switch (source) {
      case 'os':
        for (const s of OS_PATCH_SOURCES) allowed.add(s);
        break;
      case 'third_party':
        for (const s of THIRD_PARTY_PATCH_SOURCES) allowed.add(s);
        break;
      case 'microsoft':
      case 'apple':
      case 'linux':
      case 'custom':
        allowed.add(source);
        break;
      // 'firmware', 'drivers': no patch provider exists — expand to nothing
    }
  }
  return allowed;
}

export function isThirdPartyPatchSource(source: string | null | undefined): boolean {
  return (THIRD_PARTY_PATCH_SOURCES as readonly string[]).includes(source ?? '');
}

/**
 * True when a patch carries no usable severity signal: `severity` is
 * NULL/empty, or the DB's explicit `'unknown'` sentinel value. Both must be
 * treated identically by every auto-approve severity gate (#3758) — treating
 * only NULL as "unrated" left 'unknown'-severity patches falling through a
 * *different* code path that happened to reach the same fail-closed outcome,
 * which is fragile (see the two guards below).
 */
export function isUnratedSeverity(severity: string | null | undefined): boolean {
  return !severity || severity === 'unknown';
}

// ============================================
// Per-app rules (block / pin)
// ============================================

/**
 * Tolerant version comparison for winget/homebrew-style versions, not strict
 * semver. Splits on common separators; numeric segments compare numerically,
 * non-numeric segments by codepoint, and missing segments count as 0.
 *
 * Returns null when either side is blank/missing; callers must treat null as
 * "cannot prove within pin" (hold), never as allowed.
 */
export function comparePatchVersions(
  a: string | null | undefined,
  b: string | null | undefined
): -1 | 0 | 1 | null {
  const av = (a ?? '').trim();
  const bv = (b ?? '').trim();
  if (!av || !bv) return null;

  const as = av.split(/[.\-+_]/);
  const bs = bv.split(/[.\-+_]/);
  const len = Math.max(as.length, bs.length);

  for (let i = 0; i < len; i++) {
    const x = as[i] ?? '0';
    const y = bs[i] ?? '0';
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);

    if (xNum && yNum) {
      const diff = parseInt(x, 10) - parseInt(y, 10);
      if (diff !== 0) return diff < 0 ? -1 : 1;
      continue;
    }

    // Deterministic codepoint comparison (locale-independent).
    if (x !== y) return x < y ? -1 : 1;
  }

  return 0;
}

/** dpkg's character weight: '~' below everything (end of string included), letters below other symbols. */
function linuxVersionCharOrder(c: string | undefined): number {
  if (c === undefined || (c >= '0' && c <= '9')) return 0;
  if (/[A-Za-z]/.test(c)) return c.charCodeAt(0);
  if (c === '~') return -1;
  return c.charCodeAt(0) + 256;
}

function isAsciiDigit(c: string | undefined): boolean {
  return c !== undefined && c >= '0' && c <= '9';
}

/** dpkg `verrevcmp`: alternating non-digit runs (by weight) and digit runs (numerically). */
function compareLinuxVersionPart(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    while ((i < a.length && !isAsciiDigit(a[i])) || (j < b.length && !isAsciiDigit(b[j]))) {
      const ac = linuxVersionCharOrder(a[i]);
      const bc = linuxVersionCharOrder(b[j]);
      if (ac !== bc) return ac - bc;
      i++;
      j++;
    }
    while (a[i] === '0') i++;
    while (b[j] === '0') j++;
    let firstDiff = 0;
    while (isAsciiDigit(a[i]) && isAsciiDigit(b[j])) {
      if (firstDiff === 0) firstDiff = a.charCodeAt(i) - b.charCodeAt(j);
      i++;
      j++;
    }
    if (isAsciiDigit(a[i])) return 1;
    if (isAsciiDigit(b[j])) return -1;
    if (firstDiff !== 0) return firstDiff;
  }
  return 0;
}

function splitLinuxVersion(v: string): { epoch: number; upstream: string; revision: string } | null {
  const colon = v.indexOf(':');
  let epoch = 0;
  let rest = v;
  if (colon >= 0) {
    const epochText = v.slice(0, colon);
    if (!/^\d+$/.test(epochText)) return null;
    epoch = parseInt(epochText, 10);
    rest = v.slice(colon + 1);
  }
  const dash = rest.lastIndexOf('-');
  return dash >= 0
    ? { epoch, upstream: rest.slice(0, dash), revision: rest.slice(dash + 1) }
    : { epoch, upstream: rest, revision: '' };
}

/**
 * Version ordering for Linux package pins (#9370), following dpkg:
 * `[epoch:]upstream[-revision]` — epoch first, then upstream, then revision;
 * digit runs compare numerically and '~' sorts before everything (so
 * `1.0~rc1` < `1.0`). RPM `version-release` strings from dnf order the same
 * way for the usual forms. The tolerant comparator above is wrong here: it
 * reads `5:10` < `5:9` by codepoint, which would let a pinned package
 * upgrade past its pin.
 *
 * Returns null when either side is blank or the epoch is not numeric;
 * callers treat null as "cannot prove within pin" (hold).
 */
export function compareLinuxPackageVersions(
  a: string | null | undefined,
  b: string | null | undefined
): -1 | 0 | 1 | null {
  const av = splitLinuxVersion((a ?? '').trim());
  const bv = splitLinuxVersion((b ?? '').trim());
  if (!av || !bv || !av.upstream || !bv.upstream) return null;
  const cmp = av.epoch !== bv.epoch
    ? av.epoch - bv.epoch
    : compareLinuxVersionPart(av.upstream, bv.upstream) || compareLinuxVersionPart(av.revision, bv.revision);
  return cmp === 0 ? 0 : cmp < 0 ? -1 : 1;
}

/**
 * Canonical lookup key for app rules. The UI presents 'third_party' and
 * 'custom' patch sources as one bucket (manual UI entries hardcode
 * 'third_party'), so both collapse to a canonical 'third_party' key; Linux
 * keys drop the `apt:`/`yum:` provider prefix (#9370); other sources keep
 * their own key. Delegates to the shared implementation so the
 * ring app-rule validator's uniqueness check uses the same identity.
 */
export function appRuleKey(source: string, packageId: string): string {
  return canonicalAppRuleKey(source, packageId);
}

/**
 * Key app rules by canonical source bucket + lowercased packageId for O(1)
 * candidate lookup. Last-wins on duplicate keys is acceptable because the Zod
 * schema rejects duplicates upstream.
 */
export function buildAppRuleMap(apps: PolicyAppRule[] | undefined): Map<string, PolicyAppRule> {
  const map = new Map<string, PolicyAppRule>();
  for (const rule of apps ?? []) {
    map.set(appRuleKey(rule.source, rule.packageId), rule);
  }
  return map;
}

export type AppRuleMap = ReturnType<typeof buildAppRuleMap>;

/**
 * Verdict for one candidate patch against the policy's app rules.
 * 'held' means a pin was exceeded, or the version cannot be proven within pin.
 */
export function evaluateAppRule(
  patch: { source: string; packageId: string | null; version: string | null },
  rules: AppRuleMap
): AppRuleVerdict {
  if (rules.size === 0 || !patch.packageId) return 'allowed';
  const rule = rules.get(appRuleKey(patch.source, patch.packageId));
  if (!rule) return 'allowed';
  if (rule.action === 'block') return 'blocked';

  const cmp = patch.source === 'linux'
    ? compareLinuxPackageVersions(patch.version, rule.pinnedVersion)
    : comparePatchVersions(patch.version, rule.pinnedVersion);
  if (cmp === null) return 'held';
  return cmp > 0 ? 'held' : 'allowed';
}

const APP_RULE_VERDICT_RANK: Record<AppRuleVerdict, number> = { allowed: 0, held: 1, blocked: 2 };

/**
 * Whether a candidate is offered at a version held for the partner (#14133,
 * spec §8.4). Pure: `held` is the index `loadHeldVersions` loaded for the org.
 * `version` must be THIS device's own offered version
 * (`device_patches.available_version`), never the shared row's; an unknown one
 * is held when the package has any held version. A patch that is not a winget
 * package is never held here.
 */
export function heldVersionVerdict(
  patch: { source: string; externalId: string | null; version: string | null },
  held: HeldVersionIndex,
): { verdict: AppRuleVerdict; hold: HeldVersion | null } {
  const key = patchProviderKey({ source: patch.source, externalId: patch.externalId });
  if (!key) return { verdict: 'allowed', hold: null };
  const hold = heldForDevice(held, key, patch.version);
  return hold ? { verdict: 'held', hold } : { verdict: 'allowed', hold: null };
}

/**
 * Worst verdict across several rule sets (`blocked` > `held` > `allowed`).
 * Used while app rules are read from both the Update Ring and the policy link
 * (#8184): a candidate is denied if either set denies it.
 */
export function evaluateAppRuleSets(
  patch: { source: string; packageId: string | null; version: string | null },
  maps: AppRuleMap[]
): AppRuleVerdict {
  let worst: AppRuleVerdict = 'allowed';
  for (const m of maps) {
    const v = evaluateAppRule(patch, m);
    if (APP_RULE_VERDICT_RANK[v] > APP_RULE_VERDICT_RANK[worst]) worst = v;
  }
  return worst;
}

/**
 * Normalise a stored app-rule list (a job snapshot key, or a ring's
 * `app_rules` column) into evaluator rules. Returns null when `raw` is not an
 * array — the caller decides how to report that.
 *
 * Valid entries lose their display-only fields. A malformed entry whose
 * identity is usable (non-empty `source` + `packageId`) is coerced to `block`:
 * dropping a restriction would silently widen install scope, so the admin's
 * intent to restrict that app wins. An entry with no usable identity is
 * dropped, loudly. `context` prefixes every log line.
 */
export function coerceAppRuleList(raw: unknown, context: string): PolicyAppRule[] | null {
  if (!Array.isArray(raw)) return null;
  const rules: PolicyAppRule[] = [];
  for (const entry of raw) {
    const parsed = policyAppRuleSchema.safeParse(entry);
    if (parsed.success) {
      const { source, packageId, action, pinnedVersion } = parsed.data;
      if (action === 'pin' && pinnedVersion) {
        rules.push({ source, packageId, action: 'pin', pinnedVersion });
      } else {
        // action === 'block' (pin without pinnedVersion is rejected by the schema).
        rules.push({ source, packageId, action: 'block' });
      }
      continue;
    }

    const e = entry as { source?: unknown; packageId?: unknown } | null;
    if (
      e !== null &&
      typeof e === 'object' &&
      typeof e.source === 'string' &&
      e.source.length > 0 &&
      typeof e.packageId === 'string' &&
      e.packageId.length > 0
    ) {
      console.warn(`${context} coercing malformed app rule to block (fail-closed):`, JSON.stringify(entry));
      rules.push({ source: e.source, packageId: e.packageId, action: 'block' });
    } else {
      const message = `${context} dropping malformed app rule with unusable identity`;
      console.warn(`${message}:`, JSON.stringify(entry));
      captureException(new Error(message));
    }
  }
  return rules;
}

// ============================================
// Helpers
// ============================================

export interface PatchCandidate {
  patchId: string;
  category: string | null;
  severity: string | null;
  releaseDate: string | null;
  source: string;
  packageId: string | null;
  version: string | null;
  /**
   * device_patches.createdAt — when this device first reported the patch as
   * pending. Deferral fallback anchor for third-party (#2218) and Linux
   * (#7800) patches, which carry no vendor releaseDate — see
   * usesFirstSeenDeferralFallback.
   */
  firstSeenAt?: Date | string | null;
}

/**
 * The priority-ordered decision with a reason for every denial. W02 (#5748)
 * needs the reason so an install proposal can say WHY a patch was dropped;
 * `evaluatePatchApproval` below is the reason-less view the job path keeps.
 */
export type PatchApprovalDecision =
  | { approved: ApprovalReason }
  /**
   * `holdUntil` is when the deferral window ends (#7625 — the device Patches
   * tab shows it); null when the patch cannot prove its age, in which case it
   * is held until it can.
   */
  | { denied: 'held_by_deferral'; holdUntil: Date | null }
  /** Somebody deferred the patch; null = without an end date. */
  | { denied: 'deferred_by_decision'; holdUntil: Date | null }
  | { denied: Exclude<PatchIneligibleReason, 'not_outstanding' | 'superseded' | 'blocked_by_source' | 'blocked_by_category' | 'blocked_by_app_rule' | 'held_version' | 'blocked_by_feature_update_policy' | 'device_not_in_org' | 'held_by_deferral' | 'deferred_by_decision' | 'ring_reference_invalid' | 'unsupported_user_scope'> };

export function evaluatePatchApproval(
  patch: PatchCandidate,
  ringConfig: ApprovalEvaluationConfig,
  manualApprovalSet: Set<string>,
  categoryRuleMap: Map<string, CategoryRule>,
  ringAutoApprove: RingAutoApproveConfig,
  now: Date
): ApprovalReason | null {
  const decision = decidePatchApproval(patch, ringConfig, manualApprovalSet, categoryRuleMap, ringAutoApprove, now);
  return 'approved' in decision ? decision.approved : null;
}

export function decidePatchApproval(
  patch: PatchCandidate,
  ringConfig: ApprovalEvaluationConfig,
  manualApprovalSet: Set<string>,
  categoryRuleMap: Map<string, CategoryRule>,
  ringAutoApprove: RingAutoApproveConfig,
  now: Date,
  declinedSet: Set<string> = new Set(),
  /** Fleet-wide read-only counts pass `quiet`: no log line per held patch. Never changes the decision. */
  opts: { quiet?: boolean; deferred?: ReadonlyMap<string, Date | null> } = {}
): PatchApprovalDecision {
  const MANUAL: PatchApprovalDecision = { denied: 'awaiting_manual_approval' };

  // Priority 0: an explicit decline is terminal (#9369) — no category rule or
  // ring auto-approve may re-approve it. The caller resolves decline vs. a
  // later re-approval into the two sets, so a patch is in at most one.
  if (declinedSet.has(patch.patchId)) {
    return { denied: 'explicitly_declined' };
  }

  // Priority 0b: a person deferred it, and the date has not come. Like the
  // decline it beats every rule of the ring; a newer approval has already
  // taken it out of this map (patchManualDecisions.ts).
  const deferredUntil = opts.deferred?.get(patch.patchId);
  if (deferredUntil !== undefined) {
    return { denied: 'deferred_by_decision', holdUntil: deferredUntil };
  }

  // Priority 1: Manual approval
  if (manualApprovalSet.has(patch.patchId)) {
    return { approved: 'manual' };
  }

  // No ring linked → only manual approvals apply (partner-wide blanket handled above).
  if (!ringConfig.ringId) {
    return { denied: 'no_ring_resolved' };
  }

  // A non-Microsoft feature update (e.g. a macOS major upgrade) is never
  // auto-approved (#13529). The ring's feature-update policy and a Feature
  // Updates category rule were built for Windows; letting them admit a
  // macOS 15 → 26 upgrade would install it without anyone choosing that. It
  // stops here, before the category rule and ring-level auto-approve. Only
  // Priority 1 (an explicit manual approval) installs it.
  if (isNonWindowsFeatureUpdate(patch)) {
    return MANUAL;
  }

  // An update with no category at all: its device has not reported one and
  // no curated catalog entry gives one. `patch.category` is the effective
  // category (patchSeverityOverlay.ts): a curated third-party entry's, else
  // this device's own; shared values older reports left on Windows Update,
  // Apple, Linux, custom and uncurated third-party rows are not read. Every
  // agent sends a category with each report of every source, so this is a
  // row its device has not reported since devices kept their own category.
  // Without a category, a category rule that holds it for manual approval
  // cannot match and the ring's severity or third-party setting would
  // approve it, so none of them applies until the device reports again. A
  // manual approval (above) still approves it here and a decline still wins;
  // the ring's category lists and feature-update policy, applied before this
  // (patchEligibility.ts), still hold a row with no category.
  if (!patch.category) {
    return { denied: 'awaiting_device_report' };
  }

  // Priority 2: Category rule. The virtual 'third_party_app' category was
  // removed — third-party auto-approval is the ring-level thirdPartyApps
  // toggle (Priority 3); stored third_party_app rules were migrated to it by
  // the 2026-08-13 backfill. A literal category rule can still match a
  // third-party patch (winget emits e.g. 'application'), so an allow rule for
  // a third-party candidate additionally requires the same dual consent as
  // Priority 3 — otherwise a category rule would bypass both consent legs. A
  // matching rule is TERMINAL either way: autoApprove:false means "needs
  // manual approval" (the UI's words) and must not fall through to ring-level
  // auto-approve, including for third-party patches (a per-category manual
  // gate beats the ring-level 3P toggle).
  const rule = patch.category
    ? categoryRuleMap.get(canonicalizePatchCategory(patch.category))
    : undefined;
  if (rule) {
    if (!rule.autoApprove) {
      return MANUAL;
    }
    if (isThirdPartyPatchSource(patch.source)) {
      // Dual consent (same legs as Priority 3): the policy must opt into
      // third-party sources AND the ring's thirdPartyApps toggle must be on.
      if (
        !(ringConfig.sources ?? []).includes('third_party') ||
        !ringAutoApprove.thirdPartyApps
      ) {
        return MANUAL;
      }
    }
    // Severity allowlist. Canonical name is autoApproveSeverities (what the
    // route/UI write); severityFilter is honored as a legacy stored alias —
    // before 2026-08 the evaluator ONLY read severityFilter, which the writers
    // never produced, so chips were silently unenforced (fail-open).
    const severityAllowlist = rule.autoApproveSeverities ?? rule.severityFilter;
    if (severityAllowlist && severityAllowlist.length > 0) {
      if (isUnratedSeverity(patch.severity)) {
        if (!rule.autoApproveUnrated) {
          return MANUAL;
        }
      } else if (!severityAllowlist.includes(patch.severity as string)) {
        return MANUAL;
      }
    }
    const hold = deferralHold(patch, deferralDaysFor(patch, ringConfig, categoryRuleMap, ringAutoApprove), now, 'category', opts);
    if (hold.held) {
      return { denied: 'held_by_deferral', holdUntil: hold.until };
    }
    return { approved: 'category_rule' };
  }

  // Priority 3: Ring-level auto-approve (#1317). Severity gates OS candidates;
  // third-party candidates are gated by the explicit thirdPartyApps toggle
  // (#2218 exemption replaced by spec 2026-08-04) under DUAL CONSENT:
  //  - the POLICY must have opted into third-party sources ('third_party' in
  //    the snapshotted sources; the default is ['os']). This stays even though
  //    buildAllowedPatchSources filters upstream, because ABSENT sources mean
  //    "no filtering" for legacy job snapshots — without this literal check, a
  //    legacy snapshot plus a permissive ring would silently widen to 3P.
  //  - the RING's autoApprove.thirdPartyApps must be true.
  // NOTE: the literal 'third_party' check is deliberately NARROWER than the
  // expanded patch-source bucket ('third_party'|'custom'): a policy whose
  // sources are ONLY ['custom'] passes buildAllowedPatchSources for
  // custom-source patches but does NOT grant ring-level 3P auto-approval —
  // those patches stay manual-only. Fail-closed asymmetry, kept intentionally;
  // if buildAllowedPatchSources' expansion table ever changes, revisit.
  if (ringAutoApprove.enabled) {
    if (isThirdPartyPatchSource(patch.source)) {
      if (!(ringConfig.sources ?? []).includes('third_party')) {
        return MANUAL;
      }
      if (!ringAutoApprove.thirdPartyApps) {
        return MANUAL;
      }
      const tpHold = deferralHold(patch, deferralDaysFor(patch, ringConfig, categoryRuleMap, ringAutoApprove), now, 'ring', opts);
      if (tpHold.held) {
        return { denied: 'held_by_deferral', holdUntil: tpHold.until };
      }
      return { approved: 'ring_auto_approve' };
    }

    // OS path: unchanged fail-closed severity gating. Enabled with an empty
    // severity set approves no OS patches (legacy boolean `true` and malformed
    // `{enabled:true}` rows stay inert here).
    if (ringAutoApprove.severities.length === 0) {
      return MANUAL;
    }
    if (isUnratedSeverity(patch.severity)) {
      if (!ringAutoApprove.autoApproveUnrated) {
        return MANUAL;
      }
    } else if (!ringAutoApprove.severities.includes(patch.severity as string)) {
      return MANUAL;
    }
    const osHold = deferralHold(patch, deferralDaysFor(patch, ringConfig, categoryRuleMap, ringAutoApprove), now, 'ring', opts);
    if (osHold.held) {
      return { denied: 'held_by_deferral', holdUntil: osHold.until };
    }
    return { approved: 'ring_auto_approve' };
  }

  return MANUAL;
}

/** A ring's category rules by canonical category; the last one of a category wins. */
export function buildCategoryRuleMap(rules: CategoryRule[] | undefined): Map<string, CategoryRule> {
  const map = new Map<string, CategoryRule>();
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (rule.category) map.set(canonicalizePatchCategory(rule.category), rule);
  }
  return map;
}

/**
 * How many days the ring holds this patch: the matching category rule's own value,
 * else (no rule) the ring's auto-approve value, the third-party one where it is set,
 * else the ring's `deferral_days`. The hold above and the due date of patch
 * compliance (patchCompliance/evaluate.ts) both ask here, so they cannot drift
 * apart. It also answers for a patch that is approved by hand and never held.
 */
export function deferralDaysFor(
  patch: Pick<PatchCandidate, 'category' | 'source'>,
  ringConfig: Pick<ApprovalEvaluationConfig, 'deferralDays'>,
  categoryRuleMap: ReadonlyMap<string, CategoryRule>,
  ringAutoApprove: RingAutoApproveConfig,
): number {
  const rule = patch.category ? categoryRuleMap.get(canonicalizePatchCategory(patch.category)) : undefined;
  if (rule) return rule.deferralDaysOverride ?? ringConfig.deferralDays;
  if (!ringAutoApprove.enabled) return ringConfig.deferralDays;
  return isThirdPartyPatchSource(patch.source)
    ? ringAutoApprove.thirdPartyDeferralDays ?? ringAutoApprove.deferralDays
    : ringAutoApprove.deferralDays;
}

export function isHeldByDeferral(
  patch: PatchCandidate,
  deferralDays: number,
  now: Date,
  source: 'policy' | 'category' | 'ring'
): boolean {
  return deferralHold(patch, deferralDays, now, source).held;
}

/**
 * Whether a patch with no releaseDate may anchor its deferral window on
 * first-seen (device_patches.createdAt) instead of failing closed.
 *
 *  - third-party / custom (#2218): winget and Homebrew carry no vendor date.
 *  - linux (#7800): the agent reads `apt list --upgradable` / `dnf|yum
 *    check-update`, which report a package name and version and never a date,
 *    so EVERY Linux patch lacks one. Failing closed there held every Linux
 *    patch forever under any deferral above 0 — the window could never start.
 *  - microsoft / apple: deliberately NOT included; they keep the fail-closed
 *    hold from #2222 (manual approval releases them). Windows Update normally
 *    supplies LastDeploymentChangeTime (it can be empty), so a Windows patch
 *    without a date is unusual and holding it is the safer failure. Note that the macOS `softwareupdate
 *    -l` collector carries no date either, so on macOS this hold is routine,
 *    not anomalous; #7800 scoped the change to Linux only — extending it to
 *    'apple' is a separate decision.
 */
export function usesFirstSeenDeferralFallback(source: string | null | undefined): boolean {
  return isThirdPartyPatchSource(source) || source === 'linux';
}

/**
 * The deferral rule, once. `until` is when the window ends — null when the
 * patch is held because it cannot prove its age (fail closed, logged).
 * `isHeldByDeferral` is the boolean view of this; never re-derive the window
 * anywhere else.
 */
export function deferralHold(
  patch: PatchCandidate,
  deferralDays: number,
  now: Date,
  source: 'policy' | 'category' | 'ring',
  opts: { quiet?: boolean } = {}
): { held: false } | { held: true; until: Date | null } {
  if (deferralDays <= 0) return { held: false };

  // CAREFUL: new Date('garbage') is a truthy Invalid Date — validity is
  // decided by the Number.isNaN check below, never by `!ageAnchor` alone. A
  // present-but-unparseable releaseDate therefore does NOT fall through to the
  // first-seen fallback; it fails closed (with a log line naming the anchor).
  let anchorLabel = 'releaseDate';
  let ageAnchor: Date | null = patch.releaseDate ? new Date(patch.releaseDate) : null;

  const firstSeenFallback = usesFirstSeenDeferralFallback(patch.source);
  if (!ageAnchor && firstSeenFallback && patch.firstSeenAt) {
    // First-seen fallback for sources whose feed never carries a release date:
    // winget/homebrew (#2218) and Linux apt/dnf/yum (#7800). Without it a configured deferral
    // window held these patches forever. Anchor the window on when this device
    // first reported the patch (device_patches.createdAt) instead — a
    // conservative proxy (never earlier than the vendor release), so the patch
    // is held at least as long as the window intends. Windows and macOS OS
    // patches keep the fail-closed posture below — see
    // usesFirstSeenDeferralFallback for why.
    anchorLabel = 'first-seen (device_patches.createdAt)';
    ageAnchor = new Date(patch.firstSeenAt);
  }

  if (!ageAnchor || Number.isNaN(ageAnchor.getTime())) {
    // Fail closed: with a deferral window configured, a patch without a
    // release date (or usable first-seen fallback) cannot prove its age,
    // consistent with pin rules. The reason names which anchor failed so a
    // broken first-seen fallback (e.g. the column dropped from the select, a
    // malformed timestamp) is distinguishable in logs from the routine
    // "this source has no releaseDate at all" case.
    if (!opts.quiet) {
      const reason = ageAnchor
        ? `its ${anchorLabel} value is unparseable`
        : firstSeenFallback
          ? 'it has no releaseDate and no first-seen fallback timestamp'
          : 'it has no releaseDate';
      console.warn(
        `[PatchApproval] patch ${patch.patchId} held: ${source} deferral of ${deferralDays} day(s) configured but ${reason}, so it cannot prove its age`
      );
    }
    return { held: true, until: null };
  }

  const deferralEnd = new Date(ageAnchor.getTime() + deferralDays * 24 * 60 * 60 * 1000);
  return deferralEnd > now ? { held: true, until: deferralEnd } : { held: false };
}

export interface RingAutoApproveConfig {
  enabled: boolean;
  severities: string[];
  /** Deferral window (days) for OS ring auto-approve. 0 = no deferral. */
  deferralDays: number;
  /** Third-party source-level auto-approve toggle (dual consent with policy sources). */
  thirdPartyApps: boolean;
  /**
   * Third-party hold override; null = inherit deferralDays. Anchored on
   * releaseDate when present, first-seen otherwise (#2218).
   */
  thirdPartyDeferralDays: number | null;
  /** Opt-in: also auto-approve OS patches with no severity rating (#3758). Default false (fail-closed). */
  autoApproveUnrated: boolean;
}

const RECOGNIZED_RING_SEVERITIES = new Set(['critical', 'important', 'moderate', 'low']);

const DISABLED_RING_AUTO_APPROVE: RingAutoApproveConfig = {
  enabled: false,
  severities: [],
  deferralDays: 0,
  thirdPartyApps: false,
  thirdPartyDeferralDays: null,
  autoApproveUnrated: false,
};

/**
 * Parse a ring's `autoApprove` JSONB into a typed config. Tolerant of every
 * historical shape, but FAIL-CLOSED about meaning:
 *  - boolean `true` → enabled, no severities, no third-party → approves nothing
 *  - missing/`{}`/malformed → disabled
 *  - unrecognized severity strings are dropped (never writable through the
 *    schema, and matching them would defeat the thirdPartyApps derivation)
 *  - a PRESENT but invalid `deferralDays` or `thirdPartyDeferralDays` disables
 *    the row entirely — the old coerce turned a malformed hold into "no hold"
 *    (fail-open); disabling is loud (warn + Sentry) so the malformed row is
 *    findable instead of silently approving nothing
 *  - `thirdPartyApps` absent (pre-2026-08 rows and job snapshots frozen before
 *    the backfill): derived as `severities.length > 0`, which reproduces the
 *    old #2218 severity-exemption behavior for rows the write schema accepted,
 *    while keeping malformed `{enabled:true}` rows inert. Present non-boolean
 *    (AI-tool or hand-written rows) → false.
 *
 * `context` names the owning ring/job in the malformed-config logs.
 */
export function parseRingAutoApprove(autoApprove: unknown, context?: string): RingAutoApproveConfig {
  if (autoApprove === true) {
    return { ...DISABLED_RING_AUTO_APPROVE, enabled: true };
  }

  if (!autoApprove || typeof autoApprove !== 'object') {
    return DISABLED_RING_AUTO_APPROVE;
  }

  const config = autoApprove as Record<string, unknown>;
  if (config.enabled !== true) {
    return DISABLED_RING_AUTO_APPROVE;
  }

  const severities = Array.isArray(config.severities)
    ? config.severities.filter(
        (s): s is string => typeof s === 'string' && RECOGNIZED_RING_SEVERITIES.has(s)
      )
    : [];

  let deferralDays = 0;
  if (config.deferralDays !== undefined) {
    const raw = config.deferralDays;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
      return disabledForMalformedField('deferralDays', raw, context);
    }
    deferralDays = raw;
  }

  const thirdPartyApps =
    'thirdPartyApps' in config ? config.thirdPartyApps === true : severities.length > 0;

  // Same fail-closed posture as deferralDays: null/absent = inherit, but a
  // present non-conforming value disables the row rather than silently
  // inheriting (often 0 = approve immediately, the fail-open direction).
  let thirdPartyDeferralDays: number | null = null;
  const rawTp = config.thirdPartyDeferralDays;
  if (rawTp !== undefined && rawTp !== null) {
    if (typeof rawTp !== 'number' || !Number.isInteger(rawTp) || rawTp < 0 || rawTp > 365) {
      return disabledForMalformedField('thirdPartyDeferralDays', rawTp, context);
    }
    thirdPartyDeferralDays = rawTp;
  }

  const autoApproveUnrated = config.autoApproveUnrated === true;

  return { enabled: true, severities, deferralDays, thirdPartyApps, thirdPartyDeferralDays, autoApproveUnrated };
}

/**
 * Malformed auto-approve config degrades to disabled (silently ENABLING
 * auto-approval is the dangerous direction) — but loudly, mirroring the
 * patchJobExecutor posture for malformed snapshot fields: a disabled-by-parse
 * ring otherwise strands its devices in no_approved_patches with nothing
 * pointing at the bad row.
 */
function disabledForMalformedField(
  field: string,
  value: unknown,
  context?: string
): RingAutoApproveConfig {
  const message = `[PatchApproval] ${context ?? 'ring auto-approve config'} has malformed autoApprove.${field}; treating ring auto-approve as disabled`;
  console.warn(`${message}:`, JSON.stringify(value));
  captureException(new Error(message));
  return DISABLED_RING_AUTO_APPROVE;
}
