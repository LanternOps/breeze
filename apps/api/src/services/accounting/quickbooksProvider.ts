import { createHmac, timingSafeEqual } from 'crypto';
import { toMinorUnits } from '@breeze/shared';
import { runOutsideDbContext } from '../../db';
import {
  bookToPushResult, matchByNumber, nothingToCompare, sameMoney, settleDuplicateNumber, settleForVoid, settleLook,
  type BookInvoice, type BookLook, type WantedInvoice,
} from './accountingInvoiceMatch';
import { parseQboFault, qboErrorToProviderError, qboFaultOf } from './quickbooksFault';
import { adoptFeeEntry, feeEntryDocumentNumber, feeEntryError, feeEntryMarker, findFeeEntry, validateFeeEntry } from './accountingFeeEntry';
import { AccountingCompanyNotConfirmedError, AccountingProviderError } from './accountingProviderError';
import { withProviderCallSlot } from './accountingRateLimit';
import { parseRetryAfterMs } from './retryAfter';
import { capWithSuffix } from './accountingLineDescription';
import { captureException } from '../sentry';
import { QBO_CLIENT_ID, QBO_CLIENT_SECRET, QBO_ENVIRONMENT, QBO_REDIRECT_URI } from '../../config/env';
import type {
  AccountingFeeEntryPayload,
  AccountingCustomerPayload,
  AccountingDeletePaymentPayload,
  AccountingEntityMapping,
  AccountingInvoiceLineMapping,
  AccountingInvoicePushHooks,
  AccountingInvoicePayload,
  AccountingItemPayload,
  AccountingPaymentMethod,
  AccountingPaymentPayload,
  AccountingProvider,
  AccountingVoidInvoicePayload,
  ChangeSet,
  ChangeSetPaymentLine,
  ConnectionTokens,
  InvoicePushResult,
  InvoiceVoidResult,
  LinkedElsewhere,
  PaymentDeleteResult,
  RealmSettings,
  RemoteAddress,
  RemoteCustomer,
  RemoteIncomeAccount,
  RemoteInvoiceHint,
  RemoteItem,
  RemoteRef,
} from './types';
import { CALLBACK_REALM_ID_PATTERN } from './types';
import type { AccountingConnection, AccountingEnvironment } from './accountingConnectionService';
import { parseBreezePaymentMarker } from './accountingPaymentMarker';

const QBO_AUTH_URL = 'https://appcenter.intuit.com/connect/oauth2';
const QBO_TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';
const QBO_SCOPE = 'com.intuit.quickbooks.accounting';
const QBO_API_MINOR_VERSION = '70';
const QBO_QUERY_PAGE_SIZE = 1000; // QBO hard cap per query page
/**
 * #8605: Intuit Invoice reference, SalesItemLine `Description`: "max
 * character: Max 4000 chars". Applied in UTF-16 units (accountingLineDescription).
 */
export const QBO_LINE_DESCRIPTION_MAX = 4000;

/**
 * Abort budget for the OPTIONAL home-currency capture. It is awaited inline in
 * the OAuth callback, before the state cookie is cleared and the browser is
 * redirected, so undici's ~300s headers timeout would park the connecting user
 * on a blank /callback for five minutes over a capture that is non-fatal by
 * design. It stays inline rather than fire-and-forget so the compare-and-set
 * still runs against the generation the callback just wrote (a queued job would
 * have to re-derive it), which means the budget has to be short enough that a
 * hung Intuit is invisible: a few seconds beyond a normal Preferences round-trip
 * (sub-second) and well inside a user's patience for a redirect.
 */
export const QBO_PREFERENCES_TIMEOUT_MS = 8_000;

/**
 * One QuickBooks request, body included. Without a limit a connection that
 * accepts a request and then goes silent holds a call slot, and with it the
 * partner's other pushes, until the operating system gives up. A push makes five
 * requests at most, so it always ends inside its lease (INVOICE_CLAIM_LEASE_MS).
 */
export const QBO_REQUEST_TIMEOUT_MS = 30_000;
/** Invoices one lookup reads. A full page means that Breeze did not see all of them. */
const QBO_INVOICE_LOOKUP_MAX = 100;

/** QBO's CDC lookback limit — a `changedSince` older than this is rejected/meaningless. */
export const QBO_CDC_LOOKBACK_DAYS = 30;
/** Re-read this far behind the stored cursor so a payment written mid-window is never missed. */
export const QBO_CDC_CURSOR_SLACK_MS = 5 * 60 * 1000;
/**
 * Cap on `/query` backfill pages per overflowing entity (final-review finding
 * A). Plan decision 3 originally halved the CDC window on an overflow, which
 * CANNOT work: QBO's `/cdc` operation accepts only `changedSince` and has no
 * upper bound, so the "left half" re-issued a BYTE-IDENTICAL request, the
 * recursion bottomed out at its depth cap, and the truncated result was
 * returned as if complete — with the cursor advancing past everything QBO had
 * withheld. The overflowing entity is now re-read through the `/query`
 * endpoint, which DOES page (`startposition`/`maxresults`).
 *
 * At 1000 rows a page this is 50k changed entities in one 15-minute window for
 * one realm; past it the run reports `overflowed` and the worker holds the
 * cursor rather than pretending the window was drained.
 */
export const QBO_CDC_QUERY_MAX_PAGES = 50;

/**
 * QuickBooks PaymentMethod name -> Breeze `payment_method` enum.
 *
 * Only explicit names are mapped. The explicitly named "ACH debit" rail is
 * recognized; "ACH", "Wire" and "Direct Debit" remain unknown because a
 * plausible free-text name does not prove the rail.
 */
export const QBO_PAYMENT_METHOD_NAMES: Record<string, AccountingPaymentMethod> = {
  cash: 'cash',
  check: 'check',
  cheque: 'check',
  'credit card': 'card',
  card: 'card',
  'debit card': 'card',
  visa: 'card',
  mastercard: 'card',
  'master card': 'card',
  amex: 'card',
  'american express': 'card',
  discover: 'card',
  'ach debit': 'ach_debit',
  'diners club': 'card',
};

export function mapQboPaymentMethod(name: string | null): AccountingPaymentMethod {
  if (typeof name !== 'string') return 'other';
  return QBO_PAYMENT_METHOD_NAMES[name.trim().toLowerCase()] ?? 'other';
}

function qboApiBase(environment: 'sandbox' | 'production'): string {
  return environment === 'production'
    ? 'https://quickbooks.api.intuit.com'
    : 'https://sandbox-quickbooks.api.intuit.com';
}

/** The company information path for one company; the id is encoded as a single path segment. */
export function qboCompanyInfoPath(realmId: string): string {
  const company = encodeURIComponent(realmId);
  return `/v3/company/${company}/companyinfo/${company}`;
}

function assertQboRealmId(realmId: string): void {
  if (!CALLBACK_REALM_ID_PATTERN.test(realmId)) {
    throw new AccountingCompanyNotConfirmedError({ provider: 'quickbooks', reason: 'invalid_company_id' });
  }
}

interface QboRawAddress {
  Line1?: string; Line2?: string; City?: string;
  CountrySubDivisionCode?: string; PostalCode?: string; Country?: string;
}

interface QboRawCustomer {
  Id: string;
  SyncToken?: string;
  DisplayName?: string;
  CompanyName?: string;
  PrimaryEmailAddr?: { Address?: string };
  PrimaryPhone?: { FreeFormNumber?: string };
  GivenName?: string;
  FamilyName?: string;
  Active?: boolean;
  BillAddr?: QboRawAddress;
  ShipAddr?: QboRawAddress;
  /** Present on both query rows and create responses (multi-currency §11). */
  CurrencyRef?: { value?: string };
}

/**
 * Builds the DELIBERATELY sanitized preferences error (multi-currency §11).
 * This error is handed to captureException by the OAuth callback and a QBO
 * fault body — or a proxy's HTML error page — can carry realm/company/customer
 * detail, so only the status and the operation ever travel.
 */
function preferencesError(status: number | null, reason: string): Error & { status?: number; operation: string } {
  const err = new Error(
    status === null
      ? `QuickBooks preferences request ${reason}`
      : `QuickBooks preferences request ${reason} (status ${status})`,
  ) as Error & { status?: number; operation: string };
  if (status !== null) err.status = status;
  err.operation = 'fetchRealmSettings';
  return err;
}

/**
 * QBO Preferences response. `HomeCurrency` is a REFERENCE object, so the code
 * lives at `.value` — and it comes from Preferences, never CompanyInfo
 * (multi-currency §11).
 */
export interface QboRawPreferences {
  Preferences?: {
    CurrencyPrefs?: {
      HomeCurrency?: { value?: string | null } | null;
      MultiCurrencyEnabled?: unknown;
    } | null;
  };
}

/**
 * Normalizes the realm's home currency to an uppercase three-letter code.
 * Deliberately NOT validated against Breeze's curated supported-currency list:
 * a realm may legitimately run a currency Breeze cannot bill in, and that must
 * stay connectable — the invoice-push guard blocks it later instead.
 */
export function mapQboHomeCurrency(raw: QboRawPreferences): string | null {
  const value = raw.Preferences?.CurrencyPrefs?.HomeCurrency?.value;
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : null;
}

/**
 * Reads whether the realm has multi-currency enabled. A non-boolean value
 * (missing field, or an unexpected shape from a proxy/WAF response) coerces
 * to null ("unknown") rather than persisting junk.
 */
export function mapQboMultiCurrencyEnabled(raw: QboRawPreferences): boolean | null {
  const value = raw.Preferences?.CurrencyPrefs?.MultiCurrencyEnabled;
  return typeof value === 'boolean' ? value : null;
}

interface QboRawInvoice {
  Id: string;
  SyncToken?: string;
  DocNumber?: string;
  TotalAmt?: number;
  TxnTaxDetail?: { TotalTax?: number };
  CustomerRef?: { value?: string };
  CurrencyRef?: { value?: string };
  TxnDate?: string;
  /** Companies outside the US: whether the amounts have the tax in them. */
  GlobalTaxCalculation?: string;
  Balance?: number;
  PrivateNote?: string;
}

interface QboRawItem {
  Id: string;
  Name?: string;
  Sku?: string;
  Description?: string;
  Type?: string;
  UnitPrice?: number;
  Active?: boolean;
  SyncToken?: string;
}

interface QboRawAccount {
  Id: string;
  Name?: string;
  AccountType?: string;
  AccountSubType?: string;
  Active?: boolean;
}

interface QboRawPaymentLine {
  Amount?: number;
  LinkedTxn?: { TxnId?: string; TxnType?: string }[];
}

interface QboRawCdcPayment {
  Id: string;
  status?: string;
  SyncToken?: string;
  TxnDate?: string;
  TotalAmt?: number;
  CurrencyRef?: { value?: string };
  PaymentMethodRef?: { name?: string };
  PaymentRefNum?: string;
  PrivateNote?: string;
  Line?: QboRawPaymentLine[];
}

interface QboRawCdcInvoice {
  Id: string;
  status?: string;
  TotalAmt?: number;
  Balance?: number;
  PrivateNote?: string;
}

/** One `CDCResponse[].QueryResponse[]` entity block — entity arrays keyed by
 *  entity name, alongside optional QBO paging metadata for that block. */
interface QboCdcEntityBlock {
  Payment?: QboRawCdcPayment[];
  Invoice?: QboRawCdcInvoice[];
  startPosition?: number;
  maxResults?: number;
  totalCount?: number;
}

interface QboCdcResponse {
  CDCResponse?: { QueryResponse?: QboCdcEntityBlock[] }[];
  time?: string;
}

/**
 * The Invoice-linked lines a CDC-reported Payment carries RIGHT NOW.
 *
 * An EMPTY result does NOT mean the Payment was deleted (final-review finding
 * C1). QBO zeroes a voided Payment (`TotalAmt` 0) and leaves an unapplied one
 * with no Invoice `LinkedTxn` — in both cases the Payment still EXISTS, and the
 * only entity QBO ever reports as gone is one carrying `status: "Deleted"`,
 * which the callers classify before they get here. So an empty line set is
 * delivered as a LIVE payment with no allocations (`unappliedPayments`), which
 * the applier reconciles through `reverseStaleAllocations` with an empty
 * keep-set: identical to a deletion for a QuickBooks-origin mirror row, but a
 * Breeze-origin row keeps the remote id and SyncToken its own pending delete
 * still needs.
 */
export function mapQboCdcPayment(raw: QboRawCdcPayment, conn: AccountingConnection): ChangeSetPaymentLine[] {
  const currency = raw.CurrencyRef?.value ?? conn.homeCurrency ?? '';
  const invoiceLines = (raw.Line ?? []).flatMap((line) => {
    const invoiceTxnId = (line.LinkedTxn ?? []).find((txn) => txn.TxnType === 'Invoice')?.TxnId;
    return invoiceTxnId ? [{ line, invoiceTxnId }] : [];
  });
  if (raw.TotalAmt === 0 || invoiceLines.length === 0) return [];

  return invoiceLines.map(({ line, invoiceTxnId }) => ({
    remoteInvoiceId: invoiceTxnId,
    remotePaymentId: raw.Id,
    amountMinor: toMinorUnits(line.Amount ?? 0, currency),
    currency,
    txnDate: raw.TxnDate ?? '',
    remotePaymentVersion: raw.SyncToken ?? null,
    paymentMethodName: raw.PaymentMethodRef?.name ?? null,
    method: mapQboPaymentMethod(raw.PaymentMethodRef?.name ?? null),
    paymentRefNum: raw.PaymentRefNum ?? null,
    // Anchored whole-note match only — an operator-authored note that merely
    // mentions a Breeze id must never claim a Breeze payment row.
    breezePaymentId: parseBreezePaymentMarker(raw.PrivateNote),
  }));
}

function isDeletedOrVoidedInvoice(raw: Pick<QboRawCdcInvoice, 'status' | 'TotalAmt' | 'Balance' | 'PrivateNote'>): boolean {
  if (raw.status === 'Deleted') return true;
  return raw.TotalAmt === 0 && raw.Balance === 0 && typeof raw.PrivateNote === 'string' && raw.PrivateNote.includes('Voided');
}

/** A QuickBooks invoice in the neutral form of accountingInvoiceMatch.ts. A discount or shipping line that somebody added counts: it changes the money. */
function describeQboInvoice(raw: QboRawInvoice, conn: Pick<AccountingConnection, 'homeCurrency'>): BookInvoice {
  const total = raw.TotalAmt ?? null;
  const taxTotal = raw.TxnTaxDetail?.TotalTax ?? null;
  const net = total === null ? [] : [total - (taxTotal ?? 0)];
  return {
    id: raw.Id, number: raw.DocNumber ?? null, customerId: raw.CustomerRef?.value ?? null, currency: raw.CurrencyRef?.value ?? conn.homeCurrency ?? null,
    total, taxTotal, date: raw.TxnDate ?? null, version: raw.SyncToken ?? null, gone: isDeletedOrVoidedInvoice(raw),
    // A company that enters prices with tax reads the amounts Breeze sent as such prices, so they are its total.
    beforeTax: total !== null && raw.GlobalTaxCalculation === 'TaxInclusive' ? [...net, total] : net,
  };
}

function toQboInvoicePushResult(invoice: QboRawInvoice): InvoicePushResult {
  return {
    id: invoice.Id,
    remoteVersion: invoice.SyncToken,
    docNumber: invoice.DocNumber,
    remoteTaxTotal: invoice.TxnTaxDetail?.TotalTax != null ? String(invoice.TxnTaxDetail.TotalTax) : null,
    remoteTotal: invoice.TotalAmt != null ? String(invoice.TotalAmt) : null,
  };
}

/**
 * `qboRequest` attaches `{ status, body, qboFaultCode, qboFaultMessage }` to a
 * non-2xx error, the last two parsed from the FULL response text before `body`
 * is truncated for storage. Intuit's fault CODES are the stable signal — the
 * Message text is localized and has changed between minor versions — so match
 * the code first and keep the text as a belt-and-braces fallback.
 */
function qboFaultBody(err: unknown): string {
  return err && typeof err === 'object' && typeof (err as { body?: unknown }).body === 'string'
    ? (err as { body: string }).body
    : '';
}

/**
 * A throttle: the limiter refused the call slot, or Intuit answered 429. Every
 * internal retry/fallback below (5010 re-read, 610 already-absent, the CDC
 * backfill's `overflowed` degradation) must let it PROPAGATE to the boundary,
 * where it becomes a delayed retry — never read it as a fault verdict.
 */
function isQboRateLimited(err: unknown): boolean {
  if (err instanceof AccountingProviderError) return err.kind === 'rate_limited';
  return !!err && typeof err === 'object' && (err as { status?: unknown }).status === 429;
}

/** QBO fault 610 — the object does not exist (already deleted, or never was). */
function isQboObjectNotFound(err: unknown): boolean {
  if (isQboRateLimited(err)) return false;
  const fault = qboFaultOf(err);
  if (fault.code === '610') return true;
  if (fault.message && /Object Not Found/i.test(fault.message)) return true;
  // Fallback for an error that did not come through `qboRequest` (a hand-built
  // fixture, a future caller). The truncated body is all there is then.
  const body = qboFaultBody(err);
  return /"code"\s*:\s*"?610"?/.test(body) || /Object Not Found/i.test(body);
}

/** QuickBooks answered this request with a no. A 408 or no status at all says nothing about what it did. */
function isQboClearRefusal(err: unknown): boolean {
  const status = err && typeof err === 'object' ? (err as { status?: unknown }).status : undefined;
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 408;
}

/** QBO fault 5010 — the object exists but our SyncToken is behind. */
function isQboStaleObject(err: unknown): boolean {
  if (isQboRateLimited(err)) return false;
  const fault = qboFaultOf(err);
  if (fault.code === '5010') return true;
  if (fault.message && /Stale Object/i.test(fault.message)) return true;
  const body = qboFaultBody(err);
  return /"code"\s*:\s*"?5010"?/.test(body) || /Stale Object/i.test(body);
}

/** The two entities Phase D reconciles. */
type CdcEntity = 'Payment' | 'Invoice';

/** Result of one CDC request over one [changedSince, now] window — private to the provider. */
interface CdcWindowResult {
  payments: ChangeSetPaymentLine[];
  deletedPayments: string[];
  /** Alive, but settling no invoice — voided or unapplied (see `ChangeSet`). */
  unappliedPayments: string[];
  deletedInvoices: string[];
  /**
   * Entities whose CDC block reported `totalCount` greater than the array it
   * actually returned — i.e. QBO truncated the change list for that entity and
   * the window was NOT fully enumerated. Each one is re-read through `/query`
   * (see `backfillOverflowedEntity`).
   */
  overflowedEntities: CdcEntity[];
  /**
   * Parsed `CDCResponse[].time` — QBO's own server clock for this read, which is
   * what gets stored as the next cursor (spec: "the response's server time, not
   * ours"). Null when the response omitted it or it failed to parse; the caller
   * falls back to its own local clock in that case.
   */
  responseTime: Date | null;
}

/** Parses `parsed.time` into a Date, or null when absent/unparseable. */
function parseCdcResponseTime(time: string | undefined): Date | null {
  if (!time) return null;
  const parsed = new Date(time);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Folds a completed `/query` re-enumeration of ONE entity back into the CDC
 * window result, IN PLACE.
 *
 * The `/query` rows are AUTHORITATIVE for every entity id they cover — they are
 * the entity's current state, read after the truncated CDC list. So a payment
 * the backfill returns has its CDC-derived lines DISCARDED and rebuilt, rather
 * than merged line-by-line: merging would let an allocation QuickBooks has since
 * removed survive as a stale CDC line that the applier would then re-apply.
 *
 * Entity ids the backfill does NOT cover keep whatever CDC reported — most
 * importantly the deletion lists, since `/query` never returns deleted rows.
 */
function mergeQueryBackfill(
  window: CdcWindowResult,
  entity: CdcEntity,
  rows: QboRawCdcPayment[] | QboRawCdcInvoice[],
  conn: AccountingConnection,
): void {
  if (entity === 'Invoice') {
    const deleted = new Set(window.deletedInvoices);
    for (const raw of rows as QboRawCdcInvoice[]) {
      if (isDeletedOrVoidedInvoice(raw)) deleted.add(raw.Id);
    }
    window.deletedInvoices = [...deleted];
    return;
  }

  const raws = rows as QboRawCdcPayment[];
  const covered = new Set(raws.map((raw) => raw.Id));
  window.payments = window.payments.filter((p) => !covered.has(p.remotePaymentId));
  const deleted = new Set(window.deletedPayments);
  const unapplied = new Set(window.unappliedPayments);
  for (const raw of raws) {
    // `/query` never returns a DELETED entity, so every id it covers is alive —
    // whatever the truncated CDC list said about it.
    deleted.delete(raw.Id);
    const lines = mapQboCdcPayment(raw, conn);
    if (lines.length === 0) { unapplied.add(raw.Id); continue; }
    unapplied.delete(raw.Id);
    window.payments.push(...lines);
  }
  window.deletedPayments = [...deleted];
  window.unappliedPayments = [...unapplied];
}

export function mapQboAddress(raw: QboRawAddress | undefined): RemoteAddress | undefined {
  if (!raw) return undefined;
  const addr: RemoteAddress = {
    line1: raw.Line1 || undefined,
    line2: raw.Line2 || undefined,
    city: raw.City || undefined,
    region: raw.CountrySubDivisionCode || undefined,
    postalCode: raw.PostalCode || undefined,
    country: raw.Country || undefined,
  };
  return Object.values(addr).some((v) => v !== undefined) ? addr : undefined;
}

export function mapQboCustomer(raw: QboRawCustomer): RemoteCustomer {
  const contactName = [raw.GivenName, raw.FamilyName].filter(Boolean).join(' ').trim();
  return {
    id: raw.Id,
    displayName: raw.DisplayName || raw.CompanyName || raw.Id,
    companyName: raw.CompanyName || undefined,
    email: raw.PrimaryEmailAddr?.Address || undefined,
    phone: raw.PrimaryPhone?.FreeFormNumber || undefined,
    contactName: contactName || undefined,
    active: raw.Active,
    billAddr: mapQboAddress(raw.BillAddr),
    shipAddr: mapQboAddress(raw.ShipAddr),
    remoteVersion: raw.SyncToken,
    currencyCode: raw.CurrencyRef?.value || undefined,
  };
}

function mapRemoteItem(raw: QboRawItem): RemoteItem {
  return {
    id: raw.Id,
    displayName: raw.Name || raw.Id,
    sku: raw.Sku || undefined,
    description: raw.Description || undefined,
    type: raw.Type,
    unitPrice: raw.UnitPrice,
    active: raw.Active,
    remoteVersion: raw.SyncToken,
  };
}

function mapRemoteIncomeAccount(raw: QboRawAccount): RemoteIncomeAccount {
  return {
    id: raw.Id,
    displayName: raw.Name || raw.Id,
    accountType: raw.AccountType || 'Income',
    accountSubType: raw.AccountSubType || undefined,
  };
}

function mapAddressToQbo(address: RemoteAddress | undefined): Record<string, string | undefined> | undefined {
  if (!address) return undefined;
  const result = {
    Line1: address.line1,
    Line2: address.line2,
    City: address.city,
    CountrySubDivisionCode: address.region,
    PostalCode: address.postalCode,
    Country: address.country,
  };
  return Object.values(result).some((value) => value !== undefined) ? result : undefined;
}

interface QboTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  x_refresh_token_expires_in?: number;
  error?: string;
  error_description?: string;
}

export class QuickbooksProvider implements AccountingProvider {
  readonly provider = 'quickbooks' as const;
  readonly displayName = 'QuickBooks';
  readonly capabilities = {
    connect: true, mapping: true, customerImport: true, invoicePush: true, paymentPull: true, paymentPush: true,
  } as const;

  readonly limits = {
    paymentRefMax: 21, // QBO REJECTS a PaymentRefNum over 21 chars
    rate: {
      perConnection: { limit: 500, windowSeconds: 60 }, // Intuit: 500 req/min per realm per app
      maxConcurrentPerConnection: 10, // Intuit: 10 concurrent per realm per app
      appWide: null,
      dailyPerConnection: null,
    },
  } as const satisfies AccountingProvider['limits'];

  readonly paymentMarker = {
    // PrivateNote holds the marker ALONE; PaymentRefNum keeps the reference.
    embed: (_reference: string | null, marker: string): string => marker,
    extract: parseBreezePaymentMarker,
  };

  connectEnvironment(): AccountingEnvironment {
    return QBO_ENVIRONMENT as AccountingEnvironment;
  }

  configError(): string | null {
    if (!QBO_CLIENT_ID || !QBO_CLIENT_SECRET || !QBO_REDIRECT_URI || !QBO_ENVIRONMENT) {
      return 'QuickBooks OAuth is not configured on this instance';
    }
    if (QBO_ENVIRONMENT !== 'sandbox' && QBO_ENVIRONMENT !== 'production') {
      return 'QBO_ENVIRONMENT must be sandbox or production';
    }
    return null;
  }

  buildAuthUrl(state: string): string {
    const url = new URL(QBO_AUTH_URL);
    url.searchParams.set('client_id', QBO_CLIENT_ID);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', QBO_SCOPE);
    url.searchParams.set('redirect_uri', QBO_REDIRECT_URI);
    url.searchParams.set('state', state);
    return url.toString();
  }

  // ---------------------------------------------------------------------------
  // THE BOUNDARY (Xero W01). Every public async method below is a one-line
  // wrapper that rethrows through `qboErrorToProviderError`, so callers only
  // ever see the provider-neutral `AccountingProviderError`. The `*Raw` bodies
  // are unchanged: their internal retries (5010 SyncToken re-read, 610
  // already-absent, Duplicate-DocNumber fallback) still run on RAW QBO errors
  // first. A method that needs another public method's behaviour internally
  // must call its `*Raw` variant, never the wrapped one.
  //
  // `fetchRealmSettings` keeps `'fetchRealmSettings'` as its operation: that is
  // the name its sanitized `preferencesError` has always carried on `operation`.
  // ---------------------------------------------------------------------------

  /** Translate at the boundary; internal retries (5010 re-read, DocNumber fallback) run on raw errors first. */
  private async boundary<T>(operation: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      throw qboErrorToProviderError(err, operation);
    }
  }

  async exchangeCode(code: string, realmId: string): Promise<ConnectionTokens> {
    return this.boundary('QuickBooks token exchange', () => this.exchangeCodeRaw(code, realmId));
  }

  async refresh(refreshToken: string): Promise<ConnectionTokens> {
    return this.boundary('QuickBooks token refresh', () => this.refreshRaw(refreshToken));
  }

  async listRemoteCustomers(conn: AccountingConnection): Promise<RemoteCustomer[]> {
    return this.boundary('QuickBooks customer query', () => this.listRemoteCustomersRaw(conn));
  }

  async listRemoteItems(conn: AccountingConnection, query?: string): Promise<RemoteItem[]> {
    return this.boundary('QuickBooks item query', () => this.listRemoteItemsRaw(conn, query));
  }

  async fetchRealmSettings(conn: AccountingConnection): Promise<RealmSettings> {
    return this.boundary('fetchRealmSettings', () => this.fetchRealmSettingsRaw(conn));
  }

  async listRemoteIncomeAccounts(conn: AccountingConnection): Promise<RemoteIncomeAccount[]> {
    return this.boundary('QuickBooks income account query', () => this.listRemoteIncomeAccountsRaw(conn));
  }

  async upsertCustomer(conn: AccountingConnection, customer: AccountingCustomerPayload, mapping: AccountingEntityMapping | null): Promise<RemoteRef> {
    return this.boundary('QuickBooks customer upsert', () => this.upsertCustomerRaw(conn, customer, mapping));
  }

  async upsertItem(conn: AccountingConnection, item: AccountingItemPayload, mapping: AccountingEntityMapping | null): Promise<RemoteRef> {
    return this.boundary('QuickBooks item upsert', () => this.upsertItemRaw(conn, item, mapping));
  }

  async pushInvoice(
    conn: AccountingConnection,
    invoice: AccountingInvoicePayload,
    lineMappings: readonly AccountingInvoiceLineMapping[],
    hooks: AccountingInvoicePushHooks = {},
  ): Promise<InvoicePushResult> {
    return this.boundary('QuickBooks invoice push', () => this.pushInvoiceRaw(conn, invoice, lineMappings, hooks));
  }

  async voidInvoice(conn: AccountingConnection, invoice: AccountingVoidInvoicePayload, mapping: AccountingEntityMapping): Promise<InvoiceVoidResult> {
    return this.boundary('QuickBooks invoice void', () => this.voidInvoiceRaw(conn, invoice, mapping));
  }

  /** The live invoice an unconfirmed push left behind, for a void (#15344). */
  async findRemoteInvoice(conn: AccountingConnection, _invoiceId: string, hint: RemoteInvoiceHint): Promise<{ id: string; remoteVersion?: string } | null> {
    return this.boundary('QuickBooks invoice lookup', async () => {
      // The organization may have been mapped to another customer since, or to none now.
      if (!hint.docNumber || !hint.customerId) throw nothingToCompare('quickbooks');
      const want = { number: hint.docNumber, customerId: hint.customerId, currencyCode: hint.currencyCode, subtotal: hint.subtotal };
      const found = settleForVoid('quickbooks', await this.lookForInvoice(conn, want, hint.txnDate, hint.linkedElsewhere, { alsoWhenNothingHasTheNumber: true }), want);
      return found ? { id: found.id, ...(found.version ? { remoteVersion: found.version } : {}) } : null;
    });
  }

  /** One invoice as it is in QuickBooks now, or null (#15344). */
  async getRemoteInvoice(conn: AccountingConnection, remoteId: string): Promise<BookInvoice | null> {
    return this.boundary('QuickBooks invoice read', async () => {
      try {
        return describeQboInvoice(await this.readLiveInvoice(conn, remoteId), conn);
      } catch (err) {
        if (isQboObjectNotFound(err)) return null;
        throw err;
      }
    });
  }

  async postFeeEntry(conn:AccountingConnection,entry:AccountingFeeEntryPayload,hooks:import('./types').AccountingFeeEntryHooks={}):Promise<RemoteRef>{
    return this.boundary('QuickBooks fee entry',async()=>{
      validateFeeEntry('quickbooks',entry);
      const entity=entry.direction==='receipt'?'SalesReceipt':'RefundReceipt';
      const doc=feeEntryDocumentNumber(entry);
      type Row={Id?:string;SyncToken?:string;PrivateNote?:string;TotalAmt?:number;CustomerRef?:{value?:string};CurrencyRef?:{value?:string}};
      const query=`select * from ${entity} where DocNumber = '${doc}' maxresults 2`;
      const adopted=await findFeeEntry('quickbooks',entry,async()=>{
      const found=await this.qboRequest<{QueryResponse?:{SalesReceipt?:Row[];RefundReceipt?:Row[]}}>(conn,
        `query?query=${encodeURIComponent(query)}&minorversion=${QBO_API_MINOR_VERSION}`,'QuickBooks fee lookup');
      if(!found.QueryResponse)throw feeEntryError('quickbooks','Fee lookup could not be enumerated','transient');
      return adoptFeeEntry('quickbooks',entry,(found.QueryResponse[entity]??[]).map(row=>({
        id:row.Id??'',marker:row.PrivateNote??'',amount:String(row.TotalAmt),customerId:row.CustomerRef?.value??'',
        currency:row.CurrencyRef?.value??conn.homeCurrency??'',remoteVersion:row.SyncToken,
      })));
      });
      if(adopted)return adopted;
      // Adoption remains possible even when the old payload lacks a cash account.
      if(!entry.bankAccountRef)throw feeEntryError('quickbooks','Choose a processing fee payment account in Integrations');
      const response=await this.boundary('QuickBooks fee create',()=>this.qboRequest<{SalesReceipt?:Row;RefundReceipt?:Row}>(conn,
        `${entity.toLowerCase()}?minorversion=${QBO_API_MINOR_VERSION}&requestid=${encodeURIComponent(entry.operationId)}`,
        'QuickBooks fee create',{method:'POST',body:JSON.stringify({DocNumber:doc,PrivateNote:feeEntryMarker(entry),
          CustomerRef:{value:entry.remoteCustomerId},TxnDate:entry.txnDate,
          ...(entry.bankAccountRef?{DepositToAccountRef:{value:entry.bankAccountRef}}:{}),
          Line:[{Amount:Number(entry.amount),DetailType:'SalesItemLineDetail',Description:'Payment processing fee',
            SalesItemLineDetail:{ItemRef:{value:entry.incomeRef},Qty:1,UnitPrice:Number(entry.amount),TaxCodeRef:{value:'NON'}}}],
        })},hooks.beforeCreate));
      const row=response[entity];
      if(!row?.Id)throw feeEntryError('quickbooks','Fee response omitted its id','transient');
      return {id:row.Id,remoteVersion:row.SyncToken};
    });
  }

  async createPayment(conn: AccountingConnection, payment: AccountingPaymentPayload): Promise<RemoteRef> {
    return this.boundary('QuickBooks payment create', () => this.createPaymentRaw(conn, payment));
  }

  async deletePayment(conn: AccountingConnection, payment: AccountingDeletePaymentPayload): Promise<PaymentDeleteResult> {
    return this.boundary('QuickBooks payment delete', () => this.deletePaymentRaw(conn, payment));
  }

  /**
   * QuickBooks change data capture. The returned `cursor` is the instant the
   * CDC window ends. QBO's `/cdc` answers only for the last
   * `QBO_CDC_LOOKBACK_DAYS` (30) days, so a stored cursor older than that is
   * clamped to the floor (the skipped range is reported, never silently
   * dropped), and an entity the CDC response truncated is backfilled through
   * the paging `/query` endpoint — `overflowed` is set when that backfill
   * could not drain it.
   */
  async reconcileChanges(conn: AccountingConnection, sinceCursor: Date | null): Promise<ChangeSet> {
    return this.boundary('QuickBooks change data capture', () => this.reconcileChangesRaw(conn, sinceCursor));
  }

  private async exchangeCodeRaw(code: string, realmId: string): Promise<ConnectionTokens> {
    // Refused before the code is spent: the id goes into the confirmation path.
    assertQboRealmId(realmId);
    const tokens = await this.requestTokens('authorization_code', { code, realmId });
    // The callback's realmId is a query value. Only the provider can say the
    // grant is for that company, so nothing is returned (and nothing stored)
    // until it answers a read of that company with the token just issued.
    await this.confirmCompanyRaw(tokens.accessToken, realmId);
    return tokens;
  }

  /**
   * Read `companyinfo/<realmId>` with `accessToken`. The confirmation relies on
   * QuickBooks refusing (401/403) a token used for a company it was not issued
   * for; that answer has not been confirmed against QuickBooks itself. No call
   * slot: there is no connection row yet, like the token request itself.
   */
  private async confirmCompanyRaw(accessToken: string, realmId: string): Promise<void> {
    assertQboRealmId(realmId);
    const url = `${qboApiBase(this.connectEnvironment())}${qboCompanyInfoPath(realmId)}?minorversion=${QBO_API_MINOR_VERSION}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('QuickBooks company confirmation timed out')), QBO_PREFERENCES_TIMEOUT_MS);
    // The deadline covers the body too: headers can arrive and the body stall,
    // and the OAuth callback waits on this answer.
    try {
      await this.confirmCompanyResponseRaw(url, accessToken, controller);
    } finally {
      clearTimeout(timer);
    }
  }

  private async confirmCompanyResponseRaw(url: string, accessToken: string, controller: AbortController): Promise<void> {
    const response = await runOutsideDbContext(() =>
      fetch(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        signal: controller.signal,
      })
    );

    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => {});
      throw new AccountingCompanyNotConfirmedError({ provider: 'quickbooks', reason: 'refused', httpStatus: response.status });
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw Object.assign(new Error(`QuickBooks company confirmation failed with ${response.status}`), {
        status: response.status,
        retryAfterMs: response.status === 429
          ? parseRetryAfterMs(response.headers.get('retry-after')) ?? 60_000
          : undefined,
      });
    }
    let parsed: { CompanyInfo?: unknown };
    try {
      parsed = await response.json() as { CompanyInfo?: unknown };
    } catch {
      // A body cut off by the deadline is a timeout, not an answer.
      if (controller.signal.aborted) throw controller.signal.reason;
      parsed = {};
    }
    if (!parsed.CompanyInfo || typeof parsed.CompanyInfo !== 'object') {
      throw new AccountingCompanyNotConfirmedError({ provider: 'quickbooks', reason: 'unexpected_response', httpStatus: response.status });
    }
  }

  private async refreshRaw(refreshToken: string): Promise<ConnectionTokens> {
    return this.requestTokens('refresh_token', { refreshToken, realmId: '' });
  }

  // NOTE: assumes `conn.accessToken` is already a VALID token. Callers must
  // resolve it via getValidAccessToken(db, conn) first (which refreshes +
  // persists rotation) — this method stays pure HTTP and issues no DB queries.
  private async listRemoteCustomersRaw(conn: AccountingConnection): Promise<RemoteCustomer[]> {
    const customers: RemoteCustomer[] = [];
    let startPosition = 1;

    // Page until a short page (< page size) signals the end.
    for (;;) {
      const query = `SELECT * FROM Customer STARTPOSITION ${startPosition} MAXRESULTS ${QBO_QUERY_PAGE_SIZE}`;
      const parsed = await this.qboRequest<{ QueryResponse?: { Customer?: QboRawCustomer[] } }>(
        conn,
        `query?query=${encodeURIComponent(query)}&minorversion=${QBO_API_MINOR_VERSION}`,
        'QuickBooks customer query',
      );
      const page = parsed.QueryResponse?.Customer ?? [];
      for (const raw of page) customers.push(mapQboCustomer(raw));
      if (page.length < QBO_QUERY_PAGE_SIZE) break;
      startPosition += QBO_QUERY_PAGE_SIZE;
    }

    return customers;
  }

  private async listRemoteItemsRaw(conn: AccountingConnection, _query?: string): Promise<RemoteItem[]> {
    const items: RemoteItem[] = [];
    let startPosition = 1;
    for (;;) {
      const query = `SELECT * FROM Item STARTPOSITION ${startPosition} MAXRESULTS ${QBO_QUERY_PAGE_SIZE}`;
      const parsed = await this.qboRequest<{ QueryResponse?: { Item?: QboRawItem[] } }>(
        conn,
        `query?query=${encodeURIComponent(query)}&minorversion=${QBO_API_MINOR_VERSION}`,
        'QuickBooks item query',
      );
      const page = parsed.QueryResponse?.Item ?? [];
      items.push(...page.map(mapRemoteItem));
      if (page.length < QBO_QUERY_PAGE_SIZE) break;
      startPosition += QBO_QUERY_PAGE_SIZE;
    }
    return items;
  }

  // NOTE: like listRemoteCustomers, this assumes `conn.accessToken` is already
  // valid and issues no DB queries. The fetch runs OUTSIDE any DB context so a
  // QBO round-trip never holds a pooled connection (#1105 class).
  private async fetchRealmSettingsRaw(conn: AccountingConnection): Promise<RealmSettings> {
    if (!conn.realmId) throw new Error('QuickBooks connection is missing a realmId');
    if (!conn.accessToken) throw new Error('QuickBooks connection is missing an access token');

    // Preferences is an API call on the realm, so it takes the same call slot
    // as `qboRequest` (Xero W01). A refusal throws `rate_limited` before any
    // fetch; the OAuth callback's capture is non-fatal, so it treats that like
    // any other failed capture. The abort budget starts inside the slot and so
    // times the Intuit round trip only.
    return withProviderCallSlot('quickbooks', this.limits.rate, conn.id, async () => {
      const url = `${qboApiBase(conn.environment)}/v3/company/${conn.realmId}/preferences?minorversion=${QBO_API_MINOR_VERSION}`;
      // An explicit controller rather than AbortSignal.timeout so the timer is
      // cleared on the normal path and the abort reason is a sanitized error.
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(preferencesError(null, 'timed out')),
        QBO_PREFERENCES_TIMEOUT_MS,
      );
      // The deadline covers the body too: headers can arrive and the body stall.
      try {
        return await this.readRealmPreferencesRaw(url, conn, controller);
      } finally {
        clearTimeout(timer);
      }
    });
  }

  private async readRealmPreferencesRaw(url: string, conn: AccountingConnection, controller: AbortController): Promise<RealmSettings> {
    const response = await runOutsideDbContext(() =>
      fetch(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${conn.accessToken}`,
          Accept: 'application/json',
        },
        signal: controller.signal,
      })
    );

    if (!response.ok) {
      // Sanitized, unlike listRemoteCustomers. The body is never read — but it
      // must still be discarded, or undici holds the connection open until GC.
      await response.body?.cancel().catch(() => {});
      throw preferencesError(response.status, 'failed');
    }

    // Guarded: a proxy/WAF can answer 200 with an HTML page, and the SyntaxError
    // from an unguarded .json() embeds a snippet of that body in its message —
    // which the OAuth callback would hand straight to captureException, defeating
    // the sanitization above.
    let parsed: QboRawPreferences;
    try {
      parsed = await response.json() as QboRawPreferences;
    } catch {
      // A body cut off by the deadline is a timeout, not a non-JSON answer.
      if (controller.signal.aborted) throw controller.signal.reason;
      throw preferencesError(response.status, 'returned a non-JSON body');
    }
    return {
      homeCurrency: mapQboHomeCurrency(parsed),
      multiCurrencyEnabled: mapQboMultiCurrencyEnabled(parsed),
    };
  }

  private async listRemoteIncomeAccountsRaw(conn: AccountingConnection): Promise<RemoteIncomeAccount[]> {
    const accounts: RemoteIncomeAccount[] = [];
    let startPosition = 1;
    for (;;) {
      const query = `SELECT * FROM Account WHERE AccountType = 'Income' AND Active = true STARTPOSITION ${startPosition} MAXRESULTS ${QBO_QUERY_PAGE_SIZE}`;
      const parsed = await this.qboRequest<{ QueryResponse?: { Account?: QboRawAccount[] } }>(
        conn,
        `query?query=${encodeURIComponent(query)}&minorversion=${QBO_API_MINOR_VERSION}`,
        'QuickBooks income account query',
      );
      const page = parsed.QueryResponse?.Account ?? [];
      accounts.push(...page.map(mapRemoteIncomeAccount));
      if (page.length < QBO_QUERY_PAGE_SIZE) break;
      startPosition += QBO_QUERY_PAGE_SIZE;
    }
    return accounts;
  }

  private async upsertCustomerRaw(
    conn: AccountingConnection,
    customer: AccountingCustomerPayload,
    mapping: AccountingEntityMapping | null,
  ): Promise<RemoteRef> {
    // CurrencyRef is deliberately NOT sent — sending it to a single-currency
    // realm is a QBO error, so the realm default is what a create gets. What
    // makes that safe is the CREATE-path guard in accountingMappingService.ts
    // (`assertCreateCurrencyMatchesRealm`, called from `syncMappedEntity`
    // before this method is reached): it refuses to create a Customer/Item
    // whose Breeze-stamped currency is not the connection's captured
    // `homeCurrency`, and refuses outright when that home currency is unknown.
    // Phase C's `assertAccountingInvoicePushCurrency` is the matching guard on
    // the invoice-push path; neither one gates an UPDATE, because QBO fixes
    // CurrencyRef at creation and a sparse update cannot change it.
    const fields = {
      DisplayName: customer.displayName,
      CompanyName: customer.companyName,
      PrimaryEmailAddr: customer.billingEmail ? { Address: customer.billingEmail } : undefined,
      PrimaryPhone: customer.phone ? { FreeFormNumber: customer.phone } : undefined,
      PrimaryTaxIdentifier: customer.taxId ?? undefined,
      BillAddr: mapAddressToQbo(customer.billAddr),
      ShipAddr: mapAddressToQbo(customer.shipAddr),
    };
    // CREATE retries can follow a lost response after QuickBooks committed.
    // Reuse the entity's key (45 chars for UUIDs); sparse updates target Id.
    const requestId = mapping ? '' : `&requestid=${encodeURIComponent(`customer-${customer.organizationId}`)}`;
    const parsed = await this.upsertEntity<{ Customer?: QboRawCustomer }>(conn, {
      entity: 'customer',
      requestId,
      label: 'QuickBooks customer upsert',
      fields,
      mapping,
      readSyncToken: (id) => this.readEntitySyncToken(conn, 'Customer', id),
    });
    if (!parsed.Customer?.Id) throw new Error('QuickBooks customer response was missing an Id');
    return {
      id: parsed.Customer.Id,
      remoteVersion: parsed.Customer.SyncToken,
      currencyCode: parsed.Customer.CurrencyRef?.value || undefined,
      billAddr: mapQboAddress(parsed.Customer.BillAddr),
      shipAddr: mapQboAddress(parsed.Customer.ShipAddr),
    };
  }

  private async upsertItemRaw(
    conn: AccountingConnection,
    item: AccountingItemPayload,
    mapping: AccountingEntityMapping | null,
  ): Promise<RemoteRef> {
    if (!mapping && !item.incomeAccountRef) {
      throw new Error('QuickBooks Item creation requires an income account');
    }
    const fields = {
      Name: item.name,
      Sku: item.sku,
      Description: item.description ?? undefined,
      Type: item.type,
      // The seam carries a major-unit decimal string (spec §12); QBO wants a
      // JSON number.
      UnitPrice: Number(item.unitPrice),
      Taxable: item.taxable,
      Active: item.active,
      IncomeAccountRef: item.incomeAccountRef ? { value: item.incomeAccountRef } : undefined,
    };
    // Same CREATE retry protection as Customers, with a distinct entity prefix.
    const requestId = mapping ? '' : `&requestid=${encodeURIComponent(`item-${item.catalogItemId}`)}`;
    const parsed = await this.upsertEntity<{ Item?: QboRawItem }>(conn, {
      entity: 'item',
      requestId,
      label: 'QuickBooks item upsert',
      fields,
      mapping,
      readSyncToken: (id) => this.readEntitySyncToken(conn, 'Item', id),
    });
    if (!parsed.Item?.Id) throw new Error('QuickBooks item response was missing an Id');
    return { id: parsed.Item.Id, remoteVersion: parsed.Item.SyncToken };
  }

  /**
   * One Customer/Item write. A CREATE is a single POST. An UPDATE is a sparse
   * POST against the mapping's Id at a SyncToken that Breeze does NOT treat as
   * authoritative (#7134):
   *   - no stored token (a mapping backfilled from a QuickBooks import, or one
   *     confirmed before tokens were captured) → read the live one first;
   *   - a 5010 stale-object fault (someone edited the record in QuickBooks) →
   *     re-read the live token and retry exactly once, same discipline as
   *     `pushInvoice`; a second stale fault escapes as the retryable error it is.
   * The caller persists the SyncToken QuickBooks returns, so a healed mapping
   * stays healed.
   */
  private async upsertEntity<T>(
    conn: AccountingConnection,
    opts: {
      entity: 'customer' | 'item';
      requestId: string;
      label: string;
      fields: Record<string, unknown>;
      mapping: AccountingEntityMapping | null;
      readSyncToken: (remoteId: string) => Promise<string>;
    },
  ): Promise<T> {
    const { mapping } = opts;
    const post = (syncToken: string | null) => this.qboRequest<T>(
      conn,
      `${opts.entity}?minorversion=${QBO_API_MINOR_VERSION}${opts.requestId}`,
      opts.label,
      {
        method: 'POST',
        body: JSON.stringify(mapping
          ? { sparse: true, Id: mapping.remoteEntityId, SyncToken: syncToken, ...opts.fields }
          : opts.fields),
      },
    );
    if (!mapping) return post(null);

    const storedToken = mapping.remoteSyncToken ?? await opts.readSyncToken(mapping.remoteEntityId);
    try {
      return await post(storedToken);
    } catch (err) {
      if (!isQboStaleObject(err)) throw err;
      return post(await opts.readSyncToken(mapping.remoteEntityId));
    }
  }

  /**
   * The current SyncToken of a QuickBooks Customer or Item. A 2xx body without
   * one is malformed and THROWS rather than sending a write QuickBooks is
   * guaranteed to reject.
   */
  private async readEntitySyncToken(
    conn: AccountingConnection,
    entity: 'Customer' | 'Item',
    remoteId: string,
  ): Promise<string> {
    const parsed = await this.qboRequest<Partial<Record<'Customer' | 'Item', { SyncToken?: string }>>>(
      conn,
      `${entity.toLowerCase()}/${encodeURIComponent(remoteId)}?minorversion=${QBO_API_MINOR_VERSION}`,
      `QuickBooks ${entity.toLowerCase()} read`,
    );
    const token = parsed[entity]?.SyncToken;
    if (!token) throw new Error(`QuickBooks ${entity.toLowerCase()} read returned no SyncToken`);
    return token;
  }

  private async queryInvoices(conn: AccountingConnection, where: string): Promise<QboRawInvoice[]> {
    const query = `select * from Invoice where ${where} maxresults ${QBO_INVOICE_LOOKUP_MAX}`;
    const parsed = await this.qboRequest<{ QueryResponse?: { Invoice?: QboRawInvoice[] } }>(
      conn, `query?query=${encodeURIComponent(query)}&minorversion=${QBO_API_MINOR_VERSION}`, 'QuickBooks invoice lookup',
    );
    // An answer without this envelope is not "nothing found": a create would follow it.
    if (!parsed.QueryResponse) throw new Error('QuickBooks invoice lookup returned an unexpected response');
    return (parsed.QueryResponse.Invoice ?? []).filter((i) => i.Id);
  }

  /**
   * What QuickBooks shows of an invoice that may be there already (#15344).
   *
   * QuickBooks keeps no Breeze id, so the number is the way in. But ours can be
   * there under a number that Breeze never learned: when somebody else has our
   * number, Breeze sends the invoice without one, and a company can let
   * QuickBooks number everything. Then an invoice of this customer with our day
   * and our money is a hint. It is no proof, so it only ever becomes a question.
   */
  private async lookForInvoice(
    conn: AccountingConnection, want: WantedInvoice, txnDate: string | null, linkedElsewhere: LinkedElsewhere,
    /** Our day is always read when somebody else has the number. */
    readOurDay: { alsoWhenNothingHasTheNumber: boolean },
  ): Promise<BookLook<BookInvoice>> {
    const literal = (value: string) => `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
    const describe = async (rows: QboRawInvoice[]) => {
      const elsewhere = await linkedElsewhere(rows.map((r) => r.Id));
      return rows.map((r) => ({ ...describeQboInvoice(r, conn), ofAnotherInvoice: elsewhere.has(r.Id) }));
    };
    const numbered = (await this.queryInvoices(conn, `DocNumber = ${literal(want.number)}`)).filter((i) => i.DocNumber === want.number);
    const match = matchByNumber(await describe(numbered), want);
    const readDay = match.kind === 'taken' || (match.kind === 'none' && readOurDay.alsoWhenNothingHasTheNumber);
    if (!readDay || !want.customerId || !txnDate) return { match, alike: [] };
    const ourDay = await this.queryInvoices(conn, `CustomerRef = ${literal(want.customerId)} and TxnDate = ${literal(txnDate)}`);
    return { match, alike: (await describe(ourDay)).filter((i) => !i.gone && !i.ofAnotherInvoice && i.number !== want.number
      && i.customerId === want.customerId && sameMoney(i, want)) };
  }

  private async pushInvoiceRaw(
    conn: AccountingConnection,
    invoice: AccountingInvoicePayload,
    lineMappings: readonly AccountingInvoiceLineMapping[],
    hooks: AccountingInvoicePushHooks,
  ): Promise<InvoicePushResult> {
    const mapping = invoice.mapping;
    if (mapping && !mapping.remoteSyncToken) {
      throw new Error('QuickBooks Invoice update requires the current SyncToken');
    }

    // An earlier create may have landed. `requestid` answers a repeat for 24
    // hours only; after that the same create makes a second invoice, so look first.
    const want: WantedInvoice | null = mapping || !invoice.docNumber ? null : {
      number: invoice.docNumber, customerId: invoice.customerRef.id, currencyCode: invoice.currencyCode, subtotal: invoice.subtotal,
    };
    const look = (w: WantedInvoice) => this.lookForInvoice(conn, w, invoice.txnDate, hooks.linkedElsewhere ?? (async () => new Set<string>()), {
      // Within a day the repeated create gets the first answer again, so no hint is needed.
      alsoWhenNothingHasTheNumber: hooks.earlierCreate !== undefined && (hooks.earlierCreate.expired || hooks.earlierCreate.asked),
    });
    if (want && (hooks.earlierCreate || hooks.createDespite)) {
      const landed = settleLook('quickbooks', await look(want), want, hooks);
      if (landed) return bookToPushResult(landed);
    }

    const lineMappingByLineId = new Map(lineMappings.map((m) => [m.invoiceLineId, m]));
    const lines = invoice.lines.map((line) => {
      const itemRef = lineMappingByLineId.get(line.invoiceLineId)?.remoteItemRef;
      return {
        DetailType: 'SalesItemLineDetail',
        // The wire-time Number() conversion — storage stays a major-unit
        // decimal string (spec §12); QBO wants a JSON number.
        Amount: Number(line.lineTotal),
        // #8605: sent verbatim within QuickBooks' 4000-character limit (no
        // trim, so every fitting description is unchanged). An over-limit one
        // is truncated before the worked-vs-billed suffix, which stays whole;
        // previously it was sent whole and QuickBooks refused the invoice.
        Description: capWithSuffix(line.description, line.descriptionSuffix ?? '', QBO_LINE_DESCRIPTION_MAX),
        SalesItemLineDetail: {
          // #8605: Intuit SalesItemLineDetail.ServiceDate (optional Date, "Date
          // when the service is performed"). Present only when the invoice's
          // frozen line detail shows dates; the date stays out of the text.
          ...(line.serviceDate ? { ServiceDate: line.serviceDate } : {}),
          ItemRef: itemRef ? { value: itemRef.id } : undefined,
          Qty: Number(line.quantity),
          UnitPrice: Number(line.unitPrice),
          TaxCodeRef: { value: line.taxable ? 'TAX' : 'NON' },
        },
      };
    });

    const buildBody = (includeDocNumber: boolean, syncToken: string | null) => ({
      ...(mapping ? {
        sparse: true,
        Id: mapping.remoteEntityId,
        SyncToken: syncToken,
      } : {}),
      ...(includeDocNumber && invoice.docNumber ? { DocNumber: invoice.docNumber } : {}),
      TxnDate: invoice.txnDate,
      DueDate: invoice.dueDate ?? undefined,
      CustomerRef: { value: invoice.customerRef.id },
      Line: lines,
      // CurrencyRef is deliberately NEVER sent — mirrors upsertCustomer's
      // create-path guard: sending it to a single-currency realm is a QBO
      // error, and the currency contract is enforced by the coordinator's
      // assertAccountingInvoicePushCurrency BEFORE this method is reached
      // (Phase C, multi-currency §11), not by this transport.
      ...(conn.defaultTaxCodeRef ? {
        TxnTaxDetail: {
          TxnTaxCodeRef: { value: conn.defaultTaxCodeRef },
          TotalTax: Number(invoice.taxTotal),
        },
      } : {}),
    });

    // Idempotency key for CREATE only (review finding, Phase C Task 3 fix
    // round). A network-level retry of a create request that actually landed
    // — the response was lost, not the write — must not mint a second
    // QuickBooks invoice: QBO recognizes the same `requestid` for a rolling
    // 24h window and returns the ORIGINAL response instead of creating again.
    // A sparse UPDATE doesn't need this: it targets an existing Id +
    // SyncToken, and a stale SyncToken (the only way a retried update could
    // double-apply) is rejected outright by QBO. Deterministic per Breeze
    // invoice — every retry of the SAME invoice's create (including the
    // DocNumber-stripped retry below, still logically the same create) reuses
    // the identical key — and well under QBO's 50-char cap (a uuid is 36).
    const createRequestId = invoice.invoiceId;
    const invoicePath = (includeRequestId: boolean) => {
      const base = `invoice?minorversion=${QBO_API_MINOR_VERSION}`;
      return includeRequestId ? `${base}&requestid=${encodeURIComponent(createRequestId)}` : base;
    };

    const send = async (includeDocNumber: boolean, syncToken: string | null): Promise<{ Invoice?: QboRawInvoice }> => {
      try {
        return await this.qboRequest<{ Invoice?: QboRawInvoice }>(
          conn,
          invoicePath(!mapping),
          'QuickBooks invoice push',
          { method: 'POST', body: JSON.stringify(buildBody(includeDocNumber, syncToken)) },
          mapping ? undefined : hooks.beforeCreate,
        );
      } catch (err) {
        if (!mapping && isQboClearRefusal(err)) hooks.createRefused?.();
        throw err;
      }
    };
    // One full push attempt at a given SyncToken, including the
    // DocNumber-duplicate fallback (which is about the document number, not the
    // revision, so it lives inside the attempt rather than around it).
    const attempt = async (syncToken: string | null): Promise<{ Invoice?: QboRawInvoice } | { landed: BookInvoice }> => {
      try {
        return await send(true, syncToken);
      } catch (err) {
        const e = err as Error & { status?: number; body?: string };
        // A single retry WITHOUT DocNumber on a 400 Duplicate Document Number
        // fault: QBO already holds a document under that number (e.g. a prior
        // attempt that actually succeeded but whose response was lost), so
        // retrying with the same number would loop forever — let QBO assign one.
        if (e.status === 400 && invoice.docNumber && typeof e.body === 'string' && /Duplicate Document Number/i.test(e.body)) {
          // Whose number is it? Without ours, a create next to an invoice that
          // has our number and our customer would be a second invoice (#15344).
          const landed = want ? settleDuplicateNumber('quickbooks', await look(want), want, hooks) : null;
          if (landed) return { landed };
          // A retry is a later write than the one the caller checked its
          // destination for: the caller rechecks it before this one goes out.
          await hooks.beforeRetry?.();
          return await send(false, syncToken);
        }
        throw err;
      }
    };

    let parsed: { Invoice?: QboRawInvoice } | { landed: BookInvoice };
    try {
      parsed = await attempt(mapping ? mapping.remoteSyncToken : null);
    } catch (err) {
      // Stale SyncToken on a sparse UPDATE. Breeze's stored token is NOT
      // authoritative: QuickBooks bumps an Invoice's SyncToken every time a
      // Payment is applied to it or removed, so any invoice that has seen
      // payment activity would otherwise be permanently un-re-pushable (its
      // mapping stuck at sync_status='error', which also blocks the payment
      // fan-out with invoice_not_synced). Re-read the live revision and retry
      // exactly once — same discipline as deletePayment: an invoice somebody is
      // editing in a loop must not spin here, so a second stale fault escapes
      // as the retryable error it is. The CREATE path is untouched (a 5010
      // there is not about our revision, and a retry could duplicate).
      if (!mapping || !isQboStaleObject(err)) throw err;
      const freshSyncToken = await this.readInvoiceSyncToken(conn, mapping.remoteEntityId);
      await hooks.beforeRetry?.();
      parsed = await attempt(freshSyncToken);
    }

    if ('landed' in parsed) return bookToPushResult(parsed.landed);
    if (!parsed.Invoice?.Id) throw new Error('QuickBooks invoice response was missing an Id');
    return toQboInvoicePushResult(parsed.Invoice);
  }

  /**
   * The current SyncToken of a QuickBooks Invoice. A 2xx body without
   * `Invoice.SyncToken` is a malformed response and THROWS, rather than being
   * folded into a silent "no token" that would send a write QuickBooks is
   * guaranteed to reject again.
   *
   * Two callers: right after a 5010 stale-object fault (which has just proved
   * the Invoice exists), and `voidInvoice` on a mapping that stores no token at
   * all — there a 404 is the honest answer and propagates as such.
   */
  private async readInvoiceSyncToken(conn: AccountingConnection, remoteInvoiceId: string): Promise<string> {
    return (await this.readLiveInvoice(conn, remoteInvoiceId)).SyncToken;
  }

  private async readLiveInvoice(conn: AccountingConnection, remoteInvoiceId: string): Promise<QboRawInvoice & { SyncToken: string }> {
    const parsed = await this.qboRequest<{ Invoice?: QboRawInvoice }>(
      conn,
      `invoice/${encodeURIComponent(remoteInvoiceId)}?minorversion=${QBO_API_MINOR_VERSION}`,
      'QuickBooks invoice read',
    );
    if (!parsed.Invoice?.SyncToken) throw new Error('QuickBooks invoice read returned no SyncToken');
    return { ...parsed.Invoice, SyncToken: parsed.Invoice.SyncToken };
  }

  /**
   * Void a QuickBooks Invoice, returning the revision QuickBooks stamped on it
   * so the caller can persist it (a void bumps the SyncToken).
   *
   * SAME STALE-TOKEN DISCIPLINE AS `pushInvoice` (walk item 37, a Phase C bug
   * live on prod v0.110.0). Breeze's stored SyncToken is NOT authoritative:
   * QuickBooks bumps an Invoice's revision every time a Payment is applied to
   * it, so voiding a PAID invoice from Breeze always failed with a 400 on the
   * stored token and left the invoice mapping in error after five job
   * attempts. A 5010 is therefore re-read and retried EXACTLY ONCE. A second
   * stale fault escapes as the retryable error it is, rather than spinning
   * against somebody editing the invoice in a loop.
   *
   * A STALE TOKEN WAS NOT THE ONLY REASON A PAID INVOICE FAILED TO VOID
   * (#5180). An earlier revision of this comment claimed QuickBooks "does
   * permit voiding an invoice that has a payment applied — it just wants the
   * live revision". Production disproved that on 2026-09-06: with a live
   * revision QuickBooks still refused, because the invoice was settled by a
   * QuickBooks Payment. That refusal is a business RULE, so it is classified
   * terminal by the coordinator rather than retried. This body deliberately
   * does not handle it: the public wrapper's boundary classifies it
   * `payment_linked` (`isQboPaymentLinkedRefusal`, in `qboErrorToProviderError`)
   * and `voidInvoiceInAccounting` branches on that kind.
   *
   * A NULL stored token is likewise not a refusal any more. An adopted or
   * re-owned invoice mapping can legitimately carry none, and throwing left an
   * operator with no route to a QuickBooks void but doing it by hand; the live
   * revision is simply read first.
   *
   * An invoice that is no longer in QuickBooks (fault 610) is done: what the void
   * was for holds. The read says so, because 610 can also name something else that
   * the request touched.
   */
  private async voidInvoiceRaw(
    conn: AccountingConnection,
    _invoice: AccountingVoidInvoicePayload,
    mapping: AccountingEntityMapping,
  ): Promise<InvoiceVoidResult> {
    const voidAt = async (syncToken: string): Promise<InvoiceVoidResult> => {
      const parsed = await this.qboRequest<{ Invoice?: { SyncToken?: string } }>(
        conn,
        `invoice?operation=void&minorversion=${QBO_API_MINOR_VERSION}`,
        'QuickBooks invoice void',
        { method: 'POST', body: JSON.stringify({ Id: mapping.remoteEntityId, SyncToken: syncToken }) },
      );
      return { remoteVersion: parsed.Invoice?.SyncToken ?? null };
    };

    // At the live revision. An invoice that is void already is done: the answer
    // of an earlier void was lost, or somebody voided it in QuickBooks (#15344).
    const voidLive = async (): Promise<InvoiceVoidResult> => {
      const live = await this.readLiveInvoice(conn, mapping.remoteEntityId).catch((err: unknown) => {
        if (isQboObjectNotFound(err)) return null;
        throw err;
      });
      if (!live) return { remoteVersion: null };
      return isDeletedOrVoidedInvoice(live) ? { remoteVersion: live.SyncToken } : voidAt(live.SyncToken);
    };
    if (!mapping.remoteSyncToken) return await voidLive();
    try {
      return await voidAt(mapping.remoteSyncToken);
    } catch (err) {
      if (isQboStaleObject(err) || isQboObjectNotFound(err)) return await voidLive();
      // Any other refusal can also mean "void already". A payment on the
      // invoice (#5180) cannot, and a throttle or an outage says nothing. This
      // read is a second opinion only: if it fails, the refusal stands.
      if ((err as { status?: number }).status === 400 && !qboFaultOf(err).paymentLinked) {
        const live = await this.readLiveInvoice(conn, mapping.remoteEntityId).catch(() => null);
        if (live && isDeletedOrVoidedInvoice(live)) return { remoteVersion: live.SyncToken };
      }
      throw err;
    }
  }

  private async createPaymentRaw(conn: AccountingConnection, payment: AccountingPaymentPayload): Promise<RemoteRef> {
    // Idempotency key, exactly as pushInvoice's create path uses (`:663-678`):
    // QBO recognizes the same `requestid` for a rolling 24h window and returns
    // the ORIGINAL response rather than creating again, so a retry after a lost
    // response cannot double-book the customer's money.
    //
    // That replay is also a TRAP for a legitimate re-create. When a
    // Breeze-created Payment is deleted by hand in QuickBooks, the pull clears
    // the mapping's remote id and the invoice fan-out re-owns it for a new
    // create; with the bare payment id as the requestid QBO would replay the
    // original response, so the worker would report `pushed` and stamp the
    // mapping synced with the id of a Payment that no longer exists (sandbox
    // walk item 32). `push_generation` is bumped by that re-own, so the key
    // changes per OWNERSHIP while staying identical across BullMQ retries of
    // the same ownership — which is what the replay protection needs.
    // Generation 0 keeps the bare id, so nothing already in flight changes.
    // Still well under QBO's 50-char cap (a uuid is 36; `:g` + an integer).
    const requestId = payment.pushGeneration > 0
      ? `${payment.invoicePaymentId}:g${payment.pushGeneration}`
      : payment.invoicePaymentId;
    const path = `payment?minorversion=${QBO_API_MINOR_VERSION}`
      + `&requestid=${encodeURIComponent(requestId)}`;
    const parsed = await this.qboRequest<{ Payment?: { Id?: string; SyncToken?: string } }>(
      conn,
      path,
      'QuickBooks payment create',
      {
        method: 'POST',
        body: JSON.stringify({
          CustomerRef: { value: payment.remoteCustomerId },
          // Wire-time Number() only — storage stays a major-unit decimal string.
          TotalAmt: Number(payment.amount),
          TxnDate: payment.txnDate,
          ...(payment.reference ? { PaymentRefNum: payment.reference } : {}),
          PrivateNote: this.paymentMarker.embed(payment.reference, payment.marker),
          Line: [{
            Amount: Number(payment.amount),
            LinkedTxn: [{ TxnId: payment.remoteInvoiceId, TxnType: 'Invoice' }],
          }],
          // CurrencyRef is deliberately NEVER sent — same rule as pushInvoice
          // (`:650-654`): the coordinator asserted home-currency equality before
          // this method was reached, and sending it to a single-currency realm is
          // a QBO error. DepositToAccountRef is omitted so QuickBooks books the
          // receipt to Undeposited Funds and the bookkeeper records the processor
          // fee at deposit time (spec decision 8). PaymentMethodRef needs a
          // per-realm PaymentMethod list Breeze does not fetch.
        }),
      },
    );
    if (!parsed.Payment?.Id) throw new Error('QuickBooks payment response was missing an Id');
    return { id: parsed.Payment.Id, remoteVersion: parsed.Payment.SyncToken };
  }

  private async deletePaymentRaw(
    conn: AccountingConnection,
    payment: AccountingDeletePaymentPayload,
  ): Promise<PaymentDeleteResult> {
    let syncToken = payment.remoteVersion;
    // No token held (an adoption that never read one) — fetch one before trying.
    if (syncToken === null) {
      const fresh = await this.readPaymentSyncToken(conn, payment.remotePaymentId);
      if (!fresh.found) return 'already_absent';
      syncToken = fresh.syncToken;
    }

    try {
      await this.postPaymentDelete(conn, payment.remotePaymentId, syncToken);
      return 'deleted';
    } catch (err) {
      if (isQboObjectNotFound(err)) return 'already_absent';
      if (!isQboStaleObject(err)) throw err;
      // Stale token means the Payment STILL EXISTS with a newer revision (spec
      // decision 12). Read it once, retry once, then let the error out as
      // retryable — a Payment somebody is editing in a loop must not spin here.
      const fresh = await this.readPaymentSyncToken(conn, payment.remotePaymentId);
      if (!fresh.found) return 'already_absent';
      try {
        await this.postPaymentDelete(conn, payment.remotePaymentId, fresh.syncToken);
        return 'deleted';
      } catch (retryErr) {
        if (isQboObjectNotFound(retryErr)) return 'already_absent';
        throw retryErr;
      }
    }
  }

  /**
   * The current SyncToken for a Payment, or `{ found: false }` ONLY when
   * QuickBooks reports fault 610 (the object genuinely does not exist). A 2xx
   * response whose body lacks `Payment.SyncToken` is a malformed response, not
   * absence — throwing here (rather than folding it into `found: false`)
   * matters because a 5010 stale-object fault just PROVED the Payment exists;
   * silently reporting `already_absent` right after that would be
   * self-contradictory and would let a real delete request go unissued on a
   * money path.
   */
  private async readPaymentSyncToken(
    conn: AccountingConnection,
    remotePaymentId: string,
  ): Promise<{ found: false } | { found: true; syncToken: string }> {
    try {
      const parsed = await this.qboRequest<{ Payment?: { SyncToken?: string } }>(
        conn,
        `payment/${encodeURIComponent(remotePaymentId)}?minorversion=${QBO_API_MINOR_VERSION}`,
        'QuickBooks payment read',
      );
      if (!parsed.Payment?.SyncToken) throw new Error('QuickBooks payment read returned no SyncToken');
      return { found: true, syncToken: parsed.Payment.SyncToken };
    } catch (err) {
      if (isQboObjectNotFound(err)) return { found: false };
      throw err;
    }
  }

  private async postPaymentDelete(conn: AccountingConnection, remotePaymentId: string, syncToken: string): Promise<void> {
    const parsed = await this.qboRequest<{ Payment?: { Id?: string; status?: string } }>(
      conn,
      `payment?operation=delete&minorversion=${QBO_API_MINOR_VERSION}`,
      'QuickBooks payment delete',
      { method: 'POST', body: JSON.stringify({ Id: remotePaymentId, SyncToken: syncToken }) },
    );
    // Same discipline as createPayment: a 2xx with a body that does not
    // actually confirm the delete must not be reported as success. BOTH signals
    // are required, so this is an OR — the AND it used to be accepted a body
    // carrying only one of them (an Id with no `Deleted` status is what QBO
    // returns for an ordinary READ, which is exactly the response a mis-routed
    // request would produce) and reported a delete that never happened.
    if (!parsed.Payment?.Id || parsed.Payment?.status !== 'Deleted') {
      throw new Error('QuickBooks payment delete response did not confirm deletion');
    }
  }

  private async reconcileChangesRaw(conn: AccountingConnection, sinceCursor: Date | null): Promise<ChangeSet> {
    const now = new Date();
    const epoch = new Date(0);
    const lookbackFloor = new Date(now.getTime() - QBO_CDC_LOOKBACK_DAYS * 24 * 3600_000);
    const windowStart = new Date(Math.max(
      (sinceCursor ?? epoch).getTime(),
      (conn.createdAt ?? epoch).getTime(),
      lookbackFloor.getTime(),
    ));
    const from = new Date(windowStart.getTime() - QBO_CDC_CURSOR_SLACK_MS);

    // The floor SILENTLY moved the window forward (finding H). QBO's CDC cannot
    // answer for anything older than 30 days, so the span between the stored
    // cursor and the floor is unreadable AND will never be swept again once the
    // cursor advances past it — a connection that was paused, disconnected or
    // wedged for a month resumes with a hole nobody is told about. Once per run,
    // and never on a first run: a null cursor is a new connection, not a gap.
    if (sinceCursor !== null && sinceCursor.getTime() < lookbackFloor.getTime()) {
      const skippedDays = Math.floor((lookbackFloor.getTime() - sinceCursor.getTime()) / (24 * 3600_000));
      console.warn(
        '[QuickbooksProvider] CDC cursor is older than the 30-day lookback floor; the skipped range can never be read',
        `connectionId=${conn.id}`,
        `cursor=${sinceCursor.toISOString()}`,
        `floor=${lookbackFloor.toISOString()}`,
        `skippedDays=${skippedDays}`,
      );
      captureException(
        new Error(
          `QuickBooks CDC cursor predates the 30-day lookback floor by ~${skippedDays} day(s) — `
          + 'changes in that range cannot be reconciled',
        ),
        undefined,
        {
          // #5193: `op` and `skippedDays` have no allowlisted equivalent, so
          // dropped rather than inventing new allowlist entries —
          // `accounting_connection_id` is what actually finds this
          // connection for triage.
          service: 'quickbooksProvider',
          accounting_connection_id: conn.id,
        },
      );
    }

    const window = await this.fetchCdcWindow(conn, from);

    // Entities QBO truncated are re-enumerated through /query (finding A). A
    // backfill that itself fails or hits the page cap leaves `overflowed` set,
    // which the worker treats as DIRTY: the cursor is held and the window
    // replays, rather than silently losing everything QBO withheld.
    let overflowed = false;
    for (const entity of window.overflowedEntities) {
      const filled = await this.backfillOverflowedEntity(conn, entity, from);
      if (!filled) { overflowed = true; continue; }
      mergeQueryBackfill(window, entity, filled, conn);
    }

    return {
      // Prefer QBO's own server clock (spec: "the response's server time, not
      // ours") so the next cursor never advances past what QBO actually
      // observed; fall back to our local `now` when the response omitted or
      // failed to report `time` (already covered by the 5-min re-read slack).
      // Deliberately the CDC read's time, not a later /query page's: the CDC
      // read is the earliest observation in the run.
      cursor: window.responseTime ?? now,
      payments: window.payments,
      deletedPayments: window.deletedPayments,
      unappliedPayments: window.unappliedPayments,
      deletedInvoices: window.deletedInvoices,
      overflowed,
    };
  }

  // One CDC request. QBO's /cdc endpoint has NO upper-bound parameter and no
  // paging cursor of its own — it always returns everything since
  // `changedSince`, truncated at the realm's own limit — so this issues exactly
  // one request and reports which entities came back truncated.
  private async fetchCdcWindow(conn: AccountingConnection, from: Date): Promise<CdcWindowResult> {
    const params = new URLSearchParams({
      entities: 'Payment,Invoice',
      changedSince: from.toISOString(),
      minorversion: QBO_API_MINOR_VERSION,
    });
    const parsed = await this.qboRequest<QboCdcResponse>(
      conn,
      `cdc?${params.toString()}`,
      'QuickBooks change data capture',
    );

    const payments: ChangeSetPaymentLine[] = [];
    const deletedPayments: string[] = [];
    const unappliedPayments: string[] = [];
    const deletedInvoices: string[] = [];
    const overflowedEntities = new Set<CdcEntity>();

    for (const block of parsed.CDCResponse?.[0]?.QueryResponse ?? []) {
      const totalCount = block.totalCount;

      for (const raw of block.Payment ?? []) {
        // `status: "Deleted"` is the ONE deletion signal. A Payment QBO voided
        // or unapplied is still there, and treating it as deleted re-pushed a
        // duplicate through the fan-out (finding C1).
        if (raw.status === 'Deleted') { deletedPayments.push(raw.Id); continue; }
        const lines = mapQboCdcPayment(raw, conn);
        if (lines.length === 0) { unappliedPayments.push(raw.Id); continue; }
        payments.push(...lines);
      }
      if (totalCount !== undefined && totalCount > (block.Payment?.length ?? 0) && block.Payment) {
        overflowedEntities.add('Payment');
      }

      for (const raw of block.Invoice ?? []) {
        if (isDeletedOrVoidedInvoice(raw)) deletedInvoices.push(raw.Id);
      }
      if (totalCount !== undefined && totalCount > (block.Invoice?.length ?? 0) && block.Invoice) {
        overflowedEntities.add('Invoice');
      }
    }

    return {
      payments, deletedPayments, unappliedPayments, deletedInvoices,
      overflowedEntities: [...overflowedEntities],
      responseTime: parseCdcResponseTime(parsed.time),
    };
  }

  /**
   * Re-enumerate ONE truncated entity through the `/query` endpoint, which —
   * unlike `/cdc` — really does page.
   *
   * Returns null when the enumeration could not be completed (a QBO error, or
   * the page cap): the caller then reports `overflowed` and the worker holds
   * the cursor. Returns the full row set otherwise.
   *
   * `/query` never returns DELETED entities, so the CDC deletion lists are kept
   * verbatim and only additions/edits are merged (a void still shows up here,
   * because QBO keeps voided rows queryable with zeroed amounts).
   */
  private async backfillOverflowedEntity(
    conn: AccountingConnection,
    entity: CdcEntity,
    from: Date,
  ): Promise<QboRawCdcPayment[] | QboRawCdcInvoice[] | null> {
    const rows: Array<QboRawCdcPayment | QboRawCdcInvoice> = [];
    let startPosition = 1;

    for (let page = 0; page < QBO_CDC_QUERY_MAX_PAGES; page++) {
      const query = `select * from ${entity} where MetaData.LastUpdatedTime >= '${from.toISOString()}'`
        + ` orderby MetaData.LastUpdatedTime startposition ${startPosition} maxresults ${QBO_QUERY_PAGE_SIZE}`;
      let parsed: { QueryResponse?: { Payment?: QboRawCdcPayment[]; Invoice?: QboRawCdcInvoice[] } };
      try {
        parsed = await this.qboRequest(
          conn,
          `query?query=${encodeURIComponent(query)}&minorversion=${QBO_API_MINOR_VERSION}`,
          `QuickBooks ${entity} change backfill query`,
        );
      } catch (err) {
        // A throttle is not a failed backfill: degrading it to `overflowed`
        // would report a Sentry error and hold the cursor on every busy
        // minute. It propagates, and the boundary turns it into a delayed
        // retry of the whole reconcile (the cursor is untouched either way).
        if (isQboRateLimited(err)) throw err;
        // Sanitized by qboRequest (status only, never a fault body). Reported,
        // not rethrown: the CDC rows we already have are still worth applying,
        // and `overflowed` is what stops the cursor from advancing past them.
        console.error(
          '[QuickbooksProvider] CDC overflow backfill failed',
          `entity=${entity}`,
          err instanceof Error ? err.message : err,
        );
        // #5193: `op` and `entity` have no allowlisted equivalent (the CDC
        // entity kind isn't one of the existing closed-set tags), so dropped
        // rather than inventing new allowlist entries — `service` alone still
        // identifies the failing backfill path.
        captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
          service: 'quickbooksProvider',
        });
        return null;
      }
      const page$ = (entity === 'Payment' ? parsed.QueryResponse?.Payment : parsed.QueryResponse?.Invoice) ?? [];
      rows.push(...page$);
      if (page$.length < QBO_QUERY_PAGE_SIZE) return rows as QboRawCdcPayment[] | QboRawCdcInvoice[];
      startPosition += QBO_QUERY_PAGE_SIZE;
    }

    console.error(
      '[QuickbooksProvider] CDC overflow backfill hit the page cap',
      `entity=${entity}`, `pages=${QBO_CDC_QUERY_MAX_PAGES}`,
    );
    captureException(
      new Error(`QuickBooks ${entity} change backfill exceeded ${QBO_CDC_QUERY_MAX_PAGES} pages`),
      undefined,
      {
        // #5193: `op` and `entity` have no allowlisted equivalent — dropped
        // rather than inventing new allowlist entries; `service` alone
        // still identifies the failing backfill path.
        service: 'quickbooksProvider',
      },
    );
    return null;
  }

  verifyWebhook(signatureHeader: string, rawBody: string, verifierToken: string): boolean {
    if (!signatureHeader || !verifierToken) return false;
    const expected = createHmac('sha256', verifierToken).update(rawBody).digest('base64');
    const left = Buffer.from(signatureHeader, 'utf8');
    const right = Buffer.from(expected, 'utf8');
    if (left.length !== right.length) return false;
    return timingSafeEqual(left, right);
  }

  private async qboRequest<T>(
    conn: AccountingConnection,
    path: string,
    operation: string,
    init: RequestInit = {},
    beforeSend?: () => Promise<void>,
  ): Promise<T> {
    if (!conn.realmId) throw new Error('QuickBooks connection is missing a realmId');
    if (!conn.accessToken) throw new Error('QuickBooks connection is missing an access token');

    // One call slot per HTTP round trip (Xero W01). Leaf-level on purpose:
    // callers that issue several requests (paging, 5010 re-read) take one slot
    // per request and never hold one while waiting for another, which would
    // deadlock at the per-connection concurrency cap.
    return withProviderCallSlot('quickbooks', this.limits.rate, conn.id, async () => {
      await beforeSend?.();
      const response = await runOutsideDbContext(() => fetch(
        `${qboApiBase(conn.environment)}/v3/company/${conn.realmId}/${path}`,
        {
          signal: AbortSignal.timeout(QBO_REQUEST_TIMEOUT_MS),
          ...init,
          headers: {
            Authorization: `Bearer ${conn.accessToken}`,
            Accept: 'application/json',
            ...(init.body ? { 'Content-Type': 'application/json' } : {}),
            ...init.headers,
          },
        },
      ));
      const text = await response.text();
      if (!response.ok) {
        const error = new Error(`${operation} failed with ${response.status}`);
        // The fault is read off the FULL text and carried as its own fields;
        // `body` stays truncated for storage. Classifying on the truncated body
        // was the bug: a fault whose `code` sat behind a long `Detail` read as
        // "not a stale object", so the SyncToken re-read never fired and the write
        // failed permanently on a fault designed to be retried.
        const fault = parseQboFault(text);
        Object.assign(error, {
          status: response.status,
          body: text.slice(0, 500),
          qboFaultCode: fault.code ?? undefined,
          qboFaultMessage: fault.message ?? undefined,
          // Boolean only — derived from the FULL text for the same reason the
          // code is, since Intuit states this reason in the `Detail` that
          // truncation drops. The Detail text itself is never carried (#5180).
          qboPaymentLinked: fault.paymentLinked === true ? true : undefined,
          // Xero W01: throttling is a delay, not a failure. Intuit usually omits
          // Retry-After on 429; 60s is its documented throttle window.
          retryAfterMs: response.status === 429
            ? parseRetryAfterMs(response.headers.get('retry-after')) ?? 60_000
            : undefined,
        });
        // Server log only — `body` can carry Intuit's `Detail`, which names the
        // offending customer/amount. It never reaches Sentry (scrubbed) or a
        // mapping card (only the fault CLASS does).
        console.error(
          `[quickbooksProvider] ${operation} failed`,
          `status=${response.status}`,
          `faultCode=${fault.code ?? 'none'}`,
          `body=${text.slice(0, 500)}`,
        );
        throw error;
      }
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new Error(`${operation} returned invalid JSON`);
      }
    });
  }

  private async requestTokens(
    grantType: 'authorization_code' | 'refresh_token',
    input: { code?: string; refreshToken?: string; realmId: string }
  ): Promise<ConnectionTokens> {
    const body = new URLSearchParams();
    body.set('grant_type', grantType);
    if (grantType === 'authorization_code') {
      body.set('code', input.code ?? '');
      body.set('redirect_uri', QBO_REDIRECT_URI);
    } else {
      body.set('refresh_token', input.refreshToken ?? '');
    }

    const response = await runOutsideDbContext(() =>
      fetch(QBO_TOKEN_URL, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${QBO_CLIENT_ID}:${QBO_CLIENT_SECRET}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: body.toString(),
        signal: AbortSignal.timeout(QBO_REQUEST_TIMEOUT_MS),
      })
    );

    const text = await response.text();
    if (response.status === 429) {
      // A throttled token endpoint often answers with an empty or HTML body, so
      // a 429 must not depend on JSON.parse to be recognised: without a status
      // the boundary would classify the SyntaxError as a plain transient. Every
      // other status keeps the historical parse-first order below.
      let throttled: QboTokenResponse = {};
      try {
        throttled = text ? JSON.parse(text) as QboTokenResponse : {};
      } catch {
        // Not JSON — the status alone classifies it.
      }
      const err = new Error(throttled.error_description || throttled.error || 'QuickBooks token request failed with 429');
      Object.assign(err, {
        status: 429,
        qboError: throttled.error,
        retryAfterMs: parseRetryAfterMs(response.headers.get('retry-after')) ?? 60_000,
      });
      throw err;
    }
    const parsed = text ? JSON.parse(text) as QboTokenResponse : {};
    if (!response.ok) {
      const err = new Error(parsed.error_description || parsed.error || `QuickBooks token request failed with ${response.status}`);
      (err as Error & { status?: number; qboError?: string }).status = response.status;
      (err as Error & { status?: number; qboError?: string }).qboError = parsed.error;
      throw err;
    }

    if (!parsed.access_token || !parsed.refresh_token || !parsed.expires_in || !parsed.x_refresh_token_expires_in) {
      throw new Error('QuickBooks token response was missing required fields');
    }

    const now = Date.now();
    return {
      realmId: input.realmId,
      accessToken: parsed.access_token,
      refreshToken: parsed.refresh_token,
      accessTokenExpiresAt: new Date(now + parsed.expires_in * 1000),
      refreshTokenExpiresAt: new Date(now + parsed.x_refresh_token_expires_in * 1000),
    };
  }
}

export const quickbooksProvider = new QuickbooksProvider();
