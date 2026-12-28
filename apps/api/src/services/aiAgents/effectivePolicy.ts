import { and, eq, isNull } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import {
  AI_AGENT_KINDS,
  AI_AGENT_LIMIT_DEFAULTS,
  AI_AGENT_POLICY_SNAPSHOT_VERSION,
  aiAgentActAssetsSchema,
  aiAgentLimitsSchema,
  aiAgentProtectedResourcesSchema,
  aiAgentRecipientsSchema,
  aiAgentTriggersSchema,
  minAgentMode,
  type AgentCeilingDto,
  type AiAgentKind,
  type AiAgentLimits,
  type AiAgentPolicy,
  type AiAgentPolicyProvenance,
  type AiAgentPolicySnapshot,
} from '@breeze/shared';
import { envFlag } from '../../config/env';
import {
  db,
  getCurrentDbAccessContext,
  runOutsideDbContext,
  withSystemDbAccessContext,
} from '../../db';
// Direct module imports, NOT the ../../db/schema barrel: this module now sits
// on the intent-release path (wave 3b), and pulling the barrel would force
// every partial-mock unit test of that path to stub the entire schema surface.
import { aiAgents, type AiAgentRow } from '../../db/schema/aiAgents';
import { organizations } from '../../db/schema/orgs';
import type { AuthContext } from '../../middleware/auth';
import { wispServiceNamesMatch } from '../wisp/serviceNameMatch';
import type { WispNameRule } from '../wisp/serviceNames';
import { intersectToolRefs } from './toolAllowlist';

type PolicyRowFields = Pick<
  AiAgentRow,
  | 'enabled'
  | 'mode'
  | 'toolAllowlist'
  | 'protectedResources'
  | 'limits'
  | 'triggers'
  | 'recipients'
  | 'actAssets'
  | 'instructions'
  | 'cooldownSeconds'
> & Partial<Pick<AiAgentRow, 'offeringId'>>;

export function normalizeAgentPolicy(row: PolicyRowFields): AiAgentPolicy {
  return {
    enabled: row.enabled,
    mode: row.mode,
    // AI model registry W03/W05: the offering the policy is bound to, written
    // at policy-write time (agentOfferingBinding.ts). Absent on a sparse row →
    // unbound. The policy model string was retired in W08 (#7606).
    offeringId: row.offeringId ?? null,
    toolAllowlist: Array.isArray(row.toolAllowlist) ? [...row.toolAllowlist] : [],
    protectedResources: aiAgentProtectedResourcesSchema.parse(row.protectedResources ?? {}),
    limits: aiAgentLimitsSchema.parse(row.limits ?? {}),
    triggers: aiAgentTriggersSchema.parse(row.triggers ?? {}),
    recipients: aiAgentRecipientsSchema.parse(row.recipients ?? {}),
    actAssets: aiAgentActAssetsSchema.parse(row.actAssets ?? {}),
    instructions: row.instructions ?? null,
    cooldownSeconds: row.cooldownSeconds,
  };
}

const union = (a: string[], b: string[]): string[] => Array.from(new Set([...a, ...b]));
const intersect = (a: string[], b: string[]): string[] => a.filter((value) => b.includes(value));
const intersectOptional = (a?: string[], b?: string[]): string[] | undefined =>
  a && b ? intersect(a, b) : a ?? b;

// Limit keys merged with Math.max instead of Math.min. Everything else is
// tighten-only (the org may only narrow). `promoteThreshold` (v9, C3) is a
// BAR, not a budget: a partner who requires 50 verified executions before a
// key becomes promote-eligible must not be undercut by an org row asking for
// 5. Named here, not inline, so a future limit that needs the same exception
// is one addition to this set instead of a special case buried in the loop.
// `sweepPromoteThreshold` (#4442 W05) is the second member, for the same
// reason: it is a BAR on how much sweep-chosen-target evidence a key needs
// before act mode graduates. `maxUnattendedDevicesPerSweep` is deliberately
// NOT here — it is a budget, and max-merging it would let an org WIDEN how
// many machines a sweep may touch unattended, a real safety inversion.
const MAX_MERGED_LIMIT_KEYS: ReadonlySet<keyof AiAgentLimits> = new Set(['promoteThreshold', 'sweepPromoteThreshold']);

type ActAssets = AiAgentPolicy['actAssets'];

/**
 * Wisp autonomy ladder W03b (#12956, wave map C6): the two Wisp acting fields.
 *
 * - `wispActAllowed`: partner AND org, each `=== true`. Both layers must opt
 *   in; this is NOT the org-row-only rule of `anomalyEnabled` /
 *   `ticketAutonomousWrites`, and a partner value alone never enables an org.
 * - `wispRestartServiceNames`: the PARTNER's entries that match some org
 *   entry under a service-name rule (`wispServiceNamesMatch`, once per side),
 *   kept in the partner's spelling; empty when either list is absent. The
 *   rule is the TARGET DEVICE's when the caller knows it (C6:
 *   `wispServiceNameRule(os_type)`): Windows case-insensitive, Linux one
 *   `.service` removed then exact, macOS exact. Because each rule is an
 *   equivalence on names, a service matches an entry of this list exactly
 *   when it matches an entry of the partner list AND an entry of the org list
 *   under that rule, so the eligibility function (C11 term 6) asks this list
 *   and nothing else. With no device (a display or a stored snapshot) the
 *   rule is `exact`: the names both layers spell the same after trim, which
 *   every device rule also lists; a device's own rule may add aliases (case on
 *   Windows, `nginx` / `nginx.service` on Linux).
 *
 * Both are independent of `mode` and `supervisedActionKeys`. With no org row
 * (`org === null`) nothing was opted into: false and []. Absent on both
 * sides stays absent (a row written before W03b), which every reader treats
 * as off / empty, so a partner-only agent's actAssets stays a passthrough.
 */
function mergeWispActFields(
  partner: ActAssets,
  org: ActAssets | null,
  rule: WispNameRule,
): Pick<ActAssets, 'wispActAllowed' | 'wispRestartServiceNames'> {
  const out: Pick<ActAssets, 'wispActAllowed' | 'wispRestartServiceNames'> = {};
  if (partner.wispActAllowed !== undefined || org?.wispActAllowed !== undefined) {
    out.wispActAllowed = partner.wispActAllowed === true && org?.wispActAllowed === true;
  }
  if (partner.wispRestartServiceNames !== undefined || org?.wispRestartServiceNames !== undefined) {
    const orgNames = org?.wispRestartServiceNames ?? [];
    out.wispRestartServiceNames = (partner.wispRestartServiceNames ?? [])
      .filter((name) => orgNames.some((orgName) => wispServiceNamesMatch(name, orgName, rule)));
  }
  return out;
}

export interface MergeAgentPoliciesOptions {
  /**
   * W03b (C6): the target device's service-name rule, for the effective
   * `wispRestartServiceNames`. Absent: `exact` (see mergeWispActFields).
   */
  wispServiceNameRule?: WispNameRule;
}

function mergeLimits(partnerLimits: AiAgentLimits, orgLimits: AiAgentLimits): AiAgentLimits {
  const partner = partnerLimits as unknown as Record<keyof AiAgentLimits, number | boolean>;
  const org = orgLimits as unknown as Record<keyof AiAgentLimits, number | boolean>;
  const merged: Partial<Record<keyof AiAgentLimits, number | boolean>> = {};

  for (const key of Object.keys(AI_AGENT_LIMIT_DEFAULTS) as Array<keyof AiAgentLimits>) {
    const partnerValue = partner[key];
    const orgValue = org[key];
    const useMax = MAX_MERGED_LIMIT_KEYS.has(key);
    if (typeof partnerValue === 'boolean' && typeof orgValue === 'boolean') {
      merged[key] = useMax ? partnerValue || orgValue : partnerValue && orgValue;
      continue;
    }
    // mergeAgentPolicies is exported and pure, so a later caller can hand it a
    // sparse object. Math.min(NaN, x) is NaN, and every downstream
    // `spend > limit` comparison against NaN is false — the limit would stop
    // applying. Fall back to whichever side is a real number, then the default.
    const partnerNumber = Number(partnerValue);
    const orgNumber = Number(orgValue);
    const partnerFinite = Number.isFinite(partnerNumber);
    const orgFinite = Number.isFinite(orgNumber);
    merged[key] = partnerFinite && orgFinite
      ? (useMax ? Math.max(partnerNumber, orgNumber) : Math.min(partnerNumber, orgNumber))
      : partnerFinite
        ? partnerNumber
        : orgFinite
          ? orgNumber
          : (AI_AGENT_LIMIT_DEFAULTS as unknown as Record<string, number>)[key]!;
  }

  return merged as AiAgentLimits;
}

function instructionBlocks(partner: string | null, org: string | null): string | null {
  const parts: string[] = [];
  if (partner) parts.push(`[partner guidance]\n${partner}\n[/partner guidance]`);
  if (org) parts.push(`[organization guidance]\n${org}\n[/organization guidance]`);
  return parts.length > 0 ? parts.join('\n\n') : null;
}

function partnerProvenance(): AiAgentPolicyProvenance {
  return {
    enabled: 'partner',
    mode: 'partner',
    offeringId: 'partner',
    toolAllowlist: 'partner',
    protectedResources: 'partner',
    limits: 'partner',
    triggers: 'partner',
    recipients: 'partner',
    actAssets: 'partner',
    instructions: 'partner',
    cooldownSeconds: 'partner',
  };
}

/**
 * Tighten-only policy merge. The organization row is only an override and can
 * never enable or widen beyond the partner baseline. Pure: no I/O or clock.
 */
export function mergeAgentPolicies(
  partner: AiAgentPolicy,
  org: AiAgentPolicy | null,
  opts: MergeAgentPoliciesOptions = {},
): { effective: AiAgentPolicy; provenance: AiAgentPolicyProvenance } {
  const provenance = partnerProvenance();
  const wispRule: WispNameRule = opts.wispServiceNameRule ?? 'exact';
  if (!org) {
    return {
      // Wave 6 PR 4 follow-up (#3828) — `anomalyEnabled` is the one field on
      // this policy that must NOT pass through from the partner baseline
      // unchanged, even in this "no org override at all" fast path. Every
      // other field's tighten-only contract is "org can only narrow the
      // partner's ceiling", which correctly degrades to "use the partner's
      // value" when there is no org row to narrow with. A binary opt-in
      // safety gate is different: if the partner baseline alone could turn
      // it on, every org under that partner would start receiving
      // anomaly-triggered runs the moment the partner flips one row, with
      // zero action at any individual org. So this ignores partner.triggers.
      // anomalyEnabled here and always resolves to `undefined` (falsy) —
      // see AiAgentTriggers.anomalyEnabled's docstring for the full account,
      // and the general-merge branch below for the "org override present"
      // case (same rule: only the org's OWN value is ever consulted).
      //
      // P2-4 Task A6 (#4191) — `ticketAutonomousWrites` gets the identical
      // treatment, for the identical reason: a partner-wide baseline row
      // must never blanket-enable unattended ticket writes for every org
      // under it. See AiAgentTriggers.ticketAutonomousWrites's docstring.
      //
      // W03/W07 (#4176, W00 C7) — `ticketWorkRuns` and `ticketReplyMode`
      // join it: with no org row the stage is off and replies are `draft`.
      //
      // C3 (P2-5, release-blocking) — `actAssets.supervisedActionKeys` joins
      // that list: it resolves to `[]` here, not the partner's own list.
      // Partner `supervisedActionKeys` is a CEILING (what an org MAY be
      // granted), never an inherited GRANT (what it HAS) — only an org row
      // is a grant. With no org row there is nothing granted, so the
      // effective set is empty even though the partner baseline names keys.
      // Promotion (`manage_ai_agents:authorize_supervised_key`) is the only
      // writer that ever adds a key to an org row; demotion is the only one
      // that ever removes one. See the general-merge branch below for the
      // "org row present" case — unchanged: intersect(partner, org).
      //
      // Only overridden when the partner's actAssets actually carries the
      // key: a pre-this-deploy row's stored jsonb has no `supervisedActionKeys`
      // property at all (schemaVersion predates it, same as the general-merge
      // branch's `?? []` handling), and every read site already reads the
      // field as `effective.actAssets.supervisedActionKeys ?? []`
      // (policyDecide.ts), so `undefined` and `[]` are equivalent at every
      // consumer. Leaving it untouched here keeps this fast path a true
      // passthrough for every other partner-only agent, unchanged by C3.
      //
      // W03b (#12956, C6) — `wispActAllowed` and `wispRestartServiceNames`
      // join the list on the same terms: with no org row nothing was opted
      // into, so a partner `true` / list resolves to `false` / `[]`, never
      // inherited (mergeWispActFields). Absent on the partner stays absent.
      effective: {
        ...partner,
        triggers: { ...partner.triggers, anomalyEnabled: undefined, ticketAutonomousWrites: undefined, ticketWorkRuns: undefined, ticketReplyMode: undefined },
        actAssets: partner.actAssets.supervisedActionKeys !== undefined
          || partner.actAssets.wispActAllowed !== undefined
          || partner.actAssets.wispRestartServiceNames !== undefined
          ? {
              ...partner.actAssets,
              ...(partner.actAssets.supervisedActionKeys !== undefined ? { supervisedActionKeys: [] } : {}),
              ...mergeWispActFields(partner.actAssets, null, wispRule),
            }
          : partner.actAssets,
      },
      provenance,
    };
  }

  const pick = <K extends keyof AiAgentPolicy>(
    key: K,
    value: AiAgentPolicy[K],
    source: AiAgentPolicyProvenance[K],
  ): AiAgentPolicy[K] => {
    provenance[key] = source;
    return value;
  };

  const mode = minAgentMode(partner.mode, org.mode);
  const instructionSource = partner.instructions && org.instructions
    ? 'merged'
    : org.instructions
      ? 'org'
      : 'partner';

  const effective: AiAgentPolicy = {
    enabled: pick(
      'enabled',
      partner.enabled && org.enabled,
      !partner.enabled ? 'partner' : !org.enabled ? 'org' : 'partner',
    ),
    mode: pick('mode', mode, mode === partner.mode ? 'partner' : 'org'),
    // AI model registry W03 (W02 handoff #5): the registry binding is gated by
    // the ai_agents permitted set (the projection of the old
    // ai_budgets.allowed_models list), which the run's resolveModel re-checks
    // at admission and dispatch (it can only narrow).
    // Same precedence as the W02 projection: the org row's binding, else the
    // partner baseline's, else the assignment default (null).
    offeringId: pick('offeringId', org.offeringId ?? partner.offeringId ?? null, org.offeringId ? 'org' : 'partner'),
    toolAllowlist: pick('toolAllowlist', intersectToolRefs(partner.toolAllowlist, org.toolAllowlist), 'merged'),
    protectedResources: pick('protectedResources', {
      services: union(partner.protectedResources.services, org.protectedResources.services),
      paths: union(partner.protectedResources.paths, org.protectedResources.paths),
      registryKeys: union(partner.protectedResources.registryKeys, org.protectedResources.registryKeys),
      deviceTags: union(partner.protectedResources.deviceTags, org.protectedResources.deviceTags),
    }, 'merged'),
    limits: pick('limits', mergeLimits(partner.limits, org.limits), 'merged'),
    triggers: pick('triggers', {
      alertSeverities: intersect(
        partner.triggers.alertSeverities,
        org.triggers.alertSeverities,
      ) as AiAgentPolicy['triggers']['alertSeverities'],
      alertRuleIds: intersectOptional(partner.triggers.alertRuleIds, org.triggers.alertRuleIds),
      // AI patch agent W04 (#5750) — same tighten-only intersection as the
      // other narrowing lists; enforced by evaluateAgentTriggerFilters.
      alertCategories: intersectOptional(partner.triggers.alertCategories, org.triggers.alertCategories),
      siteIds: intersectOptional(partner.triggers.siteIds, org.triggers.siteIds),
      deviceGroupIds: intersectOptional(partner.triggers.deviceGroupIds, org.triggers.deviceGroupIds),
      deviceTags: intersectOptional(partner.triggers.deviceTags, org.triggers.deviceTags),
      anomalyTypes: intersectOptional(partner.triggers.anomalyTypes, org.triggers.anomalyTypes),
      metricNames: intersectOptional(partner.triggers.metricNames, org.triggers.metricNames),
      // `minAnomalyScore` is a FLOOR ("fire only at or above this"), so `max`
      // IS the tighten-only rule — the same direction as the intersections.
      minAnomalyScore: partner.triggers.minAnomalyScore === undefined
        ? org.triggers.minAnomalyScore
        : org.triggers.minAnomalyScore === undefined
          ? partner.triggers.minAnomalyScore
          : Math.max(partner.triggers.minAnomalyScore, org.triggers.minAnomalyScore),
      // Wave 6 PR 3 (#3828, Task 4) — same tighten-only intersection as the
      // other narrowing lists above. Unenforced by the admission subscriber
      // this PR (`AiAgentTriggers.ticketCategories`'s docstring), but merged
      // here anyway so the effective policy never silently drops a value an
      // operator configured, ahead of whichever task wires evaluation in.
      ticketCategories: intersectOptional(partner.triggers.ticketCategories, org.triggers.ticketCategories),
      ticketPriorities: intersectOptional(
        partner.triggers.ticketPriorities,
        org.triggers.ticketPriorities,
      ) as AiAgentPolicy['triggers']['ticketPriorities'],
      respectMaintenanceWindows:
        partner.triggers.respectMaintenanceWindows || org.triggers.respectMaintenanceWindows,
      // Wave 6 PR 4 follow-up (#3828) — deliberately NOT tighten-only
      // intersection/AND, and deliberately NOT "either layer true → true".
      // Reads ONLY the org's own override: `partner.triggers.anomalyEnabled`
      // is never consulted in either direction. See this field's docstring
      // on AiAgentTriggers (packages/shared) and the `!org` branch above
      // (same rule applied to the "no org override" fast path).
      anomalyEnabled: org.triggers.anomalyEnabled === true ? true : undefined,
      // P2-4 Task A6 (#4191) — same org-row-only opt-in as anomalyEnabled
      // directly above: reads ONLY org.triggers.ticketAutonomousWrites,
      // partner.triggers.ticketAutonomousWrites is never consulted in
      // either direction. See AiAgentTriggers.ticketAutonomousWrites's
      // docstring (packages/shared) for the full rationale.
      ticketAutonomousWrites: org.triggers.ticketAutonomousWrites === true ? true : undefined,
      // W03 (#4176, W00 C7) — the ticket work-run stage gate, same org-row-only
      // rule. See AiAgentTriggers.ticketWorkRuns's docstring.
      ticketWorkRuns: org.triggers.ticketWorkRuns === true ? true : undefined,
      // W07 (#4176, W00 C7) — the reply mode, same org-row-only rule: only the
      // org's own `review` turns it on; absent reads as `draft`. See
      // AiAgentTriggers.ticketReplyMode's docstring.
      ticketReplyMode: org.triggers.ticketReplyMode === 'review' ? 'review' : undefined,
    }, 'merged'),
    recipients: pick('recipients', {
      userIds: union(partner.recipients.userIds, org.recipients.userIds),
      roleIds: union(partner.recipients.roleIds, org.recipients.roleIds),
    }, 'merged'),
    // Tighten-only, same as toolAllowlist: an org may only NARROW the
    // partner's authorized script set, never add a script the partner never
    // opted in — an org intersecting against an empty partner baseline stays
    // empty, which is exactly "run_script never act-eligible" (Task 6).
    //
    // supervisedActionKeys (wave 5 Part B, #3827) mirrors scriptIds exactly,
    // for the same reason: an org may only narrow the partner's authorized
    // POLICY_DECIDABLE_TIER3 key set, never widen it. `?? []` on both sides is
    // load-bearing, not defensive — the field is optional on AiAgentActAssets
    // because AI_AGENT_POLICY_SNAPSHOT_VERSION was NOT bumped for it (v3 is
    // already tolerant), so a partner or org row written before this deploy
    // has no `supervisedActionKeys` key in its stored `actAssets` jsonb at
    // all. `normalizeAgentPolicy` fills the shared-schema default of `[]`
    // for any row read through it, but `mergeAgentPolicies` is also exported
    // pure and callable directly with a hand-built AiAgentPolicy (as several
    // tests here do), so the merge itself must not assume the key is present.
    actAssets: pick('actAssets', {
      scriptIds: intersect(partner.actAssets.scriptIds, org.actAssets.scriptIds),
      supervisedActionKeys: intersectToolRefs(
        partner.actAssets.supervisedActionKeys ?? [],
        org.actAssets.supervisedActionKeys ?? [],
      ),
      // W03b (#12956, C6): partner AND org; see mergeWispActFields.
      ...mergeWispActFields(partner.actAssets, org.actAssets, wispRule),
    }, 'merged'),
    instructions: pick(
      'instructions',
      instructionBlocks(partner.instructions, org.instructions),
      instructionSource,
    ),
    cooldownSeconds: pick(
      'cooldownSeconds',
      Math.max(partner.cooldownSeconds, org.cooldownSeconds),
      org.cooldownSeconds > partner.cooldownSeconds ? 'org' : 'partner',
    ),
  };

  return { effective, provenance };
}

/**
 * The "live partner-wide baseline row" predicate, shared by every reader that
 * projects the partner axis: `loadPartnerBaselineKinds`, `loadPartnerBaselineCeiling`,
 * and `resolveEffectiveAgentInner`'s own partner-row lookup. `kind` is
 * optional because `loadPartnerBaselineKinds` scans every kind at once — the
 * other two callers pin a single kind.
 */
function livePartnerBaselineWhere(partnerId: string, kind?: AiAgentKind) {
  return kind === undefined
    ? and(eq(aiAgents.partnerId, partnerId), isNull(aiAgents.orgId), isNull(aiAgents.disabledAt))
    : and(eq(aiAgents.partnerId, partnerId), isNull(aiAgents.orgId), eq(aiAgents.kind, kind), isNull(aiAgents.disabledAt));
}

/**
 * Which `AiAgentKind`s currently have an active (non-disabled) partner-wide
 * baseline row for `partnerId` — i.e. which kinds `resolveEffectiveAgentInner`
 * would NOT reject at its `if (!partnerRow) return null` gate above.
 *
 * #4170: an org-only agent is override-only by design (that gate), but
 * nothing told the create form or the agents list that a given org row is
 * inert until a partner baseline for its kind exists. The LIST route
 * (`GET /ai/agents`) uses this to flag existing org rows, and reports the
 * whole set on the response so the create form can warn BEFORE a kind's org
 * row exists at all — there is nothing to read `hasPartnerBaseline` off of at
 * that point.
 *
 * Read in the CALLER's DB context, like every partner-row read in this file
 * (#5199). An org token never passes `breeze_has_partner_access`, but the
 * SELECT-only `ai_agents_partner_wide_select` branch
 * (2026-10-11-150000-ai-partner-wide-select.sql, #4942) admits exactly its OWN
 * partner's partner-wide rows via `breeze_current_partner_id()`, which every
 * org-scope context builder populates. A `partnerId` other than the caller's
 * own therefore resolves the empty set — RLS, not just the pinning below, is
 * the boundary. These used to go through `readWithPartnerAxisVisibility`, a
 * system-context escape that held a second pooled connection under the
 * request transaction (#1105). `partnerId: null` (no partner axis at all)
 * answers the empty set without a query.
 */
export async function loadPartnerBaselineKinds(
  partnerId: string | null,
): Promise<Set<AiAgentKind>> {
  if (!partnerId) return new Set();

  const rows = await db
    .select({ kind: aiAgents.kind })
    .from(aiAgents)
    .where(livePartnerBaselineWhere(partnerId))
    // Bounded by the partial unique index (`ai_agents_partner_kind_uq`): at
    // most one live partner-wide row per kind, so this can never return more
    // than AI_AGENT_KINDS.length rows.
    .limit(AI_AGENT_KINDS.length);

  return new Set(rows.map((row) => row.kind));
}

/**
 * The partner an organization belongs to — the ceiling an ORG-owned row is
 * narrowed by comes from the organization, never from the caller's own
 * partnerId (a system-scope session has none; #5089 review: POST /preview
 * and GET /ceiling used to hand such a caller no ceiling at all, so the
 * review card promised an unattended run the create then 422'd through
 * scriptAuthorization.ts). Plain org read under the caller's own db context.
 *
 * `organizations.partner_id` is NOT NULL, so `null` here means exactly one
 * thing: the org row is not visible to this context (unknown id, or RLS).
 * A write-time caller must treat that as an invariant violation and fail
 * CLOSED — never as "no baseline" (scriptAuthorization.ts).
 */
export async function resolveOrgPartnerId(orgId: string): Promise<string | null> {
  const [org] = await db
    .select({ partnerId: organizations.partnerId })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  return org?.partnerId ?? null;
}

/**
 * The partner-wide baseline's tool ceiling for ONE kind, projected for an
 * org-scoped caller. Same caller-context read as `loadPartnerBaselineKinds`
 * (#5199); nothing but the two allowlists and the baseline's authorized
 * script ids leaves this function.
 */
export async function loadPartnerBaselineCeiling(
  partnerId: string | null,
  kind: AiAgentKind,
): Promise<AgentCeilingDto | null> {
  if (!partnerId) return null;

  const rows = await db
    .select({ toolAllowlist: aiAgents.toolAllowlist, actAssets: aiAgents.actAssets })
    .from(aiAgents)
    .where(livePartnerBaselineWhere(partnerId, kind))
    .limit(1);

  const row = rows[0];
  if (!row) return null;

  const actAssets = aiAgentActAssetsSchema.parse(row.actAssets ?? {});
  return {
    toolAllowlist: Array.isArray(row.toolAllowlist) ? [...row.toolAllowlist] : [],
    supervisedActionKeys: actAssets.supervisedActionKeys ?? [],
    scriptIds: actAssets.scriptIds ?? [],
  };
}

export type ResolvedAgent = AiAgentPolicySnapshot;

/**
 * Authorized loader. Every read — the organization, its org policy and the
 * partner baseline — runs in the caller's own DB context (#5199); the baseline
 * is visible through `ai_agents_partner_wide_select` and pinned to the partner
 * ID obtained through the caller-authorized organization row.
 */
export async function resolveEffectiveAgent(
  auth: AuthContext,
  orgId: string,
  kind: AiAgentKind,
): Promise<ResolvedAgent | null> {
  if (!auth.canAccessOrg(orgId)) {
    throw new HTTPException(403, { message: 'Organization not accessible' });
  }

  return resolveEffectiveAgentInner(orgId, kind);
}

/**
 * Trigger-path variant of resolveEffectiveAgent. There is no caller
 * AuthContext when an alert or a queue job wakes an agent — the "authority"
 * is the trigger wiring itself, which runs under a system DB context. This
 * MUST only ever be called from run admission (runService) and release
 * tooling; it performs the same org->partner pinning as the authorized
 * loader, minus the canAccessOrg gate.
 */
export async function resolveEffectiveAgentSystem(
  orgId: string,
  kind: AiAgentKind,
): Promise<ResolvedAgent | null> {
  // Already system-scoped (the common case: a BullMQ worker that opened its own
  // system context): read straight through. Re-entering would open a SECOND
  // pooled connection while the first is still held, for no visibility gain —
  // same skip branch as the #2822 partnerAxisRead escape.
  if (getCurrentDbAccessContext()?.scope === 'system') {
    return resolveEffectiveAgentInner(orgId, kind);
  }

  // Load-bearing: a bare system wrapper is a no-op inside an ambient request
  // context, so exit that context before establishing system visibility.
  return runOutsideDbContext(() =>
    withSystemDbAccessContext(() => resolveEffectiveAgentInner(orgId, kind)));
}

async function resolveEffectiveAgentInner(
  orgId: string,
  kind: AiAgentKind,
): Promise<ResolvedAgent | null> {
  const [org] = await db
    .select({ id: organizations.id, partnerId: organizations.partnerId })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  // The trigger path treats a missing organization as an error, not a skip.
  if (!org) throw new HTTPException(404, { message: 'Organization not found' });

  const [orgRow] = await db
    .select()
    .from(aiAgents)
    .where(and(
      eq(aiAgents.orgId, orgId),
      eq(aiAgents.kind, kind),
      isNull(aiAgents.disabledAt),
    ))
    .limit(1);

  // Caller context (#5199): an org session sees its own partner's baseline via
  // `ai_agents_partner_wide_select`; the trigger path above is system-scoped.
  const [partnerRow] = await db
    .select()
    .from(aiAgents)
    .where(livePartnerBaselineWhere(org.partnerId, kind))
    .limit(1);

  // No partner baseline means the org override cannot self-enable the agent.
  if (!partnerRow) return null;

  const merged = mergeAgentPolicies(
    normalizeAgentPolicy(partnerRow),
    orgRow ? normalizeAgentPolicy(orgRow) : null,
  );
  // Call-time read: same reason as the guardrail gate — one normalization,
  // and a kill switch a test can actually flip.
  const effective = envFlag('BREEZE_AI_AGENTS_ENABLED', false)
    ? merged.effective
    : { ...merged.effective, enabled: false };

  return {
    schemaVersion: AI_AGENT_POLICY_SNAPSHOT_VERSION,
    agentId: partnerRow.id,
    kind,
    effective,
    provenance: merged.provenance,
    resolvedAt: new Date().toISOString(),
  };
}
