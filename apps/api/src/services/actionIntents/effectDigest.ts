import { createHash } from 'node:crypto';
import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { AI_AGENT_KINDS, type AiAgentKind } from '@breeze/shared';
import type { Database } from '../../db';
import {
  quotes, quoteLines, invoices, invoicePayments, contracts, organizations,
  tickets, partners, aiAgents, configPolicyFeatureLinks, devices,
  notificationChannels, ticketForms, ticketResponseTemplates,
  ticketChecklistTemplates, ticketChecklistTemplateItems,
  softwareCatalog, softwareVersions, softwareInstallMethods, deviceNetworkIsolations, portalBranding,
} from '../../db/schema';
import { PORTAL_TOOL_SENSITIVE_KEYS } from '../portal/portalSensitiveParents';
import type { ApprovalBinding } from '../networkIsolation/service';
import {
  fingerprintSoftwareInstallMethodDependency, fingerprintSoftwareVersionDependency,
} from '../softwareDependencyIdentity';
import { aiOperatorPlanApprovalEffects } from '../../db/schema/aiOperatorPlanApprovals';
import { yaraRuleSets } from '../../db/schema/yara';
import { wispOperationPromotions } from '../../db/schema/wispOperationPromotions';
import { canonicalizeArguments } from './canonicalize';
import { canonicalizeEffectSet } from '@breeze/shared/canonicalize/effectSet';
import { scriptProposals, type ScriptProposalRow } from '../../db/schema/scriptProposals';
import { buildRunScriptSnapshot, runScriptDigestMaterial } from './runScriptSnapshot';
import { fleetEffectMaterial } from './fleetEffectDigest';
import { resolvePatchInstallEligibility } from '../patchEligibility';
import type { ToolExecutionContext, VerifiedRunScript } from '../toolExecutionContext';
import type { VerifiedTopologyDiagnostic } from '../topology/aiDiagnosticEffect';
import { DIAGNOSE_CONNECTIVITY_TOOL_NAME as DIAGNOSE_CONNECTIVITY_TOOL } from './pinnedEffectPolicy';
import {
  drPlanDefinitionMaterial,
  readDrPlanDefinition,
  type DrPlanDefinition,
  type VerifiedDrPlan,
} from '../drPlanDefinition';

/**
 * Effect-digest pinning for tier-3 action intents (spec
 * docs/superpowers/specs/ai-mcp/2026-08-05-tier3-supervised-four-eyes-split-design.md
 * §4.1 / TOCTOU motivation).
 *
 * `argument_digest` (canonicalize.ts) proves the intent's INPUT hasn't changed
 * since approval. It says nothing about the TARGET the input references — an
 * approver can sign off on "run script <id>" and, minutes later inside the
 * approval or release window, someone edits that script's body. The
 * argument_digest is unchanged (the intent still says "run script <id>"), but
 * the approver approved content they never saw. `effect_digest` closes that
 * gap: it hashes the MATERIALIZED content the action will actually operate on
 * at creation time, and both release paths (jobs/intentReleaseWorker.ts and
 * the inline chat release in services/aiAgentSdk.ts) recompute it immediately
 * before execution — a mismatch means the target drifted underneath the
 * approval and the release fails closed (`content_changed`), never executes.
 *
 * SCOPE-INDEPENDENT (changed 2026-08-06). Pinning used to be gated on
 * `approvalScope === 'four_eyes'`, which made the module's own flagship
 * resolver unreachable dead code: `run_script` is classified SUPERVISED
 * (aiGuardrails.ts's TIER3_SUPERVISED_TOOLS), so its resolver could never
 * run. The gap that gate left open is real — a supervised intent still has a
 * self-approval-to-execution window (RELEASE_LEASE_MS, ~10 minutes; 24h for
 * mcp_api), and a script body edited inside it would have executed with the
 * release none the wiser. The window is shorter for supervised than for
 * four_eyes, but it is not zero, and the cost of closing it is one indexed
 * read at intent creation. So: a digest is pinned whenever a resolver EXISTS,
 * regardless of approval scope. `intentService.ts` no longer branches on scope.
 *
 * Resolver map keyed by `tool` (e.g. `run_script`) or `tool:action` (e.g.
 * `manage_quotes:send`) for the multiplexer tools whose `args.action`
 * discriminates the operation. A tool/action pair with no entry has no
 * pinnable effect — computeEffectDigestOutcome returns `not_applicable` and
 * effect_digest stays NULL on the intent, which both release paths treat as
 * "nothing to check" (not a failure).
 *
 * Which four_eyes surfaces are allowed to have no resolver is itself a
 * contract: effectDigestCoverage.contract.test.ts requires every four_eyes
 * tool/action to either appear in EFFECT_DIGEST_RESOLVERS or be listed, with
 * a written reason, in that test's DELIBERATELY_UNPINNED allowlist.
 *
 * DESIGN CHOICE — three outcomes, not two. A resolver can fail to produce
 * material for two structurally different reasons, and the old `string | null`
 * return conflated them with the "no resolver at all" case:
 *
 *   - `not_applicable` — no resolver registered for this tool/action. Expected
 *     and correct; nothing was ever meant to be pinned.
 *   - `unresolved: 'missing_arg'` — a resolver exists but the id argument it
 *     needs is absent or not a string. The intent SHOULD have been pinned.
 *   - `unresolved: 'target_absent'` — a resolver ran but the referenced row
 *     doesn't exist or is soft-deleted (a deleted, or simply typoed, id). The
 *     intent SHOULD have been pinned.
 *
 * All three still store `effect_digest = NULL` — the stored-NULL semantics on
 * the release side are deliberately unchanged. What changed is that the two
 * `unresolved` cases are now OBSERVABLE: intentService.ts emits an
 * `effect_digest_unpinned` audit event carrying the reason, so a surface that
 * silently stopped being pinnable can be counted and alerted on instead of
 * vanishing into an indistinguishable NULL.
 *
 * Creation still only PINS content for later comparison; it does not validate
 * that the target exists — RBAC/existence validation is owned by the tool
 * handler at execution time (both at the inline approval path and, for the
 * durable path, inside executeTool itself). The one asymmetry this creates: if
 * the entity is created/becomes accessible AFTER intent creation but before
 * release, there is no digest to detect that (there was nothing to hash at
 * creation) — acceptable, since that path already goes through the tool
 * handler's own authorization at execution and was never the TOCTOU class this
 * feature targets (a target that existed and was approved, then mutated).
 */

/** What a single resolver produced. `material` is hashed; the other two both
 * mean "nothing to pin", but for reasons the caller must be able to tell
 * apart (see the DESIGN CHOICE note above). */
type ResolverResult =
  | {
      kind: 'material';
      material: string | Buffer;
      /**
       * What the resolver ALREADY resolved in order to produce `material`,
       * for a release path to hand to the tool handler instead of making it
       * read the same rows again (#3409 PR4c-1). Only `run_script` sets it;
       * the creation path drops it (see `computeEffectDigestOutcome`).
       */
      verified?: VerifiedRunScript;
      /** Topology M4-D3: the pinned diagnostic effect (digest attached by resolveEffectDigest). */
      verifiedTopologyDiagnostic?: Omit<VerifiedTopologyDiagnostic, 'effectDigest'>;
      /** Network-isolation W13 (#10101): the episode binding `release_containment` pinned. */
      verifiedIsolationRelease?: ApprovalBinding;
      /** Full-control W16 PR B (#6786): the handler re-derives under its lock (digest attached by resolveEffectDigest). */
      bindsFleetDesign?: true;
      /** execute_dr_plan: the definition hashed (digest attached by resolveEffectDigest). */
      verifiedDrPlan?: DrPlanDefinition;
    }
  | { kind: 'missing_arg' }
  | { kind: 'target_absent' };

/**
 * Thrown ONLY by the proposal branch of the run_script resolver.
 *
 * The rest of this module is total by construction — every unresolvable case
 * returns a sentinel, and intentService stores a NULL digest that both release
 * paths treat as "nothing to check". For an AI-authored script that fail-open
 * is unacceptable (spec §4.5), so this is the one case that aborts intent
 * creation instead.
 */
export class EffectDigestUnresolvableError extends Error {
  constructor(public readonly resolver: string, public readonly detail: string) {
    super(`effect digest for ${resolver} could not be resolved: ${detail}`);
    this.name = 'EffectDigestUnresolvableError';
  }
}

/**
 * Pinned material for a proposal-backed run. Lifecycle state is deliberately
 * absent: release checks status/expiry/supersession/intent_id separately and
 * fails with `proposal_not_runnable`, so an ordinary state change must not
 * masquerade as `content_changed`.
 */
function runScriptProposalDigestMaterial(
  proposal: ScriptProposalRow,
  args: Record<string, unknown>,
): string {
  const deviceIds = Array.isArray(args.deviceIds) ? [...(args.deviceIds as string[])].sort() : [];
  return JSON.stringify({
    proposalId: proposal.id,
    contentDigest: proposal.contentDigest,
    language: proposal.language,
    runAs: proposal.runAs,
    timeoutSeconds: proposal.timeoutSeconds,
    deviceIds,
    scannerVersion: proposal.scannerVersion,
  });
}

/** The codes of a Deny's questions in a tool input (SoftwareListConfirm); null without one. */
function denialConfirm(args: Record<string, unknown>): { takeover: string | null; otherVendors: string | null } | null {
  const confirm = args.confirm && typeof args.confirm === 'object' ? args.confirm as Record<string, unknown> : {};
  const code = (value: unknown) => (typeof value === 'string' && value ? value : null);
  const codes = { takeover: code(confirm.takeover), otherVendors: code(confirm.otherVendors) };
  return codes.takeover || codes.otherVendors ? codes : null;
}

const MISSING_ARG: ResolverResult = { kind: 'missing_arg' };
const TARGET_ABSENT: ResolverResult = { kind: 'target_absent' };
const material = (value: string | Buffer): ResolverResult => ({ kind: 'material', material: value });

/**
 * Outcome of pinning one tool call's effect content.
 *
 * `not_applicable` and `unresolved` BOTH result in a stored NULL digest — the
 * distinction exists so the unresolved cases can be observed at creation
 * time, not so the release paths can branch on them (they can't: only the
 * stored value survives).
 */
export type EffectDigestOutcome =
  | { kind: 'not_applicable' }
  | { kind: 'unresolved'; reason: 'missing_arg' | 'target_absent' }
  | { kind: 'pinned'; digest: string };

/**
 * The intent a digest is for. Most resolvers ignore it: their row is named by the
 * arguments and checked by the handler. A resolver whose target names its own org
 * reads it to refuse a target outside the intent's org, so nothing is pinned for an
 * approver of the wrong org. With no org given, that resolver pins nothing.
 */
export type EffectDigestScope = { intentOrgId?: string };

const EFFECT_DIGEST_RESOLVERS: Record<
  string,
  (args: Record<string, unknown>, database: Database, scope: EffectDigestScope) => Promise<ResolverResult>
> = {
  // run_script (Tier 3, SUPERVISED — see the scope-independence note in the
  // header; this resolver was unreachable until pinning stopped being gated
  // on four_eyes). Pins every field that changes WHAT ACTUALLY EXECUTES, not
  // just the body: `content` alone left `run_as` free to be flipped from
  // `user` to `system` between approval and release with a byte-identical
  // digest.
  //
  // The pinned set — and the reads that produce it — live in
  // runScriptSnapshot.ts rather than inline here: #3409 PR4c-1 makes the
  // digest and dispatch derivable from ONE observation instead of two copies
  // free to drift apart (the release side consumes the snapshot's scope —
  // `computeEffectDigestForRelease` carries it to dispatch; this creation-side
  // call needs only the material).
  // `runScriptDigestMaterial` is a `v: 2` envelope, so a digest pinned before
  // this change can never compare equal to a recomputed one: a pre-PR4c
  // intent fails closed at release rather than revalidating against a
  // narrower pin.
  //
  // `scripts.parameters` (the jsonb column) IS pinned, reversing the earlier
  // exclusion. That exclusion rested on "the handler passes
  // `input.parameters ?? {}` from the tool call, never the column, so the
  // column has no effect on execution" — TRUE before #3409 PR3, FALSE since:
  // the column now drives `scriptNeedsVariableScope` and every per-parameter
  // `tenantVariable` binding at scriptDispatch.ts. Rebinding a parameter to a
  // different variable changes what the device runs with a byte-identical
  // script body, so the column is exactly the kind of drift this module
  // exists to catch. Pinned through the canonical serializer
  // (`canonicalizeScriptParameterDefinitions`), which is schema-normalized and
  // object-key-order independent — a jsonb round trip or a legacy
  // `{name,type}` gaining its materialized defaults is NOT a change, so the
  // spurious-`content_changed` worry the old comment raised does not survive
  // the canonicalization either.
  //
  // The variables themselves are pinned by REFERENCE (variableId + version +
  // isSecret + ownerScope, per (org, key)) and never by value —
  // `effect_digest` is widely readable and must not be reconstructible into
  // tenant plaintext.
  //
  // Filtered to non-deleted scripts, mirroring the handler — a script
  // soft-deleted after approval resolves to `target_absent` here too, which
  // correctly mismatches against the digest pinned at creation (the release
  // fails closed instead of trying to run a deleted script).
  run_script: async (args, database) => {
    // AI script authoring (spec §4.5): a proposal-backed run pins the
    // proposal's immutable material, and an unresolvable proposal ABORTS
    // creation rather than storing a fail-open NULL digest.
    if (typeof args.proposalId === 'string' && args.proposalId.length > 0) {
      const [proposal] = await database
        .select().from(scriptProposals).where(eq(scriptProposals.id, args.proposalId)).limit(1);
      if (!proposal) {
        throw new EffectDigestUnresolvableError('run_script.proposal', `proposal ${args.proposalId} not found`);
      }
      const deviceIds = Array.isArray(args.deviceIds) ? (args.deviceIds as string[]) : [];
      if (deviceIds.length === 0) {
        throw new EffectDigestUnresolvableError('run_script.proposal', 'deviceIds is required');
      }
      return { kind: 'material', material: runScriptProposalDigestMaterial(proposal, args) };
    }
    const built = await buildRunScriptSnapshot(args, database);
    if (built.kind === 'missing_arg') return MISSING_ARG;
    if (built.kind === 'target_absent') return TARGET_ABSENT;
    // The three siblings ride along as `verified` so a caller that also
    // DISPATCHES can execute from the SAME observation the digest was
    // computed over — the scope in particular, whose re-resolution is the
    // fastest-moving part of a run_script release. `computeEffectDigestOutcome`
    // (the CREATION path) projects it back off, so the plaintext-bearing scope
    // never reaches a caller that has no use for it.
    return {
      kind: 'material',
      material: runScriptDigestMaterial(built.snapshot),
      verified: { snapshot: built.snapshot, scriptRow: built.scriptRow, scope: built.scope },
    };
  },

  // run_script_on_targets — Tool Catalog W06 (#5221, plan Decision 5): the
  // flow fleet built-in, parked for approval with its device list FROZEN in
  // the intent arguments. Pins the snapshot built for exactly those devices
  // (the run_script material: content, run context, parameter definitions,
  // device orgs, variable references) plus the canonical parameters, the
  // EFFECTIVE run context, the offline policy and the sorted device ids
  // (fleetEffectDigest.ts). MANDATORY (pinnedEffectPolicy.ts): creation
  // refuses an unresolved digest and release refuses a missing one. The
  // snapshot rides along as `verified`, which the release worker hands to the
  // built-in so dispatch runs from the observation the digest compared.
  run_script_on_targets: async (args, database) => {
    const deviceIds = Array.isArray(args.deviceIds) ? args.deviceIds.filter((d): d is string => typeof d === 'string') : [];
    if (deviceIds.length === 0) return MISSING_ARG;
    const built = await buildRunScriptSnapshot({ scriptId: args.scriptId, deviceIds }, database);
    if (built.kind === 'missing_arg') return MISSING_ARG;
    if (built.kind === 'target_absent') return TARGET_ABSENT;
    const runAs = typeof args.runAs === 'string' ? args.runAs : built.snapshot.script.runAs;
    return {
      kind: 'material',
      material: fleetEffectMaterial({
        snapshot: built.snapshot,
        parameters: args.parameters ?? {},
        runAs,
        offlinePolicy: args.whenOffline === 'skip' ? 'skip' : 'queue',
        deviceIds,
      }),
      verified: { snapshot: built.snapshot, scriptRow: built.scriptRow, scope: built.scope },
    };
  },

  // diagnose_connectivity (Tier 3, SUPERVISED) — topology M4 Task 4 / M4-D3
  // (#6000). Pins the deterministic executable effect of ONE fixed-recipe
  // diagnostic: the materialized proposal (explicit origin/context/family and
  // the immutable proposal expiry) plus the compiled plan's origin identity,
  // destinations, steps, limits and dependency versions — see
  // topology/aiDiagnosticEffect.ts for exactly what is and is not pinned.
  // Auth-free by construction (M4-D3 "scoped loading → pure extraction";
  // live authorization happens at release). The digest is REQUIRED for this
  // tool (`requiresPinnedEffectDigest`): creation refuses an unresolved one
  // and both release paths refuse a missing one instead of treating NULL as
  // "nothing to check".
  [DIAGNOSE_CONNECTIVITY_TOOL]: async (args, database) => {
    // Loaded on demand: the topology planning graph is irrelevant to every other resolver.
    const { resolveTopologyDiagnosticEffect } = await import('../topology/aiDiagnosticEffect');
    const resolved = await resolveTopologyDiagnosticEffect(args, database);
    if (resolved.kind !== 'material') return resolved.kind === 'missing_arg' ? MISSING_ARG : TARGET_ABSENT;
    return { kind: 'material', material: resolved.material, verifiedTopologyDiagnostic: resolved.verified };
  },

  // operator_plan (Tier 3, FOUR_EYES) — Recipe Library spec §6.4. Unlike the
  // m365_/google_ surfaces (DELIBERATELY_UNPINNED: their target lives in
  // someone else's system) everything this tool references is a LOCAL row, so
  // the release path can prove the approved effect rows have not moved. The
  // pin is mandatory (`requiresPinnedEffectDigest`). Material is the canonical
  // effect set over the stored rows, the same canonicalizer
  // `effect_set_digest` uses; a malformed set (no rows, bad ordinals) is
  // `target_absent`, never a throw.
  operator_plan: async (args, database) => {
    const taskId = typeof args.taskId === 'string' ? args.taskId : null;
    const planRevision = typeof args.planRevision === 'number' ? args.planRevision : null;
    if (!taskId || planRevision === null) return MISSING_ARG;

    const rows = await database
      .select({
        ordinal: aiOperatorPlanApprovalEffects.ordinal,
        toolName: aiOperatorPlanApprovalEffects.toolName,
        provider: aiOperatorPlanApprovalEffects.provider,
        targetId: aiOperatorPlanApprovalEffects.targetId,
        accountExternalId: aiOperatorPlanApprovalEffects.accountExternalId,
        argumentDigest: aiOperatorPlanApprovalEffects.argumentDigest,
      })
      .from(aiOperatorPlanApprovalEffects)
      .where(and(
        eq(aiOperatorPlanApprovalEffects.taskId, taskId),
        eq(aiOperatorPlanApprovalEffects.planRevision, planRevision),
      ))
      .orderBy(asc(aiOperatorPlanApprovalEffects.ordinal));
    if (rows.length === 0) return TARGET_ABSENT;

    // Loaded on demand: planApproval pulls the db + outbox graph.
    const { rowsToDigestProjection } = await import('../aiOperator/planApproval');
    try {
      return material(canonicalizeEffectSet({ taskId, planRevision, effects: rowsToDigestProjection(rows) }));
    } catch {
      return TARGET_ABSENT;
    }
  },

  // Full-control W12 (#6782, quorum QW3, W12-D12) — a supervised software deployment. The approver signs off on
  // installing ONE package: a version (its URL / S3 object, checksum, install args, detection, scripts) or a catalog
  // item's enabled winget / Homebrew methods. Pin the same dependency fingerprint the deployment stores and retry
  // re-checks, so a version or method edited (or a method added / disabled) between approval and release changes the
  // digest and the release fails closed instead of installing something the approver never saw.
  'manage_software_deployments:create': async (args, database) => {
    const versionId = typeof args.softwareVersionId === 'string' ? args.softwareVersionId : null;
    const catalogId = typeof args.catalogId === 'string' ? args.catalogId : null;
    if (versionId && !catalogId) {
      const [row] = await database
        .select({ version: softwareVersions, catalog: softwareCatalog })
        .from(softwareVersions)
        .innerJoin(softwareCatalog, eq(softwareVersions.catalogId, softwareCatalog.id))
        .where(and(eq(softwareVersions.id, versionId), isNull(softwareCatalog.deletedAt)))
        .limit(1);
      if (!row) return TARGET_ABSENT;
      return material(JSON.stringify({ kind: 'version', fingerprint: fingerprintSoftwareVersionDependency(row.version, row.catalog) }));
    }
    if (catalogId && !versionId) {
      const [catalog] = await database
        .select()
        .from(softwareCatalog)
        .where(and(eq(softwareCatalog.id, catalogId), isNull(softwareCatalog.deletedAt)))
        .limit(1);
      if (!catalog) return TARGET_ABSENT;
      const methods = await database
        .select()
        .from(softwareInstallMethods)
        .where(and(eq(softwareInstallMethods.catalogId, catalogId), eq(softwareInstallMethods.enabled, true)))
        .orderBy(asc(softwareInstallMethods.id));
      return material(JSON.stringify({
        kind: 'catalog',
        versionMode: args.versionMode === 'exact' ? 'exact' : 'latest',
        requestedVersion: typeof args.requestedVersion === 'string' ? args.requestedVersion : null,
        methods: methods.map((m) => fingerprintSoftwareInstallMethodDependency(m, catalog)),
      }));
    }
    return MISSING_ARG;
  },

  // W06 (#6776) hard deletes. The approver signs off on deleting a specific
  // row by its CONTENT, so pin the content fields (not just updated_at):
  // an edit between approval and release changes the digest and the release
  // fails closed instead of destroying a different template than was approved.
  'manage_ticket_forms:delete': async (args, database) => {
    const id = typeof args.id === 'string' ? args.id : null;
    if (!id) return MISSING_ARG;
    const [row] = await database.select().from(ticketForms).where(eq(ticketForms.id, id)).limit(1);
    if (!row) return TARGET_ABSENT;
    return material(JSON.stringify({
      name: row.name, description: row.description, categoryId: row.categoryId,
      fields: row.fields, titleTemplate: row.titleTemplate, descriptionIntro: row.descriptionIntro,
      defaultPriority: row.defaultPriority, defaultTags: row.defaultTags, showInPortal: row.showInPortal,
      isActive: row.isActive, version: row.version, updatedAt: row.updatedAt.toISOString(),
    }));
  },

  'manage_ticket_response_templates:delete': async (args, database) => {
    const id = typeof args.id === 'string' ? args.id : null;
    if (!id) return MISSING_ARG;
    const [row] = await database
      .select().from(ticketResponseTemplates).where(eq(ticketResponseTemplates.id, id)).limit(1);
    if (!row) return TARGET_ABSENT;
    return material(JSON.stringify({
      name: row.name, body: row.body, category: row.category, isActive: row.isActive,
      updatedAt: row.updatedAt.toISOString(),
    }));
  },

  // Items are separate rows (item edits do not always bump the template's
  // updated_at), so they are hashed explicitly, ordered for stability.
  'manage_ticket_checklist_templates:delete': async (args, database) => {
    const id = typeof args.id === 'string' ? args.id : null;
    if (!id) return MISSING_ARG;
    const [row] = await database
      .select().from(ticketChecklistTemplates).where(eq(ticketChecklistTemplates.id, id)).limit(1);
    if (!row) return TARGET_ABSENT;
    const items = await database
      .select({
        id: ticketChecklistTemplateItems.id, label: ticketChecklistTemplateItems.label,
        detail: ticketChecklistTemplateItems.detail, sortOrder: ticketChecklistTemplateItems.sortOrder,
      })
      .from(ticketChecklistTemplateItems)
      .where(eq(ticketChecklistTemplateItems.templateId, id))
      .orderBy(ticketChecklistTemplateItems.sortOrder, ticketChecklistTemplateItems.id);
    return material(JSON.stringify({
      name: row.name, description: row.description, instructions: row.instructions,
      isActive: row.isActive, updatedAt: row.updatedAt.toISOString(), items,
    }));
  },

  // manage_quotes:send: pin the quote's revision (updated_at) plus a
  // deterministic snapshot of its line items — a header-only updated_at
  // covers header edits, but line edits (add/remove/reprice) don't always
  // bump quotes.updated_at (line mutations are separate rows), so the lines
  // are hashed explicitly. Ordered by (sortOrder, id) so the material is
  // stable regardless of row-fetch order.
  'manage_quotes:send': async (args, database) => {
    const quoteId = typeof args.quoteId === 'string' ? args.quoteId : null;
    if (!quoteId) return MISSING_ARG;
    const [quote] = await database
      .select({ updatedAt: quotes.updatedAt })
      .from(quotes)
      .where(eq(quotes.id, quoteId))
      .limit(1);
    if (!quote) return TARGET_ABSENT;
    const lines = await database
      .select({
        id: quoteLines.id,
        quantity: quoteLines.quantity,
        unitPrice: quoteLines.unitPrice,
        lineTotal: quoteLines.lineTotal,
        sortOrder: quoteLines.sortOrder,
      })
      .from(quoteLines)
      .where(eq(quoteLines.quoteId, quoteId))
      .orderBy(quoteLines.sortOrder, quoteLines.id);
    return material(JSON.stringify({ updatedAt: quote.updatedAt.toISOString(), lines }));
  },

  // manage_invoices issue/void/record_payment: pin the invoice's revision.
  // `void` was classified four_eyes alongside its three siblings
  // (aiGuardrails.ts's TIER3_FOUR_EYES_ACTIONS) but shipped with no resolver
  // — it takes the same `invoiceId` and resolveInvoiceUpdatedAt handles it
  // unchanged. effectDigestCoverage.contract.test.ts now fails on a repeat of
  // that omission.
  'manage_invoices:issue': async (args, database) => resolveInvoiceUpdatedAt(args.invoiceId, database),
  'manage_invoices:void': async (args, database) => resolveInvoiceUpdatedAt(args.invoiceId, database),
  'manage_invoices:record_payment': async (args, database) => resolveInvoiceUpdatedAt(args.invoiceId, database),
  // manage_invoices:void_payment addresses a PAYMENT, not the invoice
  // directly (args carries only `paymentId` — see aiToolsBilling.ts's
  // MANAGE_INVOICES_REQUIRED_PARAMS). Resolve the owning invoice through the
  // payment row first.
  'manage_invoices:void_payment': async (args, database) => {
    const paymentId = typeof args.paymentId === 'string' ? args.paymentId : null;
    if (!paymentId) return MISSING_ARG;
    const [payment] = await database
      .select({ invoiceId: invoicePayments.invoiceId })
      .from(invoicePayments)
      .where(eq(invoicePayments.id, paymentId))
      .limit(1);
    if (!payment) return TARGET_ABSENT;
    return resolveInvoiceUpdatedAt(payment.invoiceId, database);
  },

  // manage_contracts activate/cancel: pin the contract's revision.
  'manage_contracts:activate': async (args, database) => resolveContractUpdatedAt(args.contractId, database),
  'manage_contracts:cancel': async (args, database) => resolveContractUpdatedAt(args.contractId, database),

  // manage_contracts:generate_invoice (full-control W14 PR B, #6784; four-eyes, quorum QW1/QW9, PR B quorum
  // QB1-QB3). Pins the WHOLE computed invoice the next billing run would create: the period, the currency, every
  // line's quantity / unit price / tax flag / total and its overage leg, subtotal / tax / total, auto-issue and the
  // recipients the auto-issue email goes to (contractInvoicePreview.ts mirrors generateDueInvoice without writing).
  // A device added, a catalog price or tax rate edited, the billing contact changed, auto-issue switched or the
  // period billed in the meantime all change it, and the release refuses (content_changed). Mandatory per action
  // (pinnedEffectPolicy.ts). Loaded on demand: the preview pulls the contract and catalog service graph, which this
  // module (imported by the release worker) must not load eagerly. The preview reads through the ambient context,
  // which every call site of this module runs system-scoped (the manage_patches:install caller obligation).
  'manage_contracts:generate_invoice': async (args) => {
    const contractId = typeof args.contractId === 'string' ? args.contractId : null;
    if (!contractId) return MISSING_ARG;
    if (!UUID_RE.test(contractId)) return TARGET_ABSENT;
    const { previewDueInvoice, previewDigestMaterial, ContractInvoicePreviewNotFound } = await import('../contractInvoicePreview');
    try {
      return material(previewDigestMaterial(await previewDueInvoice(contractId)));
    } catch (err) {
      if (err instanceof ContractInvoicePreviewNotFound) return TARGET_ABSENT;
      throw err;
    }
  },

  // manage_org_portal_settings:set_sensitive_access (full-control W18 PR B, #6789; four-eyes, Decision 2). Pins the
  // org, the requested flags and the row's CURRENT value of every sensitive, permission and parent flag (a missing row
  // pins as the defaults, all off; a missing or deleted org does not pin). A flag changed after approval, including a child that a requested parent would now
  // activate, gives another digest and the release refuses. Mandatory per action (pinnedEffectPolicy.ts).
  'manage_org_portal_settings:set_sensitive_access': async (args, database) => {
    const orgId = typeof args.orgId === 'string' ? args.orgId.toLowerCase() : null;
    const flags = args.flags && typeof args.flags === 'object' && !Array.isArray(args.flags) ? args.flags as Record<string, unknown> : null;
    if (!orgId || !flags) return MISSING_ARG;
    const keys = PORTAL_TOOL_SENSITIVE_KEYS as readonly string[];
    const requested = Object.entries(flags);
    if (requested.length === 0 || requested.some(([key, value]) => !keys.includes(key) || typeof value !== 'boolean')) return MISSING_ARG;
    if (!UUID_RE.test(orgId)) return TARGET_ABSENT;
    // A missing or deleted org has nothing to approve (its stale portal row must not pin).
    const [org] = await database
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(eq(organizations.id, orgId), isNull(organizations.deletedAt)))
      .limit(1);
    if (!org) return TARGET_ABSENT;
    const [row] = await database
      .select(Object.fromEntries(PORTAL_TOOL_SENSITIVE_KEYS.map((key) => [key, portalBranding[key]])))
      .from(portalBranding)
      .where(eq(portalBranding.orgId, orgId))
      .limit(1);
    const current = Object.fromEntries(PORTAL_TOOL_SENSITIVE_KEYS.map((key) => [key, row?.[key] === true]));
    return material(canonicalJson({ v: 1, orgId, requested: Object.fromEntries(requested), current }));
  },

  // manage_software_inventory:remove (#8959 W7; supervised, one approver, OD-6). Pins what the approver read: the
  // organization, the title (name and vendor), keepRemoving and the device ids the AI proposed from the preview,
  // deduplicated and sorted. Nothing live is hashed: the run reads only these ids at release and never widens
  // them, and a device that left the organization or the caller's sites since is dropped or refused by the
  // removal service, never added. Mandatory per action, so an intent without this pin never runs. An
  // organization other than the intent's, or a deleted one, pins nothing.
  'manage_software_inventory:remove': async (args, database, { intentOrgId }) => {
    const orgId = typeof args.orgId === 'string' ? args.orgId.toLowerCase() : null;
    const name = typeof args.softwareName === 'string' && args.softwareName.length > 0 ? args.softwareName : null;
    const rawIds = Array.isArray(args.deviceIds) ? args.deviceIds : [];
    if (!orgId || !name || rawIds.length === 0) return MISSING_ARG;
    if (!UUID_RE.test(orgId) || rawIds.some((id) => typeof id !== 'string' || !UUID_RE.test(id))) return TARGET_ABSENT;
    if (!intentOrgId || intentOrgId.toLowerCase() !== orgId) return TARGET_ABSENT;
    const [org] = await database
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(eq(organizations.id, orgId), isNull(organizations.deletedAt)))
      .limit(1);
    if (!org) return TARGET_ABSENT;
    const deviceIds = [...new Set((rawIds as string[]).map((id) => id.toLowerCase()))].sort(cmp);
    return material(canonicalJson({
      v: 1,
      orgId,
      softwareName: name,
      vendor: typeof args.vendor === 'string' && args.vendor.length > 0 ? args.vendor : null,
      keepRemoving: args.keepRemoving === true,
      deviceIds,
      // Only when there is one, so an approval filed before this field keeps its pin.
      ...(denialConfirm(args) ? { confirm: denialConfirm(args) } : {}),
    }));
  },

  // manage_software_inventory:deny (#15430). Pins the organization, the title and the codes of the questions that the
  // approver read the answers to. The state behind a code is not read here: the Deny works the code out again when it
  // runs, and a changed state brings a new question, which needs a new approval.
  'manage_software_inventory:deny': async (args, _database, { intentOrgId }) => {
    const name = typeof args.softwareName === 'string' && args.softwareName.length > 0 ? args.softwareName : null;
    if (!name) return MISSING_ARG;
    const orgId = intentOrgId?.toLowerCase();
    if (!orgId || (typeof args.orgId === 'string' && args.orgId.toLowerCase() !== orgId)) return TARGET_ABSENT;
    return material(canonicalJson({
      v: 1,
      orgId,
      softwareName: name,
      vendor: typeof args.vendor === 'string' && args.vendor.length > 0 ? args.vendor : null,
      confirm: denialConfirm(args),
    }));
  },

  // manage_ai_agent_schedules:delete (full-control W16 PR B, #6786; four-eyes). Pins the row and every override's
  // contents: a baseline delete cascades them and cannot be undone (scheduleDeleteDigest.ts). Mandatory per action.
  'manage_ai_agent_schedules:delete': async (args, database) => {
    const scheduleId = typeof args.scheduleId === 'string' ? args.scheduleId.toLowerCase() : null;
    if (!scheduleId) return MISSING_ARG;
    if (!UUID_RE.test(scheduleId)) return TARGET_ABSENT;
    const { scheduleDeleteDigestMaterial } = await import('./scheduleDeleteDigest');
    const pinned = await scheduleDeleteDigestMaterial(scheduleId, database);
    return pinned ? material(canonicalJson(pinned)) : TARGET_ABSENT;
  },

  // manage_fleet_designs:apply / :rollback (full-control W16 PR B, #6786; four-eyes, Decision 5). The state apply and
  // rollback resolve against, read with no auth (fleetDesign/applyTargets.ts). Both release paths verify in an earlier
  // transaction than the one that writes, so a match also carries the digest to the handler, which re-derives it under
  // the report-run lock (`verifiedFleetDesignBinding`). Mandatory per action. A design
  // outside the intent's org pins nothing, so no approver of another org can pass it.
  'manage_fleet_designs:apply': async (args, database, { intentOrgId }) => {
    if (typeof args.reportRunId !== 'string' || !args.approval) return MISSING_ARG;
    if (!intentOrgId) return TARGET_ABSENT;
    const { fleetDesignApplyDigestMaterial } = await import('./fleetDesignDigest');
    const pinned = await fleetDesignApplyDigestMaterial(args, intentOrgId, database);
    return pinned ? { kind: 'material', material: canonicalJson(pinned), bindsFleetDesign: true } : TARGET_ABSENT;
  },
  'manage_fleet_designs:rollback': async (args, database, { intentOrgId }) => {
    if (typeof args.reportRunId !== 'string') return MISSING_ARG;
    if (!intentOrgId) return TARGET_ABSENT;
    const { fleetDesignRollbackDigestMaterial } = await import('./fleetDesignDigest');
    const pinned = await fleetDesignRollbackDigestMaterial(args, intentOrgId, database);
    return pinned ? { kind: 'material', material: canonicalJson(pinned), bindsFleetDesign: true } : TARGET_ABSENT;
  },

  // W15: one real Pax8 order, with local destination / billing inputs pinned. Vendor rates are
  // live assertions at release; this resolver deliberately loads the ordering graph only on demand.
  'manage_pax8_orders:submit': async (args, database) => {
    const orderId = typeof args.orderId === 'string' ? args.orderId : null;
    if (!orderId) return MISSING_ARG;
    if (!UUID_RE.test(orderId)) return TARGET_ABSENT;
    const { pax8OrderDigestMaterial, serializePax8OrderMaterial } = await import('./pax8OrderDigest');
    const pinned = await pax8OrderDigestMaterial(database, orderId);
    return pinned ? material(serializePax8OrderMaterial(pinned)) : TARGET_ABSENT;
  },

  // manage_accounting_sync push / push_bulk (full-control W14 PR B, #6784; four-eyes, QW1, PR B quorum QB4/QB5):
  // every input of what lands in the books — the invoice and its lines, the destination connection and payload
  // settings, the invoice / customer / item mapping rows, and the customer's and items' payload inputs
  // (accountingPushDigest.ts). push_bulk pins each invoice in sorted id order; an unknown id pins as null. The
  // handler pushes synchronously at release (never queued), so the pin binds the push that runs. Mandatory.
  'manage_accounting_sync:push': async (args, database) => {
    const invoiceId = typeof args.invoiceId === 'string' ? args.invoiceId : null;
    const provider = typeof args.provider === 'string' ? args.provider : null;
    if (!invoiceId || !provider) return MISSING_ARG;
    if (!UUID_RE.test(invoiceId)) return TARGET_ABSENT;
    const { accountingPushMaterial } = await import('./accountingPushDigest');
    const pinned = await accountingPushMaterial(database, invoiceId, provider);
    if (!pinned) return TARGET_ABSENT;
    return material(canonicalJson({ v: 1, provider, push: pinned }));
  },
  'manage_accounting_sync:push_bulk': async (args, database) => {
    const provider = typeof args.provider === 'string' ? args.provider : null;
    const ids = Array.isArray(args.invoiceIds)
      ? [...new Set(args.invoiceIds.filter((id): id is string => typeof id === 'string'))].sort()
      : [];
    if (!provider || ids.length === 0) return MISSING_ARG;
    const { accountingPushMaterial } = await import('./accountingPushDigest');
    const pushes: Array<[string, Record<string, unknown> | null]> = [];
    for (const id of ids) {
      pushes.push([id, UUID_RE.test(id) ? await accountingPushMaterial(database, id, provider) : null]);
    }
    if (pushes.every(([, m]) => m === null)) return TARGET_ABSENT;
    return material(canonicalJson({ v: 1, provider, pushes }));
  },

  // manage_ai_agents (P2-5, #4192) — registered under the WHOLE-TOOL key, not
  // `manage_ai_agents:authorize_supervised_key`. The tool is a member of BOTH
  // TIER3_FOUR_EYES_ACTIONS and the whole-tool TIER3_FOUR_EYES_TOOLS fail-safe,
  // so effectDigestCoverage.contract.test.ts enumerates TWO surfaces; the
  // action→tool fallback in effectDigestResolverKey means one whole-tool entry
  // covers both, and any future action of this tool is pinned by default rather
  // than shipping unpinned.
  //
  // The TOCTOU: the approver signs off on "grant <opKey> to org X's <kind>
  // agent". The arguments stay byte-identical for the whole (up to 24h, mcp_api)
  // approval window while the authority set underneath them moves — somebody
  // edits `actAssets.supervisedActionKeys`, or the org row is created/disabled
  // so the grant lands on a DIFFERENT row than the one reviewed. Pinning the
  // org row's identity plus its sorted key list makes exactly those drifts a
  // `content_changed` failure. Sorted because array order in jsonb is
  // storage-incidental, and a reorder is not a change of authority.
  //
  // A MISSING org row is pinned as `orgAgentId: null`, NOT reported as
  // TARGET_ABSENT: "this org has no row of its own and runs off the partner
  // baseline" is a real, reviewable state, and the grant's first act is to
  // clone a row into it (Task 15). Returning TARGET_ABSENT would store NULL and
  // leave precisely the appear-under-the-approval case undetected.
  //
  // ORG AXIS ONLY, one read, on the caller's own connection. The PARTNER
  // ceiling is deliberately NOT pinned: reading an `org_id IS NULL` row needs
  // `readWithPartnerAxisVisibility`, which opens a SECOND pooled connection
  // while the creation transaction still holds the first (the #1105 class this
  // module's header forbids), and it is invisible to an org-scoped creator
  // anyway — it would pin as "absent" at creation and as "present" at release,
  // failing every promotion. The ceiling is re-checked fail-closed at execution
  // under the graduation advisory lock, together with the feature flag, the
  // human origin and live eligibility (Task 15), so it is covered by a live
  // re-validation rather than by this pin.
  //
  // `args.orgId` is an ADDRESS, never an authority: it is set from the
  // authenticated org at creation, `createActionIntent` rejects
  // `args.orgId !== intent.orgId` (there BECAUSE both creation paths — the
  // promote route and the chat/MCP `tool()` declaration — funnel through it),
  // and the executor re-asserts the same equality UNCONDITIONALLY before
  // writing. It exists here only because a resolver receives `(args, database)`
  // and has no other way to name the org whose keys are being changed — both
  // release paths recompute inside `withSystemDbAccessContext`, which carries
  // no ambient org. The read predicates on org_id explicitly for the same
  // reason every loader in this codebase does: RLS passes unconditionally
  // under a system context.
  //
  // THIS PIN IS NOT A CROSS-TENANT CONTROL, and nothing may be built on the
  // idea that it is. It fails closed on a forged `orgId` only for an
  // ORG-scoped creator (creation reads no row → pins null; release reads the
  // real row → `content_changed`). A PARTNER-scoped caller passes
  // `breeze_has_org_access` for every org beneath the partner, so a forged
  // SIBLING org id reads that sibling's real row at creation and the SAME row
  // at release: the digest MATCHES and `content_changed` never fires. The
  // equality checks above are the control; this resolver only pins drift in
  // the authority set.
  manage_ai_agents: async (args, database) => {
    const orgId = typeof args.orgId === 'string' && args.orgId.length > 0 ? args.orgId : null;
    const kind = typeof args.kind === 'string' && (AI_AGENT_KINDS as readonly string[]).includes(args.kind)
      ? (args.kind as AiAgentKind)
      : null;
    const opKey = typeof args.opKey === 'string' && args.opKey.length > 0 ? args.opKey : null;
    if (!orgId || !kind || !opKey) return MISSING_ARG;

    // #12956 W03a (plan D7): the Wisp lane records a promotion in
    // `wisp_operation_promotions` and never touches the ordinary key list, so
    // its authority set is the promotion HISTORY of this operation for the
    // org: how many promotions were ever recorded and how many of them are
    // revoked. Every grant adds one to the first and every revoke (operator or
    // merge) adds one to the second, and nothing else changes either: the
    // table's guard trigger allows no update but a revoke, once and final, no
    // move of `org_id`/`op_key`, and no delete but the tenant's own erasure.
    // So the pair never returns to an earlier value, and any grant or revoke
    // while the request waits fails the release `content_changed`, including
    // a grant followed by its revoke, which leaves "no unrevoked row" exactly
    // as before (a pin of the unrevoked id alone would match again there). No
    // clock is involved: an order by `promoted_at` would depend on the
    // database clock never stepping back.
    //
    // The promotion executor (`aiAgents/supervisedKeyGrant.ts`) recomputes
    // this digest through `computeEffectDigestForRelease` again under the
    // operation lock, immediately before its insert, and refuses
    // `content_changed` on a difference: the release's own check below runs
    // before that lock, and a revoke takes no operation lock.
    //
    // Counts only: whether a promotion is valid is decided by
    // `wisp/promotions.ts` at its own points of use, never here. The ordinary
    // lane (no `lane`, or any other value) is unchanged below.
    if (args.lane === 'wisp') {
      const [history] = await database
        .select({
          recorded: sql<number>`count(*)::int`,
          revoked: sql<number>`count(${wispOperationPromotions.revokedAt})::int`,
        })
        .from(wispOperationPromotions)
        .where(and(
          eq(wispOperationPromotions.orgId, orgId),
          eq(wispOperationPromotions.opKey, opKey),
        ));
      return material(JSON.stringify({
        orgId,
        kind,
        opKey,
        lane: 'wisp',
        promotionsRecorded: Number(history?.recorded ?? 0),
        promotionsRevoked: Number(history?.revoked ?? 0),
      }));
    }

    const [orgAgent] = await database
      .select({ id: aiAgents.id, actAssets: aiAgents.actAssets })
      .from(aiAgents)
      .where(and(
        eq(aiAgents.orgId, orgId),
        eq(aiAgents.kind, kind),
        isNull(aiAgents.disabledAt),
      ))
      .limit(1);

    return material(JSON.stringify({
      orgId,
      kind,
      opKey,
      orgAgentId: orgAgent?.id ?? null,
      // `supervisedActionKeys` is OPTIONAL (#3827) — a row written before that
      // wave carries no such key and must read as "authorizes nothing".
      orgKeys: [...(orgAgent?.actAssets?.supervisedActionKeys ?? [])].sort(),
    }));
  },

  // manage_organizations:update_org: pin the org's CURRENT status — the
  // field an approver's mental model of "what am I updating" is most likely
  // to be invalidated by (e.g. someone else suspended/churned the org while
  // this update sat in the approval queue). NOTE this pair is input-aware
  // (aiGuardrails.ts's resolveApprovalScope): it is four_eyes when `status`
  // is present and SUPERVISED for a plain rename. Since pinning is now
  // scope-independent, the supervised rename branch is pinned too — a
  // rename whose org changed status mid-lease fails closed, which is the
  // intended reading of "the thing you approved is not the thing you'd be
  // acting on".
  'manage_organizations:update_org': async (args, database) => {
    const orgId = typeof args.orgId === 'string' ? args.orgId : null;
    if (!orgId) return MISSING_ARG;
    const [org] = await database
      .select({ status: organizations.status })
      .from(organizations)
      .where(and(eq(organizations.id, orgId), isNull(organizations.deletedAt)))
      .limit(1);
    if (!org) return TARGET_ABSENT;
    return material(org.status);
  },

  // manage_policy_feature_link:update (RMM-QA-176 D9). Escalates to Tier 3 on
  // INPUT content — a `maintenance` feature link is the canonical
  // monitoring-suppression source — so it is enumerated in
  // TIER3_INPUT_AWARE_ACTIONS and therefore needs a pin like any other
  // four_eyes surface.
  //
  // The TOCTOU shape is the reason this is not optional: the approver signs
  // off on "update link L to these settings", and within the approval window
  // (up to 24h on mcp_api) L's CURRENT settings can be edited by someone else
  // — a different featureType, a different linked feature policy, a wider
  // window — while the intent's own arguments stay byte-identical.
  //
  // Pins CONTENT (featureType + featurePolicyId + inlineSettings) rather than
  // `updated_at`, following manage_tickets:move_org: content is exactly what
  // the approver evaluated, and a write that rewrites a row to the same values
  // is not a change the approver needs to re-see.
  'manage_policy_feature_link:update': async (args, database) => {
    const featureLinkId = typeof args.featureLinkId === 'string' ? args.featureLinkId : null;
    if (!featureLinkId) return MISSING_ARG;
    const [link] = await database
      .select({
        featureType: configPolicyFeatureLinks.featureType,
        featurePolicyId: configPolicyFeatureLinks.featurePolicyId,
        inlineSettings: configPolicyFeatureLinks.inlineSettings,
      })
      .from(configPolicyFeatureLinks)
      .where(eq(configPolicyFeatureLinks.id, featureLinkId))
      .limit(1);
    if (!link) return TARGET_ABSENT;
    return material(JSON.stringify({
      featureType: link.featureType,
      featurePolicyId: link.featurePolicyId,
      inlineSettings: link.inlineSettings,
    }));
  },

  // manage_patches:install (Tier 3, SUPERVISED) — AI patch agent W02 (#5748).
  // The pinned content is the ELIGIBILITY VERDICT for (deviceId, patchIds…)
  // under the device's CURRENT org, ring and policy — never the `patches`
  // catalog row: `patches` is a GLOBAL vendor catalog re-synced on a schedule,
  // so hashing its `updated_at` would fail closed on routine syncs — the exact
  // trap recorded for `manage_patches:rollback` in
  // effectDigestCoverage.contract.test.ts. A patch that was deferred,
  // category-blocked, superseded, un-approved, or whose device changed ring or
  // org between approval and release therefore changes the digest and the
  // worker refuses the release with `content_changed`. `resolvedAt` is
  // deliberately NOT part of the material (it moves on every recompute).
  //
  // The org comes off the device row read through the caller's `database`,
  // never off the tool input (an intent's arguments carry no orgId, and if
  // they did, the approver's org is what `revalidateRelease` checks — this
  // pin is about the CONTENT). `resolvePatchInstallEligibility` reads through
  // the ambient `db`, which every call site of this module (creation
  // transaction, release worker, inline chat release) runs system-scoped —
  // the same caller obligation the run_script resolver's `opts.database`
  // carries.
  'manage_patches:install': async (args, database) => {
    const deviceIds = Array.isArray(args.deviceIds) ? args.deviceIds : null;
    const deviceId = deviceIds?.length === 1 && typeof deviceIds[0] === 'string' ? deviceIds[0] : null;
    const patchIds = Array.isArray(args.patchIds) ? args.patchIds.filter((p): p is string => typeof p === 'string') : [];
    if (!deviceId || patchIds.length === 0) return MISSING_ARG;
    const [device] = await database
      .select({ orgId: devices.orgId })
      .from(devices)
      .where(eq(devices.id, deviceId))
      .limit(1);
    if (!device) return TARGET_ABSENT;
    const verdict = await resolvePatchInstallEligibility({ deviceId, orgId: device.orgId, patchIds });
    return material(JSON.stringify({
      v: 1,
      orgId: device.orgId,
      ringId: verdict.ringId,
      eligible: verdict.eligible.map((e) => e.patchId).sort(),
      ineligible: verdict.ineligible.map((e) => `${e.patchId}:${e.reason}`).sort(),
    }));
  },

  // remediate_vulnerability (Tier 3, SUPERVISED): the approver sees how many
  // findings install and how many are skipped, and why. The run works that out
  // again, so without a pin a patch approved in the meantime would install on
  // devices the card had listed as skipped (#14577). Pins the device and patch
  // of every install and every skip reason, from the same plan the run uses.
  // As with manage_patches:install, not the version: a newer version of the
  // same patch row is judged by the hold checks. System-scoped like that one.
  remediate_vulnerability: async (args) => {
    const ids = Array.isArray(args.deviceVulnerabilityIds) ? args.deviceVulnerabilityIds : [];
    if (ids.length === 0 || !ids.every((id): id is string => typeof id === 'string' && UUID_RE.test(id))) return MISSING_ARG;
    // Loaded here: this module is imported by every intent path.
    const { remediationEffect } = await import('../vulnerabilityRemediation');
    return material(JSON.stringify({ v: 1, findings: await remediationEffect(ids.map((id) => id.toLowerCase())) }));
  },

  // manage_tickets:move_org — re-tenanting a ticket. Pins the ticket's
  // CURRENT org and status, deliberately NOT `tickets.updated_at`: a ticket's
  // updated_at bumps on every comment and SLA touch, so pinning it would
  // manufacture `content_changed` on any busy ticket that merely got a reply
  // during the (up to 24h, mcp_api) approval window. org + status is what
  // actually invalidates "move ticket X out of org A": somebody else already
  // moved it, or it closed out from under the approver.
  'manage_tickets:move_org': async (args, database) => {
    const ticketId = typeof args.ticketId === 'string' ? args.ticketId : null;
    if (!ticketId) return MISSING_ARG;
    const [ticket] = await database
      .select({ orgId: tickets.orgId, status: tickets.status })
      .from(tickets)
      .where(eq(tickets.id, ticketId))
      .limit(1);
    if (!ticket) return TARGET_ABSENT;
    return material(JSON.stringify({ orgId: ticket.orgId, status: ticket.status }));
  },

  // manage_notification_channels:delete (full-control W02, #6756; four_eyes
  // per QV3) — pins the channel's IDENTITY (name, type, org/partner scope),
  // deliberately NOT updated_at: a `test` run or a delivery-status write
  // touches the row without changing which channel the approvers agreed to
  // destroy. The destination lives in notification_channel_configs and is
  // destroyed with the channel, so a repointed destination does not change
  // what the delete does. A rename or re-scope does: the approvers signed
  // off on "delete <name>", and that name now identifies something else.
  'manage_notification_channels:delete': async (args, database) => {
    const channelId = typeof args.channelId === 'string' ? args.channelId : null;
    if (!channelId) return MISSING_ARG;
    const [channel] = await database
      .select({
        name: notificationChannels.name,
        type: notificationChannels.type,
        orgId: notificationChannels.orgId,
        partnerId: notificationChannels.partnerId,
      })
      .from(notificationChannels)
      .where(eq(notificationChannels.id, channelId))
      .limit(1);
    if (!channel) return TARGET_ABSENT;
    return material(JSON.stringify(channel));
  },

  // execute_dr_plan — the approver approves "execute plan <id>", and the
  // execution runs the plan's groups. Pins the whole definition the execution
  // will consume (drPlanDefinition.ts): plan revision and status plus every
  // group, in execution order, with devices, dependency and restore
  // configuration. The release hands that exact definition to the handler,
  // and execution creation re-checks it under the plan row lock.
  execute_dr_plan: async (args, database) => {
    const planId = typeof args.planId === 'string' ? args.planId : null;
    if (!planId) return MISSING_ARG;
    const definition = await readDrPlanDefinition(planId, database);
    if (!definition) return TARGET_ABSENT;
    return { kind: 'material', material: drPlanDefinitionMaterial(definition), verifiedDrPlan: definition };
  },

  // delete_tenant — soft-deletes a PARTNER (arg is snake_case `tenant_id`,
  // not orgId). Pins name + status rather than updated_at: the handler
  // requires a confirmation phrase spelled `delete <tenant_name> permanently`,
  // so a rename between approval and release means the approver confirmed a
  // name that no longer identifies this tenant; and a status that already
  // moved to churned/suspended means somebody else acted first. Both are
  // near-immutable in practice, so the spurious-failure surface is minimal.
  delete_tenant: async (args, database) => {
    const tenantId = typeof args.tenant_id === 'string' ? args.tenant_id : null;
    if (!tenantId) return MISSING_ARG;
    const [partner] = await database
      .select({ name: partners.name, status: partners.status })
      .from(partners)
      .where(and(eq(partners.id, tenantId), isNull(partners.deletedAt)))
      .limit(1);
    if (!partner) return TARGET_ABSENT;
    return material(JSON.stringify({ name: partner.name, status: partner.status }));
  },

  // confirm_memory / retract_memory (Wisp W03; registry tier 3, FOUR_EYES like
  // operator_plan). The approver signs off on a block REFERENCE (`blockId`);
  // pin the block itself so one edited, superseded, retracted or re-owned
  // between approval and release fails closed. Both tools touch the same row,
  // so they share one resolver.
  confirm_memory: (args, database) => resolveMemoryBlockMaterial(args.blockId, database),
  retract_memory: (args, database) => resolveMemoryBlockMaterial(args.blockId, database),

  // ioc_hunt:sweep (#6268, W05-7). The approver approves a PREVIEW: its
  // previewDigest (computed under the requester's own context over the
  // eligible targets and the set shas) plus the sets' published bytes. Pins
  // both, so a set republished between approval and release is
  // content_changed here, and a target change is refused by createSweep
  // itself (SWEEP_SCOPE_CHANGED: previewDigest re-proved under the rebuilt
  // auth, or more targets than expectedDeviceCount). Resolvers get no auth,
  // so caller-scoped eligibility is carried only by previewDigest.
  'ioc_hunt:sweep': async (args, database) => {
    const orgId = typeof args.orgId === 'string' && UUID_RE.test(args.orgId) ? args.orgId.toLowerCase() : null;
    const previewDigest = typeof args.previewDigest === 'string' && /^[0-9a-f]{64}$/.test(args.previewDigest)
      ? args.previewDigest
      : null;
    const ids = Array.isArray(args.ruleSetIds) ? args.ruleSetIds : [];
    if (!orgId || !previewDigest || ids.length === 0 || !ids.every((id) => typeof id === 'string' && UUID_RE.test(id))) {
      return MISSING_ARG;
    }
    const setIds = [...new Set((ids as string[]).map((id) => id.toLowerCase()))].sort();
    const rows = await database
      .select({
        id: yaraRuleSets.id,
        enabled: yaraRuleSets.enabled,
        publishedVersion: yaraRuleSets.publishedVersion,
        publishedSha256: yaraRuleSets.publishedSha256,
      })
      .from(yaraRuleSets)
      // Only sets usable in the sweep's org (its own, partner-wide, built-in):
      // a foreign org's set pins as absent, never as material.
      .where(and(inArray(yaraRuleSets.id, setIds), or(eq(yaraRuleSets.orgId, orgId), isNull(yaraRuleSets.orgId))));
    const byId = new Map(rows.map((r) => [r.id.toLowerCase(), r]));
    const pins: Array<{ id: string; version: number; sha256: string }> = [];
    for (const id of setIds) {
      const row = byId.get(id);
      if (!row || !row.enabled || row.publishedVersion === null || !row.publishedSha256) return TARGET_ABSENT;
      pins.push({ id, version: row.publishedVersion, sha256: row.publishedSha256 });
    }
    return material(canonicalizeArguments({ v: 1, orgId, previewDigest, pins }));
  },

  // ioc_hunt:import_iocs (#6268). Pins the set's draft and published
  // versions, so a set edited or republished between approval and release is
  // content_changed, and a digest of the IOC list (also immutable in the
  // intent's arguments; pinned here so the effect names exactly what is added).
  'ioc_hunt:import_iocs': async (args, database) => {
    const ruleSetId = typeof args.ruleSetId === 'string' && UUID_RE.test(args.ruleSetId) ? args.ruleSetId.toLowerCase() : null;
    const iocs = Array.isArray(args.iocs) ? args.iocs : [];
    const wellFormed = iocs.every((ioc) => {
      const o = (ioc && typeof ioc === 'object' ? ioc : null) as Record<string, unknown> | null;
      return !!o && typeof o.kind === 'string' && typeof o.value === 'string';
    });
    if (!ruleSetId || iocs.length === 0 || !wellFormed) return MISSING_ARG;
    const [set] = await database
      .select({ currentVersion: yaraRuleSets.currentVersion, publishedVersion: yaraRuleSets.publishedVersion })
      .from(yaraRuleSets)
      .where(eq(yaraRuleSets.id, ruleSetId))
      .limit(1);
    if (!set) return TARGET_ABSENT;
    const sorted = iocs
      .map((ioc) => ({ kind: (ioc as { kind: string }).kind, value: (ioc as { value: string }).value }))
      // Code-point order, not localeCompare: the digest is recomputed at release,
      // possibly on another host, and must not depend on its ICU locale.
      .sort((a, b) => cmp(a.kind, b.kind) || cmp(a.value, b.value));
    const iocDigest = createHash('sha256').update(canonicalizeArguments({ iocs: sorted })).digest('hex');
    return material(canonicalizeArguments({
      v: 1,
      ruleSetId,
      currentVersion: set.currentVersion,
      publishedVersion: set.publishedVersion ?? 0,
      iocDigest,
    }));
  },

  // release_containment (Tier 3, four-eyes) — network-isolation W13 (#10101,
  // spec §3.8 "Approval binding"). It pins the episode's binding
  // `{orgId, deviceId, isolationId, generation}` and nothing else.
  // - An extend or a release by someone else makes a new generation, and an
  //   org move changes orgId. Either one before release is `content_changed`.
  // - Agent progress at the same generation (applied → verified, a journal
  //   tick) leaves the approval valid.
  // - The secret, expiry and reason are not pinned. The argument digest
  //   already pins the reason.
  // The pin is required (pinnedEffectPolicy.ts): creation refuses an episode
  // it cannot pin, and release refuses a missing digest. On a match the
  // release path hands the handler this binding (`verifiedIsolationRelease`).
  // `releaseNetworkIsolation` re-checks it under the episode lock, which
  // closes the window between this read and the release.
  //
  // The release paths read under a system context, so the query names the
  // device as well as the id, and the row is checked again here. A wrong or
  // RLS-blind read can never pin another device's episode.
  release_containment: async (args, database) => {
    if (typeof args.isolationId !== 'string' || typeof args.deviceId !== 'string') return MISSING_ARG;
    if (!UUID_RE.test(args.isolationId) || !UUID_RE.test(args.deviceId)) return TARGET_ABSENT;
    const isolationId = args.isolationId.toLowerCase();
    const deviceId = args.deviceId.toLowerCase();
    const [row] = await database
      .select({
        id: deviceNetworkIsolations.id,
        orgId: deviceNetworkIsolations.orgId,
        deviceId: deviceNetworkIsolations.deviceId,
        generation: deviceNetworkIsolations.generation,
      })
      .from(deviceNetworkIsolations)
      .where(and(eq(deviceNetworkIsolations.id, isolationId), eq(deviceNetworkIsolations.deviceId, deviceId)))
      .limit(1);
    if (!row || row.id.toLowerCase() !== isolationId || row.deviceId.toLowerCase() !== deviceId) return TARGET_ABSENT;
    const binding: ApprovalBinding = { orgId: row.orgId, deviceId: row.deviceId, isolationId: row.id, generation: row.generation };
    return { kind: 'material', material: canonicalJson({ v: 1, ...binding }), verifiedIsolationRelease: binding };
  },
};

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** JSON with object keys sorted at every depth, so a jsonb round trip never changes the pin. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.keys(value as Record<string, unknown>).sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

async function resolveMemoryBlockMaterial(blockIdArg: unknown, database: Database): Promise<ResolverResult> {
  const blockId = typeof blockIdArg === 'string' ? blockIdArg : null;
  if (!blockId) return MISSING_ARG;
  // A non-uuid would make Postgres throw (22P02); no such block can exist.
  if (!UUID_RE.test(blockId)) return TARGET_ABSENT;
  // Loaded on demand: memoryService pulls the db + audit graph. The read lives
  // there (the single-caller contract), through the caller's database handle.
  const { readMemoryBlockForEffectDigest } = await import('../wisp/memoryService');
  const block = await readMemoryBlockForEffectDigest(database, blockId);
  if (!block) return TARGET_ABSENT;
  return material(JSON.stringify({
    v: 1,
    id: block.id,
    tenantPartnerId: block.tenantPartnerId,
    ownerKind: block.ownerKind,
    ownerUserId: block.ownerUserId,
    ownerOrgId: block.ownerOrgId,
    blockType: block.blockType,
    subjectKey: block.subjectKey,
    confidence: block.confidence,
    status: block.status,
    supersededById: block.supersededById,
    updatedAt: block.updatedAt.toISOString(),
    contentSha256: createHash('sha256').update(canonicalJson(block.content)).digest('hex'),
  }));
}

async function resolveInvoiceUpdatedAt(
  invoiceIdArg: unknown,
  database: Database,
): Promise<ResolverResult> {
  const invoiceId = typeof invoiceIdArg === 'string' ? invoiceIdArg : null;
  if (!invoiceId) return MISSING_ARG;
  const [invoice] = await database
    .select({ updatedAt: invoices.updatedAt })
    .from(invoices)
    .where(eq(invoices.id, invoiceId))
    .limit(1);
  if (!invoice?.updatedAt) return TARGET_ABSENT;
  return material(invoice.updatedAt.toISOString());
}

async function resolveContractUpdatedAt(
  contractIdArg: unknown,
  database: Database,
): Promise<ResolverResult> {
  const contractId = typeof contractIdArg === 'string' ? contractIdArg : null;
  if (!contractId) return MISSING_ARG;
  const [contract] = await database
    .select({ updatedAt: contracts.updatedAt })
    .from(contracts)
    .where(eq(contracts.id, contractId))
    .limit(1);
  if (!contract?.updatedAt) return TARGET_ABSENT;
  return material(contract.updatedAt.toISOString());
}

export { requiresPinnedEffectDigest } from './pinnedEffectPolicy';

/** The resolver key a given tool/action pair dispatches to, or null when the
 * surface is unpinnable. Exported so the coverage contract test can ask "does
 * this four_eyes surface resolve to anything?" without duplicating the
 * `tool:action` → `tool` fallback precedence. */
export function effectDigestResolverKey(toolName: string, action?: string): string | null {
  if (action && EFFECT_DIGEST_RESOLVERS[`${toolName}:${action}`]) return `${toolName}:${action}`;
  if (EFFECT_DIGEST_RESOLVERS[toolName]) return toolName;
  return null;
}

/**
 * Resolves and hashes a tool call's materialized effect content, returning
 * which of the three outcomes occurred (see EffectDigestOutcome). `database`
 * is required, not imported ambiently: callers pass their own already-imported
 * `db` (../../db) singleton. `db`'s methods proxy through the request-scoped
 * AsyncLocalStorage context (see db/index.ts's withDbAccessContext), so
 * passing that SAME singleton reference is what makes "compute inside the
 * creation transaction" work — the digest read lands on whatever transaction
 * the caller currently has open, without this module needing to import
 * '../../db' (and its real Postgres client construction) itself. Tests just
 * pass a fake `database`.
 *
 * ONE NUANCE since #3409 PR4c-1 (Task 3b): run_script's snapshot loads the
 * tenant-variable scope through `loadTenantVariableScope`, and hands it THIS
 * SAME `database` as `opts.database` so the load rides the caller's connection
 * too. `loadTenantVariableScope`'s default path deliberately escapes to a
 * genuinely fresh system context (see tenantVariableResolution.ts for why
 * resolution must not depend on which of the five DISPATCH call sites is
 * ambient); taking that escape here would acquire a SECOND pooled connection
 * while the creation transaction still holds the first — the #1105
 * connection-hold class. Reusing the caller's connection is sound only because
 * every call site of this module is already system-scoped, which is the
 * caller obligation `opts.database` carries and `loadTenantVariableScope`
 * checks inside its `opts.database` branch — note that branch sits AFTER the
 * empty-`orgIds` short-circuit, so a script referencing no variables never
 * reaches the check (it issues no query either, so there is nothing to scope).
 *
 * The import graph therefore still reaches '../../db' transitively (through
 * tenantVariableResolution), and effectDigest.test.ts seams that ONE function.
 * The seam does not avoid LOADING the db module — `importOriginal()` loads it
 * — it avoids needing a live database and a real system-scoped context behind
 * it. Everything else still resolves purely against the injected `database`.
 */
export async function computeEffectDigestOutcome(
  toolName: string,
  args: Record<string, unknown>,
  database: Database,
  scope: EffectDigestScope = {},
): Promise<EffectDigestOutcome> {
  const resolved = await resolveEffectDigest(toolName, args, database, scope);
  // Project `verified` back off. The creation path has no dispatch to feed and
  // no business holding decrypted tenant plaintext one property access away —
  // narrowing the declared return type alone would leave the object carrying
  // it at runtime.
  return resolved.outcome.kind === 'pinned'
    ? { kind: 'pinned', digest: resolved.outcome.digest }
    : resolved.outcome;
}

/**
 * Everything one resolver produced: the outcome the creation path stores, plus
 * the material a RELEASE path can execute from without reading it again.
 */
async function resolveEffectDigest(
  toolName: string,
  args: Record<string, unknown>,
  database: Database,
  scope: EffectDigestScope,
): Promise<{
  outcome: EffectDigestOutcome;
  verified?: VerifiedRunScript;
  verifiedTopologyDiagnostic?: VerifiedTopologyDiagnostic;
  verifiedIsolationRelease?: ApprovalBinding;
  verifiedFleetDesignBinding?: { digest: string };
  verifiedDrPlan?: VerifiedDrPlan;
}> {
  const action = typeof args.action === 'string' ? args.action : undefined;
  const key = effectDigestResolverKey(toolName, action);
  if (!key) return { outcome: { kind: 'not_applicable' } };

  const result = await EFFECT_DIGEST_RESOLVERS[key]!(args, database, scope);
  if (result.kind !== 'material') return { outcome: { kind: 'unresolved', reason: result.kind } };

  const digest = createHash('sha256').update(result.material).digest('hex');
  return {
    outcome: { kind: 'pinned', digest },
    verified: result.verified,
    ...(result.verifiedTopologyDiagnostic
      ? { verifiedTopologyDiagnostic: { ...result.verifiedTopologyDiagnostic, effectDigest: digest } }
      : {}),
    ...(result.verifiedIsolationRelease ? { verifiedIsolationRelease: result.verifiedIsolationRelease } : {}),
    ...(result.bindsFleetDesign ? { verifiedFleetDesignBinding: { digest } } : {}),
    ...(result.verifiedDrPlan ? { verifiedDrPlan: { digest, definition: result.verifiedDrPlan } } : {}),
  };
}

/** What a release path gets back: the digest to compare, and — when the
 *  resolver produced one — the verified material to EXECUTE from. */
export type EffectDigestReleaseResult = {
  /**
   * The pinned digest, or null for BOTH unpinnable outcomes. Flattened
   * deliberately: a release path compares this against the stored column,
   * where `not_applicable` and `unresolved` are indistinguishable by
   * construction (both stored NULL). Only the CREATION path
   * (`computeEffectDigestOutcome`, used by intentService.ts) can still observe
   * the distinction, and it is the only caller that needs to.
   */
  digest: string | null;
  /** Absent unless the resolver resolved something a handler can reuse. */
  context?: ToolExecutionContext;
};

/**
 * The RELEASE-path recompute (#3409 PR4c-1) — the sibling of
 * `computeEffectDigestOutcome`, which stays the CREATION path.
 *
 * Both release paths (jobs/intentReleaseWorker.ts and the inline chat release
 * in services/aiAgentSdk.ts) already read the target in order to recompute the
 * digest. Before this existed they then threw that read away and let the tool
 * handler read it AGAIN at dispatch — which reopens precisely the check/use
 * window the digest exists to close: everything the digest just proved
 * unchanged could change between the comparison and the handler's own query.
 *
 * So this returns the digest AND the resolved material, and the caller hands
 * the latter to `executeTool` as its `ToolExecutionContext`. `context` is
 * optional: a caller that ignores it gets exactly the digest comparison and
 * nothing else, so a release path that has no handler to feed (or a tool with
 * no reusable material) needs no separate entry point.
 *
 * The context is returned even on a MISMATCH (the digest is what decides), so
 * a caller must compare first and only then dispatch. Both call sites fail
 * closed before reaching `executeTool`, and their tests pin that.
 */
export async function computeEffectDigestForRelease(
  toolName: string,
  args: Record<string, unknown>,
  database: Database,
  scope: EffectDigestScope = {},
): Promise<EffectDigestReleaseResult> {
  const resolved = await resolveEffectDigest(toolName, args, database, scope);
  const digest = resolved.outcome.kind === 'pinned' ? resolved.outcome.digest : null;
  if (resolved.verified) return { digest, context: { verifiedRunScript: resolved.verified } };
  if (resolved.verifiedTopologyDiagnostic) {
    return { digest, context: { verifiedTopologyDiagnostic: resolved.verifiedTopologyDiagnostic } };
  }
  if (resolved.verifiedIsolationRelease) {
    return { digest, context: { verifiedIsolationRelease: resolved.verifiedIsolationRelease } };
  }
  if (resolved.verifiedFleetDesignBinding) {
    return { digest, context: { verifiedFleetDesignBinding: resolved.verifiedFleetDesignBinding } };
  }
  if (resolved.verifiedDrPlan) return { digest, context: { verifiedDrPlan: resolved.verifiedDrPlan } };
  return { digest };
}

/**
 * Single source of truth for "this intent carries a pinned digest that the
 * release path must revalidate".
 *
 * The two release call sites used to test the stored value independently and
 * DIVERGED on `undefined`: jobs/intentReleaseWorker.ts tested
 * `intent.effectDigest !== null` (an `undefined` from a narrower row shape
 * would enter the branch, recompute, and fail closed with a spurious
 * `content_changed`), while services/aiAgentSdk.ts tested truthiness (the
 * same `undefined` would skip the check entirely — failing OPEN). Neither
 * behavior should depend on which file you happen to be reading. Non-empty
 * string, or it isn't pinned.
 */
export function hasPinnedDigest(intent: { effectDigest?: string | null }): boolean {
  return typeof intent.effectDigest === 'string' && intent.effectDigest.length > 0;
}

// Exported for effectDigest.test.ts and effectDigestCoverage.contract.test.ts
// — lets tests enumerate/target specific resolvers without hardcoding the
// tool/action key strings twice.
export const __EFFECT_DIGEST_RESOLVER_KEYS = Object.keys(EFFECT_DIGEST_RESOLVERS);
