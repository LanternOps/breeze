/**
 * Finishing stored mail (#15358): the end of one message, shared by the worker and
 * the regular pass, and the pass itself. The pass runs inside the mailbox poll's
 * existing 90-second job (jobs/ticketMailboxPollWorker.ts); there is no queue or
 * schedule of its own.
 */
import { isPgForeignKeyViolationCode } from '../../utils/pgErrors';
import { captureException } from '../sentry';
import { safeErrorMessage } from '../aiModels/safeDbError';
import { getInboundEmailQueue, isStoredInboundEmailJob, queueStoredInboundEmail, unwrapInboundEmailJob } from '../inboundEmailQueue';
import { InboundEmailProcessingRecorded, processInboundEmail, recordStoredEmailForStaff } from './inboundEmailService';
import {
  claimIntake, completeIntake, discardIntake, InboundEmailNotStoredError, INTAKE_MAX_AGE_HOURS, INTAKE_MAX_ATTEMPTS, listSpentIntake,
  nextInThread, releaseIntake, storeInboundEmail, takeDueIntake, type IntakeClaim,
} from './intake';

/** Per pass. The queue's own rate limit decides how fast they are processed. */
const DUE_PER_PASS = 500;
const SPENT_PER_PASS = 100;
/** Old jobs carry the whole message, so only a few are held in memory at a time. */
const OLD_JOBS_PER_PASS = 20;

/** Shown to staff in the review queue. */
const TOO_OLD = `Not processed within ${INTAKE_MAX_AGE_HOURS} hours. Convert it to a ticket or dismiss it.`;
const TOO_MANY_ATTEMPTS = 'Processing did not finish after several attempts. Convert it to a ticket or dismiss it.';

/** Reports a scrubbed copy: a database error's own message can hold the mail. */
function report(what: string, err: unknown): void {
  const message = `[InboundEmail] ${what}: ${safeErrorMessage(err)}`;
  console.error(message);
  captureException(new Error(message));
}

/**
 * Give a claimed message its outcome and end its row. With `tooLate` every check
 * runs as usual, but mail that would become a ticket or a comment goes to the
 * review queue with that reason instead. So does mail whose mailbox connection was
 * switched off or replaced while it waited.
 */
export async function finishStoredEmail(claim: IntakeClaim, tooLate?: string): Promise<void> {
  try {
    await completeIntake(claim, () => processInboundEmail(claim.email, claim.generation, {
      storedForPartnerId: claim.partnerId,
      ...(tooLate ? { tooLateReason: tooLate } : {}),
    }));
  } catch (err) {
    // The outcome is a `failed` row that was committed on its own connection. If the
    // delete is lost, the next attempt meets that row in the duplicate check.
    if (!(err instanceof InboundEmailProcessingRecorded)) throw err;
    await discardIntake(claim);
  }
}

/** Queue the message that waited for this one. Best effort: the pass finds it as well. */
export async function wakeNextInThread(claim: IntakeClaim): Promise<void> {
  try {
    const next = await nextInThread(claim);
    if (next) await queueStoredInboundEmail(next);
  } catch (err) {
    console.warn('[InboundEmail] next message of the conversation not queued; the regular pass takes it', { err: safeErrorMessage(err) });
  }
}

/**
 * One regular pass:
 *  1. take over jobs that failed for good before mail was stored (they hold the only copy);
 *  2. show mail that is too old, or was tried too often, to staff;
 *  3. queue the rest again.
 * Each step stands alone, so a fault in one does not stop the others.
 */
export async function runInboundIntakePass(): Promise<void> {
  const counts = { adopted: 0, surfaced: 0, queued: 0 };
  for (const step of [
    async () => { counts.adopted = await adoptOldFailedJobs(); },
    async () => { counts.surfaced = await surfaceSpent(); },
    async () => { counts.queued = await queueDue(); },
  ]) {
    try {
      await step();
    } catch (err) {
      report('intake pass step failed; the next pass tries again', err);
    }
  }
  if (counts.adopted + counts.surfaced + counts.queued > 0) console.info('[InboundEmail] intake pass', counts);
}

/**
 * Before mail was stored, a message lived only in its queue job, and one that failed three
 * times stayed in the failed list for good. Store those with the time they came
 * in: a young one becomes a ticket, an older one goes to the review queue. A job
 * of the current shape is only a wake-up and is dropped.
 */
async function adoptOldFailedJobs(): Promise<number> {
  let adopted = 0;
  for (const job of await getInboundEmailQueue().getFailed(0, OLD_JOBS_PER_PASS - 1)) {
    try {
      if (!isStoredInboundEmailJob(job.data)) {
        const { email, mailboxGeneration } = unwrapInboundEmailJob(job.data);
        await storeInboundEmail(email, mailboxGeneration, { acceptedAt: new Date(job.timestamp) });
        adopted += 1;
      }
    } catch (err) {
      // A foreign key refusal: the partner whose mailbox it came from was purged, so the
      // mail has no owner. Anything else: the job keeps the only copy and stays.
      if (!(err instanceof InboundEmailNotStoredError && isPgForeignKeyViolationCode(err.code))) {
        report(`old job ${job.id} not stored; it stays in the queue`, err);
        continue;
      }
    }
    await job.remove();
  }
  return adopted;
}

/**
 * Move an overdue message to the review queue. Past its end it leaves the table even
 * when that keeps failing: it is recorded there without any check or matching. A move
 * that stopped its worker is then not tried the regular way again.
 */
async function moveToReview(claim: IntakeClaim, reason: string): Promise<void> {
  if (!claim.pastEnd || !claim.stopped) {
    try {
      await finishStoredEmail(claim, reason);
      return;
    } catch (err) {
      if (!claim.pastEnd) throw err;
      report('stored message recorded for staff without matching', err);
    }
  }
  if (!await recordStoredEmailForStaff(claim.email, claim.generation, claim.partnerId, reason)) {
    throw new Error('the message could not be recorded for staff');
  }
  await discardIntake(claim);
}

async function surfaceSpent(): Promise<number> {
  let surfaced = 0;
  for (const id of await listSpentIntake(SPENT_PER_PASS)) {
    const outcome = await claimIntake(id, { overdue: true });
    if (outcome.kind !== 'claimed') continue;
    const { claim } = outcome;
    try {
      await moveToReview(claim, claim.attempt >= INTAKE_MAX_ATTEMPTS ? TOO_MANY_ATTEMPTS : TOO_OLD);
      surfaced += 1;
      console.warn('[InboundEmail] stored message not processed in time', { intakeId: id, attempts: claim.attempt, lastError: claim.lastError });
    } catch (err) {
      await releaseIntake(claim, err);
      report('stored message not moved to the review queue; the next pass tries again', err);
    }
  }
  return surfaced;
}

async function queueDue(): Promise<number> {
  let queued = 0;
  for (const id of await takeDueIntake(DUE_PER_PASS)) {
    // Redis is away: the rest would wait for its timeout one by one.
    if (!await queueStoredInboundEmail(id)) break;
    queued += 1;
  }
  return queued;
}
