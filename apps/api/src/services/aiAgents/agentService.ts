import { and, desc, eq, isNull, or } from 'drizzle-orm';
import {
  allowedModesForKind,
  type AiAgentActAssets,
  type AiAgentKind,
  type AiAgentRecipients,
  type AiAgentTriggers,
  type CreateAiAgentInput,
  type UpdateAiAgentInput,
} from '@breeze/shared';
import { db, withDbTransactionIfHeld } from '../../db';
import { aiAgents, type AiAgentRow } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { createAuditLog } from '../auditService';
import { agentWasSwitchedOff } from './agentSwitchOff';
import { scheduleStopRunsOfSwitchedOffAgent } from './runStop';
import { captureException } from '../sentry';
import { getEventBus } from '../eventBus';
import { type RejectedAuthorizationKey, validateAuthorizationKeys } from '../actionIntents/policyDecidable';
import { ACT_ELIGIBLE_TOOL_NAMES, SCRIPT_GATED_ACT_TOOLS } from './actManifest';
import { AgentAccessDeniedError, assertAgentWriteAllowed } from './access';
import { isSupportedAgentMode } from './constants';
import { normalizeAgentPolicy } from './effectivePolicy';
import {
  ensureManagedTriageAutomation,
  setManagedAutomationEnabled,
  syncManagedAutomation,
} from './managedAutomation';
import { hasResolvableAgentRecipient, validateAgentRecipients } from './recipients';
import type { AgentModelBinding } from './agentModelBinding';
import { AgentModelNotAllowedError } from './agentModelErrors';
import { assertScriptIdsAuthorizable } from './scriptAuthorization';
import { assertResearchAgentEdit, pinResearchCreateInput, ResearchAgentEditError } from './researchAgentEdit';
import { assertTroubleshootAgentEdit, TroubleshootAgentEditError } from './troubleshootAgentEdit';
import { ensureDefaultPatchSchedule } from './scheduleService';
import { AGENT_CAPABILITIES } from './agentCapabilities';
import { entriesGrantingNothing } from './allowlistEntryCheck';

export class UnsupportedAgentModeError extends Error {
  readonly code = 'mode_not_supported';

  constructor(mode: string) {
    super(`mode_not_supported: ${mode}`);
    this.name = 'UnsupportedAgentModeError';
  }
}

/**
 * Fleet Designer (W01) — distinct from `UnsupportedAgentModeError` above:
 * `shadow` IS a generally-supported mode (`isSupportedAgentMode` passes it),
 * it is just not available for a `designer` agent specifically
 * (`allowedModesForKind`, packages/shared/types/aiAgents.ts). `kind` cannot
 * be patched, so the only place this can be checked is against the
 * EXISTING row's kind — `updateAgent` below is that one place. Same
 * `createAiAgentSchema`/`allowedModesForKind` single source of truth the
 * create route's zod `superRefine` uses, so create and update can never
 * disagree about which modes a kind allows.
 */
export class ModeNotAllowedForKindError extends Error {
  readonly code = 'mode_not_allowed_for_kind';

  constructor(mode: string, kind: string) {
    super(`mode ${mode} is not available for a ${kind} agent`);
    this.name = 'ModeNotAllowedForKindError';
  }
}

/**
 * An invariant the code believes cannot be violated was violated anyway — a
 * RETURNING clause that came back empty, an owner-less row. Deliberately NOT
 * AgentAccessDeniedError: the route maps that to 404 by RETURNING a response,
 * which lets the request transaction COMMIT. A failed RETURNING read would then
 * insert the row, answer "Agent not created", and commit it — with no log and
 * no Sentry event. These must propagate so the transaction rolls back and the
 * global onError reports them.
 */
export class AgentInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentInvariantError';
  }
}

export class AgentKindConflictError extends Error {
  readonly code = 'agent_kind_exists';

  constructor(kind: string) {
    super(`agent_kind_exists: ${kind}`);
    this.name = 'AgentKindConflictError';
  }
}

/**
 * Wave 5 Part B (#3827). `actAssets.supervisedActionKeys` is the operator's
 * explicit per-agent authorization for `attemptPolicyDecision` to resolve a
 * matching Tier-3 intent WITHOUT human fanout — so an unknown, four_eyes,
 * Tier-4/blocked, or secret-bearing key must never be persisted here. `rejected`
 * names exactly which keys failed and why (validateAuthorizationKeys,
 * policyDecidable.ts) so the client (Task 5's editor) can render an actionable
 * message rather than a bare 422.
 */
export class InvalidSupervisedActionKeysError extends Error {
  readonly code = 'invalid_supervised_action_keys';

  constructor(public rejected: RejectedAuthorizationKey[]) {
    super(`invalid_supervised_action_keys: ${rejected.map((r) => r.key).join(', ')}`);
    this.name = 'InvalidSupervisedActionKeysError';
  }
}

/**
 * Agent tool grants W2 (#13236): a `toolCapabilitiesChosen` id that is not a
 * capability in `AGENT_CAPABILITIES`. Checked before anything is written;
 * `unknown` names the refused ids (sorted) so the client can say which.
 */
export class UnknownToolCapabilityError extends Error {
  readonly code = 'unknown_tool_capability';

  constructor(public unknown: string[]) {
    super(`unknown_tool_capability: ${unknown.join(', ')}`);
    this.name = 'UnknownToolCapabilityError';
  }
}

/**
 * #13197: `toolAllowlist` entries this write ADDS that would grant nothing.
 * `unknown` names them in the order sent.
 */
export class UnknownAllowlistEntryError extends Error {
  readonly code = 'unknown_tool_allowlist_entry';

  constructor(public unknown: string[]) {
    super(`These tools do not exist or need no permission: ${unknown.join(', ')}`);
    this.name = 'UnknownAllowlistEntryError';
  }
}

/** Entries already stored are left alone, so an agent with an old one can still be saved. */
function assertAddedEntriesGrantSomething(stored: readonly string[], next: readonly string[]): void {
  const have = new Set(stored);
  const added = [...new Set(next)].filter((entry) => !have.has(entry));
  const unknown = added.length > 0 ? entriesGrantingNothing(added) : [];
  if (unknown.length > 0) throw new UnknownAllowlistEntryError(unknown);
}

/**
 * The stored form of `toolCapabilitiesChosen`: every id a capability,
 * de-duplicated and sorted. A picker record with NO effect on authority — it
 * is never passed to `assertActPrerequisites`, never combined with
 * `toolAllowlist`, and never read by the merge, snapshot or guardrail.
 */
function normalizeToolCapabilitiesChosen(ids: readonly string[]): string[] {
  const known = new Set<string>(AGENT_CAPABILITIES.map((c) => c.id));
  const unique = [...new Set(ids)].sort();
  const unknown = unique.filter((id) => !known.has(id));
  if (unknown.length > 0) throw new UnknownToolCapabilityError(unknown);
  return unique;
}

/**
 * Spec §4.4. A pre-authorized key goes live on an ORG row only through the
 * four-eyes grant executor (supervisedKeyGrant.ts, a direct `.update(aiAgents)`
 * under an advisory lock) — never through create/update, no matter how the
 * caller got here. `rejected` names exactly which keys the write tried to
 * add so the client can render an actionable message rather than a bare 422.
 */
export class SupervisedKeysGrantOnlyError extends Error {
  readonly code = 'supervised_keys_grant_only';

  constructor(public rejected: Array<{ key: string; reason: 'grant_only' }>) {
    super(`supervised_keys_grant_only: ${rejected.map((r) => r.key).join(', ')}`);
    this.name = 'SupervisedKeysGrantOnlyError';
  }
}

/**
 * Spec §4.4: on an ORG row a pre-authorized key goes live only through the
 * four-eyes grant executor (supervisedKeyGrant.ts, direct UPDATE under an
 * advisory lock) — never through create/update. Removals stay open so manual
 * revoke and auto-demotion keep working. Partner rows are the CEILING and are
 * edited directly, so this is a no-op for them.
 */
export function assertOrgRowSupervisedKeysGrantOnly(
  owner: AgentOwner,
  existing: readonly string[],
  next: readonly string[] | undefined,
): void {
  if (next === undefined || owner.orgId === null) return;
  const added = next.filter((key) => !existing.includes(key));
  if (added.length > 0) {
    throw new SupervisedKeysGrantOnlyError(added.map((key) => ({ key, reason: 'grant_only' as const })));
  }
}

/**
 * Wave 4 Part B (Task 6, #3826). A write that would leave the row with
 * `mode: 'act'` must clear two prerequisites BEFORE anything is persisted:
 * at least one recipient that currently resolves to a real user (an
 * unattended agent nobody can be notified about is worse than no agent), and
 * at least one act-eligible allowlisted surface (an act-mode agent that can
 * never actually reach the manifest is a mode flag with no effect — the
 * operator almost certainly meant something else). `missing` names exactly
 * which ones failed so the client can render an actionable message rather
 * than a bare "not met".
 */
export class ActPrerequisitesNotMetError extends Error {
  readonly code = 'act_prerequisites_not_met';

  constructor(public missing: Array<'recipient' | 'act_eligible_tool'>) {
    super(`act_prerequisites_not_met: ${missing.join(', ')}`);
    this.name = 'ActPrerequisitesNotMetError';
  }
}

/**
 * Task 6's second prerequisite: the allowlist must intersect the manifest's
 * real tool names, and `run_script` only counts when at least one script is
 * actually authorized (`actAssets.scriptIds`) — an allowlist admitting
 * run_script with an empty actAssets is exactly "never act-eligible" (Global
 * Constraints, plan header), not a real surface.
 *
 * Allowlist entries are matched by BASE tool name, not exact string.
 * checkAgentGuardrails (aiGuardrails.ts) admits an allowlist entry in either
 * the bare `toolName` form or the scoped `toolName:action` form for
 * action-multiplexed tools (manage_services, disk_cleanup, ...) — the guardrail
 * is authoritative, so this prerequisite must recognize the same scoped form.
 * Without this, the tightest and repo-documented act config
 * (`['manage_services:restart']`, packages/shared/src/validators/aiAgents.test.ts)
 * would be refused with a 422 even though it is a real act-eligible surface.
 */
function hasActEligibleSurface(
  toolAllowlist: string[],
  actAssets: Partial<AiAgentActAssets>,
): boolean {
  // Wave 5 Part B (#3827): a non-empty supervisedActionKeys set is ITSELF a
  // real act-eligible surface — exactly what makes the agent act unattended
  // for those keys — independent of the wave-4 ACT_MANIFEST/toolAllowlist
  // check below. Without this branch, an agent configured ONLY for
  // policy-decide on a tool ACT_MANIFEST doesn't cover (security_scan,
  // manage_startup_items, manage_scheduled_tasks all qualify;
  // manage_services happens to overlap both lanes) could never satisfy this
  // prerequisite and so could never enter act mode at all — the write-time
  // key validation (assertSupervisedActionKeysValid) already guarantees any
  // non-empty value here is genuine POLICY_DECIDABLE_TIER3 membership, so
  // trusting length alone is safe.
  if ((actAssets.supervisedActionKeys?.length ?? 0) > 0) return true;

  const eligible = new Set(ACT_ELIGIBLE_TOOL_NAMES);
  const baseName = (entry: string): string => entry.split(':', 1)[0] ?? entry;
  const intersecting = toolAllowlist.filter((entry) => eligible.has(baseName(entry)));
  if (intersecting.some((entry) => !SCRIPT_GATED_ACT_TOOLS.has(baseName(entry)))) return true;
  if (!intersecting.some((entry) => SCRIPT_GATED_ACT_TOOLS.has(baseName(entry)))) return false;
  return (actAssets.scriptIds?.length ?? 0) > 0;
}

/**
 * Wave 5 Part B (#3827) write-time gate. Validates exactly the keys THIS
 * write is setting — never the merged/stored value — so a key the registry
 * has since dropped stays stored-but-inert (Design authority, plan header:
 * "stored authorization keys tolerated-but-inert when the registry drops
 * them") rather than retroactively blocking an unrelated future edit that
 * never touches actAssets.supervisedActionKeys at all. No-op on an absent or
 * empty array.
 */
function assertSupervisedActionKeysValid(keys: string[] | undefined): void {
  if (!keys || keys.length === 0) return;
  const { rejected } = validateAuthorizationKeys(keys);
  if (rejected.length > 0) throw new InvalidSupervisedActionKeysError(rejected);
}

/**
 * Throws ActPrerequisitesNotMetError unless the write's RESULTING mode is
 * something other than 'act', or both prerequisites are met by what will
 * actually be persisted — never by the caller's raw patch alone, which is
 * how an update that patches only `mode: 'act'` onto an agent with existing
 * recipients/allowlist correctly passes.
 */
async function assertActPrerequisites(
  owner: AgentOwner,
  resolved: {
    kind: AiAgentKind;
    mode: string;
    toolAllowlist: string[];
    actAssets: Partial<AiAgentActAssets>;
    recipients: Partial<AiAgentRecipients>;
  },
): Promise<void> {
  // AI Suggested Fixes W2: a research agent is suggestion-only (profile
  // maxActionsPerRun 0, output = suggestion rows, no delivery), so neither the
  // recipient nor the act-eligible-surface prerequisite applies. Without this,
  // every research PATCH — even { enabled: false } — 422s.
  if (resolved.mode !== 'act' || resolved.kind === 'research') return;

  const missing: Array<'recipient' | 'act_eligible_tool'> = [];
  const hasRecipient = await hasResolvableAgentRecipient(owner, resolved.recipients);
  if (!hasRecipient) missing.push('recipient');
  // Fleet Designer (W01): `act` for a designer means "run and write reports" —
  // the profile has no mutating surface by construction (designProfile.ts, a
  // floor of read-only tools plus submit_fleet_design), so requiring an
  // act-eligible tool would make the kind unreachable. The recipient
  // requirement stays: the finished design is delivered to someone.
  if (resolved.kind !== 'designer' && !hasActEligibleSurface(resolved.toolAllowlist, resolved.actAssets)) {
    missing.push('act_eligible_tool');
  }
  if (missing.length > 0) throw new ActPrerequisitesNotMetError(missing);
}

export interface AgentOwner {
  orgId: string | null;
  partnerId: string | null;
}

type ScalarPolicyInput = Partial<Pick<
  CreateAiAgentInput,
  | 'enabled'
  | 'mode'
  | 'toolAllowlist'
  | 'instructions'
  | 'cooldownSeconds'
  | 'toolCapabilitiesChosen'
>>;

function scalarPolicyColumns(input: ScalarPolicyInput): Partial<typeof aiAgents.$inferInsert> {
  const out: Partial<typeof aiAgents.$inferInsert> = {};
  if (input.enabled !== undefined) out.enabled = input.enabled;
  if (input.mode !== undefined) {
    if (!isSupportedAgentMode(input.mode)) {
      throw new UnsupportedAgentModeError(input.mode);
    }
    out.mode = input.mode;
  }
  if (input.toolAllowlist !== undefined) out.toolAllowlist = input.toolAllowlist;
  if (input.instructions !== undefined) out.instructions = input.instructions;
  if (input.cooldownSeconds !== undefined) out.cooldownSeconds = input.cooldownSeconds;
  if (input.toolCapabilitiesChosen !== undefined) {
    out.toolCapabilitiesChosen = normalizeToolCapabilitiesChosen(input.toolCapabilitiesChosen);
  }
  return out;
}

/**
 * AI model registry W03 / W05 (#7603): a policy binds to a registry OFFERING
 * (`offeringId`; null = clear → the `ai_agents` assignment default), judged
 * for the WRITER: an agent run skips `required_permission`, so the write is
 * where a premium offering is gated. The policy `model` string was retired in
 * W08 (#7606): the validator rejects it before this module runs.
 * Loaded lazily: the binding's module graph (registry resolver adapters, the
 * schema barrel) is only needed when a policy model is actually written.
 */
async function bindPolicyOffering(owner: AgentOwner, offeringId: string | null, auth: AuthContext): Promise<AgentModelBinding> {
  const { bindAgentOffering } = await import('./agentOfferingBinding');
  return bindAgentOffering(owner, offeringId, { userId: auth.user.id });
}

/**
 * A PATCH re-binds only when it changes the offering. Re-saving an
 * already-bound offering is a no-op, so an unrelated edit never fails on a
 * permitted set that narrowed since (the run path re-checks the binding on
 * every run anyway) — and grants nothing new, so it needs no permission check
 * either.
 */
function offeringNeedsBinding(existing: Pick<AiAgentRow, 'offeringId'>, offeringId: string | null): boolean {
  return offeringId !== (existing.offeringId ?? null);
}

function bindingColumns(binding: AgentModelBinding): Partial<typeof aiAgents.$inferInsert> {
  return { offeringId: binding.offeringId, offeringPartnerId: binding.offeringPartnerId };
}

function createPolicyColumns(input: CreateAiAgentInput): Partial<typeof aiAgents.$inferInsert> {
  return {
    ...scalarPolicyColumns(input),
    protectedResources: input.protectedResources,
    limits: input.limits,
    triggers: input.triggers,
    recipients: input.recipients,
    actAssets: input.actAssets,
  };
}

/**
 * AI patch agent W04 (#5750): the shallow trigger merge, plus the one
 * clear-to-unrestricted sentinel — `alertCategories: null` DELETES the stored
 * key (an absent key keeps it; `[]` never parses). A stored row never carries
 * the null.
 */
function mergeTriggers(
  stored: AiAgentTriggers,
  patch: NonNullable<UpdateAiAgentInput['triggers']>,
): AiAgentTriggers {
  const { alertCategories, ...rest } = patch;
  const merged: AiAgentTriggers = { ...stored, ...rest };
  if (alertCategories === null) delete merged.alertCategories;
  else if (alertCategories !== undefined) merged.alertCategories = alertCategories;
  return merged;
}

function updatePolicyColumns(
  existing: AiAgentRow,
  input: UpdateAiAgentInput,
): Partial<typeof aiAgents.$inferInsert> {
  const stored = normalizeAgentPolicy(existing);
  return {
    ...scalarPolicyColumns(input),
    ...(input.protectedResources === undefined
      ? {}
      : { protectedResources: { ...stored.protectedResources, ...input.protectedResources } }),
    ...(input.limits === undefined
      ? {}
      : { limits: { ...stored.limits, ...input.limits } }),
    ...(input.triggers === undefined
      ? {}
      : { triggers: mergeTriggers(stored.triggers, input.triggers) }),
    ...(input.recipients === undefined
      ? {}
      : { recipients: { ...stored.recipients, ...input.recipients } }),
    ...(input.actAssets === undefined
      ? {}
      : { actAssets: { ...stored.actAssets, ...input.actAssets } }),
  };
}

/**
 * `enabled` is the un-archive in `POST /:id/enable` (routes/aiAgents.ts) — the
 * inverse of `disabled`, and the reason this union is not private to this file:
 * that route owns the write but must record it through the SAME pair of side
 * effects, or the one agent mutation implemented outside this service silently
 * skips the `ai.agent.policy_changed` broadcast every other one publishes.
 */
type AgentChange = 'created' | 'updated' | 'disabled' | 'enabled';

async function recordAgentAudit(
  row: AiAgentRow,
  auth: AuthContext,
  change: AgentChange,
  extraDetails?: Record<string, unknown>,
): Promise<void> {
  await createAuditLog({
    orgId: row.orgId,
    actorType: 'user',
    actorId: auth.user.id,
    actorEmail: auth.user.email,
    action: `ai.agent.${change}`,
    resourceType: 'ai_agent',
    resourceId: row.id,
    resourceName: row.name,
    details: {
      agentId: row.id,
      kind: row.kind,
      ownerScope: row.partnerId === null ? 'organization' : 'partner',
      partnerId: row.partnerId,
      ...extraDetails,
    },
    result: 'success',
  });
}

async function publishPolicyChanged(
  row: AiAgentRow,
  actorId: string,
  change: AgentChange,
): Promise<void> {
  // The event envelope predates partner-axis events and names this routing key
  // orgId. Partner-wide changes are routed under partnerId rather than skipped;
  // the payload makes the ownership axis explicit for consumers.
  const routingId = row.orgId ?? row.partnerId;
  if (!routingId) throw new AgentInvariantError('Agent has no owner');

  try {
    await getEventBus().publish(
      'ai.agent.policy_changed',
      routingId,
      {
        agentId: row.id,
        kind: row.kind,
        change,
        actorId,
        ownerScope: row.partnerId === null ? 'organization' : 'partner',
      },
      'ai-agents',
    );
  } catch (err) {
    // This used to RETHROW for 'disabled', reasoning that a kill switch must
    // not report success if the stop signal never reached in-flight runners.
    // That inverted the safety property it was defending. The whole request
    // runs in one withDbAccessContext transaction, so throwing here rolled back
    // the `disabled_at` write itself: during a Redis outage the operator could
    // not disable the agent AT ALL, the row stayed enabled, and every runner
    // started after the outage read an enabled policy and kept going. It also
    // left a lie in the audit log — persistAuditLog escapes the request
    // transaction (runOutsideDbContext + withSystemDbAccessContext), so the
    // 'ai.agent.disabled' row committed while the agent stayed live.
    //
    // Committing the disable is strictly safer in every direction: the DB is
    // the source of truth for every subsequent policy read (resolveEffectiveAgent
    // filters on disabled_at IS NULL), so the agent is off for anything that
    // starts from now on, and only genuinely in-flight runs miss the interrupt
    // — bounded by wallClockSeconds, at most 1800s. The caller is told, rather
    // than lied to in either direction, by the log below.
    //
    // TODO(wave 3): once runners actually consume this event, a dropped
    // 'disabled' broadcast needs to reach the OPERATOR, not just the logs —
    // surface it on the response so the UI can say the agent is off but an
    // in-flight run may continue to its wall-clock limit.
    captureException(err, undefined, {
      service: 'aiAgents',
      operation: 'publishPolicyChanged',
      agentId: row.id,
      kind: row.kind,
      change,
    });
    console.error(
      `[aiAgents] policy_changed publish failed (agent=${row.id} kind=${row.kind} change=${change}); ` +
        'the DB write stands, in-flight runs may not have been interrupted:',
      err instanceof Error ? err.message : err,
    );
  }
}

/**
 * The two side effects EVERY agent mutation owes: an awaited `ai.agent.<change>`
 * audit row and the `ai.agent.policy_changed` broadcast in-flight runners read.
 *
 * Exported because `POST /:id/enable` writes its row in the route layer (the
 * lock, the tenancy predicate and the conflict pre-check are reused there, but
 * the write itself never moved into this service). It used to audit through
 * `writeRouteAudit` — the fire-and-forget variant — and publish nothing at all,
 * so un-archiving an agent was the one mutation whose policy change no runner
 * ever heard about. Route-layer writers call THIS, not the two halves.
 *
 * @param extraDetails merged into the audit `details` after the standard keys,
 *   for facts only the caller knows (e.g. that an un-archive deliberately
 *   leaves `enabled` false).
 */
export async function recordAgentMutation(
  row: AiAgentRow,
  auth: AuthContext,
  change: AgentChange,
  extraDetails?: Record<string, unknown>,
): Promise<void> {
  await Promise.all([
    recordAgentAudit(row, auth, change, extraDetails),
    publishPolicyChanged(row, auth.user.id, change),
  ]);
}

/**
 * The set of agents this caller may see, on either ownership axis. Partner-wide
 * rows are added only for PARTNER-scoped callers.
 *
 * LOAD-BEARING, and no longer merely mirroring RLS. It used to be both: an org
 * token carries a partnerId but never passes breeze_has_partner_access, so RLS
 * hid partner-wide rows from it regardless and this predicate only avoided being
 * looser than the database. Since
 * migrations/2026-10-11-150000-ai-partner-wide-select.sql, ai_agents carries a
 * separate FOR SELECT policy `org_id IS NULL AND partner_id =
 * breeze_current_partner_id()`, and an org token DOES populate that GUC — so RLS
 * now permits an org-scoped SELECT of the caller's own partner's partner-wide
 * agents. This `auth.scope === 'partner'` gate is what still keeps them out of
 * org-scoped listings and, crucially, out of `getAgent` — which is what
 * `POST /ai/agents/:id/runs` (routes/aiAgents.ts) resolves the agent through
 * before enqueuing a run. An org token cannot resolve a partner-wide agent id,
 * so it cannot execute the MSP's shared agent. That containment is now an
 * APP-LAYER property, not an RLS one. Do not "simplify" this to a bare
 * orgCondition-plus-partner OR on the grounds that RLS will catch it — RLS will
 * not. (Writes are unaffected either way: the new policy is SELECT-only, so
 * UPDATE/DELETE targeting of partner-wide rows still requires
 * breeze_has_partner_access.)
 */
function accessibleAgentCondition(auth: AuthContext) {
  return auth.scope === 'partner' && auth.partnerId
    ? or(auth.orgCondition(aiAgents.orgId), and(isNull(aiAgents.orgId), eq(aiAgents.partnerId, auth.partnerId)))
    : auth.orgCondition(aiAgents.orgId);
}

export async function listAgents(
  auth: AuthContext,
  opts: { includeDisabled?: boolean; limit?: number; offset?: number } = {},
): Promise<AiAgentRow[]> {
  // Defended twice. RLS is the real boundary and it already denies a
  // contextless read: breeze_current_scope() defaults to 'none', NOT 'system'
  // (migrations/0012-tenant-rls-deny-default.sql superseded 0008), so both
  // branches of the policy are false and the read comes back empty. An earlier
  // version of this comment claimed the opposite — that contextless meant a
  // full bypass — which inverted the failure mode on a multi-tenant surface.
  //
  // The app-layer predicate stays anyway, for three reasons that are real: the
  // unit-test path mocks the db and has no RLS at all; the old signature
  // (_auth, ignored) made an unfiltered read look authorized to the next caller;
  // and since 2026-10-11-150000-ai-partner-wide-select.sql it is STRICTER than
  // RLS rather than a mirror of it — see accessibleAgentCondition above for why
  // the `auth.scope === 'partner'` gate is now the only thing keeping
  // partner-wide agents out of org-scoped listings and org-triggered runs.
  const ownerScope = accessibleAgentCondition(auth);

  // A-W05 (5a): `limit`/`offset` are optional so the route caller (no page
  // params today) is unaffected; the `list_ai_agents` tool pages here rather
  // than fetching every row and slicing in the handler.
  const base = db
    .select()
    .from(aiAgents)
    .where(opts.includeDisabled ? ownerScope : and(ownerScope, isNull(aiAgents.disabledAt)))
    .orderBy(desc(aiAgents.createdAt), desc(aiAgents.id));
  const limited = typeof opts.limit === 'number' ? base.limit(opts.limit) : base;
  const paged = typeof opts.offset === 'number' && opts.offset > 0 ? limited.offset(opts.offset) : limited;
  return paged;
}

export async function getAgent(
  auth: AuthContext,
  id: string,
): Promise<AiAgentRow | null> {
  // Bound by the same predicate as listAgents. This used to be `(_auth, id)`
  // with RLS as the sole defence — which is correct for every HTTP caller
  // (authMiddleware opens a DB context for all of them) but makes an
  // unfiltered read look authorized to the next caller. Wave 3 mutates agents
  // from schedulers that run in a SYSTEM context, where RLS passes
  // unconditionally, and a discarded `auth` parameter is exactly how such a
  // call reads as safe while returning every partner's row.
  const [row] = await db
    .select()
    .from(aiAgents)
    .where(and(eq(aiAgents.id, id), accessibleAgentCondition(auth)))
    .limit(1);
  return row ?? null;
}

/**
 * Task 8 (#4192). `actAssets` is a jsonb column every writer merges into
 * read-modify-write (`{ ...stored.actAssets, ...patch }`, same shape as
 * recipients above) — without a row lock, two concurrent writers (an
 * operator PATCH racing a scheduler's promote/demote CAS) can each read the
 * same starting object and each commit an UPDATE that silently drops the
 * other's key. `withAgentRowLocked` is the one place every such writer is
 * meant to route through: it takes a `SELECT … FOR UPDATE` on exactly one
 * row, bound by the SAME predicate `getAgent` uses, then runs `fn` with the
 * locked row inside the caller's ambient transaction (routes/aiAgents.ts
 * already opens `withDbAccessContext` per request, so no new transaction is
 * started here — the lock is held for the rest of that transaction, same
 * mechanic as `recordVerdictFeedback`'s `.for('update')` on `ai_alert_verdicts`,
 * alertVerdicts.ts:637).
 *
 * `auth: null` is the system-caller shape A2's promote/demote executors
 * (not in this PR) are expected to use, run from a scheduler with no HTTP
 * request or AuthContext — the same SYSTEM-context case `getAgent`'s own
 * comment documents. Fix round 1/5: this branch previously dropped the
 * tenancy predicate to `id` alone, reasoning that RLS passes unconditionally
 * under a system DB context so an app-layer predicate could only narrow an
 * already-trusted caller. That reasoning is exactly what this repo's
 * tenancy invariant rejects (CLAUDE.md: "every new loader predicates by
 * org_id explicitly under the system context") — a forged or mismatched
 * agent id would lock and return another tenant's row. The system branch
 * now REQUIRES `opts.orgId` (enforced both by the overload below and at
 * runtime) and predicates by `id + org_id`, never `id` alone.
 *
 * Callers must not re-check "not found" — a predicate miss is reported as
 * `AgentAccessDeniedError` from here, before `fn` ever runs. Anything else
 * (disabled row, write-scope denial) is the caller's job, checked inside
 * `fn` against the row this function handed it, never against a second
 * unlocked read.
 */
export async function withAgentRowLocked<T>(
  auth: AuthContext,
  id: string,
  fn: (row: AiAgentRow) => Promise<T>,
): Promise<T>;
export async function withAgentRowLocked<T>(
  auth: null,
  id: string,
  fn: (row: AiAgentRow) => Promise<T>,
  opts: { orgId: string },
): Promise<T>;
export async function withAgentRowLocked<T>(
  auth: AuthContext | null,
  id: string,
  fn: (row: AiAgentRow) => Promise<T>,
  opts?: { orgId: string },
): Promise<T> {
  if (auth === null && !opts?.orgId) {
    // Programmer error, not a tenancy denial — a system caller that forgot
    // to bind an org would otherwise fall through to an id-only predicate,
    // which is the exact cross-tenant hole this overload exists to close.
    throw new AgentInvariantError('withAgentRowLocked: system caller (auth: null) requires opts.orgId');
  }
  const condition = auth === null
    ? and(eq(aiAgents.id, id), eq(aiAgents.orgId, opts!.orgId))
    : and(eq(aiAgents.id, id), accessibleAgentCondition(auth));

  const [row] = await db
    .select()
    .from(aiAgents)
    .where(condition)
    .limit(1)
    .for('update');
  if (!row) throw new AgentAccessDeniedError('Agent not found');

  return fn(row);
}

/**
 * AI patch agent W01 (#5747, OD-9 A) — give an enabled partner-wide patch
 * agent its default 02:00 schedule. Best effort by design: a failure here
 * must NEVER fail the create/enable, so it runs in its own SAVEPOINT
 * (`db.transaction`) with the savepoint's `tx` as the executor — a plain
 * try/catch around an ambient-`db` statement would not be enough, because
 * postgres-js rethrows a failed statement when the enclosing request
 * transaction ends even if the caller caught it (see `fixWatch.ts`'s
 * `demoteRecurredKeys`). `ensureDefaultPatchSchedule` itself decides
 * applicability (partner-wide, enabled, not deleted) and idempotency.
 */
async function ensureDefaultPatchScheduleSafely(row: AiAgentRow): Promise<void> {
  if (row.kind !== 'patch') return;
  try {
    await db.transaction(async (tx) => ensureDefaultPatchSchedule(row, tx));
  } catch (error) {
    console.warn('[aiAgents] could not create the default patch schedule — the agent change still stands', {
      agentId: row.id, error,
    });
    captureException(error, undefined, { service: 'aiAgents', operation: 'ensureDefaultPatchSchedule', agentId: row.id });
  }
}

export async function createAgent(
  auth: AuthContext,
  owner: AgentOwner,
  rawInput: CreateAiAgentInput,
): Promise<AiAgentRow> {
  // W2: research rows are pinned to the provisioned shape (see
  // pinResearchCreateInput) before any validation or persistence sees them.
  const input = rawInput.kind === 'research' ? pinResearchCreateInput(rawInput) : rawInput;
  assertAgentWriteAllowed(auth, owner);

  // AI Suggested Fixes W2: the partner baseline research agent is provisioned
  // by the system (researchProvisioning.ts); a user may not create one by any
  // path (explicit or omitted ownerScope). An org-level research row is an
  // override of that baseline.
  // NOT assertResearchAgentEdit(input): create input is the createAiAgentSchema
  // output with every default materialised (limits, mode, triggers...), so a
  // PATCH-shaped field check would refuse every legitimate create.
  if (input.kind === 'research' && !owner.orgId) throw new ResearchAgentEditError(['ownerScope']);
  // Wisp delegation W1 (#11084): the troubleshoot agent is system-provisioned
  // only (troubleshootProvisioning.ts) — service backstop for the zod refusal.
  if (input.kind === 'troubleshoot') throw new TroubleshootAgentEditError(['kind']);

  // Agent tool grants W2 (#13236): unknown capability ids are refused before
  // anything is written (scalarPolicyColumns normalizes the same list again).
  normalizeToolCapabilitiesChosen(input.toolCapabilitiesChosen ?? []);
  assertAddedEntriesGrantSomething([], input.toolAllowlist);

  // Recipients are membership-validated BEFORE anything is written: a typo'd
  // or cross-tenant id must never be persisted, because notification-time
  // resolution silently drops what it cannot verify (services/aiAgents/
  // recipients.ts) — an invalid entry stored here would be a recipient that
  // silently never hears anything.
  await validateAgentRecipients(owner, input.recipients ?? {});

  // Wave 5 Part B (#3827): a create-supplied supervisedActionKeys set is
  // validated against POLICY_DECIDABLE_TIER3 before anything is written, same
  // reason as recipients above — a rejected key must never be persisted.
  assertSupervisedActionKeysValid(input.actAssets.supervisedActionKeys);

  // Spec §4.4: a brand-new ORG row starts with no granted keys, so any create
  // that supplies a non-empty supervisedActionKeys is trying to add one —
  // grant-only, refused here regardless of value-validity above.
  assertOrgRowSupervisedKeysGrantOnly(owner, [], input.actAssets.supervisedActionKeys);

  // #5065: every script a create authorizes for unattended run_script must be
  // one the OWNER can see and — for an org row — one the partner baseline
  // also lists (scriptAuthorization.ts). A rejected id is never persisted.
  await assertScriptIdsAuthorizable(owner, input.kind, {
    existing: [],
    next: input.actAssets.scriptIds,
    toolAllowlist: input.toolAllowlist,
  });

  // Task 6 (#3826): a create that would land with mode: 'act' must already
  // have a resolvable recipient and an act-eligible surface — checked against
  // exactly what THIS create will persist (input's own fields are already
  // complete: createAiAgentSchema materializes every nested default).
  await assertActPrerequisites(owner, {
    kind: input.kind,
    mode: input.mode,
    toolAllowlist: input.toolAllowlist,
    actAssets: input.actAssets,
    recipients: input.recipients,
  });

  // AI model registry W03 (Step 7A) / W05: bind the chosen offering, judged
  // for the writer — or refuse (400 not_permitted / model_unavailable, 403
  // permission_required) — before anything is written. No choice at all = an
  // unbound policy.
  const modelBinding = await bindPolicyOffering(owner, input.offeringId ?? null, auth);

  // Pre-check the partial unique indexes on (partner_id, kind) and (org_id,
  // kind) WHERE disabled_at IS NULL. This is advisory, not the boundary: the
  // indexes settle a concurrent race, and the insert below runs in a savepoint
  // so the caller can answer that as the same conflict.
  const [conflict] = await db
    .select({ id: aiAgents.id })
    .from(aiAgents)
    .where(and(
      owner.partnerId === null
        ? eq(aiAgents.orgId, owner.orgId as string)
        : and(eq(aiAgents.partnerId, owner.partnerId), isNull(aiAgents.orgId)),
      eq(aiAgents.kind, input.kind),
      isNull(aiAgents.disabledAt),
    ))
    .limit(1);
  if (conflict) throw new AgentKindConflictError(input.kind);

  const [row] = await withDbTransactionIfHeld(() => db
    .insert(aiAgents)
    .values({
      orgId: owner.orgId,
      partnerId: owner.partnerId,
      kind: input.kind,
      name: input.name,
      ...createPolicyColumns(input),
      ...bindingColumns(modelBinding),
      createdBy: auth.user.id,
      lastUpdatedBy: auth.user.id,
      updatedAt: new Date(),
    })
    .returning());
  if (!row) throw new AgentInvariantError('Agent not created');

  // Seed before the audit: this whole request is one withDbAccessContext
  // transaction, so a wiring failure must roll the agent insert back rather
  // than leave an audited agent with no trigger automation.
  await ensureManagedTriageAutomation(row);
  await ensureDefaultPatchScheduleSafely(row);
  await recordAgentMutation(row, auth, 'created');
  return row;
}

export async function updateAgent(
  auth: AuthContext,
  id: string,
  input: UpdateAiAgentInput,
): Promise<AiAgentRow> {
  // Task 8 (#4192): the whole read-validate-write below now runs against a
  // row `withAgentRowLocked` has already SELECT … FOR UPDATE'd, so a
  // concurrent writer of `actAssets` (A2's promote/demote executors) blocks
  // on this transaction rather than racing it. The disabled/write-scope
  // checks move inside the callback so they read the LOCKED row, not a
  // separate unlocked `getAgent` — `withAgentRowLocked` itself only reports
  // "not found" for a predicate miss; everything else is this callback's job.
  //
  // AI model registry W03 (Step 7A) / W05: a changed offering is bound BEFORE
  // the row lock. The binding reads the registry on
  // its own pooled connection and may run the partner's one-time registry
  // cutover, which rebinds `ai_agents` rows — under this row's FOR UPDATE that
  // would wait on our own lock. The locked row is then checked to still be
  // the one that was bound. Judged for the WRITER (`required_permission`),
  // strictly, outside the lock.
  const offeringChoice = input.offeringId;
  let modelBinding: { owner: AgentOwner; binding: AgentModelBinding } | null = null;
  if (offeringChoice !== undefined) {
    const current = await getAgent(auth, id);
    if (current && !current.disabledAt && offeringNeedsBinding(current, offeringChoice)) {
      assertAgentWriteAllowed(auth, current);
      const owner: AgentOwner = { orgId: current.orgId, partnerId: current.partnerId };
      modelBinding = { owner, binding: await bindPolicyOffering(owner, offeringChoice, auth) };
    }
  }

  return withAgentRowLocked(auth, id, async (existing) => {
    if (existing.disabledAt) {
      throw new AgentAccessDeniedError('Agent not found');
    }
    assertAgentWriteAllowed(auth, existing);
    // W2: the built-in research agent (baseline or org override) takes only
    // enable/disable and research budget/cap edits.
    if (existing.kind === 'research') assertResearchAgentEdit(input as Record<string, unknown>);
    // #11084: the built-in troubleshoot agent takes only enable/disable and a rename.
    if (existing.kind === 'troubleshoot') assertTroubleshootAgentEdit(input as Record<string, unknown>);

    let modelColumns: Partial<typeof aiAgents.$inferInsert> = {};
    if (offeringChoice !== undefined && offeringNeedsBinding(existing, offeringChoice)) {
      // The binding above was computed from this same `offeringChoice`; what can
      // move between it and the lock is the ROW (a concurrent policy write or
      // an org merge), so the owner it was judged for is re-checked here.
      if (!modelBinding
        || modelBinding.owner.orgId !== existing.orgId
        || modelBinding.owner.partnerId !== existing.partnerId) {
        // The row changed between the binding and the lock (a concurrent
        // policy write or an org merge). Nothing is written; retry.
        throw new AgentModelNotAllowedError(
          'The agent changed while its AI model was being saved. Try again.', 'registry_unavailable',
        );
      }
      modelColumns = bindingColumns(modelBinding.binding);
    }

    // Fleet Designer (W01): `kind` is immutable on PATCH, so this is the
    // only place a mode-vs-kind mismatch can be caught for an update — the
    // create route's zod schema handles it there via `allowedModesForKind`
    // in its `superRefine`, but that never runs for a PATCH body. Gated on
    // `isSupportedAgentMode` first so an outright-bogus mode (never a real
    // `AiAgentMode` at all) still surfaces as `UnsupportedAgentModeError`
    // from `scalarPolicyColumns` below, not this kind-specific error — the
    // two checks answer different questions and must not race for which one
    // throws first.
    if (input.mode !== undefined && isSupportedAgentMode(input.mode) && !allowedModesForKind(existing.kind).includes(input.mode)) {
      throw new ModeNotAllowedForKindError(input.mode, existing.kind);
    }

    // Agent tool grants W2 (#13236): unknown capability ids are refused before
    // anything is written. Absent leaves the stored record alone.
    if (input.toolCapabilitiesChosen !== undefined) normalizeToolCapabilitiesChosen(input.toolCapabilitiesChosen);

    const stored = normalizeAgentPolicy(existing);
    const owner: AgentOwner = { orgId: existing.orgId, partnerId: existing.partnerId };
    if (input.toolAllowlist !== undefined) assertAddedEntriesGrantSomething(stored.toolAllowlist, input.toolAllowlist);

    // Validate the MERGED recipients — the exact object updatePolicyColumns
    // persists ({ ...stored, ...patch }), so what is checked is what is stored.
    const mergedRecipients = input.recipients === undefined
      ? stored.recipients
      : { ...stored.recipients, ...input.recipients };
    if (input.recipients !== undefined) {
      await validateAgentRecipients(owner, mergedRecipients);
    }

    // Wave 5 Part B (#3827): validate only the keys THIS patch is setting, not
    // the merged/stored value — see assertSupervisedActionKeysValid's doc.
    if (input.actAssets?.supervisedActionKeys !== undefined) {
      assertSupervisedActionKeysValid(input.actAssets.supervisedActionKeys);

      // Spec §4.4: same grant-only rule as createAgent — a patch may keep or
      // remove an ORG row's already-granted keys, but adding one outside the
      // four-eyes grant executor is refused before the UPDATE runs.
      assertOrgRowSupervisedKeysGrantOnly(
        owner,
        stored.actAssets.supervisedActionKeys ?? [],
        input.actAssets.supervisedActionKeys,
      );
    }

    // #5065: validate only the script ids THIS patch ADDS, against the
    // allowlist the row will have after the patch — removals and untouched
    // stored ids pass (stored-but-inert if they no longer resolve).
    if (input.actAssets?.scriptIds !== undefined) {
      await assertScriptIdsAuthorizable(owner, existing.kind, {
        existing: stored.actAssets.scriptIds ?? [],
        next: input.actAssets.scriptIds,
        toolAllowlist: input.toolAllowlist ?? stored.toolAllowlist,
      });
    }

    // Task 6 (#3826): prerequisites are checked against what the update will
    // actually PERSIST (merged, same as recipients above) — never just the raw
    // patch. A PATCH touching only `mode: 'act'` on an already-equipped agent
    // passes; a PATCH that narrows the allowlist/actAssets/recipients out from
    // under an existing act-mode agent is refused before the UPDATE runs.
    await assertActPrerequisites(owner, {
      kind: existing.kind,
      mode: input.mode ?? stored.mode,
      toolAllowlist: input.toolAllowlist ?? stored.toolAllowlist,
      actAssets: input.actAssets === undefined ? stored.actAssets : { ...stored.actAssets, ...input.actAssets },
      recipients: mergedRecipients,
    });

    const [row] = await db
      .update(aiAgents)
      .set({
        ...(input.name === undefined ? {} : { name: input.name }),
        ...updatePolicyColumns(existing, input),
        ...modelColumns,
        lastUpdatedBy: auth.user.id,
        updatedAt: new Date(),
      })
      .where(and(eq(aiAgents.id, id), isNull(aiAgents.disabledAt)))
      .returning();
    if (!row) throw new AgentAccessDeniedError('Agent not found');

    // Mirroring the disable direction too is deliberate symmetry: one switch
    // updates both the agent policy and its managed wiring before audit.
    const managedPatch: { name?: string; enabled?: boolean } = {};
    if (input.name !== undefined && input.name !== existing.name) managedPatch.name = row.name;
    if (input.enabled !== undefined && input.enabled !== existing.enabled) managedPatch.enabled = row.enabled;
    if (managedPatch.name !== undefined || managedPatch.enabled !== undefined) {
      await syncManagedAutomation(row.id, managedPatch);
    }
    // AI patch agent W01: the enabled false -> true transition is the moment
    // a patch agent should start working — see ensureDefaultPatchScheduleSafely.
    if (!existing.enabled && row.enabled) {
      await ensureDefaultPatchScheduleSafely(row);
    }
    await recordAgentMutation(row, auth, 'updated');
    stopRunsIfSwitchedOff(existing, row, auth);
    return row;
  });
}

export async function disableAgent(auth: AuthContext, id: string): Promise<AiAgentRow> {
  const existing = await getAgent(auth, id);
  if (!existing || existing.disabledAt) {
    throw new AgentAccessDeniedError('Agent not found');
  }
  assertAgentWriteAllowed(auth, existing);

  const [row] = await db
    .update(aiAgents)
    .set({
      disabledAt: new Date(),
      disabledBy: auth.user.id,
      enabled: false,
      lastUpdatedBy: auth.user.id,
      updatedAt: new Date(),
    })
    .where(and(eq(aiAgents.id, id), isNull(aiAgents.disabledAt)))
    .returning();
  if (!row) throw new AgentAccessDeniedError('Agent not found');

  // Agents are never hard-deleted (managed_by_agent_id is ON DELETE RESTRICT),
  // so soft-disable must also stop the wiring from generating queue traffic.
  await setManagedAutomationEnabled(row.id, false);
  await recordAgentMutation(row, auth, 'disabled');
  stopRunsIfSwitchedOff(existing, row, auth);
  return row;
}

/**
 * #12951 — switching an agent off (enabled → false, mode → 'off', or
 * archiving it) stops its queued and running runs the way a person's Stop
 * does, once this write commits (`scheduleStopRunsOfSwitchedOffAgent`), with
 * this person named in each run's audit entry. Parked `awaiting_approval` runs
 * and their pending approval steps are left alone.
 */
function stopRunsIfSwitchedOff(before: AiAgentRow, after: AiAgentRow, auth: AuthContext): void {
  if (!agentWasSwitchedOff(before, after)) return;
  scheduleStopRunsOfSwitchedOffAgent(
    { id: after.id, orgId: after.orgId, partnerId: after.partnerId, kind: after.kind },
    { userId: auth.user.id, email: auth.user.email },
  );
}
