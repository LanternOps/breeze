import { z } from 'zod';
import { ALERT_SEVERITIES } from '../constants';
import { retiredAiModelField } from './retiredAiModelFields';
import {
  AI_AGENT_KINDS,
  AI_AGENT_LIMIT_DEFAULTS,
  AI_AGENT_MODES,
  AI_ALERT_VERDICT_CLASSIFICATIONS,
  ANALYSIS_FINDING_SEVERITIES,
  allowedModesForKind,
  type AlertVerdictOutcome,
  type AnalysisOutcome,
} from '../types/aiAgents';
import { WISP_RESTART_SERVICE_NAMES_MAX, isWispLiteralServiceName } from '../types/wispAutonomy';

const TOOL_REF = /^[a-z0-9_]+(:[a-z0-9_]+)?$/;

/**
 * The most entries an agent's `toolAllowlist` may hold, on create, update and
 * preview. A payload bound, not a policy: it stops a hand-written client from
 * storing an unbounded list. `agentToolGrants.contract.test.ts` (API) keeps it
 * above everything the capability picker can select, with 25% headroom, so the
 * catalog outgrowing it fails CI in the wave that grows it. The picker
 * (`CapabilityPicker.tsx`) refuses growth past it and the save-error mapping
 * (`agentErrors.ts`) quotes it when the API refuses (#13113, #13236).
 */
export const AI_AGENT_TOOL_ALLOWLIST_MAX = 1024;

/**
 * The longest a single `toolAllowlist` entry may be. With the entry count this
 * bounds a stored list's bytes; without it only the request body limit did.
 * The longest flow tool name is 54 characters (`flow__` plus a 48-character
 * slug); the API contract test asserts every catalog key fits.
 */
export const AI_AGENT_TOOL_REF_MAX_LENGTH = 128;

/**
 * The most enabled manual flows the capability picker offers as selectable
 * `flow__<slug>` entries (`useAgentToolCatalog.ts`). This is the picker's
 * selectable-entry limit, which the allowlist bound must hold; a run exposes
 * fewer (`MAX_AGENT_FLOW_TOOLS` in the API's flow tool resolver).
 */
export const AGENT_PICKER_FLOW_ENTRIES_MAX = 100;

const toolAllowlistEntry = z.string().max(AI_AGENT_TOOL_REF_MAX_LENGTH).regex(TOOL_REF);

// Every nested policy object is declared ONCE as a defaults-free "fields"
// schema, from which two variants are derived:
//
//   * the create variant  — `.partial().transform(fill defaults)`, so a create
//     body still materializes a complete object;
//   * the patch variant   — `.partial()` and nothing else, so a PATCH carries
//     exactly the keys the caller sent.
//
// Deriving both from one shape is what keeps them from drifting. The split
// exists because Zod applies a field's `.default()` even when the surrounding
// object is optional: with per-field defaults, `PATCH {protectedResources:
// {paths:[...]}}` parsed to a FULL object with `services` and `registryKeys`
// reset to `[]` — silently erasing an act-mode agent's guardrails. Same class
// of bug reset `limits` siblings and dropped `triggers` site/group scoping,
// widening an agent's blast radius.
//
// The patch variants only stop the validator inventing values. The update
// service must still deep-merge them onto the stored jsonb, or writing the
// column replaces it wholesale.

const limitsFields = z.object({
  maxDevicesPerRun: z.number().int().min(1).max(50),
  maxConcurrentRuns: z.number().int().min(1).max(10),
  maxRunsPerHour: z.number().int().min(1).max(500),
  maxTurnsPerRun: z.number().int().min(1).max(100),
  maxBudgetCentsPerRun: z.number().int().min(1).max(5000),
  maxBudgetCentsPerDay: z.number().int().min(1).max(100000),
  wallClockSeconds: z.number().int().min(30).max(1800),
  maxFleetPercentPerDay: z.number().int().min(1).max(100),
  maxActionsPerRun: z.number().int().min(1).max(10),
  maxPolicyDecisionsPerDay: z.number().int().min(1).max(200),
  // Circuit-breaker threshold (wave 6 PR 2, #3828). Bounded 1-10 with NO
  // 0-disables value — see AiAgentLimits.maxConsecutiveFailures's docstring.
  maxConsecutiveFailures: z.number().int().min(1).max(10),
  // Verdict-profile admission caps (phase 2 P2-1) — see
  // AiAgentLimits.maxVerdictRunsPerHour's docstring.
  maxVerdictRunsPerHour: z.number().int().min(1).max(2000),
  maxConcurrentVerdictRuns: z.number().int().min(1).max(20),
  verdictBudgetCentsPerRun: z.number().int().min(1).max(50),
  // Sweep-profile admission caps (phase 2 P2-2) — see
  // AiAgentLimits.maxConcurrentSweepRuns's docstring.
  maxConcurrentSweepRuns: z.number().int().min(1).max(10),
  maxSweepRunsPerHour: z.number().int().min(1).max(200),
  sweepBudgetCentsPerRun: z.number().int().min(5).max(100),
  sweepMaxTurns: z.number().int().min(3).max(20),
  // Narrative-profile admission caps (phase 2 P2-3) — see
  // AiAgentLimits.maxConcurrentNarrativeRuns's docstring. Bounded tighter
  // than the sweep caps on purpose: a narrative run is once-a-week and
  // one-per-org, so anything above a handful an hour is a re-fire, not load.
  maxConcurrentNarrativeRuns: z.number().int().min(1).max(5),
  maxNarrativeRunsPerHour: z.number().int().min(1).max(50),
  narrativeBudgetCentsPerRun: z.number().int().min(5).max(100),
  narrativeMaxTurns: z.number().int().min(2).max(8),
  // Triage-profile admission caps (phase 2 P2-4) — see
  // AiAgentLimits.maxConcurrentTriageRuns's docstring.
  maxConcurrentTriageRuns: z.number().int().min(1).max(10),
  maxTriageRunsPerHour: z.number().int().min(1).max(200),
  triageBudgetCentsPerRun: z.number().int().min(1).max(50),
  triageMaxTurns: z.number().int().min(2).max(12),
  // Promotion threshold (phase 2 P2-5) — see
  // AiAgentLimits.promoteThreshold's docstring.
  promoteThreshold: z.number().int().min(5).max(200),
  // Design-profile admission caps (Fleet Designer W01) — see
  // AiAgentLimits.maxConcurrentDesignRuns's docstring. A design run is a
  // long read-only turn budget over a whole org; the per-day cap (enforced
  // over a 24h window, not per-hour) is the cost ceiling a partner sets.
  maxConcurrentDesignRuns: z.number().int().min(1).max(4),
  maxDesignRunsPerDay: z.number().int().min(1).max(24),
  designBudgetCentsPerRun: z.number().int().min(25).max(2000),
  designMaxTurns: z.number().int().min(8).max(120),
  // #5870 — pinned design-profile wall clock; same bounds as
  // analysisWallClockSeconds (60s floor, 1800s ceiling — the validator's
  // global wallClockSeconds max).
  designWallClockSeconds: z.number().int().min(60).max(1800),
  // Patch-profile admission caps (AI patch agent W01) — see
  // AiAgentLimits.maxConcurrentPatchRuns's docstring. Per-day cap over a
  // 24h window like design; a patch run is one-per-org-per-day.
  maxConcurrentPatchRuns: z.number().int().min(1).max(4),
  maxPatchRunsPerDay: z.number().int().min(1).max(12),
  patchBudgetCentsPerRun: z.number().int().min(10).max(500),
  patchMaxTurns: z.number().int().min(4).max(60),
  // Analysis-profile caps (execution plane W04, spec §5.4 table) — see
  // AiAgentLimits.analysisMaxInputDevicesPerRun's docstring. Byte caps are
  // stored in bytes; the bounds below are 1 MiB … 1 GiB / 512 MiB.
  analysisMaxInputDevicesPerRun: z.number().int().min(1).max(200),
  analysisMaxTurnsPerRun: z.number().int().min(1).max(80),
  analysisWallClockSeconds: z.number().int().min(60).max(1800),
  analysisMaxComputeSeconds: z.number().int().min(30).max(3600),
  analysisMaxComputeCentsPerRun: z.number().int().min(1).max(200),
  analysisMaxStagedBytesPerRun: z.number().int().min(1024 * 1024).max(1024 * 1024 * 1024),
  analysisMaxArtifactBytesPerRun: z.number().int().min(1024 * 1024).max(512 * 1024 * 1024),
  analysisMaxBudgetCentsPerRun: z.number().int().min(1).max(500),
  analysisMaxRunsPerHour: z.number().int().min(1).max(100),
  analysisMaxConcurrentRuns: z.number().int().min(1).max(5),
  analysisMaxStepTimeoutSeconds: z.number().int().min(10).max(600),
  analysisMaxStepsPerRun: z.number().int().min(1).max(100),
  // Frame-device cap (W02 analysis sessions, snapshot v17) - see
  // AiAgentLimits.analysisMaxFrameDevices's docstring.
  analysisMaxFrameDevices: z.number().int().min(50).max(5000),
  // Chain bounds (W03 analysis sessions, snapshot v18) - see
  // AiAgentLimits.analysisMaxChainDepth's docstring.
  analysisMaxChainDepth: z.number().int().min(1).max(20),
  analysisMaxChainRuns: z.number().int().min(1).max(40),
  analysisMaxChainBudgetCents: z.number().int().min(50).max(5000),
  // Sweep act-mode caps (#4442 W05) — see
  // AiAgentLimits.maxUnattendedDevicesPerSweep's docstring. The device cap
  // has no 0-disables value: "unattended on zero devices" is act mode off,
  // which is the `act_mode` flag's job, not a limit's.
  maxUnattendedDevicesPerSweep: z.number().int().min(1).max(50),
  sweepPromoteThreshold: z.number().int().min(1).max(200),
  // AI Operator task-wide budgets (v15, recipe library E2) — see
  // AiAgentLimits.taskMaxReasoningRuns's docstring. Bounds are generous
  // relative to the defaults because the identity recipes are deliberately
  // longer-horizon than service recovery (14 days vs 24 hours). No
  // 0-disables value on any of them: a zero budget is "never admit", which is
  // the recipe flag's job, not a limit's.
  taskMaxReasoningRuns: z.number().int().min(1).max(20),
  taskMaxMutationAttemptsPerTarget: z.number().int().min(1).max(10),
  taskMaxBudgetCents: z.number().int().min(1).max(100000),
  taskDeadlineHours: z.number().int().min(1).max(720),
  taskMaxActiveTargets: z.number().int().min(1).max(100),
  taskMaxPendingPerOrg: z.number().int().min(1).max(1000),
  // Research-profile caps (AI Suggested Fixes W2, v16).
  maxConcurrentResearchRuns: z.number().int().min(1).max(10),
  maxResearchRunsPerHour: z.number().int().min(1).max(300),
  maxAutoResearchRunsPerHour: z.number().int().min(0).max(100),
  researchQuickMaxTurns: z.number().int().min(2).max(10),
  researchDeepMaxTurns: z.number().int().min(4).max(20),
  researchQuickBudgetCentsPerRun: z.number().int().min(1).max(50),
  researchDeepBudgetCentsPerRun: z.number().int().min(1).max(200),
});
export const aiAgentLimitsPatchSchema = limitsFields.partial();
export const aiAgentLimitsSchema = aiAgentLimitsPatchSchema.transform((v) => ({
  ...AI_AGENT_LIMIT_DEFAULTS,
  ...v,
}));

// `undefined` is the ONLY representation of "unrestricted" for the narrowing
// lists below — hence `.min(1)`. An empty array would read as "matches
// nothing", the exact opposite, and `siteIds ?? []` inverts the field's meaning.
const triggersFields = z.object({
  alertSeverities: z.array(z.enum(ALERT_SEVERITIES)).min(1),
  alertRuleIds: z.array(z.string().guid()).min(1).max(200),
  // AI patch agent W04 (#5750) — alert TEMPLATE category filter, same
  // undefined-means-unrestricted / .min(1) convention as ticketCategories
  // below. Free text capped to alert_templates.category's varchar(100).
  alertCategories: z.array(z.string().trim().min(1).max(100)).min(1).max(50),
  siteIds: z.array(z.string().guid()).min(1).max(500),
  deviceGroupIds: z.array(z.string().guid()).min(1).max(500),
  deviceTags: z.array(z.string().trim().min(1).max(64)).min(1).max(100),
  respectMaintenanceWindows: z.boolean(),
  // Wave 6 PR 3 (#3828) — ticket-trigger narrowing filters. Same
  // undefined-means-unrestricted / `.min(1)` convention as siteIds/
  // deviceGroupIds above; enforced by runService.ts's
  // evaluateTicketTriggerFilters (see AiAgentTriggers.ticketCategories's
  // docstring for the id-vs-name matching rule).
  ticketCategories: z.array(z.string().trim().min(1).max(100)).min(1).max(100),
  ticketPriorities: z.array(z.enum(['low', 'normal', 'high', 'urgent'])).min(1).max(4),
  // Wave 6 PR 4 (#3828) — anomaly-trigger narrowing filters. Same
  // undefined-means-unrestricted / `.min(1)` convention as ticketCategories/
  // ticketPriorities above; enforced by runService.ts's (Task 3)
  // evaluateAnomalyTriggerFilters. anomalyTypes/metricNames are free text
  // (not a fixed enum — see AiAgentTriggers.anomalyTypes's docstring), capped
  // to the same lengths as the source columns
  // (metric_anomalies.anomaly_type varchar(40), .metric_name varchar(120)).
  anomalyTypes: z.array(z.string().trim().min(1).max(40)).min(1).max(20),
  metricNames: z.array(z.string().trim().min(1).max(120)).min(1).max(50),
  // Unbounded score domain (NOT 0-1) — see AiAgentTriggers.minAnomalyScore's
  // docstring. 1000 is a generous ceiling against garbage input, not a
  // modeled bound: every detector formula in metricAnomalies.ts produces
  // scores well under this today.
  minAnomalyScore: z.number().finite().min(0).max(1000),
  // Wave 6 PR 4 follow-up (#3828) — conservative per-agent opt-in for
  // `triggerKind: 'anomaly'` admission. Unlike every narrowing filter above
  // (undefined = unrestricted), this is a binary safety gate, so its
  // default below is `false` (closed), not omitted. See
  // `AiAgentTriggers.anomalyEnabled`'s docstring (packages/shared/src/types
  // /aiAgents.ts) for the merge semantics — the org's own triggers must set
  // this; a partner-wide baseline can never silently opt an org in.
  anomalyEnabled: z.boolean(),
  // Phase 2 wave P2-4 (#4191) — per-agent opt-in that lifts wave 6.3's
  // forced shadow behavior for ticket-triggered runs. Same binary-safety-gate
  // shape as anomalyEnabled above (default false, org-row-only merge — see
  // AiAgentTriggers.ticketAutonomousWrites's docstring, packages/shared/src
  // /types/aiAgents.ts).
  ticketAutonomousWrites: z.boolean(),
  // AI-run helpdesk loop W03 (#4176, W00 C7) — the ticket work-run stage
  // gate. Same binary-safety-gate shape (default false, org-row-only merge —
  // see AiAgentTriggers.ticketWorkRuns's docstring).
  ticketWorkRuns: z.boolean(),
  // AI-run helpdesk loop W07 (#4176, W00 C7) — how the helpdesk agent's
  // customer replies go out. `draft` (default): a technician sends them.
  // `review`: a technician approves, and the reply is sent as the AI
  // assistant. Org-row-only merge, like ticketAutonomousWrites. `auto` is not
  // a value (W08 is review plus a graduated class).
  ticketReplyMode: z.enum(['draft', 'review']),
});
export const aiAgentTriggersPatchSchema = triggersFields.partial();
/**
 * AI patch agent W04 (#5750) — the UPDATE shape of the trigger filters. The
 * PATCH merge is shallow (`{ ...stored.triggers, ...input.triggers }`), so an
 * absent key keeps the stored list and `[]` is rejected by `.min(1)`;
 * `alertCategories: null` is the one representable "clear back to
 * unrestricted" — `agentService` deletes the key when it sees it. Update-only:
 * a stored row never carries a null.
 */
export const aiAgentTriggersUpdateSchema = aiAgentTriggersPatchSchema.extend({
  alertCategories: triggersFields.shape.alertCategories.nullable().optional(),
});
export const aiAgentTriggersSchema = aiAgentTriggersPatchSchema.transform((v) => ({
  alertSeverities: ['critical', 'high'] as Array<(typeof ALERT_SEVERITIES)[number]>,
  respectMaintenanceWindows: true,
  anomalyEnabled: false,
  ticketAutonomousWrites: false,
  ticketWorkRuns: false,
  ticketReplyMode: 'draft' as const,
  ...v,
}));

const recipientsFields = z.object({
  userIds: z.array(z.string().guid()).max(100),
  // Role IDs, not names: roles are tenant-scoped rows with custom names.
  roleIds: z.array(z.string().guid()).max(100),
});
export const aiAgentRecipientsPatchSchema = recipientsFields.partial();
export const aiAgentRecipientsSchema = aiAgentRecipientsPatchSchema.transform((v) => ({
  userIds: [],
  roleIds: [],
  ...v,
}));

const protectedResourcesFields = z.object({
  services: z.array(z.string().trim().min(1).max(128)).max(200),
  paths: z.array(z.string().trim().min(1).max(512)).max(200),
  registryKeys: z.array(z.string().trim().min(1).max(512)).max(200),
  deviceTags: z.array(z.string().trim().min(1).max(64)).max(100),
});
export const aiAgentProtectedResourcesPatchSchema = protectedResourcesFields.partial();
export const aiAgentProtectedResourcesSchema = aiAgentProtectedResourcesPatchSchema.transform((v) => ({
  services: [],
  paths: [],
  registryKeys: [],
  deviceTags: [],
  ...v,
}));

// Wave 4 Part B (Task 6, #3826): the closed set of saved scripts an operator
// has explicitly opted into unattended act-mode execution. `toolAllowlist`
// admitting `run_script` is shape-only ("this agent may call run_script at
// all") — this is the separate, per-script authorization the manifest's
// run_script op requires before executing ANY particular script unattended
// (actRevalidation.ts). Max 50 mirrors nothing structural; it is a sane
// upper bound on a hand-curated allowlist an operator actually reviews.
// Wave 5 Part B (#3827): the closed set of POLICY_DECIDABLE_TIER3 keys an
// operator has explicitly opted into unattended policy-decided authorization
// for this agent. Shape-only here (format + max 50, mirroring toolAllowlist's
// TOOL_REF pattern since a key is exactly a `tool` or `tool:action` string) —
// the semantic check (registry membership, not four_eyes/T4/secret-bearing)
// requires POLICY_DECIDABLE_TIER3 and aiGuardrails.ts, which are API-only
// modules this package cannot import. That check lives in agentService.ts
// (validateAuthorizationKeys, apps/api/src/services/actionIntents/
// policyDecidable.ts) and runs at write time, rejecting with a structured 422.
/** A literal service name Wisp may restart (no wildcards, paths, control characters, systemd non-service units or the agent's own service). */
export const wispLiteralServiceNameSchema = z.string().refine((s) => isWispLiteralServiceName(s), {
  message: 'Must be a literal service name: no wildcards, path separators, control characters, systemd non-service units or the agent\'s own service',
});

const actAssetsFields = z.object({
  // Deduped on parse (#5089 review): one script is one authorization, and a
  // repeated id would otherwise inflate every count built on this list.
  scriptIds: z.array(z.string().guid()).max(50).transform((ids) => [...new Set(ids)]),
  supervisedActionKeys: z.array(z.string().regex(TOOL_REF)).max(50),
  // W03b (C6): deliberately absent from the create defaults below: absent
  // must stay absent (off / empty), never be written as a value.
  wispActAllowed: z.boolean(),
  // C6: 1–20 literal names when supplied. Absent stays absent (off); an
  // empty list is not a value an operator writes.
  wispRestartServiceNames: z.array(wispLiteralServiceNameSchema).min(1).max(WISP_RESTART_SERVICE_NAMES_MAX),
});
export const aiAgentActAssetsPatchSchema = actAssetsFields.partial();
export const aiAgentActAssetsSchema = aiAgentActAssetsPatchSchema.transform((v) => ({
  scriptIds: [],
  supervisedActionKeys: [],
  ...v,
}));

export const aiAgentPolicyFieldsSchema = z.object({
  enabled: z.boolean().default(false),
  mode: z.enum(AI_AGENT_MODES).default('off'),
  // Retired (W08, #7606): rejected with 400 naming offeringId, never stripped.
  model: retiredAiModelField('model'),
  // AI model registry W05: the picker binds by registry offering id (null =
  // clear → the ai_agents assignment default). No default: absent means the
  // write does not choose by offering.
  offeringId: z.string().uuid().nullable().optional(),
  toolAllowlist: z.array(toolAllowlistEntry).max(AI_AGENT_TOOL_ALLOWLIST_MAX).default([]),
  protectedResources: aiAgentProtectedResourcesSchema.prefault({}),
  limits: aiAgentLimitsSchema.prefault({}),
  triggers: aiAgentTriggersSchema.prefault({}),
  recipients: aiAgentRecipientsSchema.prefault({}),
  actAssets: aiAgentActAssetsSchema.prefault({}),
  instructions: z.string().max(2000).nullable().default(null),
  cooldownSeconds: z.number().int().min(0).max(86400).default(900),
});

// Fleet Designer (W01) — `shadow` is meaningless for a read-only kind that
// never produces intents; `allowedModesForKind` is the single source of
// truth so the create route and the web create flow agree with this. Shared
// between `createAiAgentSchema` and `previewAiAgentSchema` (both need it,
// and applying `.superRefine()` to the base object schema below would make
// it a `ZodObject` with refinements, on which Zod 4 refuses `.omit()` at
// runtime — see `previewAiAgentSchema`'s docstring).
function assertModeAllowedForKind(
  v: { kind: AiAgentKindLike; mode: AiAgentModeLike; ownerScope?: 'organization' | 'partner' },
  ctx: z.RefinementCtx,
): void {
  if (!allowedModesForKind(v.kind).includes(v.mode)) {
    ctx.addIssue({ code: 'custom', path: ['mode'], message: `mode ${v.mode} is not available for a ${v.kind} agent` });
  }
  // AI Suggested Fixes W2: the partner baseline research agent is provisioned by
  // the system (researchProvisioning.ts); users may only add ORG overrides.
  // `=== 'partner'` (not `!== 'organization'`): ownerScope is optional and an
  // org-token create / the preview schema may omit it; the Task 6 service
  // backstop covers the omitted case.
  if (v.kind === 'research' && v.ownerScope === 'partner') {
    ctx.addIssue({ code: 'custom', path: ['ownerScope'], message: 'research agents are provisioned by the system; only organization overrides can be created' });
  }
  // Wisp delegation W1 (#11084): the troubleshoot agent is provisioned by the
  // system per partner (troubleshootProvisioning.ts) and has no override model.
  if (v.kind === 'troubleshoot') {
    ctx.addIssue({ code: 'custom', path: ['kind'], message: 'troubleshoot agents are provisioned by the system and cannot be created' });
  }
}
type AiAgentKindLike = (typeof AI_AGENT_KINDS)[number];
type AiAgentModeLike = (typeof AI_AGENT_MODES)[number];

// Agent tool grants W2 (#13236): capability ids the operator chose in full in
// the picker. A picker record with NO effect on authority (never merged,
// snapshotted or read by the guardrail), so it lives on the create object, not
// in `aiAgentPolicyFieldsSchema`. Shape only here; the API checks each id
// against `AGENT_CAPABILITIES`, de-duplicates and sorts.
export const AI_AGENT_TOOL_CAPABILITIES_CHOSEN_MAX = 64;
const toolCapabilitiesChosenField = z.array(z.string().regex(/^[a-z_]+$/)).max(AI_AGENT_TOOL_CAPABILITIES_CHOSEN_MAX);

const createAiAgentObjectSchema = aiAgentPolicyFieldsSchema.extend({
  ownerScope: z.enum(['organization', 'partner']).optional(),
  orgId: z.string().guid().optional(),
  kind: z.enum(AI_AGENT_KINDS),
  name: z.string().trim().min(1).max(120),
  toolCapabilitiesChosen: toolCapabilitiesChosenField.default([]),
});

export const createAiAgentSchema = createAiAgentObjectSchema.superRefine(assertModeAllowedForKind);

// Every field optional with NO default at any depth: an absent key means "leave
// the stored value alone", and must never round-trip as a shipped default.
export const updateAiAgentSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  enabled: z.boolean().optional(),
  mode: z.enum(AI_AGENT_MODES).optional(),
  // Retired (W08, #7606): rejected with 400 naming offeringId, never stripped.
  model: retiredAiModelField('model'),
  offeringId: z.string().uuid().nullable().optional(),
  toolAllowlist: z.array(toolAllowlistEntry).max(AI_AGENT_TOOL_ALLOWLIST_MAX).optional(),
  protectedResources: aiAgentProtectedResourcesPatchSchema.optional(),
  limits: aiAgentLimitsPatchSchema.optional(),
  triggers: aiAgentTriggersUpdateSchema.optional(),
  recipients: aiAgentRecipientsPatchSchema.optional(),
  actAssets: aiAgentActAssetsPatchSchema.optional(),
  instructions: z.string().max(2000).nullable().optional(),
  cooldownSeconds: z.number().int().min(0).max(86400).optional(),
  toolCapabilitiesChosen: toolCapabilitiesChosenField.optional(),
});

/**
 * Task 11 (#5051): `POST /ai/agents/preview` evaluates a DRAFT agent policy —
 * exactly the body `POST /ai/agents` would accept, except a name has not
 * necessarily been chosen yet (the guided create flow's review step, spec
 * §4.6 step 4, runs before Step 1's name field is required to be final).
 * Every other field keeps `createAiAgentSchema`'s validation and defaulting
 * (`aiAgentPolicyFieldsSchema`'s `.prefault({})` transforms still fill
 * `protectedResources`/`limits`/`triggers`/`recipients`/`actAssets`), so
 * `buildAgentPreview` never has to special-case a partially-defaulted draft.
 *
 * Built from `createAiAgentObjectSchema` (the plain, unrefined `ZodObject`
 * `createAiAgentSchema` extends with its `.superRefine()`), not from
 * `createAiAgentSchema` itself: Zod 4 refuses `.omit()` at runtime on an
 * object schema that already carries a refinement, so `.omit()`/`.extend()`
 * chain on the plain object and the mode-vs-kind check
 * (`assertModeAllowedForKind`) is re-applied here.
 */
export const previewAiAgentSchema = createAiAgentObjectSchema.omit({ name: true }).extend({
  name: z.string().trim().min(1).max(120).optional(),
}).superRefine(assertModeAllowedForKind);

/**
 * Manual "run now" trigger body. `.strict()` so a caller cannot smuggle an
 * `orgId`/`kind`/`dedupeKey` past the route into `createAndEnqueueAgentRun` —
 * the org comes from the device row and the kind from the agent row.
 */
export const triggerAgentRunSchema = z.object({
  deviceId: z.string().guid(),
}).strict();

export type CreateAiAgentInput = z.infer<typeof createAiAgentSchema>;
export type UpdateAiAgentInput = z.infer<typeof updateAiAgentSchema>;
export type PreviewAiAgentInput = z.infer<typeof previewAiAgentSchema>;
export type TriggerAgentRunInput = z.infer<typeof triggerAgentRunSchema>;

/**
 * Phase 2 wave P2-1 (alert verdicts) — validates the `submit_alert_verdict`
 * outcome tool's payload before it is persisted to `ai_alert_verdicts`.
 * `alertVerdictOutcomeSchema` below is `.strict()` so a model-produced
 * payload cannot smuggle an extra top-level key past validation into
 * storage; the discriminant (`action`) already pins each suggestedAction
 * variant to exactly its own field set.
 */
const alertVerdictSuggestedActionSchema = z.discriminatedUnion('action', [
  z.object({
    tool: z.literal('manage_alerts'),
    action: z.literal('suppress'),
    alertId: z.string().uuid(),
    // Review round 2 (IMPORTANT 2): a MODEL-suggested suppression may never
    // be indefinite (`0` = forever on the real `manage_alerts` tool schema,
    // aiToolSchemas.ts — that one stays `min(0)` deliberately, since a human
    // approver can choose "forever"). Keep this bound in sync with
    // `outcomeTools.ts`'s `SUBMIT_ALERT_VERDICT_SHAPE` — the two schemas
    // validate the same field at two different points in the same pipeline.
    suppressDuration: z.number().int().min(1).max(720),
  }),
  z.object({
    tool: z.literal('manage_alerts'),
    action: z.literal('resolve'),
    alertId: z.string().uuid(),
  }),
]);

export const alertVerdictOutcomeSchema: z.ZodType<AlertVerdictOutcome> = z.object({
  classification: z.enum(AI_ALERT_VERDICT_CLASSIFICATIONS),
  confidence: z.number().min(0).max(1),
  rationale: z.string().min(1).max(400),
  pattern: z.object({
    kind: z.enum(['daily', 'weekly', 'after_event']),
    evidenceAlertIds: z.array(z.string().uuid()).max(50),
  }).optional(),
  suggestedAction: alertVerdictSuggestedActionSchema.optional(),
}).strict();

// Execution plane W04 — the `submit_analysis` outcome (spec §7 step 5).
// `.strict()` everywhere: a model that smuggles an `execute: true` or a
// handle-shaped URL onto a proposal must be rejected, not silently trimmed.
// A proposal is a PROPOSAL — a technician turns it into an intent through the
// existing approval UI; nothing here is ever executed by the run.
const analysisProposedActionSchema = z.object({
  tool: z.string().regex(TOOL_REF).max(80),
  action: z.string().regex(/^[a-z0-9_]+$/).max(80).optional(),
  deviceId: z.string().uuid().optional(),
  args: z.record(z.string().max(80), z.unknown()),
  rationale: z.string().min(1).max(600),
}).strict();

const analysisFindingSchema = z.object({
  title: z.string().min(1).max(120),
  severity: z.enum(ANALYSIS_FINDING_SEVERITIES),
  detail: z.string().min(1).max(2000),
  artifactHandles: z.array(z.string().uuid()).max(20),
}).strict();

export const analysisOutcomeSchema: z.ZodType<AnalysisOutcome> = z.object({
  summary: z.string().min(1).max(4000),
  findings: z.array(analysisFindingSchema).max(50),
  artifactHandles: z.array(z.string().uuid()).max(100),
  proposedActions: z.array(analysisProposedActionSchema).max(20),
}).strict();
