/**
 * The reconcile exchange of one agent connection (#14621, spec §5): the agent
 * says hello, the server asks about commands it handed over that have no result,
 * and the agent answers from its own durable record. What an answer leads to is
 * services/commandReconcile.ts.
 *
 * Everything outstanding lives on this object, so an answer can only match a
 * request that went out on the same connection. The rows are in Postgres and the
 * delivery records in Redis: nothing is lost when the connection or the process
 * goes, the next one starts again.
 */
import { randomUUID } from 'node:crypto';
import {
  RECONCILE_LIMITS,
  reconcileAnswerSchema,
  reconcileHelloSchema,
  type ReconcileAnswer,
  type ReconcileHello,
  type ReconcileRequest,
} from '@breeze/shared';
import { runWithPoolLane } from '../db/poolLane';
import {
  beliefInNeverAccepted,
  connectionLease,
  failNotReceived,
  resendOnce,
  selectReconcileRows,
  worthAsking,
  type ReconcileConnection,
  type ReconcileRow,
} from '../services/commandReconcile';
import {
  reconcileAskBudget,
  RECONCILE_ASK_MAX_DEFER_MS,
  RECONCILE_RECHECK_MAX_MS,
  RECONCILE_RECHECK_MIN_MS,
} from '../services/commandReconcileBudget';
import {
  observeReconcileResolution,
  recordReconcileAnswer,
  recordReconcileDeferral,
  recordReconcileDrop,
  recordReconcileOutcome,
  recordReconcileRequest,
  type ReconcileOutcome,
} from '../services/commandReconcileMetrics';
import { readDeliveryEvidence } from '../services/commandDeliveryRecord';
import { reconcilePolicyFor } from '../services/commandReconcilePolicy';
import { commandReconcileEnabledForOrg } from '../services/commandReconcileRollout';
import { verifyOneShotLease } from '../services/agentCommandOneShotGuard';
import { captureException } from '../services/sentry';

/** The frames an agent sends for reconcile. They have no `id`, and are handled before the command frames are parsed. */
export const isReconcileFrame = (type: unknown): boolean => type === 'reconcile_hello' || type === 'reconcile_answer';

export interface ReconcileSocket extends ReconcileConnection {
  /** The session the upgrade's header named. */
  readonly sessionId: string | null;
  /** Whether this is still the agent's connection here, open and not replaced. In the caller's tick. */
  isCurrent(): boolean;
  send(frame: string): void;
}

interface Asked {
  at: number;
  rows: Map<string, ReconcileRow>;
}

/** A row is asked about once per connection and claim, or not at all once it is known to lead nowhere. */
const caseOf = ({ id, executedAt }: ReconcileRow): string => `${id}:${executedAt.getTime()}`;

/**
 * The most rows one read looks at for a connection: all it can be asked about in
 * one window, and one request more. A device with more open commands than that is
 * asked about its newer ones once the older have ended.
 */
const MAX_ROWS_READ = RECONCILE_LIMITS.commandsPerRequest * (RECONCILE_LIMITS.requestsPerWindow + 1);

/** This process's connections whose agent said hello: what the sweep looks at. */
const helloed = new Set<AgentReconcile>();

export class AgentReconcile {
  private hello: ReconcileHello | null = null;
  private helloAt = 0;
  private openCommands = false;
  private ended = false;
  /** When the requests of the current window went out, oldest first. */
  private readonly requestedAt: number[] = [];
  private readonly outstanding = new Map<string, Asked>();
  /** The cases that are not asked about (again), with the time of their claim. */
  private readonly settled = new Map<string, number>();
  private readonly timers = new Map<'over_budget' | 'in_flight' | 'check_failed', ReturnType<typeof setTimeout>>();
  /** Believed answers whose commands wait for another try, because their eligibility could not be read. */
  private readonly unchecked = new Map<ReconcileAnswer, ReconcileRow[]>();
  private failedChecks = 0;
  private waitedForInFlight = false;
  private passing = false;
  private applying: Promise<void> = Promise.resolve();

  constructor(readonly socket: ReconcileSocket) {}

  /** The connect's own device read found commands without a result. Without it, nothing is asked on connect. */
  noteOpenCommands(): void {
    this.openCommands = true;
  }

  /** Never rejects. */
  async onFrame(message: { type?: unknown }): Promise<void> {
    if (message.type === 'reconcile_hello') this.onHello(message);
    else await this.onAnswer(message);
  }

  closed(): void {
    this.ended = true;
    helloed.delete(this);
    this.outstanding.clear();
    this.unchecked.clear();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  private live(): boolean {
    return !this.ended && this.socket.isCurrent() && commandReconcileEnabledForOrg(this.socket.orgId);
  }

  private onHello(message: unknown): void {
    // The first one that can vouch stands for the connection. After one whose store
    // could not write, the agent says another once it can (#15086).
    if (this.hello !== null && !this.hello.degraded) return;
    const parsed = reconcileHelloSchema.safeParse(message);
    if (!parsed.success) {
      recordReconcileDrop('malformed');
      console.warn(`[AgentWsReconcile] ignoring a malformed hello from agent ${this.socket.agentId}: ${parsed.error.issues[0]?.message}`);
      return;
    }
    // The deliveries on this connection are recorded under the header's session.
    if (parsed.data.sessionId.toLowerCase() !== this.socket.sessionId) return recordReconcileDrop('other_session');
    if (this.hello !== null && parsed.data.storeId.toLowerCase() !== this.hello.storeId.toLowerCase()) return recordReconcileDrop('other_store');
    if (!this.live()) return recordReconcileDrop('not_current');
    this.hello = parsed.data;
    this.helloAt = performance.now();
    // A store that cannot write can prove nothing: it would only answer `indeterminate`.
    if (parsed.data.degraded) return;
    helloed.add(this);
    if (this.openCommands) void this.pass();
  }

  /** How many rows to look at so that one request's worth of new ones is among them. */
  get rowsToRead(): number {
    return Math.min(RECONCILE_LIMITS.commandsPerRequest + this.settled.size, MAX_ROWS_READ);
  }

  /**
   * Whether another request may go out now. The limit is for a window (#15086):
   * for the whole life of a socket, commands lost later would never be asked
   * about. The sweep takes up what had to wait.
   */
  private mayRequest(): boolean {
    const windowStart = performance.now() - RECONCILE_LIMITS.requestWindowMs;
    while (this.requestedAt.length > 0 && this.requestedAt[0]! <= windowStart) this.requestedAt.shift();
    return this.requestedAt.length < RECONCILE_LIMITS.requestsPerWindow;
  }

  private settle(row: ReconcileRow): void {
    this.settled.set(caseOf(row), row.executedAt.getTime());
  }

  /**
   * Forget the cases that a read of the open rows, oldest claim first, shows to
   * have ended: missing from it, though it went past their claim. An ended case
   * does not open again. An empty read shows nothing: the device may for now be
   * another than this connection's, with the rows still open.
   */
  private forgetEnded(open: readonly ReconcileRow[], limit: number): void {
    if (open.length === 0) return;
    const readUpTo = open.length < limit ? Infinity : open.at(-1)!.executedAt.getTime();
    const stillOpen = new Set(open.map(caseOf));
    for (const [settled, claimedAt] of this.settled) {
      if (claimedAt < readUpTo && !stillOpen.has(settled)) this.settled.delete(settled);
    }
  }

  /** Whether the sweep's rows hold one this connection has not been asked about. */
  hasNew(rows: readonly ReconcileRow[]): boolean {
    return this.mayRequest() && rows.some((row) => !this.settled.has(caseOf(row)));
  }

  /** Ask about what is open now. Never rejects; a pass that fails leaves its rows to the next one. */
  async pass(): Promise<void> {
    if (this.passing || !this.mayRequest() || !this.live() || this.socket.epoch() === null) return;
    if (!reconcileAskBudget.tryTake(this.socket.agentId)) {
      recordReconcileDeferral('over_budget');
      this.later('over_budget', Math.random() * RECONCILE_ASK_MAX_DEFER_MS);
      return;
    }
    this.passing = true;
    try {
      await this.inAgentLane(() => this.askAboutOpenRows());
    } catch (err) {
      // No Sentry: with Redis or the database down, every connection comes here.
      recordReconcileDeferral('failed');
      console.error(`[AgentWsReconcile] asking agent ${this.socket.agentId} about its open commands failed:`, err);
    } finally {
      this.passing = false;
    }
  }

  private async askAboutOpenRows(): Promise<void> {
    const { socket } = this;
    const hello = this.hello!;
    const limit = this.rowsToRead;
    const open = (await selectReconcileRows([socket], { limit })).get(socket.deviceId) ?? [];
    this.forgetEnded(open, limit);
    const rows = open.filter((row) => {
      if (this.settled.has(caseOf(row))) return false;
      if (worthAsking(row)) return true;
      this.settle(row);
      return false;
    }).slice(0, RECONCILE_LIMITS.commandsPerRequest);
    if (rows.length === 0) return;

    // Judged before the ask, not only after it: saying "never accepted" makes the
    // agent give the command up, so an answer that would not count costs it.
    const lease = await verifyOneShotLease(connectionLease(socket));
    if (lease !== 'holds') return recordReconcileDeferral(lease === 'lease_unavailable' ? 'lease_unavailable' : 'lease_moved');
    const evidence = await readDeliveryEvidence(socket.agentId, socket.sessionId!, rows.map(({ id }) => id));
    const ask: ReconcileRow[] = [];
    let inFlightMs = 0;
    for (const row of rows) {
      const belief = beliefInNeverAccepted(row, hello, socket.epoch(), evidence);
      if (belief.kind === 'proof') ask.push(row);
      else if (belief.kind === 'in_flight') inFlightMs = Math.max(inFlightMs, belief.waitMs);
      else this.settle(row);
    }
    if (ask.length > 0) this.request(ask);
    if (inFlightMs > 0 && !this.waitedForInFlight) {
      this.waitedForInFlight = true;
      this.later('in_flight', inFlightMs + 100);
    }
  }

  private request(rows: readonly ReconcileRow[]): void {
    if (!this.live()) return;
    const request: ReconcileRequest = {
      type: 'reconcile_request',
      requestId: randomUUID(),
      commands: rows.map(({ id, type }) => ({ id, type })),
    };
    for (const [requestId, { at }] of this.outstanding) {
      if (performance.now() - at > RECONCILE_LIMITS.answerTtlMs) this.outstanding.delete(requestId);
    }
    this.outstanding.set(request.requestId, { at: performance.now(), rows: new Map(rows.map((row) => [row.id.toLowerCase(), row])) });
    this.socket.send(JSON.stringify(request));
    this.requestedAt.push(performance.now());
    for (const row of rows) this.settle(row);
    recordReconcileRequest(rows.length);
  }

  /** The six fences of spec §5.3. A failed one drops the whole answer and changes no row. */
  private async onAnswer(message: unknown): Promise<void> {
    const parsed = reconcileAnswerSchema.safeParse(message);
    if (!parsed.success) return recordReconcileDrop('malformed');
    const answer = parsed.data;
    const asked = this.outstanding.get(answer.requestId.toLowerCase());
    if (!asked) return recordReconcileDrop('unknown_request');
    this.outstanding.delete(answer.requestId.toLowerCase()); // it counts once
    if (answer.storeId.toLowerCase() !== this.hello!.storeId.toLowerCase()) return recordReconcileDrop('other_store');
    if (performance.now() - asked.at > RECONCILE_LIMITS.answerTtlMs) return recordReconcileDrop('too_late');
    if (!this.live()) return recordReconcileDrop('not_current');
    // This process's map knows only its own sockets; the lease knows them all.
    const lease = await verifyOneShotLease(connectionLease(this.socket));
    if (lease !== 'holds') return recordReconcileDrop(lease === 'lease_unavailable' ? 'lease_unavailable' : 'lease_moved');
    if (!this.live()) return recordReconcileDrop('not_current');

    // One answer after the other, one command after the other: an agent has one
    // place in the queue for re-sends however much it is owed.
    await this.inTurn(() => this.apply(asked, answer));
    if (asked.rows.size >= RECONCILE_LIMITS.commandsPerRequest) void this.pass(); // there may be more
  }

  /** Never rejects. */
  private inTurn(work: () => Promise<void>): Promise<void> {
    this.applying = this.applying
      .then(() => this.inAgentLane(work))
      .catch((err: unknown) => {
        console.error(`[AgentWsReconcile] applying an answer of agent ${this.socket.agentId} failed:`, err);
        captureException(err instanceof Error ? err : new Error(String(err)));
      });
    return this.applying;
  }

  private async apply(asked: Asked, answer: ReconcileAnswer): Promise<void> {
    const never: ReconcileRow[] = [];
    for (const { id, state } of answer.answers) {
      const row = asked.rows.get(id.toLowerCase());
      if (!row) continue; // not in the request
      recordReconcileAnswer(state);
      // `running` keeps its deadline. `finished` is followed by the result itself, over
      // its own path. `indeterminate` proves nothing.
      if (state === 'never_accepted') never.push(row);
    }
    if (never.length > 0) await this.settleAll(never, answer);
  }

  private async settleAll(never: readonly ReconcileRow[], answer: ReconcileAnswer, retry = false): Promise<void> {
    // Read again: another delivery may have been recorded since the ask.
    const { socket } = this;
    const evidence = await readDeliveryEvidence(socket.agentId, socket.sessionId!, never.map(({ id }) => id)).catch((err: unknown) => {
      console.error(`[AgentWsReconcile] no delivery records to check agent ${socket.agentId}'s answer against; ${retry ? 'tried again later' : 'left to end at their deadline'}: ${never.map(({ id }) => id).join(', ')}:`, err);
      return null;
    });
    const again: ReconcileRow[] = [];
    for (const row of never) {
      let outcome: ReconcileOutcome = 'evidence_unavailable';
      if (evidence) {
        const believed = beliefInNeverAccepted(row, this.hello!, socket.epoch(), evidence).kind === 'proof';
        outcome = believed ? await this.act(row, answer) : 'not_believed';
      }
      recordReconcileOutcome(outcome);
      // One that waits for another try is not given up because the records could not be read this time.
      const unread = outcome === 'check_failed' || (retry && outcome === 'evidence_unavailable');
      if (unread && worthAsking(row)) again.push(row);
      if (outcome === 'resent' || outcome === 'not_received') observeReconcileResolution((performance.now() - this.helloAt) / 1_000);
    }
    if (again.length > 0) this.tryAgain(again, answer);
    else this.failedChecks = 0;
  }

  /**
   * The agent is not asked again: it gave the command up under this request, and
   * only a re-send bound to it is accepted. So the answer is kept, and everything
   * it rests on is read anew.
   */
  private tryAgain(rows: readonly ReconcileRow[], answer: ReconcileAnswer): void {
    if (this.ended) return;
    this.unchecked.set(answer, [...(this.unchecked.get(answer) ?? []), ...rows]);
    if (this.timers.has('check_failed')) return;
    // Spread out, so that connections that failed together do not come back together.
    const wait = Math.min(RECONCILE_RECHECK_MIN_MS * 2 ** this.failedChecks, RECONCILE_RECHECK_MAX_MS / 2) * (1 + Math.random());
    this.failedChecks += 1;
    this.later('check_failed', wait, () => {
      const due = [...this.unchecked];
      this.unchecked.clear();
      for (const [kept, waiting] of due) void this.inTurn(() => this.settleAll(waiting, kept, true));
    });
  }

  private async act(row: ReconcileRow, answer: ReconcileAnswer): Promise<ReconcileOutcome> {
    try {
      switch (reconcilePolicyFor(row.type)) {
        case 'fail_fast':
          return await failNotReceived(row, this.socket, answer);
        case 'resend':
        case 'resend_unless_superseded':
          return this.live() ? await resendOnce(row, this.socket, answer) : 'not_written';
        default:
          return 'not_eligible';
      }
    } catch (err) {
      console.error(`[AgentWsReconcile] command ${row.id} of agent ${this.socket.agentId} could not be settled; it ends at its deadline:`, err);
      captureException(err instanceof Error ? err : new Error(String(err)));
      return 'not_written';
    }
  }

  private later(why: 'over_budget' | 'in_flight' | 'check_failed', ms: number, then: () => void = () => void this.pass()): void {
    if (this.ended || this.timers.has(why)) return;
    const timer = setTimeout(() => {
      this.timers.delete(why);
      then();
    }, ms);
    timer.unref?.();
    this.timers.set(why, timer);
  }

  private inAgentLane<T>(work: () => Promise<T>): Promise<T> {
    return runWithPoolLane('agent', work, { tenantKey: this.socket.orgId });
  }
}

/**
 * A command claimed by a heartbeat whose response never arrived leaves its row
 * `sent` while the socket stays up, so no reconnect asks about it (spec §5.5).
 * One read for all of this process's connections; each one with a row that has
 * been quiet for two minutes, and that it was not asked about yet, is asked.
 */
export async function sweepReconcileConnections(): Promise<void> {
  const connections = [...helloed].filter(({ socket }) => socket.isCurrent());
  if (connections.length === 0) return;
  const quietSince = new Date(Date.now() - RECONCILE_LIMITS.lostHeartbeatAskAfterMs);
  const limit = Math.max(...connections.map(({ rowsToRead }) => rowsToRead));
  const rows = await selectReconcileRows(connections.map(({ socket }) => socket), { limit, quietSince });
  for (const connection of connections) {
    if (connection.hasNew(rows.get(connection.socket.deviceId) ?? [])) void connection.pass();
  }
}
