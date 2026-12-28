/**
 * The invoice of an auto-issue contract, from "billed" to "issued and mailed"
 * (#15344).
 *
 * Billing commits the draft, the period and the moved pointer in one
 * transaction. Issuing and mailing come after that commit, so they can fail, or
 * the process can stop, while the contract is no longer due. The period row
 * therefore remembers what is still owed, from the same billing transaction,
 * and every try, the first one included, goes through `settleContractAutoIssue`.
 *
 * Each step has its own mark, so a repeat does only what is missing:
 *   issue  `auto_issued_at`, written inside the transaction that issues
 *   mail   `auto_issue_unconfirmed_mails`, raised and committed before the mail
 *          leaves, and lowered when the mail server refused it;
 *          `invoices.sent_at`, written once the mail server took it
 * No transaction is open while the mail is sent.
 *
 * The issue happens once: number, dates and payment plan exist once. A refused
 * mail is repeated for as long as the invoice is owed. A mail that may have
 * arrived (no answer, a lost connection, a process that stopped) is repeated
 * ONCE; after that a person decides.
 *
 * What staff did in the meantime wins: an edited, voided, deleted or
 * hand-issued invoice is left to them.
 *
 * An invoice that is issued by a later pass carries the day on which it is
 * issued: issue date, due date and the year of its number.
 */
import { and, asc, eq, exists, inArray, lt, lte, or, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { contractBillingPeriods, contracts, invoices } from '../db/schema';
import { enqueueAutopayStaffNotifications } from './autopay/staffNotifications';
import { billingEnabledOrgPredicate, isBillingDisabledError } from './billingEnabled';
import { generateDueInvoice, type GenerateResult } from './contractService';
import { heldSendDecision, isEmailSendHeldError } from './emailDomains/heldSend';
import { emailWasRefused } from './emailSendOutcome';
import { issueInvoice } from './invoiceService';
import { dispatchInvoiceEmail, prepareInvoiceEmail, recordInvoiceEmailed } from './invoicePdf';
import type { InvoiceActor } from './invoiceTypes';
import { captureException } from './sentry';
import { buildAutomationEligibleOrgPredicate } from './tenantStatus';

const MINUTE = 60_000;
/** After this long Breeze stops trying and tells staff. */
export const AUTO_ISSUE_MAX_AGE_MS = 72 * 60 * MINUTE;
/** A try that does not report back within this time is replaced by another one. */
const LEASE_MS = 15 * MINUTE;
/** How long a pass keeps its hands off a new row, so that the first try, right after billing, comes first. */
const FIRST_TRY_MS = 5 * MINUTE;
/** 5, 10, 20 ... minutes, and never more than six hours. */
const backoffMs = (attempts: number) => Math.min(5 * 2 ** Math.max(0, attempts - 1), 360) * MINUTE;
/** Mails that may have arrived without Breeze knowing it: the first one, and one more. */
const MAX_UNCONFIRMED_MAILS = 2;
/** Few per tick: each one renders a PDF and talks to the mail server, and the billing tick runs every minute. */
const DRAIN_LIMIT = 5;

export type AutoIssueOutcome =
  /** Issued and handed to the mail step (or to the automatic payment notice). */
  | 'done'
  /** Issued. No email: the organization has no billing contact, or this server sends no email. A repeat cannot change that. */
  | 'not_emailed'
  /** Staff changed the invoice; it is theirs. */
  | 'left'
  /** Not finished; a later pass tries again. */
  | 'retry'
  /** Stopped before it was finished; staff were told. */
  | 'failed'
  /** Nothing owed, not due yet, or somebody else is on it. */
  | 'idle';

const inSystem = <T>(fn: () => Promise<T>): Promise<T> => runOutsideDbContext(() => withSystemDbAccessContext(fn));

/**
 * `generateDueInvoice`, and in the same transaction the mark that its invoice
 * must still be issued and mailed. The caller supplies the transaction, as for
 * `generateDueInvoice`, and calls `settleContractAutoIssue` after the commit.
 */
export async function generateDueInvoiceAndOweIssue(
  contractId: string, asOf?: Date,
): Promise<GenerateResult & { autoIssuePeriodId?: string }> {
  const result = asOf ? await generateDueInvoice(contractId, asOf) : await generateDueInvoice(contractId);
  if (!result.generated || !result.autoIssue || !result.invoiceId) return result;
  const now = new Date();
  const [owed] = await db.update(contractBillingPeriods)
    .set({
      autoIssueState: 'pending', autoIssueOwedAt: now, autoIssueAttempts: 0, autoIssueLastError: null,
      autoIssueNextAttemptAt: new Date(now.getTime() + FIRST_TRY_MS),
      // Copied inside Postgres: the column keeps microseconds that a JS Date loses.
      autoIssueDraftUpdatedAt: sql`${invoices.updatedAt}`,
    })
    .from(invoices)
    .where(and(
      eq(contractBillingPeriods.contractId, contractId), eq(contractBillingPeriods.invoiceId, result.invoiceId),
      eq(invoices.id, contractBillingPeriods.invoiceId),
    ))
    .returning({ id: contractBillingPeriods.id });
  // The period was claimed in this transaction. No row means a missing system
  // scope: fail the billing run, which rolls back, rather than lose the invoice.
  if (!owed) throw new Error(`contract ${contractId}: the billing period of invoice ${result.invoiceId} could not be marked for issue`);
  return { ...result, autoIssuePeriodId: owed.id };
}

interface Claim { periodId: string; attempts: number; owedAt: Date }

/** Take the row for one try. `first` is the try right after billing: it does not wait for the pass time. */
async function claim(periodId: string, now: Date, first: boolean): Promise<Claim | null> {
  const [row] = await inSystem(() => db.update(contractBillingPeriods)
    .set({
      autoIssueAttempts: sql`${contractBillingPeriods.autoIssueAttempts} + 1`,
      autoIssueNextAttemptAt: new Date(now.getTime() + LEASE_MS),
    })
    .where(and(
      eq(contractBillingPeriods.id, periodId), eq(contractBillingPeriods.autoIssueState, 'pending'),
      first ? eq(contractBillingPeriods.autoIssueAttempts, 0) : lte(contractBillingPeriods.autoIssueNextAttemptAt, now),
    ))
    .returning({ attempts: contractBillingPeriods.autoIssueAttempts, owedAt: contractBillingPeriods.autoIssueOwedAt }));
  return row ? { periodId, attempts: row.attempts, owedAt: row.owedAt ?? now } : null;
}

/** The claim is still ours: nobody replaced this try after its lease ended. */
const owns = (c: Claim) => and(
  eq(contractBillingPeriods.id, c.periodId), eq(contractBillingPeriods.autoIssueState, 'pending'),
  eq(contractBillingPeriods.autoIssueAttempts, c.attempts),
);

async function read(periodId: string) {
  const [row] = await db.select({
    orgId: contractBillingPeriods.orgId,
    issuedByUs: sql<boolean>`${contractBillingPeriods.autoIssuedAt} IS NOT NULL`,
    unconfirmedMails: contractBillingPeriods.autoIssueUnconfirmedMails, lastError: contractBillingPeriods.autoIssueLastError,
    contractName: contracts.name, contractStatus: contracts.status, partnerId: contracts.partnerId, createdBy: contracts.createdBy,
    autoIssue: contracts.autoIssue,
    orgLive: sql<boolean>`${buildAutomationEligibleOrgPredicate(contractBillingPeriods.orgId)}`,
    billingOn: sql<boolean>`${billingEnabledOrgPredicate(contractBillingPeriods.orgId)}`,
    invoiceId: invoices.id, status: invoices.status, sentAt: invoices.sentAt,
    untouched: sql<boolean>`COALESCE(${invoices.updatedAt} = ${contractBillingPeriods.autoIssueDraftUpdatedAt}, false)`,
  }).from(contractBillingPeriods)
    .innerJoin(contracts, eq(contracts.id, contractBillingPeriods.contractId))
    .leftJoin(invoices, and(eq(invoices.id, contractBillingPeriods.invoiceId), eq(invoices.orgId, contractBillingPeriods.orgId)))
    .where(eq(contractBillingPeriods.id, periodId)).limit(1);
  return row ?? null;
}
type OwedInvoice = NonNullable<Awaited<ReturnType<typeof read>>>;

/** `expired` belongs here: billing the last period of a term ends the contract, and that invoice is due like any other. */
const BILLED_CONTRACT_STATUSES = ['active', 'expired'] as const;

/**
 * Why Breeze must not go on with this invoice, or null.
 *   staff     a person decided about it: say nothing
 *   contract  staff stopped the contract, and may not know that an invoice waits: tell them
 *   switch    the daily billing run passes this organization over too, for now: wait
 */
function stopReason(row: OwedInvoice): { by: 'staff' | 'contract' | 'switch'; note: string } | null {
  if (!row.invoiceId || row.status === null) return { by: 'staff', note: 'The draft was deleted' };
  if (row.status === 'void') return { by: 'staff', note: 'The invoice was voided' };
  if (row.status === 'draft' ? !row.untouched : !row.issuedByUs) {
    return { by: 'staff', note: row.status === 'draft' ? 'The draft was edited' : 'The invoice was issued by hand' };
  }
  if (!(BILLED_CONTRACT_STATUSES as readonly string[]).includes(row.contractStatus)) {
    return { by: 'contract', note: `the contract is ${row.contractStatus}` };
  }
  if (row.status === 'draft' && !row.autoIssue) return { by: 'contract', note: 'automatic issue was switched off for this contract' };
  if (!row.orgLive) return { by: 'switch', note: 'the organization is archived' };
  if (!row.billingOn) return { by: 'switch', note: 'billing is switched off' };
  return null;
}
/** Paid, or mailed by staff or by the automatic payment notice. */
const nothingMissing = (row: OwedInvoice) => row.status === 'paid' || row.status === 'refunded' || (row.status !== 'draft' && row.sentAt !== null);

/** The end of a try that must not go on, or null to go on. */
async function endHere(c: Claim, row: OwedInvoice | null, now: Date): Promise<AutoIssueOutcome | null> {
  if (!row) return 'idle';
  const stop = stopReason(row);
  if (stop?.by === 'staff') { await close(c, 'left', stop.note); return 'left'; }
  if (nothingMissing(row)) { await close(c, 'done'); return 'done'; }
  if (stop?.by === 'contract') { await giveUp(c, row, { reason: stop.note, expected: true }); return 'failed'; }
  if (now.getTime() - c.owedAt.getTime() > AUTO_ISSUE_MAX_AGE_MS) {
    await giveUp(c, row, { reason: stop?.note ?? 'it did not work within three days', expected: stop !== null });
    return 'failed';
  }
  if (!stop) return null;
  // The pass skips the row until the switch is back, or until it is too old.
  await tryAgainAt(c, new Date(now.getTime() + backoffMs(1)), stop.note);
  return 'retry';
}

/** Thrown inside the issue transaction, so that it rolls back. */
class DraftNoLongerOursError extends Error {
  constructor() { super('The draft or its contract was changed, or another try took over'); this.name = 'DraftNoLongerOursError'; }
}

/**
 * Runs in the issue transaction, after the draft is locked: records that this
 * issue is Breeze's own, and refuses it when the draft changed since billing,
 * when the contract was stopped, or when another try replaced this one. Commits,
 * or rolls back, with the issue.
 */
async function markIssuedUnderDraftLock(c: Claim): Promise<void> {
  const marked = await db.update(contractBillingPeriods).set({ autoIssuedAt: new Date() }).from(invoices).where(and(
    owns(c), eq(invoices.id, contractBillingPeriods.invoiceId),
    eq(invoices.updatedAt, contractBillingPeriods.autoIssueDraftUpdatedAt),
    exists(db.select({ one: sql`1` }).from(contracts).where(and(
      eq(contracts.id, contractBillingPeriods.contractId), eq(contracts.autoIssue, true),
      inArray(contracts.status, [...BILLED_CONTRACT_STATUSES]),
    ))),
  )).returning({ id: contractBillingPeriods.id });
  if (!marked[0]) throw new DraftNoLongerOursError();
}

async function close(c: Claim, state: 'done' | 'left', note: string | null = null): Promise<void> {
  await inSystem(() => db.update(contractBillingPeriods)
    .set({ autoIssueState: state, autoIssueNextAttemptAt: null, autoIssueLastError: note }).where(owns(c)).returning({ id: contractBillingPeriods.id }));
}

async function tryAgainAt(c: Claim, at: Date, note: string): Promise<void> {
  await inSystem(() => db.update(contractBillingPeriods)
    .set({ autoIssueNextAttemptAt: at, autoIssueLastError: note }).where(owns(c)).returning({ id: contractBillingPeriods.id }));
}

/** Stop trying. The state and the message to staff commit together. */
async function giveUp(
  c: Claim, row: OwedInvoice,
  why: { reason: string; /** The full text for staff, when the usual one does not fit. */ message?: string; /** Not a fault: no Sentry event. */ expected?: boolean },
): Promise<void> {
  const issued = row.status !== 'draft';
  await inSystem(async () => {
    const [closed] = await db.update(contractBillingPeriods)
      .set({ autoIssueState: 'failed', autoIssueNextAttemptAt: null, autoIssueLastError: why.reason })
      .where(owns(c)).returning({ id: contractBillingPeriods.id });
    if (!closed) return;
    await enqueueAutopayStaffNotifications(db, {
      orgId: row.orgId, partnerId: row.partnerId, invoiceId: row.invoiceId ?? undefined, partnerOnly: true,
      event: issued ? 'invoice.auto_send_failed' : 'invoice.auto_issue_failed',
      dedupeKey: `contract-auto-issue:${c.periodId}:${issued ? 'send' : 'issue'}`,
      message: why.message ?? (issued && row.unconfirmedMails > 0
        // An earlier email may have arrived, so "not emailed" would invite a second one.
        ? `Breeze issued the invoice for the contract "${row.contractName}" and tried to email it, but could not confirm that the email went out, and stopped: ${why.reason}. `
          + 'The client may have received it. Check with the client before you send it again.'
        : issued
        ? `Breeze issued the invoice for the contract "${row.contractName}" but did not email it: ${why.reason}. Open the invoice and send it if the client should get it.`
        : `Breeze did not issue the invoice for the contract "${row.contractName}", so it is still a draft: ${why.reason}. Review the draft, then issue it or delete it.`),
    });
  });
  if (why.expected) return;
  captureException(new Error(`contract auto-issue gave up at the ${issued ? 'mail' : 'issue'} step`), undefined, {
    service: 'contractAutoIssue', invoice_id: row.invoiceId ?? 'none', org_id: row.orgId,
  });
}

/** A refusal that no repeat can change: the invoice itself needs a person. */
function permanentRefusal(err: unknown): string | null {
  const e = err as { name?: unknown; status?: unknown; code?: unknown; message?: unknown };
  // NOT_A_DRAFT: somebody issued it a moment ago. The next pass reads what happened.
  if (e?.name !== 'InvoiceServiceError' || typeof e.status !== 'number' || e.status >= 500 || e.code === 'NOT_A_DRAFT') return null;
  return typeof e.message === 'string' ? e.message : 'The invoice cannot be issued as it is';
}

interface Try { outcome: AutoIssueOutcome; /** The mail server failed, so the next mail would probably fail as well. */ transportFailed?: true }

const ISSUE_FAILED = 'The issue failed';
const MAIL_FAILED = 'The email failed';
const MAIL_UNCONFIRMED = 'The mail server did not confirm the email';
/** While the mail of a try is on its way: staff must not send another one beside it. */
const MAIL_LEAVING = 'The email is being sent';
const MAILED_BY_STAFF = 'Staff emailed the invoice';

/**
 * One try at what is still missing. Never throws: the outcome is on the row, and
 * a try that cannot even write it is replaced when its lease ends.
 */
export async function settleContractAutoIssue(
  periodId: string, opts: { first?: boolean; now?: Date } = {},
): Promise<AutoIssueOutcome> {
  return (await tryOnce(periodId, opts)).outcome;
}

async function tryOnce(periodId: string, opts: { first?: boolean; now?: Date }): Promise<Try> {
  const now = opts.now ?? new Date();
  let c: Claim | null = null;
  let row: OwedInvoice | null = null;
  let step: 'issue' | 'mail' = 'issue';
  try {
    c = await claim(periodId, now, opts.first === true);
    if (!c) return { outcome: 'idle' };
    row = await inSystem(() => read(periodId));
    const ended = await endHere(c, row, now);
    if (ended || !row) return { outcome: ended ?? 'idle' };

    if (row.status === 'draft') {
      const mine = c;
      // The actor generateDueInvoice gives its callers: the contract's own.
      const actor: InvoiceActor = { userId: row.createdBy, partnerId: row.partnerId, accessibleOrgIds: [row.orgId] };
      const invoiceId = row.invoiceId!;
      try {
        await inSystem(() => issueInvoice(invoiceId, actor, { underDraftLock: () => markIssuedUnderDraftLock(mine) }));
      } catch (err) {
        if (!(err instanceof DraftNoLongerOursError) && !isBillingDisabledError(err)) throw err;
        // Something changed while this try was on its way: read what, and act on that.
        const changed = await endHere(c, await inSystem(() => read(periodId)), now);
        if (!changed) await tryAgainAt(c, new Date(now.getTime() + backoffMs(1)), ISSUE_FAILED);
        return { outcome: changed ?? 'retry' };
      }
      row = { ...row, status: 'sent', issuedByUs: true };
    }
    step = 'mail';
    return await mail(c, row, now);
  } catch (err) {
    return { outcome: await afterFailure(err, periodId, c, row, step, now) };
  }
}

/**
 * The mail step. An error that this function lets out happened before the mail
 * was started, or while its end was written down: in the second case the count
 * of unconfirmed mails still stands, and the lease ends by itself.
 */
async function mail(c: Claim, row: OwedInvoice, now: Date): Promise<Try> {
  const invoiceId = row.invoiceId!;
  if (row.unconfirmedMails >= MAX_UNCONFIRMED_MAILS) return await stopUnconfirmed(c, row);

  // An invoice with an automatic payment is not mailed here: the payment notice
  // brings it, and its own outbox sends that.
  const prepared = await inSystem(() => prepareInvoiceEmail(invoiceId));
  if (prepared.via === 'autopay_notice') { await close(c, 'done'); return { outcome: 'done' }; }
  if (prepared.via === 'none') {
    await finish(c, invoiceId, prepared.reason === 'no_billing_contact' ? 'Issued, not emailed: the organization has no billing contact'
      : 'Issued, not emailed: email is not set up on this server');
    return { outcome: 'not_emailed' };
  }

  // Counted and committed before the mail leaves. From here on, a try that does
  // not come back counts as a mail that may have arrived.
  const started = await inSystem(async () => {
    const current = await read(c.periodId);
    if (!current || stopReason(current) || nothingMissing(current)) return { current, unconfirmed: null };
    const [counted] = await db.update(contractBillingPeriods).set({
      autoIssueUnconfirmedMails: sql`${contractBillingPeriods.autoIssueUnconfirmedMails} + 1`, autoIssueLastError: MAIL_LEAVING,
      autoIssueNextAttemptAt: new Date(Math.max(now.getTime(), Date.now()) + LEASE_MS),
    }).where(owns(c)).returning({ unconfirmed: contractBillingPeriods.autoIssueUnconfirmedMails });
    return { current, unconfirmed: counted?.unconfirmed ?? null };
  });
  if (started.unconfirmed === null) return { outcome: (await endHere(c, started.current, now)) ?? 'idle' };

  try {
    await runOutsideDbContext(() => dispatchInvoiceEmail(prepared.message));
  } catch (err) {
    return await afterFailedMail(err, c, row, started.unconfirmed, now);
  }
  await finish(c, invoiceId, null);
  return { outcome: 'done' };
}

async function afterFailedMail(err: unknown, c: Claim, row: OwedInvoice, unconfirmed: number, now: Date): Promise<Try> {
  const refused = emailWasRefused(err);
  if (refused) {
    await inSystem(() => db.update(contractBillingPeriods)
      .set({ autoIssueUnconfirmedMails: sql`${contractBillingPeriods.autoIssueUnconfirmedMails} - 1` })
      .where(owns(c)).returning({ id: contractBillingPeriods.id }));
  }
  if (isEmailSendHeldError(err)) {
    // Held, not failed (#12249): wait until its own time, however far the backoff is.
    const decision = heldSendDecision(err, { firstAttemptAt: c.owedAt, maxAgeMs: AUTO_ISSUE_MAX_AGE_MS });
    if (decision.action === 'drop') { await giveUp(c, row, { reason: 'the email limit was reached' }); return { outcome: 'failed' }; }
    await tryAgainAt(c, decision.at, MAIL_FAILED);
    return { outcome: 'retry' };
  }
  const note = refused ? MAIL_FAILED : MAIL_UNCONFIRMED;
  report(err, c, row, note);
  if (!refused && unconfirmed >= MAX_UNCONFIRMED_MAILS) return { ...await stopUnconfirmed(c, row), transportFailed: true };
  await tryAgainAt(c, new Date(now.getTime() + backoffMs(c.attempts)), note);
  return { outcome: 'retry', transportFailed: true };
}

async function stopUnconfirmed(c: Claim, row: OwedInvoice): Promise<Try> {
  await giveUp(c, row, {
    reason: MAIL_UNCONFIRMED,
    message: `Breeze issued the invoice for the contract "${row.contractName}" and tried to email it twice, but could not confirm that either email went out. `
      + 'The client may have received it. Check with the client before you send it again.',
  });
  return { outcome: 'failed' };
}

/**
 * Staff are about to email this invoice themselves. In a short transaction of its
 * own, so that from here on either they send it or the pass does, never both.
 *   null       nothing is owed for it
 *   'leaving'  the pass is sending it right now
 *   an id      theirs from here on; `returnMailToPass` gives it back
 */
export async function takeMailFromPass(invoiceId: string, now: Date = new Date()): Promise<{ periodId: string } | 'leaving' | null> {
  return await inSystem(async () => {
    const [period] = await db.select({
      id: contractBillingPeriods.id, note: contractBillingPeriods.autoIssueLastError, leaseEnds: contractBillingPeriods.autoIssueNextAttemptAt,
    }).from(contractBillingPeriods)
      .where(and(eq(contractBillingPeriods.invoiceId, invoiceId), eq(contractBillingPeriods.autoIssueState, 'pending'))).limit(1).for('update');
    if (!period) return null;
    if (period.note === MAIL_LEAVING && period.leaseEnds && period.leaseEnds > now) return 'leaving';
    await db.update(contractBillingPeriods).set({ autoIssueState: 'left', autoIssueNextAttemptAt: null, autoIssueLastError: MAILED_BY_STAFF })
      .where(eq(contractBillingPeriods.id, period.id)).returning({ id: contractBillingPeriods.id });
    return { periodId: period.id };
  });
}

/**
 * Their email certainly did not go out, so the invoice is not left without one:
 * the pass goes on where it was. If they issued it as well, they asked for it to
 * be emailed, so for the pass it counts as issued, not as one to leave alone.
 */
export async function returnMailToPass(periodId: string, now: Date = new Date()): Promise<void> {
  await inSystem(() => db.update(contractBillingPeriods)
    .set({
      autoIssueState: 'pending', autoIssueNextAttemptAt: new Date(now.getTime() + backoffMs(1)), autoIssueLastError: null,
      autoIssuedAt: sql`CASE WHEN ${invoices.status} = 'draft' THEN ${contractBillingPeriods.autoIssuedAt} ELSE COALESCE(${contractBillingPeriods.autoIssuedAt}, now()) END`,
    })
    .from(invoices)
    .where(and(
      eq(contractBillingPeriods.id, periodId), eq(invoices.id, contractBillingPeriods.invoiceId),
      eq(contractBillingPeriods.autoIssueState, 'left'), eq(contractBillingPeriods.autoIssueLastError, MAILED_BY_STAFF),
    )).returning({ id: contractBillingPeriods.id }));
}

/** The mail step is over: `sent_at` on the invoice and the end of the period, together. Tried more than once,
 *  because without it an accepted mail counts as one that may have arrived. */
async function finish(c: Claim, invoiceId: string, note: string | null): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await inSystem(async () => {
        await recordInvoiceEmailed(invoiceId);
        // Not `owns`: the mail is out, whoever holds the row now.
        await db.update(contractBillingPeriods).set({ autoIssueState: 'done', autoIssueNextAttemptAt: null, autoIssueLastError: note })
          .where(and(eq(contractBillingPeriods.id, c.periodId), eq(contractBillingPeriods.autoIssueState, 'pending')))
          .returning({ id: contractBillingPeriods.id });
      });
      return;
    } catch (err) { if (attempt >= 3) throw err; }
  }
}

/** Log every failure; tell Sentry once per invoice and kind of failure, however often it repeats. */
function report(err: unknown, c: Claim, row: OwedInvoice, note: string): void {
  const message = err instanceof Error ? err.message : String(err);
  console.error('[contractAutoIssue] try failed; a later pass tries again',
    `periodId=${c.periodId}`, `invoiceId=${row.invoiceId}`, `attempt=${c.attempts}`, note, message);
  if (row.lastError !== note) captureException(err instanceof Error ? err : new Error(message));
}

/** Everything but the send itself. */
async function afterFailure(
  err: unknown, periodId: string, c: Claim | null, row: OwedInvoice | null, step: 'issue' | 'mail', now: Date,
): Promise<AutoIssueOutcome> {
  try {
    if (!c || !row) throw err;
    const refusal = step === 'issue' ? permanentRefusal(err) : null;
    if (refusal) { await giveUp(c, row, { reason: refusal }); return 'failed'; }
    const note = step === 'issue' ? ISSUE_FAILED : MAIL_FAILED;
    report(err, c, row, note);
    await tryAgainAt(c, new Date(now.getTime() + backoffMs(c.attempts)), note);
    return 'retry';
  } catch (persistError) {
    console.error('[contractAutoIssue] outcome not recorded; the lease ends by itself', `periodId=${periodId}`,
      err instanceof Error ? err.message : err);
    captureException(err instanceof Error ? err : new Error(String(err)));
    if (persistError !== err) captureException(persistError instanceof Error ? persistError : new Error(String(persistError)));
    return 'retry';
  }
}

/** The pass: what the first try left behind. Runs in the billing tick (`jobs/autopayWorker.ts`). */
export async function drainContractAutoIssues(now: Date = new Date()): Promise<{ done: number; retry: number; failed: number }> {
  const due = await inSystem(() => db.select({ id: contractBillingPeriods.id }).from(contractBillingPeriods)
    .where(and(
      eq(contractBillingPeriods.autoIssueState, 'pending'), lte(contractBillingPeriods.autoIssueNextAttemptAt, now),
      // Billing switched off, or an archived organization: such rows wait, without
      // taking a place here, until the switch is back or they are too old.
      or(
        and(billingEnabledOrgPredicate(contractBillingPeriods.orgId), buildAutomationEligibleOrgPredicate(contractBillingPeriods.orgId)),
        lt(contractBillingPeriods.autoIssueOwedAt, new Date(now.getTime() - AUTO_ISSUE_MAX_AGE_MS)),
      ),
    ))
    .orderBy(asc(contractBillingPeriods.autoIssueNextAttemptAt), asc(contractBillingPeriods.id)).limit(DRAIN_LIMIT));
  const counts = { done: 0, retry: 0, failed: 0 };
  for (const { id } of due) {
    const { outcome, transportFailed } = await tryOnce(id, { now });
    if (outcome === 'done' || outcome === 'not_emailed') counts.done++;
    else if (outcome === 'retry' || outcome === 'failed') counts[outcome]++;
    // One slow mail server must not hold the queue that also starts payments.
    if (transportFailed) break;
  }
  return counts;
}
