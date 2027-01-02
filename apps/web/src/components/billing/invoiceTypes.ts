// Shared client-side types + helpers for the invoice billing UI.
// Money fields arrive from the API as numeric(12,2) strings (e.g. '123.40').

// Intentional duplicate of SellerSnapshot in apps/api/src/services/sellerSnapshot.ts
// and apps/portal/src/lib/api.ts — api/web/portal can't share a *runtime* package; keep in sync.
// (Type-only `@breeze/shared` imports are fine — erased at build; see the enum import below.)
/** Snapshot of the seller's contact info captured at invoice/quote creation time.
 *  Any field may be null if not filled in at the time. */
export interface SellerSnapshot {
  name: string | null;
  address: {
    line1: string | null;
    line2: string | null;
    city: string | null;
    region: string | null;
    postalCode: string | null;
    country: string | null;
  } | null;
  phone: string | null;
  email: string | null;
  website: string | null;
}

// Intentional duplicate of sellerAddressLines in apps/api/src/services/sellerSnapshot.ts
// and sellerLines in apps/portal/src/lib/api.ts — api/web/portal can't share a *runtime* package; keep in sync.
// (Type-only `@breeze/shared` imports are fine — erased at build; see the enum import below.)
/** Convert a SellerSnapshot address into an array of non-empty display lines. */
export function sellerLines(a: SellerSnapshot['address'] | null | undefined): string[] {
  if (!a) return [];
  const cityLine = [a.city, a.region, a.postalCode].filter(Boolean).join(', ');
  return [a.line1, a.line2, cityLine, a.country].filter((s): s is string => !!s && s.trim().length > 0);
}

// Invoice-domain enums come from the single source of truth in @breeze/shared
// (packages/shared/src/types/billing-enums.ts). Imported for the Record maps
// below and re-exported so existing './invoiceTypes' consumers are unaffected.
import type { InvoiceStatus, PaymentMethod, InvoiceLineSourceType, StripeCurrencyWarning } from '@breeze/shared';
import { computeQuoteProfit, lineWorkedVsBilled, type QuoteProfit, type InvoiceLineDetail } from '@breeze/shared';
import type { AccountingProviderId } from '../../lib/accountingProviders';
export type { InvoiceStatus, PaymentMethod, InvoiceLineSourceType };

export interface InvoiceSummary {
  id: string;
  invoiceNumber: string | null;
  orgId: string;
  siteId: string | null;
  status: InvoiceStatus;
  /** The void invoice that it was reissued from. */
  replacesInvoiceId?: string | null;
  currencyCode: string;
  /** Stamped when the invoice is issued. The email uses this for money glyphs. */
  documentLocale?: string | null;
  /** The billed-devices appendix choice stored on the invoice; null = the
   *  partner's default applies. */
  deviceAppendix?: boolean | null;
  issueDate: string | null;
  dueDate: string | null;
  sentAt: string | null;
  subtotal: string;
  taxRate: string | null;
  taxTotal: string;
  total: string;
  amountPaid: string;
  balance: string;
  /** Deposit due at issue (null = no deposit). Drives the deposit strip + the
   *  deposit paid/unpaid list badge; compared against `amountPaid` in cents. */
  depositDue?: string | null;
  billToName: string | null;
  notes: string | null;
  termsAndConditions: string | null;
  sellerSnapshot: SellerSnapshot | null;
  createdAt: string;
  /**
   * Last write to the invoice row. Always present on the detail payload (the
   * API returns the whole row), but optional here because it was undeclared
   * until now and list projections may omit it. Used by AccountingSyncCard as
   * the only sub-minute "was this just issued?" signal the payload has —
   * `issueDate` is a DATE and `sentAt` is null for an Issue that sent no
   * email.
   */
  updatedAt?: string | null;
  /** null identifies an invoice created before device evidence was recorded. */
  evidenceVersion?: number | null;
  /** #8604 per-invoice labor-line overrides (draft only). null = inherit the
   *  partner default; the resolved values ride on `InvoiceDetail.lineDetail`. */
  lineGrouping?: 'entry' | 'day' | null;
  lineShowDate?: boolean | null;
  lineShowNote?: boolean | null;
  lineShowWorkedTime?: boolean | null;
}

/** #8606: counts from POST /invoices/:id/refresh-time-lines. */
export interface TimeLineRefreshSummary {
  refreshed: number;
  unchanged: number;
  skipped: number;
  quantityDrifted: number;
}

/** #8606: one line's refresh outcome (reason only on `skipped`). */
export interface TimeLineRefreshOutcome {
  lineId: string;
  status: 'refreshed' | 'unchanged' | 'skipped' | 'quantityDrifted';
  reason?: string;
}

export interface TimeLineRefreshResult {
  summary: TimeLineRefreshSummary;
  lines: TimeLineRefreshOutcome[];
}

export interface InvoiceLine {
  id: string;
  invoiceId: string;
  sourceType: InvoiceLineSourceType;
  parentLineId: string | null;
  catalogItemId: string | null;
  ticketId?: string | null;
  ticketNumber?: string | null;
  ticketSubject?: string | null;
  ticketCategory?: string | null;
  name: string | null;
  description: string | null;
  quantity: string;
  unitPrice: string;
  costBasis: string | null;
  revenueAllocation: string | null;
  taxable: boolean;
  customerVisible: boolean;
  lineTotal: string;
  isUnapprovedTime: boolean;
  sortOrder: number;
  /** Evidence rows attached to this line, populated on invoice detail reads. */
  deviceCount: number;
  /** #6467: worked minutes for a time_entry line — drives the worked-vs-billed
   *  disclosure note (`lineWorkedVsBilledNote`). Never rendered from
   *  `description`, so editing the description can't erase it. Null for
   *  non-time-entry lines and legacy rows predating the column; optional
   *  because older test fixtures and API responses predate the field. */
  workedMinutes?: number | null;
  /** #8604: partner-local day (YYYY-MM-DD) a time_entry line was worked; null otherwise. */
  workDate?: string | null;
}

export interface InvoiceLineDevice {
  /** The immutable evidence-row id; use this as the React key. */
  id: string;
  /** null when the source device was deleted or moved out of scope. */
  deviceId: string | null;
  hostname: string;
  deviceRole: string;
  siteId: string | null;
  countedAs: 'included' | 'overage' | 'flagged';
}

// A line's title falls back to its description for legacy lines created before
// the name/description split.
export function lineTitle(l: { name: string | null; description: string | null }): string {
  return (l.name ?? l.description ?? '').trim();
}

/** #6467 — one line naming the worked time whenever it differs from the
 *  billed quantity (§3.5), reusing the SAME locale key as
 *  TicketTimeBilling.tsx's `billedVsWorked` (namespace `tickets`). English is
 *  bundled eagerly; every non-English locale loads ALL of its namespaces
 *  together on selection (see apps/web/src/lib/i18n/index.ts), so `tickets`
 *  is always available once a locale is loaded, same as `common`. Sourced
 *  from `workedMinutes` (structured data), never from `description` — an
 *  edit to the description can't erase this. Returns null when the line
 *  isn't a time_entry line, or the two agree. */
export function lineWorkedVsBilledNote(
  l: { quantity: string; workedMinutes?: number | null },
  t: (key: string, options?: Record<string, unknown>) => string
): string | null {
  if (l.workedMinutes == null) return null;
  const figures = lineWorkedVsBilled(l);
  if (!figures) return null;
  return t('tickets:ticketTimeBilling.billedVsWorked', figures);
}

/** Document branding resolved server-side (same partner/portal source the invoice
 *  PDF uses) so the in-app Preview matches what the customer receives. Optional
 *  because test fixtures and the list endpoint don't carry it. Mirrors
 *  QuoteBranding — invoices and quotes share the one letterhead. */
export interface InvoiceBranding {
  partnerName: string;
  logoUrl: string | null;
  /** Partner brand accent (hex); null → fall back to the app's primary accent. */
  primaryColor: string | null;
  footer: string | null;
  currencyCode: string;
  seller: SellerSnapshot | null;
}

/**
 * Accounting-provider push status for this invoice (Phase C, Task 5). Read-only: the
 * web never calls the provider and never derives this itself — it mirrors
 * `accounting_entity_mappings` via a partner-scoped read, so it is `null`
 * whenever there is no connection/mapping yet OR the caller's ambient RLS
 * context can't see the (partner-axis) mapping row.
 */
export interface AccountingSyncSummary {
  provider: AccountingProviderId;
  syncStatus: 'pending' | 'synced' | 'error' | 'synced_with_tax_variance';
  lastSyncedAt: string | null;
  lastError: string | null;
  remoteDocNumber: string | null;
  /**
   * True when the API found the `markInvoiceDeletedRemotely` marker (#4544)
   * on this mapping row — QuickBooks deleted or voided an invoice Breeze
   * previously pushed, and Phase D deliberately never auto-resurrects it.
   * Computed server-side (invoiceService.ts) from the exact sentinel
   * `lastError` string, so this component never has to string-match
   * `lastError` itself to decide whether "Push to QuickBooks" is safe.
   * Optional and defaults to `false` (AccountingSyncCard.tsx) — absent on an
   * older API response (deploy skew), same convention as `stripeConnected`
   * above. This is a UI hint only: the API's push route enforces the same
   * guard server-side (409 `remote_deleted`) regardless of what this field
   * says, so a stale/missing value here degrades to "the button renders and
   * the click gets rejected," never to a duplicate push actually landing.
   */
  remoteDeleted?: boolean;
  /** An invoice in the accounting system may be this one, and a person has to
   *  decide. Absent on older API responses. */
  question?: AccountingPushQuestion | null;
  /** In the books of an accounting that is connected now. Absent on older API responses. */
  inBooks?: boolean;
}

import type { AccountingPushQuestion, InvoiceAutopayView } from '@breeze/shared';
export type { InvoiceAutopayView } from '@breeze/shared';

/** Reads the invoice again. `'done'` says that an action which succeeded asked
 *  for it, so a failed read can be reported as "it went through, but". */
export type InvoiceReload = (outcome?: 'done') => void | Promise<void>;

export interface InvoiceDetail {
  unappliedCount?: number;
  autopay: InvoiceAutopayView | null;
  invoice: InvoiceSummary;
  lines: InvoiceLine[];
  /** The records behind the invoice that this reader may open. Absent on older API responses. */
  source?: { contracts: { id: string; name: string }[]; quote: { id: string; quoteNumber: string | null } | null;
    /** A quote is behind it, also when this reader may not open that quote. This and those below: absent on older API responses. */
    fromQuote?: boolean;
    /** A contract's billing period is claimed by it. */
    billsPeriod?: boolean;
    /** The void invoice it was reissued from, and the one that replaced it. A draft has no number. */
    replaces?: { id: string; invoiceNumber: string | null } | null;
    replacedBy?: { id: string; invoiceNumber: string | null } | null;
  };
  branding?: InvoiceBranding;
  /** Whether the partner has an active Stripe Connect account (gates "Send
   *  payment link"). `null` when it could not be read: then nobody is asked to
   *  connect it. Absent on older API responses → treated as not connected. */
  stripeConnected?: boolean | null;
  /** The connected Stripe account's cached settlement currency (ISO 4217,
   *  upper-case) — null when not connected or not cached yet. Read-only: the
   *  web never calls Stripe and never derives the warning below itself. */
  stripeAccountCurrency?: string | null;
  /** Warn-don't-block (multi-currency #3777): set by the API when the invoice
   *  currency differs from `stripeAccountCurrency`. Never blocks the pay link. */
  currencyWarning?: StripeCurrencyWarning | null;
  /** See `AccountingSyncSummary`. Absent on older API responses. */
  accountingSync?: AccountingSyncSummary | null;
  /** Draft-only (#6338), read-only: the tax rate that `issueInvoice` WILL
   *  apply to this draft, resolved by the API's one shared tax resolver
   *  (org tax-exempt and an org-level rate both win over the partner default).
   *  A draft's own `invoice.taxRate` is ORG-level only, so it reads null while
   *  a partner default is waiting to be applied at issue. Null on issued
   *  invoices, when there is genuinely no rate, and on older API responses.
   *  Never write it back — it is a preview, not the committed rate. */
  effectiveTaxRate?: string | null;
  /** Draft-only display fallback (sweep paper cut #16): the org's billing
   *  contact email, set by the API ONLY when it also fell back `invoice.
   *  billToName` to the org's name (the draft carried no bill-to name of its
   *  own). Null on every issued invoice and on any draft with its own
   *  bill-to name — never a substitute for the persisted billing-contact
   *  field on Organization Settings. */
  billToEmail?: string | null;
  /** #8604: the RESOLVED labor-line itemization the document renders with
   *  (draft: override ?? partner default; issued: frozen at issue). Absent on
   *  older API responses → defaults. */
  lineDetail?: InvoiceLineDetail;
}

export interface InvoicePayment {
  id: string;
  invoiceId: string;
  amount: string;
  method: PaymentMethod;
  reference: string | null;
  receivedAt: string;
  note: string | null;
  createdAt: string;
  /** Origin of the payment: 'stripe' = collected via online checkout (refund
   *  through Stripe, no manual void), 'manual' = recorded by an operator,
   *  an accounting provider id ('quickbooks', 'xero') = pulled back from that
   *  provider by the accounting-reconcile worker (Phase D). The provider is the
   *  system of record for those, so they
   *  are not hand-voidable either — a Breeze-side reverse would not touch the
   *  books and the next reconcile would pull the payment straight back in. */
  source?: 'stripe' | 'manual' | AccountingProviderId;
  /** Accounting-provider push state for a BREEZE-ORIGIN payment (Phase D2).
   *  Null when the payment has no accounting mapping, and always null when
   *  `source` is a provider id (that badge already says the provider owns the
   *  row). */
  accountingSync?: {
    status: 'pending' | 'synced' | 'error' | 'synced_with_tax_variance';
    lastError: string | null;
    /** The provider this payment was pushed to (its mapping's own connection). Absent on older API responses. */
    provider?: AccountingProviderId;
  } | null;
}

export const STATUS_LABELS: Record<InvoiceStatus, string> = {
  draft: 'Draft',
  sent: 'Sent',
  partially_paid: 'Partially paid',
  overdue: 'Overdue',
  paid: 'Paid',
  void: 'Void',
  refunded: 'Refunded',
};

// The semantic pill vocabulary (STATUS_PILL roles + StatusPillRole) now lives in
// ./shared/statusPillRoles — the shared sub-layer non-component modules (e.g.
// lib/api/contracts) can import from without reaching into invoice-specific
// component types. Re-exported here so existing './invoiceTypes' consumers are
// unaffected.
export { STATUS_PILL } from './shared/statusPillRoles';
export type { StatusPillRole } from './shared/statusPillRoles';
import { STATUS_PILL, type StatusPillRole } from './shared/statusPillRoles';

/** Source-of-truth status → { role, extra className } map. `STATUS_COLORS` (the
 *  class-string form) is derived from it so the two can't drift, and the status
 *  pills pass `role`/`className` straight to `<StatusPill>`. */
export const STATUS_ROLES: Record<InvoiceStatus, { role: StatusPillRole; className?: string }> = {
  draft: { role: 'neutral' },
  sent: { role: 'info' },
  partially_paid: { role: 'warning' },
  overdue: { role: 'danger' },
  paid: { role: 'success' },
  void: { role: 'neutral', className: 'line-through' },
  refunded: { role: 'neutral' },
};

export const STATUS_COLORS = Object.fromEntries(
  (Object.entries(STATUS_ROLES) as [InvoiceStatus, { role: StatusPillRole; className?: string }][]).map(
    ([status, { role, className }]) => [status, className ? `${STATUS_PILL[role]} ${className}` : STATUS_PILL[role]],
  ),
) as Record<InvoiceStatus, string>;

/** Display label for an invoice's status. The 'sent' lifecycle status means
 *  "issued"; it only reads as "Sent" once an email actually went out (sentAt).
 *  This keeps a plain Issue from mislabeling itself as Sent. */
export function statusLabel(invoice: { status: InvoiceStatus; sentAt: string | null }): string {
  if (invoice.status === 'sent' && !invoice.sentAt) return 'Issued';
  return STATUS_LABELS[invoice.status];
}

export const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  cash: 'Cash',
  check: 'Check',
  bank_transfer: 'Bank transfer',
  card: 'Card',
  other: 'Other',
  ach_debit: 'ACH debit',
};

// Money/date formatters live in ./shared/format (the canonical copies, shared
// with quotes + contracts); re-exported here so existing './invoiceTypes'
// import sites are unaffected.
export { formatMoney, quantityText, formatDate, sumByCurrency, amountsByCode, formatByCurrency } from './shared/format';

/** Convert a stored tax-rate FRACTION (e.g. '0.07') to a percent string for an
 *  input ('7'), rounding the percent to 3 decimals — equivalently the numeric(8,5)
 *  fraction scale (5 fraction decimals = 3 percent decimals, e.g. 8.875%). Avoids
 *  float noise like `String(0.07 * 100)` → '7.000000000000001'.
 *  Returns '' for null/empty so the input shows its placeholder. */
export function pctFromFraction(frac: string | number | null): string {
  if (frac === null || frac === '') return '';
  return String(Number((Number(frac) * 100).toFixed(3)));
}

/** Per-line tax amount for the line-table Tax column: taxable lines get
 *  lineTotal × rate rounded to cents; non-taxable lines, a null/empty rate, or a
 *  non-positive rate return null (rendered as '—'). The header Tax stays the
 *  server's authoritative `taxTotal`, so a quote/invoice with many taxable lines
 *  can differ from the summed column by a rounding cent. Mirrors quoteTypes. */
export function lineTaxAmount(
  lineTotal: string | number,
  taxable: boolean,
  taxRate: string | number | null,
): number | null {
  if (!taxable) return null;
  const rate = taxRate === null || taxRate === '' ? 0 : Number(taxRate);
  const cents = Math.round(Number(lineTotal) * 100);
  if (!Number.isFinite(rate) || rate <= 0 || !Number.isFinite(cents)) return null;
  return Math.round(cents * rate) / 100;
}

/**
 * Internal profit summary for an invoice, computed with the same shared cents
 * math (`computeQuoteProfit`) the quote editor/detail rails use — so the invoice
 * margin is rounded and labelled identically to a quote's, with no second,
 * drifting implementation. (It does NOT assert numeric equality with any
 * originating quote: invoices are edited independently after issue and need not
 * originate from a quote at all.)
 *
 * Bundles are the subtlety. A bundle persists as a parent rollup line whose
 * `costBasis` is the FULL bundle cost (`Σ component.costBasis × component.qty`,
 * see `computeBundleEconomicsFrom`) plus child component lines that each carry
 * their OWN `costBasis` and may be `customerVisible`. Folding over every line
 * would count a visible component's cost twice (parent rollup + child). So we
 * fold over TOP-LEVEL lines only (`parentLineId === null`): the parent represents
 * each bundle exactly once, and every manual/catalog line is already top-level.
 * Children are excluded by parentage, not visibility — a *visible* component must
 * still not be double-counted.
 *
 * Each top-level line maps straight through (raw `quantity`/`unitPrice`/
 * `costBasis`, same as the quote mapping) so the shared cents math does a single
 * round and a null `costBasis` is counted in `linesMissingCost` (driving the
 * "estimate incomplete" warning) rather than silently booked as $0. Invoices are
 * one-time → `recurrence: 'one_time'`, so the monthly/annual nets stay 0 and
 * `MarginPanel` self-hides those rows. Billed-only (`customerVisible`) and
 * tax-excluded — the same contract as quotes.
 */
export function computeInvoiceProfit(lines: InvoiceLine[]): QuoteProfit {
  return computeQuoteProfit(
    lines
      .filter((l) => l.parentLineId === null)
      .map((l) => ({
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        unitCost: l.costBasis,
        taxable: l.taxable,
        customerVisible: l.customerVisible,
        recurrence: 'one_time' as const,
      })),
  );
}
