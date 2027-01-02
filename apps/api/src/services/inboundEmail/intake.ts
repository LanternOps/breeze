/**
 * Incoming ticket mail that is accepted and not finished yet (#15358).
 *
 * A message is stored in `ticket_email_intake` BEFORE Breeze confirms it to the
 * mail service, and before a mailbox poll moves its cursor or marks the message
 * as read. From then on the row is the work, and the queue job is only a wake-up
 * that names it. The row is deleted in the transaction that writes the outcome,
 * so a row that exists is mail that is not done, and `runInboundIntakePass`
 * (./intakeRun.ts) finds it again after a lost job, a stopped worker or an outage
 * of Postgres or Redis.
 *
 * What is stored is the whole normalized message: the sender verdict, the
 * envelope sender and the loop headers are read on arrival and never again, so
 * mail that waited is judged on the same facts as mail that did not. Attachment
 * content is never stored here: Microsoft 365 files stay in the mailbox until the
 * worker fetches them.
 *
 * Tenancy: every access runs in system scope; the table has no tenant policy.
 * `partner_id` serves the partner purge and the order inside a conversation.
 * Processing resolves the partner again and never trusts it.
 */
import { createHash, randomUUID } from 'node:crypto';
import { and, arrayOverlaps, asc, eq, inArray, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { ticketEmailInbound, ticketEmailIntake } from '../../db/schema';
import { pgErrorCode } from '../../utils/pgErrors';
import { safeErrorMessage } from '../aiModels/safeDbError';
import { queueStoredInboundEmail, type MailboxGenerationContext } from '../inboundEmailQueue';
import { normalizeMessageIds } from '../ticketEmailLinks';
import { resolvePartnerByRecipient } from './resolvePartner';
import { TICKET_TOKEN_RE } from './threadMatcher';
import type { NormalizedInboundEmail } from './types';

/** After this, another worker may take a claimed message over. Longer than the
 *  slowest run: ten attachments of the largest size, fetched and stored. */
export const INTAKE_CLAIM_MINUTES = 10;
/** Older mail is not turned into a ticket any more; staff get it in the review queue. */
export const INTAKE_MAX_AGE_HOURS = 24;
/** From here on, mail that cannot be moved there the regular way is recorded without
 *  any matching (./intakeRun.ts), so nothing stays in this table. */
export const INTAKE_END_HOURS = 48;
/** Attempts before staff get it. With the waits below the last ones start about 45
 *  minutes after the first. An outage hardly uses any: an attempt is counted in
 *  Postgres, so none starts while Postgres is away. */
export const INTAKE_MAX_ATTEMPTS = 12;
/** An attempt whose worker stopped halfway counts as this many, because the message
 *  may be what stopped it: it gets four such attempts, not twelve. */
const STOPPED_ATTEMPT_COUNTS = 4;
/** How long a queued message is left to its job before the pass queues it again. */
const QUEUED_GRACE_MINUTES = 2;
/** Minutes until the pass looks at a message again. Each time it is queued it gets three
 *  attempts within seconds; then it waits. After the last one staff get it at once; one
 *  that could not be moved to them waits, behind the others. */
const waitAfter = ({ attempt, overdue }: IntakeClaim): number => {
  if (!overdue && attempt >= INTAKE_MAX_ATTEMPTS) return 0;
  return attempt <= 3 ? 2 : attempt <= 6 ? 10 : 30;
};

/** Most ids one message contributes to `thread_keys` (a long thread's References). */
const MAX_THREAD_KEYS = 100;
/** A longer provider id is kept as its digest: the sender chooses a Message-Id, and
 *  one over about 2,700 bytes does not fit the unique index of ticket_email_inbound. */
const MAX_PROVIDER_ID_CHARS = 512;
/** Most characters kept of one text of a message. The webhook takes 32 MiB because of
 *  the attachments (#15400); the text must not fill the database with that. */
export const MAX_STORED_TEXT_CHARS = 256 * 1024;
/** The HTML fields of a Mailgun form. Like `html`, nothing reads them later. */
const HTML_FORM_FIELDS = ['body-html', 'stripped-html'];

const inSystem = <T>(label: string, fn: () => Promise<T>): Promise<T> =>
  runOutsideDbContext(() => withSystemDbAccessContext(fn, label));

const minutesFromNow = (minutes: number): SQL => sql`now() + make_interval(mins => ${minutes})`;
const claimIsFree = (): SQL => or(isNull(ticketEmailIntake.claimedUntil), lte(ticketEmailIntake.claimedUntil, sql`now()`))!;
const isSpent = (): SQL => sql`(${ticketEmailIntake.attempts} >= ${INTAKE_MAX_ATTEMPTS}
  OR ${ticketEmailIntake.storedAt} < now() - make_interval(hours => ${INTAKE_MAX_AGE_HOURS}))`;
const oldestFirst = () => [asc(ticketEmailIntake.receivedAt), asc(ticketEmailIntake.storedAt), asc(ticketEmailIntake.id)];

/**
 * The message as jsonb can hold it: plain JSON (an uploaded file in a webhook form
 * becomes `{}`), with U+0000 and half surrogate pairs, which jsonb refuses,
 * replaced by U+FFFD. Replaced, not removed: `a\0b.test` must not become `ab.test`.
 * `html`, also as a field of the form in `raw`, is left out because nothing after
 * normalization reads it, and it is where large inline images are. Every other text
 * is cut to MAX_STORED_TEXT_CHARS.
 */
function storable(email: NormalizedInboundEmail): NormalizedInboundEmail {
  // With the u flag, only a surrogate without its other half matches.
  const text = (value: string) => value.slice(0, MAX_STORED_TEXT_CHARS).replace(/[\p{Surrogate}\u0000]/gu, '\ufffd');
  const clean = (value: unknown): unknown => {
    if (typeof value === 'string') return text(value);
    if (Array.isArray(value)) return value.map(clean);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [text(k), clean(v)]));
    return value;
  };
  const { html: _html, ...rest } = email;
  const raw = Object.fromEntries(Object.entries(rest.raw ?? {}).filter(([field]) => !HTML_FORM_FIELDS.includes(field)));
  const message = clean(JSON.parse(JSON.stringify({ ...rest, raw }))) as NormalizedInboundEmail;
  return message.providerMessageId.length <= MAX_PROVIDER_ID_CHARS
    ? message
    : { ...message, providerMessageId: `sha256:${digest(message.providerMessageId)}` };
}

const digest = (...parts: string[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

/**
 * What ties the message to a conversation: its own id, the ids it answers, and a
 * ticket number in the subject. Two messages with a common key are handled one at a
 * time, in the order they were received. Digests, because a header may hold an id of
 * any length. The older ten-character ticket tag is not used: a monitoring system's
 * `[SERVER-001]` looks the same, and all its mail would wait in one line.
 */
function threadKeysOf(email: NormalizedInboundEmail): string[] {
  const ids = normalizeMessageIds([email.messageId ?? '', email.inReplyTo ?? '', ...(email.references ?? [])]);
  const ticketNumber = TICKET_TOKEN_RE.exec(email.subject)?.[0];
  return [...(ticketNumber ? [ticketNumber] : []), ...ids].slice(0, MAX_THREAD_KEYS).map((key) => digest(key));
}

/** When the mailbox received the message; null for the webhook, where arrival is now. */
function mailboxTime(email: NormalizedInboundEmail): Date | null {
  const value = email.provider === 'm365' ? Date.parse(String(email.raw.receivedDateTime))
    : email.provider === 'gmail' ? Number(email.raw.internalDate)
      : email.provider === 'imap' ? Number(email.raw.internalDate)
        : Number.NaN;
  return Number.isFinite(value) && value > 0 ? new Date(value) : null;
}

export interface StoreOptions {
  /** When Breeze first accepted the message, if that was not now (mail adopted from
   *  an old queue job). It counts for the maximum age. */
  acceptedAt?: Date;
}

/**
 * A message that could not be stored. Built from the scrubbed text, without the
 * original as `cause`: a failed insert's own message holds the statement's values,
 * here the whole mail, and callers log and report what they catch.
 */
export class InboundEmailNotStoredError extends Error {
  readonly code: string | undefined;
  constructor(cause: unknown) {
    super(`inbound email not stored: ${safeErrorMessage(cause)}`);
    this.name = 'InboundEmailNotStoredError';
    this.code = pgErrorCode(cause);
  }
}

/**
 * Store one message. Returns its row id, or null when there is nothing left to do
 * for it. Throws InboundEmailNotStoredError when it could not be stored, and then
 * the caller must not confirm it: the webhook answers 503, a poll leaves its cursor
 * where it is.
 *
 * A repeat of a message that still waits returns the waiting row. A repeat of a
 * finished one is stored again and dropped by the pipeline's own duplicate check,
 * except for Microsoft 365: marking a message as read makes Graph list it once
 * more, so there a finished message is recognised here and not written twice.
 */
export async function storeInboundEmail(
  email: NormalizedInboundEmail,
  generation?: MailboxGenerationContext,
  options: StoreOptions = {},
): Promise<string | null> {
  const message = storable(email);
  const scope = generation ? `${generation.connectionId}:${generation.consentAttemptId}` : message.to.trim().toLowerCase();
  const dedupeKey = digest(message.provider, scope, message.providerMessageId);
  const accepted = options.acceptedAt?.toISOString();

  const store = async (): Promise<string | null> => {
    if (generation?.provider === 'm365') {
      const [done] = await db.select({ id: ticketEmailInbound.id }).from(ticketEmailInbound).where(and(
        eq(ticketEmailInbound.partnerId, generation.partnerId),
        eq(ticketEmailInbound.providerMessageId, message.providerMessageId),
      )).limit(1);
      if (done) return null;
    }
    const partnerId = generation?.partnerId ?? await resolvePartnerByRecipient(message.to);
    const [row] = await db.insert(ticketEmailIntake).values({
      partnerId,
      provider: message.provider,
      providerMessageId: message.providerMessageId,
      dedupeKey,
      threadKeys: threadKeysOf(message),
      email: message,
      mailboxGeneration: generation ?? null,
      receivedAt: mailboxTime(message) ?? options.acceptedAt ?? sql`clock_timestamp()`,
      storedAt: accepted ? sql`${accepted}::timestamptz` : sql`clock_timestamp()`,
      nextAttemptAt: accepted ? sql`now()` : minutesFromNow(QUEUED_GRACE_MINUTES),
    }).onConflictDoNothing({ target: ticketEmailIntake.dedupeKey }).returning({ id: ticketEmailIntake.id });
    if (row) return row.id;
    const [waiting] = await db.select({ id: ticketEmailIntake.id }).from(ticketEmailIntake)
      .where(eq(ticketEmailIntake.dedupeKey, dedupeKey)).limit(1);
    // None: it was finished between the two statements.
    return waiting?.id ?? null;
  };
  try {
    return await inSystem('inboundEmail.store', store);
  } catch (err) {
    throw new InboundEmailNotStoredError(err);
  }
}

/**
 * Accept one message: store it, then queue it. Resolves only once it is stored.
 * Queueing is best effort, because the regular pass queues whatever is left.
 */
export async function acceptInboundEmail(email: NormalizedInboundEmail, generation?: MailboxGenerationContext): Promise<void> {
  const id = await storeInboundEmail(email, generation);
  if (id) await queueStoredInboundEmail(id);
}

export interface IntakeClaim {
  id: string;
  token: string;
  /** Which attempt this is, from 1. */
  attempt: number;
  partnerId: string | null;
  threadKeys: string[];
  email: NormalizedInboundEmail;
  generation: MailboxGenerationContext | undefined;
  /** How often its files could not be fetched. Not derived from `attempt`, which other
   *  faults use up as well. */
  fileFetchFailures: number;
  /** Taken by the pass to move it to the review queue, not to process it. */
  overdue: boolean;
  /** Older than INTAKE_END_HOURS. */
  pastEnd: boolean;
  /** The worker that had it before stopped halfway. */
  stopped: boolean;
  /** Why the attempt before this one failed, scrubbed. */
  lastError: string | null;
}

export type ClaimOutcome =
  | { kind: 'claimed'; claim: IntakeClaim }
  /** `gone`: finished, or being finished right now. `held`: another worker has it.
   *  `spent`: too old or tried too often, left to the pass.
   *  `waiting`: an older message of the same conversation is not finished, or any
   *  other one is being processed right now. */
  | { kind: 'gone' | 'held' | 'spent' | 'waiting' };

/**
 * Take one message for processing. `overdue` is the pass collecting a spent message
 * for the review queue: it takes only spent ones and starts no attempt.
 */
export async function claimIntake(id: string, options: { overdue?: boolean } = {}): Promise<ClaimOutcome> {
  return inSystem('inboundEmail.claim', async (): Promise<ClaimOutcome> => {
    const [row] = await db.select({
      partnerId: ticketEmailIntake.partnerId,
      threadKeys: ticketEmailIntake.threadKeys,
      email: ticketEmailIntake.email,
      generation: ticketEmailIntake.mailboxGeneration,
      attempts: ticketEmailIntake.attempts,
      fileFetchFailures: ticketEmailIntake.fileFetchFailures,
      claimToken: ticketEmailIntake.claimToken,
      lastError: ticketEmailIntake.lastError,
      free: sql<boolean>`${claimIsFree()}`,
      spent: sql<boolean>`${isSpent()}`,
      pastEnd: sql<boolean>`${ticketEmailIntake.storedAt} < now() - make_interval(hours => ${INTAKE_END_HOURS})`,
    }).from(ticketEmailIntake).where(eq(ticketEmailIntake.id, id)).for('update', { skipLocked: true }).limit(1);
    if (!row) return { kind: 'gone' };
    if (!row.free) return { kind: 'held' };
    if (row.spent !== (options.overdue === true)) return { kind: row.spent ? 'spent' : 'gone' };

    if (!options.overdue && row.partnerId && await mustWaitForThread(id, row.partnerId)) {
      // Its turn comes when the other one is finished (nextInThread); this time is
      // the fallback.
      await db.update(ticketEmailIntake).set({ nextAttemptAt: minutesFromNow(QUEUED_GRACE_MINUTES) }).where(eq(ticketEmailIntake.id, id));
      return { kind: 'waiting' };
    }

    const token = randomUUID();
    // A claim that ended without being given back: the worker stopped halfway. Its
    // attempt is already counted once.
    const stopped = row.claimToken !== null;
    const attempt = row.attempts + (stopped ? STOPPED_ATTEMPT_COUNTS - 1 : 0) + (options.overdue ? 0 : 1);
    await db.update(ticketEmailIntake)
      .set({ attempts: attempt, claimToken: token, claimedUntil: minutesFromNow(INTAKE_CLAIM_MINUTES) })
      .where(eq(ticketEmailIntake.id, id));
    return {
      kind: 'claimed',
      claim: {
        id, token, attempt, stopped, overdue: options.overdue === true, pastEnd: row.pastEnd,
        fileFetchFailures: row.fileFetchFailures, lastError: row.lastError,
        partnerId: row.partnerId, threadKeys: row.threadKeys, email: row.email, generation: row.generation ?? undefined,
      },
    };
  });
}

/**
 * Whether another message of the conversation goes first: one that was received
 * earlier, or one that a worker has now. The second matters for a message that
 * arrives by two ways: the mailbox copy can be the earlier one and still be stored
 * while the webhook copy is being processed.
 *
 * Claims of one partner are decided one after the other (the lock ends with this
 * short transaction), or two workers could each miss the other's claim. Compared in
 * SQL, because a timestamp that went through JavaScript has lost its microseconds.
 */
async function mustWaitForThread(id: string, partnerId: string): Promise<boolean> {
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`ticket-email-intake:${partnerId}`}, 0))`);
  const rows = await db.execute(sql`
    SELECT 1 FROM ticket_email_intake me
      JOIN ticket_email_intake mate
        ON mate.partner_id = me.partner_id AND mate.id <> me.id AND mate.thread_keys && me.thread_keys
       AND (mate.claimed_until > now()
         OR (mate.received_at, mate.stored_at, mate.id) < (me.received_at, me.stored_at, me.id))
     WHERE me.id = ${id}::uuid
     LIMIT 1`) as unknown as unknown[];
  return rows.length > 0;
}

/**
 * Run `work` and delete the row, in one transaction: the ticket and the end of the
 * work commit together or not at all. False, with nothing done, when another worker
 * has taken the message over.
 */
export async function completeIntake(claim: IntakeClaim, work: () => Promise<void>): Promise<boolean> {
  return inSystem('inboundEmail.process', async () => {
    const [held] = await db.select({ id: ticketEmailIntake.id }).from(ticketEmailIntake)
      .where(ownedBy(claim)).for('update').limit(1);
    if (!held) return false;
    await work();
    await db.delete(ticketEmailIntake).where(eq(ticketEmailIntake.id, claim.id));
    return true;
  });
}

const ownedBy = (claim: IntakeClaim): SQL => and(eq(ticketEmailIntake.id, claim.id), eq(ticketEmailIntake.claimToken, claim.token))!;

/** Delete the row of a message whose outcome was committed separately (a `failed` row). */
export async function discardIntake(claim: IntakeClaim): Promise<void> {
  await inSystem('inboundEmail.discard', () => db.delete(ticketEmailIntake).where(ownedBy(claim)));
}

/** Give a message back after a failed attempt. Never throws: if Postgres is away, the claim ends by itself. */
export async function releaseIntake(claim: IntakeClaim, error: unknown, options: { fileFetchFailed?: boolean } = {}): Promise<void> {
  try {
    await inSystem('inboundEmail.release', () => db.update(ticketEmailIntake).set({
      claimToken: null, claimedUntil: null, nextAttemptAt: minutesFromNow(waitAfter(claim)), lastError: safeErrorMessage(error).slice(0, 500),
      ...(options.fileFetchFailed ? { fileFetchFailures: claim.fileFetchFailures + 1 } : {}),
    }).where(ownedBy(claim)));
  } catch (err) {
    console.warn('[InboundEmail] claim not released; it ends by itself', { intakeId: claim.id, err: safeErrorMessage(err) });
  }
}

/** The oldest message of the same conversation that waited for this one and was never tried. */
export async function nextInThread(claim: IntakeClaim): Promise<string | null> {
  if (!claim.partnerId || claim.threadKeys.length === 0) return null;
  const partnerId = claim.partnerId;
  const [next] = await inSystem('inboundEmail.next', () => db.select({ id: ticketEmailIntake.id }).from(ticketEmailIntake).where(and(
    eq(ticketEmailIntake.partnerId, partnerId),
    arrayOverlaps(ticketEmailIntake.threadKeys, claim.threadKeys),
    eq(ticketEmailIntake.attempts, 0),
    claimIsFree(),
  )).orderBy(...oldestFirst()).limit(1));
  return next?.id ?? null;
}

/** Messages that are too old or were tried too often, that no worker has, and whose
 *  time has come. By that time, so one that cannot be moved waits behind the others. */
export async function listSpentIntake(limit: number): Promise<string[]> {
  const rows = await inSystem('inboundEmail.spent', () => db.select({ id: ticketEmailIntake.id }).from(ticketEmailIntake)
    .where(and(isSpent(), claimIsFree(), lte(ticketEmailIntake.nextAttemptAt, sql`now()`)))
    .orderBy(asc(ticketEmailIntake.nextAttemptAt), asc(ticketEmailIntake.id)).limit(limit));
  return rows.map((r) => r.id);
}

/** Messages whose time has come, oldest first. Each is left to its job for the grace time, so the next pass does not queue it again at once. */
export async function takeDueIntake(limit: number): Promise<string[]> {
  return inSystem('inboundEmail.due', async () => {
    const rows = await db.select({ id: ticketEmailIntake.id }).from(ticketEmailIntake)
      .where(and(lte(ticketEmailIntake.nextAttemptAt, sql`now()`), claimIsFree(), sql`NOT ${isSpent()}`))
      .orderBy(...oldestFirst()).limit(limit).for('update', { skipLocked: true });
    const ids = rows.map((r) => r.id);
    if (ids.length > 0) {
      await db.update(ticketEmailIntake).set({ nextAttemptAt: minutesFromNow(QUEUED_GRACE_MINUTES) }).where(inArray(ticketEmailIntake.id, ids));
    }
    return ids;
  });
}
