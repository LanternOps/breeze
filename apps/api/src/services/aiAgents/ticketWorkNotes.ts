/**
 * AI-run helpdesk loop W04 (#4176, sub-issue #12387) — what a `ticket_work`
 * run writes back to its ticket: two private notes, both through
 * `addAiTicketNote` (one AI note per run per purpose, W00 C7).
 *
 *   - `findings`: written when the run ends (`postTicketWorkFindingsNote`,
 *     from the run loop's finish hook, for every status `finishRun` writes).
 *     The model's findings, its pending approval cards, and a fixed closing
 *     line. A run with no findings gets a fixed "no findings" note.
 *   - `result`: written once the run's LAST card settles and at least one ran
 *     (`postTicketWorkResultNote`, from the intent release worker's final-step
 *     hook). Every card with how it ended.
 *
 * Admission is re-checked before each note (W00 C6, spec §4.1): a run whose
 * ticket no longer admits it (device relinked or unconfirmed, stage turned
 * off, ticket closed) gets a fixed withheld note instead of its findings,
 * naming the refusal and carrying no device data; its result note is not
 * written at all.
 *
 * Every model- or device-written field is sanitized (`sanitizeUntrustedToolText`),
 * flattened to one line and capped; no tool output is pasted (a card's result
 * is described by structure, `summarizeStepResult`). Nothing here throws into
 * a run or a release: the callers catch and report.
 */
import {
  ticketWorkFindingsSchema,
  type TicketWorkFindings,
} from '@breeze/shared';
import { and, eq, inArray, or } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { actionIntents } from '../../db/schema/actionIntents';
import { aiAgentRuns, aiAgents } from '../../db/schema/aiAgents';
import { approvalRequests } from '../../db/schema/approvals';
import { devices } from '../../db/schema/devices';
import { sanitizeUntrustedToolText } from '../aiInputSanitizer';
import { addAiTicketNote, TicketServiceError } from '../ticketService';
import { summarizeStepResult } from '../wisp/stepOutputSummary';
import { OPEN_STEP_STATUSES } from './runApprovalSteps';
import { resolveTicketWorkAdmission, type TicketWorkRefusal } from './ticketWorkAdmission';

/** A note's whole length, in code points. */
export const TICKET_WORK_NOTE_MAX_CHARS = 4000;

const DEVICE_LABEL_MAX = 120;
const SUMMARY_MAX = 1000;
const ITEM_MAX = 200;
const CLAIM_MAX = 300;
const TOOL_MAX = 64;
const NEXT_MAX = 500;
const CARD_LABEL_MAX = 200;
const STEP_RESULT_MAX = 500;
const ERROR_CODE_MAX = 64;

const CLOSING_LINE = 'Nothing on the device was changed by this run.';
const CUT = '…';

/** Why a note was withheld: an admission refusal, or the ticket now resolving to another device. */
export type TicketWorkWithheldReason = TicketWorkRefusal | 'device_changed';

function capChars(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, Math.max(0, max - 1)).join('')}${CUT}`;
}

/** One model- or device-written field: instruction spans neutralized, one line, capped. */
function clean(value: string, max: number): string {
  return capChars(sanitizeUntrustedToolText(value).replace(/\s+/g, ' ').trim(), max);
}

/** A server-written code (an intent error, a run error): `[a-z0-9_.-]` only. */
function safeCode(value: string): string {
  return capChars(value.replace(/[^a-z0-9_.-]/gi, '_'), ERROR_CODE_MAX);
}

/** Lines joined and cut to the note cap; `tail` (fixed text) always survives whole. */
function assemble(lines: string[], tail: string | null): string {
  const tailText = tail === null ? '' : `\n${tail}`;
  const room = TICKET_WORK_NOTE_MAX_CHARS - Array.from(tailText).length;
  return `${capChars(lines.join('\n'), room)}${tailText}`;
}

export function renderFindingsNote(input: {
  deviceLabel: string;
  findings: TicketWorkFindings;
  proposedCards: Array<{ label: string }>;
}): string {
  const { findings } = input;
  const lines: string[] = [`AI diagnosis of ${clean(input.deviceLabel, DEVICE_LABEL_MAX) || 'the linked device'} (private note)`];
  lines.push(`Summary: ${clean(findings.summary, SUMMARY_MAX)}`);
  if (findings.checked.length > 0) {
    lines.push('Checked:');
    for (const item of findings.checked) lines.push(`- ${clean(item, ITEM_MAX)}`);
  }
  if (findings.findings.length > 0) {
    lines.push('Found:');
    for (const f of findings.findings) {
      const claim = clean(f.claim, CLAIM_MAX);
      lines.push(f.basis === 'observed' && f.evidenceTool
        ? `- [observed] ${claim} (seen with ${clean(f.evidenceTool, TOOL_MAX)})`
        : `- [inferred] ${claim}`);
    }
  }
  if (findings.proposedNext) lines.push(`Proposed next: ${clean(findings.proposedNext, NEXT_MAX)}`);
  if (input.proposedCards.length > 0) {
    lines.push(`Waiting for approval: ${input.proposedCards.length} change(s): `
      + input.proposedCards.map((c) => clean(c.label, CARD_LABEL_MAX)).join('; '));
  }
  return assemble(lines, CLOSING_LINE);
}

const WITHHELD_BECAUSE: Readonly<Record<TicketWorkWithheldReason, string>> = {
  device_link_untrusted: 'the device linked to this ticket changed or is no longer confirmed by a technician. Confirm the device and press Diagnose to run it again.',
  device_changed: 'the device linked to this ticket changed or is no longer confirmed by a technician. Confirm the device and press Diagnose to run it again.',
  no_device: 'the ticket no longer has a linked device. Link and confirm the device, then press Diagnose to run it again.',
  no_ground: 'the device linked to this ticket changed or is no longer confirmed by a technician. Confirm the device and press Diagnose to run it again.',
  device_out_of_scope: 'the linked device is now outside what the helpdesk agent may work on.',
  device_decommissioned: 'the linked device is now outside what the helpdesk agent may work on.',
  stage_disabled: 'device diagnosis was turned off for this organization.',
  agent_off: 'the helpdesk agent was turned off for this organization.',
  ticket_closed: 'the ticket was resolved or closed.',
  // A re-check ignores capacity (ticketWorkAdmission.ts), so these two do not
  // reach a note; worded anyway so the map stays total.
  run_active: 'another diagnosis is in progress for this ticket.',
  ticket_run_ceiling: 'this ticket has reached its limit of diagnosis runs.',
};

/** Fixed text only: names the refusal, carries no device or model data. */
export function renderWithheldNote(reason: TicketWorkWithheldReason): string {
  return `AI diagnosis results were withheld: ${WITHHELD_BECAUSE[reason]}`;
}

/** A run that ended without findings (failed, cut off, or never called the tool). */
export function renderNoFindingsNote(input: { deviceLabel: string; errorCode: string | null }): string {
  const device = clean(input.deviceLabel, DEVICE_LABEL_MAX) || 'the linked device';
  const why = input.errorCode ? ` (${safeCode(input.errorCode)})` : '';
  return `AI diagnosis of ${device} (private note)\nThe diagnosis ended without findings${why}. ${CLOSING_LINE}`;
}

const STEP_PHRASE: Readonly<Record<string, string>> = {
  completed: 'ran',
  failed: 'failed',
  rejected: 'denied',
  expired: 'expired without a decision',
  cancelled: 'cancelled',
};

export function renderResultNote(input: {
  deviceLabel: string;
  steps: Array<{ label: string; status: string; result?: unknown; errorCode?: string | null }>;
}): string {
  const device = clean(input.deviceLabel, DEVICE_LABEL_MAX) || 'the linked device';
  const lines: string[] = [`AI diagnosis of ${device}: approved changes (private note)`];
  for (const step of input.steps) {
    const phrase = STEP_PHRASE[step.status] ?? 'status unknown';
    const label = clean(step.label, CARD_LABEL_MAX);
    if (step.status === 'completed') {
      lines.push(`- [${phrase}] ${label}: ${clean(summarizeStepResult(step.result, STEP_RESULT_MAX), STEP_RESULT_MAX)}`);
    } else if (step.status === 'failed') {
      lines.push(`- [${phrase}] ${label}: ${safeCode(step.errorCode ?? 'error')}`);
    } else {
      lines.push(`- [${phrase}] ${label}`);
    }
  }
  return assemble(lines, null);
}

// ── Writers ──────────────────────────────────────────────────────────────────

export type TicketWorkNotePost = { posted: boolean; reason?: string };

const systemContext = <T>(fn: () => Promise<T>): Promise<T> =>
  runOutsideDbContext(() => withSystemDbAccessContext(fn));

type WakeTarget = { orgId: string; ticketId: string; workRunId: string };

/**
 * W07 Task 7a — after a note has COMMITTED, wake one reply-drafting triage run
 * (review mode only; `admitTriageAfterWork` decides). Runs OUTSIDE the note's
 * system context, and a failure only logs: it must never fail or undo the note.
 * Dynamic import: `ticketHelpdeskSubscriber` reaches `runService`, which reaches
 * this module through `runLoop`.
 */
async function wakeTriageAfterNote(target: WakeTarget | null, purpose: 'findings' | 'result'): Promise<void> {
  if (!target) return;
  try {
    const { admitTriageAfterWork } = await import('./ticketHelpdeskSubscriber');
    await admitTriageAfterWork({ ...target, purpose });
  } catch (err) {
    console.warn('[ticketWorkNotes] triage wake failed', {
      runId: target.workRunId, purpose, error: err instanceof Error ? err.message : String(err),
    });
  }
}

type TicketWorkRun = {
  id: string; orgId: string; agentId: string; profile: string; status: string;
  ticketId: string | null; deviceId: string | null; errorCode: string | null;
  intentIds: string[] | null; outcome: unknown;
};

async function loadTicketWorkRun(runId: string): Promise<TicketWorkRun | null> {
  const [run] = await db
    .select({
      id: aiAgentRuns.id, orgId: aiAgentRuns.orgId, agentId: aiAgentRuns.agentId, profile: aiAgentRuns.profile,
      status: aiAgentRuns.status, ticketId: aiAgentRuns.ticketId, deviceId: aiAgentRuns.deviceId,
      errorCode: aiAgentRuns.errorCode, intentIds: aiAgentRuns.intentIds, outcome: aiAgentRuns.outcome,
    })
    .from(aiAgentRuns)
    .where(eq(aiAgentRuns.id, runId))
    .limit(1);
  return run ?? null;
}

async function deviceLabelFor(run: { orgId: string; deviceId: string }): Promise<string> {
  const [device] = await db
    .select({ hostname: devices.hostname, displayName: devices.displayName })
    .from(devices)
    .where(and(eq(devices.id, run.deviceId), eq(devices.orgId, run.orgId)))
    .limit(1);
  return device?.displayName ?? device?.hostname ?? 'the linked device';
}

async function agentNameFor(agentId: string): Promise<string | undefined> {
  const [agent] = await db.select({ name: aiAgents.name }).from(aiAgents).where(eq(aiAgents.id, agentId)).limit(1);
  return agent?.name ?? undefined;
}

/** The run's cards: requested by it, or listed on it (as #11965's settlement reads them), in its org. */
async function cardsOf(run: TicketWorkRun) {
  const listed = run.intentIds ?? [];
  const rows = await db
    .select({
      id: actionIntents.id, status: actionIntents.status, actionName: actionIntents.actionName,
      result: actionIntents.result, errorCode: actionIntents.errorCode, createdAt: actionIntents.createdAt,
    })
    .from(actionIntents)
    .where(and(
      eq(actionIntents.orgId, run.orgId),
      listed.length > 0
        ? or(eq(actionIntents.requestingAgentRunId, run.id), inArray(actionIntents.id, listed))
        : eq(actionIntents.requestingAgentRunId, run.id),
    ));
  rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const labels = rows.length === 0 ? [] : await db
    .select({ intentId: approvalRequests.intentId, actionLabel: approvalRequests.actionLabel })
    .from(approvalRequests)
    .where(inArray(approvalRequests.intentId, rows.map((r) => r.id)));
  const labelOf = new Map<string, string>();
  for (const l of labels) if (l.intentId && l.actionLabel && !labelOf.has(l.intentId)) labelOf.set(l.intentId, l.actionLabel);
  return rows.map((r) => ({ ...r, label: labelOf.get(r.id) ?? r.actionName }));
}

/**
 * W00 C6 re-check, for a note: the ticket must still admit a run on THIS
 * run's device. A deleted ticket throws 404 from admission without a failed
 * query, so it is caught here as `ticket_not_found`.
 */
async function recheck(run: TicketWorkRun & { ticketId: string; deviceId: string }):
  Promise<{ ok: true } | { ok: false; reason: TicketWorkWithheldReason } | { ok: false; reason: 'ticket_not_found' }> {
  let admission;
  try {
    admission = await resolveTicketWorkAdmission({ orgId: run.orgId, ticketId: run.ticketId, runId: run.id });
  } catch (err) {
    if (err instanceof TicketServiceError && err.status === 404) return { ok: false, reason: 'ticket_not_found' };
    throw err;
  }
  if (!admission.admit) return { ok: false, reason: admission.reason };
  if (admission.deviceId !== run.deviceId) return { ok: false, reason: 'device_changed' };
  return { ok: true };
}

/**
 * The run's findings note (purpose `findings`). Called once the run's final
 * status has committed; idempotent (a retried write returns the existing row).
 */
export async function postTicketWorkFindingsNote(runId: string): Promise<TicketWorkNotePost> {
  let wake: WakeTarget | null = null;
  const post = await systemContext<TicketWorkNotePost>(async () => {
    const run = await loadTicketWorkRun(runId);
    if (!run || run.profile !== 'ticket_work') return { posted: false, reason: 'not_ticket_work' };
    if (!run.ticketId || !run.deviceId) return { posted: false, reason: 'run_not_ticket_bound' };
    const scoped = { ...run, ticketId: run.ticketId, deviceId: run.deviceId };

    const check = await recheck(scoped);
    if (!check.ok && check.reason === 'ticket_not_found') return { posted: false, reason: 'ticket_not_found' };

    let content: string;
    if (!check.ok) {
      content = renderWithheldNote(check.reason as TicketWorkWithheldReason);
    } else {
      const stored = (run.outcome as { ticketWorkFindings?: unknown } | null)?.ticketWorkFindings;
      const parsed = stored === undefined ? null : ticketWorkFindingsSchema.safeParse(stored);
      const deviceLabel = await deviceLabelFor(scoped);
      if (!parsed?.success) {
        content = renderNoFindingsNote({ deviceLabel, errorCode: run.errorCode ?? (parsed ? 'ticket_findings_invalid' : null) });
      } else {
        const pending = (await cardsOf(run)).filter((c) => c.status === 'pending_approval');
        content = renderFindingsNote({ deviceLabel, findings: parsed.data, proposedCards: pending });
      }
    }

    const { created } = await addAiTicketNote({
      ticketId: scoped.ticketId, runId: run.id, orgId: run.orgId, content, purpose: 'findings',
      agentName: await agentNameFor(run.agentId), agentId: run.agentId,
    });
    if (created) wake = { orgId: run.orgId, ticketId: scoped.ticketId, workRunId: run.id };
    return created ? { posted: true } : { posted: false, reason: 'already_posted' };
  });
  if (post.posted) await wakeTriageAfterNote(wake, 'findings');
  return post;
}

/**
 * Run statuses after which no new card can appear: the run has stopped proposing.
 * `awaiting_approval` is a parked run: it proposes nothing more.
 */
const RUN_DONE_STATUSES: ReadonlySet<string> = new Set(['awaiting_approval', 'completed', 'failed', 'cancelled', 'expired', 'skipped']);

/**
 * The run's result note (purpose `result`), written once the run has stopped
 * (no new card can appear), its LAST card has settled and at least one ran.
 * Called for every final step event of any intent (by intent). The run's
 * finish hook enters through `postTicketWorkResultNoteForRun` (by run) for
 * cards that settled while the run was still going. A no-op unless the run is `ticket_work`. Idempotent: concurrent
 * callers dedupe on the (run, purpose) index.
 */
export async function postTicketWorkResultNote(intentId: string): Promise<TicketWorkNotePost> {
  const wake: WakeTarget[] = [];
  const post = await systemContext<TicketWorkNotePost>(async () => {
    const [intent] = await db
      .select({ orgId: actionIntents.orgId, requestingAgentRunId: actionIntents.requestingAgentRunId })
      .from(actionIntents)
      .where(eq(actionIntents.id, intentId))
      .limit(1);
    if (!intent?.requestingAgentRunId) return { posted: false, reason: 'not_ticket_work' };
    const run = await loadTicketWorkRun(intent.requestingAgentRunId);
    // The intent's org must be the run's: a mismatch is never this run's card.
    if (!run || run.orgId !== intent.orgId) return { posted: false, reason: 'not_ticket_work' };
    return resultNoteFor(run, wake);
  });
  if (post.posted) await wakeTriageAfterNote(wake[0] ?? null, 'result');
  return post;
}

/** The same, keyed on the run (the finish hook's entry). */
export async function postTicketWorkResultNoteForRun(runId: string): Promise<TicketWorkNotePost> {
  const wake: WakeTarget[] = [];
  const post = await systemContext<TicketWorkNotePost>(async () => {
    const run = await loadTicketWorkRun(runId);
    if (!run) return { posted: false, reason: 'not_ticket_work' };
    return resultNoteFor(run, wake);
  });
  if (post.posted) await wakeTriageAfterNote(wake[0] ?? null, 'result');
  return post;
}

async function resultNoteFor(run: TicketWorkRun, wake: WakeTarget[]): Promise<TicketWorkNotePost> {
  if (run.profile !== 'ticket_work') return { posted: false, reason: 'not_ticket_work' };
  if (!run.ticketId || !run.deviceId) return { posted: false, reason: 'run_not_ticket_bound' };
  // A run still going can raise another card after this one settles; the
  // note would then be written without it. The finish hook calls again.
  if (!RUN_DONE_STATUSES.has(run.status)) return { posted: false, reason: 'run_in_progress' };
  const scoped = { ...run, ticketId: run.ticketId, deviceId: run.deviceId };

  const cards = await cardsOf(run);
  if (cards.some((c) => (OPEN_STEP_STATUSES as readonly string[]).includes(c.status))) {
    return { posted: false, reason: 'cards_pending' };
  }
  // Nothing ran on the device: the findings note and the cards say how each ended.
  if (!cards.some((c) => c.status === 'completed')) return { posted: false, reason: 'nothing_ran' };

  // A ticket that no longer admits the run (closed, device relinked, stage
  // off) gets no result note (plan W04 Task 7); the cards keep their record.
  const check = await recheck(scoped);
  if (!check.ok) return { posted: false, reason: `admission_lost:${check.reason}` };

  const content = renderResultNote({
    deviceLabel: await deviceLabelFor(scoped),
    steps: cards.map((c) => ({ label: c.label, status: c.status, result: c.result, errorCode: c.errorCode })),
  });
  const { created } = await addAiTicketNote({
    ticketId: scoped.ticketId, runId: run.id, orgId: run.orgId, content, purpose: 'result',
    agentName: await agentNameFor(run.agentId), agentId: run.agentId,
  });
  if (created) wake.push({ orgId: run.orgId, ticketId: scoped.ticketId, workRunId: run.id });
  return created ? { posted: true } : { posted: false, reason: 'already_posted' };
}

/** Why a note was not posted, logged at warn when it means a bug rather than a state. */
export function logTicketWorkNoteSkip(kind: 'findings' | 'result', key: { runId?: string; intentId?: string }, post: TicketWorkNotePost): void {
  if (post.posted || post.reason === 'already_posted') return;
  const unexpected = post.reason === 'run_not_ticket_bound';
  const log = unexpected ? console.warn : console.info;
  log(`[ticketWorkNotes] ${kind} note not posted`, { ...key, reason: post.reason });
}
