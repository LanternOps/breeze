import {
  type AgentCeilingDto,
  AI_AGENT_KINDS,
  AI_AGENT_LIMIT_DEFAULTS,
  type AiAgentDto,
  type AiAgentKind,
  type AiAgentMode,
  ALERT_SEVERITIES,
  RESEARCH_EDITABLE_LIMIT_KEYS,
} from '@breeze/shared';
import type { OwnerScope } from '@/hooks/useDefaultOwnerScope';
import { isWithinCeiling } from './capabilityModel';
import type { AgentCeilingState } from './useAgentToolCatalog';

/**
 * Task 13 (#5051), Order-of-work step 1: extracted from `AiAgentForm.tsx` so
 * both the edit drawer and the four-step guided create flow
 * (`AgentCreateFlow.tsx`) build the identical `Draft` shape and the identical
 * `POST`/`PATCH` body from it — a pure move, not a behavior change. Every
 * export here is exactly the logic `AiAgentForm.tsx` used to own directly.
 */

// Severities come from @breeze/shared, the same constant the server validator
// uses. A local copy meant draftFrom() would silently DROP a stored severity
// the two lists disagreed on, and the next save would write the truncated list.
const SEVERITIES = ALERT_SEVERITIES;
export type Severity = (typeof ALERT_SEVERITIES)[number];

/**
 * Kinds whose runs can ever carry an alert severity — i.e. the only kinds for
 * which `triggers.alertSeverities` is read at all.
 *
 * `runService.ts` evaluates the severity list inside
 * `evaluateAgentTriggerFilters`, which runs ONLY when the admission input
 * carries an `alertContext`, and both producers of one
 * (`alertVerdictSubscriber.ts` and `automationRuntime.ts`) admit with
 * `kind: 'triage'`. A helpdesk agent is admitted from a ticket
 * (`ticketHelpdeskSubscriber.ts`, `ticketContext`), a patch agent from a
 * manual or scheduled trigger — neither carries a severity, so the list is
 * inert for both.
 *
 * Showing the control for those kinds asked the operator to make a choice
 * that could never take effect, and the client-side `.min(1)` check could
 * block a save over a field the server never reads for that kind. Hidden AND
 * omitted from the payload: on PATCH the one-level merge preserves whatever
 * is stored, and on create the server's `aiAgentTriggersSchema` supplies its
 * own `['critical', 'high']` default, so omission is never a `.min(1)` 400.
 *
 * AI patch agent W04 (#5750): `patch` joined this set. Patch-classified
 * alerts now route to the patch agent through the same `alertContext`
 * admission path triage uses (`runService.ts`'s `evaluateAgentTriggerFilters`
 * reads `triggers.alertSeverities` whenever the admission input carries an
 * `alertContext`, and the patch-alert bridge now produces one), so the
 * severity picker is live — and meaningful — for a patch agent too.
 */
export const ALERT_SEVERITY_KINDS: ReadonlySet<AiAgentKind> = new Set<AiAgentKind>(['triage', 'patch']);

/** Newline-separated textarea → trimmed, de-duplicated list. */
export function lines(value: string): string[] {
  return [...new Set(value.split('\n').map((entry) => entry.trim()).filter(Boolean))];
}

/**
 * Comma-separated text input → trimmed, de-duplicated list, capped the same
 * way `triggers.alertCategories` is server-side
 * (packages/shared/src/validators/aiAgents.ts): each entry 1-100 chars, at
 * most 50 entries. An out-of-range entry is dropped rather than truncated —
 * silently chopping a category name to 100 chars would save a filter that
 * matches nothing the operator meant.
 */
export function commaSeparated(value: string, maxEntries = 50, maxLength = 100): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of value.split(',')) {
    if (out.length >= maxEntries) break;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.length > maxLength || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function toggle<T>(list: T[], value: T): T[] {
  return list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value];
}

/**
 * Kinds a user may create for this owner (AI Suggested Fixes W2). `research`
 * is provisioned once per partner by the system (researchProvisioning.ts), so
 * it is never creatable partner-wide. An org may add a research OVERRIDE
 * (enable/disable + research caps only) on top of a visible partner baseline —
 * the partner-baseline + override model the spec keeps for this kind.
 */
export function creatableKinds(agents: AiAgentDto[], ownerScope: OwnerScope): AiAgentKind[] {
  const hasResearchBaseline = agents.some((row) => row.kind === 'research' && row.ownerScope === 'partner');
  // `troubleshoot` is system-provisioned and never user-creatable (server:
  // troubleshoot_agent_edit_restricted); only enabled/name can be edited.
  return AI_AGENT_KINDS.filter(
    (kind) =>
      kind !== 'troubleshoot' &&
      (kind !== 'research' || (ownerScope === 'organization' && hasResearchBaseline)),
  );
}

/**
 * Kinds still creatable for one ownership axis. The DB enforces
 * `(partner_id, kind) WHERE org_id IS NULL` and `(org_id, kind)` as two
 * independent partial uniques, both `WHERE disabled_at IS NULL`, so a kind is
 * only taken for the owner that actually holds it.
 */
export function freeKinds(
  agents: AiAgentDto[],
  ownerScope: OwnerScope,
  orgId: string | null,
): AiAgentKind[] {
  const taken = new Set(
    agents
      .filter((row) =>
        ownerScope === 'partner'
          ? row.ownerScope === 'partner'
          : row.ownerScope === 'organization' && row.orgId === orgId,
      )
      .map((row) => row.kind),
  );
  return creatableKinds(agents, ownerScope).filter((kind) => !taken.has(kind));
}

export function firstFreeKind(
  agents: AiAgentDto[],
  ownerScope: OwnerScope,
  orgId: string | null,
): AiAgentKind | undefined {
  return freeKinds(agents, ownerScope, orgId)[0];
}

export interface Draft {
  ownerScope: OwnerScope;
  kind: AiAgentKind;
  name: string;
  enabled: boolean;
  mode: AiAgentMode;
  severities: Severity[];
  /** AI patch agent W04 (#5750), Task 6. Only read/sent for `kind === 'patch'`
   *  (see `buildAgentSaveBody` below) — the alert TEMPLATE category filter,
   *  `undefined`/omitted-means-unrestricted like `triggers.alertCategories`
   *  itself. `[]` here means "cleared", never "matches nothing". */
  alertCategories: string[];
  respectMaintenanceWindows: boolean;
  toolAllowlist: string;
  services: string;
  paths: string;
  registryKeys: string;
  limits: typeof AI_AGENT_LIMIT_DEFAULTS;
  cooldownSeconds: number;
  roleIds: string[];
  instructions: string;
  /** Wave 5 Part B (#3827). Operator's per-agent opt-in to unattended
   *  policy-decided authorization — see actAssets in `buildAgentSaveBody` below. */
  supervisedActionKeys: string[];
  /** #5065. Scripts `run_script` may execute UNATTENDED in act mode
   *  (`actAssets.scriptIds`). A partner row's list is the ceiling; an org row
   *  picks a subset of it (`ScriptAuthorizationPicker`). */
  scriptIds: string[];
  /** P2-4 (#4191). Org-row-only opt-in that lifts the forced-shadow behavior
   *  for ticket-triggered runs — same "reads ONLY the org's own override"
   *  merge semantics as `anomalyEnabled` (never itself surfaced on this
   *  form). See `AiAgentTriggers.ticketAutonomousWrites`'s docstring. */
  ticketAutonomousWrites: boolean;
  /** Org-row-only opt-in: when a ticket's device is confirmed, the helpdesk
   *  agent reads that device and adds a private findings note. Same "reads
   *  ONLY the org's own override" semantics as `ticketAutonomousWrites`. See
   *  `AiAgentTriggers.ticketWorkRuns`. */
  ticketWorkRuns: boolean;
  /** Org-row-only: 'review' sends customer replies as the AI assistant after
   *  a technician approves; 'draft' (default) leaves them for a technician to
   *  send. See `AiAgentTriggers.ticketReplyMode`. */
  ticketReplyMode: 'draft' | 'review';
  /** W05: the policy model, by registry offering. null = follow the
   *  `ai_agents` default. */
  offeringId: string | null;
  /** Update sends offeringId only when the user changed it. */
  offeringIdTouched: boolean;
  /** #13236 W2: the capability ids the operator chose in full, kept live by
   *  the capability picker (`CapabilityPicker`'s `onChosenChange`). A picker
   *  record with no effect on authority; sent only through
   *  `toolCapabilitiesChosenToSend`. */
  toolCapabilitiesChosen: string[];
}

export function draftFrom(
  agent: AiAgentDto | null,
  defaults: { ownerScope: OwnerScope; kind: AiAgentKind },
): Draft {
  const severities = (agent?.triggers?.alertSeverities ?? ['critical', 'high']).filter(
    (severity): severity is Severity => (SEVERITIES as readonly string[]).includes(severity),
  );
  return {
    ownerScope: agent?.ownerScope ?? defaults.ownerScope,
    kind: agent?.kind ?? defaults.kind,
    name: agent?.name ?? '',
    // CREATE defaults (the `??` fallbacks only ever apply when `agent` is
    // null): shadow, but SWITCHED OFF.
    //
    // `mode: 'shadow'` is what the first-run panel tells the operator to start
    // with, and the form used to contradict it by defaulting to `off`.
    // `enabled` was flipped to `true` in the same change and that went too far:
    // `enabled` is the live switch, not a mode preview. `syncManagedAutomation`
    // mirrors it onto the seeded automation the moment Save lands, and shadow
    // passes run admission — so creating a partner-wide triage agent started
    // real LLM runs across every org under the partner before anyone had looked
    // at the tool allowlist, the severities or the daily budget on the very
    // form that created it. Off is the only honest default for a switch whose
    // first flip spends money on machines the operator has not scoped yet; the
    // create-only hint beside the checkbox says so, so the unticked box reads
    // as a decision rather than an oversight.
    enabled: agent?.enabled ?? false,
    mode: agent?.mode ?? 'shadow',
    severities,
    alertCategories: agent?.triggers?.alertCategories ?? [],
    respectMaintenanceWindows: agent?.triggers?.respectMaintenanceWindows ?? true,
    toolAllowlist: (agent?.toolAllowlist ?? []).join('\n'),
    services: (agent?.protectedResources?.services ?? []).join('\n'),
    paths: (agent?.protectedResources?.paths ?? []).join('\n'),
    registryKeys: (agent?.protectedResources?.registryKeys ?? []).join('\n'),
    limits: { ...AI_AGENT_LIMIT_DEFAULTS, ...(agent?.limits ?? {}) },
    cooldownSeconds: agent?.cooldownSeconds ?? 900,
    roleIds: agent?.recipients?.roleIds ?? [],
    instructions: agent?.instructions ?? '',
    supervisedActionKeys: agent?.actAssets?.supervisedActionKeys ?? [],
    scriptIds: agent?.actAssets?.scriptIds ?? [],
    ticketAutonomousWrites: agent?.triggers?.ticketAutonomousWrites ?? false,
    ticketWorkRuns: agent?.triggers?.ticketWorkRuns ?? false,
    ticketReplyMode: agent?.triggers?.ticketReplyMode ?? 'draft',
    offeringId: agent?.offeringId ?? null,
    offeringIdTouched: false,
    toolCapabilitiesChosen: agent?.toolCapabilitiesChosen ?? [],
  };
}

/** Whether the operator changed the draft. The order of a list is no change,
 *  so taking a choice back leaves nothing to warn about. */
export function draftChanged(initial: Draft, draft: Draft): boolean {
  const text = (d: Draft) =>
    JSON.stringify({ ...d, offeringIdTouched: false, toolAllowlist: d.toolAllowlist.split('\n') }, (_key, value: unknown) =>
      Array.isArray(value) ? [...value].sort() : value);
  return text(initial) !== text(draft);
}

/**
 * #13236 W2: the value a save sends as
 * `toolCapabilitiesChosen` — the draft's live chosen set, which changes only
 * when the operator acts on a capability in the picker, so an unrelated save
 * sends the stored list unchanged. Sent only when the picker could judge it:
 * the catalog is loaded and the ceiling question is settled (a partner draft,
 * or an organization draft whose baseline resolved). Otherwise `undefined`,
 * the key stays out of the body and the stored value stays.
 */
export function toolCapabilitiesChosenToSend(
  draft: Pick<Draft, 'toolCapabilitiesChosen'>,
  picker: { catalogLoaded: boolean; ceilingState: AgentCeilingState; ceiling: AgentCeilingDto | null },
): string[] | undefined {
  if (!picker.catalogLoaded) return undefined;
  const settled =
    picker.ceilingState === 'not_applicable' || (picker.ceilingState === 'resolved' && picker.ceiling !== null);
  return settled ? draft.toolCapabilitiesChosen : undefined;
}

/** Whether the draft's tool allowlist admits the bare `run_script` entry —
 *  the precondition for authorizing scripts. A scoped `run_script:x` does
 *  not count (see below). Never auto-added by the picker: that would
 *  silently widen a separate control. */
export function allowsRunScript(toolAllowlist: string): boolean {
  // Bare entry only — the same test the server applies
  // (scriptAuthorization.ts: `isToolAllowlisted(toolAllowlist, 'run_script',
  // null)`, and `run_script` has no action discriminator in the catalog).
  // Accepting a scoped `run_script:x` here would let the picker offer
  // scripts the save then 422s as run_script_not_allowed (#5089 review).
  return lines(toolAllowlist).includes('run_script');
}

/**
 * How many of a draft's `scriptIds` `run_script` may actually execute
 * unattended — the web twin of `agentPreview.ts`'s `authorizedScriptIds`
 * (#5089 review), so the picker's live badge and the server's review card
 * read the same number. Zero unless the draft's OWN allowlist admits
 * `run_script` (unticking the capability must not leave "N scripts
 * authorized" standing). Effective policy is `partner ∩ org` with the
 * allowlists intersected FIRST: a ceiling that bars `run_script` itself
 * authorizes nothing, whatever both lists share. Deduped, like the schema.
 * A caller must still gate this on the ceiling being KNOWN
 * (`useAgentToolCatalog`'s `ceilingState`) — `null` here means "no
 * baseline", not "not loaded".
 */
export function authorizedScriptCountFor(
  draft: Pick<Draft, 'scriptIds' | 'toolAllowlist'>,
  ceiling: AgentCeilingDto | null,
): number {
  if (!allowsRunScript(draft.toolAllowlist) || !isWithinCeiling('run_script', ceiling)) return 0;
  return [...new Set(draft.scriptIds)].filter((id) => !ceiling || ceiling.scriptIds.includes(id)).length;
}

/**
 * AI Suggested Fixes W2 — a research agent accepts only name, enabled and the
 * research caps (server: assertResearchAgentEdit). Every other field
 * buildAgentSaveBody sends would be refused with a 400. On create (an org
 * override) it adds the create-only identity fields and mode 'act'.
 */
export function buildResearchSaveBody(
  draft: Draft,
  opts: { isCreate: boolean; orgId: string | null },
): Record<string, unknown> {
  const limits: Record<string, number> = {};
  for (const key of RESEARCH_EDITABLE_LIMIT_KEYS) {
    const value = draft.limits[key];
    if (typeof value === 'number') limits[key] = value;
  }
  const body: Record<string, unknown> = { name: draft.name.trim(), enabled: draft.enabled, limits };
  if (opts.isCreate) Object.assign(body, { kind: 'research', ownerScope: 'organization', orgId: opts.orgId, mode: 'act' });
  return body;
}

/**
 * Builds exactly the JSON body `AiAgentForm.tsx`'s `save()` used to construct
 * inline — the one-level-PATCH-merge reasoning (severities/actAssets
 * omission rules) lives here now, unchanged, so a caller never has to
 * re-derive it. `isCreate` adds the create-only `kind`/`ownerScope`/`orgId`
 * fields; a PATCH body is the policy object alone.
 */
export function buildAgentSaveBody(
  draft: Draft,
  opts: {
    isCreate: boolean;
    orgId: string | null;
    /** #13236 W2: added to the body only when defined (see
     *  `toolCapabilitiesChosenToSend`). Research and troubleshoot bodies
     *  never carry it. */
    toolCapabilitiesChosen?: string[];
  },
): Record<string, unknown> {
  if (draft.kind === 'research') return buildResearchSaveBody(draft, opts);
  // The built-in troubleshoot agent accepts only enabled and name on PATCH;
  // anything else is a 400 (troubleshoot_agent_edit_restricted).
  if (draft.kind === 'troubleshoot') return { name: draft.name.trim(), enabled: draft.enabled };
  // On PATCH the server merges each nested object one level onto the stored
  // jsonb (updatePolicyColumns), so the narrowing fields this form does not
  // expose — triggers.siteIds / deviceGroupIds / deviceTags,
  // protectedResources.deviceTags, recipients.userIds — survive a save rather
  // than being erased, which would silently WIDEN the agent's blast radius.
  // One level is enough only because every sub-value is a scalar or an array
  // today; a nested object inside one of these would need a real deep merge.
  // On create there is nothing to merge — these are written wholesale.
  const policy: Record<string, unknown> = {
    name: draft.name.trim(),
    enabled: draft.enabled,
    mode: draft.mode,
    triggers: {
      // Omitted, not sent as the draft value, for a kind whose runs can
      // never carry a severity (see ALERT_SEVERITY_KINDS): the form does not
      // show the control there, and sending a value the operator was never
      // offered would silently rewrite a stored list they cannot see. The
      // PATCH merge keeps what is stored; create takes the server default.
      ...(ALERT_SEVERITY_KINDS.has(draft.kind) ? { alertSeverities: draft.severities } : {}),
      // AI patch agent W04 (#5750), Task 6 — same shape-only rule as
      // alertSeverities above: shown and sent only for a patch agent.
      //
      // Below that gate, a second one: `triggers.alertCategories` is an
      // undefined-means-unrestricted, `.min(1)` list on the server (same
      // convention as siteIds/deviceGroupIds/ticketCategories —
      // packages/shared/src/validators/aiAgents.ts). The PATCH merge is a
      // shallow `{ ...stored.triggers, ...input.triggers }`
      // (apps/api/src/services/aiAgents/agentService.ts,
      // updatePolicyColumns): a key genuinely ABSENT from the parsed body
      // leaves the stored value untouched, and `[]` is rejected by
      // `.min(1)`. `null` is the one value the UPDATE schema accepts as
      // "clear to unrestricted" (`aiAgentTriggersUpdateSchema`; the service
      // deletes the key), so a cleared filter sends `null` on an update and
      // nothing at all on create (where there is nothing stored to clear).
      ...(draft.kind === 'patch' && draft.alertCategories.length > 0
        ? { alertCategories: draft.alertCategories }
        : draft.kind === 'patch' && !opts.isCreate
          ? { alertCategories: null }
          : {}),
      respectMaintenanceWindows: draft.respectMaintenanceWindows,
      ticketAutonomousWrites: draft.ticketAutonomousWrites,
      ticketWorkRuns: draft.ticketWorkRuns,
      ticketReplyMode: draft.ticketReplyMode,
    },
    toolAllowlist: lines(draft.toolAllowlist),
    protectedResources: {
      services: lines(draft.services),
      paths: lines(draft.paths),
      registryKeys: lines(draft.registryKeys),
    },
    limits: draft.limits,
    cooldownSeconds: draft.cooldownSeconds,
    recipients: { roleIds: draft.roleIds },
    instructions: draft.instructions.trim() ? draft.instructions.trim() : null,
    // #5065: `scriptIds` is a real form field on BOTH owner scopes now
    // (`ScriptAuthorizationPicker`); the server validates every addition
    // against the owner's visible library and, for an org row, the partner
    // ceiling (`scriptAuthorization.ts`), so what is sent is what was ticked.
    //
    // P2 review fix: the draft KEEPS its supervisedActionKeys selection
    // across a mode change, but a non-act mode can never use them — sent as
    // [] rather than the draft's live value so leaving act genuinely revokes
    // them server-side, not just in the UI, while still letting the
    // operator's selection reappear if they return to act before saving.
    //
    // #5049: an ORG row never sends `supervisedActionKeys` — the server 422s
    // (`supervised_keys_grant_only`) any org-row write that ADDS a key the
    // row does not already hold, because a key goes live on an org row only
    // through the four-eyes grant executor (spec §4.4). Neither caller offers
    // an org row an editable selection, so there is nothing of the
    // operator's to send; leaving the property out of `actAssets` is what
    // "leave the stored value alone" means to the one-level PATCH merge
    // (updatePolicyColumns merges { ...stored.actAssets, ...input.actAssets }),
    // and the server defaults a create's omitted key to `[]`. Partner rows are
    // the ceiling and are still edited directly here.
    actAssets: {
      ...(draft.ownerScope === 'organization'
        ? {}
        : { supervisedActionKeys: draft.mode === 'act' ? draft.supervisedActionKeys : [] }),
      scriptIds: draft.scriptIds,
    },
  };

  // W05: the policy model, by offering. Create: only a real choice (null =
  // follow the ai_agents default, the server's default). Update: only when
  // the user changed it - an unrelated edit must never re-bind (and
  // re-permission-check) the model.
  const modelPart = opts.isCreate
    ? (draft.offeringId ? { offeringId: draft.offeringId } : {})
    : (draft.offeringIdTouched ? { offeringId: draft.offeringId } : {});
  Object.assign(policy, modelPart);
  if (opts.toolCapabilitiesChosen !== undefined) policy.toolCapabilitiesChosen = opts.toolCapabilitiesChosen;

  if (!opts.isCreate) return policy;

  const body: Record<string, unknown> = {
    ...policy,
    kind: draft.kind,
    ownerScope: draft.ownerScope,
  };
  if (draft.ownerScope === 'organization') body.orgId = opts.orgId;
  return body;
}
