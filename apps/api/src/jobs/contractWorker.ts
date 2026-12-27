/**
 * Contract Worker
 *
 * BullMQ worker for the daily billing sweep: finds active contracts whose
 * next_billing_at is <= today and whose billing day has begun for the partner
 * (a second run bills those the first one held back), calls generateDueInvoice for each, and counts
 * billed vs. failed. One contract failure never aborts the rest.
 *
 * Mirrors invoiceWorker.ts (queue, repeatable cron, init/shutdown, error
 * handling). Note: unlike invoiceWorker (which calls a self-wrapping service),
 * this worker supplies the system db access context itself per call —
 * generateDueInvoice does NOT self-wrap.
 */

import { Queue, Worker } from 'bullmq';
import { and, eq, inArray, isNotNull, lt, lte, notExists, notInArray, or, sql } from 'drizzle-orm';
import { getBullMQConnection } from '../services/redis';
import { captureException } from '../services/sentry';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { contractBillingPeriods, contracts } from '../db/schema';
import { generateDueInvoice } from '../services/contractService';
import { runHourBlockCloseOutSweep } from '../services/contractHourBlockClose';
import { runHourBlockAlertSweep } from '../services/contractHourBlockAlerts';
import { buildAutomationEligibleOrgPredicate } from '../services/tenantStatus';
import { billingEnabledOrgPredicate, isBillingDisabledError } from '../services/billingEnabled';
import { runContractRenewalSweep } from '../services/contractRenewal';
import { issueInvoice } from '../services/invoiceService';
import { sendInvoiceEmail } from '../services/invoicePdf';
import { partnersBehindUtcDay } from '../services/partnerCalendarDay';
import { dailySlotOn, jobSchedule } from './scheduleRegistry';
import { attachWorkerObservability } from './workerObservability';

const CONTRACT_QUEUE = 'contract-jobs';
// Daily, before the invoice overdue sweep in the same hour lane.
const BILLING_SWEEP_CRON = jobSchedule('contract-billing-sweep');
// Second run, once the day has begun in every time zone.
const HELD_BACK_BILLING_CRON = jobSchedule('contract-billing-held-back');

let contractQueue: Queue | null = null;
let contractWorker: Worker | null = null;

/** Get or create the contract-jobs queue. */
export function getContractQueue(): Queue {
  if (!contractQueue) {
    contractQueue = new Queue(CONTRACT_QUEUE, { connection: getBullMQConnection() });
  }
  return contractQueue;
}

/**
 * Which due contracts a run takes, read in the caller's system context.
 *
 * First run: next_billing_at before the UTC day, or on it when the partner's
 * own day has begun. An invoice issued on the evening before would carry the
 * wrong day, and with terms of 0 be overdue an hour later.
 *
 * Second run (`heldBackOnly`): exactly what the first run held back. It leaves
 * out contracts the first run already tried, so a failure is reported once, and
 * contracts that had a period billed today, so one that is behind still bills
 * one period a day. Null = nothing to do.
 */
async function billingDayPredicate(asOf: Date, today: string, heldBackOnly: boolean) {
  const behind = await partnersBehindUtcDay(asOf);
  if (!heldBackOnly) {
    return behind.length
      ? or(lt(contracts.nextBillingAt, today), notInArray(contracts.partnerId, behind))
      : undefined;
  }
  const heldBack = (await partnersBehindUtcDay(dailySlotOn('contract-billing-sweep', asOf)))
    .filter((partnerId) => !behind.includes(partnerId));
  if (heldBack.length === 0) return null;
  return and(
    eq(contracts.nextBillingAt, today),
    inArray(contracts.partnerId, heldBack),
    // generated_at is a naive timestamp written in the session's zone.
    notExists(db.select({ one: sql`1` }).from(contractBillingPeriods).where(and(
      eq(contractBillingPeriods.contractId, contracts.id),
      sql`(${contractBillingPeriods.generatedAt} AT TIME ZONE current_setting('TimeZone')) >= ${`${today}T00:00:00Z`}::timestamptz`,
    ))),
  );
}

/**
 * Bill every active contract whose next_billing_at <= asOf and whose billing
 * day has begun for the partner; `heldBackOnly` is the second daily run.
 * Each contract is independent — one failure does not abort the rest.
 */
export async function runContractBillingSweep(
  asOf: Date = new Date(),
  { heldBackOnly = false }: { heldBackOnly?: boolean } = {},
): Promise<{ billed: number; failed: number; deferred: number }> {
  const today = asOf.toISOString().slice(0, 10);

  const due = await runOutsideDbContext(() =>
    withSystemDbAccessContext(async () => {
      const billingDay = await billingDayPredicate(asOf, today, heldBackOnly);
      if (billingDay === null) return [];
      return db.select({ id: contracts.id, orgId: contracts.orgId }).from(contracts).where(
        and(
          eq(contracts.status, 'active' as never),
          isNotNull(contracts.nextBillingAt),
          lte(contracts.nextBillingAt, today),
          billingDay,
          // Org-lifecycle Wave 4: same gate as the renewal/overdue sweeps —
          // an archived tenant must not keep generating (and auto-issuing +
          // emailing) invoices from inside its purge countdown. Structurally
          // identical to runContractRenewalSweep, so it is fixed with it.
          buildAutomationEligibleOrgPredicate(contracts.orgId),
          // BRZ-8807: a partner with billing off moves no new money — never
          // select (and never fail + Sentry daily on) its contracts.
          billingEnabledOrgPredicate(contracts.orgId)
        )
      );
    })
  );

  let billed = 0;
  let failed = 0;
  let deferred = 0;

  for (const row of due) {
    let res;
    try {
      res = await runOutsideDbContext(() =>
        withSystemDbAccessContext(() => generateDueInvoice(row.id, asOf))
      );
      if (res.generated) billed++;
      // #9243: the renewal sweep ran just before this and did not renew an
      // auto-renew contract whose term has ended. Billing defers it, so it is
      // neither billed nor expired, but it stays deferred until a sweep renews it.
      // That is a real anomaly: count it and report it.
      if (res.skipped === 'renewal_pending') {
        deferred++;
        console.error('[contract-billing] renewal pending after the renewal sweep: contractId=%s orgId=%s — not billed, not expired', row.id, row.orgId);
        captureException(new Error(`contract ${row.id} billing deferred: auto-renew term ended but the renewal sweep did not extend it`));
      }
      // #9509: the sweep only picks contracts whose pointer is due, so a lost
      // ledger claim means the pointer sat on a period that was already billed.
      // generateDueInvoice moved it on (the next run bills), but the invariant
      // broke, so report it rather than leave it to a stdout warning.
      if (res.skipped === 'already_billed') {
        console.error('[contract-billing] already billed: due contract pointed at a claimed period; pointer moved on: contractId=%s orgId=%s', row.id, row.orgId);
        captureException(new Error(`contract ${row.id} billing pointer was on an already-claimed period (moved past it)`));
      }
      // Wave 3 (#3775): a catalog line billed at the contract snapshot because
      // the price book has no row in the contract's currency is never silent —
      // one structured warning per gap so ops can fill the book.
      for (const gap of res.priceBookGaps) {
        console.warn(
          '[contract-billing] price-book gap: contract %s line %s item %s has no %s price — billed at the contract snapshot',
          row.id, gap.contractLineId, gap.catalogItemId, gap.currencyCode
        );
      }
      // #3205: a role-billed contract with devices no line covers (unclassified
      // 'unknown' devices, or roles with no line) still bills — but never silently.
      if (res.uncoveredDevices && res.uncoveredDevices.total > 0) {
        console.warn(
          '[contract-billing] uncovered devices: contract %s has %d billable device(s) no line bills — %s',
          row.id, res.uncoveredDevices.total, JSON.stringify(res.uncoveredDevices.byRole)
        );
      }
      // #3205 W04 (#4607): overage the operator chose NOT to auto-bill. Never
      // silent — the money is on the table and only a human can decide to raise
      // the allowance or add a line. BILLED overage gets no warning: it is on
      // the invoice, so it is not silence.
      for (const o of res.overages) {
        if (o.mode !== 'flag') continue;
        console.warn(
          '[contract-billing] flagged overage: contractId=%s orgId=%s lineId=%s counted=%d included=%d overage=%d overageMode=%s',
          row.id, row.orgId, o.contractLineId, o.counted, o.included, o.overage, o.mode
        );
      }
      // #8181: block-hour closes. A capped backlog closes over later runs; hours
      // absorbed from entries stamped in another currency are a Decision 8 flag.
      if (res.hourBlockCloseTruncated) {
        console.warn('[contract-billing] block-hours close backlog capped; remaining periods close on later runs: contractId=%s', row.id);
      }
      for (const hb of res.hourBlockCloses) {
        if (hb.foreignCurrencyHours <= 0) continue;
        console.warn(
          '[contract-billing] block hours absorbed foreign-currency entries: contractId=%s lineId=%s period=%s foreignHours=%d',
          row.id, hb.contractLineId, hb.periodStart, hb.foreignCurrencyHours
        );
      }
    } catch (err) {
      // Flag flipped off after the selection: not a failure, the rollback already
      // left the contract untouched and it is simply not selected from now on.
      if (isBillingDisabledError(err)) continue;
      failed++;
      console.error('[ContractWorker] generation failed', `contractId=${row.id}`, err instanceof Error ? err.message : err);
      captureException(err instanceof Error ? err : new Error(String(err)));
      continue;
    }

    // Post-commit, best-effort auto-issue + email. The billing transaction has
    // already committed (invoice drafted + period claimed + pointer advanced), so a
    // failure here must NOT abort the sweep or count as a billing failure — the
    // invoice is at worst left as a correctly-claimed draft, never re-billed.
    // issueInvoice begins with a read (getOwnedInvoiceOr404) that requires an ambient
    // db context — without one it connects as breeze_app with no GUC and the RLS
    // policy returns false, making the invoice invisible. Wrap in a fresh system
    // context (outside the already-committed billing txn) so reads resolve correctly.
    if (res.generated && res.autoIssue && res.invoiceId && res.actor) {
      try {
        await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
          await issueInvoice(res.invoiceId!, res.actor!);
          await sendInvoiceEmail(res.invoiceId!, res.actor!);
        }));
      } catch (err) {
        // Billing switched off between the commit and the issue: the draft stays a draft.
        if (isBillingDisabledError(err)) continue;
        console.error('[ContractWorker] post-commit issue/send failed', `contractId=${row.id}`, `invoiceId=${res.invoiceId}`, err instanceof Error ? err.message : err);
        captureException(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  return { billed, failed, deferred };
}

/** Renewal, before either billing run and with the same asOf. */
async function renewBeforeBilling(asOf: Date): Promise<void> {
  // Same asOf as billing: renewal and billing must agree on what "today" is (#9243).
  // A renewal failure must not stop billing. Billing defers an un-renewed
  // auto-renew contract and never expires it, so continuing is safe. Every
  // deferral is then counted and reported by the billing sweep.
  try {
    await runOutsideDbContext(() => withSystemDbAccessContext(() => runContractRenewalSweep(asOf)));
  } catch (err) {
    console.error('[ContractWorker] renewal sweep failed; billing continues and defers un-renewed auto-renew contracts', err instanceof Error ? err.message : err);
    captureException(err instanceof Error ? err : new Error(String(err)));
  }
}

/**
 * The daily billing-sweep job, in order: renewal → billing → block-hours close-out → threshold alerts.
 * Renewal MUST run before billing so an auto-renew contract whose term ends today
 * is extended before generateDueInvoice bills the period starting on end_date
 * (#9243). Billing defers rather than expires an auto-renew contract it meets
 * un-renewed. The close-out runs
 * AFTER billing so a contract the billing run just expired or cancelled has its
 * block line retired before the sweep looks for the periods it left behind.
 */
export async function runBillingSweepJob(asOf: Date = new Date()): Promise<{ billed: number; failed: number; deferred: number }> {
  await renewBeforeBilling(asOf);
  const billing = await runContractBillingSweep(asOf);
  // Self-wrapping: one system transaction per contract, failures captured per contract.
  const hb = await runHourBlockCloseOutSweep(asOf);
  if (hb.closes > 0 || hb.errors > 0) {
    console.info('[contract-billing] block-hours close-out: contracts=%d closes=%d errors=%d', hb.contracts, hb.closes, hb.errors);
  }
  // Threshold alerts run LAST: they read the open period's carried-in balance,
  // which only exists once billing and close-out have closed the period that
  // just ended. Own per-line system contexts; a failure is reported but must
  // never fail the job or the billing result.
  try {
    await runHourBlockAlertSweep(asOf);
  } catch (err) {
    console.error('[ContractWorker] hour-block alert sweep failed', err instanceof Error ? err.message : err);
    captureException(err instanceof Error ? err : new Error(String(err)));
  }
  return billing;
}

/**
 * The second daily run: renewal, then the contracts the first run held back.
 * Renewal is a no-op for a term the first run already extended (its notices are
 * claimed once per term end); it matters when the first run did not happen.
 * The block-hours close-out and the threshold alerts stay with the first run:
 * they would report the same failing contract twice a day. A period this run
 * leaves to the close-out closes the next morning.
 */
export async function runHeldBackBillingJob(asOf: Date = new Date()): Promise<{ billed: number; failed: number; deferred: number }> {
  await renewBeforeBilling(asOf);
  return runContractBillingSweep(asOf, { heldBackOnly: true });
}

/** Create the contract BullMQ worker. */
export function createContractWorker(): Worker {
  return new Worker(
    CONTRACT_QUEUE,
    async (job) => {
      if (job.name === 'billing-sweep') return runBillingSweepJob();
      if (job.name === 'billing-held-back') return runHeldBackBillingJob();
      throw new Error(`Unknown contract job: ${job.name}`);
    },
    { connection: getBullMQConnection(), concurrency: 1 }
  );
}

/** Schedule both daily billing runs, clearing any existing repeatables first. */
export async function scheduleContractJobs(): Promise<void> {
  const queue = getContractQueue();

  const existing = await queue.getRepeatableJobs();
  for (const job of existing) {
    await queue.removeRepeatableByKey(job.key);
  }

  await queue.add(
    'billing-sweep',
    { type: 'billing-sweep' },
    {
      repeat: { pattern: BILLING_SWEEP_CRON },
      removeOnComplete: { count: 10 },
      removeOnFail: { count: 50 },
    }
  );
  await queue.add(
    'billing-held-back',
    { type: 'billing-held-back' },
    {
      repeat: { pattern: HELD_BACK_BILLING_CRON },
      removeOnComplete: { count: 10 },
      removeOnFail: { count: 50 },
    }
  );

  console.log('[ContractWorker] Scheduled daily billing sweeps');
}

/** Initialize the contract worker + schedule repeatables. Call during app startup. */
export async function initializeContractWorkers(): Promise<void> {
  try {
    contractWorker = createContractWorker();
  attachWorkerObservability(contractWorker, 'contractWorker');

    contractWorker.on('error', (error) => {
      console.error('[ContractWorker] Worker error:', error);
      captureException(error);
    });
    contractWorker.on('failed', (job, error) => {
      console.error(`[ContractWorker] Job ${job?.id} failed:`, error);
      captureException(error);
    });

    await scheduleContractJobs();

    console.log('[ContractWorker] Contract workers initialized');
  } catch (error) {
    console.error('[ContractWorker] Failed to initialize:', error);
    throw error;
  }
}

/** Shutdown the contract worker + queue gracefully. */
export async function shutdownContractWorkers(): Promise<void> {
  if (contractWorker) {
    await contractWorker.close();
    contractWorker = null;
  }
  if (contractQueue) {
    await contractQueue.close();
    contractQueue = null;
  }
  console.log('[ContractWorker] Contract workers shut down');
}
