/**
 * #12951 — a person can stop an AI agent run that is queued, running or
 * parked `awaiting_approval`.
 *
 * THE STOP SIGNAL IS THE RUN ROW'S OWN STATUS. No column, no Redis key:
 *  - `stopAgentRun` moves the row to `cancelled` with a compare-and-set from
 *    the exact live status it read (`transitionRunStatus`, the one
 *    terminalization chokepoint, so the task outbox, the compute-reservation
 *    release and the circuit bookkeeping run exactly as for every other
 *    terminal status; `cancelled` is circuit-neutral, `classifyTerminal`).
 *  - The run loop owns a `RunStopSignal` that reads its own row's status on
 *    every model message, in the pre-tool hook before any tool runs, and on a
 *    short poll while the model is thinking or a tool is running. Once the row
 *    is anything but `running`, the loop aborts the SDK and finalises.
 *  - Every status write the loop makes is a compare-and-set FROM `running`
 *    (`finishRun`, the failure and blocked paths), so none can overwrite
 *    `cancelled`. The loop records what the run spent onto the cancelled row
 *    with `recordStoppedRunSpend`, guarded on `status = 'cancelled'`.
 *
 * Why this is enough to be prompt and safe across processes: the decision is
 * durable the moment the CAS commits. A queued run's job, if a worker already
 * holds it, loses `executeAgentRun`'s `queued → running` CAS and never
 * starts. A worker that died mid-run cannot resurrect a cancelled row: nothing
 * moves a row back to a live status, and the stalled-run reaper only reaps
 * `running` rows. The stop never depends on the process that started the run.
 *
 * An `awaiting_approval` run has finished thinking; stopping it only marks it
 * `cancelled`. Its pending approval steps are left alone: each still needs a
 * person's decision, and one nobody decides expires on its own.
 *
 * Out of scope (#12951): the platform AI kill switch does not call this. It is
 * written so another caller can.
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { AiAgentKind, AiAgentRunStatus } from '@breeze/shared';
import {
  db,
  getCurrentDbAccessContext,
  runAfterDbContextCommit,
  runOutsideDbContext,
  withSystemDbAccessContext,
} from '../../db';
import { aiAgentRuns, aiAgents } from '../../db/schema/aiAgents';
import { organizations } from '../../db/schema/orgs';
import { createAuditLogAsync } from '../auditService';
import { publishEvent } from '../eventBus';
import { captureException } from '../sentry';
import { isAgentLive } from './agentSwitchOff';
import { resolveEffectiveAgentSystem } from './effectivePolicy';
import { transitionRunStatus, type AgentRunStatusPatch } from './runService';

export const STOPPABLE_RUN_STATUSES = ['queued', 'running', 'awaiting_approval'] as const;
export type StoppableRunStatus = (typeof STOPPABLE_RUN_STATUSES)[number];

/**
 * Written to the stopped run's `error_code`, and named in its audit entry.
 *  - `stopped_by_user`: a person pressed Stop (`POST /ai/agents/runs/:runId/cancel`).
 *  - `agent_disabled`: a person switched the run's agent off.
 */
export type RunStopReason = 'stopped_by_user' | 'agent_disabled';

export type StopAgentRunResult =
  | { kind: 'stopped'; from: StoppableRunStatus; orgId: string; agentId: string }
  | { kind: 'not_live'; status: AiAgentRunStatus }
  | { kind: 'not_found' };

/** The audit action every stop writes, whichever way it was asked for. */
export const RUN_STOP_AUDIT_ACTION = 'ai_agent.run.stop';

/**
 * How often a running loop re-reads its status between messages. Bounds how
 * long a stop can go unnoticed while the model generates or a tool runs; a
 * message or a tool call notices it sooner. One primary-key read per live run.
 */
export const RUN_STOP_POLL_MS = 2_000;

/**
 * Status transitions a run can make before it is terminal: queued → running →
 * (awaiting_approval | terminal). Each lost CAS means the row moved one step,
 * so this many attempts always reaches a terminal status or a win.
 */
const MAX_STOP_ATTEMPTS = 4;

function inSystemDbContext<T>(fn: () => Promise<T>): Promise<T> {
  if (getCurrentDbAccessContext()?.scope === 'system') return fn();
  return runOutsideDbContext(() => withSystemDbAccessContext(fn));
}

export function isStoppableRunStatus(status: AiAgentRunStatus): status is StoppableRunStatus {
  return (STOPPABLE_RUN_STATUSES as readonly string[]).includes(status);
}

interface StopTarget {
  status: AiAgentRunStatus;
  orgId: string;
  agentId: string;
  deviceId: string | null;
}

async function readStopTarget(runId: string): Promise<StopTarget | null> {
  const [row] = await inSystemDbContext(() => db
    .select({
      status: aiAgentRuns.status,
      orgId: aiAgentRuns.orgId,
      agentId: aiAgentRuns.agentId,
      deviceId: aiAgentRuns.deviceId,
    })
    .from(aiAgentRuns)
    .where(eq(aiAgentRuns.id, runId))
    .limit(1));
  return row ?? null;
}

/** The run's current status, or null when the row does not exist. System scope: the loop has no caller. */
export async function readRunStatusForStop(runId: string): Promise<AiAgentRunStatus | null> {
  return (await readStopTarget(runId))?.status ?? null;
}

/**
 * Move a live run to `cancelled`. The caller has already authorised the stop
 * (the route's org/site/permission/MFA gates, or an agent switch-off).
 *
 * Compare-and-set from the EXACT status read, never from the three live
 * statuses at once: `transitionRunStatus` treats `awaiting_approval →
 * cancelled` as terminal → terminal (the run already woke its task and counted
 * in the circuit when it parked), and `queued`/`running → cancelled` as a new
 * terminal outcome. A lost CAS re-reads and tries again.
 *
 * Does not audit: the caller names the person. Never stops a run twice: the
 * second caller reads `cancelled` and gets `not_live`.
 */
export async function stopAgentRun(runId: string, reason: RunStopReason): Promise<StopAgentRunResult> {
  for (let attempt = 0; attempt < MAX_STOP_ATTEMPTS; attempt += 1) {
    const target = await readStopTarget(runId);
    if (!target) return { kind: 'not_found' };
    if (!isStoppableRunStatus(target.status)) return { kind: 'not_live', status: target.status };
    const from = target.status;
    // A RUNNING run's loop is alive and settles its compute at the measured
    // sandbox usage when it notices (runLoop.ts `recordStoppedRun`); a queued
    // run never started (settled at 0) and a parked one already settled.
    const moved = await transitionRunStatus(runId, from, 'cancelled', {
      errorCode: reason,
      finishedAt: new Date(),
    }, undefined, { leaveComputeReservation: from === 'running' });
    if (moved) {
      await announceStop(runId, target, reason);
      return { kind: 'stopped', from, orgId: target.orgId, agentId: target.agentId };
    }
  }
  const latest = await readStopTarget(runId);
  if (!latest) return { kind: 'not_found' };
  if (isStoppableRunStatus(latest.status)) {
    // Unreachable unless the row moves back to a live status, which nothing does.
    throw new Error(`run ${runId} stayed live through ${MAX_STOP_ATTEMPTS} stop attempts`);
  }
  return { kind: 'not_live', status: latest.status };
}

/**
 * Tell whoever waits on the run that it ended without doing its work: the same
 * event a run blocked by its model publishes (`status` says which), so an
 * automation step, a Wisp check-in and a chat waiting on this run settle now
 * instead of at their own deadline. Wisp does not start a new assessment for a
 * stopped run (`wisp/wake.ts`). Best effort: the row is the record.
 */
async function announceStop(runId: string, target: StopTarget, reason: RunStopReason): Promise<void> {
  try {
    await runOutsideDbContext(() => publishEvent('ai.agent.run.failed', target.orgId, {
      runId,
      agentId: target.agentId,
      deviceId: target.deviceId,
      errorCode: reason,
      status: 'cancelled',
    }, 'ai-agent-runner'));
  } catch (error) {
    console.error('[aiAgentRunStop] failed to publish the stop event', { runId, orgId: target.orgId, error });
    captureException(error instanceof Error ? error : new Error(String(error)), undefined, {
      op: 'aiAgents.announceStop', runId,
    });
  }
}

export type StoppedRunSpend = Pick<AgentRunStatusPatch, 'summary' | 'outcome' | 'intentIds' | 'turnCount' | 'costCents'>;

/**
 * The run loop's last write for a run that was stopped while it ran: what it
 * spent and did, onto the row the stop already made `cancelled`. Status,
 * `error_code` and `finished_at` stay as the stop wrote them. Guarded on
 * `status = 'cancelled'`, so it can never touch a row another path finished.
 * The cost written here counts toward the agent's daily budget and its
 * profile's share like any other run's (both sum `cost_cents` regardless of
 * status). That cost is what was BILLED: model usage arrives only with a
 * request's final `result` message, so the request a stop aborts mid-stream
 * has no usage to bill. Its reservation is held as indeterminate against the
 * org's AI budget (the same as a wall-clock abort), not settled at $0, and it
 * is not on this row.
 */
export async function recordStoppedRunSpend(runId: string, spend: StoppedRunSpend): Promise<boolean> {
  const rows = await inSystemDbContext(() => db
    .update(aiAgentRuns)
    .set(spend)
    .where(and(eq(aiAgentRuns.id, runId), eq(aiAgentRuns.status, 'cancelled')))
    .returning({ id: aiAgentRuns.id }));
  return rows.length > 0;
}

// ---------------------------------------------------------------------------
// The loop's signal
// ---------------------------------------------------------------------------

/** `live`: still `running`. `stopped`: anything else (or gone). `unknown`: the read failed. */
export type RunStopCheck = 'live' | 'stopped' | 'unknown';

export interface RunStopSignal {
  /** True once a check has seen the row leave `running`. Sticky. */
  readonly stopped: boolean;
  /**
   * Read the row's status now. Concurrent callers share one read, unless
   * `fresh`: a read already under way may have started before the stop
   * committed, so a gate that must not let anything start after a stop (the
   * pre-tool hook) reads on its own. Never throws.
   */
  check(options?: { fresh?: boolean }): Promise<RunStopCheck>;
  /** Check every `intervalMs` until `dispose`. The timer never holds the process open. */
  startPolling(intervalMs?: number): void;
  dispose(): void;
}

/**
 * The run loop's view of its own stop. `onStop` runs once, the first time a
 * check sees the row leave `running` — the loop aborts its SDK controller there.
 *
 * Any status other than `running` stops the loop, not only `cancelled`: the
 * loop no longer owns a row someone else moved (the stalled-run reaper, a
 * second executor), and every one of its later writes would lose its CAS
 * anyway. Only `cancelled` gets the spend recorded (`recordStoppedRunSpend`).
 *
 * A failed read is `unknown`, which does not stop the run: the poll and the
 * next message try again. The pre-tool hook refuses the one tool call it was
 * checking on `unknown` (fail closed), as the task fence does.
 */
export function createRunStopSignal(
  runId: string,
  onStop: () => void,
  readStatus: (runId: string) => Promise<AiAgentRunStatus | null> = readRunStatusForStop,
): RunStopSignal {
  let stopped = false;
  let inFlight: Promise<RunStopCheck> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let failedReads = 0;

  const markStopped = (): void => {
    if (stopped) return;
    stopped = true;
    try {
      onStop();
    } catch (error) {
      console.error('[aiAgentRunStop] stop handler threw', { runId, error });
    }
  };

  const read = async (): Promise<RunStopCheck> => {
    try {
      const status = await readStatus(runId);
      if (status === 'running') return 'live';
      markStopped();
      return 'stopped';
    } catch (error) {
      // Reported once per run and logged on the 1st and every 10th failure:
      // the poll retries every 2 s, so an outage would otherwise flood both.
      failedReads += 1;
      if (failedReads === 1) {
        captureException(error instanceof Error ? error : new Error(String(error)), undefined, {
          op: 'aiAgents.runStopCheck', runId,
        });
      }
      if (failedReads === 1 || failedReads % 10 === 0) {
        console.error('[aiAgentRunStop] could not read the run status for the stop check', { runId, failedReads, error });
      }
      return 'unknown';
    }
  };

  const signal: RunStopSignal = {
    get stopped() { return stopped; },
    check(options) {
      if (stopped) return Promise.resolve('stopped');
      if (options?.fresh) return read();
      inFlight ??= read().finally(() => { inFlight = null; });
      return inFlight;
    },
    startPolling(intervalMs = RUN_STOP_POLL_MS) {
      if (timer || stopped) return;
      timer = setInterval(() => {
        if (stopped) { signal.dispose(); return; }
        void signal.check();
      }, intervalMs);
      timer.unref?.();
    },
    dispose() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
  return signal;
}

// ---------------------------------------------------------------------------
// Switching an agent off
// ---------------------------------------------------------------------------

export interface SwitchedOffAgent {
  id: string;
  orgId: string | null;
  partnerId: string | null;
  kind: string;
}

export interface RunStopActor {
  userId: string;
  email?: string | null;
}

/** Live runs one switch-off stops at most; the rest are refused at their next tool call and start gate. */
export const AGENT_SWITCH_OFF_STOP_LIMIT = 500;

/**
 * Stop the queued and running runs a switched-off agent row governs, once the
 * switch-off has COMMITTED (a rolled-back write stops nothing). Fire and
 * forget, like every post-commit side effect: a failure is logged, and the
 * runs it missed are still refused at their next tool call (the guardrail
 * re-reads the agent's state) and at the start gate.
 */
export function scheduleStopRunsOfSwitchedOffAgent(agent: SwitchedOffAgent, actor: RunStopActor): void {
  runAfterDbContextCommit('aiAgents.stopRunsOfSwitchedOffAgent', async () => {
    try {
      await stopRunsOfSwitchedOffAgent(agent, actor);
    } catch (error) {
      console.error('[aiAgentRunStop] stopping a switched-off agent\'s runs failed', { agentId: agent.id, error });
      captureException(error instanceof Error ? error : new Error(String(error)), undefined, {
        op: 'aiAgents.stopRunsOfSwitchedOffAgent', agentId: agent.id,
      });
    }
  });
}

/**
 * Which runs a row governs. Runs record the partner baseline's id
 * (`resolveEffectiveAgent`), so:
 *  - a partner-wide row: every run of that agent, in every org;
 *  - an org row: that org's runs of the same kind (an org row switched off
 *    turns the kind off for its org: `partner.enabled && org.enabled`).
 *
 * Parked `awaiting_approval` runs are not stopped, and their pending approval
 * steps are left to their own decision or expiry (#12951's product default).
 *
 * Re-reads the row first: an agent switched back on before this ran keeps its runs.
 */
export async function stopRunsOfSwitchedOffAgent(
  agent: SwitchedOffAgent,
  actor: RunStopActor,
): Promise<{ stopped: string[] }> {
  const candidates = await inSystemDbContext(async () => {
    const [current] = await db
      .select({ enabled: aiAgents.enabled, mode: aiAgents.mode, disabledAt: aiAgents.disabledAt })
      .from(aiAgents)
      .where(eq(aiAgents.id, agent.id))
      .limit(1);
    if (current && isAgentLive(current)) return [];

    const live = inArray(aiAgentRuns.status, ['queued', 'running']);
    if (agent.orgId === null) {
      return db
        .select({ id: aiAgentRuns.id, orgId: aiAgentRuns.orgId, agentId: aiAgentRuns.agentId })
        .from(aiAgentRuns)
        .where(and(eq(aiAgentRuns.agentId, agent.id), live))
        .limit(AGENT_SWITCH_OFF_STOP_LIMIT);
    }
    return db
      .select({ id: aiAgentRuns.id, orgId: aiAgentRuns.orgId, agentId: aiAgentRuns.agentId })
      .from(aiAgentRuns)
      .innerJoin(organizations, eq(organizations.id, aiAgentRuns.orgId))
      .innerJoin(aiAgents, eq(aiAgents.id, aiAgentRuns.agentId))
      .where(and(
        eq(aiAgentRuns.orgId, agent.orgId),
        live,
        eq(aiAgents.kind, agent.kind as typeof aiAgents.kind._.data),
        // The org's own row, or its partner's baseline of the same kind.
        sql`(${aiAgents.id} = ${agent.id} OR (${aiAgents.orgId} IS NULL AND ${aiAgents.partnerId} = ${organizations.partnerId}))`,
        isNull(organizations.deletedAt),
      ))
      .limit(AGENT_SWITCH_OFF_STOP_LIMIT);
  });

  if (candidates.length === AGENT_SWITCH_OFF_STOP_LIMIT) {
    console.warn('[aiAgentRunStop] switch-off sweep hit its limit; the rest are refused at their next tool call and start gate', {
      agentId: agent.id, limit: AGENT_SWITCH_OFF_STOP_LIMIT,
    });
  }

  const stopped: string[] = [];
  const stillAllowed = new Map<string, Promise<boolean>>();
  for (const { id, orgId, agentId } of candidates) {
    // Only runs the start gate would now refuse: archiving an org's override
    // hands the org back to a live partner baseline, which keeps its runs.
    const key = `${orgId}:${agentId}`;
    if (!stillAllowed.has(key)) stillAllowed.set(key, effectiveAgentStillAllows(orgId, agent.kind, agentId));
    if (await stillAllowed.get(key)!) continue;
    let result: StopAgentRunResult;
    try {
      result = await stopAgentRun(id, 'agent_disabled');
    } catch (error) {
      console.error('[aiAgentRunStop] could not stop a run of a switched-off agent', { runId: id, agentId: agent.id, error });
      captureException(error instanceof Error ? error : new Error(String(error)), undefined, {
        op: 'aiAgents.stopRunsOfSwitchedOffAgent.run', runId: id,
      });
      continue;
    }
    if (result.kind !== 'stopped') continue;
    stopped.push(id);
    // The retrying writer, like a route's audit: a failed write is retried and
    // reported, and never reads as a failed stop.
    await createAuditLogAsync({
      orgId: result.orgId,
      actorType: 'user',
      actorId: actor.userId,
      ...(actor.email ? { actorEmail: actor.email } : {}),
      action: RUN_STOP_AUDIT_ACTION,
      resourceType: 'ai_agent_run',
      resourceId: id,
      details: {
        reason: 'agent_disabled',
        previousStatus: result.from,
        agentId: result.agentId,
        switchedOffAgentId: agent.id,
      },
      result: 'success',
    });
  }
  return { stopped };
}

/**
 * The start gate's own rule (runLoop.ts `isStoppedBeforeStart`), for one org:
 * would a run of `agentId` still be allowed to start there now? A resolution
 * that fails answers no, like the gate.
 */
async function effectiveAgentStillAllows(orgId: string, kind: string, agentId: string): Promise<boolean> {
  try {
    const current = await resolveEffectiveAgentSystem(orgId, kind as AiAgentKind);
    return !!current
      && current.agentId === agentId
      && current.effective.enabled
      && current.effective.mode !== 'off';
  } catch (error) {
    console.error('[aiAgentRunStop] could not re-resolve the effective agent for a switch-off; stopping its runs', { orgId, kind, error });
    return false;
  }
}
