import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { MCP_UNATTENDED_PROPOSAL_CEILINGS, TOUCH_CLASSES, protectedResourcesNarrowed, riskTierRank, retiredAiModelField, type McpUnattendedProposalCeiling } from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { auditLogs } from '../db/schema/audit';
import { aiScriptPolicies, type AiScriptPolicyRow } from '../db/schema/aiScriptPolicies';
import { zValidator } from '../lib/validation';
import { authMiddleware, hasSatisfiedMfa, requireMfa, requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import { getUserEpochs } from '../services/authEpochs';
import { createAuditLogAsync, markRequestAuditWritten } from '../services/auditService';
import { consumeStepUpGrant, partnerMcpProposalCeilingResourceDigest, partnerScriptCeilingResourceDigest, wideningProtectedResources, type ScriptLaneWideningDelta, type StepUpGrantBinding } from '../services/mfaStepUpGrant';
import { canManagePartnerWidePolicies, PARTNER_WIDE_WRITE_DENIED_MESSAGE } from '../services/partnerWideAccess';
import { PERMISSIONS, userCanDecideApprovals } from '../services/permissions';
import { ENABLE_2FA } from './auth/schemas';
import { toScriptPolicyDto } from './ai/scriptPolicy';

/**
 * AI script authoring W04 (#5612): the partner CEILING half of
 * `ai_script_policies` (spec §4.1, D10). `unattended_allowed` lives only
 * here, and `unattended_enabled` deliberately does NOT: a partner enabling
 * the lane for every org under it in one write is precisely the
 * blanket-enablement hazard D10 splits the ceiling from the grant to prevent
 * (the `.strict()` schema is what 422s it).
 *
 * `max_unattended_risk_tier` is capped at `medium` — a high/critical script
 * is never lane-eligible at any level (spec §4.6 invariant 3).
 *
 * Writes are gated on `canManagePartnerWidePolicies` (the single source of
 * truth for partner-wide write authority, #2135 step 2), on
 * `ai_agents:write` (`requirePermission`), and on `requireMfa()` — a
 * read-only or non-MFA partner user must not be able to raise this ceiling.
 * Setting `unattendedAllowed` true, and any WIDENING save while it is
 * already true (tier/classes/rate/any removed protectedResources entry/proposingEnabled),
 * is the same privileged transition as the org-scope grant
 * (`routes/ai/scriptPolicy.ts`'s `requireLaneGrant`) and needs
 * `approvals:decide` plus a fresh, resource-bound step-up grant.
 */

/** Rolls the ceiling save back when its step-up grant does not consume. */
class StepUpGrantRefused extends Error {
  constructor() {
    super('step-up grant refused');
  }
}

const RISK_TIER_RANK: Record<'low' | 'medium', number> = { low: 0, medium: 1 };
const STEP_UP_REQUIRED_BODY = { error: 'Step-up required', code: 'STEP_UP_REQUIRED' } as const;
const protectedResourcesSchema = z.object({
  services: z.array(z.string().trim().min(1).max(200)).max(200),
  paths: z.array(z.string().trim().min(1).max(500)).max(200),
  registryKeys: z.array(z.string().trim().min(1).max(500)).max(200),
  deviceTags: z.array(z.string().trim().min(1).max(100)).max(200),
});

const partnerUpdateSchema = z
  .object({
    proposingEnabled: z.boolean().optional(),
    unattendedAllowed: z.boolean().optional(),
    maxUnattendedRiskTier: z.enum(['low', 'medium']).optional(),
    unattendedAllowedClasses: z.array(z.enum(TOUCH_CLASSES)).max(TOUCH_CLASSES.length).optional(),
    maxUnattendedPerHour: z.number().int().min(0).max(100).optional(),
    protectedResources: protectedResourcesSchema.optional(),
    /** Retired (W08, #7606): rejected with 400 naming its replacement, the script_reviewer
     * assignment under /ai/models. Declared so the strict schema names the field, not "unrecognized key". */
    reviewerModel: retiredAiModelField('reviewerModel'),
    stepUpGrant: z.string().min(1).max(200).optional(),
  })
  .strict();

function protectedResourcesEmpty(pr: { services: string[]; paths: string[]; registryKeys: string[]; deviceTags: string[] } | null | undefined): boolean {
  if (!pr) return true;
  return pr.services.length === 0 && pr.paths.length === 0 && pr.registryKeys.length === 0 && pr.deviceTags.length === 0;
}

/** The row's actual column defaults (aiScriptPolicies schema) — the implicit
 * baseline for a ceiling that has never been saved before. */
const CEILING_SCHEMA_DEFAULTS = {
  maxUnattendedRiskTier: 'low' as const,
  unattendedAllowedClasses: [] as string[],
  maxUnattendedPerHour: 0,
  protectedResources: { services: [] as string[], paths: [] as string[], registryKeys: [] as string[], deviceTags: [] as string[] },
  proposingEnabled: true,
};

/**
 * The full effective ceiling values this request will persist, regardless
 * of whether they count as a "widening" relative to `existing` — used to
 * bind an ENABLING save's step-up grant to the exact tier/classes/rate/
 * protectedResources/proposingEnabled it is arming, not just the boolean. Falls
 * back to the row's real column defaults when there is no existing row
 * (first-ever save for this partner).
 */
function effectiveCeilingValues(
  existing: AiScriptPolicyRow | undefined,
  body: z.infer<typeof partnerUpdateSchema>,
): ScriptLaneWideningDelta {
  const base = existing ?? CEILING_SCHEMA_DEFAULTS;
  return {
    maxUnattendedRiskTier: body.maxUnattendedRiskTier ?? base.maxUnattendedRiskTier,
    unattendedAllowedClasses: body.unattendedAllowedClasses ?? base.unattendedAllowedClasses,
    maxUnattendedPerHour: body.maxUnattendedPerHour ?? base.maxUnattendedPerHour,
    protectedResourcesEmptied: protectedResourcesEmpty(body.protectedResources ?? base.protectedResources),
    protectedResources: wideningProtectedResources(body.protectedResources ?? base.protectedResources),
    proposingEnabled: body.proposingEnabled ?? base.proposingEnabled,
  };
}

/**
 * True when `body`, applied on top of `existing`, WIDENS the partner ceiling
 * while it is (or remains) allowed: raises the tier/classes/rate above the
 * ceiling's own prior value, removes any entry from protectedResources
 * (`protectedResourcesNarrowed`), or turns proposingEnabled on.
 * Mirrors `routes/ai/scriptPolicy.ts`'s org-scope widening check exactly.
 */
function computeWidening(
  existing: AiScriptPolicyRow,
  body: z.infer<typeof partnerUpdateSchema>,
): ScriptLaneWideningDelta | null {
  const tierWidened = body.maxUnattendedRiskTier !== undefined
    && RISK_TIER_RANK[body.maxUnattendedRiskTier] > RISK_TIER_RANK[existing.maxUnattendedRiskTier as 'low' | 'medium'];
  const classesWidened = body.unattendedAllowedClasses !== undefined
    && body.unattendedAllowedClasses.some((cl) => !existing.unattendedAllowedClasses.includes(cl));
  const rateWidened = body.maxUnattendedPerHour !== undefined && body.maxUnattendedPerHour > existing.maxUnattendedPerHour;
  const protectedResourcesEmptied = body.protectedResources !== undefined
    && !protectedResourcesEmpty(existing.protectedResources)
    && protectedResourcesEmpty(body.protectedResources);
  // Removing ANY protected entry loosens the lane, not only emptying the set.
  // The grant digest binds the transition bit and the entries that remain.
  const protectedWidened = body.protectedResources !== undefined
    && protectedResourcesNarrowed(existing.protectedResources, body.protectedResources);
  const proposingWidened = body.proposingEnabled === true && existing.proposingEnabled !== true;

  if (!tierWidened && !classesWidened && !rateWidened && !protectedWidened && !proposingWidened) {
    return null;
  }
  return {
    maxUnattendedRiskTier: body.maxUnattendedRiskTier ?? existing.maxUnattendedRiskTier,
    unattendedAllowedClasses: body.unattendedAllowedClasses ?? existing.unattendedAllowedClasses,
    maxUnattendedPerHour: body.maxUnattendedPerHour ?? existing.maxUnattendedPerHour,
    protectedResourcesEmptied,
    protectedResources: wideningProtectedResources(body.protectedResources ?? existing.protectedResources),
    proposingEnabled: body.proposingEnabled ?? existing.proposingEnabled,
  };
}

/**
 * The privileged-transition gate: `approvals:decide` on the caller's
 * resolved permissions, a satisfied MFA claim, and (under 2FA) a consumed,
 * resource-bound step-up grant. Mirrors `routes/ai/scriptPolicy.ts`'s
 * `requireLaneGrant`. Returns a response to send, or null when the caller
 * may proceed.
 */
async function requirePartnerLaneGrant(
  c: Context,
  auth: AuthContext,
  partnerId: string,
  stepUpGrant: string | undefined,
  resource: { unattendedAllowed: boolean; widening?: ScriptLaneWideningDelta },
) {
  const perms = c.get('permissions');
  if (!perms || !userCanDecideApprovals(perms)) {
    return c.json({ error: 'approvals:decide is required for this change', code: 'APPROVALS_DECIDE_REQUIRED' }, 403);
  }
  if (!hasSatisfiedMfa(auth)) {
    return c.json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403);
  }
  if (!ENABLE_2FA) return null;
  if (!stepUpGrant) return c.json(STEP_UP_REQUIRED_BODY, 403);
  const epochs = await getUserEpochs(auth.user.id);
  const sid = auth.token?.sid;
  if (!epochs || !sid) return c.json({ error: 'Service temporarily unavailable' }, 503);
  const binding: StepUpGrantBinding = {
    userId: auth.user.id,
    operation: 'ai_partner_script_ceiling_grant',
    authEpoch: epochs.authEpoch,
    mfaEpoch: epochs.mfaEpoch,
    sid,
    resourceDigest: partnerScriptCeilingResourceDigest({ partnerId, ...resource }),
  };
  if (!(await consumeStepUpGrant(stepUpGrant, binding))) return c.json(STEP_UP_REQUIRED_BODY, 403);
  return null;
}

export const partnerAiScriptPolicyRoutes = new Hono();
partnerAiScriptPolicyRoutes.use('*', authMiddleware);
partnerAiScriptPolicyRoutes.use('*', requireScope('partner', 'system'));

partnerAiScriptPolicyRoutes.get('/', async (c) => {
  const auth = c.get('auth');
  if (!auth.partnerId) return c.json({ error: 'Partner context required' }, 400);
  const [policy] = await db
    .select()
    .from(aiScriptPolicies)
    .where(and(isNull(aiScriptPolicies.orgId), eq(aiScriptPolicies.partnerId, auth.partnerId)))
    .limit(1);
  return c.json({
    policy: policy ? toScriptPolicyDto(policy) : null,
    canManage: canManagePartnerWidePolicies(auth),
    // The web binds the ceiling's step-up grant to this id (#8112) and has no
    // other source for it on a partner-scope session.
    partnerId: auth.partnerId,
  });
});

partnerAiScriptPolicyRoutes.put(
  '/',
  requirePermission(PERMISSIONS.AI_AGENTS_WRITE.resource, PERMISSIONS.AI_AGENTS_WRITE.action),
  requireMfa(),
  zValidator('json', partnerUpdateSchema),
  async (c) => {
    const auth = c.get('auth');
    if (!canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }
    if (!auth.partnerId) return c.json({ error: 'Partner context required' }, 400);
    const body = c.req.valid('json');
    const { stepUpGrant, ...columns } = body;

    // The gates below judge this change against the row read here, and the
    // upsert then writes unconditionally. Two saves for the same partner are
    // serialized by a lock held to the end of the request transaction, so the
    // second one reads (and is judged against) the first one's result. A
    // transaction lock rather than a row lock, so a first save (no row yet)
    // is covered too.
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`ai-script-policy:partner:${auth.partnerId}`}, 0))`);

    const [existing] = await db
      .select()
      .from(aiScriptPolicies)
      .where(and(isNull(aiScriptPolicies.orgId), eq(aiScriptPolicies.partnerId, auth.partnerId)))
      .limit(1);

    if (columns.unattendedAllowed === true) {
      // Bind the FULL effective parameter set being saved in this same
      // request — not just the boolean — so "disable then re-enable wider"
      // (or a first enable straight at the widest allowed values) goes through
      // the same value-binding the widen branch below already has.
      const widening = effectiveCeilingValues(existing, body);
      const denied = await requirePartnerLaneGrant(c, auth, auth.partnerId, stepUpGrant, { unattendedAllowed: true, widening });
      if (denied) return denied;
    } else if (existing && (columns.unattendedAllowed ?? existing.unattendedAllowed)) {
      const widening = computeWidening(existing, body);
      if (widening) {
        const denied = await requirePartnerLaneGrant(c, auth, auth.partnerId, stepUpGrant, {
          unattendedAllowed: existing.unattendedAllowed,
          widening,
        });
        if (denied) return denied;
      }
    }

    const now = new Date();
    const [row] = await db
      .insert(aiScriptPolicies)
      .values({ partnerId: auth.partnerId, orgId: null, createdBy: auth.user.id, ...columns })
      .onConflictDoUpdate({
        target: aiScriptPolicies.partnerId,
        set: { ...columns, updatedAt: now },
      })
      .returning();
    if (!row) return c.json({ error: 'Failed to save partner script policy' }, 500);

    await createAuditLogAsync({
      orgId: null,
      actorType: 'user',
      actorId: auth.user.id,
      actorEmail: auth.user.email,
      action: 'ai.script_policy.partner_updated',
      resourceType: 'ai_script_policies',
      resourceId: row.id,
      details: { partnerId: auth.partnerId, ...columns },
      result: 'success',
      initiatedBy: 'manual',
    });
    return c.json({ policy: toScriptPolicyDto(row) });
  },
);

/**
 * The partner's MCP unattended proposal ceiling (`mcp_unattended_proposal_max_risk`):
 * the highest reviewed risk a principal on MCP_UNATTENDED_TIER3_PRINCIPALS may
 * run as `run_script { proposalId }` over MCP with no human approval. Its own
 * endpoint rather than a field on PUT / so it never rides along with a lane
 * save, and its step-up grant binds this one value. Every change, raise or
 * lower, needs the same partner-wide write authority, `ai_agents:write`, MFA
 * and `approvals:decide`; a RAISE also consumes a fresh step-up grant bound to
 * the new value. Every saved change writes an audit row with both values.
 */
const mcpCeilingSchema = z
  .object({
    mcpUnattendedProposalMaxRisk: z.enum(MCP_UNATTENDED_PROPOSAL_CEILINGS),
    stepUpGrant: z.string().min(1).max(200).optional(),
  })
  .strict();

function mcpCeilingRank(value: McpUnattendedProposalCeiling): number {
  return value === 'none' ? -1 : riskTierRank(value);
}

partnerAiScriptPolicyRoutes.put(
  '/mcp-proposal-ceiling',
  requirePermission(PERMISSIONS.AI_AGENTS_WRITE.resource, PERMISSIONS.AI_AGENTS_WRITE.action),
  requireMfa(),
  zValidator('json', mcpCeilingSchema),
  async (c) => {
    const auth = c.get('auth');
    if (!canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }
    if (!auth.partnerId) return c.json({ error: 'Partner context required' }, 400);
    const partnerId = auth.partnerId;
    const { mcpUnattendedProposalMaxRisk: next, stepUpGrant } = c.req.valid('json');

    const perms = c.get('permissions');
    if (!perms || !userCanDecideApprovals(perms)) {
      return c.json({ error: 'approvals:decide is required for this change', code: 'APPROVALS_DECIDE_REQUIRED' }, 403);
    }
    if (!hasSatisfiedMfa(auth)) return c.json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403);

    const [existing] = await db
      .select()
      .from(aiScriptPolicies)
      .where(and(isNull(aiScriptPolicies.orgId), eq(aiScriptPolicies.partnerId, partnerId)))
      .limit(1);
    const previous: McpUnattendedProposalCeiling = existing?.mcpUnattendedProposalMaxRisk ?? 'none';

    // A raise needs a step-up grant bound to this partner and value. It is
    // CONSUMED inside the save transaction, after the compare-and-set
    // succeeds: a save that loses the race (409) leaves the grant usable for
    // the retry, and a grant that fails to consume rolls the save back.
    let grantBinding: StepUpGrantBinding | null = null;
    if (mcpCeilingRank(next) > mcpCeilingRank(previous) && ENABLE_2FA) {
      if (!stepUpGrant) return c.json(STEP_UP_REQUIRED_BODY, 403);
      const epochs = await getUserEpochs(auth.user.id);
      const sid = auth.token?.sid;
      if (!epochs || !sid) return c.json({ error: 'Service temporarily unavailable' }, 503);
      grantBinding = {
        userId: auth.user.id,
        operation: 'ai_partner_mcp_proposal_ceiling',
        authEpoch: epochs.authEpoch,
        mfaEpoch: epochs.mfaEpoch,
        sid,
        resourceDigest: partnerMcpProposalCeilingResourceDigest({ partnerId, mcpUnattendedProposalMaxRisk: next }),
      };
    }

    // Compare-and-set on the value this request checked: a concurrent save
    // that moved the ceiling in between makes this one a 409, so a raise can
    // never land against a value its step-up check did not see. The change and
    // its audit row commit in ONE system-scoped transaction (system scope is
    // what lets a partner-level, org-less audit row pass the audit_logs insert
    // policy; every authorization check above has already passed), so neither
    // can exist without the other.
    let row: AiScriptPolicyRow | undefined;
    try {
      row = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
        const [saved] = existing
          ? await db
            .update(aiScriptPolicies)
            .set({ mcpUnattendedProposalMaxRisk: next, updatedAt: new Date() })
            .where(and(
              eq(aiScriptPolicies.id, existing.id),
              eq(aiScriptPolicies.mcpUnattendedProposalMaxRisk, previous),
            ))
            .returning()
          : await db
            .insert(aiScriptPolicies)
            .values({ partnerId, orgId: null, createdBy: auth.user.id, mcpUnattendedProposalMaxRisk: next })
            .onConflictDoNothing({ target: aiScriptPolicies.partnerId })
            .returning();
        if (!saved) return undefined;
        if (grantBinding && !(await consumeStepUpGrant(stepUpGrant!, grantBinding))) {
          throw new StepUpGrantRefused();
        }
        await db.insert(auditLogs).values({
          orgId: null,
          partnerId,
          actorType: 'user',
          actorId: auth.user.id,
          actorEmail: auth.user.email,
          action: 'ai.script_policy.mcp_proposal_ceiling_updated',
          resourceType: 'ai_script_policies',
          resourceId: saved.id,
          details: { partnerId, previous, mcpUnattendedProposalMaxRisk: next },
          result: 'success',
          initiatedBy: 'manual',
        });
        return saved;
      }));
    } catch (err) {
      if (err instanceof StepUpGrantRefused) return c.json(STEP_UP_REQUIRED_BODY, 403);
      console.error('[partnerAiScriptPolicy] MCP proposal ceiling save failed', err);
      return c.json({ error: 'Failed to save partner script policy' }, 500);
    }
    if (row) markRequestAuditWritten();
    if (!row) {
      return c.json({ error: 'The ceiling changed while saving; reload and try again', code: 'CONFLICT' }, 409);
    }
    return c.json({ policy: toScriptPolicyDto(row) });
  },
);
