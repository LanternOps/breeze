import { and, eq, inArray, isNull, SQL } from 'drizzle-orm';
import type { z } from 'zod';
import {
  patchInlineSettingsSchema,
  rebootPromptTextSchemas,
  ringFeatureUpdatesSchema,
  DEFAULT_RING_FEATURE_UPDATES,
  type RingFeatureUpdates,
} from '@breeze/shared/validators';
import { db } from '../db';
import { readOwnPartnerAxisRows } from '../db/partnerAxisRead';
import { captureException } from './sentry';
import {
  configurationPolicies,
  configPolicyFeatureLinks,
  configPolicyEffectiveFeatureLinks,
  configPolicyPatchSettings,
  patchPolicies,
} from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { coerceAppRuleList, type PolicyAppRule } from './patchApprovalEvaluator';
import { resolvePartnerIdForOrg } from '../routes/patches/helpers';

export type PatchInlineSettings = z.infer<typeof patchInlineSettingsSchema>;
export type PatchReferenceClassification =
  | 'valid_ring'
  // A ring row that is disabled: `DELETE /update-rings/:id` is a soft delete
  // (enabled = false), and PATCH can switch `enabled` off (#8678).
  | 'disabled_ring'
  | 'legacy_patch_policy'
  | 'config_policy_uuid'
  | 'missing_target'
  | 'null';

export type PatchEffectiveStatus = 'ok' | 'needs_repair' | 'invalid_reference';

export interface PatchInventoryRow {
  configPolicyId: string;
  configPolicyName: string;
  // null for partner-wide policies (#1724).
  orgId: string | null;
  featureLinkId: string;
  referencedTargetId: string | null;
  classification: PatchReferenceClassification;
  normalizedSettingsPresent: boolean;
  inlineSettingsValid: boolean;
  effectiveStatus: PatchEffectiveStatus;
}

export interface PatchRingResolution {
  classification: PatchReferenceClassification;
  valid: boolean;
  ringId: string | null;
  ringName: string | null;
  categoryRules: Record<string, unknown>[];
  /** Ring category include allowlist / exclude denylist (#2117). API/AI-only. */
  categories: string[];
  excludeCategories: string[];
  autoApprove: Record<string, unknown> | boolean;
  /**
   * The ring's per-app block/pin rules (`patch_policies.app_rules`, #8184),
   * normalised for the evaluator. `[]` for every classification other than
   * `valid_ring`.
   */
  appRules: PolicyAppRule[];
  /**
   * The ring's Windows feature-release policy (`patch_policies.feature_updates`).
   * Block for every classification other than `valid_ring`, and for a stored
   * value that fails the schema (fail closed, reported).
   */
  featureUpdates: RingFeatureUpdates;
  /**
   * The ring's outcome switches (`patch_policies.hold_failing_versions`,
   * `restore_previous_on_missing`, #14133). True (the column default) for
   * every classification other than `valid_ring`.
   */
  holdFailingVersions: boolean;
  restorePreviousOnMissing: boolean;
}

/** A resolution with no usable ring: no ring config of any kind. */
function noRingResolution(
  classification: Exclude<PatchReferenceClassification, 'valid_ring'>,
  valid: boolean
): PatchRingResolution {
  return {
    classification,
    valid,
    ringId: null,
    ringName: null,
    categoryRules: [],
    categories: [],
    excludeCategories: [],
    autoApprove: {},
    appRules: [],
    featureUpdates: DEFAULT_RING_FEATURE_UPDATES,
    holdFailingVersions: true,
    restorePreviousOnMissing: true,
  };
}

/**
 * Normalise a ring row's stored `feature_updates`. The column CHECK only
 * guarantees an object, so a value that fails the shared schema (drift, or a
 * writer that bypassed it) is reported and treated as block — never as allow.
 */
function coerceRingFeatureUpdates(raw: unknown, ringId: string): RingFeatureUpdates {
  const parsed = ringFeatureUpdatesSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const message = `[configPolicyPatching] ring ${ringId} has malformed feature_updates; treating Windows feature updates as blocked`;
  console.warn(`${message}:`, JSON.stringify(raw));
  captureException(new Error(message));
  return DEFAULT_RING_FEATURE_UPDATES;
}

/**
 * Normalise a ring row's stored `app_rules` with the job executor's
 * fail-closed coercion. A non-array value (the column CHECK forbids it, so
 * only reachable through drift) yields no ring rules, reported loudly.
 */
function coerceRingAppRules(raw: unknown, ringId: string): PolicyAppRule[] {
  const context = `[configPolicyPatching] ring ${ringId}`;
  const rules = coerceAppRuleList(raw, context);
  if (rules === null) {
    const message = `${context} has malformed app_rules (not an array); ignoring ring app rules`;
    console.warn(`${message}:`, JSON.stringify(raw));
    captureException(new Error(message));
    return [];
  }
  return rules;
}

export interface PolicyLocalPatchConfig {
  /** The policy this config was loaded FOR — the assigned policy. */
  configPolicyId: string;
  configPolicyName: string;
  // null for partner-wide policies (#1724).
  orgId: string | null;
  featureLinkId: string;
  featurePolicyId: string | null;
  /**
   * The policy that AUTHORED the patch link (#5080). Equal to `configPolicyId`
   * for an authored link; the parent's id when the link is inherited. The
   * scheduler still acts as `configPolicyId` — this is provenance.
   */
  sourcePolicyId: string;
  inherited: boolean;
  settings: PatchInlineSettings;
  ring: PatchRingResolution;
}

export interface PatchInventorySummary {
  total: number;
  ok: number;
  needsRepair: number;
  invalidReference: number;
}

/** Coerce a stored text[] column to a clean string[], tolerating null/garbage. */
function coerceCategoryList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string' && v.length > 0);
}

/**
 * #8030: the restart-prompt text columns are cosmetic, so an invalid stored
 * value (a hand-edited row, a future unvalidated write) must not make the
 * strict parse below throw and take the whole policy's patching down with it.
 * Each field is re-validated on its own; a failing one is nulled (the agent
 * then shows its built-in text) and reported. Mirrors rebootPromptTextFrom on
 * the dispatch path.
 */
export function salvageRebootPromptColumns(
  columns: { rebootPromptTitle: unknown; rebootPromptBody: unknown; rebootPromptButton: unknown },
  featureLinkId: string,
): { rebootPromptTitle: string | null; rebootPromptBody: string | null; rebootPromptButton: string | null } {
  const salvage = (field: 'title' | 'body' | 'button', column: string, value: unknown): string | null => {
    const parsed = rebootPromptTextSchemas[field].safeParse(value);
    if (parsed.success) return parsed.data;
    console.warn(
      `[configPolicyPatching] feature link ${featureLinkId} has an invalid stored ${column}; ignoring it`,
    );
    captureException(
      new Error(`Invalid config_policy_patch_settings.${column} for feature link ${featureLinkId}; ignored`),
    );
    return null;
  };
  return {
    rebootPromptTitle: salvage('title', 'reboot_prompt_title', columns.rebootPromptTitle),
    rebootPromptBody: salvage('body', 'reboot_prompt_body', columns.rebootPromptBody),
    rebootPromptButton: salvage('button', 'reboot_prompt_button', columns.rebootPromptButton),
  };
}

export function normalizePatchInlineSettings(settings: unknown): PatchInlineSettings {
  return patchInlineSettingsSchema.parse(settings ?? {});
}

export function tryNormalizePatchInlineSettings(settings: unknown): {
  valid: boolean;
  settings: PatchInlineSettings;
} {
  const parsed = patchInlineSettingsSchema.safeParse(settings ?? {});
  if (parsed.success) {
    return { valid: true, settings: parsed.data };
  }
  return {
    valid: false,
    settings: normalizePatchInlineSettings({}),
  };
}

/**
 * Normalizes the feature link's stored inline JSON for the load path, but —
 * unlike the bare `tryNormalizePatchInlineSettings` — never *silently*
 * collapses a corrupt document to defaults: zod parses the whole document, so
 * one malformed field (a legacy '2:00' scheduleTime) falls back to defaults for
 * every field, and that must show up in logs and Sentry.
 *
 * Before #8188 this also salvaged the policy-level `apps` rules and
 * `autoApproveDeferralDays` per entry. Both are retired (the Update Ring owns
 * them), so the defaults are now all there is to fall back to.
 */
export function normalizeStoredPatchInlineSettings(
  raw: unknown,
  context: { configPolicyId: string; featureLinkId: string }
): PatchInlineSettings {
  const normalized = tryNormalizePatchInlineSettings(raw);
  if (normalized.valid) return normalized.settings;

  const ident = `config policy ${context.configPolicyId} (feature link ${context.featureLinkId})`;
  console.warn(
    `[configPolicyPatching] Stored patch inline settings failed validation for ${ident}; using defaults`
  );
  captureException(
    new Error(`Stored patch inline settings failed validation for ${ident}; defaults applied`)
  );
  return normalized.settings;
}

/** The partner a configuration policy's patch ring must belong to. */
export async function loadConfigPolicyPartnerId(configPolicyId: string): Promise<string | null> {
  const [policy] = await db
    .select({ partnerId: configurationPolicies.partnerId, orgId: configurationPolicies.orgId })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.id, configPolicyId))
    .limit(1);
  if (!policy) return null;
  if (policy.partnerId) return policy.partnerId;
  return policy.orgId ? resolvePartnerIdForOrg(policy.orgId) : null;
}

export async function resolvePatchPolicyReference(
  // patch_policies is partner-axis (scoped by partner_id, no org_id). Partner-wide
  // config policies (#1724) carry orgId === null; callers resolve a partnerId from
  // the org (or, for a partner-wide policy, derive it directly) before calling here,
  // so a null partnerId short-circuits to the empty/'null' classification just as a
  // missing featurePolicyId does.
  partnerId: string | null,
  featurePolicyId: string | null
): Promise<PatchRingResolution> {
  if (!featurePolicyId || !partnerId) {
    return noRingResolution('null', true);
  }

  // #2822 / #7647. `patch_policies` is partner-axis, and the four routes in
  // routes/configurationPolicies/patchJobs.ts that consume this are
  // requireScope('organization','partner','system'). A plain request-context
  // read under an org-scoped caller used to return zero rows and fall through
  // to `classification: 'missing_target', valid: false` — so the UI reported a
  // perfectly good update ring as "invalid" while the system-scoped scheduler
  // executed the same job. The table's own-partner SELECT branch now makes it
  // legible in place to any context whose own partner is `partnerId`;
  // readOwnPartnerAxisRows only escapes (second pooled connection) for a
  // context that cannot see it. Self-tenanted by the caller-derived
  // `partnerId`, so no cross-partner reach.
  const [patchPolicy] = await readOwnPartnerAxisRows(partnerId, () =>
    db
      .select({
        id: patchPolicies.id,
        kind: patchPolicies.kind,
        name: patchPolicies.name,
        enabled: patchPolicies.enabled,
        categoryRules: patchPolicies.categoryRules,
        categories: patchPolicies.categories,
        excludeCategories: patchPolicies.excludeCategories,
        autoApprove: patchPolicies.autoApprove,
        appRules: patchPolicies.appRules,
        featureUpdates: patchPolicies.featureUpdates,
        holdFailingVersions: patchPolicies.holdFailingVersions,
        restorePreviousOnMissing: patchPolicies.restorePreviousOnMissing,
      })
      .from(patchPolicies)
      .where(and(eq(patchPolicies.id, featurePolicyId), eq(patchPolicies.partnerId, partnerId)))
      .limit(1)
  );

  if (patchPolicy) {
    if (patchPolicy.kind === 'ring') {
      // #8678: a disabled (soft-deleted) ring is gone as far as the ring list
      // and picker are concerned, so it must not keep gating or releasing
      // patches here either. It is an invalid reference like any other:
      // the scheduler skips the policy, manual jobs are refused and device
      // evaluation denies every candidate, until the link is repointed or
      // the ring is re-enabled. Anything but an explicit `true` fails closed.
      if (patchPolicy.enabled !== true) {
        return noRingResolution('disabled_ring', false);
      }
      return {
        classification: 'valid_ring',
        valid: true,
        ringId: patchPolicy.id,
        ringName: patchPolicy.name,
        categoryRules: Array.isArray(patchPolicy.categoryRules) ? patchPolicy.categoryRules : [],
        categories: coerceCategoryList(patchPolicy.categories),
        excludeCategories: coerceCategoryList(patchPolicy.excludeCategories),
        autoApprove: (patchPolicy.autoApprove ?? {}) as Record<string, unknown> | boolean,
        appRules: coerceRingAppRules(patchPolicy.appRules, patchPolicy.id),
        featureUpdates: coerceRingFeatureUpdates(patchPolicy.featureUpdates, patchPolicy.id),
        // NOT NULL DEFAULT true; only an explicit false turns a switch off.
        holdFailingVersions: patchPolicy.holdFailingVersions !== false,
        restorePreviousOnMissing: patchPolicy.restorePreviousOnMissing !== false,
      };
    }
    return noRingResolution('legacy_patch_policy', false);
  }

  const [configPolicy] = await db
    .select({ id: configurationPolicies.id })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.id, featurePolicyId))
    .limit(1);

  if (configPolicy) {
    return noRingResolution('config_policy_uuid', false);
  }

  return noRingResolution('missing_target', false);
}

export async function loadPolicyLocalPatchConfig(
  configPolicyId: string
): Promise<PolicyLocalPatchConfig | null> {
  // EFFECTIVE (#5080). Once the patch scheduler enumerates through the view, a
  // child that inherits its parent's patch link is discovered as a candidate;
  // reading the authored table here would return null and silently skip it.
  // The link id is the parent's when inherited, on purpose — the normalized
  // `config_policy_patch_settings` join below keys on it unchanged.
  const [row] = await db
    .select({
      configPolicyId: configurationPolicies.id,
      configPolicyName: configurationPolicies.name,
      orgId: configurationPolicies.orgId,
      partnerId: configurationPolicies.partnerId,
      featureLinkId: configPolicyEffectiveFeatureLinks.id,
      featurePolicyId: configPolicyEffectiveFeatureLinks.featurePolicyId,
      storedInlineSettings: configPolicyEffectiveFeatureLinks.inlineSettings,
      sourcePolicyId: configPolicyEffectiveFeatureLinks.sourcePolicyId,
      inherited: configPolicyEffectiveFeatureLinks.inherited,
      patchSettings: configPolicyPatchSettings,
    })
    .from(configurationPolicies)
    .innerJoin(
      configPolicyEffectiveFeatureLinks,
      and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configPolicyEffectiveFeatureLinks.featureType, 'patch')
      )
    )
    .leftJoin(
      configPolicyPatchSettings,
      eq(configPolicyPatchSettings.featureLinkId, configPolicyEffectiveFeatureLinks.id)
    )
    .where(eq(configurationPolicies.id, configPolicyId))
    .limit(1);

  if (!row) return null;

  // Every patch setting has a column on config_policy_patch_settings; the
  // link's inline JSON is the fallback for a link with no normalized row.
  const settings = row.patchSettings
    ? normalizePatchInlineSettings({
        sources: row.patchSettings.sources,
        scheduleFrequency: row.patchSettings.scheduleFrequency,
        scheduleTime: row.patchSettings.scheduleTime,
        scheduleDayOfWeek: row.patchSettings.scheduleDayOfWeek ?? undefined,
        scheduleDayOfMonth: row.patchSettings.scheduleDayOfMonth ?? undefined,
        offlineBehavior: row.patchSettings.offlineBehavior,
        rebootPolicy: row.patchSettings.rebootPolicy,
        rebootDelayMinutes: row.patchSettings.rebootDelayMinutes,
        rebootAllowDeferral: row.patchSettings.rebootAllowDeferral,
        rebootMaxDeferrals: row.patchSettings.rebootMaxDeferrals,
        rebootDeferralMinutes: row.patchSettings.rebootDeferralMinutes,
        ...salvageRebootPromptColumns(row.patchSettings, row.featureLinkId),
        rebootSuspendBitLocker: row.patchSettings.rebootSuspendBitLocker,
        exclusiveWindowsUpdate: row.patchSettings.exclusiveWindowsUpdate,
      })
    : normalizeStoredPatchInlineSettings(row.storedInlineSettings, {
        configPolicyId: row.configPolicyId,
        featureLinkId: row.featureLinkId,
      });

  // Partner-wide config policies (#1724) carry partnerId directly and orgId === null;
  // org-scoped policies derive the partner from their org. Prefer the explicit
  // partnerId so partner-wide policies still resolve their (partner-axis) patch ring.
  const partnerId = row.partnerId ?? (row.orgId ? await resolvePartnerIdForOrg(row.orgId) : null);
  if (!partnerId) {
    console.warn(
      `[configPolicyPatching] orphaned org has no partner — cannot resolve patch ring`,
      { orgId: row.orgId, configPolicyId: row.configPolicyId }
    );
    return null;
  }
  const ring = await resolvePatchPolicyReference(partnerId, row.featurePolicyId);

  return {
    configPolicyId: row.configPolicyId,
    configPolicyName: row.configPolicyName,
    orgId: row.orgId,
    featureLinkId: row.featureLinkId,
    featurePolicyId: row.featurePolicyId,
    sourcePolicyId: row.sourcePolicyId,
    inherited: row.inherited,
    settings,
    ring,
  };
}

/**
 * Only the patch sources of many policies, in one read. Same effective link and
 * normalized row as `loadPolicyLocalPatchConfig`; a policy with no
 * `config_policy_patch_settings` row is absent, as such a policy wins no device
 * (`resolvePatchPolicyWinnersForDevices`).
 */
export async function loadPatchPolicySources(
  configPolicyIds: readonly string[]
): Promise<Map<string, PatchInlineSettings['sources']>> {
  if (configPolicyIds.length === 0) return new Map();
  const rows = await db
    .select({
      configPolicyId: configPolicyEffectiveFeatureLinks.configPolicyId,
      sources: configPolicyPatchSettings.sources,
    })
    .from(configPolicyEffectiveFeatureLinks)
    .innerJoin(
      configPolicyPatchSettings,
      eq(configPolicyPatchSettings.featureLinkId, configPolicyEffectiveFeatureLinks.id)
    )
    .where(
      and(
        inArray(configPolicyEffectiveFeatureLinks.configPolicyId, [...configPolicyIds]),
        eq(configPolicyEffectiveFeatureLinks.featureType, 'patch')
      )
    );
  return new Map(rows.map((row) => [row.configPolicyId, normalizePatchInlineSettings({ sources: row.sources }).sources]));
}

export async function backfillMissingPatchSettings(): Promise<{
  repaired: number;
  repairedFromInline: number;
  repairedWithDefaults: number;
}> {
  // AUTHORED (#5080): repairs the normalized row behind each real link. Through
  // the view one parent link would surface once per inheriting child, and this
  // would try to insert the same feature_link_id several times.
  const rows = await db
    .select({
      featureLinkId: configPolicyFeatureLinks.id,
      storedInlineSettings: configPolicyFeatureLinks.inlineSettings,
    })
    .from(configPolicyFeatureLinks)
    .leftJoin(
      configPolicyPatchSettings,
      eq(configPolicyPatchSettings.featureLinkId, configPolicyFeatureLinks.id)
    )
    .where(
      and(
        eq(configPolicyFeatureLinks.featureType, 'patch'),
        isNull(configPolicyPatchSettings.id)
      )
    );

  let repaired = 0;
  let repairedFromInline = 0;
  let repairedWithDefaults = 0;

  for (const row of rows) {
    const normalized = tryNormalizePatchInlineSettings(row.storedInlineSettings);
    await db.insert(configPolicyPatchSettings).values({
      featureLinkId: row.featureLinkId,
      sources: normalized.settings.sources,
      scheduleFrequency: normalized.settings.scheduleFrequency,
      scheduleTime: normalized.settings.scheduleTime,
      scheduleDayOfWeek: normalized.settings.scheduleDayOfWeek,
      scheduleDayOfMonth: normalized.settings.scheduleDayOfMonth,
      offlineBehavior: normalized.settings.offlineBehavior,
      rebootPolicy: normalized.settings.rebootPolicy,
      rebootDelayMinutes: normalized.settings.rebootDelayMinutes,
      rebootAllowDeferral: normalized.settings.rebootAllowDeferral,
      rebootMaxDeferrals: normalized.settings.rebootMaxDeferrals,
      rebootDeferralMinutes: normalized.settings.rebootDeferralMinutes,
      rebootPromptTitle: normalized.settings.rebootPromptTitle,
      rebootPromptBody: normalized.settings.rebootPromptBody,
      rebootPromptButton: normalized.settings.rebootPromptButton,
      rebootSuspendBitLocker: normalized.settings.rebootSuspendBitLocker,
      exclusiveWindowsUpdate: normalized.settings.exclusiveWindowsUpdate,
    });
    repaired += 1;
    if (normalized.valid) repairedFromInline += 1;
    else repairedWithDefaults += 1;
  }

  return { repaired, repairedFromInline, repairedWithDefaults };
}

async function buildPatchInventory(conditions: SQL[]): Promise<PatchInventoryRow[]> {
  // AUTHORED (#5080): the editor-facing "which policies have a broken patch
  // reference" report. It names the policy that must be FIXED, so an inherited
  // copy of a parent's link would report the same defect once per child.
  const rows = await db
    .select({
      configPolicyId: configurationPolicies.id,
      configPolicyName: configurationPolicies.name,
      orgId: configurationPolicies.orgId,
      partnerId: configurationPolicies.partnerId,
      featureLinkId: configPolicyFeatureLinks.id,
      referencedTargetId: configPolicyFeatureLinks.featurePolicyId,
      storedInlineSettings: configPolicyFeatureLinks.inlineSettings,
      patchSettingsId: configPolicyPatchSettings.id,
    })
    .from(configPolicyFeatureLinks)
    .innerJoin(configurationPolicies, eq(configPolicyFeatureLinks.configPolicyId, configurationPolicies.id))
    .leftJoin(configPolicyPatchSettings, eq(configPolicyPatchSettings.featureLinkId, configPolicyFeatureLinks.id))
    .where(and(...conditions));

  const inventory: PatchInventoryRow[] = [];

  // TODO: batch-fetch patch policy references to avoid N+1 queries
  for (const row of rows) {
    // Prefer the policy's own partnerId (set for partner-wide policies, #1724);
    // fall back to deriving it from the org for org-scoped policies.
    const rowPartnerId = row.partnerId ?? (row.orgId ? await resolvePartnerIdForOrg(row.orgId) : null);
    if (!rowPartnerId) {
      console.warn(
        `[configPolicyPatching] orphaned org has no partner — classifying as missing_target`,
        { orgId: row.orgId, configPolicyId: row.configPolicyId }
      );
    }
    const classification = rowPartnerId
      ? (await resolvePatchPolicyReference(rowPartnerId, row.referencedTargetId)).classification
      : 'missing_target';
    const inlineSettingsValid = patchInlineSettingsSchema.safeParse(row.storedInlineSettings ?? {}).success;
    const normalizedSettingsPresent = Boolean(row.patchSettingsId);
    // Every classification except a usable ring or no ring at all is a broken
    // reference the editor must repoint.
    const effectiveStatus: PatchEffectiveStatus =
      classification !== 'valid_ring' && classification !== 'null'
        ? 'invalid_reference'
        : normalizedSettingsPresent && inlineSettingsValid
          ? 'ok'
          : 'needs_repair';

    inventory.push({
      configPolicyId: row.configPolicyId,
      configPolicyName: row.configPolicyName,
      orgId: row.orgId,
      featureLinkId: row.featureLinkId,
      referencedTargetId: row.referencedTargetId,
      classification,
      normalizedSettingsPresent,
      inlineSettingsValid,
      effectiveStatus,
    });
  }

  return inventory;
}

export function summarizePatchInventory(rows: PatchInventoryRow[]): PatchInventorySummary {
  return {
    total: rows.length,
    ok: rows.filter((row) => row.effectiveStatus === 'ok').length,
    needsRepair: rows.filter((row) => row.effectiveStatus === 'needs_repair').length,
    invalidReference: rows.filter((row) => row.effectiveStatus === 'invalid_reference').length,
  };
}

export async function listPatchInventory(auth: AuthContext): Promise<PatchInventoryRow[]> {
  const conditions: SQL[] = [eq(configPolicyFeatureLinks.featureType, 'patch')];
  const orgCond = auth.orgCondition(configurationPolicies.orgId as any);
  if (orgCond) conditions.push(orgCond);

  return buildPatchInventory(conditions);
}

/** @internal System-only — returns unscoped data across all orgs. Do not call from request handlers. */
export async function listAllPatchInventory(): Promise<PatchInventoryRow[]> {
  return buildPatchInventory([eq(configPolicyFeatureLinks.featureType, 'patch')]);
}
