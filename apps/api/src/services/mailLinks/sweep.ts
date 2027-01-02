/**
 * The pass over `mail_links`, run by an existing timer
 * (jobs/oauthRevocationRetryWorker.ts, every 30 s in every worker process).
 * That timer lives in the process, not in Redis, so it also runs when Redis lost
 * its schedules.
 *
 * It reads the rows, never the queue:
 *   - a mail that is still owed is queued again;
 *   - a mail that is too old, or was tried often enough, is marked `failed`;
 *   - expired links are deleted. An invitation keeps its row for a while
 *     (without what it held), so staff still see that its mail did not go out.
 *
 * Several processes may run it at once: queueing an open job again does nothing,
 * and only one process can take a mail (`claimMail`).
 */
import { and, asc, gte, inArray, isNotNull, isNull, lt, lte, not, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../../db';
import { mailLinks, type MailLinkPurpose } from '../../db/schema/mailLinks';
import { captureException } from '../sentry';
import { mailLinkError } from './errors';
import {
  INVITE_RECORD_KEPT_DAYS,
  MAIL_CLAIM_SECONDS,
  MAIL_COOLDOWN_SECONDS,
  MAIL_JOB_LOST_AFTER_SECONDS,
  MAX_MAILS_PER_REQUEST,
} from './policy';
import { enqueueMailLink } from './queue';
import { withMailLinks, type InvitePurpose } from './store';

/** Mails queued in one pass. */
const QUEUE_BATCH = 200;
/** Rows cleared in one transaction, and the most transactions of one kind in one pass. */
const CLEAR_BATCH = 500;
const CLEAR_ROUNDS = 40;
const INVITES: InvitePurpose[] = ['staff_invite', 'portal_invite'];

const before = (amount: number) => sql`now() - make_interval(secs => ${amount})`;
/** Nobody is working on it: it waits, or the process that took it is gone. */
const idle = () => sql`(${mailLinks.mailState} = 'waiting' OR (${mailLinks.mailState} = 'sending' AND ${mailLinks.mailClaimedAt} < ${before(MAIL_CLAIM_SECONDS)}))`;
/** The mail will not be tried again: too old, tried often enough, or the link is used or ended. */
const hopeless = () => or(
  lte(mailLinks.mailUntil, sql`now()`),
  gte(mailLinks.mailSends, MAX_MAILS_PER_REQUEST),
  isNotNull(mailLinks.usedAt),
  isNotNull(mailLinks.endedAt),
)!;

/** Ids of up to one batch of rows, skipping those another process is clearing. */
const batch = (where: SQL | undefined) =>
  db.select({ id: mailLinks.id }).from(mailLinks).where(where).limit(CLEAR_BATCH).for('update', { skipLocked: true });

const owedMails = () =>
  db
    .select({ id: mailLinks.id, purpose: mailLinks.purpose })
    .from(mailLinks)
    .where(and(
      idle(),
      not(hopeless()),
      sql`COALESCE(${mailLinks.mailNotBefore}, ${mailLinks.createdAt} + make_interval(secs => ${MAIL_JOB_LOST_AFTER_SECONDS})) <= now()`,
    ))
    .orderBy(asc(mailLinks.createdAt))
    .limit(QUEUE_BATCH);

/** Mails that will not be tried again. A used link proves that its mail arrived. */
async function giveUp(): Promise<number> {
  const rows = await db
    .update(mailLinks)
    .set({
      mailState: sql<'sent' | 'failed'>`CASE WHEN ${mailLinks.usedAt} IS NOT NULL THEN 'sent' ELSE 'failed' END`,
      mailClaim: null,
    })
    .where(inArray(mailLinks.id, batch(and(idle(), hopeless()))))
    .returning({ id: mailLinks.id, purpose: mailLinks.purpose, state: mailLinks.mailState });
  const failed = rows.filter((row) => row.state === 'failed');
  if (failed.length > 0) {
    const count: Partial<Record<MailLinkPurpose, number>> = {};
    for (const { purpose } of failed) count[purpose] = (count[purpose] ?? 0) + 1;
    console.warn('[mail-links] mails given up', { ...count, first: failed.slice(0, 10).map((row) => row.id) });
  }
  return rows.length;
}

/** An expired link goes. An invitation stays for a while, so staff still see that its mail did not go out. */
async function purge(): Promise<number> {
  const gone = await db
    .delete(mailLinks)
    .where(inArray(mailLinks.id, batch(or(
      and(
        notInArray(mailLinks.purpose, INVITES),
        lt(mailLinks.expiresAt, sql`now()`),
        notInArray(mailLinks.mailState, ['waiting', 'sending']),
        or(isNull(mailLinks.mailClaimedAt), lt(mailLinks.mailClaimedAt, before(MAIL_COOLDOWN_SECONDS))),
      ),
      lt(mailLinks.expiresAt, sql`now() - make_interval(days => ${INVITE_RECORD_KEPT_DAYS})`),
    ))))
    .returning({ id: mailLinks.id });
  return gone.length;
}

/** What an expired link held goes at once, also when its row stays. */
async function erase(): Promise<number> {
  const rows = await db
    .update(mailLinks)
    .set({ payload: null, tokenHash: null })
    .where(inArray(mailLinks.id, batch(and(
      lt(mailLinks.expiresAt, sql`now()`),
      or(isNotNull(mailLinks.payload), isNotNull(mailLinks.tokenHash)),
      notInArray(mailLinks.mailState, ['waiting', 'sending']),
    ))))
    .returning({ id: mailLinks.id });
  return rows.length;
}

/** One step, a short transaction per batch. A step that fails is reported and does not hold up the others. */
async function clear(what: string, step: () => Promise<number>): Promise<number> {
  let total = 0;
  try {
    for (let round = 0; round < CLEAR_ROUNDS; round += 1) {
      const rows = await withMailLinks(step);
      total += rows;
      if (rows < CLEAR_BATCH) break;
    }
  } catch (err) {
    report(what, err);
  }
  return total;
}

function report(what: string, err: unknown): void {
  const reported = mailLinkError(`sweep: could not ${what}`, err);
  console.error(reported.message);
  captureException(reported);
}

export interface MailLinkSweepResult {
  givenUp: number;
  purged: number;
  queued: number;
}

export async function sweepMailLinks(): Promise<MailLinkSweepResult> {
  let queued = 0;
  try {
    for (const row of await withMailLinks(owedMails)) {
      // Redis is away: the rest waits for the next pass.
      if (!(await enqueueMailLink(row.id, row.purpose))) break;
      queued += 1;
    }
  } catch (err) {
    report('read the mails still owed', err);
  }
  const givenUp = await clear('give up old mails', giveUp);
  const purged = await clear('delete expired links', purge);
  await clear('erase what expired links held', erase);
  return { givenUp, purged, queued };
}
