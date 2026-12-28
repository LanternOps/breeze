/**
 * Accounting Reconcile Worker (QuickBooks -> Breeze payment pull-back)
 *
 * Phase D, Task 4 —
 * `.superpowers/sdd/2026-09-02-quickbooks-phase-d-payment-pullback/task-4-brief.md`.
 *
 * Drains one QuickBooks CDC window per connection: `reconcileChanges` (Task 2)
 * reads everything that changed since the connection's `cdc_cursor`, and the
 * appliers in `accountingPaymentPull.ts` (Task 3) land each item. A 15-minute
 * repeatable `sweep` job fans out one `reconcile-connection` job per connection
 * with EITHER direction switch on (`pull_payments OR push_payments` — the push
 * side needs the CDC pass to adopt its own lost creates and to notice a
 * Breeze-created Payment deleted in QuickBooks); the QuickBooks webhook route enqueues the same job
 * shape with `trigger: 'webhook'`, and the "Sync now" route with
 * `trigger: 'manual'`.
 *
 * Structured on `accountingSyncWorker.ts` (queue singleton, discriminated job
 * data, handler exported for direct unit testing, createX/initialize/shutdown)
 * and on `huntressSync.ts:1108-1126` for the remove-then-add repeatable
 * registration.
 *
 * DB CONTEXT. Every Task-1/Task-3 entry point this module calls asserts it was
 * entered with NO ambient DB access context and takes a `DbContextRunner`
 * instead (`services/accounting/dbContextGuard.ts` — read its header). So the
 * job body runs under `runOutsideDbContext` and hands down a runner that opens
 * ONE SHORT system context per phase. Wrapping the whole job in a single
 * context would pin a pooled Postgres connection idle-in-transaction across
 * every QuickBooks round trip (#1105) AND turn each applier's sync-state write
 * into a savepoint that vanishes the moment anything downstream throws.
 *
 * DELETIONS BEFORE ADDITIONS (plan decision 4). Within one CDC window a
 * payment can be created and deleted, or an invoice deleted after a payment
 * landed against it. Processing deletions first means the window can only ever
 * converge on "deleted"; the reverse order would resurrect a row and then
 * delete it, or delete a row and then re-create it from the same window.
 *
 * RETRY TAXONOMY — the cursor is the whole point:
 *   - CLEAN (cursor advances, job completes): `applied`, `updated`,
 *     `replayed`, `reversed`, and the three RECORDED PERMANENT outcomes
 *     `skipped_unmapped`, `currency_mismatch` and `invoice_void`. The last
 *     three cannot be fixed by retrying — the divergence is already recorded
 *     on the mapping row for an operator — so holding the cursor for them
 *     would wedge the connection and re-report the same item every 15 minutes
 *     forever.
 *   - DIRTY (cursor is LEFT EXACTLY WHERE IT WAS and the job rethrows so
 *     BullMQ's attempts/backoff replays the whole window): any per-item
 *     `failed`, whether an applier threw or a reversal reported `failed`.
 *     Advancing past a failed item loses it permanently — nothing else ever
 *     re-reads that window. Replay is safe: the appliers are idempotent (the
 *     `(payment, invoice)` mapping claim is at-most-once and a reversal whose
 *     mapping row is already gone is a clean no-op).
 *   - HELD (cursor stays put, job COMPLETES): every run on a connection with
 *     `pull_payments` off. The pass ran only because `push_payments` is on and
 *     it skipped every QuickBooks-origin line, so advancing would make that
 *     suppression permanent — re-enabling pull would resume from a watermark
 *     that had already stepped over everything it never imported, and CDC
 *     cannot ask for a window again. `last_reconcile_at` IS stamped, so a held
 *     run does not read as a stalled connection.
 */

import { Queue, Worker, Job } from 'bullmq';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { getBullMQConnection } from '../services/redis';
import { captureException } from '../services/sentry';
import { attachWorkerObservability } from './workerObservability';
import {
  advanceReconcileCursor,
  stampReconcileRunAt,
  backfillRealmFingerprints,
  getConnectionById,
  getConnectionProvidersForMappings,
  listReconcilableConnections,
  stampReconcileRunError,
} from '../services/accounting/accountingConnectionService';
import type { AccountingConnection } from '../services/accounting/accountingConnectionService';
import { resolveConnectionAndToken } from '../services/accounting/accountingMappingService';
import { accountingProviderDisplayName, findAccountingProvider, getAccountingProvider, providerSupports } from '../services/accounting/providerRegistry';
import { shouldDeferBackgroundWork } from '../services/accounting/accountingRateLimit';
import { delayJobForRateLimit, rateLimitRetryAfterMs, type AccountingJobContext } from './accountingJobDelay';
import type { ChangeSet, ChangeSetPaymentLine } from '../services/accounting/types';
import {
  applyAccountingPayment,
  markInvoiceDeletedRemotely,
  reverseAccountingPayment,
  reverseStaleAllocations,
  type PaymentPullOutcome,
} from '../services/accounting/accountingPaymentPull';
import { connectionOwesUnresolvedPaymentDelete, listOwedPaymentMappings } from '../services/accounting/accountingPaymentPush';
import { reconcileWindowTruncatedError, reconcileWindowTruncatedMessage } from '../services/accounting/accountingPaymentMessages';
import { enqueueAccountingPaymentPush, enqueueAccountingPaymentDelete, sweepOwedInvoiceWork } from './accountingSyncWorker';
import { drainAccountingFees } from '../services/accounting/accountingFeePush';
import { reapStalePendingTenants } from '../services/accounting/accountingTenantSelection';

export const ACCOUNTING_RECONCILE_QUEUE = 'accounting-reconcile';

/**
 * 15 minutes. Deliberately BELOW `COARSE_REPEAT_INTERVAL_MS` (1 h), so this
 * repeat needs no `scheduleRegistry` slot — `scheduleRegistry.contract.test.ts`
 * only asserts on coarse `every` values at or above that threshold (same
 * rationale as `fixWatchWorker.ts:40`).
 */
export const RECONCILE_SWEEP_INTERVAL_MS = 15 * 60 * 1000;

export interface ReconcileConnectionJobData {
  type: 'reconcile-connection';
  connectionId: string;
  partnerId: string;
  trigger: 'webhook' | 'sweep' | 'manual';
}

export interface ReconcileSweepJobData {
  type: 'sweep';
}

/** Xero W05 (refinement 5): a webhook burst coalesces into one delayed run. */
export interface ReconcileEnqueueOptions {
  /** Milliseconds before the job becomes runnable. Absent or 0 = run now (the pre-W05 add() options, byte-identical). */
  delayMs?: number;
}

export type AccountingReconcileJobData = ReconcileConnectionJobData | ReconcileSweepJobData;

export interface ReconcileRunSummary {
  applied: number;
  updated: number;
  replayed: number;
  reversed: number;
  skippedUnmapped: number;
  currencyMismatch: number;
  /**
   * QuickBooks took money against an invoice Breeze had already voided. Added
   * after the Task-4 brief was written (Task 3 introduced the outcome): CLEAN
   * for cursor purposes, exactly like `currencyMismatch`.
   */
  invoiceVoid: number;
  /**
   * The connection was re-authorised against a DIFFERENT QuickBooks realm while
   * this run was in flight, so the applier declined to write (finding C). CLEAN
   * for the run's error accounting — nothing failed, and the cursor is held by
   * the compare-and-set below, not by this counter.
   */
  realmChanged: number;
  failed: number;
  invoicesMarkedDeleted: number;
  // --- Phase D2 (payment push). Every one of these is CLEAN for the cursor:
  // each is a recorded, permanent decision the applier reached, not a step that
  // failed and could succeed on a re-read. ---
  /** Breeze-created Payments whose lost create response the echo recovered. */
  adopted: number;
  /** Breeze-origin payments QuickBooks edited. Recorded, not applied. */
  breezeOriginDiverged: number;
  /** Breeze-origin lines the pull deliberately left to the push/delete job. */
  skippedBreezeOrigin: number;
  /** QuickBooks-origin lines suppressed because `pull_payments` is off — a new
   *  import, an edit of one already imported, or a deletion. A run with a
   *  non-zero count also HOLDS the cursor, so the window stays replayable. */
  skippedPullDisabled: number;
  /** Breeze-created Payments somebody removed in QuickBooks. */
  breezeOriginRemovedRemotely: number;
  /** CDC "deleted" invoices that were Breeze's OWN void echoing back. */
  invoicesSelfVoided: number;
  cursorBefore: Date | null;
  cursorAfter: Date | null;
}

let accountingReconcileQueue: Queue<AccountingReconcileJobData> | null = null;

/** Get or create the accounting-reconcile queue. */
export function getAccountingReconcileQueue(): Queue<AccountingReconcileJobData> {
  if (!accountingReconcileQueue) {
    accountingReconcileQueue = new Queue<AccountingReconcileJobData>(
      ACCOUNTING_RECONCILE_QUEUE,
      { connection: getBullMQConnection() },
    );
  }
  return accountingReconcileQueue;
}

// ---------------------------------------------------------------------------
// Summary helpers
// ---------------------------------------------------------------------------

function emptySummary(cursorBefore: Date | null): ReconcileRunSummary {
  return {
    applied: 0,
    updated: 0,
    replayed: 0,
    reversed: 0,
    skippedUnmapped: 0,
    currencyMismatch: 0,
    invoiceVoid: 0,
    realmChanged: 0,
    failed: 0,
    invoicesMarkedDeleted: 0,
    adopted: 0,
    breezeOriginDiverged: 0,
    skippedBreezeOrigin: 0,
    skippedPullDisabled: 0,
    breezeOriginRemovedRemotely: 0,
    invoicesSelfVoided: 0,
    cursorBefore,
    cursorAfter: null,
  };
}

/**
 * Fold one applier outcome into the run summary. `failed` is a real arm, not a
 * default: a REVERSAL that reports `failed` (rather than throwing) must hold
 * the cursor exactly like a thrown apply does, and routing it through the same
 * counter is what makes that automatic.
 */
function tally(summary: ReconcileRunSummary, outcome: PaymentPullOutcome): void {
  switch (outcome) {
    case 'applied': summary.applied++; break;
    case 'updated': summary.updated++; break;
    case 'replayed': summary.replayed++; break;
    case 'reversed': summary.reversed++; break;
    case 'skipped_unmapped': summary.skippedUnmapped++; break;
    case 'currency_mismatch': summary.currencyMismatch++; break;
    case 'invoice_void': summary.invoiceVoid++; break;
    case 'realm_changed': summary.realmChanged++; break;
    case 'adopted': summary.adopted++; break;
    case 'breeze_origin_diverged': summary.breezeOriginDiverged++; break;
    case 'skipped_breeze_origin': summary.skippedBreezeOrigin++; break;
    case 'skipped_pull_disabled': summary.skippedPullDisabled++; break;
    case 'breeze_origin_removed_remotely': summary.breezeOriginRemovedRemotely++; break;
    case 'failed': summary.failed++; break;
  }
}

/**
 * Group a CDC window's payment lines by QuickBooks Payment id, PRESERVING the
 * order the provider emitted them in (a `Map` iterates in insertion order), so
 * the applier sequence stays deterministic and testable.
 */
function groupPaymentsById(
  lines: readonly ChangeSetPaymentLine[],
): Map<string, ChangeSetPaymentLine[]> {
  const grouped = new Map<string, ChangeSetPaymentLine[]>();
  for (const line of lines) {
    const existing = grouped.get(line.remotePaymentId);
    if (existing) existing.push(line);
    else grouped.set(line.remotePaymentId, [line]);
  }
  return grouped;
}

function logRunLine(data: ReconcileConnectionJobData, summary: ReconcileRunSummary, durationMs: number): void {
  console.log(
    '[AccountingReconcileWorker] run complete',
    `connectionId=${data.connectionId}`,
    `trigger=${data.trigger}`,
    `applied=${summary.applied}`,
    `updated=${summary.updated}`,
    `replayed=${summary.replayed}`,
    `reversed=${summary.reversed}`,
    `skippedUnmapped=${summary.skippedUnmapped}`,
    `currencyMismatch=${summary.currencyMismatch}`,
    `invoiceVoid=${summary.invoiceVoid}`,
    `realmChanged=${summary.realmChanged}`,
    `failed=${summary.failed}`,
    `invoicesMarkedDeleted=${summary.invoicesMarkedDeleted}`,
    `adopted=${summary.adopted}`,
    `breezeOriginDiverged=${summary.breezeOriginDiverged}`,
    `skippedBreezeOrigin=${summary.skippedBreezeOrigin}`,
    `skippedPullDisabled=${summary.skippedPullDisabled}`,
    `breezeOriginRemovedRemotely=${summary.breezeOriginRemovedRemotely}`,
    `invoicesSelfVoided=${summary.invoicesSelfVoided}`,
    `cursorBefore=${summary.cursorBefore?.toISOString() ?? 'null'}`,
    `cursorAfter=${summary.cursorAfter?.toISOString() ?? 'null'}`,
    `durationMs=${durationMs}`,
  );
}

/**
 * Why a `reconcile-connection` job is a no-op (issue #4543). Before this, the
 * conditions below collapsed into one silent `return null` — a switched-off
 * connection, a lost connection, a stale job target and a genuine
 * connectivity problem were indistinguishable from the outside.
 *
 *   - `missing`: the connection this job names no longer exists (Xero W01:
 *     loaded by id, so a disconnect or a provider switch lands here).
 *   - `connection_mismatch`: a connection exists, but it is not the row this
 *     job named (the partner reconnected under a new connection id between
 *     enqueue and processing — the job's target is simply stale).
 *   - `not_connected`: the connection exists and matches, but its `status`
 *     is not `connected` (e.g. `reauth_required`, `error`).
 *   - `both_switches_off`: the connection is live and matches, but the
 *     operator has switched BOTH `pull_payments` and `push_payments` off.
 *     Phase D2 (spec decision 6): pull-off/push-on is NOT a skip — the CDC
 *     pass still runs because it is what ADOPTS a Breeze-created Payment
 *     whose phase 2 never landed and what notices a Breeze-origin Payment
 *     deleted in QuickBooks. In that window it touches Breeze-origin rows
 *     ONLY: every QuickBooks-origin line — a new import, an edit of one
 *     already imported, or a deletion — is suppressed and counted as
 *     `skipped_pull_disabled` (review finding 2).
 *   - `capability_unavailable` (Xero W01, checked by the caller after these):
 *     the connection's provider has no payment pull.
 *   - `daily_budget_low` (Xero W05, webhook trigger only): the provider's
 *     daily call budget is under 20%. The sweep catches up once the budget
 *     recovers — it defers under the same rule (pass 1, above) — and a
 *     connection that owes an unresolved payment delete is never deferred,
 *     by either path.
 */
type ReconcileSkipReason =
  | 'missing' | 'connection_mismatch' | 'not_connected' | 'both_switches_off' | 'capability_unavailable'
  | 'daily_budget_low';

function classifyReconcileSkip(
  conn: Pick<AccountingConnection, 'id' | 'status' | 'pullPayments' | 'pushPayments'> | null,
  data: ReconcileConnectionJobData,
): ReconcileSkipReason | null {
  if (!conn) return 'missing';
  if (conn.id !== data.connectionId) return 'connection_mismatch';
  if (conn.status !== 'connected') return 'not_connected';
  if (!conn.pullPayments && !conn.pushPayments) return 'both_switches_off';
  return null;
}

/**
 * One structured line per short-circuit reason (issue #4543) — see
 * `classifyReconcileSkip`. On `connection_mismatch` also logs the LIVE
 * connection id that superseded the job's stale target (review finding:
 * without it, a debugger sees "this job's target is dead" but not what
 * replaced it, and has to go query the connection row separately).
 */
function logReconcileSkip(
  data: ReconcileConnectionJobData,
  reason: ReconcileSkipReason,
  conn: Pick<AccountingConnection, 'id'> | null,
): void {
  console.log(
    '[AccountingReconcileWorker] run skipped',
    `reason=${reason}`,
    `connectionId=${data.connectionId}`,
    `partnerId=${data.partnerId}`,
    `trigger=${data.trigger}`,
    ...(reason === 'connection_mismatch' && conn ? [`liveConnectionId=${conn.id}`] : []),
  );
}

// ---------------------------------------------------------------------------
// Job handlers (exported for direct unit testing)
// ---------------------------------------------------------------------------

/**
 * Reconcile ONE connection's CDC window.
 *
 * Returns `null` when the job is a no-op — see `classifyReconcileSkip` for the
 * five distinct reasons, each logged via `logReconcileSkip` (issue #4543). A
 * switched-off connection (BOTH direction switches off, Phase D2 spec
 * decision 6) short-circuits BEFORE `resolveConnectionAndToken`: that call is
 * itself a QuickBooks round trip plus a token write, and refreshing tokens for
 * a connection the operator has fully disabled is work nobody asked for.
 *
 * A throttled token refresh or change-window read (Xero W01) moves the job to
 * `delayed` at Retry-After without consuming an attempt (`ctx` carries the job
 * and its lock token). Nothing has been applied at that point, so the window
 * simply replays on the delayed run.
 */
export async function processReconcileConnectionJob(
  data: ReconcileConnectionJobData,
  ctx?: AccountingJobContext,
): Promise<ReconcileRunSummary | null> {
  const startedAt = Date.now();
  return runOutsideDbContext(async () => {
    const runInDbContext = <T>(fn: () => Promise<T>): Promise<T> =>
      withSystemDbAccessContext(fn, `accountingReconcile.${data.trigger}`);

    // Loaded BY ID (Xero W01): the job names its connection, so a row replaced
    // since enqueue is `missing` — never "whatever is connected now". Loading by
    // id makes `connection_mismatch` unreachable in practice; the branch stays
    // for the log shape.
    const conn = await runInDbContext(() => getConnectionById(db, data.connectionId, data.partnerId));
    const skipReason = classifyReconcileSkip(conn, data)
      // A provider with no payment pull (Xero until it ships one) is skipped
      // before any token work, like a switched-off connection.
      ?? (conn && !providerSupports(conn.provider, 'paymentPull') ? 'capability_unavailable' : null);
    if (skipReason) {
      logReconcileSkip(data, skipReason, conn);
      // `both_switches_off` is the one reason with no OTHER visible signal:
      // `status` already surfaces `not_connected`, and `missing` /
      // `connection_mismatch` name a job whose target isn't (or is no longer)
      // the live connection, so there is nothing safe to stamp. Reuses the
      // finding-H mechanism (`stampReconcileRunError`) — rendered on the
      // connected-state "Sync now" card in AccountingConnectionPanel.tsx.
      if (skipReason === 'both_switches_off' && conn) {
        await runInDbContext(() =>
          stampReconcileRunError(db, conn.id, data.partnerId, 'run skipped — disabled for this connection'),
        );
      }
      return null;
    }

    // Xero W05 (refinement 6): a webhook-triggered run is background work too.
    // The sweep defers at enqueue; this is the same rule for the doorbell, so a
    // signed-delivery storm cannot spend the tenant's daily budget. QuickBooks
    // declares no daily budget, so the ratio is null and this never fires.
    // Sync now ('manual') is interactive and never defers. But a Sync now that
    // arrives while a delayed webhook job is already queued under the same
    // jobId (see enqueueAccountingReconcile) joins that job instead of
    // starting a new one — that run still carries trigger 'webhook', so it can
    // defer on budget even though Sync now triggered it.
    if (data.trigger === 'webhook' && conn) {
      const budgetProvider = findAccountingProvider(conn.provider);
      if (
        budgetProvider
        && await shouldDeferBackgroundWork(conn.provider, budgetProvider.limits.rate, conn.id)
        // Quorum finding 3: a lost create whose Breeze payment was voided waits
        // (delete `awaiting_remote_ref`, 24 h grace) for THIS pull to adopt its
        // remote id. Deferring it for budget could outlast the grace window and
        // orphan the provider payment. Checked only after the budget says defer,
        // so QuickBooks (no daily budget) never reaches this query.
        && !(await runInDbContext(() => connectionOwesUnresolvedPaymentDelete(db, conn.id, data.partnerId)))
      ) {
        logReconcileSkip(data, 'daily_budget_low', conn);
        return null;
      }
    }

    let fresh: AccountingConnection;
    let changes: ChangeSet;
    try {
      const resolved = await resolveConnectionAndToken(data.partnerId, { connectionId: data.connectionId }, runInDbContext);
      fresh = resolved.conn;
      const provider = getAccountingProvider(fresh.provider);
      changes = await runOutsideDbContext(() => provider.reconcileChanges(resolved.liveConn, resolved.conn.cdcCursor));
    } catch (err) {
      const throttleMs = rateLimitRetryAfterMs(err);
      if (throttleMs !== null) return delayJobForRateLimit(ctx, err, throttleMs);
      throw err;
    }
    // The realm generation this ENTIRE run is staked on (finding C). Reconnecting
    // to a different QuickBooks company reuses this same connection row, so every
    // write below re-checks this value inside its own transaction and the final
    // cursor write is a compare-and-set on it.
    const expectedRealmFingerprint = fresh.realmIdFingerprint;

    const summary = emptySummary(fresh.cdcCursor);

    // Deletions BEFORE additions (decision 4): a delete-and-recreate inside one
    // CDC window must not resurrect-then-delete.
    for (const remoteInvoiceId of changes.deletedInvoices) {
      const outcome = await markInvoiceDeletedRemotely(fresh, remoteInvoiceId, runInDbContext, expectedRealmFingerprint);
      if (outcome === 'marked') summary.invoicesMarkedDeleted++;
      // Breeze's own void job voids the invoice in QuickBooks and CDC reports
      // that void as a deletion. Counted separately so a run line can never read
      // as "QuickBooks deleted N invoices" for work Breeze itself did.
      else if (outcome === 'invoice_void') summary.invoicesSelfVoided++;
    }
    for (const remotePaymentId of changes.deletedPayments) {
      for (const reversal of await reverseAccountingPayment(fresh, remotePaymentId, runInDbContext, expectedRealmFingerprint)) {
        tally(summary, reversal.outcome);
      }
    }
    // Additions are grouped BY PAYMENT (finding B), not applied as a flat line
    // list. A QuickBooks Payment can be edited to settle a different set of
    // invoices, and the edit emits the Payment — never a deletion — so the only
    // way to see a dropped allocation is to diff the payment's CURRENT line set
    // against the mapping rows Breeze already holds for it. That diff needs the
    // whole payment, which a per-line loop never has.
    for (const [remotePaymentId, lines] of groupPaymentsById(changes.payments)) {
      for (const line of lines) {
        try {
          tally(summary, (await applyAccountingPayment(fresh, line, runInDbContext, expectedRealmFingerprint)).outcome);
        } catch (err) {
          // Collected, not rethrown here: one poisonous payment must not skip
          // the rest of the window. The `failed` counter below turns the whole
          // run dirty, so the cursor stays put and the window replays intact.
          summary.failed++;
          console.error(
            '[AccountingReconcileWorker] payment apply failed',
            `connectionId=${fresh.id}`,
            `remotePaymentId=${line.remotePaymentId}`,
            err instanceof Error ? err.message : err,
          );
          captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
            service: 'accountingPaymentPull',
            accounting_connection_id: fresh.id,
            remote_entity_id: line.remotePaymentId,
          });
        }
      }

      // AFTER this payment's own lines: anything the payment used to settle and
      // no longer does. Runs even when a line above failed — the current line
      // set comes from QuickBooks, not from whether Breeze could apply it.
      for (const stale of await reverseStaleAllocations(
        fresh, remotePaymentId, lines.map((l) => l.remoteInvoiceId), runInDbContext, expectedRealmFingerprint,
      )) {
        tally(summary, stale.outcome);
      }
    }

    // A Payment that is ALIVE but settles nothing: QuickBooks voided it
    // (`TotalAmt` 0) or its Invoice links were all removed. It is the same
    // operation as the loop above with an EMPTY current line set — every
    // allocation Breeze holds for this Payment is stale — and deliberately NOT
    // `reverseAccountingPayment`: the Payment still exists, so a Breeze-origin
    // mapping must keep the remote id and SyncToken its own pending delete needs
    // (finding C1). A QuickBooks-origin mirror row is still removed, exactly as
    // Phase D removed it when the provider called this a deletion.
    for (const remotePaymentId of changes.unappliedPayments) {
      for (const stale of await reverseStaleAllocations(
        fresh, remotePaymentId, [], runInDbContext, expectedRealmFingerprint,
      )) {
        tally(summary, stale.outcome);
      }
    }

    // The run line is emitted by `finish()` below, AFTER the cursor CAS, so
    // `cursorAfter` reflects what was actually claimed (null on a throw or a
    // lost CAS). Logging it here printed `cursorAfter=null` on every run.
    const finish = (): void => logRunLine(data, summary, Date.now() - startedAt);

    // Surface the run's outcome ON THE CONNECTION (finding H). Without this a
    // failing run left nothing an operator could see: the job retried, gave up
    // inside BullMQ, `last_reconcile_at` quietly stopped advancing and the
    // integration panel still read "connected". Counts only — never a
    // QuickBooks response body (Phase C rule). Cleared on the next clean run,
    // and prefix-scoped so it can never wipe a reauth message.
    const label = accountingProviderDisplayName(fresh.provider);
    const runError = changes.overflowed
      ? reconcileWindowTruncatedMessage(label)
      : summary.failed > 0
        ? `${summary.failed} item(s) failed in the last reconcile run`
        : null;
    await runInDbContext(() => stampReconcileRunError(db, fresh.id, data.partnerId, runError));

    if (changes.overflowed) {
      // Finding A. The provider could not fully enumerate the window even after
      // re-reading the truncated entity through /query. Everything it DID
      // return has been applied above (those are real changes), but the cursor
      // must stay put: advancing it would skip whatever QuickBooks withheld,
      // and nothing ever re-reads a window the cursor has moved past.
      const err = new Error(reconcileWindowTruncatedError(fresh.id, label));
      console.error('[AccountingReconcileWorker] CDC window truncated', `connectionId=${fresh.id}`, `trigger=${data.trigger}`);
      captureException(err, undefined, {
        service: 'accountingReconcileWorker',
        accounting_connection_id: fresh.id,
        accounting_trigger: data.trigger,
      });
      finish();
      throw err;
    }

    if (summary.failed > 0) {
      // Leave the cursor exactly where it was and rethrow so BullMQ retries the
      // whole window. Advancing past a failed item loses it permanently.
      finish();
      throw new Error(`accounting reconcile for connection ${fresh.id} had ${summary.failed} failed item(s)`);
    }

    // PULL OFF: the cursor stays exactly where it was (review wave 2, finding 4).
    // This pass ran only because `push_payments` is on — it adopts, diverges and
    // notices removals for Breeze-origin rows — and it skipped every
    // QuickBooks-origin change as `skipped_pull_disabled`. Advancing past those
    // windows would make the suppression PERMANENT: turning `pull_payments` back
    // on would resume from a watermark that already stepped over everything it
    // never imported, and CDC has no way to ask for a window again.
    //
    // Re-processing the same window every sweep is the accepted cost, and it is
    // safe: the Breeze-origin lines this pass DOES act on are idempotent — an
    // adoption is guarded on `remote_entity_id IS NULL`, a replay is a no-op,
    // and a divergence marker rewrites the same text.
    if (!fresh.pullPayments) {
      console.log(
        '[AccountingReconcileWorker] cursor held — pull_payments is off, so this window stays replayable',
        `connectionId=${fresh.id}`, `partnerId=${data.partnerId}`, `trigger=${data.trigger}`,
        `skippedPullDisabled=${summary.skippedPullDisabled}`,
      );
      // Reported as unchanged rather than left null: the stored watermark really
      // is still `cursorBefore`, and null on the run line means "did not
      // advance for an unknown reason" (the realm-changed branch above).
      summary.cursorAfter = summary.cursorBefore;
      // The run still HAPPENED. `advanceReconcileCursor` is the only other
      // writer of `last_reconcile_at`, so returning here froze the integration
      // card's "Last reconciled" at the moment pull was switched off and made a
      // healthy connection read as permanently stalled (review wave 3, finding
      // D4). Stamped without the watermark, and best-effort: a freshness stamp
      // must never fail a run that did its work.
      try {
        await runInDbContext(() => stampReconcileRunAt(db, fresh.id, data.partnerId, new Date()));
      } catch (err) {
        console.warn(
          '[AccountingReconcileWorker] could not stamp last_reconcile_at on a cursor-held run',
          `connectionId=${fresh.id}`, err instanceof Error ? err.message : err,
        );
      }
      finish();
      return summary;
    }

    const advanced = await runInDbContext(() => advanceReconcileCursor(
      db, fresh.id, data.partnerId, expectedRealmFingerprint, changes.cursor, new Date(),
    ));
    if (!advanced) {
      // The connection was re-authorised against a different realm mid-run
      // (finding C). Not an error: the OAuth callback already wiped the
      // mappings and nulled this cursor, so claiming it here would hand the NEW
      // realm a watermark taken from the OLD realm's change stream and skip its
      // first window. Log and let the next sweep start the new realm cleanly.
      console.warn(
        '[AccountingReconcileWorker] cursor CAS lost — realm changed during the run',
        `connectionId=${fresh.id}`, `trigger=${data.trigger}`,
      );
      captureException(
        new Error(`accounting reconcile cursor CAS lost for connection ${fresh.id} (realm changed mid-run)`),
        undefined,
        { service: 'accountingReconcileWorker', accounting_connection_id: fresh.id, accounting_trigger: data.trigger },
      );
      finish();
      return summary;
    }
    summary.cursorAfter = changes.cursor;
    finish();
    return summary;
  });
}

/**
 * The 15-minute fan-out, in two passes.
 *
 * Pass 1 enqueues one `reconcile-connection` job per connection with either
 * direction switched on. Pass 2 is the OUTBOX BACKSTOP (spec decision 1): every
 * `accounting_entity_mappings` row that still owes QuickBooks a push or a delete,
 * whose lease has expired (PAYMENT_CLAIM_LEASE_MS) and whose last update is
 * older than PAYMENT_SWEEP_MIN_AGE_MS — the grace window that keeps the sweep
 * from racing the enqueue the caller just made — is re-enqueued on the
 * accounting-sync queue. That is what makes a lost
 * enqueue — Redis down, the process dying between COMMIT and `add()`, BullMQ
 * exhausting its attempts — recover with no operator action.
 *
 * Pass 2 is deliberately NOT gated on any connection switch: a delete must
 * propagate even for a connection whose push is switched off, because Breeze
 * created that Payment in QuickBooks and owns its removal.
 *
 * Both passes read inside ONE short system context each, CLOSED before any Redis
 * work — an `add()` that blocks on a slow Redis must never hold a pooled
 * Postgres connection.
 */
export async function processReconcileSweep(): Promise<{
  enqueued: number; failed: number; deferred: number; pendingOpsEnqueued: number; pendingOpsFailed: number;
  pendingTenantsReaped: number; pendingTenantsKept: number;
}> {
  return runOutsideDbContext(async () => {
    // Each pass's DB read is its OWN try/catch: a failure reading the
    // connection list must not suppress the pending-op pass (a payment delete
    // owed by a connection that is otherwise fine must still go out), and the
    // reverse — a failure reading owed payment mappings must not suppress the
    // CDC fan-out. Both passes always get their chance; the job rethrows at
    // the very end if either read failed, so BullMQ retries the whole sweep.
    let connections: Awaited<ReturnType<typeof listReconcilableConnections>> = [];
    let connectionsReadFailed = false;
    try {
      connections = (await withSystemDbAccessContext(
        () => listReconcilableConnections(db),
        'accountingReconcile.sweep.list',
      )).filter((c) => providerSupports(c.provider, 'paymentPull'));
    } catch (err) {
      connectionsReadFailed = true;
      console.error(
        '[AccountingReconcileWorker] sweep pass 1 (list reconcilable connections) failed',
        err instanceof Error ? err.message : err,
      );
      captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
        service: 'accountingReconcileWorker', accounting_reconcile_phase: 'sweep.list',
      });
    }

    let enqueued = 0;
    let failed = 0;
    // Pass 1 only (Xero W01): a connection that has nearly spent its provider's
    // DAILY budget waits for a later sweep, so background reads never starve
    // interactive calls. QuickBooks declares no daily budget and never defers.
    // Pass 2 below is never deferred — an owed delete must still go out.
    let deferred = 0;
    for (const connection of connections) {
      const provider = findAccountingProvider(connection.provider);
      if (provider && await shouldDeferBackgroundWork(connection.provider, provider.limits.rate, connection.id)) {
        // The owed-delete check is its own try/catch (review finding A): a DB
        // error reading ONE connection must not throw out of the sweep loop —
        // the remaining connections still need their chance to enqueue or
        // defer, and passes 2/3 below still need to run this tick. On error we
        // treat the connection as OWING (never deferred, falls through to
        // enqueue): an extra pull only costs budget, while a wrongly deferred
        // pull can orphan a Xero payment past the 24 h delete grace.
        let owesDelete = true;
        try {
          owesDelete = await withSystemDbAccessContext(
            () => connectionOwesUnresolvedPaymentDelete(db, connection.id, connection.partnerId),
            'accountingReconcile.sweep.owedDelete',
          );
        } catch (err) {
          console.error(
            '[AccountingReconcileWorker] sweep pass 1 owed-delete check failed',
            err instanceof Error ? err.message : err,
          );
          captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
            service: 'accountingReconcileWorker', accounting_reconcile_phase: 'sweep.owedDelete',
          });
        }
        if (!owesDelete) {
          deferred++;
          continue;
        }
      }
      if (await enqueueAccountingReconcile(connection.id, connection.partnerId, 'sweep')) enqueued++;
      else failed++;
    }

    let owed: Awaited<ReturnType<typeof listOwedPaymentMappings>> = [];
    let owedReadFailed = false;
    try {
      // Capability gate (Xero W01, "producers don't enqueue"): an owed row whose
      // OWN connection's provider cannot push payments is skipped. Resolved in
      // the same short context as the read; a row whose mapping vanished in
      // between keeps today's behaviour (enqueued; the job finds nothing owed).
      owed = await withSystemDbAccessContext(async () => {
        const rows = await listOwedPaymentMappings(db, new Date());
        if (rows.length === 0) return rows;
        const providers = await getConnectionProvidersForMappings(db, rows.map((r) => r.id));
        return rows.filter((r) => {
          const provider = providers.get(r.id);
          return provider === undefined || providerSupports(provider, 'paymentPush');
        });
      }, 'accountingReconcile.sweep.pendingOps');
    } catch (err) {
      owedReadFailed = true;
      console.error(
        '[AccountingReconcileWorker] sweep pass 2 (list owed payment mappings) failed',
        err instanceof Error ? err.message : err,
      );
      captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
        service: 'accountingReconcileWorker', accounting_reconcile_phase: 'sweep.pendingOps',
      });
    }

    let pendingOpsEnqueued = 0;
    let pendingOpsFailed = 0;
    for (const row of owed) {
      const accepted = row.pendingOp === 'push'
        ? await enqueueAccountingPaymentPush(row.id, row.partnerId)
        : await enqueueAccountingPaymentDelete(row.id, row.partnerId);
      if (accepted) pendingOpsEnqueued++;
      else pendingOpsFailed++;
    }

    // Pass 2b (#15344): invoice pushes and voids that are still owed. Its own
    // try, like the passes around it; a failure is thrown at the end so that
    // BullMQ repeats the sweep.
    let owedInvoices = { enqueued: 0, failed: 0, gaveUp: 0 };
    let owedInvoicesFailed = false;
    try {
      owedInvoices = await sweepOwedInvoiceWork();
    } catch (err) {
      owedInvoicesFailed = true;
      console.error('[AccountingReconcileWorker] sweep pass 2b (owed invoices) failed', err instanceof Error ? err.message : err);
      captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
        service: 'accountingReconcileWorker', accounting_reconcile_phase: 'sweep.owedInvoices',
      });
    }

    // Pass 3 (Xero W02): reap pending_tenant rows older than 1 hour. They hold the
    // partner's one-connection slot (a half-finished Xero connect blocks a
    // QuickBooks connect), so they must not live forever. Best-effort: a failure
    // here is logged and never fails or retries the sweep — the next tick retries.
    // A stale row that still owes payment deletes is KEPT, not reaped (#7289):
    // `pendingTenantsKept` counts those; each was warned + captured by the reaper.
    let pendingTenantsReaped = 0;
    let pendingTenantsKept = 0;
    try {
      const reap = await reapStalePendingTenants();
      pendingTenantsReaped = reap.reaped;
      pendingTenantsKept = reap.kept;
    } catch (err) {
      console.error(
        '[AccountingReconcileWorker] sweep pass 3 (reap pending tenants) failed',
        err instanceof Error ? err.message : err,
      );
      captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
        service: 'accountingReconcileWorker', accounting_reconcile_phase: 'sweep.reapPendingTenants',
      });
    }

    const feeResult = await drainAccountingFees();
    console.info('[AccountingReconcileWorker] processing fee sync', feeResult);

    console.log(
      '[AccountingReconcileWorker] sweep complete',
      `connections=${connections.length}`, `enqueued=${enqueued}`, `failed=${failed}`, `deferred=${deferred}`,
      `pendingOps=${owed.length}`, `pendingOpsEnqueued=${pendingOpsEnqueued}`, `pendingOpsFailed=${pendingOpsFailed}`,
      `pendingTenantsReaped=${pendingTenantsReaped}`, `pendingTenantsKept=${pendingTenantsKept}`,
      `owedInvoicesEnqueued=${owedInvoices.enqueued}`, `owedInvoicesFailed=${owedInvoices.failed}`, `owedInvoicesGivenUp=${owedInvoices.gaveUp}`,
    );

    if (connectionsReadFailed || owedReadFailed || owedInvoicesFailed) {
      // Both passes above already ran with whatever they had (empty on a
      // failed read) — this throw only decides whether BullMQ retries the
      // sweep, it does not gate either pass's work.
      throw new Error(
        `accounting reconcile sweep had a failed DB read (connectionsReadFailed=${connectionsReadFailed}, `
        + `owedReadFailed=${owedReadFailed}, owedInvoicesFailed=${owedInvoicesFailed})`,
      );
    }

    return { enqueued, failed, deferred, pendingOpsEnqueued, pendingOpsFailed, pendingTenantsReaped, pendingTenantsKept };
  });
}

/** Create the accounting-reconcile worker. */
export function createAccountingReconcileWorker(): Worker<AccountingReconcileJobData> {
  return new Worker<AccountingReconcileJobData>(
    ACCOUNTING_RECONCILE_QUEUE,
    // The lock token is what lets a throttled job move itself to `delayed`.
    async (job: Job<AccountingReconcileJobData>, token?: string) => {
      switch (job.data.type) {
        case 'sweep':
          return processReconcileSweep();
        case 'reconcile-connection':
          return processReconcileConnectionJob(job.data, { job, token });
        default:
          throw new Error(`Unknown accounting reconcile job type: ${(job.data as { type: string }).type}`);
      }
    },
    {
      connection: getBullMQConnection(),
      concurrency: 2,
    },
  );
}

// ---------------------------------------------------------------------------
// Enqueue helper
// ---------------------------------------------------------------------------

/**
 * `removeOnComplete`/`removeOnFail` are `true` (drop the record immediately),
 * NOT a retained count — the Phase C lesson. The jobId is deterministic per
 * connection, and BullMQ SILENTLY drops an `add()` whose jobId still sits in
 * the retained completed/failed sets, so retaining records would make the very
 * next sweep tick (or a "Sync now" after fixing a mapping) a no-op that the
 * route still reported as queued. Dedup of a job that is genuinely IN FLIGHT
 * is unaffected — that lives in wait/active, not in the retained sets — which
 * is exactly the dedup this queue wants: two concurrent runs for one
 * connection would race on the same cursor.
 *
 * No colons in the jobId (global constraint).
 */
const ENQUEUE_OPTS = {
  attempts: 5,
  backoff: { type: 'exponential' as const, delay: 5000 },
  removeOnComplete: true,
  removeOnFail: true,
};

/**
 * Enqueue a CDC reconcile for one connection.
 *
 * Returns whether the queue ACCEPTED the job, honestly: the webhook route and
 * the "Sync now" route both report it, and counting a swallowed Redis failure
 * as "queued" would tell the operator work was scheduled when nothing had been.
 */
export async function enqueueAccountingReconcile(
  connectionId: string,
  partnerId: string,
  trigger: ReconcileConnectionJobData['trigger'],
  opts?: ReconcileEnqueueOptions,
): Promise<boolean> {
  try {
    const jobId = `accounting-reconcile-${connectionId}`;
    // A delayed job still holds its jobId, so every enqueue for this connection
    // during the delay (another webhook, a sweep tick, Sync now) is dropped by
    // BullMQ (Xero W05 refinement 5). The run starts `delayMs` after the FIRST
    // enqueue — a fixed window; later events do not extend it. Enqueues while
    // that job is active are dropped too; the next sweep or event picks up
    // anything later.
    const jobOpts = opts?.delayMs && opts.delayMs > 0
      ? { jobId, ...ENQUEUE_OPTS, delay: opts.delayMs }
      : { jobId, ...ENQUEUE_OPTS };
    await getAccountingReconcileQueue().add(
      'reconcile-connection',
      { type: 'reconcile-connection', connectionId, partnerId, trigger },
      jobOpts,
    );
    return true;
  } catch (err) {
    console.error(
      '[AccountingReconcileWorker] failed to enqueue reconcile-connection',
      `connectionId=${connectionId}`,
      `trigger=${trigger}`,
      err instanceof Error ? err.message : err,
    );
    captureException(err instanceof Error ? err : new Error(String(err)));
    return false;
  }
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

let accountingReconcileWorker: Worker<AccountingReconcileJobData> | null = null;

/**
 * Remove-then-add, mirroring `huntressSync.ts`'s `scheduleRepeatSyncAll`.
 * BullMQ keys a repeatable on its options, so a changed interval would
 * otherwise leave the OLD schedule running alongside the new one forever.
 */
async function scheduleRepeatSweep(): Promise<void> {
  const queue = getAccountingReconcileQueue();
  const repeatables = await queue.getRepeatableJobs();
  for (const repeatable of repeatables) {
    if (repeatable.name === 'sweep') {
      await queue.removeRepeatableByKey(repeatable.key);
    }
  }

  await queue.add(
    'sweep',
    { type: 'sweep' },
    {
      repeat: { every: RECONCILE_SWEEP_INTERVAL_MS },
      removeOnComplete: { count: 10 },
      removeOnFail: { count: 30 },
    },
  );
}

/**
 * Initialize the accounting-reconcile worker and register the 15-minute sweep.
 *
 * Also runs the idempotent realm-fingerprint backfill (plan decision 8) — the
 * webhook route resolves a realm to a connection by fingerprint, so a
 * connection whose fingerprint was never computed is invisible to webhooks
 * until it is. It is deliberately NON-FATAL: a backfill problem reports to
 * Sentry and boot continues, because a worker that refuses to start would also
 * stop the sweep that is the webhook path's backstop.
 */
export async function initializeAccountingReconcileWorkers(): Promise<void> {
  try {
    accountingReconcileWorker = createAccountingReconcileWorker();
    attachWorkerObservability(accountingReconcileWorker, 'accountingReconcileWorker');

    accountingReconcileWorker.on('error', (error) => {
      console.error('[AccountingReconcileWorker] Worker error:', error);
    });
    accountingReconcileWorker.on('failed', (job, error) => {
      console.error(`[AccountingReconcileWorker] Job ${job?.id} failed:`, error);
    });

    try {
      const backfill = await backfillRealmFingerprints();
      console.log(
        '[AccountingReconcileWorker] realm fingerprint backfill',
        `scanned=${backfill.scanned}`,
        `updated=${backfill.updated}`,
        `skipped=${backfill.skipped}`,
      );
    } catch (error) {
      console.error('[AccountingReconcileWorker] realm fingerprint backfill failed (continuing):', error);
      captureException(error instanceof Error ? error : new Error(String(error)));
    }

    await scheduleRepeatSweep();

    console.log('[AccountingReconcileWorker] Accounting reconcile worker initialized');
  } catch (error) {
    console.error('[AccountingReconcileWorker] Failed to initialize:', error);
    throw error;
  }
}

/** Shutdown the accounting-reconcile worker + queue gracefully. */
export async function shutdownAccountingReconcileWorkers(): Promise<void> {
  if (accountingReconcileWorker) {
    await accountingReconcileWorker.close();
    accountingReconcileWorker = null;
  }
  if (accountingReconcileQueue) {
    await accountingReconcileQueue.close();
    accountingReconcileQueue = null;
  }
  console.log('[AccountingReconcileWorker] Accounting reconcile worker shut down');
}
