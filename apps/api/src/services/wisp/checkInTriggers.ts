/**
 * Wisp event check-ins W04 (#11493, #10410 wave A; spec
 * 2026-11-06-wisp-chat-grant-followups §6.2 A) — the trigger predicates.
 *
 * An event check-in fires on a STATE, not on trust in a single event: the bus
 * event, the 5-minute tick and the scheduling call each re-read the subject
 * and ask whether the state it waits for holds now.
 *
 *   device_online     devices.status = 'online'
 *   script_finished   script_executions.status is terminal
 *   command_finished  device_commands.status is terminal (no bus event: the
 *                     tick is its only fast path)
 *   run_settled       ai_agent_runs.status is settled, and an `awaiting_approval`
 *                     run has no step still open (#11965)
 *
 * The subject must also sit inside the grant's LIVE ceiling (its org and
 * site), at scheduling and again at fire time: a subject deleted, or moved
 * outside the ceiling, is `gone`, and the row is cancelled with that reason
 * rather than fired on stale data (plan Review Focus 4).
 *
 * Every read is a system read (`runOutsideDbContext(withSystemDbAccessContext)`)
 * by id; the ceiling check is what scopes it. Subject output (what a script or
 * a command printed) is device-written text: only its two ends are read, and
 * it is redacted, sanitised and capped before it goes anywhere
 * (checkInEvidence.ts).
 */
import { eq, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { LIST_SERVICES_COMMAND } from '../aiServiceList';
import {
  WISP_CHECK_IN_PENDING_STATE_LINES,
  type WispCheckInTriggerEvent,
  type WispCheckInTriggerKind,
} from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { aiAgentRuns } from '../../db/schema/aiAgents';
import { OPEN_STEP_STATUSES } from '../aiAgents/runApprovalSteps';
import { deviceCommands, devices } from '../../db/schema/devices';
import { organizations } from '../../db/schema/orgs';
import { scriptExecutions, scripts } from '../../db/schema/scripts';
import type { WispCheckInRow } from '../../db/schema/wispCheckIns';
import { outputEvidence, OUTPUT_WINDOW_CHARS, type CheckInEvidence, type SubjectOutput } from './checkInEvidence';
import { assertWithinCeiling, CeilingViolationError, type GrantCeiling } from './grantAuthority';

/** `ai_agent_runs.status` values after which a run does no more work on its own. */
export const AI_AGENT_RUN_SETTLED_STATUSES = ['completed', 'awaiting_approval', 'failed', 'cancelled', 'expired', 'skipped', 'blocked'] as const;
/** Terminal `script_executions.status` values (db/schema/scripts.ts executionStatusEnum). */
export const SCRIPT_FINISHED_STATUSES = ['completed', 'failed', 'timeout', 'cancelled'] as const;
/** Terminal `device_commands.status` values (commandQueue.ts waitForCommandResult). */
export const COMMAND_FINISHED_STATUSES = ['completed', 'failed', 'cancelled'] as const;

/**
 * The permission a person needs to see each subject's state. Checked at
 * scheduling against the live ceiling (the Wisp entity-ref rule: see
 * entityRefs.ts ENTITY_READ_PERMISSION).
 */
export const TRIGGER_SUBJECT_PERMISSION: Readonly<Record<WispCheckInTriggerEvent, `${string}:read`>> = Object.freeze({
  device_online: 'devices:read',
  script_finished: 'scripts:read',
  command_finished: 'devices:read',
  run_settled: 'ai_agents:read',
});

/**
 * What it takes to see what a command RETURNED, on top of its state: the
 * permission to run one. A person with `devices:read` alone sees a command's
 * status and error in the device's command history with the output left out
 * (commandAudit.ts sanitizeCommandResultForHistory), and so does a grant.
 */
const COMMAND_OUTPUT_PERMISSION = 'devices:execute';

export type TriggerGoneReason = 'subject_deleted' | 'outside_ceiling';

export type TriggerState =
  | { state: 'met'; evidence: CheckInEvidence }
  | { state: 'pending'; stateLine: string }
  | { state: 'gone'; reason: TriggerGoneReason };

/** The subject of one event, as the predicate and the ceiling check need it. */
export type TriggerSubject = {
  kind: WispCheckInTriggerEvent;
  orgId: string;
  /** The org's partner: a subject of another partner reads as deleted, never as "outside" (no existence oracle). */
  partnerId: string | null;
  /** The site the ceiling's site term is checked against (the device's); null when unknown. */
  siteId: string | null;
  status: string;
  /** When the state was reached (finished_at / completed_at / last_seen_at). */
  at: Date | null;
  exitCode: number | null;
  /** What a script or a command printed; absent for a device and a run. */
  output?: SubjectOutput | null;
  lastSeenAt: Date | null;
  /**
   * run_settled only (#11965): the run's steps still open (waiting for a
   * person, approved but not yet run, or running). An `awaiting_approval`
   * run is not settled while this is above 0. 0 for every other kind.
   */
  openSteps?: number;
  /**
   * What the technician calls it, for the fired post (#11675): the device's
   * display name or hostname, `<script> on <device>` (`the script on
   * <device>` when the script has no name), `<command type> on <device>`, or
   * `the run on <device>`. Never the bare device for a script, command or run,
   * so "… has finished" never reads as the device finishing. Raw, agent- or
   * admin-written text: the post sanitises and caps it (checkInPost.ts).
   * null when unknown.
   */
  name: string | null;
};

/** The device as the UI names it: its display name, else its hostname. */
function deviceName(d: { displayName: string | null; hostname: string | null } | null | undefined): string | null {
  if (!d) return null;
  const display = d.displayName?.trim();
  return display ? display : (d.hostname?.trim() || null);
}

/** `<what> on <device>`; `what` alone without a device; `<fallback> on <device>` without a name; null with neither. */
function onDevice(what: string | null, device: string | null, fallback: string): string | null {
  const w = what?.trim() || null;
  if (w && device) return `${w} on ${device}`;
  if (w) return w;
  return device ? `${fallback} on ${device}` : null;
}

function sys<T>(fn: () => Promise<T>, label: string): Promise<T> {
  return runOutsideDbContext(() => withSystemDbAccessContext(fn, label));
}

export function isTriggerEvent(kind: WispCheckInTriggerKind): kind is WispCheckInTriggerEvent {
  return kind !== 'time';
}

/** A command result's exit code, read as text (`result ->> 'exitCode'`). */
function exitCodeOf(code: string | null): number | null {
  return code !== null && /^-?\d{1,10}$/.test(code) ? Number(code) : null;
}

/**
 * Both ends of a text and its length, cut in SQL: an output can be megabytes,
 * and this read runs on every event and tick. The tail starts after the head,
 * so together they are the whole text when it fits. `shown` false reads the
 * length alone.
 */
function windowFields(text: SQLWrapper, shown: SQL) {
  const whole = sql`coalesce(${text}, '')`;
  const max = sql.raw(String(OUTPUT_WINDOW_CHARS));
  return {
    head: sql<string>`CASE WHEN ${shown} THEN left(${whole}, ${max}) ELSE '' END`,
    tail: sql<string>`CASE WHEN ${shown} THEN right(${whole}, greatest(0, least(${max}, length(${whole}) - ${max}))) ELSE '' END`,
    chars: sql<number>`length(${whole})`,
  };
}

/** The select fields for what a script or a command printed; `subjectOutput` reads them back. */
function outputFields(from: { stdout: SQLWrapper; stderr: SQLWrapper; error: SQLWrapper }, shown: SQL = sql`true`) {
  const stdout = windowFields(from.stdout, shown);
  const stderr = windowFields(from.stderr, shown);
  return {
    stdoutHead: stdout.head,
    stdoutTail: stdout.tail,
    stdoutChars: stdout.chars,
    stderrHead: stderr.head,
    stderrTail: stderr.tail,
    stderrChars: stderr.chars,
    recordedError: sql<string | null>`left(${from.error}, 1000)`,
  };
}

type OutputRow = Record<'stdoutHead' | 'stdoutTail' | 'stderrHead' | 'stderrTail', string>
  & Record<'stdoutChars' | 'stderrChars', number>
  & { recordedError: string | null };

function subjectOutput(row: OutputRow): SubjectOutput {
  return {
    stdout: { head: row.stdoutHead, tail: row.stdoutTail, chars: Number(row.stdoutChars) },
    stderr: { head: row.stderrHead, tail: row.stderrTail, chars: Number(row.stderrChars) },
    error: row.recordedError,
  };
}

/** One read by id, system scope. null = no such subject. */
export async function loadTriggerSubject(kind: WispCheckInTriggerEvent, subjectId: string): Promise<TriggerSubject | null> {
  return sys(async () => {
    switch (kind) {
      case 'device_online': {
        const [d] = await db
          .select({
            orgId: devices.orgId,
            partnerId: organizations.partnerId,
            siteId: devices.siteId,
            status: devices.status,
            lastSeenAt: devices.lastSeenAt,
            displayName: devices.displayName,
            hostname: devices.hostname,
          })
          .from(devices)
          .innerJoin(organizations, eq(organizations.id, devices.orgId))
          .where(eq(devices.id, subjectId))
          .limit(1);
        if (!d) return null;
        return {
          kind, orgId: d.orgId, partnerId: d.partnerId, siteId: d.siteId, status: d.status, at: d.lastSeenAt,
          exitCode: null, lastSeenAt: d.lastSeenAt, name: deviceName(d),
        };
      }
      case 'script_finished': {
        const [s] = await db
          .select({
            orgId: scriptExecutions.orgId,
            partnerId: organizations.partnerId,
            siteId: devices.siteId,
            status: scriptExecutions.status,
            completedAt: scriptExecutions.completedAt,
            exitCode: scriptExecutions.exitCode,
            ...outputFields({ stdout: scriptExecutions.stdout, stderr: scriptExecutions.stderr, error: scriptExecutions.errorMessage }),
            scriptName: scripts.name,
            displayName: devices.displayName,
            hostname: devices.hostname,
          })
          .from(scriptExecutions)
          .innerJoin(organizations, eq(organizations.id, scriptExecutions.orgId))
          .leftJoin(devices, eq(devices.id, scriptExecutions.deviceId))
          .leftJoin(scripts, eq(scripts.id, scriptExecutions.scriptId))
          .where(eq(scriptExecutions.id, subjectId))
          .limit(1);
        if (!s) return null;
        return {
          kind, orgId: s.orgId, partnerId: s.partnerId, siteId: s.siteId ?? null, status: s.status, at: s.completedAt,
          exitCode: s.exitCode, output: subjectOutput(s), lastSeenAt: null,
          name: onDevice(s.scriptName, deviceName(s), 'the script'),
        };
      }
      case 'command_finished': {
        // Only a command an AI ran: its target passed the AI's own path and
        // registry rules at dispatch, and one a person ran did not. For any
        // other, the length says there was output.
        // A service list is not shown: a cut of it cannot be reduced to the
        // fields the assistant gets (aiServiceList.ts).
        const ranByAi = sql`(${deviceCommands.aiInitiatorKind} IN ('ai_assistant', 'ai_agent') AND ${deviceCommands.type} <> ${LIST_SERVICES_COMMAND})`;
        const [c] = await db
          .select({
            orgId: devices.orgId,
            partnerId: organizations.partnerId,
            siteId: devices.siteId,
            status: deviceCommands.status,
            completedAt: deviceCommands.completedAt,
            exitCode: sql<string | null>`${deviceCommands.result} ->> 'exitCode'`,
            ...outputFields({
              stdout: sql`${deviceCommands.result} ->> 'stdout'`,
              stderr: sql`${deviceCommands.result} ->> 'stderr'`,
              error: sql`${deviceCommands.result} ->> 'error'`,
            }, ranByAi),
            type: deviceCommands.type,
            displayName: devices.displayName,
            hostname: devices.hostname,
          })
          .from(deviceCommands)
          .innerJoin(devices, eq(devices.id, deviceCommands.deviceId))
          .innerJoin(organizations, eq(organizations.id, devices.orgId))
          .where(eq(deviceCommands.id, subjectId))
          .limit(1);
        if (!c) return null;
        return {
          kind, orgId: c.orgId, partnerId: c.partnerId, siteId: c.siteId, status: c.status, at: c.completedAt,
          exitCode: exitCodeOf(c.exitCode), output: subjectOutput(c), lastSeenAt: null, name: onDevice(c.type, deviceName(c), 'the command'),
        };
      }
      case 'run_settled': {
        const [r] = await db
          .select({
            orgId: aiAgentRuns.orgId,
            partnerId: organizations.partnerId,
            siteId: devices.siteId,
            status: aiAgentRuns.status,
            finishedAt: aiAgentRuns.finishedAt,
            displayName: devices.displayName,
            hostname: devices.hostname,
            openSteps: sql<number>`(
              SELECT count(*)::int FROM action_intents ai
              WHERE ai.org_id = ${aiAgentRuns.orgId}
                AND (ai.requesting_agent_run_id = ${aiAgentRuns.id} OR ai.id = ANY(${aiAgentRuns.intentIds}))
                AND ai.status IN (${sql.join(OPEN_STEP_STATUSES.map((st) => sql`${st}`), sql`, `)})
            )`,
          })
          .from(aiAgentRuns)
          .innerJoin(organizations, eq(organizations.id, aiAgentRuns.orgId))
          .leftJoin(devices, eq(devices.id, aiAgentRuns.deviceId))
          .where(eq(aiAgentRuns.id, subjectId))
          .limit(1);
        if (!r) return null;
        return {
          kind, orgId: r.orgId, partnerId: r.partnerId, siteId: r.siteId ?? null, status: r.status, at: r.finishedAt,
          exitCode: null, lastSeenAt: null, name: onDevice(null, deviceName(r), 'the run'),
          openSteps: Number(r.openSteps ?? 0),
        };
      }
    }
  }, `wisp-check-in-trigger-subject-${kind}`);
}

/** The subject's org, or null when there is no such subject. */
export async function subjectOrgId(kind: WispCheckInTriggerEvent, subjectId: string): Promise<string | null> {
  return (await loadTriggerSubject(kind, subjectId))?.orgId ?? null;
}

/**
 * Whether the subject is inside the ceiling: its partner, then its org, its
 * site and the kind's read permission. null when inside. Scheduling and the
 * fire-time re-check apply the same rule, so a grant revised to drop the
 * permission cancels a pending check-in instead of delivering its evidence.
 */
export function triggerSubjectScope(subject: TriggerSubject | null, ceiling: GrantCeiling): TriggerGoneReason | null {
  if (!subject || subject.partnerId !== ceiling.partnerId) return 'subject_deleted';
  try {
    assertWithinCeiling(ceiling, {
      orgId: subject.orgId,
      siteId: subject.siteId,
      permission: TRIGGER_SUBJECT_PERMISSION[subject.kind],
    });
  } catch (err) {
    if (err instanceof CeilingViolationError) return 'outside_ceiling';
    throw err;
  }
  return null;
}

/**
 * The part of `evidence` a grant with this ceiling may read: none without the
 * kind's read permission on the subject's org and site, and a command's output
 * only with the permission to run one (its status, exit code, error and the
 * size of its output remain). Applied where evidence leaves this check-in's
 * own machinery: into the run at fire time, and into the post when it settles.
 */
export function evidenceWithin(
  ceiling: GrantCeiling,
  scope: { orgId: string; siteId?: string | null },
  evidence: CheckInEvidence | null,
): CheckInEvidence | null {
  if (!evidence || !holds(ceiling, scope, TRIGGER_SUBJECT_PERMISSION[evidence.kind])) return null;
  if (evidence.kind !== 'command_finished' || holds(ceiling, scope, COMMAND_OUTPUT_PERMISSION)) return evidence;
  const { outputHead = '', outputTail = '', outputOmitted = 0, errorOutput: _stderr, ...rest } = evidence;
  const size = outputHead.length + outputTail.length + outputOmitted;
  return size > 0 ? { ...rest, outputOmitted: size } : rest;
}

function holds(ceiling: GrantCeiling, scope: { orgId: string; siteId?: string | null }, permission: string): boolean {
  try {
    assertWithinCeiling(ceiling, { orgId: scope.orgId, siteId: scope.siteId, permission });
    return true;
  } catch (err) {
    if (err instanceof CeilingViolationError) return false;
    throw err;
  }
}

const isOneOf = <T extends string>(set: readonly T[], value: string): boolean => (set as readonly string[]).includes(value);

/** Does the state the check-in waits for hold? Pure: the subject alone decides. */
export function triggerConditionOf(
  subject: TriggerSubject,
  now: Date,
): { met: true; evidence: CheckInEvidence } | { met: false; stateLine: string } {
  const met =
    subject.kind === 'device_online' ? subject.status === 'online'
      : subject.kind === 'script_finished' ? isOneOf(SCRIPT_FINISHED_STATUSES, subject.status)
        : subject.kind === 'command_finished' ? isOneOf(COMMAND_FINISHED_STATUSES, subject.status)
          : isOneOf(AI_AGENT_RUN_SETTLED_STATUSES, subject.status)
            && !(subject.status === 'awaiting_approval' && (subject.openSteps ?? 0) > 0);
  if (!met) return { met: false, stateLine: WISP_CHECK_IN_PENDING_STATE_LINES[subject.kind] };

  const evidence: CheckInEvidence = { kind: subject.kind, status: subject.status, at: (subject.at ?? now).toISOString() };
  if (subject.kind === 'device_online') evidence.lastSeenAt = subject.lastSeenAt?.toISOString() ?? null;
  if (subject.kind === 'script_finished' || subject.kind === 'command_finished') evidence.exitCode = subject.exitCode;
  if (subject.output) Object.assign(evidence, outputEvidence(subject.output));
  return { met: true, evidence };
}

/** Scope first (a gone subject never reports a state), then the predicate. */
export function triggerStateOf(subject: TriggerSubject | null, ceiling: GrantCeiling, now: Date): TriggerState {
  const gone = triggerSubjectScope(subject, ceiling);
  if (gone) return { state: 'gone', reason: gone };
  const condition = triggerConditionOf(subject!, now);
  if (!condition.met) return { state: 'pending', stateLine: condition.stateLine };
  const evidence = evidenceWithin(ceiling, subject!, condition.evidence);
  return evidence ? { state: 'met', evidence } : { state: 'gone', reason: 'outside_ceiling' };
}

/** The live state of an event row's trigger under `ceiling`. A `time` row has no trigger. */
export async function evaluateCheckInTrigger(
  row: Pick<WispCheckInRow, 'id' | 'triggerKind' | 'triggerSubjectId'>,
  ceiling: GrantCeiling,
  now: Date = new Date(),
): Promise<TriggerState> {
  if (!isTriggerEvent(row.triggerKind) || row.triggerSubjectId === null) {
    throw new Error(`evaluateCheckInTrigger: check-in ${row.id} is not an event check-in`);
  }
  return triggerStateOf(await loadTriggerSubject(row.triggerKind, row.triggerSubjectId), ceiling, now);
}
