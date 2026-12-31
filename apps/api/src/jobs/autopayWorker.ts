import { sweepOrphanAutopayNotices } from '../services/autopay/scheduler';
import { runAutopayCollection } from '../services/autopay/collectionEngine';
import { reconcilePendingControls } from '../services/autopay/collectionControl';
import { captureException } from '../services/sentry';
import { Queue, Worker, type Job } from 'bullmq';
import { getBullMQConnection } from '../services/redis';
import { registerAutopayNoticeHandlers } from '../services/autopay/chargingNotice';
import { dispatchPendingBillingNotices } from '../services/autopay/noticeOutbox';
import { drainAutopayMethodDetaches } from '../services/autopay/merge';
import { checkExpiringAutopayCards } from '../services/autopay/cardExpiryCheck';
import { runInvoiceReminderSweep } from '../services/autopay/reminderSweep';
import { drainContractAutoIssues } from '../services/contractAutoIssue';
import { jobSchedule } from './scheduleRegistry';
import { attachWorkerObservability } from './workerObservability';

const COLLECTION_CRON = jobSchedule('autopay-collection-run');

interface ReminderSweepJobData { type: 'reminder-sweep' }

export type AutopayJobData = ReminderSweepJobData | { type: 'collection-run' } | { type: 'control-reconcile' } | { type: 'notice-dispatch' } | { type: 'card-expiry-check' };
let queue: Queue<AutopayJobData> | null = null;
let worker: Worker<AutopayJobData> | null = null;
let noticeHandlersRegistered = false;

export async function processNoticeDispatch(): Promise<{ sent: number; failed: number }> {
  let result: { sent: number; failed: number } | undefined;
  let dispatchError: unknown;
  try {
    result = await dispatchPendingBillingNotices();
    await sweepOrphanAutopayNotices();
    if (result.failed) console.error('[autopayWorker] notice dispatch failures', result);
  } catch (error) {
    dispatchError = error;
    console.error('[autopayWorker] dispatch failed', { phase: 'dispatch', error });
    captureException(error, undefined, { service: 'autopayWorker', autopay_phase: 'dispatch' });
  }
  // Merge only queues removed methods. Worker ticks own all network drains.
  try { await drainAutopayMethodDetaches(); }
  catch (error) {
    console.error('[autopayWorker] detach drain failed', { phase: 'detach' });
    captureException(error, undefined, { service: 'autopayWorker', autopay_phase: 'detach' });
  }
  // Contract invoices whose first try at issue and mail did not finish. In this
  // tick, not in the daily billing sweep: an invoice should not wait a day. After
  // the notices, because an issue plans the next one.
  try {
    const issued = await drainContractAutoIssues();
    if (issued.done || issued.retry || issued.failed) console.log('[autopayWorker] contract invoices finished later', issued);
  } catch (error) {
    console.error('[autopayWorker] contract auto-issue drain failed', { phase: 'contract-auto-issue' });
    captureException(error, undefined, { service: 'autopayWorker', autopay_phase: 'contract_auto_issue' });
  }
  if (dispatchError || !result) throw dispatchError;
  return result;
}

export async function processReminderSweep(): Promise<{ enqueued: number }> {
  return runInvoiceReminderSweep();
}

export async function processAutopayJob(data: AutopayJobData) {
  switch (data.type) {
    case 'collection-run': return runAutopayCollection();
    case 'control-reconcile': return reconcilePendingControls();
    case 'notice-dispatch': return processNoticeDispatch();
    case 'card-expiry-check': return checkExpiringAutopayCards();
    case 'reminder-sweep': return processReminderSweep();
    default: throw new Error(`Unknown autopay job: ${(data as { type: string }).type}`);
  }
}

export async function initializeAutopayWorkers(): Promise<void> {
  if (!noticeHandlersRegistered) {
    registerAutopayNoticeHandlers();
    noticeHandlersRegistered = true;
  }
  if (worker) return;
  let pendingQueue: Queue<AutopayJobData> | null = null;
  let pendingWorker: Worker<AutopayJobData> | null = null;
  try {
    pendingQueue = new Queue<AutopayJobData>('autopay-jobs', { connection: getBullMQConnection() });
    pendingWorker = new Worker<AutopayJobData>('autopay-jobs', (job: Job<AutopayJobData>) => processAutopayJob(job.data), { connection: getBullMQConnection(), concurrency: 1 });
    attachWorkerObservability(pendingWorker, 'autopayWorker');
    pendingWorker.on('error', error => console.error('[autopayWorker]', error));
    await pendingQueue.add('notice-dispatch', { type: 'notice-dispatch' }, {
      jobId: 'billing-notice-dispatch',
      repeat: { pattern: jobSchedule('billing-notice-dispatch'), tz: 'UTC' },
      removeOnComplete: { count: 10 }, removeOnFail: { count: 50 },
    });
    await pendingQueue.add('card-expiry-check', { type: 'card-expiry-check' }, {
      jobId: 'autopay-card-expiry-check',
      repeat: { pattern: jobSchedule('autopay-card-expiry-check'), tz: 'UTC' },
      removeOnComplete: { count: 10 }, removeOnFail: { count: 50 },
    });
    await pendingQueue.add('reminder-sweep', { type: 'reminder-sweep' }, {
      jobId: 'invoice-reminder-sweep',
      repeat: { pattern: jobSchedule('invoice-reminder-sweep'), tz: 'UTC' },
      attempts: 3,
      backoff: { type: 'exponential', delay: 30_000 },
      removeOnComplete: { count: 10 },
      removeOnFail: { count: 50 },
    });
    await pendingQueue.add('collection-run', { type: 'collection-run' }, {
      jobId: 'autopay-collection-run', repeat: { pattern: COLLECTION_CRON, tz: 'UTC' },
      removeOnComplete: { count: 10 }, removeOnFail: { count: 50 },
    });
    await pendingQueue.add('control-reconcile', { type: 'control-reconcile' }, {
      jobId: 'autopay-control-reconcile',
      repeat: { pattern: jobSchedule('billing-notice-dispatch'), tz: 'UTC' },
      removeOnComplete: { count: 10 }, removeOnFail: { count: 50 },
    });
    queue = pendingQueue;
    worker = pendingWorker;
  } catch (error) {
    await Promise.allSettled([
      ...(pendingWorker ? [pendingWorker.close()] : []),
      ...(pendingQueue ? [pendingQueue.close()] : []),
    ]);
    throw error;
  }
}

export async function shutdownAutopayWorkers(): Promise<void> {
  if (worker) { await worker.close(); worker = null; }
  if (queue) { await queue.close(); queue = null; }
}
