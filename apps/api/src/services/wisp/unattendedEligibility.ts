/**
 * Wisp autonomy ladder W03b (#12956; plan D3, D9; wave map C11) — THE
 * eligibility function for an unattended Wisp restart: may this proposal run
 * with no person deciding it, right now?
 *
 * `evaluateWispUnattended(intent, phase, ctx)` is called by the decision
 * (`decision`), the claim's last check before sending (`last_check`) and the
 * sample of a proposal recorded below `act_within_policy` (`sample`).
 *
 * **Where it reads.** Every read runs on the CALLER'S transaction: the caller
 * holds a system DB context (asserted at entry), every statement here goes
 * through the ambient `db`, and every helper it calls joins an ambient system
 * context instead of opening one (`resolveGrantCeiling` and
 * `computeLiveHumanTerm` via `inSystemContext`, `findStandingInstructionMatches`
 * via `inBrokerContext`, `readWispPromotion`, `countContractDevices`, the
 * credit twin's `loadWispWatchTarget` / `readWispHoldWindow`). Nothing here
 * calls `runOutsideDbContext`, `withSystemDbAccessContext` or opens a
 * transaction. Nothing reads a cache: the kill row is selected directly (never
 * `readAiKillState`), the grantor's permissions are resolved with
 * `bypassCache` by `computeLiveHumanTerm`, and the agent policy rows are read
 * here rather than through a memoised resolver.
 *
 * **Faults.** A read that throws propagates. No exception is turned into a
 * refusal reason: a fault records nothing and authorises nothing (B3).
 *
 * **Terms, in order; the first failure wins** (reasons only from
 * `WISP_UNATTENDED_REFUSAL_REASONS`):
 *   1. availability (`wispActingAvailability(orgId)`);
 *   2. shape: a Wisp assessment proposal of `manage_services:restart` (stored
 *      key and live key), tier 3 recorded and live, still policy-decidable,
 *      supervised recorded and live, exactly one device which is the scope
 *      device, a literal service name (D3a) that is not the agent's own, not
 *      macOS;
 *   3. run: an assessment run started in shadow mode (`mode_at_start =
 *      'shadow'`, else `run:not_shadow`) whose status is `running`,
 *      `awaiting_approval` or `completed`; at the decision, no other
 *      `policy_intent` ledger row of the run (a null intent counts);
 *   4. kill: at the decision and a sample, the `global` row selected on this
 *      transaction (missing = engaged); at the last check, the row the caller
 *      locked (`ctx.killRow`) and the decision's epoch;
 *   5. partner and agent: the partner's Wisp switch from its own row (absent =
 *      on), never through the grants' pause state; the run's agent row and the
 *      org's row of its kind read in ONE statement (one snapshot of both
 *      policy layers); the effective agent policy enabled and the run's agent
 *      row live; the agent unchanged (see {@link agentChanged});
 *   6. policy: effective `wispActAllowed` (partner AND org); the name in the
 *      effective `wispRestartServiceNames` merged under the DEVICE's name rule
 *      (`mergeAgentPolicies(..., { wispServiceNameRule })`: a partner entry
 *      AND an org entry match it, C6) — the same list the effective policy
 *      reports for that device;
 *   7. grant: active, unexpired by `clock_timestamp()` (the ceiling's expiry
 *      too: `resolveGrantCeiling(..., { databaseTime: true })`), the run's
 *      pinned revision current, the live level `act_within_policy` (not at a
 *      sample), the ceiling and the grantor's live permissions on the target;
 *   8. standing instructions `none`;
 *   9. promotion valid (a `late_failure` revocation is a revocation); at the
 *      last check the same promotion the decision saw;
 *  10. not blocked (`readWispOperationBlocked`);
 *  11. history (`readWispEffectHistory`, D8);
 *  12. one policy attempt per device per 24 h (B17), the attempt's device
 *      taken from its exposure reservation when a move cleared its scope;
 *  13. exposure (D9, {@link readWispExposure});
 *  14. the device in the org and online;
 *  15. the observation (`readWispServiceObservation`, B12);
 *  16. the level recorded on the proposal.
 */
import { and, eq, isNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  isWispLiteralServiceName,
  WISP_AGENT_OWN_SERVICE_NAMES,
  type WispUnattendedRefusalReason,
} from '@breeze/shared';
import { wispActingAvailability } from '../../config/env';
import { db, getCurrentDbAccessContext } from '../../db';
import type { ActionIntent } from '../../db/schema/actionIntents';
import { aiAgents, type AiAgentRow } from '../../db/schema/aiAgents';
import { canonicalPolicyKey } from '../actionIntents/canonicalPolicyKey';
import { validateAuthorizationKeys } from '../actionIntents/policyDecidable';
import { mergeAgentPolicies, normalizeAgentPolicy } from '../aiAgents/effectivePolicy';
import { checkGuardrails, requiredPermissionsForTool } from '../aiGuardrails';
import { countContractDevices } from '../contractQuantities';
import { readWispEffectHistory } from './effectHistory';
import {
  wispEffectIdentity,
  wispServiceDispatchName,
  wispServiceNameRule,
  wispServiceNamesMatch,
} from './effectIdentity';
import {
  assertToolCallWithinCeiling,
  CeilingViolationError,
  GrantInactiveError,
  resolveGrantCeiling,
  type GrantCeiling,
} from './grantAuthority';
import { readWispOperationBlocked } from './operationSuspension';
import { readWispPromotion, WISP_BASELINE_AGENT_KIND } from './promotions';
import { readWispServiceObservation } from './serviceObservation';
import { evaluateStandingInstructions, suppliedStandingDeviceIds } from './standingInstructionGate';

/** The one operation the pilot may run unattended. */
export const WISP_UNATTENDED_OP_KEY = 'manage_services:restart';
const TOOL = 'manage_services';
/** Run states in which an attempt may still be decided or claimed (B18). */
const ADMITTED_RUN_STATUSES: ReadonlySet<string> = new Set(['running', 'awaiting_approval', 'completed']);
const OWN_SERVICE_NAMES: ReadonlySet<string> = new Set(WISP_AGENT_OWN_SERVICE_NAMES);
/** The window of the device, fleet and day limits (D9). */
const WINDOW = sql`clock_timestamp() - interval '24 hours'`;

export type WispUnattendedPhase = 'decision' | 'last_check' | 'sample';

/**
 * TEST-ONLY pause points inside the evaluation. Production never sets them:
 * `__setWispEligibilityTestHooks` refuses outside the test runner, and every
 * hook defaults to absent.
 */
export interface WispEligibilityTestHooks {
  /** After the agent policy rows (partner and org) are read, before they are judged. */
  afterPolicyRead?: (intentId: string) => Promise<void> | void;
}

let testHooks: WispEligibilityTestHooks = {};

export function __setWispEligibilityTestHooks(hooks: WispEligibilityTestHooks): void {
  if (process.env.VITEST !== 'true') {
    throw new Error('__setWispEligibilityTestHooks is for the test runner only');
  }
  testHooks = hooks;
}

/** The proposal as stored (the caller's locked row). */
export type WispUnattendedIntent = Pick<
  ActionIntent,
  | 'id'
  | 'orgId'
  | 'actionName'
  | 'arguments'
  | 'triggerKind'
  | 'wispOpKey'
  | 'scopeKind'
  | 'scopeDeviceId'
  | 'riskTier'
  | 'approvalScope'
  | 'requestingAgentRunId'
  | 'originPrincipalKind'
  | 'originPrincipalId'
  | 'assessmentAutonomy'
>;

export interface WispUnattendedContext {
  /** Last check: the `ai_kill_state` row the claim transaction locked. */
  killRow?: { killed: boolean; epoch: bigint | number | string };
  /** Last check: the promotion the decision authorised under. */
  decisionPromotionId?: string | null;
  /** Last check: the kill epoch the decision authorised under. */
  decisionKillEpoch?: bigint | number | string | null;
  /** Last check: the decision's own `ai_unattended_exposure` row, excluded (and only it) from the recount. */
  ownReservationId?: string | null;
}

/** What an eligible evaluation binds: the decision records it, the claim compares against it. */
export interface WispUnattendedConsent {
  orgId: string;
  deviceId: string;
  runId: string;
  agentId: string;
  grantId: string;
  grantRevisionId: string;
  promotionId: string;
  /** The kill epoch read (decimal text of a bigint). */
  killEpoch: string;
  /** The service name as proposed. */
  serviceName: string;
  /** The name the agent is sent (`wispServiceDispatchName` under the device's rule). */
  dispatchName: string;
  deviceOsType: 'windows' | 'linux';
  observation: { checkedAt: string; status: 'stopped'; ageSeconds: number };
  exposure: { fleetUsed: number; fleetAllowance: number; dayUsed: number; dayCap: number };
}

export type WispUnattendedEvaluation =
  | { ok: true; consent: WispUnattendedConsent }
  | { ok: false; reason: WispUnattendedRefusalReason };

type OsType = 'windows' | 'macos' | 'linux';

async function rowsOf<T>(statement: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from((await db.execute(statement)) as unknown as Iterable<T>);
}

function refuse(reason: WispUnattendedRefusalReason): WispUnattendedEvaluation {
  return { ok: false, reason };
}

/** A bigint epoch as decimal text; throws (a fault) on anything that is not an integer. */
function epochText(value: bigint | number | string): string {
  return BigInt(value as never).toString();
}

/** The agent's own service under any spelling: trimmed, lower-cased, one `.service` removed. */
function isAgentOwnService(name: string): boolean {
  const lower = name.trim().toLowerCase();
  const bare = lower.endsWith('.service') ? lower.slice(0, -'.service'.length) : lower;
  return OWN_SERVICE_NAMES.has(lower) || OWN_SERVICE_NAMES.has(bare);
}

async function toolDeviceArgs(): Promise<readonly string[]> {
  const { aiTools } = await import('../aiTools');
  const tool = aiTools.get(TOOL);
  if (!tool) throw new Error(`evaluateWispUnattended: '${TOOL}' is not in the tool registry`);
  return tool.deviceArgs ?? [];
}

/**
 * `agent:changed`: the agent acting is not the one this proposal and run
 * belong to. True when the run's agent row is not a partner-level baseline
 * (`org_id IS NULL`) of the org's partner of the baseline kind, or the
 * proposal's origin is not that agent (`origin_principal_kind = 'ai_agent'`
 * and `origin_principal_id = run.agent_id`). One live baseline exists per
 * (partner, kind) (`ai_agents_partner_kind_uq`), so a live row passing this
 * is the org's current baseline.
 */
function agentChanged(agent: AiAgentRow, partnerId: string, intent: WispUnattendedIntent): boolean {
  return (
    agent.orgId !== null
    || agent.partnerId !== partnerId
    || agent.kind !== WISP_BASELINE_AGENT_KIND
    || intent.originPrincipalKind !== 'ai_agent'
    || intent.originPrincipalId !== agent.id
  );
}

/**
 * D9's fleet and day limits, counted on the caller's transaction by
 * `clock_timestamp()` (not `computeExposureBudget`, which counts by `now()`
 * and cannot exclude a row):
 *  - fleet: distinct devices of EVERY lane's ledger rows in the org within
 *    24 h, plus this device if it is not among them; allowance =
 *    floor(contract devices × percent / 100), no minimum;
 *  - day: this agent's `policy_intent` rows in the org within 24 h.
 * `excludeReservationId` removes exactly that one row (the last check's own
 * reservation); every other row, a null-intent row included, still counts.
 */
export async function readWispExposure(input: {
  orgId: string;
  agentId: string;
  deviceId: string;
  maxFleetPercentPerDay: number;
  maxPolicyDecisionsPerDay: number;
  excludeReservationId: string | null;
}): Promise<{ fleetUsed: number; fleetAllowance: number; dayUsed: number; dayCap: number }> {
  const excluded = input.excludeReservationId === null ? sql`` : sql`AND e.id <> ${input.excludeReservationId}`;
  const [row] = await rowsOf<{ devices: number | string; device_exposed: boolean; day: number | string }>(sql`
    SELECT
      (SELECT count(DISTINCT e.device_id) FROM ai_unattended_exposure e
        WHERE e.org_id = ${input.orgId} AND e.reserved_at > ${WINDOW} ${excluded}) AS devices,
      EXISTS (SELECT 1 FROM ai_unattended_exposure e
        WHERE e.org_id = ${input.orgId} AND e.reserved_at > ${WINDOW} AND e.device_id = ${input.deviceId} ${excluded}) AS device_exposed,
      (SELECT count(*) FROM ai_unattended_exposure e
        WHERE e.org_id = ${input.orgId} AND e.agent_id = ${input.agentId} AND e.source = 'policy_intent'
          AND e.reserved_at > ${WINDOW} ${excluded}) AS day`);
  const contractDevices = await countContractDevices(input.orgId, null);
  const devices = Number(row?.devices ?? 0);
  return {
    fleetUsed: devices + (row?.device_exposed === true ? 0 : 1),
    fleetAllowance: Math.floor((contractDevices * input.maxFleetPercentPerDay) / 100),
    dayUsed: Number(row?.day ?? 0),
    dayCap: input.maxPolicyDecisionsPerDay,
  };
}

/**
 * B17: whether a prior policy-authorised Wisp attempt on the device was
 * claimed inside 24 h and is not definitely unsent (a NULL disposition —
 * still running — counts). Across orgs: a device moved in does not reset the
 * limit. The attempt's device is its live scope OR the immutable device of
 * its own exposure reservation (`ai_unattended_exposure.device_id` by
 * `policy_reservation_id`; the decision writes that row with the intent's id):
 * a move clears the scope of an attempt still executing, never its
 * reservation.
 */
export async function readWispDeviceRepeat(input: { deviceId: string; excludeIntentId: string }): Promise<boolean> {
  const counted = sql`a.trigger_kind = 'wisp_assessment'
         AND a.decided_via = 'policy'
         AND a.id <> ${input.excludeIntentId}
         AND a.execution_started_at > ${WINDOW}
         AND a.wisp_dispatch IS DISTINCT FROM 'not_dispatched'`;
  const [repeat] = await rowsOf<{ repeated: boolean }>(sql`
    SELECT EXISTS (
             SELECT 1 FROM action_intents a
              WHERE a.scope_device_id = ${input.deviceId} AND ${counted})
        OR EXISTS (
             SELECT 1 FROM ai_unattended_exposure e
               JOIN action_intents a ON a.id = e.intent_id AND a.policy_reservation_id = e.id
              WHERE e.device_id = ${input.deviceId} AND e.source = 'policy_intent' AND ${counted}) AS repeated`);
  return repeat?.repeated === true;
}

export async function evaluateWispUnattended(
  intent: WispUnattendedIntent,
  phase: WispUnattendedPhase,
  ctx: WispUnattendedContext = {},
): Promise<WispUnattendedEvaluation> {
  // Every helper below joins an ambient SYSTEM context; anywhere else one of
  // them would escape to a connection of its own, off the caller's transaction.
  if (getCurrentDbAccessContext()?.scope !== 'system') {
    throw new Error("evaluateWispUnattended: must run on the caller's system transaction");
  }
  const orgId = intent.orgId;

  // 1. Availability.
  const availability = wispActingAvailability(orgId);
  if (availability === 'off') return refuse('availability:off');
  if (availability === 'org_not_listed') return refuse('availability:org_not_listed');

  const [org] = await rowsOf<{ partner_id: string }>(sql`SELECT o.partner_id FROM organizations o WHERE o.id = ${orgId}`);
  if (!org) throw new Error(`evaluateWispUnattended: organization ${orgId} not found`);
  const scopeDeviceId = intent.scopeDeviceId;
  const [device] = scopeDeviceId
    ? await rowsOf<{ os_type: OsType; status: string; site_id: string }>(sql`
        SELECT d.os_type, d.status::text AS status, d.site_id
          FROM devices d WHERE d.id = ${scopeDeviceId} AND d.org_id = ${orgId}`)
    : [];

  // 2. Shape.
  const args = intent.arguments !== null && typeof intent.arguments === 'object' && !Array.isArray(intent.arguments)
    ? (intent.arguments as Record<string, unknown>)
    : {};
  if (intent.triggerKind !== 'wisp_assessment') return refuse('shape:not_assessment');
  if (intent.actionName !== TOOL || intent.wispOpKey !== WISP_UNATTENDED_OP_KEY || canonicalPolicyKey(intent.actionName, args) !== WISP_UNATTENDED_OP_KEY) {
    return refuse('shape:op_key');
  }
  const guardrail = checkGuardrails(TOOL, args);
  if (Number(intent.riskTier) !== 3 || guardrail.tier !== 3 || !guardrail.allowed) return refuse('shape:tier');
  if (!validateAuthorizationKeys([WISP_UNATTENDED_OP_KEY]).ok.includes(WISP_UNATTENDED_OP_KEY)) return refuse('shape:classification');
  if (intent.approvalScope !== 'supervised' || guardrail.approvalScope !== 'supervised') return refuse('shape:not_supervised');
  const argDeviceIds = suppliedStandingDeviceIds(await toolDeviceArgs(), args);
  if (argDeviceIds.length !== 1 || typeof args.deviceId !== 'string') return refuse('shape:device_count');
  if (intent.scopeKind !== 'device' || !scopeDeviceId || scopeDeviceId.toLowerCase() !== argDeviceIds[0]) {
    return refuse('shape:scope_mismatch');
  }
  const deviceId = scopeDeviceId;
  const serviceName = args.serviceName;
  if (typeof serviceName !== 'string') return refuse('shape:service_name');
  if (isAgentOwnService(serviceName)) return refuse('shape:agent_service');
  const osType: OsType | null = device?.os_type ?? null;
  if (!isWispLiteralServiceName(serviceName, { systemd: osType === 'linux' })) return refuse('shape:service_name');
  if (osType === 'macos') return refuse('shape:macos');
  const rule = wispServiceNameRule(osType);
  const dispatch = wispServiceDispatchName(serviceName, rule);
  if (!dispatch.ok) return refuse('shape:service_name');

  // 3. Run.
  const [run] = intent.requestingAgentRunId
    ? await rowsOf<{
        id: string;
        agent_id: string;
        profile: string;
        mode_at_start: string;
        status: string;
        grant_id: string | null;
        grant_revision_id: string | null;
      }>(sql`
        SELECT r.id, r.agent_id, r.profile, r.mode_at_start, r.status, r.grant_id, r.grant_revision_id
          FROM ai_agent_runs r WHERE r.id = ${intent.requestingAgentRunId} AND r.org_id = ${orgId}`)
    : [];
  if (!run || run.profile !== 'assessment') return refuse('run:not_assessment');
  if (run.mode_at_start !== 'shadow') return refuse('run:not_shadow');
  if (!ADMITTED_RUN_STATUSES.has(run.status)) return refuse('run:stopped');
  if (phase === 'decision') {
    const [slot] = await rowsOf<{ used: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1 FROM ai_unattended_exposure e
         WHERE e.run_id = ${run.id} AND e.source = 'policy_intent'
           AND e.intent_id IS DISTINCT FROM ${intent.id}::uuid) AS used`);
    if (slot?.used === true) return refuse('run:slot_used');
  }

  // 4. Kill.
  let killEpoch: string;
  if (phase === 'last_check') {
    if (!ctx.killRow || ctx.decisionKillEpoch === undefined || ctx.decisionKillEpoch === null) {
      throw new Error('evaluateWispUnattended: the last check needs the locked kill row and the decision epoch');
    }
    if (ctx.killRow.killed) return refuse('kill:engaged');
    killEpoch = epochText(ctx.killRow.epoch);
    if (killEpoch !== epochText(ctx.decisionKillEpoch)) return refuse('kill:epoch_changed');
  } else {
    const [kill] = await rowsOf<{ killed: boolean; epoch: string }>(sql`
      SELECT k.killed, k.epoch::text AS epoch FROM ai_kill_state k WHERE k.id = 'global'`);
    if (!kill || kill.killed !== false) return refuse('kill:engaged');
    killEpoch = epochText(kill.epoch);
  }

  // 5. Partner switch, agent enabled, agent unchanged.
  const [partnerSwitch] = await rowsOf<{ enabled: boolean }>(sql`
    SELECT s.enabled FROM wisp_partner_nudge_settings s WHERE s.partner_id = ${org.partner_id}`);
  if (partnerSwitch && partnerSwitch.enabled !== true) return refuse('partner:wisp_off');
  // Both policy layers in ONE statement: under Read Committed two reads could
  // pair a partner value and an org value that never held together.
  const orgAgents = alias(aiAgents, 'org_agent');
  const [layers] = await db
    .select({ agent: aiAgents, orgAgent: orgAgents })
    .from(aiAgents)
    .leftJoin(orgAgents, and(eq(orgAgents.orgId, orgId), eq(orgAgents.kind, aiAgents.kind), isNull(orgAgents.disabledAt)))
    .where(eq(aiAgents.id, run.agent_id))
    .limit(1);
  await testHooks.afterPolicyRead?.(intent.id);
  if (!layers) return refuse('agent:changed');
  const { agent, orgAgent } = layers;
  const partnerPolicy = normalizeAgentPolicy(agent);
  const orgPolicy = orgAgent ? normalizeAgentPolicy(orgAgent) : null;
  const { effective } = mergeAgentPolicies(partnerPolicy, orgPolicy, { wispServiceNameRule: rule });
  if (agent.disabledAt !== null || effective.enabled !== true) return refuse('agent:disabled');
  if (agentChanged(agent, org.partner_id, intent)) return refuse('agent:changed');

  // 6. Policy: both layers allow, and the effective list under the device's
  // rule names the service (a partner entry and an org entry both match it).
  if (effective.actAssets.wispActAllowed !== true) return refuse('policy:not_allowed');
  if (!(effective.actAssets.wispRestartServiceNames ?? []).some((name) => wispServiceNamesMatch(name, serviceName, rule))) {
    return refuse('policy:service_not_listed');
  }

  // 7. Grant.
  if (!run.grant_id || !run.grant_revision_id) return refuse('grant:ended');
  const [grant] = await rowsOf<{
    status: string;
    partner_id: string;
    current_revision_id: string | null;
    assessment_autonomy: string;
    unexpired: boolean;
  }>(sql`
    SELECT g.status, g.partner_id, g.current_revision_id, g.assessment_autonomy,
           (g.expires_at > clock_timestamp()) AS unexpired
      FROM wisp_grants g WHERE g.id = ${run.grant_id}`);
  if (!grant || grant.partner_id !== org.partner_id) return refuse('grant:ended');
  if (grant.status === 'paused') return refuse('grant:paused');
  if (grant.status !== 'active' || grant.unexpired !== true) return refuse('grant:ended');
  if (grant.current_revision_id !== run.grant_revision_id) return refuse('grant:revision_changed');
  if (phase !== 'sample' && grant.assessment_autonomy !== 'act_within_policy') return refuse('grant:level');
  let ceiling: GrantCeiling;
  try {
    ceiling = await resolveGrantCeiling(run.grant_id, run.grant_revision_id, { databaseTime: true });
    assertToolCallWithinCeiling(
      ceiling,
      { toolName: TOOL, orgId, siteId: device?.site_id ?? null },
      requiredPermissionsForTool(TOOL, args),
    );
  } catch (err) {
    // The grant row read active, unexpired and current just above, so a
    // remaining inactive kind is the grantor's live term (access lost,
    // suspended) or a concurrent end: outside the grantor's authority, or
    // ended. A corrupt pin is a fault.
    if (err instanceof GrantInactiveError && err.kind === 'ended') return refuse('grant:ended');
    if (err instanceof GrantInactiveError && err.kind === 'paused') return refuse('grant:outside_ceiling');
    if (err instanceof CeilingViolationError) return refuse('grant:outside_ceiling');
    throw err;
  }

  // 8. Standing instructions, at the database's clock.
  const [clock] = await rowsOf<{ now: string }>(sql`SELECT clock_timestamp()::text AS now`);
  const standing = await evaluateStandingInstructions({
    ceiling,
    toolName: TOOL,
    input: args,
    now: new Date(clock!.now),
  });
  if (standing.action === 'refuse') return refuse('standing:refuse');
  if (standing.action === 'warn') return refuse('standing:warn');

  // 9. Promotion.
  const promotion = await readWispPromotion(orgId, WISP_UNATTENDED_OP_KEY);
  if (!promotion.row) return refuse('promotion:none');
  if (!promotion.valid) {
    if (promotion.invalidBy === 'revoked') return refuse('promotion:revoked');
    if (promotion.invalidBy === 'adverse_after') return refuse('promotion:adverse_after');
    return refuse('promotion:baseline_replaced');
  }
  if (promotion.row.agentId !== agent.id) return refuse('promotion:baseline_replaced');
  if (phase === 'last_check' && promotion.row.id !== ctx.decisionPromotionId) return refuse('promotion:changed');

  // 10. Blocked.
  if ((await readWispOperationBlocked(orgId, WISP_UNATTENDED_OP_KEY)).blocked) return refuse('blocked');

  // 11. History and ownership, keyed under the device's rule as every Wisp writer keys it.
  const identity = wispEffectIdentity(TOOL, args, rule);
  if (!identity.ok) throw new Error(`evaluateWispUnattended: the proposal cannot be keyed (${identity.reason})`);
  const history = await readWispEffectHistory({
    orgId,
    deviceId,
    effectKey: identity.effectKey,
    serviceName,
    rule,
    excludeIntentId: intent.id,
  });
  if (!history.ok) return refuse(history.reason);

  // 12. One policy attempt per device per 24 h (B17): claimed inside the
  // window and not definitely unsent (a NULL disposition — still running —
  // counts). Across orgs: a device moved in does not reset the limit.
  if (await readWispDeviceRepeat({ deviceId, excludeIntentId: intent.id })) return refuse('device:repeat_24h');

  // 13. Exposure.
  const exposure = await readWispExposure({
    orgId,
    agentId: agent.id,
    deviceId,
    maxFleetPercentPerDay: effective.limits.maxFleetPercentPerDay,
    maxPolicyDecisionsPerDay: effective.limits.maxPolicyDecisionsPerDay,
    excludeReservationId: phase === 'last_check' ? (ctx.ownReservationId ?? null) : null,
  });
  if (exposure.fleetAllowance <= 0) return refuse('cap:fleet_too_small');
  if (exposure.fleetUsed > exposure.fleetAllowance) return refuse('cap:fleet');
  if (exposure.dayUsed >= exposure.dayCap) return refuse('cap:day');

  // 14. Device.
  if (!device) return refuse('device:gone');
  if (device.status !== 'online') return refuse('device:offline');

  // 15. Observation.
  const observation = await readWispServiceObservation({ orgId, deviceId, serviceName, osType: device.os_type });
  if (!observation.ok) return refuse(observation.reason);

  // 16. The level the proposal was recorded at.
  if (intent.assessmentAutonomy !== 'act_within_policy') return refuse('level:recorded');

  return {
    ok: true,
    consent: {
      orgId,
      deviceId,
      runId: run.id,
      agentId: agent.id,
      grantId: run.grant_id,
      grantRevisionId: run.grant_revision_id,
      promotionId: promotion.row.id,
      killEpoch,
      serviceName,
      dispatchName: dispatch.name,
      deviceOsType: device.os_type as 'windows' | 'linux',
      observation: { checkedAt: observation.checkedAt, status: observation.status, ageSeconds: observation.ageSeconds },
      exposure,
    },
  };
}
