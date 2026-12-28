// apps/api/src/services/aiAgents/supervisedKeyGrant.ts
/**
 * P2-5 (#4192, Task A2-5) — the PROMOTE executor.
 *
 * The one and only writer that ADDS a colon key to an organization's
 * `ai_agents.actAssets.supervisedActionKeys` — the list `attemptPolicyDecision`
 * consults to release a Tier-3 intent without human fanout. It runs from the
 * `manage_ai_agents:authorize_supervised_key` tool handler, i.e. only ever as
 * the effect of a Tier-3 FOUR-EYES action intent that a second human approved
 * (`services/aiToolsAiAgentGovernance.ts`).
 *
 * APPROVAL TIME IS NOT EXECUTION TIME. Everything the approver relied on is
 * re-established here, under the per-tuple advisory lock, immediately before
 * the write:
 *
 *   - the feature flag (`BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED`) is re-read
 *     LIVE — a flag flipped off during the approval window must not grant;
 *   - the authorizing intent is re-loaded and must name THIS org and carry no
 *     `requesting_agent_run_id` (human origin);
 *   - eligibility is recomputed from the evidence ledger, and the partner
 *     ceiling is re-checked — a key demoted or dropped from the baseline in
 *     the meantime is refused.
 *
 * Every one of those is a REFUSAL, never a silent skip: the handler turns a
 * `SupervisedKeyGrantError` into a returned tool error, which the release
 * paths terminalize as `failed:tool_returned_error` rather than recording a
 * grant that never happened as a success.
 *
 * A DUPLICATE REQUEST IS A REFUSAL TOO, and it is the one refusal whose
 * observable outcome an operator will actually meet, so it is spelled out
 * here for the approvals UI (Tasks 17/18): a second approved intent naming a
 * key this org already holds terminalizes `failed` with reason
 * `already_granted`. The array invariant the plan asks for ("a duplicate key
 * => idempotent, one entry") holds either way — the key is never appended
 * twice — but the two readings differ in what the RECORD says, and the
 * refusal is the one that keeps it honest:
 *
 *   - `ai_agent_graduation.promoted_intent_id` / `promoted_at` keep naming
 *     the approval that ACTUALLY granted the key. Completing the duplicate
 *     would either overwrite that provenance or complete an intent with no
 *     audit row behind it — a hole in the trail for an authority grant.
 *   - there is exactly ONE `ai.agent.supervised_key.authorized` audit row per
 *     real grant, never one per approval of it.
 *   - no legitimate retry is ever mis-reported as a duplicate: this executor
 *     cannot be re-entered for the same intent. The release worker claims the
 *     row with a CAS `approved -> executing` before calling any tool, a BullMQ
 *     redelivery loses that CAS and exits without executing, and the
 *     stale-executing reaper (`jobs/intentExpiryReaper.ts`) TERMINALIZES a
 *     stuck row rather than re-releasing it. `already_granted` therefore only
 *     ever means a genuinely second request.
 *
 * A UI that wants to soften this should render the reason, not re-run the
 * grant: `already_granted` is the "nothing to do, the key is live" signal.
 *
 * TENANCY. The whole executor runs in ONE system transaction (the partner
 * baseline row is invisible to an org-scoped reader), so — per this repo's
 * invariant — every statement predicates on `org_id`/`partner_id` explicitly
 * even though RLS passes unconditionally there. `orgId` itself is never
 * trusted from tool arguments: the handler has already compared it against
 * the executing auth context's org, and the first thing below re-compares it
 * against the intent's own immutable `org_id`.
 */
import { and, eq, isNull, sql } from 'drizzle-orm';
import {
  WISP_PILOT_OP_KEY,
  type AiAgentKind,
  type AiAgentPolicy,
  type WispPromotionBlockedReason,
} from '@breeze/shared';
import {
  db,
  getCurrentDbAccessContext,
  runOutsideDbContext,
  withSystemDbAccessContext,
} from '../../db';
// Direct module imports, NOT the ../../db/schema barrel — same reason
// graduationService.ts and effectivePolicy.ts give: this module is reachable
// from the intent-release path, and pulling the barrel would force every
// partial-mock unit test of that path to stub the entire schema surface.
import { actionIntents } from '../../db/schema/actionIntents';
import { aiAgentGraduation } from '../../db/schema/aiAgentGraduation';
import { aiAgents, type AiAgentRow } from '../../db/schema/aiAgents';
import { organizations } from '../../db/schema/orgs';
import { policyDecideEnabled, wispEvidenceEnabled } from '../../config/env';
import { createAuditLog } from '../auditService';
import { computeEffectDigestForRelease, hasPinnedDigest } from '../actionIntents/effectDigest';
import { wispOperationLockKey } from '../wisp/effectIdentity';
import {
  grantWispPromotion,
  readWispBaselineAgentId,
  readWispPromotion,
  WISP_BASELINE_AGENT_KIND,
} from '../wisp/promotions';
import { AgentAccessDeniedError } from './access';
import { withAgentRowLocked } from './agentService';
import { mergeAgentPolicies, normalizeAgentPolicy } from './effectivePolicy';
import { evaluateGraduation, evaluateWispPromotion, withGraduationLock } from './graduationService';

/**
 * Why a grant was refused. Every member terminalizes the release as
 * `failed:tool_returned_error` with this code as the reason.
 *
 * Three of these are not in the plan's original union and are recorded here
 * as deliberate additions:
 *   - `org_mismatch` — the controller's ruling requires the executor to
 *     re-assert `args.orgId === intent.orgId`; the plan named no code for
 *     the refusal it mandates.
 *   - `no_authorizing_intent` — the tool was reached without a release
 *     context, or the intent row is gone. A grant with no recorded
 *     authorizing approval has no provenance, so it fails closed.
 */
export type SupervisedKeyGrantCode =
  | 'policy_decide_disabled'
  | 'not_eligible'
  | 'needs_partner_baseline'
  | 'agent_not_found'
  | 'already_granted'
  | 'non_human_origin'
  | 'org_mismatch'
  | 'no_authorizing_intent'
  // #12956 W03a — the Wisp lane's refusals (`authorizeWispPromotion`):
  //   `wisp_evidence_disabled` BREEZE_WISP_EVIDENCE_ENABLED is off (read live);
  //   `same_person`            the requester and the approver are not two
  //                            different, recorded people;
  //   `promotion_not_removed`  an earlier promotion of the operation no longer
  //                            counts but has not been removed, so a new one
  //                            cannot be recorded beside it;
  //   `content_changed`        the promotion history the approval was bound to
  //                            (the intent's effect digest) is not the history
  //                            under the operation lock: a promotion was
  //                            granted or revoked after the release's own pin
  //                            check. Same word as the release's refusal;
  //   and the eligibility reasons of `evaluateWispPromotion` (`not_pilot`,
  //   `has_failures`, `below_assessment_threshold`, `too_recent`,
  //   `already_promoted`), verbatim.
  | 'wisp_evidence_disabled'
  | 'same_person'
  | 'promotion_not_removed'
  | 'content_changed'
  | WispPromotionBlockedReason;

export class SupervisedKeyGrantError extends Error {
  constructor(public readonly code: SupervisedKeyGrantCode, message: string) {
    super(message);
    this.name = 'SupervisedKeyGrantError';
  }
}

export interface AuthorizeSupervisedKeyInput {
  /**
   * The org the key is granted for. NOT trusted from tool arguments: the
   * handler compares it against the executing auth context (which the release
   * path pins to the intent's `org_id`), and the intent re-load below compares
   * it again against the immutable column.
   */
  orgId: string;
  kind: AiAgentKind;
  opKey: string;
  /** The four-eyes intent whose release is executing this grant. */
  intentId: string;
  /** The human the release path rebuilt the auth context from. */
  actorUserId: string;
}

export interface AuthorizeSupervisedKeyResult {
  /** The EFFECTIVE agent id — the partner baseline row, what evidence is keyed by. */
  agentId: string;
  /** The ORG row the key actually landed on (cloned from effective when absent). */
  orgAgentId: string;
  /** The org row's supervised keys AFTER the append, sorted. */
  keys: string[];
}

/** The Wisp lane's result: a promotion record, nothing armed (#12956 W03a). */
export interface AuthorizeWispPromotionResult {
  lane: 'wisp';
  /** The new `wisp_operation_promotions` row. */
  promotionId: string;
  /** The partner baseline triage agent the promotion is bound to. */
  agentId: string;
}

/** The authorizing intent as both lanes read it. */
interface AuthorizingIntent {
  id: string;
  orgId: string;
  requestingAgentRunId: string | null;
  actionName: string;
  arguments: unknown;
  /** The effect pin stored at creation; the Wisp lane recomputes it under its lock. */
  effectDigest: string | null;
  requestedByUserId: string | null;
  decidedByUserId: string | null;
}

/**
 * The promotion lane the approved intent carries. Arguments that are an
 * object without `lane` are the ordinary lane (as written before the Wisp
 * lane existed); an exact `'wisp'` or `'ordinary'` names its lane. Anything
 * else (arguments that are not an object, or a `lane` of any other value) is
 * `null`: no lane was approved, and the caller refuses it rather than
 * defaulting to the ordinary lane, which writes keys.
 */
function intentLane(args: unknown): 'wisp' | 'ordinary' | null {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return null;
  if (!Object.prototype.hasOwnProperty.call(args, 'lane')) return 'ordinary';
  const lane = (args as Record<string, unknown>).lane;
  return lane === 'wisp' || lane === 'ordinary' ? lane : null;
}

/** Join the ambient system context, or open one. Mirrors `graduationService.ts`. */
async function inSystemDbContext<T>(fn: () => Promise<T>): Promise<T> {
  if (getCurrentDbAccessContext()?.scope === 'system') return fn();
  return runOutsideDbContext(() => withSystemDbAccessContext(fn, 'aiAgents.supervisedKeyGrant'));
}

/**
 * The org row a fresh clone must carry so the agent keeps behaving EXACTLY as
 * it does today. A row built from schema defaults would land `enabled: false`,
 * `mode: 'off'` and an empty allowlist — i.e. promoting a key would silently
 * turn the org's agent off, which is the opposite of what the approver
 * authorized.
 *
 * The material is `mergeAgentPolicies(partner, null).effective`, NOT
 * `resolveEffectiveAgentSystem`: that loader additionally forces
 * `enabled: false` when the `BREEZE_AI_AGENTS_ENABLED` kill switch is off, and
 * persisting a kill-switch artifact into a policy row would outlive the switch.
 * No model is copied, and `offeringId` deliberately is not either: the org
 * clone stays unbound so the agent keeps following the partner baseline's
 * offering through the merge, which is what routed it before (W08, #7606).
 *
 * Two fields deliberately do NOT come from `effective`:
 *   - `instructions` stays NULL. The effective value is the RENDERED
 *     `[partner guidance]…` block; storing it as the ORG's own instructions
 *     would make the next merge wrap it a second time inside
 *     `[organization guidance]`. Partner instructions already flow through
 *     the merge, so NULL is the neutral override.
 *   - `supervisedActionKeys` stays `[]`, which is what the effective policy
 *     already reports for an org with no row (C3: the partner list is a
 *     CEILING, never an inherited grant). The key is appended afterwards, by
 *     the one writer allowed to do it.
 *
 * Two things `createAgent` does that this deliberately does NOT:
 *
 *   - `ensureManagedTriageAutomation`. The partner baseline's own managed
 *     automation already fires for every org beneath it, and the admission
 *     gate resolves the EFFECTIVE agent for the device's org (an org override
 *     wins over the managed baseline — see `automationRuntime.ts`'s
 *     `ai_triage` dispatch). Seeding a second, org-scoped automation would add
 *     a duplicate row to the customer's Automations list for a policy override
 *     they never asked to create.
 *   - `publishPolicyChanged`. The `ai.agent.policy_changed` event has no
 *     subscriber today (`agentService.ts`'s own TODO), and this executor has
 *     no `AuthContext` to attribute one with — the audit row below is the
 *     record of the change.
 *
 * A NOTE FOR REVIEWERS: cloning materializes the partner's CURRENT policy as
 * an org override, so from here on the org follows the partner only where the
 * merge is tighten-only (a partner that later NARROWS still wins; a partner
 * that later WIDENS does not reach this org). That is inherent to the plan's
 * "clone the effective policy" instruction — the alternative, a row of schema
 * defaults, would disable the agent outright — and is why the clone happens
 * only when no org row exists at all.
 */
function cloneValuesFromEffective(
  orgId: string,
  kind: AiAgentKind,
  partnerRow: AiAgentRow,
  actorUserId: string,
): typeof aiAgents.$inferInsert {
  const effective: AiAgentPolicy = mergeAgentPolicies(
    normalizeAgentPolicy(partnerRow),
    null,
  ).effective;

  return {
    orgId,
    partnerId: null,
    kind,
    name: partnerRow.name,
    enabled: effective.enabled,
    mode: effective.mode,
    toolAllowlist: effective.toolAllowlist,
    protectedResources: effective.protectedResources,
    limits: effective.limits,
    triggers: effective.triggers,
    recipients: effective.recipients,
    actAssets: { ...effective.actAssets, supervisedActionKeys: [] },
    instructions: null,
    cooldownSeconds: effective.cooldownSeconds,
    createdBy: actorUserId,
    lastUpdatedBy: actorUserId,
    updatedAt: new Date(),
  };
}

/** The live ORG override row for `(org, kind)`, SELECT … FOR UPDATE. */
async function lockOrgRow(orgId: string, kind: AiAgentKind): Promise<AiAgentRow | null> {
  const [row] = await db
    .select()
    .from(aiAgents)
    .where(and(
      eq(aiAgents.orgId, orgId),
      eq(aiAgents.kind, kind),
      isNull(aiAgents.disabledAt),
    ))
    .limit(1)
    .for('update');
  return row ?? null;
}

/**
 * Grants one supervised action key to one organization's agent.
 *
 * Ordering is load-bearing. The advisory lock is taken as soon as the
 * `(org, agent, op_key)` tuple is known and held for the rest of the
 * transaction, so this executor, `refreshGraduationRow` and the demote path
 * can never interleave on the same tuple. Inside it the PARTNER baseline is
 * locked before the ORG row: every writer that touches both takes them in
 * that order, which is what makes a deadlock structurally impossible rather
 * than merely unlikely.
 */
export async function authorizeSupervisedKey(
  input: AuthorizeSupervisedKeyInput,
): Promise<AuthorizeSupervisedKeyResult | AuthorizeWispPromotionResult> {
  const { orgId, kind, opKey, intentId, actorUserId } = input;

  return inSystemDbContext(async () => {
    // (1) The authorizing intent. `org_id`, `requesting_agent_run_id` and
    // `arguments` are immutable columns on `action_intents`, so this is the
    // authoritative answer to "which org did a human approve this for, was it
    // a human, and which lane did they approve".
    const [intent] = await db
      .select({
        id: actionIntents.id,
        orgId: actionIntents.orgId,
        requestingAgentRunId: actionIntents.requestingAgentRunId,
        actionName: actionIntents.actionName,
        arguments: actionIntents.arguments,
        effectDigest: actionIntents.effectDigest,
        requestedByUserId: actionIntents.requestedByUserId,
        decidedByUserId: actionIntents.decidedByUserId,
      })
      .from(actionIntents)
      .where(eq(actionIntents.id, intentId))
      .limit(1);

    // The lane comes from the approved intent's own arguments, never from the
    // tool input. An intent without `lane` is the ordinary lane, exactly as
    // before the Wisp lane existed; an intent whose arguments name no valid
    // lane authorizes nothing. (A missing intent is refused below, after the
    // ordinary flag, as before.)
    const lane = intent ? intentLane(intent.arguments) : 'ordinary';
    if (lane === null) {
      throw new SupervisedKeyGrantError(
        'no_authorizing_intent',
        'The approved action intent names no promotion lane this grant can use',
      );
    }

    // ORDINARY lane: the flag is read LIVE, before every other check — it may
    // have moved since the approval was raised. The Wisp lane never needs it
    // (#12956 W03a plan D8: a Wisp promotion arms nothing).
    if (lane === 'ordinary' && !policyDecideEnabled()) {
      throw new SupervisedKeyGrantError(
        'policy_decide_disabled',
        'Policy-decided releases are disabled; the supervised key was not granted',
      );
    }

    if (!intent) {
      throw new SupervisedKeyGrantError(
        'no_authorizing_intent',
        'No approved action intent authorizes this grant',
      );
    }
    if (intent.orgId !== orgId) {
      throw new SupervisedKeyGrantError(
        'org_mismatch',
        'The grant names a different organization than the approved intent',
      );
    }
    // An `ai_agent` principal can never reach this tool (AGENT_HUMAN_ONLY_TOOLS
    // in aiGuardrails.ts denies it above the allowlist), so this is
    // defence-in-depth against a row written by any future path that skips it:
    // an agent that could grant itself unattended authority is the one
    // escalation no approval scope contains.
    if (intent.requestingAgentRunId !== null) {
      throw new SupervisedKeyGrantError(
        'non_human_origin',
        'Supervised keys may only be granted by a human-originated intent',
      );
    }

    if (lane === 'wisp') return authorizeWispPromotion(input, intent);

    // (2) Resolve the EFFECTIVE agent id — always the PARTNER baseline row,
    // which is what every evidence row and every graduation row is keyed by.
    // Pinned through the organization's own partner, never a caller-named one.
    const [org] = await db
      .select({ partnerId: organizations.partnerId })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1);
    if (!org) {
      throw new SupervisedKeyGrantError('agent_not_found', 'Organization not found');
    }
    const [baseline] = await db
      .select({ id: aiAgents.id })
      .from(aiAgents)
      .where(and(
        eq(aiAgents.partnerId, org.partnerId),
        isNull(aiAgents.orgId),
        eq(aiAgents.kind, kind),
        isNull(aiAgents.disabledAt),
      ))
      .limit(1);
    if (!baseline) {
      throw new SupervisedKeyGrantError(
        'agent_not_found',
        'No partner baseline agent of this kind exists for this organization',
      );
    }
    const agentId = baseline.id;

    return withGraduationLock(orgId, agentId, opKey, async () => {
      // (3) Eligibility, recomputed from the ledger under the lock. `promoted`
      // means the effective grant already holds the key: refuse rather than
      // re-stamp, so the graduation row keeps pointing at the intent that
      // actually granted it.
      const graduation = await evaluateGraduation(orgId, agentId, opKey);
      if (graduation.state === 'promoted') {
        throw new SupervisedKeyGrantError('already_granted', `"${opKey}" is already authorized`);
      }
      if (graduation.blockedReason === 'needs_partner_baseline') {
        throw new SupervisedKeyGrantError(
          'needs_partner_baseline',
          `"${opKey}" is no longer inside the partner baseline ceiling`,
        );
      }
      if (graduation.state !== 'eligible') {
        throw new SupervisedKeyGrantError(
          'not_eligible',
          `"${opKey}" is no longer eligible for promotion (${graduation.blockedReason ?? 'not eligible'})`,
        );
      }

      // (4) PARTNER first, ORG second — see the function docstring.
      const [partnerRow] = await db
        .select()
        .from(aiAgents)
        .where(and(
          eq(aiAgents.partnerId, org.partnerId),
          isNull(aiAgents.orgId),
          eq(aiAgents.kind, kind),
          isNull(aiAgents.disabledAt),
        ))
        .limit(1)
        .for('update');
      // Identity, not mere existence: a baseline disabled and replaced between
      // the unlocked read above and this lock is a DIFFERENT agent, and the
      // evidence this promotion rests on belongs to the old one.
      if (!partnerRow || partnerRow.id !== agentId) {
        throw new SupervisedKeyGrantError(
          'agent_not_found',
          'The partner baseline agent changed while the grant was being released',
        );
      }

      let orgRow = await lockOrgRow(orgId, kind);
      const cloned = orgRow === null;
      if (!orgRow) {
        // ON CONFLICT DO NOTHING against the partial unique index, then
        // re-read under the lock: a concurrent creator may have won, and the
        // append below must land on whichever row actually exists.
        await db
          .insert(aiAgents)
          .values(cloneValuesFromEffective(orgId, kind, partnerRow, actorUserId))
          .onConflictDoNothing({
            target: [aiAgents.orgId, aiAgents.kind],
            where: sql`${aiAgents.disabledAt} is null`,
          });
        orgRow = await lockOrgRow(orgId, kind);
        if (!orgRow) {
          throw new SupervisedKeyGrantError(
            'agent_not_found',
            'The organization agent row could not be created for this grant',
          );
        }
      }
      const orgAgentId = orgRow.id;

      // (5) Append through the canonical `actAssets` writer. It re-takes the
      // row lock this transaction already holds (a no-op) rather than issuing
      // a bare UPDATE, so every writer of this column goes through one place.
      let keys: string[];
      try {
        keys = await withAgentRowLocked(null, orgAgentId, async (locked) => {
          const stored = normalizeAgentPolicy(locked);
          const current = stored.actAssets.supervisedActionKeys ?? [];
          if (current.includes(opKey)) {
            throw new SupervisedKeyGrantError('already_granted', `"${opKey}" is already authorized`);
          }
          const next = [...current, opKey].sort();
          await db
            .update(aiAgents)
            .set({
              actAssets: { ...stored.actAssets, supervisedActionKeys: next },
              lastUpdatedBy: actorUserId,
              updatedAt: new Date(),
            })
            .where(eq(aiAgents.id, orgAgentId));
          return next;
        }, { orgId });
      } catch (err) {
        if (err instanceof AgentAccessDeniedError) {
          throw new SupervisedKeyGrantError(
            'agent_not_found',
            'The organization agent row disappeared while the grant was being released',
          );
        }
        throw err;
      }

      // (6) Identifiers only — never a rationale, never the approver's or the
      // model's prose (this row is read back into operator-facing surfaces).
      await createAuditLog({
        orgId,
        actorType: 'user',
        actorId: actorUserId,
        action: 'ai.agent.supervised_key.authorized',
        resourceType: 'ai_agent',
        resourceId: orgAgentId,
        details: {
          agentId,
          orgAgentId,
          kind,
          opKey,
          intentId,
          clonedFromEffective: cloned,
        },
        result: 'success',
      });

      const promotedAt = new Date();
      await db
        .insert(aiAgentGraduation)
        .values({
          orgId,
          agentId,
          opKey,
          state: 'promoted',
          promotedAt,
          promotedIntentId: intentId,
          updatedAt: promotedAt,
        })
        .onConflictDoUpdate({
          target: [aiAgentGraduation.orgId, aiAgentGraduation.agentId, aiAgentGraduation.opKey],
          set: {
            state: 'promoted',
            promotedAt,
            promotedIntentId: intentId,
            // A promotion ENDS a demotion: leaving `demoted_at` set would keep
            // the evidence window clamped at the old demotion and make the
            // freshly promoted key read as blocked on the next refresh.
            demotedAt: null,
            demoteReason: null,
            demoteRunId: null,
            demoteWatchId: null,
            updatedAt: promotedAt,
          },
        });

      return { agentId, orgAgentId, keys };
    });
  });
}

/**
 * #12956 W03a (plan D2, D3, D6, D7, D8; wave map C12) — the Wisp lane of the
 * promotion executor. It records a promotion and arms nothing: it never reads
 * or writes `supervisedActionKeys`, never writes `ai_agent_graduation`, and no
 * reader of the record allows an action in W03a.
 *
 * Runs in the caller's system transaction (the intent re-load and the org and
 * human-origin checks above are shared with the ordinary lane), in this order:
 *   1. `BREEZE_WISP_EVIDENCE_ENABLED`, read live (not the global policy-decide
 *      flag);
 *   2. the pilot only: `manage_services:restart` on the triage agent;
 *   3. two different people: the intent's requester and its approver are both
 *      recorded and differ (the table's CHECK repeats it; this refusal comes
 *      first, before any lock or write);
 *   4. the org's current, enabled partner baseline triage agent (read only);
 *   5. `wisp-operation:<org>:<op>`, BEFORE the graduation lock and before any
 *      agent row is locked, the order every site that takes both keeps;
 *   6. the graduation lock for (org, baseline agent, op);
 *   7. under both: the baseline is re-read (a replaced baseline refuses), the
 *      current promotion is read, Wisp-lane eligibility is recomputed, the
 *      intent's effect pin is recomputed and compared, and the row is
 *      inserted with `promoted_at = clock_timestamp()`.
 *
 * The pin check (step 7) is the release's own `content_changed` check made
 * again where it decides: the release compares the pin BEFORE this lock, and
 * an operator revoke takes no operation lock, so a revoke can land between
 * the two. The pin is the promotion history of (org, op) (`effectDigest.ts`,
 * the `manage_ai_agents` resolver), recomputed through the same
 * `computeEffectDigestForRelease` the release uses. It runs after the
 * current-promotion read on purpose: once that read found no unrevoked row,
 * nothing can change the history before the insert (a grant needs this lock,
 * and there is nothing left to revoke), so the comparison is exact; and when
 * that read found an unrevoked row the executor has already refused.
 * Every refusal is a `SupervisedKeyGrantError`, which the handler returns so
 * the release terminalizes the intent `failed` with the code as its reason.
 */
async function authorizeWispPromotion(
  input: AuthorizeSupervisedKeyInput,
  intent: AuthorizingIntent,
): Promise<AuthorizeWispPromotionResult> {
  const { orgId, kind, opKey, intentId, actorUserId } = input;

  if (!wispEvidenceEnabled()) {
    throw new SupervisedKeyGrantError(
      'wisp_evidence_disabled',
      'Wisp evidence is turned off; the promotion was not recorded',
    );
  }
  if (opKey !== WISP_PILOT_OP_KEY || kind !== WISP_BASELINE_AGENT_KIND) {
    throw new SupervisedKeyGrantError(
      'not_pilot',
      'Only restarting a service through the triage agent can be promoted for Wisp',
    );
  }
  const requestedBy = intent.requestedByUserId;
  const approvedBy = intent.decidedByUserId;
  if (!requestedBy || !approvedBy || requestedBy === approvedBy) {
    throw new SupervisedKeyGrantError(
      'same_person',
      'A Wisp promotion needs two different people: the person who asked and a different person who approved',
    );
  }

  const baselineId = await readWispBaselineAgentId(orgId);
  if (!baselineId) {
    throw new SupervisedKeyGrantError(
      'agent_not_found',
      'No enabled partner baseline triage agent exists for this organization',
    );
  }

  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${wispOperationLockKey(orgId, opKey)}, 0))`);

  return withGraduationLock(orgId, baselineId, opKey, async () => {
    // Identity under the locks: a baseline replaced since the read above is a
    // different agent, and the evidence this promotion rests on is the old one's.
    if ((await readWispBaselineAgentId(orgId)) !== baselineId) {
      throw new SupervisedKeyGrantError(
        'agent_not_found',
        'The partner baseline triage agent changed while the promotion was being recorded',
      );
    }

    const current = await readWispPromotion(orgId, opKey);
    const evaluation = await evaluateWispPromotion(orgId, baselineId, opKey, { promotionValid: current.valid });
    if (evaluation.blockedReason !== null) {
      throw new SupervisedKeyGrantError(
        evaluation.blockedReason,
        `"${opKey}" cannot be promoted for Wisp now (${evaluation.blockedReason})`,
      );
    }
    if (current.row && current.row.revokedAt === null) {
      throw new SupervisedKeyGrantError(
        'promotion_not_removed',
        'An earlier promotion of this operation no longer counts and must be removed before a new one is recorded',
      );
    }

    // The approval is bound to the promotion history it was raised against.
    // A Wisp-lane intent with no pin authorizes nothing.
    const pin = await computeEffectDigestForRelease(
      intent.actionName,
      intent.arguments as Record<string, unknown>,
      db,
      { intentOrgId: intent.orgId },
    );
    if (!hasPinnedDigest(intent)) {
      throw new SupervisedKeyGrantError(
        'content_changed',
        'This request carries no record of the promotion state it was approved against; request it again',
      );
    }
    if (pin.digest !== intent.effectDigest) {
      throw new SupervisedKeyGrantError(
        'content_changed',
        'A promotion of this operation was recorded or removed after this request was approved; request it again',
      );
    }

    const granted = await grantWispPromotion({
      orgId,
      agentId: baselineId,
      opKey,
      promotingIntentId: intentId,
      requestedByUserId: requestedBy,
      approvedByUserId: approvedBy,
    });
    if (!granted.inserted) {
      throw new SupervisedKeyGrantError('already_granted', 'This approval has already recorded its promotion');
    }

    // Identifiers only, as for the ordinary grant.
    await createAuditLog({
      orgId,
      actorType: 'user',
      actorId: actorUserId,
      action: 'ai.agent.wisp_promotion.authorized',
      resourceType: 'wisp_operation_promotion',
      resourceId: granted.id,
      details: {
        promotionId: granted.id,
        agentId: baselineId,
        opKey,
        intentId,
        requestedByUserId: requestedBy,
        approvedByUserId: approvedBy,
      },
      result: 'success',
    });

    return { lane: 'wisp', promotionId: granted.id, agentId: baselineId };
  });
}
