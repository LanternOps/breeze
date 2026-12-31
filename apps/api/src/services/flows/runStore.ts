/**
 * Tool catalog W04 (#5219), plan Task A8 — the SQL behind the flow runner
 * (runSlice.ts), the run lease (runLease.ts) and run admission
 * (runAdmission.ts).
 *
 * Every function is ONE statement on the AMBIENT `db`; the callers open the
 * system transaction (runLease.checkpoint, runAdmission.claimRunSlot) or a
 * fresh short one per read (runSlice). The branch logic lives in those
 * modules and is unit-tested against this file as a mocked boundary (the
 * intentClaimStore.ts precedent); the predicates themselves — the lease
 * token fence, the terminal guard, `now()` on the DB clock — are proven on a
 * real database (flowRunLease.integration.test.ts).
 *
 * Explicit predicates everywhere: the runner is a background job in SYSTEM
 * scope, so RLS admits every row and the WHERE clause is the only fence.
 */
import { and, eq, inArray, isNull, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { FLOW_RUN_LIMITS, type FlowRunStatus } from '@breeze/shared';
import { db } from '../../db';
import { actionIntents } from '../../db/schema/actionIntents';
import {
  flowRuns,
  flowRunSteps,
  flowVersions,
  type FlowRunRow,
  type FlowRunStepRow,
  type FlowVersionRow,
  type NewFlowRunStepRow,
} from '../../db/schema/flowRuns';
import { flows } from '../../db/schema/flows';
import { organizations } from '../../db/schema/orgs';
import type { ToolOwnerRef } from '../toolSources/resolver';

export const TERMINAL_FLOW_RUN_STATUSES: readonly FlowRunStatus[] = ['completed', 'failed', 'cancelled', 'expired'];
export const ACTIVE_FLOW_RUN_STATUSES: readonly FlowRunStatus[] = ['queued', 'running', 'waiting', 'awaiting_approval'];

const leaseInterval = (): SQL => sql`now() + (${FLOW_RUN_LIMITS.leaseTtlMs}::int * interval '1 millisecond')`;

/** The run columns a checkpoint may write. Identity, provenance and the lease pair are not patchable. */
export interface FlowRunPatchColumns {
  status?: FlowRunStatus;
  currentStepId?: string | null;
  currentItemIndex?: number | null;
  activeMs?: number;
  wakeAt?: Date | null;
  errorCode?: FlowRunRow['errorCode'];
  error?: string | null;
  finishedAt?: Date | null;
  resumeSeq?: number;
  startedAt?: Date | null;
  lastHeartbeatAt?: Date | null;
}

// ── reads ────────────────────────────────────────────────────────────────

export interface SliceFlowRow {
  id: string;
  orgId: string | null;
  partnerId: string | null;
  status: string;
  name: string;
  enabledPublicationSeq: number | null;
}

export interface SliceSnapshot {
  run: FlowRunRow;
  publication: FlowVersionRow | null;
  flow: SliceFlowRow | null;
  /** organizations.partner_id of the RUN org. */
  orgPartnerId: string | null;
  /** `wake_at > now()` on the DB clock (an early wake of a waiting run). */
  wakePending: boolean;
}

export async function loadSliceSnapshot(runId: string): Promise<SliceSnapshot | null> {
  const [row] = await db
    .select({
      run: flowRuns,
      wakePending: sql<boolean>`(${flowRuns.wakeAt} IS NOT NULL AND ${flowRuns.wakeAt} > now())`,
    })
    .from(flowRuns)
    .where(eq(flowRuns.id, runId))
    .limit(1);
  if (!row) return null;
  const run = row.run;
  const [publication] = await db
    .select()
    .from(flowVersions)
    .where(and(eq(flowVersions.id, run.flowVersionId), eq(flowVersions.flowId, run.flowId)))
    .limit(1);
  const [flow] = await db
    .select({
      id: flows.id,
      orgId: flows.orgId,
      partnerId: flows.partnerId,
      status: flows.status,
      name: flows.name,
      enabledPublicationSeq: flows.enabledPublicationSeq,
    })
    .from(flows)
    .where(eq(flows.id, run.flowId))
    .limit(1);
  const [org] = await db
    .select({ partnerId: organizations.partnerId })
    .from(organizations)
    .where(eq(organizations.id, run.orgId))
    .limit(1);
  return {
    run,
    publication: publication ?? null,
    flow: flow ?? null,
    orgPartnerId: org?.partnerId ?? null,
    wakePending: row.wakePending === true,
  };
}

/** Every step row of the run, oldest attempt first. */
export async function loadStepRows(runId: string): Promise<FlowRunStepRow[]> {
  return db
    .select()
    .from(flowRunSteps)
    .where(eq(flowRunSteps.runId, runId))
    .orderBy(flowRunSteps.stepId, flowRunSteps.itemIndex, flowRunSteps.attempt);
}

export interface ParkedIntentRow {
  id: string;
  status: string;
  result: Record<string, unknown> | null;
  errorCode: string | null;
  executedAt: Date | null;
  decidedByUserId: string | null;
}

/** The flow-origin intent a step parked on, fenced to the run that minted it. */
export async function loadParkedIntent(runId: string, intentId: string): Promise<ParkedIntentRow | null> {
  const [row] = await db
    .select({
      id: actionIntents.id,
      status: actionIntents.status,
      result: actionIntents.result,
      errorCode: actionIntents.errorCode,
      executedAt: actionIntents.executedAt,
      decidedByUserId: actionIntents.decidedByUserId,
    })
    .from(actionIntents)
    .where(and(eq(actionIntents.id, intentId), eq(actionIntents.requestingFlowRunId, runId)))
    .limit(1);
  return row ?? null;
}

export interface RunControlRow {
  status: FlowRunStatus;
  cancelRequestedAt: Date | null;
  leaseToken: string | null;
}

/** The between-steps re-read: an outside cancel or terminal write since the slice started. */
export async function readRunControl(runId: string): Promise<RunControlRow | null> {
  const [row] = await db
    .select({ status: flowRuns.status, cancelRequestedAt: flowRuns.cancelRequestedAt, leaseToken: flowRuns.leaseToken })
    .from(flowRuns)
    .where(eq(flowRuns.id, runId))
    .limit(1);
  return row ?? null;
}

// ── lease (Decision 15) ─────────────────────────────────────────────────────

/**
 * CAS: status ∈ expect AND (no lease OR it has expired, on the DB clock) ⇒
 * a fresh token. Returns the run row as it now stands, or null.
 */
export async function casAcquireLease(runId: string, expect: readonly FlowRunStatus[]): Promise<FlowRunRow | null> {
  if (expect.length === 0) return null;
  const [row] = await db
    .update(flowRuns)
    .set({ leaseToken: sql`gen_random_uuid()`, leaseExpiresAt: leaseInterval(), updatedAt: new Date() })
    .where(and(
      eq(flowRuns.id, runId),
      inArray(flowRuns.status, [...expect]),
      or(isNull(flowRuns.leaseToken), sql`${flowRuns.leaseExpiresAt} < now()`),
    ))
    .returning();
  return row ?? null;
}

/**
 * THE fence: a run write lands only while `lease_token = token` and the run
 * is not terminal. `lease: 'renew'` pushes the lease out; `'release'` clears
 * the pair (park, terminal). Returns whether a row was written.
 */
export async function fencedRunUpdate(
  runId: string,
  token: string,
  patch: FlowRunPatchColumns,
  lease: 'renew' | 'release',
): Promise<boolean> {
  const rows = await db
    .update(flowRuns)
    .set({
      ...patch,
      ...(patch.error !== undefined && patch.error !== null ? { error: patch.error.slice(0, 2000) } : {}),
      ...(lease === 'release'
        ? { leaseToken: null, leaseExpiresAt: null }
        : { leaseExpiresAt: leaseInterval() }),
      updatedAt: new Date(),
    })
    .where(and(
      eq(flowRuns.id, runId),
      eq(flowRuns.leaseToken, token),
      notInArray(flowRuns.status, [...TERMINAL_FLOW_RUN_STATUSES]),
    ))
    .returning({ id: flowRuns.id });
  return rows.length > 0;
}

/** Heartbeat renewal, same fence as a checkpoint. */
export async function renewLease(runId: string, token: string): Promise<boolean> {
  const rows = await db
    .update(flowRuns)
    .set({ leaseExpiresAt: leaseInterval(), lastHeartbeatAt: sql`now()` })
    .where(and(
      eq(flowRuns.id, runId),
      eq(flowRuns.leaseToken, token),
      notInArray(flowRuns.status, [...TERMINAL_FLOW_RUN_STATUSES]),
    ))
    .returning({ id: flowRuns.id });
  return rows.length > 0;
}

/**
 * W5 (#5220, Decision 13): reserve `n` AI tokens against the run's ceiling —
 * one conditional increment under the lease fence, so two parallel `ai` items
 * can never jointly pass `cap` (the check and the write are one statement).
 */
export async function casReserveRunAiTokens(runId: string, token: string, n: number, cap: number): Promise<boolean> {
  const rows = await db
    .update(flowRuns)
    .set({ aiTokensUsed: sql`${flowRuns.aiTokensUsed} + ${n}` })
    .where(and(
      eq(flowRuns.id, runId),
      eq(flowRuns.leaseToken, token),
      notInArray(flowRuns.status, [...TERMINAL_FLOW_RUN_STATUSES]),
      sql`${flowRuns.aiTokensUsed} + ${n} <= ${cap}`,
    ))
    .returning({ id: flowRuns.id });
  return rows.length > 0;
}

/** W5: move the run's AI token counter by `delta` (actual − reserved), never below zero, under the lease fence. */
export async function settleRunAiTokensSql(runId: string, token: string, delta: number): Promise<void> {
  await db
    .update(flowRuns)
    .set({ aiTokensUsed: sql`GREATEST(0, ${flowRuns.aiTokensUsed} + ${delta})` })
    .where(and(
      eq(flowRuns.id, runId),
      eq(flowRuns.leaseToken, token),
      notInArray(flowRuns.status, [...TERMINAL_FLOW_RUN_STATUSES]),
    ));
}

/** Drop the lease if (and only if) this token still holds it. */
export async function releaseLease(runId: string, token: string): Promise<void> {
  await db
    .update(flowRuns)
    .set({ leaseToken: null, leaseExpiresAt: null })
    .where(and(eq(flowRuns.id, runId), eq(flowRuns.leaseToken, token)));
}

// ── step ledger ─────────────────────────────────────────────────────────────

/** A conflict on flow_run_steps_attempt_uq throws (23505): another worker owns that attempt. */
export async function insertStepRow(values: NewFlowRunStepRow): Promise<void> {
  await db.insert(flowRunSteps).values({
    ...values,
    ...(typeof values.error === 'string' ? { error: values.error.slice(0, 2000) } : {}),
  });
}

export async function updateStepRow(runId: string, stepRowId: string, values: Partial<FlowRunStepRow>): Promise<void> {
  await db
    .update(flowRunSteps)
    .set({
      ...values,
      ...(typeof values.error === 'string' ? { error: values.error.slice(0, 2000) } : {}),
    })
    .where(and(eq(flowRunSteps.id, stepRowId), eq(flowRunSteps.runId, runId)));
}

// ── admission (Decision 8) ─────────────────────────────────────────────────

export function flowOwnerKey(owner: ToolOwnerRef): string {
  return owner.orgId ? `org:${owner.orgId}` : `partner:${owner.partnerId}`;
}

/** Serializes every slot decision of one flow owner until the transaction ends. */
export async function lockOwnerSlots(ownerKey: string): Promise<void> {
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`flow_run_slots:${ownerKey}`}, 0))`);
}

/** The flows this owner owns (org flow ⇒ flows.org_id; partner-wide ⇒ org_id NULL + partner_id). */
function ownerFlowIds(owner: ToolOwnerRef) {
  const ownerPredicate = owner.orgId
    ? eq(flows.orgId, owner.orgId)
    : and(isNull(flows.orgId), eq(flows.partnerId, owner.partnerId));
  return db.select({ id: flows.id }).from(flows).where(ownerPredicate);
}

/**
 * The runs an owner's caps count for a run in `runOrgId`: every run of an org
 * flow; for a partner-wide flow, only the runs in that same org. A partner-wide
 * flow runs in every customer org of the partner, and counting all of them
 * together would let one org's runs use up the caps for all the others.
 */
function ownerRunsCountedFor(owner: ToolOwnerRef, runOrgId: string) {
  return and(
    inArray(flowRuns.flowId, ownerFlowIds(owner)),
    owner.orgId ? undefined : eq(flowRuns.orgId, runOrgId),
  );
}

export interface SlotSnapshot {
  self: { status: FlowRunStatus; leaseToken: string | null } | null;
  /** Another run of the same (flow, org) is `running`. */
  otherRunningForFlowOrg: boolean;
  /** `running` runs of the owner's flows, this run excluded (for a partner-wide flow, in this run's org). */
  ownerRunning: number;
}

export async function loadSlotSnapshot(
  run: { id: string; flowId: string; orgId: string },
  owner: ToolOwnerRef,
): Promise<SlotSnapshot> {
  const [self] = await db
    .select({ status: flowRuns.status, leaseToken: flowRuns.leaseToken })
    .from(flowRuns)
    .where(eq(flowRuns.id, run.id))
    .limit(1);
  const [other] = await db
    .select({ id: flowRuns.id })
    .from(flowRuns)
    .where(and(
      eq(flowRuns.flowId, run.flowId),
      eq(flowRuns.orgId, run.orgId),
      eq(flowRuns.status, 'running'),
      sql`${flowRuns.id} <> ${run.id}`,
    ))
    .limit(1);
  const [count] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(flowRuns)
    .where(and(
      eq(flowRuns.status, 'running'),
      sql`${flowRuns.id} <> ${run.id}`,
      ownerRunsCountedFor(owner, run.orgId),
    ));
  return { self: self ?? null, otherRunningForFlowOrg: !!other, ownerRunning: Number(count?.n ?? 0) };
}

/**
 * queued | waiting | awaiting_approval → running, conditional on the lease.
 * Clears wake_at in the same write (flow_runs_waiting_chk).
 */
export async function casRunToRunning(runId: string, token: string): Promise<boolean> {
  const rows = await db
    .update(flowRuns)
    .set({
      status: 'running',
      wakeAt: null,
      startedAt: sql`COALESCE(${flowRuns.startedAt}, now())`,
      leaseExpiresAt: leaseInterval(),
      updatedAt: new Date(),
    })
    .where(and(
      eq(flowRuns.id, runId),
      eq(flowRuns.leaseToken, token),
      inArray(flowRuns.status, ['queued', 'waiting', 'awaiting_approval']),
    ))
    .returning({ id: flowRuns.id });
  return rows.length > 0;
}

/** Which of `tokens` (dedupe keys) name a run of this flow, in this org, that has not ended (quietPeriod.ts). */
export async function activeRunTokens(flowId: string, orgId: string, tokens: readonly string[]): Promise<Set<string>> {
  if (tokens.length === 0) return new Set();
  const rows = await db
    .select({ token: flowRuns.dedupeKey })
    .from(flowRuns)
    .where(and(
      eq(flowRuns.flowId, flowId),
      eq(flowRuns.orgId, orgId),
      inArray(flowRuns.dedupeKey, [...tokens]),
      inArray(flowRuns.status, [...ACTIVE_FLOW_RUN_STATUSES]),
    ));
  return new Set(rows.map((r) => r.token));
}

export interface FlowRunDeviceHold {
  deviceId: string;
  token: string;
  /** The trigger's own time as stored with the run; null when it has none. */
  firedAt: string | null;
  createdAt: Date;
  active: boolean;
}

/**
 * Which of `deviceIds` other runs of this flow, in this org, have: runs
 * created since `since`, and runs that have not ended created since
 * `activeSince`. A run has the device whose event started it and the devices
 * its steps claimed (deviceGate.ts), read from the step rows:
 *
 *  - a core step that changes something (tier 2 and up) and `create_alert`:
 *    the devices of its stored input, which the gate already narrowed;
 *  - a fleet step: those it sent to. Its stored input can still name devices
 *    the gate left out, so that counts only while the step waits for its
 *    approval (the list is frozen then) and when its outcome is unknown.
 *
 * A step that only reads never has a device: it would keep the next run from
 * acting on it. A failed step is not counted, since the row does not say
 * whether anything was sent.
 */
export async function flowRunsHoldingDevices(input: {
  flowId: string;
  orgId: string;
  excludeToken: string;
  deviceIds: readonly string[];
  since: Date;
  activeSince: Date;
}): Promise<FlowRunDeviceHold[]> {
  if (input.deviceIds.length === 0) return [];
  const wanted = sql`${`{${input.deviceIds.map((id) => id.toLowerCase()).join(',')}}`}::text[]`;
  const active = sql`r.status IN (${sql.join(ACTIVE_FLOW_RUN_STATUSES.map((status) => sql`${status}`), sql`, `)})`;
  const textList = (value: SQL): SQL => sql`jsonb_array_elements_text(CASE WHEN jsonb_typeof(${value}) = 'array' THEN ${value} ELSE '[]'::jsonb END)`;
  const fleetStep = sql`s.tool_source = 'builtin' AND s.tool = 'run_script_on_targets'`;
  const actedOnInput = sql`(
    s.status IN ('running', 'awaiting_approval', 'completed', 'unknown_outcome')
    AND CASE WHEN ${fleetStep} THEN s.status <> 'completed'
             WHEN s.tool_source = 'builtin' THEN s.tool = 'create_alert'
             ELSE s.tool_source = 'core' AND s.tier >= 2 END)`;
  const rows = await db.execute(sql`
    SELECT DISTINCT lower(held.device_id) AS device_id, r.dedupe_key AS token, r.trigger_payload->>'firedAt' AS fired_at,
           r.created_at, ${active} AS active
    FROM flow_runs r
    CROSS JOIN LATERAL (
      SELECT CASE WHEN r.trigger_kind = 'event' THEN r.trigger_payload->'device'->>'id' END AS device_id
      UNION ALL
      SELECT named.device_id
      FROM flow_run_steps s
      CROSS JOIN LATERAL (
        SELECT v.device_id FROM (VALUES
          (s.rendered_input->>'deviceId'), (s.rendered_input->>'device_id'), (s.rendered_input->>'targetDeviceId')) AS v(device_id)
        WHERE ${actedOnInput}
        UNION ALL
        SELECT e FROM ${textList(sql`s.rendered_input->'deviceIds'`)} e WHERE ${actedOnInput}
        UNION ALL
        SELECT e FROM ${textList(sql`s.output->'dispatchedDeviceIds'`)} e WHERE ${fleetStep}
      ) named
      WHERE s.run_id = r.id AND s.org_id = r.org_id
    ) held
    WHERE r.flow_id = ${input.flowId}::uuid AND r.org_id = ${input.orgId}::uuid AND r.dedupe_key <> ${input.excludeToken}
      AND (r.created_at > ${input.since.toISOString()}::timestamptz
        OR (${active} AND r.created_at > ${input.activeSince.toISOString()}::timestamptz))
      AND lower(held.device_id) = ANY(${wanted})
  `) as unknown as Array<{ device_id: string; token: string; fired_at: string | null; created_at: Date | string; active: boolean }>;
  return rows.map((row) => ({
    deviceId: row.device_id, token: row.token, firedAt: row.fired_at, createdAt: new Date(row.created_at), active: row.active,
  }));
}

/** queued + running + waiting + awaiting_approval runs of the owner's flows
 *  (for a partner-wide flow, in `runOrgId` only). */
export async function countActiveRunsForOwner(owner: ToolOwnerRef, runOrgId: string): Promise<number> {
  const [count] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(flowRuns)
    .where(and(inArray(flowRuns.status, [...ACTIVE_FLOW_RUN_STATUSES]), ownerRunsCountedFor(owner, runOrgId)));
  return Number(count?.n ?? 0);
}
