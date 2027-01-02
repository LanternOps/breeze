/**
 * Reads and writes of `mail_links`: the only module that touches the table.
 *
 * Life of a row:
 *   request  → `requestMailLink` (a visitor asked; the mail is made by a job), or
 *              `createMailLink` (staff invite someone; the route sends the mail)
 *   mail     → `claimMail` → `attachToken` → send → `settleMail`
 *   link     → `peekMailLink` / `takeMailLink` (single use)
 *
 * The token is made by the process that sends the mail and handed to the mail
 * service only. The row keeps its SHA-256. A second attempt makes a new token,
 * and storing its hash in the same row ends the first one.
 *
 * All times are compared on the database clock.
 */
import { randomUUID } from 'node:crypto';
import { and, eq, gt, gte, inArray, isNull, ne, sql, type SQL } from 'drizzle-orm';
import { db, hasDbAccessContext, runOnDbTransaction, withDbTransaction, withSystemDbAccessContext } from '../../db';
import { mailLinks, type MailLinkPurpose } from '../../db/schema/mailLinks';
import {
  lifetimeStartsAtMail,
  MAIL_CLAIM_SECONDS,
  MAIL_COOLDOWN_SECONDS,
  MAIL_LINK_LIFETIME_SECONDS,
  MAIL_RETRY_MAX_SECONDS,
  MAIL_RETRY_SECONDS,
  mailUntilSeconds,
  MAX_MAILS_PER_REQUEST,
  type MailFailure,
} from './policy';
import { MailLinkError, mailLinkError } from './errors';
import {
  hashMailLinkToken,
  mailAddressDigest,
  mailAddressDigests,
  openMailLinkPayload,
  sealMailLinkPayload,
  type MailLinkPayload,
} from './payload';

type Fields = Record<string, unknown>;
export type InvitePurpose = 'staff_invite' | 'portal_invite';
export type AddressPurpose = Exclude<MailLinkPurpose, InvitePurpose>;

/**
 * Run `fn` where `mail_links` is visible. With no context held it opens a
 * system context. With one held (a staff member's request that also creates the
 * invited account), `fn` runs on that same transaction, because the row's
 * account is not committed yet, and in system scope only until `fn` returns. An
 * error rolls the savepoint back, and the scope with it.
 *
 * Never start it beside other statements of the same request: they would run in
 * system scope too. Catch outside it. What it throws names the failure and its
 * code only: the statement and its parameters hold digests and payloads.
 */
export async function withMailLinks<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await (hasDbAccessContext() ? withDbTransaction(() => inSystemScope(fn)) : withSystemDbAccessContext(fn));
  } catch (err) {
    throw err instanceof MailLinkError ? err : mailLinkError('the stored links could not be read or written', err);
  }
}

async function inSystemScope<T>(fn: () => Promise<T>): Promise<T> {
  const [before] = await db.execute<{ scope: string | null }>(sql`SELECT current_setting('breeze.scope', true) AS scope`);
  if (before?.scope === 'system') return fn();
  await db.execute(sql`SELECT set_config('breeze.scope', 'system', true)`);
  const result = await fn();
  await db.execute(sql`SELECT set_config('breeze.scope', ${before?.scope ?? ''}, true)`);
  return result;
}

const seconds = (n: number): SQL => sql`make_interval(secs => ${n})`;
const live = () => and(isNull(mailLinks.usedAt), isNull(mailLinks.endedAt));

/** Requests for one address, one at a time, until the transaction ends. */
function lockAddress(purpose: AddressPurpose, digest: string) {
  return db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`mail-link:${purpose}:${digest}`}, 0))`);
}

/** End other links. An ended link never works again, and what it stood for is erased. */
async function endLinks(where: SQL | undefined): Promise<void> {
  await db
    .update(mailLinks)
    .set({ endedAt: sql`now()`, payload: null })
    .where(and(where, live()));
}

interface MailLinkRequest {
  purpose: AddressPurpose;
  address: string;
  mail: Fields;
  /**
   * When it was asked for, for a request that already waited in the queue of the
   * previous version. All its limits count from then.
   */
  requestedAt?: Date;
}

/**
 * Store a request made by somebody who is not signed in. It does the same work
 * for every address, so neither its answer nor its duration says whether the
 * address has an account. The mail is made later, by the job for this id.
 *
 * A new sign-up ends the earlier ones for the address: only the newest name,
 * company and password can be confirmed.
 */
export async function requestMailLink(input: MailLinkRequest): Promise<string> {
  const id = randomUUID();
  await storeRequest(id, input, false);
  return id;
}

/**
 * Store a request that the previous version queued. Null when one for the address
 * from the same moment or later is stored already: a newer request counts instead,
 * and a job that runs a second time finds the request it stored the first time.
 */
export async function adoptMailLink(input: MailLinkRequest & { requestedAt: Date }): Promise<string | null> {
  const id = randomUUID();
  return (await storeRequest(id, input, true)) ? id : null;
}

async function storeRequest(id: string, { purpose, address, mail, requestedAt }: MailLinkRequest, unlessNewer: boolean): Promise<boolean> {
  const digest = mailAddressDigest(address);
  const start = requestedAt ? sql`LEAST(now(), ${requestedAt.toISOString()}::timestamptz)` : sql`now()`;
  return withMailLinks(async () => {
    if (purpose === 'signup' || unlessNewer) await lockAddress(purpose, digest);
    if (unlessNewer) {
      const [newer] = await db
        .select({ id: mailLinks.id })
        .from(mailLinks)
        .where(and(eq(mailLinks.purpose, purpose), inArray(mailLinks.addressDigest, mailAddressDigests(address)), gte(mailLinks.createdAt, start)))
        .limit(1);
      if (newer) return false;
    }
    if (purpose === 'signup') {
      await endLinks(and(eq(mailLinks.purpose, purpose), inArray(mailLinks.addressDigest, mailAddressDigests(address))));
    }
    await db.insert(mailLinks).values({
      id,
      purpose,
      addressDigest: digest,
      payload: sealMailLinkPayload(purpose, id, { claims: null, mail, link: null }),
      expiresAt: sql`${start} + ${seconds(MAIL_LINK_LIFETIME_SECONDS[purpose])}`,
      mailUntil: sql`${start} + ${seconds(mailUntilSeconds(purpose))}`,
      createdAt: start,
    });
    return true;
  });
}

export interface CreateMailLink {
  /** Who the link is for: an invited account, or the address of a reset. */
  subject:
    | { purpose: 'staff_invite'; userId: string }
    | { purpose: 'portal_invite'; portalUserId: string }
    | { purpose: AddressPurpose; address: string };
  claims: Fields;
  mail?: Fields;
  token: string;
  /**
   * `mail`: the caller sends the mail now and then calls `settleMail`. When it
   * never does, the timer takes over, but only a row that was committed: a first
   * invitation is stored together with its account in the request's transaction,
   * and a request that ends before its commit leaves neither. `caller`: the caller
   * hands the link over itself, so no mail is owed.
   */
  delivery: 'mail' | 'caller';
}

/** A mail being made. */
export interface MailClaim {
  id: string;
  claim: string;
  purpose: MailLinkPurpose;
  addressDigest: string | null;
  payload: MailLinkPayload;
  /** Mails of this request that may have left before this attempt. */
  sends: number;
  /** Until when the request itself stands. */
  expiresAt: Date;
}

const lifetimeFromNow = (purpose: MailLinkPurpose) => new Date(Date.now() + MAIL_LINK_LIFETIME_SECONDS[purpose] * 1000);

/**
 * Store a link whose token the caller already has. A new staff invitation ends
 * the account's earlier ones, and a new reset link ends the earlier ones for its
 * address. Portal invitations stay valid beside each other until one is used,
 * but only the newest still owes a mail.
 */
export async function createMailLink(input: CreateMailLink): Promise<MailClaim> {
  const { subject, claims, token, delivery } = input;
  const id = randomUUID();
  const claim = randomUUID();
  const tokenHash = hashMailLinkToken(token);
  const expiresAt = lifetimeFromNow(subject.purpose);
  const payload: MailLinkPayload = { claims, mail: input.mail ?? {}, link: { tokenHash, expiresAt } };
  const digest = 'address' in subject ? mailAddressDigest(subject.address) : null;
  await withMailLinks(async () => {
    if (subject.purpose === 'staff_invite') {
      await endLinks(eq(mailLinks.userId, subject.userId));
    } else if (subject.purpose === 'portal_invite') {
      await db
        .update(mailLinks)
        .set({ mailState: 'failed' })
        .where(and(eq(mailLinks.portalUserId, subject.portalUserId), eq(mailLinks.mailState, 'waiting')));
    } else if (subject.purpose === 'password_reset') {
      await endLinks(and(eq(mailLinks.purpose, subject.purpose), inArray(mailLinks.addressDigest, mailAddressDigests(subject.address))));
    }
    await db.insert(mailLinks).values({
      id,
      purpose: subject.purpose,
      userId: subject.purpose === 'staff_invite' ? subject.userId : null,
      portalUserId: subject.purpose === 'portal_invite' ? subject.portalUserId : null,
      addressDigest: digest,
      tokenHash,
      payload: sealMailLinkPayload(subject.purpose, id, payload),
      expiresAt: sql`now() + ${seconds(MAIL_LINK_LIFETIME_SECONDS[subject.purpose])}`,
      mailUntil: sql`now() + ${seconds(mailUntilSeconds(subject.purpose))}`,
      ...(delivery === 'mail'
        ? { mailState: 'sending' as const, mailClaim: claim, mailClaimedAt: sql`now()`, mailSends: 1 }
        : { mailState: 'none' as const }),
    });
  });
  return { id, claim, purpose: subject.purpose, addressDigest: digest, payload, sends: 0, expiresAt };
}

/**
 * Whether a link for the same person was stored here at or after `since`: then one
 * the previous version kept in Redis from before is replaced, also when Redis was
 * away at that moment and still has it.
 */
export async function replacedSince(
  subject: { purpose: 'staff_invite'; userId: string } | { purpose: 'signup'; address: string },
  since: Date,
): Promise<boolean> {
  const who = subject.purpose === 'staff_invite'
    ? eq(mailLinks.userId, subject.userId)
    : and(eq(mailLinks.purpose, subject.purpose), inArray(mailLinks.addressDigest, mailAddressDigests(subject.address)));
  const [newer] = await withMailLinks(() =>
    db.select({ id: mailLinks.id }).from(mailLinks).where(and(who, gte(mailLinks.createdAt, since))).limit(1));
  return newer !== undefined;
}

/**
 * Take a request's mail. Null when there is nothing to do: it was sent, ended,
 * used, gave up, waits for its next try, or another process is on it.
 */
export async function claimMail(id: string): Promise<MailClaim | null> {
  const claim = randomUUID();
  const [row] = await withMailLinks(() =>
    db
      .update(mailLinks)
      .set({ mailState: 'sending', mailClaim: claim, mailClaimedAt: sql`now()` })
      .where(and(
        eq(mailLinks.id, id),
        live(),
        gt(mailLinks.mailUntil, sql`now()`),
        sql`${mailLinks.mailSends} < ${MAX_MAILS_PER_REQUEST}`,
        sql`((${mailLinks.mailState} = 'waiting' AND (${mailLinks.mailNotBefore} IS NULL OR ${mailLinks.mailNotBefore} <= now()))
          OR (${mailLinks.mailState} = 'sending' AND ${mailLinks.mailClaimedAt} < now() - ${seconds(MAIL_CLAIM_SECONDS)}))`,
      ))
      .returning({
        purpose: mailLinks.purpose,
        addressDigest: mailLinks.addressDigest,
        payload: mailLinks.payload,
        sends: mailLinks.mailSends,
        expiresAt: mailLinks.expiresAt,
      }));
  if (!row) return null;
  const { payload: sealed, ...rest } = row;
  const payload = openMailLinkPayload(row.purpose, id, sealed);
  if (!payload) {
    // Most likely this process lacks the key it was written with. Another one, or
    // a corrected configuration, can still send it until `mail_until`.
    await settleMail({ id, claim, ...rest, payload: { claims: null, mail: {}, link: null } }, { kind: 'interrupted' });
    throw mailLinkError(`the stored ${row.purpose} request did not open; is its encryption key configured here?`);
  }
  return { id, claim, ...rest, payload };
}

const mine = (claim: MailClaim) => and(eq(mailLinks.id, claim.id), eq(mailLinks.mailClaim, claim.claim));

/**
 * Whether a mail for the same purpose and address left, or is leaving, in the
 * cooldown. Returns when that ends. Runs in the caller's transaction and makes
 * other requests for the address wait for it.
 */
export async function mailCooldownUntil(claim: MailClaim, address: string): Promise<Date | null> {
  await lockAddress(claim.purpose as AddressPurpose, mailAddressDigest(address));
  const [recent] = await db
    .select({ until: sql<Date>`max(${mailLinks.mailClaimedAt}) + ${seconds(MAIL_COOLDOWN_SECONDS)}`.mapWith(mailLinks.mailClaimedAt) })
    .from(mailLinks)
    .where(and(
      ne(mailLinks.id, claim.id),
      eq(mailLinks.purpose, claim.purpose),
      inArray(mailLinks.addressDigest, mailAddressDigests(address)),
      inArray(mailLinks.mailState, ['sending', 'sent']),
      gt(mailLinks.mailSends, 0),
      gt(mailLinks.mailClaimedAt, sql`now() - ${seconds(MAIL_COOLDOWN_SECONDS)}`),
    ));
  return recent?.until ?? null;
}

/**
 * Bind this attempt's token to the request and count the mail, just before it is
 * handed to the mail service. Any earlier token of the request stops working.
 * False when the request was taken over, used or ended meanwhile: send nothing.
 */
export async function attachToken(claim: MailClaim, token: string, claims: Fields): Promise<boolean> {
  const tokenHash = hashMailLinkToken(token);
  const expiresAt = lifetimeStartsAtMail(claim.purpose) ? lifetimeFromNow(claim.purpose) : claim.expiresAt;
  const payload: MailLinkPayload = { claims, mail: claim.payload.mail, link: { tokenHash, expiresAt } };
  const attached = await withMailLinks(async () => {
    if (claim.purpose === 'password_reset' && claim.addressDigest) {
      await endLinks(and(eq(mailLinks.purpose, claim.purpose), eq(mailLinks.addressDigest, claim.addressDigest), ne(mailLinks.id, claim.id)));
    }
    return db
      .update(mailLinks)
      .set({
        tokenHash,
        payload: sealMailLinkPayload(claim.purpose, claim.id, payload),
        mailSends: sql`${mailLinks.mailSends} + 1`,
        ...(lifetimeStartsAtMail(claim.purpose)
          ? { expiresAt: sql`now() + ${seconds(MAIL_LINK_LIFETIME_SECONDS[claim.purpose])}` }
          : {}),
      })
      .where(and(mine(claim), live(), gt(mailLinks.mailUntil, sql`now()`), sql`${mailLinks.mailSends} < ${MAX_MAILS_PER_REQUEST}`))
      .returning({ id: mailLinks.id });
  });
  if (attached.length !== 1) return false;
  claim.payload = payload;
  return true;
}

export type MailOutcome =
  | { kind: 'sent' }
  /** The send failed. What follows depends on whether the message may have left. */
  | { kind: 'failed'; failure: MailFailure }
  /** The attempt failed before anything could leave. */
  | { kind: 'interrupted' }
  /** Not now: another mail went to the address a moment ago, or its organization is not active. */
  | { kind: 'deferred'; until: Date }
  /** The request asks for nothing any more. */
  | { kind: 'ended' }
  | { kind: 'dropped' };

/** Longer pauses the older the request is: half its age, one to fifteen minutes. */
const growingPause = () =>
  sql`now() + LEAST(GREATEST((now() - ${mailLinks.createdAt}) / 2, ${seconds(MAIL_RETRY_SECONDS)}), ${seconds(MAIL_RETRY_MAX_SECONDS)})`;

/** Close an attempt. Does nothing when another process has taken the mail over. */
export async function settleMail(claim: MailClaim, outcome: MailOutcome): Promise<void> {
  await withMailLinks(async () => {
    if (outcome.kind === 'dropped') {
      await db.delete(mailLinks).where(mine(claim));
      return;
    }
    await db.update(mailLinks).set({ mailClaim: null, ...settled(outcome, claim.sends) }).where(mine(claim));
  });
}

/** `sendsBefore`: what the count goes back to when no mail of this attempt can have left. */
function settled(outcome: Exclude<MailOutcome, { kind: 'dropped' }>, sendsBefore: number) {
  switch (outcome.kind) {
    case 'sent':
      return { mailState: 'sent' as const };
    case 'ended':
      return { mailState: 'failed' as const, endedAt: sql`now()`, payload: null };
    case 'deferred':
      return { mailState: 'waiting' as const, mailNotBefore: outcome.until };
    case 'interrupted':
      return { mailState: 'waiting' as const, mailNotBefore: growingPause(), mailSends: sendsBefore };
    case 'failed': {
      const { failure } = outcome;
      if (failure.kind === 'permanent') return { mailState: 'failed' as const };
      if (failure.kind === 'refused') {
        // The mail server certainly did not take it, so it is not one of the two.
        return { mailState: 'waiting' as const, mailNotBefore: failure.retryAt ?? growingPause(), mailSends: sendsBefore };
      }
      return {
        mailState: sql<'waiting' | 'failed'>`CASE WHEN ${mailLinks.mailSends} < ${MAX_MAILS_PER_REQUEST} THEN 'waiting' ELSE 'failed' END`,
        mailNotBefore: sql`now() + ${seconds(MAIL_RETRY_SECONDS)}`,
      };
    }
  }
}

export type MailLinkRead =
  | { status: 'missing' }
  /** A row is there, but this server did not write what it holds. */
  | { status: 'refused' }
  | { status: 'ok'; id: string; claims: Fields; mail: Fields; createdAt: Date };

const usable = (purpose: MailLinkPurpose, tokenHash: string) =>
  and(eq(mailLinks.tokenHash, tokenHash), eq(mailLinks.purpose, purpose), live(), gt(mailLinks.expiresAt, sql`now()`));

function read(purpose: MailLinkPurpose, tokenHash: string, row: { id: string; payload: string | null; createdAt: Date } | undefined): MailLinkRead {
  if (!row) return { status: 'missing' };
  const payload = openMailLinkPayload(purpose, row.id, row.payload);
  if (!payload?.claims || payload.link?.tokenHash !== tokenHash || payload.link.expiresAt.getTime() <= Date.now()) return { status: 'refused' };
  return { status: 'ok', id: row.id, claims: payload.claims, mail: payload.mail, createdAt: row.createdAt };
}

/** What a link proves, without using it. */
export async function peekMailLink(purpose: MailLinkPurpose, tokenHash: string): Promise<MailLinkRead> {
  const [row] = await withMailLinks(() =>
    db.select({ id: mailLinks.id, payload: mailLinks.payload, createdAt: mailLinks.createdAt }).from(mailLinks).where(usable(purpose, tokenHash)).limit(1));
  return read(purpose, tokenHash, row);
}

/**
 * Use a link. Of any number of callers at the same moment exactly one gets it:
 * the others wait for the row and then find it used. Its payload is erased.
 */
export async function takeMailLink(purpose: MailLinkPurpose, tokenHash: string): Promise<MailLinkRead> {
  return withMailLinks(async () => {
    const [row] = await db
      .select({ id: mailLinks.id, payload: mailLinks.payload, createdAt: mailLinks.createdAt })
      .from(mailLinks)
      .where(usable(purpose, tokenHash))
      .limit(1)
      .for('update');
    const link = read(purpose, tokenHash, row);
    if (link.status === 'ok') await markMailLinkUsed(link.id, tokenHash);
    return link;
  });
}

type Transaction = Parameters<typeof runOnDbTransaction>[0];

/**
 * Mark a peeked link used, in the caller's transaction (`tx`, when the caller
 * opened it itself). False when it is not usable any more, or when a second mail
 * has replaced the token it was peeked with.
 */
export async function markMailLinkUsed(id: string, tokenHash: string, tx?: Transaction): Promise<boolean> {
  const mark = () => withMailLinks(() =>
    db
      .update(mailLinks)
      .set({ usedAt: sql`now()`, payload: null })
      .where(and(eq(mailLinks.id, id), eq(mailLinks.tokenHash, tokenHash), live(), gt(mailLinks.expiresAt, sql`now()`)))
      .returning({ id: mailLinks.id }));
  const used = await (tx ? runOnDbTransaction(tx, mark) : mark());
  return used.length === 1;
}
