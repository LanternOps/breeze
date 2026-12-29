/**
 * #12956 W03b Task 4 — one eligible unattended Wisp restart, as the writers
 * leave it, for the eligibility, observation and history suites.
 *
 * The world: a partner and org, a site and one online device; a grantor
 * holding the delegable permissions; a partner-wide Wisp grant whose current
 * revision pins `act_within_policy`, at that live level; the partner baseline
 * triage agent and the org's own triage row, both allowing Wisp to act on one
 * named service; an assessment run admitted in shadow under the grant; a valid
 * promotion of `manage_services:restart`; a pending Wisp proposal recorded at
 * `act_within_policy`; and a fresh `stopped` reading of the service.
 *
 * Everything is written in system scope through the real triggers (the
 * suites' `./setup` truncates the tenant tables before each test), except the
 * check rows, written over the owner connection as the heartbeat ingest's
 * table rows. Times are the database's.
 *
 * TEST-ONLY. Not a test file (no `.test.ts`): imported by the suites.
 */
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { eq, sql, type SQL } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { actionIntents, aiAgentRuns, aiAgents, wispGrantRevisions, wispGrants } from '../../db/schema';
import type { ActionIntent, NewActionIntent } from '../../db/schema/actionIntents';
import type { WispCeilingSnapshot } from '../../db/schema/wisp';
import { wispEffectIdentity, wispServiceNameRule } from '../../services/wisp/effectIdentity';
import {
  evaluateWispUnattended,
  type WispUnattendedContext,
  type WispUnattendedEvaluation,
  type WispUnattendedIntent,
  type WispUnattendedPhase,
} from '../../services/wisp/unattendedEligibility';
import {
  assignUserToOrganization,
  assignUserToPartner,
  createDevice,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';

export const OP_KEY = 'manage_services:restart';
const DAY_MS = 86_400_000;

export const GRANTOR_PERMISSIONS = [
  { resource: 'approvals', action: 'decide' },
  { resource: 'devices', action: 'read' },
  { resource: 'devices', action: 'execute' },
  { resource: 'ai_sessions', action: 'use' },
];

export type OsType = 'windows' | 'linux' | 'macos';

export interface UnattendedWorld {
  partnerId: string;
  orgId: string;
  siteId: string;
  deviceId: string;
  os: OsType;
  /** The service the policy lists and the proposal names. */
  serviceName: string;
  userId: string;
  approverId: string;
  grantorId: string;
  grantId: string;
  revisionId: string;
  /** The partner baseline triage agent (the run's agent, the promotion's agent). */
  agentId: string;
  orgAgentId: string;
  runId: string;
  promotionId: string;
  intentId: string;
}

export interface WorldOptions {
  os?: OsType;
  serviceName?: string;
  /** The org's and the partner's restart lists; default both `[serviceName]`. */
  partnerNames?: string[];
  orgNames?: string[];
  limits?: Record<string, number>;
  /** Seed the fresh stopped reading (default true). */
  reading?: boolean;
}

/** The six switches acting needs, plus the org listed. Restored by `vi.unstubAllEnvs()`. */
export function armActing(orgId: string): void {
  vi.stubEnv('IS_HOSTED', 'true');
  vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_EVIDENCE_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_ASSESSMENT_ACT_ENABLED', 'true');
  vi.stubEnv('BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_ACT_ORG_IDS', orgId);
}

export function asSystem<T>(fn: () => Promise<T>): Promise<T> {
  return withSystemDbAccessContext(fn);
}

/** The signed-in person: org scope with the user id set (what `breeze_current_user_id()` reads). */
export function asPerson<T>(w: Pick<UnattendedWorld, 'orgId' | 'userId' | 'partnerId'>, fn: () => Promise<T>): Promise<T> {
  return withDbAccessContext(
    {
      scope: 'organization',
      orgId: w.orgId,
      accessibleOrgIds: [w.orgId],
      accessiblePartnerIds: [],
      userId: w.userId,
      currentPartnerId: w.partnerId,
    },
    fn,
  );
}

/** One statement on the ambient context's connection; the affected row count. */
export async function runSql(statement: SQL): Promise<number> {
  const res = (await db.execute(statement)) as unknown as { count?: number; rowCount?: number };
  return res.count ?? res.rowCount ?? -1;
}

/** Superuser, triggers off, one transaction: a test-only move of stored times. */
export async function withTriggersOff(statements: SQL[]): Promise<void> {
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    for (const statement of statements) await tx.execute(statement);
  });
}

function snapshot(orgIds: string[]): WispCeilingSnapshot {
  return {
    version: 1,
    permissionKeys: GRANTOR_PERMISSIONS.map((p) => `${p.resource}:${p.action}`),
    orgIds,
    siteIds: null,
    toolAllowlist: null,
    deniedTools: [],
    partnerWide: true,
    assessmentAutonomy: 'act_within_policy',
  } as WispCeilingSnapshot;
}

export async function setDevice(deviceId: string, patch: { os?: OsType; status?: 'online' | 'offline' }): Promise<void> {
  if (patch.os) await getTestDb().execute(sql`UPDATE devices SET os_type = ${patch.os}::os_type WHERE id = ${deviceId}`);
  if (patch.status) await getTestDb().execute(sql`UPDATE devices SET status = ${patch.status}::device_status WHERE id = ${deviceId}`);
}

/** One service check row, `offsetSec` from the database clock in the column's frame (negative = in the past). */
export async function checkRow(
  w: Pick<UnattendedWorld, 'orgId' | 'deviceId'>,
  name: string,
  status: 'running' | 'stopped',
  offsetSec: number,
  flags: { attempted?: boolean; succeeded?: boolean; watchType?: 'service' | 'process'; at?: string } = {},
): Promise<void> {
  const at = flags.at !== undefined
    ? sql`CAST(${flags.at} AS timestamp)`
    : sql`CAST(clock_timestamp() + make_interval(secs => ${offsetSec}::double precision) AS timestamp)`;
  await getTestDb().execute(sql`
    INSERT INTO service_process_check_results
      (org_id, device_id, watch_type, name, status, auto_restart_attempted, auto_restart_succeeded, "timestamp")
    VALUES (
      ${w.orgId}, ${w.deviceId}, ${flags.watchType ?? 'service'}::monitoring_watch_type, ${name}, ${status}::check_result_status,
      ${flags.attempted ?? false}, ${flags.succeeded ?? null}::boolean, ${at}
    )`);
}

/**
 * The admission-time policy snapshot of a run of the baseline agent, as the
 * run service stores it (the shape creation's guardrail check reads).
 */
export function runPolicySnapshot(agentId: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    agentId,
    kind: 'triage',
    resolvedAt: new Date().toISOString(),
    effective: {
      enabled: true,
      mode: 'shadow',
      model: null,
      toolAllowlist: ['manage_services'],
      protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
      limits: {},
      triggers: {},
      recipients: { userIds: [], roleIds: [] },
      instructions: null,
      cooldownSeconds: 900,
    },
  };
}

/** A Wisp assessment run of the baseline agent under the world's grant. */
export async function seedRun(
  w: Pick<UnattendedWorld, 'agentId' | 'orgId' | 'grantId' | 'revisionId'>,
  over: { status?: string; profile?: string; modeAtStart?: string } = {},
): Promise<string> {
  const [run] = await asSystem(() =>
    db
      .insert(aiAgentRuns)
      .values({
        agentId: w.agentId,
        orgId: w.orgId,
        deviceId: null,
        triggerKind: 'schedule',
        dedupeKey: `wisp-unattended-${randomUUID()}`,
        modeAtStart: (over.modeAtStart ?? 'shadow') as never,
        policySnapshot: runPolicySnapshot(w.agentId) as never,
        profile: (over.profile ?? 'assessment') as never,
        grantId: w.grantId,
        grantRevisionId: w.revisionId,
        status: (over.status ?? 'running') as never,
      })
      .returning({ id: aiAgentRuns.id }),
  );
  return run!.id;
}

/** A pending Wisp proposal to restart `serviceName` on the world's device, recorded at `act_within_policy`. */
export async function seedIntent(
  w: Pick<UnattendedWorld, 'orgId' | 'partnerId' | 'agentId' | 'deviceId' | 'os' | 'runId'>,
  serviceName: string,
  over: Partial<NewActionIntent> = {},
  args: Record<string, unknown> = { action: 'restart', serviceName, deviceId: w.deviceId },
): Promise<string> {
  const keys = wispEffectIdentity('manage_services', args, wispServiceNameRule(w.os));
  if (!keys.ok) throw new Error('seedIntent: unkeyable');
  return asSystem(async () => {
    const values: NewActionIntent = {
      orgId: w.orgId,
      partnerId: w.partnerId,
      requestedByUserId: null,
      requestingApiKeyId: null,
      requestingAgentRunId: w.runId,
      source: 'ai_agent',
      originPrincipalKind: 'ai_agent',
      originPrincipalId: w.agentId,
      actionName: 'manage_services',
      actionVersion: 1,
      arguments: args,
      argumentDigest: 'c'.repeat(64),
      targetSummary: `Restart ${serviceName}`,
      impactSummary: 'The service restarts',
      reason: 'Wisp unattended fixture',
      riskTier: 3,
      approvalScope: 'supervised',
      idempotencyKey: `wisp-proposal:${w.runId}:${randomUUID()}`,
      correlationId: randomUUID(),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      scopeKind: 'device',
      scopeDeviceId: w.deviceId,
      triggerKind: 'wisp_assessment',
      assessmentAutonomy: 'act_within_policy',
      assessmentAutonomyReason: 'grant_live:act_within_policy',
      wispOpKey: keys.opKey,
      wispEffectKey: keys.effectKey,
      status: 'pending_approval',
      ...over,
    };
    const [row] = await db.insert(actionIntents).values(values).returning({ id: actionIntents.id });
    return row!.id;
  });
}

export async function seedPromotion(w: Pick<UnattendedWorld, 'orgId' | 'agentId' | 'userId' | 'approverId'>): Promise<string> {
  const rows = (await asSystem(() =>
    db.execute(sql`
      INSERT INTO wisp_operation_promotions
        (org_id, agent_id, op_key, promoting_intent_id, requested_by_user_id, approved_by_user_id, promoted_at)
      VALUES (${w.orgId}, ${w.agentId}, ${OP_KEY}, ${randomUUID()}, ${w.userId}, ${w.approverId}, clock_timestamp())
      RETURNING id`),
  )) as unknown as Array<{ id: string }>;
  return rows[0]!.id;
}

/**
 * A fresh promotion of the operation: the active one is revoked first (one
 * active per org and op), as the late-failure pass revokes it (system scope,
 * no person). Returns the new promotion's id.
 */
export async function repromote(w: Pick<UnattendedWorld, 'orgId' | 'agentId' | 'userId' | 'approverId'>): Promise<string> {
  await asSystem(() => runSql(sql`
    UPDATE wisp_operation_promotions
       SET revoked_at = clock_timestamp(), revoked_via = 'late_failure', revoked_reason = 'replaced by the test'
     WHERE org_id = ${w.orgId} AND op_key = ${OP_KEY} AND revoked_at IS NULL`));
  return seedPromotion(w);
}

/** The world before any proposal exists (Task 5 creates its proposals through the real creation path). */
export type UnattendedBaseWorld = Omit<UnattendedWorld, 'intentId'>;

export async function seedWorld(opts: WorldOptions = {}): Promise<UnattendedWorld> {
  const base = await seedBaseWorld(opts);
  const intentId = await seedIntent(base, base.serviceName);
  return { ...base, intentId };
}

/** Everything `seedWorld` seeds except the pending proposal. */
export async function seedBaseWorld(opts: WorldOptions = {}): Promise<UnattendedBaseWorld> {
  const os = opts.os ?? 'windows';
  const serviceName = opts.serviceName ?? 'Spooler';
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const device = await createDevice({ orgId: org.id, siteId: site!.id });
  await setDevice(device.id, { os, status: 'online' });
  const user = await createUser({ partnerId: partner.id, orgId: org.id, email: `wisp-act-${randomUUID()}@example.com` });
  const approver = await createUser({ partnerId: partner.id, orgId: org.id, email: `wisp-act-${randomUUID()}@example.com` });

  const role = await createRole({ scope: 'partner', partnerId: partner.id });
  await grantRolePermissions(role!.id, GRANTOR_PERMISSIONS);
  const grantor = await createUser({ partnerId: partner.id, orgId: null, email: `wisp-act-grantor-${randomUUID()}@example.com` });
  await assignUserToPartner(grantor.id, partner.id, role!.id, 'all');

  const limits = { maxFleetPercentPerDay: 100, maxPolicyDecisionsPerDay: 10, ...(opts.limits ?? {}) };
  const ids = await asSystem(async () => {
    const [g] = await db.insert(wispGrants).values({
      partnerId: partner.id, orgId: null, grantorUserId: grantor.id, status: 'active',
      expiresAt: new Date(Date.now() + 30 * DAY_MS),
    }).returning({ id: wispGrants.id });
    const [r] = await db.insert(wispGrantRevisions).values({
      grantId: g!.id, partnerId: partner.id, revision: 1, ceilingSnapshot: snapshot([org.id]),
      factorProof: { method: 'step_up', verifiedAt: new Date().toISOString() },
    }).returning({ id: wispGrantRevisions.id });
    await db.update(wispGrants).set({ currentRevisionId: r!.id }).where(eq(wispGrants.id, g!.id));
    await db.execute(sql`UPDATE wisp_grants SET assessment_autonomy = 'act_within_policy' WHERE id = ${g!.id}`);
    const [agent] = await db.insert(aiAgents).values({
      partnerId: partner.id, orgId: null, kind: 'triage', name: 'Triage', enabled: true, mode: 'shadow',
      toolAllowlist: ['manage_services'], limits,
      actAssets: { wispActAllowed: true, wispRestartServiceNames: opts.partnerNames ?? [serviceName] },
      createdBy: grantor.id,
    } as never).returning({ id: aiAgents.id });
    const [orgAgent] = await db.insert(aiAgents).values({
      partnerId: null, orgId: org.id, kind: 'triage', name: 'Triage (org)', enabled: true, mode: 'shadow',
      toolAllowlist: ['manage_services'], limits,
      actAssets: { wispActAllowed: true, wispRestartServiceNames: opts.orgNames ?? [serviceName] },
      createdBy: grantor.id,
    } as never).returning({ id: aiAgents.id });
    return { grantId: g!.id, revisionId: r!.id, agentId: agent!.id, orgAgentId: orgAgent!.id };
  });

  const base = {
    partnerId: partner.id, orgId: org.id, siteId: site!.id, deviceId: device.id, os, serviceName,
    userId: user.id, approverId: approver.id, grantorId: grantor.id, ...ids,
  };
  const runId = await seedRun(base);
  const promotionId = await seedPromotion(base);
  if (opts.reading ?? true) await checkRow(base, serviceName, 'stopped', -30);
  return { ...base, runId, promotionId };
}

/**
 * Makes the world's `approverId` an org approver (approvals:decide plus the
 * restart's device permissions), so a proposal fans out to them and they can
 * decide it through the real approvals route. Returns what a token needs.
 */
export async function seedApprover(w: Pick<UnattendedWorld, 'orgId' | 'partnerId' | 'approverId'>): Promise<{ roleId: string; email: string }> {
  const role = await createRole({ scope: 'organization', orgId: w.orgId, partnerId: w.partnerId });
  await grantRolePermissions(role!.id, [
    { resource: 'approvals', action: 'decide' },
    { resource: 'devices', action: 'read' },
    { resource: 'devices', action: 'execute' },
  ]);
  await assignUserToOrganization(w.approverId, w.orgId, role!.id);
  const rows = (await getTestDb().execute(sql`SELECT email FROM users WHERE id = ${w.approverId}`)) as unknown as Array<{ email: string }>;
  return { roleId: role!.id, email: rows[0]!.email };
}

export async function loadIntent(intentId: string): Promise<WispUnattendedIntent> {
  const [row] = await asSystem(() => db.select().from(actionIntents).where(eq(actionIntents.id, intentId)).limit(1));
  if (!row) throw new Error(`loadIntent: no intent ${intentId}`);
  return row as ActionIntent;
}

/** The evaluation as a caller makes it: one system transaction, the intent as stored. */
export async function evaluate(
  intentId: string,
  phase: WispUnattendedPhase = 'decision',
  ctx: WispUnattendedContext = {},
): Promise<WispUnattendedEvaluation> {
  const intent = await loadIntent(intentId);
  return asSystem(() => evaluateWispUnattended(intent, phase, ctx));
}

export async function reasonOf(intentId: string, phase: WispUnattendedPhase = 'decision', ctx: WispUnattendedContext = {}): Promise<string> {
  const result = await evaluate(intentId, phase, ctx);
  return result.ok ? 'ok' : result.reason;
}

/** D4's authorising statement for an attempt, in system scope (no promotion FK: any id). */
export async function authorize(intentId: string): Promise<void> {
  const n = await asSystem(() => runSql(sql`
    UPDATE action_intents
       SET status = 'approved', policy_decision_state = 'authorized', decided_via = 'policy',
           decided_at = clock_timestamp(), release_by = clock_timestamp() + interval '120 seconds',
           wisp_unattended_reason = 'authorized', wisp_decision_promotion_id = ${randomUUID()}
     WHERE id = ${intentId} AND status = 'pending_approval' AND wisp_unattended_reason IS NULL`));
  if (n !== 1) throw new Error(`authorize: ${n} rows`);
}

/** D5's binding statement (approved → executing, the command bound), in system scope. */
export async function claim(intentId: string): Promise<string> {
  const commandId = randomUUID();
  const n = await asSystem(() => runSql(sql`
    UPDATE action_intents
       SET status = 'executing', execution_started_at = clock_timestamp(), wisp_command_id = ${commandId}
     WHERE id = ${intentId} AND status = 'approved'`));
  if (n !== 1) throw new Error(`claim: ${n} rows`);
  return commandId;
}

/** A claimed attempt ended as the release worker ends it: system scope, one statement, with its disposition. */
export async function endAttempt(
  intentId: string,
  dispatch: 'not_dispatched' | 'dispatched' | 'indeterminate',
  to: 'completed' | 'failed' = 'failed',
): Promise<void> {
  const n = await asSystem(() => runSql(sql`
    UPDATE action_intents
       SET status = ${to}, executed_at = now(), wisp_dispatch = ${dispatch},
           error_code = ${to === 'failed' ? 'execution_error' : null}
     WHERE id = ${intentId}`));
  if (n !== 1) throw new Error(`endAttempt: ${n} rows`);
}

/** A policy-authorised attempt on the world's device for `serviceName`, claimed and ended. */
export async function seedPolicyAttempt(
  w: UnattendedWorld,
  serviceName: string,
  dispatch: 'not_dispatched' | 'dispatched' | 'indeterminate',
  to: 'completed' | 'failed' = 'failed',
): Promise<string> {
  const runId = await seedRun(w);
  const id = await seedIntent({ ...w, runId }, serviceName);
  await authorize(id);
  await claim(id);
  await endAttempt(id, dispatch, to);
  return id;
}

/** A ledger row in `ai_unattended_exposure` (system scope); returns its id. */
export async function reserve(
  w: Pick<UnattendedWorld, 'orgId' | 'partnerId' | 'agentId'>,
  row: { runId: string; deviceId: string; intentId?: string | null; source?: 'act' | 'policy_intent' },
): Promise<string> {
  const rows = (await asSystem(() => db.execute(sql`
    INSERT INTO ai_unattended_exposure (org_id, partner_id, agent_id, run_id, device_id, intent_id, source)
    VALUES (${w.orgId}, ${w.partnerId}, ${w.agentId}, ${row.runId}, ${row.deviceId}, ${row.intentId ?? null}, ${row.source ?? 'policy_intent'})
    RETURNING id`))) as unknown as Array<{ id: string }>;
  return rows[0]!.id;
}

export async function setKill(killed: boolean): Promise<void> {
  await getTestDb().execute(sql`
    INSERT INTO ai_kill_state (id, killed, epoch) VALUES ('global', ${killed}, 0)
    ON CONFLICT (id) DO UPDATE SET killed = EXCLUDED.killed`);
}

export async function killEpoch(): Promise<string> {
  const rows = (await getTestDb().execute(sql`SELECT epoch::text AS epoch FROM ai_kill_state WHERE id = 'global'`)) as unknown as Array<{ epoch: string }>;
  return rows[0]?.epoch ?? '0';
}

/** A person acknowledges an attempt (org scope, their own user id; the trigger stamps the time). */
export async function acknowledge(w: UnattendedWorld, intentId: string): Promise<void> {
  const n = await asPerson(w, () => runSql(sql`
    UPDATE action_intents SET wisp_ack_by_user_id = ${w.userId}, wisp_ack_reason = 'checked the service by hand'
     WHERE id = ${intentId}`));
  if (n !== 1) throw new Error(`acknowledge: ${n} rows`);
}

// --- W03b Task 6: delivery helpers (lazy imports keep the other suites' graphs unchanged) ---

/**
 * One assessment proposal through the REAL `createActionIntent` (the agent's
 * auth, a `wispAssessment` input) and, unless `decide` is false, the REAL
 * `intent_created` consumer (the unattended decision). Returns the intent id.
 */
export async function proposeAndDecide(
  w: UnattendedBaseWorld,
  o: { runId?: string; decide?: boolean; level?: 'ask' | 'act_within_policy' } = {},
): Promise<string> {
  const { buildAgentAuthContext } = await import('../../services/aiAgents/agentAuthContext');
  const { createActionIntent } = await import('../../services/actionIntents/intentService');
  const { processIntentReleaseJob } = await import('../../jobs/intentReleaseWorker');
  const runId = o.runId ?? w.runId;
  const level = o.level ?? 'act_within_policy';
  const snap = await createActionIntent(
    buildAgentAuthContext(
      { id: w.agentId, orgId: null, partnerId: w.partnerId, name: 'Triage', kind: 'triage' },
      { id: runId, orgId: w.orgId, deviceId: null, deviceSiteId: null },
      { id: w.orgId, partnerId: w.partnerId },
    ),
    {
      toolName: 'manage_services',
      input: { deviceId: w.deviceId, action: 'restart', serviceName: w.serviceName },
      source: 'ai_agent',
      orgId: w.orgId,
      scope: { deviceId: w.deviceId },
      reason: 'Wisp unattended delivery fixture',
      wispAssessment: { level, reason: `grant_live:${level}`, ordinal: 0, concernId: null },
    },
  );
  if (o.decide !== false) await processIntentReleaseJob({ intentId: snap.id, eventType: 'intent_created' });
  return snap.id;
}

/**
 * The device's agent as the claiming process sees it, with no agent process:
 * a fake socket in the socket map (resolved at call time: the newest module
 * graph, the one the relay's lazy import resolves) and its presence lease in
 * Redis. Returns the agent id and the frames written to the socket.
 */
export async function installFakeAgent(
  w: Pick<UnattendedWorld, 'deviceId' | 'partnerId'>,
  o: { socket?: boolean; instanceId?: string } = {},
): Promise<{ agentId: string; frames: string[] }> {
  const rows = (await getTestDb().execute(sql`SELECT agent_id FROM devices WHERE id = ${w.deviceId}`)) as unknown as Array<{ agent_id: string }>;
  const agentId = rows[0]!.agent_id;
  const frames: string[] = [];
  const token = `tok-${randomUUID()}`;
  if (o.socket !== false) {
    const ws = await import('../../routes/agentWs');
    ws.registerConnection(agentId, { readyState: 1, send: (data: string) => frames.push(data) }, {
      partnerId: w.partnerId, trustState: 'trusted', connectionToken: token,
    });
  }
  const { setAgentPresence } = await import('../../services/agentPresence');
  const { INSTANCE_ID } = await import('../../services/instanceIdentity');
  await setAgentPresence(agentId, { instanceId: o.instanceId ?? INSTANCE_ID, connectionToken: token });
  return { agentId, frames };
}

// --- W03b eligibility and decision: moves, reservations, standing instructions ---

/** D4's authorising statement carrying the attempt's exposure reservation (`policy_reservation_id`), in system scope. */
export async function authorizeReserved(intentId: string, reservationId: string): Promise<void> {
  const n = await asSystem(() => runSql(sql`
    UPDATE action_intents
       SET status = 'approved', policy_decision_state = 'authorized', decided_via = 'policy',
           decided_at = clock_timestamp(), release_by = clock_timestamp() + interval '120 seconds',
           policy_reservation_id = ${reservationId},
           wisp_unattended_reason = 'authorized', wisp_decision_promotion_id = ${randomUUID()}
     WHERE id = ${intentId} AND status = 'pending_approval' AND wisp_unattended_reason IS NULL`));
  if (n !== 1) throw new Error(`authorizeReserved: ${n} rows`);
}

/** A REAL org move of the world's device (`moveDeviceOrgInTransaction`), in system scope. */
export async function moveDevice(
  w: Pick<UnattendedWorld, 'deviceId' | 'userId'>,
  sourceOrgId: string,
  targetOrgId: string,
  targetSiteId: string,
): Promise<void> {
  const { moveDeviceOrgInTransaction } = await import('../../services/deviceOrgMove/moveDeviceOrgInTransaction');
  await asSystem(() => db.transaction((tx) => moveDeviceOrgInTransaction(tx, {
    deviceId: w.deviceId, sourceOrgId, targetOrgId, targetSiteId,
    targetOrgName: 'Target', deviceLinkGroupId: null, acceptCurrencyMismatch: false,
    actor: { userId: w.userId, allowedSiteIds: undefined }, stepUp: null, via: 'generic_move',
  })));
}

/** The world's device moved to another org of the partner and back (real moves), online again; returns its new epoch. */
export async function moveOutAndBack(
  w: Pick<UnattendedWorld, 'deviceId' | 'userId' | 'partnerId' | 'orgId' | 'siteId'>,
): Promise<number> {
  const away = await createOrganization({ partnerId: w.partnerId });
  const awaySite = await createSite({ orgId: away.id });
  await moveDevice(w, w.orgId, away.id, awaySite!.id);
  await moveDevice(w, away.id, w.orgId, w.siteId);
  await setDevice(w.deviceId, { status: 'online' });
  const rows = (await getTestDb().execute(sql`SELECT ownership_epoch FROM devices WHERE id = ${w.deviceId}`)) as unknown as Array<{ ownership_epoch: number }>;
  return Number(rows[0]!.ownership_epoch);
}

/**
 * Test-only: the device's CURRENT ownership epoch began `ago` before the
 * database clock (triggers off), as if the last move had happened then.
 */
export async function backdateCurrentEpoch(deviceId: string, ago: string): Promise<void> {
  await withTriggersOff([sql`
    UPDATE device_ownership_epochs e
       SET started_at = clock_timestamp() - CAST(${ago} AS interval)
      FROM devices d
     WHERE d.id = ${deviceId} AND e.device_id = d.id AND e.epoch = d.ownership_epoch`]);
}

/**
 * A standing instruction on the world's device, owned by its org: "change
 * nothing on this device". `confirmed` refuses a Wisp change; `unconfirmed`
 * warns (the person sees the card).
 */
export async function seedStandingInstruction(
  w: Pick<UnattendedWorld, 'partnerId' | 'orgId' | 'deviceId'>,
  status: 'confirmed' | 'unconfirmed',
): Promise<void> {
  const { aiMemoryBlocks } = await import('../../db/schema');
  await asSystem(() => db.insert(aiMemoryBlocks).values({
    tenantPartnerId: w.partnerId,
    ownerKind: 'org',
    ownerUserId: null,
    ownerOrgId: w.orgId,
    blockType: 'standing_instruction',
    subjectKey: `device:${w.deviceId}:any_change:${randomUUID().slice(0, 16)}`,
    status,
    content: {
      instructionId: randomUUID(), effect: 'deny', verb: 'any_change', deviceId: w.deviceId,
      condition: null, until: null, text: 'leave this server alone', targetLabels: ['SRV-01'],
      sourceMessageId: null, captureId: null,
    },
  } as never));
}
