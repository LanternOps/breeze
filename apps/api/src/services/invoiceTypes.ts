// Invoice-domain enum types come from the single source of truth in
// @breeze/shared (packages/shared/src/types/billing-enums.ts). Re-exported here
// so existing `from './invoiceTypes'` consumers are unaffected.
export type {
  InvoiceStatus,
  InvoiceLineSourceType,
  PaymentMethod,
} from '@breeze/shared';
import type { ReportRecipientAuthority } from './contacts/reportRecipientAddress';

export interface InvoiceActor {
  /** The user who initiated the action, or null for system/background actors (e.g. contract worker). */
  userId: string | null;
  partnerId: string | null;
  accessibleOrgIds: string[] | null;
  /**
   * Site-axis allowlist (sub-org restriction), mirroring `AuthContext.allowedSiteIds`
   * and enforced with the same `siteAccessCheck` semantics (middleware/auth.ts).
   * `undefined` = unrestricted (partner/system scope, or an org user with no site
   * restriction) — behaves exactly as before this field existed. When set to an
   * array the actor is site-restricted: it may only touch invoices whose `siteId`
   * is in the list, and a null-site invoice is DENIED (matching the auth closure,
   * which denies a restricted caller for a null/undefined siteId).
   */
  allowedSiteIds?: string[];
  /** Access to every organization of the partner (`canManagePartnerWidePolicies`). Absent = no. */
  partnerWide?: boolean;
  /** May see the time entries of everybody, as in the time list. Absent: only their own. */
  seesAllTime?: boolean;
  /**
   * The person behind a billing-settings write, for the scheduled-report
   * recipient rule on a billing contact it creates (contacts/compat.ts).
   */
  reportRecipientAuthority?: ReportRecipientAuthority;
}

export type InvoiceServiceErrorCode =
  // A Checkout session for this invoice is still being revoked.
  // 503 from a transition (reset/pay/void), 409 from a producer that was
  // asked to mint another session while the revocation is in flight.
  | 'STRIPE_REVOCATION_PENDING'
  /** 409 — #3803 item 8: a Checkout producer refused a balance the invoice
   *  currency cannot express (legacy zero-decimal rows such as JPY '1000.50').
   *  Any Stripe amount would over-charge or strand a residue; recordPayment
   *  accepts only the exact payoff against it. */
  | 'BALANCE_NOT_REPRESENTABLE'
  | 'PARTNER_UNRESOLVABLE'
  // #15344: emails of an invoice, by staff and by the pass that finishes contract
  // invoices. Already emailed: use re-send. In progress: the pass is sending it
  // right now. Refused: the mail server said no, nothing was sent. Unconfirmed:
  // no answer from the mail server, so it may have arrived.
  | 'ALREADY_EMAILED' | 'EMAIL_IN_PROGRESS' | 'EMAIL_REFUSED' | 'EMAIL_REFUSED_RETRYING' | 'EMAIL_UNCONFIRMED'
  // Sent, but Breeze could not write that down.
  | 'EMAIL_NOT_RECORDED'
  // Partner billing master switch is off (services/billingEnabled.ts).
  | 'BILLING_DISABLED'
  | 'ORG_DENIED'
  | 'ORG_NOT_FOUND'
  | 'SITE_DENIED'
  | 'INVOICE_NOT_FOUND'
  | 'INVOICE_LINE_NOT_FOUND'
  // #5180: voidInvoice refused because invoice_payments rows still settle the
  // invoice. QuickBooks will not void an invoice a Payment settles, and the
  // void also releases the source rows for re-invoicing while the collected
  // money stays recorded — so the payments come off first, through the
  // audited voidPayment path, and the void is retried after.
  | 'INVOICE_HAS_PAYMENTS'
  // #3792: the invoice was fully refunded, a terminal state. It cannot be
  // paid, voided or sent again; re-billing is a new invoice.
  | 'INVOICE_REFUNDED'
  | 'INVALID_CURSOR'
  | 'CURRENCY_MISMATCH'
  | 'STRIPE_PAYMENT_MANAGED_EXTERNALLY'
  // Draft currency immutability (#3774): the change-currency op refused because
  // monetary lines exist and the caller didn't opt into clearLines.
  | 'CURRENCY_LOCKED'
  // Multi-currency wave 3 (#3775): addCatalogLine / addBundleLine found no
  // price-book row (and no org override) in the invoice's currency. Mapped 409
  // from CatalogServiceError — never another currency's number, never converted.
  | 'NO_PRICE_FOR_CURRENCY'
  | 'PRICE_NOT_REPRESENTABLE'
  // Multi-currency wave 6 (#3778): the org's currency changed under the caller
  // between the preflight summary and the confirm (optimistic precondition).
  // 409, body carries a freshly computed impact summary.
  | 'ORG_CURRENCY_CHANGED'
  // Multi-currency wave 6 (#3778): a REAL org currency change was requested
  // without `confirmSnapshotRetention: true`. Only the LOCKED row can tell a
  // real change from a same-currency no-op, so this check lives in the service.
  | 'CONFIRMATION_REQUIRED'
  // Multi-currency wave 3 (#3775): addBundleLine — the bundle has a headline
  // price but one or more components lack a price in the invoice's currency.
  | 'PRICE_BOOK_INCOMPLETE'
  | 'NOT_A_DRAFT'
  | 'TIME_ENTRY_CHANGED'
  | 'NOTHING_TO_INVOICE'
  // Multi-currency wave 4 (#3776): assembly found unbilled work, but every row
  // is snapshotted in a currency other than the draft header's. Carries
  // `details.blockedByCurrency` (per-currency count + amount) so the caller can
  // assemble a separate draft in that currency instead.
  | 'ALL_BLOCKED_BY_CURRENCY'
  // Multi-currency wave 4 (#3776, review #1): assembly found billable time but
  // every row has a NULL hourly rate (match-or-skip found no rate in the org's
  // currency). Never billed at zero. Carries `details.missingRate` (the entries
  // and their hours) so the caller can set a rate and retry.
  | 'ALL_MISSING_RATE'
  // 409: the work to invoice is on a draft already. Carries `details.onDrafts`
  // (WorkOnDrafts, invoiceAssemblyReview.ts) for the question before a second one.
  | 'WORK_ON_DRAFT'
  | 'NO_VISIBLE_LINES'
  | 'SOURCE_ALREADY_BILLED'
  /** 409 — #4617: a draft's source time is now held for customer approval; it cannot be invoiced until released. */
  | 'SOURCE_AWAITING_APPROVAL'
  /** 409 — #8970: a draft's time entry is held for a block of hours (inside a
   *  hold window, contractHourBlockHolds.ts); the period close bills it, so the
   *  draft cannot bill it hourly. Carries `details.heldEntryIds`. */
  | 'SOURCE_HELD_FOR_HOUR_BLOCK'
  // B10 (#3774): a line's source row no longer exists (or belongs to another
  // org) when re-validated under lock at issue time.
  | 'SOURCE_NOT_FOUND'
  // B10 (#3774): a guarded write inside the issuance transaction affected an
  // unexpected row count — impossible while the locks are held, so a 500.
  | 'CONCURRENT_MODIFICATION'
  | 'OVERPAYMENT'
  // #3803: a manual payment's idempotency key already names a DIFFERENT
  // payment on this invoice (409; the identical retry is answered as a replay).
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'INVALID_STATE'
  | 'INVALID_AMOUNT'
  | 'COLLECTION_IN_PROGRESS'
  | 'LINE_NOT_FOUND'
  | 'PAYMENT_NOT_FOUND'
  // The payment came from the connected accounting provider, which is its
  // system of record. A Breeze-side void would not touch the books and the
  // next CDC sweep would pull the payment straight back in, so the void is
  // refused at the service layer rather than only hidden in the UI. Raised
  // ONLY while such a sweep would actually run — see voidPayment's connection
  // probe (review wave 2, finding 8).
  | 'PROVIDER_OWNED_PAYMENT'
  // The caller cannot SEE `accounting_entity_mappings`: it is partner-axis under
  // RLS and this is an organization-scoped principal, so the QuickBooks-origin
  // probe would read empty and pass a payment it should refuse. Fails closed
  // rather than answering from a view it does not have (review wave 2, finding 5).
  | 'PARTNER_SCOPE_REQUIRED'
  | 'NUMBER_ALLOCATION_FAILED'
  | 'NOT_PAYABLE'
  | 'NOTHING_TO_PAY'
  | 'STRIPE_NOT_CONNECTED'
  | 'STRIPE_NO_URL'
  | 'STRIPE_INIT_FAILED'
  | 'STRIPE_CURRENCY_UNSUPPORTED'
  // #3205 W07: the draft-guarded device-appendix override in
  // routes/invoices/lifecycle.ts matched 0 rows — the invoice was not (or no
  // longer) a draft when POST /:id/send tried to persist includeDeviceAppendix.
  | 'INVOICE_ALREADY_ISSUED'
  // The public link a pay request presented was reset after it was checked.
  // The public route answers it as a dead link (401, generic body).
  | 'INVOICE_LINK_RESET';

export class InvoiceServiceError extends Error {
  constructor(
    message: string,
    // 503 (STRIPE_REVOCATION_PENDING): the transition was REFUSED
    // because Stripe has not yet confirmed an open Checkout session is dead.
    // Retryable by definition — a 4xx would tell the caller to stop trying.
    public status: 400 | 403 | 404 | 409 | 500 | 503 = 400,
    public code?: InvoiceServiceErrorCode,
    /** Structured, JSON-safe payload surfaced verbatim on the error body (e.g.
     *  `ALL_BLOCKED_BY_CURRENCY.blockedByCurrency`). Never carries secrets. */
    public details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'InvoiceServiceError';
  }
}

/** Lives here, not in invoiceService.ts, so the list query module can use it
 *  without a module cycle through the service. */
export function requireOrgAccess(actor: InvoiceActor, orgId: string): void {
  if (actor.accessibleOrgIds !== null && !actor.accessibleOrgIds.includes(orgId)) {
    throw new InvoiceServiceError('Organization access denied', 403, 'ORG_DENIED');
  }
}

/** An appendix choice for an invoice that is no longer a draft is refused under
 *  its own code: the document is frozen, so the choice cannot be honoured. */
export function assertAppendixChoosable(inv: { status: string }, choice: boolean | undefined): void {
  if (choice === undefined || inv.status === 'draft') return;
  throw new InvoiceServiceError(
    'This invoice has already been issued — the billed-devices appendix can only be chosen while it is a draft',
    409, 'INVOICE_ALREADY_ISSUED',
  );
}
