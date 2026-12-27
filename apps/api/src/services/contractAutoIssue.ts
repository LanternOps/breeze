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
 * Two steps, each with its own mark, so a repeat does only what is missing:
 *   issue  `auto_issued_at`, written inside the transaction that issues
 *   mail   `invoices.sent_at`, written by the send itself
 *
 * What staff did in the meantime wins: an edited, voided, deleted or
 * hand-issued invoice is left to them.
 *
 * A mail is sent at least once: if the process stops after the provider took
 * the mail and before `sent_at` commits, the next try mails the same invoice
 * again. The invoice itself, its number and its payment exist once.
 */
import { and, asc, eq, lte, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { contractBillingPeriods, contracts, invoices } from '../db/schema';
import { enqueueAutopayStaffNotifications } from './autopay/staffNotifications';
import { billingEnabledOrgPredicate, isBillingDisabledError } from './billingEnabled';
import { generateDueInvoice, type GenerateResult } from './contractService';
import { heldSendDecision, isEmailSendHeldError } from './emailDomains/heldSend';
import { issueInvoice } from './invoiceService';
import { sendInvoiceEmail } from './invoicePdf';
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
/** Few per tick: each one renders a PDF and talks to the mail server, and the billing tick runs every minute. */
const DRAIN_LIMIT = 5;

export type AutoIssueOutcome =
  /** Issued and handed to the mail step (or to the automatic payment notice). */
  | 'done'
  /** Issued. No email: the organization has no billing contact, or this server sends no email. A repeat cannot change that. */
  | 'not_emailed'
  /** Staff changed the invoice, or automatic issue no longer applies. */
  | 'left'
  /** Not finished; a later pass tries again. */
  | 'retry'
  /** Given up; staff were told. */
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
    contractName: contracts.name, partnerId: contracts.partnerId, createdBy: contracts.createdBy, autoIssue: contracts.autoIssue,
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

/** Why Breeze must not go on by itself, or null. */
function leftToStaff(row: OwedInvoice): string | null {
  if (!row.invoiceId || row.status === null) return 'The draft was deleted';
  if (row.status === 'void' || row.status === 'refunded') return `The invoice is ${row.status}`;
  if (!row.orgLive) return 'The organization is not active';
  if (!row.billingOn) return 'Billing is switched off';
  if (row.status === 'draft') {
    if (!row.autoIssue) return 'Automatic issue was switched off';
    if (!row.untouched) return 'The draft was edited';
  } else if (!row.issuedByUs) return 'The invoice was issued by hand';
  return null;
}

/** Thrown inside the issue transaction, so that it rolls back. */
class DraftNoLongerOursError extends Error {
  constructor() { super('The draft was changed, or another try took over'); this.name = 'DraftNoLongerOursError'; }
}

/**
 * Runs in the issue transaction, after the draft is locked: records that this
 * issue is Breeze's own, and refuses it when the draft changed since billing or
 * when another try replaced this one. Commits, or rolls back, with the issue.
 */
async function markIssuedUnderDraftLock(c: Claim): Promise<void> {
  const marked = await db.update(contractBillingPeriods).set({ autoIssuedAt: new Date() }).from(invoices).where(and(
    owns(c), eq(invoices.id, contractBillingPeriods.invoiceId),
    eq(invoices.updatedAt, contractBillingPeriods.autoIssueDraftUpdatedAt),
  )).returning({ id: contractBillingPeriods.id });
  if (!marked[0]) throw new DraftNoLongerOursError();
}

async function close(c: Claim, state: 'done' | 'left', note: string | null = null): Promise<void> {
  await inSystem(() => db.update(contractBillingPeriods)
    .set({ autoIssueState: state, autoIssueNextAttemptAt: null, autoIssueLastError: note }).where(owns(c)).returning({ id: contractBillingPeriods.id }));
}

/** Stop trying. The state and the message to staff commit together. */
async function giveUp(c: Claim, row: OwedInvoice, reason: string): Promise<void> {
  const issued = row.status !== 'draft';
  await inSystem(async () => {
    const [closed] = await db.update(contractBillingPeriods)
      .set({ autoIssueState: 'failed', autoIssueNextAttemptAt: null, autoIssueLastError: reason })
      .where(owns(c)).returning({ id: contractBillingPeriods.id });
    if (!closed) return;
    await enqueueAutopayStaffNotifications(db, {
      orgId: row.orgId, partnerId: row.partnerId, invoiceId: row.invoiceId ?? undefined, partnerOnly: true,
      event: issued ? 'invoice.auto_send_failed' : 'invoice.auto_issue_failed',
      dedupeKey: `contract-auto-issue:${c.periodId}:${issued ? 'send' : 'issue'}`,
      message: issued
        ? `Breeze issued the invoice for the contract "${row.contractName}" but could not email it: ${reason}. Open the invoice and send it.`
        : `Breeze could not issue the invoice for the contract "${row.contractName}", so it is still a draft: ${reason}. Review the draft and issue it.`,
    });
  });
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

/**
 * One try at what is still missing. Never throws: the outcome is on the row, and
 * a try that cannot even write it is replaced when its lease ends.
 */
export async function settleContractAutoIssue(
  periodId: string, opts: { first?: boolean; now?: Date } = {},
): Promise<AutoIssueOutcome> {
  const now = opts.now ?? new Date();
  let c: Claim | null = null;
  let row: OwedInvoice | null = null;
  let step: 'issue' | 'mail' = 'issue';
  try {
    c = await claim(periodId, now, opts.first === true);
    if (!c) return 'idle';
    row = await inSystem(() => read(periodId));
    if (!row) return 'idle';
    const left = leftToStaff(row);
    if (left) { await close(c, 'left', left); return 'left'; }
    // Paid, or mailed by staff or by the automatic payment notice: nothing is missing.
    if (row.status === 'paid' || (row.status !== 'draft' && row.sentAt)) { await close(c, 'done'); return 'done'; }
    if (now.getTime() - c.owedAt.getTime() > AUTO_ISSUE_MAX_AGE_MS) {
      await giveUp(c, row, 'it did not work within three days');
      return 'failed';
    }

    const invoiceId = row.invoiceId!;
    // The actor generateDueInvoice gives its callers: the contract's own.
    const actor: InvoiceActor = { userId: row.createdBy, partnerId: row.partnerId, accessibleOrgIds: [row.orgId] };
    if (row.status === 'draft') {
      const mine = c;
      await inSystem(() => issueInvoice(invoiceId, actor, { underDraftLock: () => markIssuedUnderDraftLock(mine) }));
      row = { ...row, status: 'sent', issuedByUs: true };
    }
    step = 'mail';
    // An invoice with an automatic payment is not mailed here: the payment
    // notice carries it, and its own outbox sends that.
    const sent = await inSystem(() => sendInvoiceEmail(invoiceId, actor));
    const noEmail = sent.reason === 'no_billing_contact' ? 'Issued, not emailed: the organization has no billing contact'
      : sent.reason === 'no_email_service' ? 'Issued, not emailed: email is not set up on this server' : null;
    await close(c, 'done', noEmail);
    return noEmail ? 'not_emailed' : 'done';
  } catch (err) {
    return await afterFailure(err, periodId, c, row, step, now);
  }
}

async function afterFailure(
  err: unknown, periodId: string, c: Claim | null, row: OwedInvoice | null, step: 'issue' | 'mail', now: Date,
): Promise<AutoIssueOutcome> {
  const message = err instanceof Error ? err.message : String(err);
  try {
    if (!c || !row) throw err;
    if (err instanceof DraftNoLongerOursError || isBillingDisabledError(err)) {
      await close(c, 'left', isBillingDisabledError(err) ? 'Billing is switched off' : 'The draft was edited');
      return 'left';
    }
    const refusal = step === 'issue' ? permanentRefusal(err) : null;
    if (refusal) { await giveUp(c, row, refusal); return 'failed'; }

    let next = new Date(now.getTime() + backoffMs(c.attempts));
    if (isEmailSendHeldError(err)) {
      // Held, not failed (#12249): wait until its own time, however far the backoff is.
      const decision = heldSendDecision(err, { firstAttemptAt: c.owedAt, maxAgeMs: AUTO_ISSUE_MAX_AGE_MS });
      if (decision.action === 'drop') { await giveUp(c, row, 'the email limit was reached'); return 'failed'; }
      next = decision.at;
    } else {
      console.error('[contractAutoIssue] try failed; a later pass tries again',
        `periodId=${c.periodId}`, `invoiceId=${row.invoiceId}`, `step=${step}`, `attempt=${c.attempts}`, message);
      // Once per invoice, and once more if Breeze gives up.
      if (c.attempts === 1) captureException(err instanceof Error ? err : new Error(message));
    }
    const mine = c;
    await inSystem(() => db.update(contractBillingPeriods)
      .set({ autoIssueNextAttemptAt: next, autoIssueLastError: step === 'issue' ? 'The issue failed' : 'The email failed' })
      .where(owns(mine)).returning({ id: contractBillingPeriods.id }));
    return 'retry';
  } catch (persistError) {
    console.error('[contractAutoIssue] outcome not recorded; the lease ends by itself', `periodId=${periodId}`, message);
    captureException(err instanceof Error ? err : new Error(message));
    if (persistError !== err) captureException(persistError instanceof Error ? persistError : new Error(String(persistError)));
    return 'retry';
  }
}

/** The pass: what the first try left behind. Runs in the billing tick (`jobs/autopayWorker.ts`). */
export async function drainContractAutoIssues(now: Date = new Date()): Promise<{ done: number; retry: number; failed: number }> {
  const due = await inSystem(() => db.select({ id: contractBillingPeriods.id }).from(contractBillingPeriods)
    .where(and(eq(contractBillingPeriods.autoIssueState, 'pending'), lte(contractBillingPeriods.autoIssueNextAttemptAt, now)))
    .orderBy(asc(contractBillingPeriods.autoIssueNextAttemptAt), asc(contractBillingPeriods.id)).limit(DRAIN_LIMIT));
  const counts = { done: 0, retry: 0, failed: 0 };
  for (const { id } of due) {
    const outcome = await settleContractAutoIssue(id, { now });
    if (outcome === 'done' || outcome === 'not_emailed') counts.done++;
    else if (outcome === 'retry' || outcome === 'failed') counts[outcome]++;
  }
  return counts;
}
