/**
 * Wisp autonomy ladder W03a (#12956, plan D4; wave map C7 "Proof (W03a)") —
 * the proof of a held Wisp restart.
 *
 * After wave 2 graded a person-approved Wisp restart `held`, the fix-watch
 * worker's `recover` sweep sends ONE read-only `get_service` read to the
 * device. Only a successful agent answer to exactly that command, for the
 * watch's device and the restart's service under the device's name rule,
 * reporting the raw status `Running`, on a device still in the org at the
 * ownership epoch of the reservation, with a hold window still clean, is a
 * proof: `ai_agent_fix_watches.wisp_proof_command_id`. Anything else leaves no
 * proof. Nothing here acts: the proof changes no verdict, card, policy
 * decision or level (wave map C8: a proof never shows on the card).
 *
 * Three steps, each with no transaction held across the next:
 *   1. reserve (one short system transaction): re-read the candidate, apply
 *      the exclusions, read consent (Wisp on; the run's grant active,
 *      unexpired, its live ceiling reaching the device's org and site; the
 *      device in the watch's org), then the compare-and-set that writes the
 *      reservation time (database clock) and the device's ownership epoch.
 *      Committed BEFORE anything is sent, so a second sweep, a second worker
 *      or a recreated job never sends another read. The database guard
 *      (`ai_agent_fix_watches_wisp_proof_guard`, migration
 *      2027-02-02-140100) refuses a second reservation on its own.
 *   2. send, through the AI door (`aiExecuteCommandWithSystemPrecheck`): the
 *      AI remote-tools policy applies, the precheck is bound to the watch's
 *      org, the command carries the run as its AI origin. No transaction is
 *      held during the wait.
 *   3. record (one short system transaction): the stored answer of the
 *      command this worker sent, read by its id, then name, status,
 *      ownership and the hold window (`readWispHoldWindow`); only then the
 *      command id is written. Otherwise nothing is written: reserved without
 *      a command id IS "no proof".
 *
 * One read per watch, ever: once reserved, a fault is reported and leaves no
 * proof; nothing retries it.
 *
 * Exclusions (no reservation, no read): the agent's own service names on
 * every platform, compared case-insensitively; a macOS device; a restart
 * whose stored result says `delayed` (the agent answers that way only for its
 * own service, so the name exclusion already covers every `delayed` source,
 * including a result stored truncated, which cannot be read).
 *
 * Every time boundary is the database's (`now()`, `clock_timestamp()`); no
 * JavaScript clock decides a window or an order. The flag
 * (`wispEvidenceEnabled()`) is read at call time, before anything else.
 */
import { sql, type SQL } from 'drizzle-orm';
import type { AiOriginRef } from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { wispEvidenceEnabled } from '../../config/env';
import { aiExecuteCommandWithSystemPrecheck } from '../aiDispatch';
import { CommandTypes } from '../commandTypes';
import { terminalCommandAgentStatus, terminalCommandProvenance, type CommandResult } from '../commandQueue';
import { captureException, captureMessage } from '../sentry';
import { wispServiceDispatchName, wispServiceNamesMatch, type WispNameRule } from './effectIdentity';
import {
  assertWithinCeiling,
  CeilingViolationError,
  GrantInactiveError,
  resolveGrantCeiling,
} from './grantAuthority';
import { loadWispWatchTarget, readWispHoldWindow, type WispWatchTarget } from './serviceVerification';

/** A held verdict is read for proof only within this many hours of its stamp (plan D4, owner default). */
export const WISP_PROOF_WINDOW_HOURS = 2;

/** How long the read waits for the agent's answer. */
export const WISP_PROOF_READ_TIMEOUT_MS = 30_000;

export type WispProofOutcome =
  | { kind: 'proven'; commandId: string }
  | {
    kind: 'no_proof';
    /**
     * `lost_reservation`: this call never held the reservation (another
     * sweep or an earlier call took it), so it sent nothing.
     * `reservation_changed`: this call reserved and sent its read, and by the
     * record step the reservation was no longer the one it took.
     */
    reason:
      | 'excluded'
      | 'consent_lapsed'
      | 'not_sent'
      | 'not_matching'
      | 'not_running'
      | 'moved'
      | 'window_dirty'
      | 'lost_reservation'
      | 'reservation_changed';
  };

type NoProofReason = Extract<WispProofOutcome, { kind: 'no_proof' }>['reason'];

const PROOF_OP_KEY = 'manage_services:restart';

/** The tool label the read is dispatched under (the AI door's attribution label). */
const PROOF_TOOL_LABEL = 'manage_services';

/**
 * The agent's own service names (`agent/internal/remote/tools/agent_restart_*.go`
 * `isAgentService`), lower-cased. A restart of one of them answers `delayed`
 * before anything restarts, so it can never be proven.
 */
const AGENT_OWN_SERVICE_NAMES: ReadonlySet<string> = new Set(['breezeagent', 'breeze-agent', 'com.breeze.agent']);

/** Candidate pages one sweep tick reads, and their size. */
const SWEEP_PAGE = 50;
const SWEEP_MAX_PAGES = 4;

/**
 * The partial index (`ai_agent_fix_watches_wisp_proof_due_idx`, on
 * `evaluated_at`) is ranged with this much margin beyond the proof window:
 * `evaluated_at` is written by the worker's clock, so it only narrows the
 * index scan; the window itself is decided on `wisp_verified_at`, the
 * database's time.
 */
const INDEX_RANGE_HOURS = WISP_PROOF_WINDOW_HOURS + 1;

function noProof(reason: NoProofReason): WispProofOutcome {
  return { kind: 'no_proof', reason };
}

type Row = Record<string, unknown>;

async function rowsOf<T extends Row>(statement: SQL): Promise<T[]> {
  return Array.from((await db.execute(statement)) as unknown as Iterable<T>);
}

/** In a short system transaction of its own, whatever the caller holds. */
function inSystemTransaction<T>(label: string, fn: () => Promise<T>): Promise<T> {
  return runOutsideDbContext(() => withSystemDbAccessContext(fn, label));
}

/**
 * The candidate predicate (plan D4), over `ai_agent_fix_watches w` joined to
 * its intent `i`: a Wisp restart graded `held` by wave 2 within the proof
 * window, on a watch in `held_qualified`. The reservation is NOT part of it
 * (callers add it), so a reserved watch can be told apart from one that is
 * no candidate at all.
 */
function heldWithinWindow(): SQL {
  return sql`
        w.state = 'held_qualified'
    AND w.evaluated_at > now() - make_interval(hours => ${INDEX_RANGE_HOURS})
    AND i.trigger_kind = 'wisp_assessment'
    AND i.action_name = 'manage_services'
    AND i.wisp_verification = 'held'
    AND i.wisp_verified_at > now() - make_interval(hours => ${WISP_PROOF_WINDOW_HOURS})`;
}

interface CandidateCursor {
  evaluatedAt: string;
  id: string;
}

/** One page of unreserved candidates, oldest verdict first; `evaluated_at` as text so the cursor is exact. */
async function listCandidates(cursor: CandidateCursor | null): Promise<CandidateCursor[]> {
  const after = cursor
    ? sql`AND (w.evaluated_at, w.id) > (${cursor.evaluatedAt}::timestamptz, ${cursor.id}::uuid)`
    : sql``;
  const rows = await rowsOf<{ id: string; evaluated_at: string }>(sql`
    SELECT w.id, w.evaluated_at::text AS evaluated_at
      FROM ai_agent_fix_watches w
      JOIN action_intents i ON i.id = w.intent_id AND i.org_id = w.org_id
     WHERE w.wisp_proof_reserved_at IS NULL
       AND ${heldWithinWindow()}
       ${after}
     ORDER BY w.evaluated_at, w.id
     LIMIT ${SWEEP_PAGE}
  `);
  return rows.map((r) => ({ id: r.id, evaluatedAt: r.evaluated_at }));
}

/** Whether the stored restart result says the agent deferred it (`delayed: true` in the agent's stdout). */
function restartWasDelayed(stdout: unknown): boolean {
  if (typeof stdout !== 'string') return false;
  try {
    const parsed: unknown = JSON.parse(stdout);
    return parsed !== null && typeof parsed === 'object' && (parsed as Record<string, unknown>).delayed === true;
  } catch {
    return false;
  }
}

function isAgentOwnService(rawName: string, dispatchName: string): boolean {
  return AGENT_OWN_SERVICE_NAMES.has(rawName.trim().toLowerCase())
    || AGENT_OWN_SERVICE_NAMES.has(dispatchName.toLowerCase());
}

/** What step 1 hands the send and the record. */
interface Reservation {
  watchId: string;
  orgId: string;
  deviceId: string;
  runId: string;
  epoch: number;
  /** The name the agent is sent (the restart's dispatch name). */
  name: string;
  rule: WispNameRule;
  target: WispWatchTarget;
}

type ReserveResult = { kind: 'reserved'; reservation: Reservation } | { kind: 'stop'; outcome: WispProofOutcome };

const stop = (reason: NoProofReason): ReserveResult => ({ kind: 'stop', outcome: noProof(reason) });

/**
 * Step 1, inside one system transaction: candidate, exclusions, consent, and
 * the compare-and-set. A consent refusal writes nothing (a later sweep inside
 * the window reads consent again). Any other fault propagates and rolls the
 * transaction back: nothing was reserved, so the next tick may try again.
 */
async function reserve(watchId: string): Promise<ReserveResult> {
  const [w] = await rowsOf<{
    id: string;
    org_id: string;
    device_id: string | null;
    intent_id: string;
    run_id: string | null;
    reserved: boolean;
    restart_stdout: unknown;
    grant_id: string | null;
    grant_revision_id: string | null;
    device_site_id: string | null;
    device_os: 'windows' | 'macos' | 'linux' | null;
  }>(sql`
    SELECT w.id, w.org_id, w.device_id, w.intent_id, w.run_id,
           w.wisp_proof_reserved_at IS NOT NULL AS reserved,
           i.result -> 'stdout' AS restart_stdout,
           r.grant_id, r.grant_revision_id,
           d.site_id AS device_site_id, d.os_type AS device_os
      FROM ai_agent_fix_watches w
      JOIN action_intents i ON i.id = w.intent_id AND i.org_id = w.org_id
      LEFT JOIN ai_agent_runs r ON r.id = w.run_id AND r.org_id = w.org_id
      LEFT JOIN devices d ON d.id = w.device_id AND d.org_id = w.org_id
     WHERE w.id = ${watchId}
       AND ${heldWithinWindow()}
  `);
  if (!w) return stop('excluded');
  if (w.reserved) return stop('lost_reservation');

  const target = await loadWispWatchTarget({ id: w.id, orgId: w.org_id, intentId: w.intent_id });
  if (
    !target
    || target.opKey !== PROOF_OP_KEY
    || target.serviceName === null
    || w.device_id === null
    || target.deviceId !== w.device_id
  ) {
    return stop('excluded');
  }

  // Exclusions (D4). macOS: two launchd label namespaces, and a restart that
  // continues after a stop error, so its read proves nothing about the restart.
  if (w.device_os === 'macos') return stop('excluded');
  const dispatch = wispServiceDispatchName(target.serviceName, target.rule);
  if (!dispatch.ok) return stop('excluded');
  if (isAgentOwnService(target.serviceName, dispatch.name)) return stop('excluded');
  if (restartWasDelayed(w.restart_stdout)) return stop('excluded');

  // Consent, read in this transaction.
  if (w.run_id === null || w.grant_id === null || w.grant_revision_id === null) return stop('consent_lapsed');
  if (w.device_os === null) return stop('consent_lapsed'); // the device is not in the watch's org
  try {
    // The gated check: an active ceiling (resolveGrantCeiling refuses any
    // other) that reaches the device's org and site.
    const ceiling = await resolveGrantCeiling(w.grant_id, w.grant_revision_id);
    assertWithinCeiling(ceiling, { orgId: w.org_id, siteId: w.device_site_id });
  } catch (error) {
    // Only the two typed refusals mean "no consent"; both are raised by code,
    // never by a failed statement, so this transaction is still usable.
    if (error instanceof GrantInactiveError || error instanceof CeilingViolationError) return stop('consent_lapsed');
    throw error;
  }

  // The reservation: time from the database, epoch from the device row, one
  // statement, only from nothing.
  const [held] = await rowsOf<{ epoch: number }>(sql`
    UPDATE ai_agent_fix_watches w
       SET wisp_proof_reserved_at = clock_timestamp(),
           wisp_proof_ownership_epoch = d.ownership_epoch
      FROM devices d
     WHERE w.id = ${watchId}
       AND w.wisp_proof_reserved_at IS NULL
       AND w.state = 'held_qualified'
       AND d.id = w.device_id
       AND d.org_id = w.org_id
    RETURNING w.wisp_proof_ownership_epoch AS epoch
  `);
  if (!held) return stop('lost_reservation');

  return {
    kind: 'reserved',
    reservation: {
      watchId,
      orgId: w.org_id,
      deviceId: w.device_id,
      runId: w.run_id,
      epoch: Number(held.epoch),
      name: dispatch.name,
      rule: target.rule,
      target,
    },
  };
}

/** Step 2: the one read, through the AI door, with no transaction held. */
function send(r: Reservation): Promise<CommandResult> {
  const origin: AiOriginRef = { kind: 'ai_agent', agentRunId: r.runId };
  return runOutsideDbContext(() => aiExecuteCommandWithSystemPrecheck(
    { aiOrigin: origin },
    PROOF_TOOL_LABEL,
    r.deviceId,
    CommandTypes.GET_SERVICE,
    { name: r.name },
    { expectedOrgId: r.orgId, timeoutMs: WISP_PROOF_READ_TIMEOUT_MS },
  ));
}

/** The agent's `GetService` answer, parsed strictly: a JSON object with a string `name` and a string `status`. */
function parseServiceAnswer(stdout: unknown): { name: string; status: string } | null {
  if (typeof stdout !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const { name, status } = parsed as Record<string, unknown>;
  if (typeof name !== 'string' || typeof status !== 'string') return null;
  return { name, status };
}

/**
 * Step 3, inside one system transaction. Writes the command id only when
 * every check passes; otherwise writes nothing.
 */
async function record(r: Reservation, result: CommandResult): Promise<WispProofOutcome> {
  if (!result.commandId || result.provenance === 'no_row' || result.provenance === 'refused_before_send') {
    return noProof('not_sent');
  }
  if (
    result.provenance !== 'agent_result'
    || result.status !== 'completed'
    || (result.agentStatus !== undefined && result.agentStatus !== 'completed')
  ) {
    return noProof('not_matching');
  }
  const commandId = result.commandId;

  // Still this worker's reservation, still without a command.
  const [watch] = await rowsOf<{ reserved_at: string }>(sql`
    SELECT wisp_proof_reserved_at::text AS reserved_at
      FROM ai_agent_fix_watches
     WHERE id = ${r.watchId}
       AND org_id = ${r.orgId}
       AND device_id = ${r.deviceId}
       AND wisp_proof_reserved_at IS NOT NULL
       AND wisp_proof_ownership_epoch = ${r.epoch}
       AND wisp_proof_command_id IS NULL
  `);
  if (!watch) return noProof('reservation_changed');

  // The stored answer of exactly the command this read created: by its id,
  // for the watch's device, a get_service row created after the reservation
  // (the database guard checks the same three before it accepts the id).
  const [command] = await rowsOf<{ status: string; result: unknown }>(sql`
    SELECT dc.status, dc.result
      FROM device_commands dc
     WHERE dc.id = ${commandId}
       AND dc.device_id = ${r.deviceId}
       AND dc.type = ${CommandTypes.GET_SERVICE}
       AND CAST(dc.created_at AS timestamptz) > ${watch.reserved_at}::timestamptz
  `);
  if (
    !command
    || command.status !== 'completed'
    || terminalCommandProvenance(command) !== 'agent_result'
    || terminalCommandAgentStatus(command) !== 'completed'
  ) {
    return noProof('not_matching');
  }
  const stored = command.result as Record<string, unknown>;
  const answer = parseServiceAnswer(stored.stdout);
  if (!answer) return noProof('not_matching');
  // The device's name rule: case-insensitive on Windows; on Linux exact, after
  // removing the one trailing `.service` a unit name may carry.
  if (!wispServiceNamesMatch(answer.name, r.name, r.rule)) return noProof('not_matching');
  // The agent's raw state, never a display mapping of it.
  if (answer.status !== 'Running') return noProof('not_running');

  // The device is still in the watch's org, under the epoch of the reservation.
  const [owned] = await rowsOf<{ id: string }>(sql`
    SELECT id FROM devices
     WHERE id = ${r.deviceId}
       AND org_id = ${r.orgId}
       AND ownership_epoch = ${r.epoch}
  `);
  if (!owned) return noProof('moved');

  // The hold window is clean now (plan D5): credit rests on this check once
  // retention has removed the window's rows.
  const window = await readWispHoldWindow(r.target);
  if (!window || !(window.intact && window.clean && window.zoneSteady && window.deviceInOrg)) return noProof('window_dirty');

  const [written] = await rowsOf<{ id: string }>(sql`
    UPDATE ai_agent_fix_watches
       SET wisp_proof_command_id = ${commandId}
     WHERE id = ${r.watchId}
       AND wisp_proof_reserved_at IS NOT NULL
       AND wisp_proof_command_id IS NULL
    RETURNING id
  `);
  if (!written) return noProof('reservation_changed');
  return { kind: 'proven', commandId };
}

function report(error: unknown, watchId: string, stage: 'send' | 'record'): void {
  console.error('[wispProof] the proof read failed after its reservation — no proof, not retried', { watchId, stage, error });
  captureException(error instanceof Error ? error : new Error(String(error)));
}

/**
 * Every no-proof after a reservation is logged with the read's outcome (never
 * the device's output). A read that was never sent, or that no agent answered
 * (a server timeout or cancellation), is also reported: the one read for this
 * watch is spent, and nothing retries it. A fault already reported by
 * {@link report} is not reported twice.
 */
function noteNoProof(
  watchId: string,
  reason: NoProofReason,
  result: CommandResult | null,
  faultReported: boolean,
): void {
  const provenance = result?.provenance ?? null;
  console.warn('[wispProof] no proof for a reserved read', {
    watchId,
    reason,
    provenance,
    status: result?.status ?? null,
  });
  if (faultReported) return;
  if (reason === 'not_sent') {
    captureMessage('[wispProof] the reserved proof read was not sent', {
      eventCode: 'wisp_proof_read_not_sent',
      level: 'warning',
      fingerprint: ['wispProof', 'read_not_sent'],
    });
  } else if (reason === 'not_matching' && provenance !== 'agent_result') {
    captureMessage('[wispProof] the proof read has no agent answer', {
      eventCode: 'wisp_proof_read_not_answered',
      level: 'warning',
      fingerprint: ['wispProof', 'read_not_answered'],
    });
  }
}

/**
 * Proves one held Wisp restart, or says why not. Sends at most one read for
 * the watch, ever. A fault before the reservation throws (nothing was
 * reserved); a fault after it is reported and returns no proof.
 *
 * With `BREEZE_WISP_EVIDENCE_ENABLED` off it returns `consent_lapsed` at
 * once, before reading anything.
 */
export async function proveWispHeld(watchId: string): Promise<WispProofOutcome> {
  if (!wispEvidenceEnabled()) return noProof('consent_lapsed');

  const reserved = await inSystemTransaction('wispProof.reserve', () => reserve(watchId));
  if (reserved.kind === 'stop') return reserved.outcome;
  const r = reserved.reservation;

  let result: CommandResult | null = null;
  let outcome: WispProofOutcome;
  let faultReported = false;
  try {
    result = await send(r);
  } catch (error) {
    report(error, watchId, 'send');
    faultReported = true;
  }
  if (result === null) {
    outcome = noProof('not_sent');
  } else {
    const sent = result;
    try {
      outcome = await inSystemTransaction('wispProof.record', () => record(r, sent));
    } catch (error) {
      report(error, watchId, 'record');
      faultReported = true;
      outcome = noProof('not_matching');
    }
  }
  if (outcome.kind === 'no_proof') noteNoProof(watchId, outcome.reason, result, faultReported);
  return outcome;
}

/**
 * The `recover` sweep's proof step: walks the unreserved candidates, oldest
 * verdict first, and proves each until `budget` reads have been reserved this
 * tick. Exclusions, consent refusals and a reservation another caller already
 * holds cost no read; anything after this call's own reservation costs one.
 * Reads run one at a time. A fault on one watch is reported and the walk goes on.
 * Returns how many proofs were recorded.
 */
export async function sweepWispProofs(budget: number): Promise<number> {
  if (!wispEvidenceEnabled() || budget <= 0) return 0;

  let cursor: CandidateCursor | null = null;
  let reads = 0;
  let proven = 0;
  for (let pages = 0; pages < SWEEP_MAX_PAGES && reads < budget; pages++) {
    const page = await inSystemTransaction('wispProof.candidates', () => listCandidates(cursor));
    for (const candidate of page) {
      if (reads >= budget) break;
      try {
        const outcome = await proveWispHeld(candidate.id);
        if (outcome.kind === 'proven') proven += 1;
        if (outcome.kind === 'proven' || !NO_READ_REASONS.has(outcome.reason)) reads += 1;
      } catch (error) {
        console.error('[wispProof] a proof candidate failed before its reservation — tried again on a later tick', {
          watchId: candidate.id, error,
        });
        captureException(error instanceof Error ? error : new Error(String(error)));
      }
    }
    if (page.length < SWEEP_PAGE) break;
    cursor = page[page.length - 1] ?? null;
  }
  return proven;
}

/**
 * Outcomes reached before this call held a reservation, so before any read
 * was sent. Every other outcome comes after the reservation (a read was sent,
 * or the one read for the watch was spent trying), and counts against the
 * budget; a reservation that changed after the send is `reservation_changed`,
 * not `lost_reservation`, for exactly that reason.
 */
const NO_READ_REASONS: ReadonlySet<NoProofReason> = new Set(['excluded', 'consent_lapsed', 'lost_reservation']);
