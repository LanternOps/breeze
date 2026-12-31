/**
 * The ONE sanctioned entry to `AccountingProvider.pushInvoice`/`voidInvoice`
 * (Phase C, Task 3 — .superpowers/sdd/2026-09-01-quickbooks-phase-c-invoice-push/
 * task-3-brief.md; contract comment: accountingCurrency.ts:143-186).
 *
 * `pushInvoiceToAccounting` / `voidInvoiceInAccounting` own connection/token
 * resolution, the currency guard (assertAccountingInvoicePushCurrency, run
 * BEFORE any network call), org/catalog-item dependency sync, and every write
 * to the invoice's `accounting_entity_mappings` row. Nothing else in the repo
 * may call `provider.pushInvoice`/`voidInvoice` directly —
 * `accountingInvoicePushCallSites.test.ts` enforces that with an AST scan of
 * `apps/api/src` + `ee`.
 *
 * Mirrors `accountingMappingService.ts`'s failure taxonomy
 * (sanitizeSyncErrorMessage / markMappingError / persistRemoteRef's
 * zero-row-throw / upsertMappingRow's unique-violation handling) but
 * reimplements each locally against the invoice row: that module's helpers are
 * shaped for the org/catalog-item entity workbench (Task 4) and don't carry
 * the invoice-specific fields (docNumber, tax variance) this coordinator needs.
 *
 * DB ACCESS CONTRACT (review round 3 — #1105 / lost-sync-state class). This
 * coordinator MUST be entered with NO ambient DB access context (asserted) and
 * takes a `runInDbContext` runner instead: routes pass
 * `(fn) => withAuthDbAccessContext(auth, fn)`, the worker passes
 * `(fn) => withSystemDbAccessContext(fn, 'accountingSync.<type>')`. Every DB
 * phase is one SHORT invocation of that runner, i.e. a real transaction that
 * commits on its own, and no context is ever open across a QuickBooks call:
 *
 *   Phase 1  connection (no token), invoice, currency guard, org/item mappings
 *   ─ dependency syncs (each self-contained, own phases) ─
 *   Phase 1b pending invoice-mapping upsert                        [COMMITS]
 *   ─ token resolution, then the QBO push/void — nothing held ─
 *   Phase 2  persistInvoiceRemoteRef, or markInvoiceMappingError   [COMMITS]
 *
 * The split is load-bearing, not hygiene. Held inside ONE caller-opened
 * transaction (the previous shape), `markInvoiceMappingError` and the pending
 * mapping row were savepoints that rolled back the instant this coordinator
 * threw: the operator saw no error at all, and the retry took the CREATE path
 * again and double-booked the invoice in QuickBooks.
 *
 * The currency guard inside Phase 1 is the SAME trap in miniature (#4498): it
 * throws from inside that one transaction, so a write made in that same
 * callback would roll back with it. `persistInvoiceCurrencyMismatchErrorInOwnContext`
 * therefore runs from the OUTER catch around Phase 1 — AFTER Phase 1's
 * transaction has already rolled back — in its own short, separately-committed
 * context, exactly like `markInvoiceMappingErrorInOwnContext` does for Phase 2.
 */

import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, ne, notInArray, or, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withDbTransaction } from '../../db';
import { accountingEntityMappings, invoiceLines, invoices } from '../../db/schema';
import type { AccountingEntityMapping as AccountingEntityMappingRow } from '../../db/schema';
import { assertNoAmbientDbContext, type DbContextRunner } from './dbContextGuard';
import {
  AccountingMappingError,
  assertConnectionStillLive,
  type ConnectionTarget,
  resolveConnection,
  resolveLiveConnection,
  syncMappedEntity,
} from './accountingMappingService';
import type { AccountingConnection } from './accountingConnectionService';
import { AccountingCurrencyContractError, assertAccountingInvoicePushCurrency, normalizeCurrencyCode } from './accountingCurrency';
import { accountingProviderDisplayName, getAccountingProvider } from './providerRegistry';
import { fanOutOwedPayments } from './accountingPaymentPush';
import {
  INVOICE_CLAIM_LEASE_MS, INVOICE_NOT_FOUND_FINAL_MS, INVOICE_REPEAT_MAX_AGE_MS, isRepeatedInvoiceFailure, oweInvoiceVoid,
  touchInvoiceRow, unclearCreateSince,
} from './accountingInvoiceOutbox';
import { captureException } from '../sentry';
import {
  providerErrorKindOf, providerFaultSuffix, providerLogFields, providerPermissionMessage,
  providerRateLimitedMessage, providerRateLimitedRetryLaterMessage, providerTelemetryTags,
  rateLimitRetryAfterMs, rateLimitSourceOf, refusalCodeOf,
} from './accountingProviderError';
import { isPgUniqueViolation } from '../../utils/pgErrors';
import {
  INVOICE_REMOTE_DELETED_MARKERS,
  isInvoiceRemoteDeletedMarker,
  type AccountingEntityMapping as AccountingEntityMappingSeam,
  type AccountingInvoiceLineMapping,
  type AccountingInvoiceLinePayload,
  type AccountingInvoicePayload,
  type AccountingInvoicePushHooks,
  type AccountingVoidInvoicePayload,
  type InvoicePushResult,
  type InvoiceVoidResult,
} from './types';
import { AccountingInvoicePushError, questionError, type AccountingInvoicePushErrorCode } from './accountingInvoicePushErrors';
import { assertPushedLinesMatchSubtotal, computeRemoteVariance, pushedLineAmounts } from './accountingInvoiceTotals';
import { InvoicePushQuestion, sameQuestion } from './accountingInvoiceMatch';
import { invoicePushMessages } from './accountingInvoicePushMessages';
import type { AccountingPushQuestion } from '@breeze/shared';
import {
  invoiceLineText, lineWorkedVsBilled, resolveInvoiceLineDetail, type InvoiceLineDetail,
} from '@breeze/shared';
import { documentLabelsFor } from '@breeze/shared/documents';

export { AccountingInvoicePushError, type AccountingInvoicePushErrorCode } from './accountingInvoicePushErrors';

export interface InvoicePushOutcome {
  mappingId: string;
  remoteEntityId: string;
  docNumber: string | null;
  syncStatus: 'synced' | 'synced_with_tax_variance';
  taxVarianceCents: number | null;
  /** >1¢ difference between QuickBooks' TotalAmt and the Breeze invoice
   *  total (#7161); null when within tolerance or TotalAmt was absent. */
  totalVarianceCents: number | null;
}

type InvoiceRow = typeof invoices.$inferSelect;
type InvoiceLineRow = typeof invoiceLines.$inferSelect;
type MappingRow = AccountingEntityMappingRow;
type PushMappingEntityType = 'org' | 'catalog_item' | 'invoice';

export const PUSHABLE_STATUSES = new Set(['sent', 'partially_paid', 'overdue', 'paid']);

// ---------------------------------------------------------------------------
// Connection/token resolution + error translation
// ---------------------------------------------------------------------------

/**
 * `resolveConnectionAndToken` throws `AccountingMappingError` (a different
 * error hierarchy — Task 4's entity-mapping workbench). The three codes it can
 * actually raise (`not_connected`, `reauth_required`, and `rate_limited` from a
 * throttled token refresh) are re-typed here; any other AccountingMappingError
 * becomes a generic upstream failure, and a non-mapping error propagates
 * unchanged rather than being silently swallowed into a generic bucket.
 */
export function translateMappingError(err: unknown): never {
  if (err instanceof AccountingMappingError) {
    if (err.code === 'not_connected') throw new AccountingInvoicePushError('not_connected', 404, err.message);
    if (err.code === 'reauth_required') throw new AccountingInvoicePushError('reauth_required', 409, err.message);
    // A throttled token refresh (Xero W01) stays a typed, delayable rate limit.
    if (err.code === 'rate_limited') {
      throw new AccountingInvoicePushError('rate_limited', 429, err.message, {
        retryAfterMs: err.retryAfterMs, throttleSource: rateLimitSourceOf(err) ?? undefined, cause: err,
      });
    }
    // Any other AccountingMappingError code reaching here is unexpected at this
    // call site (resolveConnectionAndToken only ever raises the three above) —
    // surface it as a generic upstream failure rather than mis-typing it.
    throw new AccountingInvoicePushError('provider_error', err.status === 429 ? 502 : err.status, err.message);
  }
  throw err;
}

// ---------------------------------------------------------------------------
// Loads (partner-guarded, direct — never reuses invoiceService.getInvoice,
// which does a Stripe lookup this coordinator has no reason to pay for).
// ---------------------------------------------------------------------------

export async function loadOwnedInvoice(invoiceId: string, partnerId: string): Promise<InvoiceRow> {
  const rows = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, invoiceId), eq(invoices.partnerId, partnerId)));
  const inv = (rows as InvoiceRow[])[0];
  if (!inv) throw new AccountingInvoicePushError('invoice_not_pushable', 404, 'Invoice not found for this partner');
  return inv;
}

/** ALL lines, including hidden/zero-priced bundle children — QuickBooks needs the whole document. */
async function loadInvoiceLinesOrdered(invoiceId: string): Promise<InvoiceLineRow[]> {
  const rows = await db
    .select()
    .from(invoiceLines)
    .where(eq(invoiceLines.invoiceId, invoiceId))
    .orderBy(invoiceLines.sortOrder);
  return rows as InvoiceLineRow[];
}

/**
 * Every mapping row of one type for this connection, partner-scoped at the SQL
 * level (mirrors accountingMappingService's `loadMappingRows`). Callers filter
 * to a single entity in JS — this stays a single query per entity TYPE
 * (org / catalog_item / invoice) rather than one query per invoice line.
 */
export async function loadMappingRowsForType(
  partnerId: string,
  integrationId: string,
  breezeEntityType: PushMappingEntityType,
): Promise<MappingRow[]> {
  const rows = await db
    .select()
    .from(accountingEntityMappings)
    .where(and(
      eq(accountingEntityMappings.partnerId, partnerId),
      eq(accountingEntityMappings.integrationId, integrationId),
      eq(accountingEntityMappings.breezeEntityType, breezeEntityType),
    ));
  return rows as MappingRow[];
}

/**
 * True when this invoice already has a mapping row carrying the
 * `markInvoiceDeletedRemotely` marker (#4544). Reuses `loadMappingRowsForType`
 * (same query Phase 1b re-issues right before claiming the row) rather than a
 * one-off projected query, so both checks read the mapping the same way.
 */
async function loadInvoiceMappingIsRemoteDeleted(
  partnerId: string,
  integrationId: string,
  invoiceId: string,
): Promise<boolean> {
  const invoiceMappingRows = await loadMappingRowsForType(partnerId, integrationId, 'invoice');
  const existing = invoiceMappingRows.find((m) => m.breezeEntityId === invoiceId) ?? null;
  return isInvoiceRemoteDeletedMarker(existing?.lastError);
}

// ---------------------------------------------------------------------------
// Currency guard translation (realm-aware message; multi-currency §11)
// ---------------------------------------------------------------------------

function translateCurrencyError(err: unknown, conn: AccountingConnection): never {
  if (!(err instanceof AccountingCurrencyContractError)) throw err;

  if (err.code === 'ACCOUNTING_HOME_CURRENCY_UNKNOWN') {
    throw new AccountingInvoicePushError('home_currency_unknown', 409, err.message);
  }

  const label = accountingProviderDisplayName(conn.provider);
  const home = normalizeCurrencyCode(conn.homeCurrency);
  // multiCurrencyEnabled is a tri-state cache of an external fact (nullable =
  // never captured) — only a confirmed `true` gets the "not yet supported"
  // framing; unknown and explicitly-false realms both get the "enable it or
  // invoice in the home currency" remediation, since Breeze cannot tell an
  // unknown realm apart from a single-currency one.
  const guidance = conn.multiCurrencyEnabled === true
    ? `${label} foreign-currency invoice push is not yet supported.`
    : `Enable multi-currency in ${label} or invoice in ${home ?? 'the connected home currency'}.`;

  throw new AccountingInvoicePushError('currency_mismatch', 409, `${err.message} ${guidance}`);
}

/**
 * Persists a `currency_mismatch` (#4498) or `invoice_totals_mismatch` (#7161)
 * pre-flight refusal onto the invoice's own mapping row. Before this, the currency guard threw before Phase 1b
 * ever claims/creates that row, so `getInvoiceAccountingSync` had nothing to
 * read and the invoice detail card showed no trace of a failed auto-push — a
 * tech had no signal short of retrying the push manually and reading the 409.
 * Deliberately scoped to those two codes (see `PERSISTED_PREFLIGHT_CODES`),
 * not `home_currency_unknown`, a rarer connection-setup problem that is not
 * #4498's complaint. Also covers `push_settings_incomplete` (Xero W04)
 * pre-flight refusal (a missing connection setting the provider needs).
 *
 * MUST be called from OUTSIDE the Phase 1 `runInDbContext` call whose guard
 * just threw — that transaction has already rolled back by the time this
 * runs (see the DB ACCESS CONTRACT doc comment above), so this opens its own
 * short, separately-committed context and re-resolves the connection itself
 * rather than threading `conn.id` through the thrown error.
 *
 * Best-effort and NEVER throws: a failure here must not replace the typed
 * pre-flight error the caller is about to (re)raise regardless of
 * whether this write lands. Sentry has the original either way.
 *
 * Never clobbers a `remote-deleted` marker (same WHERE guard as
 * `upsertInvoiceMappingPending`) and, on an existing row, never touches
 * `remoteEntityId`/`linkStatus` — if this invoice was already pushed
 * successfully before the connection's home currency changed, that remote
 * link must survive; only `syncStatus`/`lastError` move to reflect this
 * attempt's failure.
 */
const PERSISTED_PREFLIGHT_CODES: ReadonlySet<AccountingInvoicePushErrorCode> = new Set([
  'currency_mismatch',
  'invoice_totals_mismatch',
  'push_settings_incomplete',
]);

async function persistInvoicePreflightErrorInOwnContext(
  runInDbContext: DbContextRunner,
  partnerId: string,
  invoiceId: string,
  message: string,
  target?: ConnectionTarget,
): Promise<void> {
  try {
    await runInDbContext(async () => {
      const conn = await resolveConnection(partnerId, target);
      const existingRows = await loadMappingRowsForType(partnerId, conn.id, 'invoice');
      const existing = existingRows.find((m) => m.breezeEntityId === invoiceId) ?? null;

      if (existing) {
        // Zero rows back is not an error worth surfacing here: it means the
        // remote-deleted marker landed on this row concurrently (the WHERE
        // guard below) or the row was deleted entirely — either way there is
        // nothing this best-effort write should do about it.
        await db
          .update(accountingEntityMappings)
          .set({ syncStatus: 'error', lastError: message, ...touchInvoiceRow() })
          .where(and(
            eq(accountingEntityMappings.id, existing.id),
            eq(accountingEntityMappings.partnerId, partnerId),
            or(
              isNull(accountingEntityMappings.lastError),
              notInArray(accountingEntityMappings.lastError, [...INVOICE_REMOTE_DELETED_MARKERS]),
            ),
          ))
          .returning();
        return;
      }

      try {
        // In a savepoint, or the caught conflict is rethrown when this context's
        // transaction ends and reported anyway (#11203).
        const now = new Date();
        await withDbTransaction(async () => db.insert(accountingEntityMappings).values({
          createdAt: now, updatedAt: now, createCheckedAt: now, // nothing was sent
          integrationId: conn.id,
          partnerId,
          breezeEntityType: 'invoice',
          breezeEntityId: invoiceId,
          remoteEntityType: 'Invoice',
          linkStatus: 'create_new',
          syncStatus: 'error',
          lastError: message,
        }).returning());
      } catch (err) {
        // A concurrent push (or a concurrent currency-error write for the
        // same invoice) claimed the row first between our read and this
        // insert; that write owns the row's current state now — nothing to
        // reconcile, and nothing worth reporting.
        if (!isPgUniqueViolation(err, 'accounting_entity_mappings_breeze_uniq')) throw err;
      }
    });
  } catch (err) {
    captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
      service: 'accountingInvoicePush', invoice_id: invoiceId, partner_id: partnerId,
    });
  }
}

// ---------------------------------------------------------------------------
// Nested-sync failure translation (org/catalog-item dependency sync)
// ---------------------------------------------------------------------------

/**
 * `syncMappedEntity` can raise `AccountingMappingError` for reasons this
 * coordinator did not itself pre-check: `not_connected`/`reauth_required`
 * (the token expired between the outer resolve and this nested call),
 * `provider_error` (a genuine provider/network failure, retryable), or one
 * of several PERMANENT pre-flight 409s (`income_account_required`,
 * `item_price_required`, a create-time `currency_mismatch` on the org/item
 * itself, `mapping_conflict`, `mapping_not_ready`, `entity_not_found`) —
 * config problems on the dependency mapping that no amount of retrying the
 * QuickBooks call will fix. The first two are re-typed to their exact
 * counterparts (mirrors `translateMappingError`); `provider_error`, the
 * legacy `quickbooks_error` and concurrent mapping sync contention
 * (`sync_in_progress`) are all re-coded to a retryable `provider_error`/502;
 * everything else collapses to `dependency_not_ready` so
 * it is never mistaken for a retryable `provider_error`/502. Every message
 * here is already sanitized/user-safe — never a raw provider body.
 */
function translateNestedSyncError(err: unknown): never {
  if (err instanceof AccountingMappingError) {
    if (err.code === 'not_connected') throw new AccountingInvoicePushError('not_connected', 404, err.message);
    if (err.code === 'reauth_required') throw new AccountingInvoicePushError('reauth_required', 409, err.message);
    // A throttled dependency sync is a delay, not a provider failure (Xero W01).
    if (err.code === 'rate_limited') {
      throw new AccountingInvoicePushError('rate_limited', 429, err.message, {
        retryAfterMs: err.retryAfterMs, throttleSource: rateLimitSourceOf(err) ?? undefined, cause: err,
      });
    }
    if (err.code === 'provider_error' || err.code === 'quickbooks_error' || err.code === 'sync_in_progress') {
      throw new AccountingInvoicePushError('provider_error', 502, err.message);
    }
    throw new AccountingInvoicePushError('dependency_not_ready', err.status === 404 ? 404 : 409, err.message);
  }
  throw err;
}

// ---------------------------------------------------------------------------
// Failure taxonomy (local invoice-mapping equivalents of
// accountingMappingService's sanitizeSyncErrorMessage / markMappingError /
// persistRemoteRef / upsertMappingRow unique-violation handling).
// ---------------------------------------------------------------------------

/** Carries the provider's fault CLASS beside the status, never its `Detail` —
 *  see `sanitizePaymentSyncErrorMessage` for the full reasoning. `label` is
 *  the provider's display name (`accountingProviderDisplayName`). */
function sanitizeInvoiceSyncErrorMessage(err: unknown, label: string): string {
  return `${label} rejected the invoice sync${providerFaultSuffix(err)}`;
}

/**
 * The operator-visible `last_error` for a void QuickBooks refuses because the
 * invoice is settled by a Payment there (#5180).
 *
 * Names the remedy, because the previous message ("QuickBooks rejected the
 * invoice sync (HTTP 400: Business Validation Error)") left an operator with a
 * mapping card that said only that something was rejected, five times. Carries
 * the same sanitized fault suffix as its sibling — the fault CLASS, never
 * Intuit's `Detail`.
 */
function voidBlockedByPaymentsMessage(err: unknown, label: string): string {
  return `${label} will not void this invoice because a payment is applied to it there`
    + ` — remove or unapply that payment in ${label}, then void the invoice again${providerFaultSuffix(err)}`;
}

/** The provider's status and body to the SERVER LOG only — the one place the
 *  raw fault survives `scrubEvent`. */
function logProviderFault(operation: string, mappingId: string, err: unknown): void {
  const f = providerLogFields(err);
  console.error(
    `[accountingInvoicePush] ${operation} failed`,
    `mappingId=${mappingId}`,
    `status=${f.status}`,
    `faultCode=${f.faultCode}`,
    `body=${f.body}`,
  );
}

/** A create that this push sent, and whether the provider refused it for certain. */
interface SentCreate { at: Date; refused: boolean }

/** `create_unclear_since` after a failed push: a refused create leaves what was there before it. */
function createStateAfterFailure(sent: SentCreate | null) {
  const touched = touchInvoiceRow();
  if (!sent) return touched;
  const at = sql`${sent.at.toISOString()}::timestamptz`;
  return {
    ...touched,
    createUnclearSince: sent.refused
      ? sql<Date | null>`NULLIF(${touched.createUnclearSince}, ${at})`
      : sql<Date | null>`COALESCE(${touched.createUnclearSince}, ${at})`,
  };
}

/**
 * Commits before the create leaves: from here on, an invoice may be in the books.
 * A create ends the open question. When it is the answer to one, only the first
 * create that carries this answer passes here: false = the question is gone.
 */
async function noteCreateSent(mappingId: string, partnerId: string, at: Date, answers: AccountingPushQuestion | null): Promise<boolean> {
  const touched = touchInvoiceRow(at);
  const rows = await db.update(accountingEntityMappings)
    .set({ ...touched, pushQuestion: null, createUnclearSince: sql`COALESCE(${touched.createUnclearSince}, ${at.toISOString()}::timestamptz)` })
    .where(and(
      eq(accountingEntityMappings.id, mappingId), eq(accountingEntityMappings.partnerId, partnerId),
      answers ? sql`${accountingEntityMappings.pushQuestion}->>'id' = ${answers.id}` : undefined,
    ))
    .returning({ id: accountingEntityMappings.id });
  if (!rows[0] && !answers) throw new Error(`invoice mapping ${mappingId} is gone; the create was not sent`);
  return rows[0] !== undefined;
}

async function markInvoiceMappingError(
  mappingId: string, partnerId: string, message: string, sent: SentCreate | null,
  /** The open question from here on; `undefined` leaves the row's own. */
  question?: AccountingPushQuestion | null,
): Promise<void> {
  try {
    const rows = await db
      .update(accountingEntityMappings)
      // The try is over, so its claim is too. `pending_op` stays: the sweep decides (accountingInvoiceOutbox.ts).
      .set({ syncStatus: 'error', lastError: message, claimedAt: null, ...createStateAfterFailure(sent), ...(question === undefined ? {} : { pushQuestion: question }) })
      .where(and(eq(accountingEntityMappings.id, mappingId), eq(accountingEntityMappings.partnerId, partnerId)))
      .returning();
    if (!(rows as unknown[])[0]) {
      captureException(
        new Error(`markInvoiceMappingError matched no accounting_entity_mappings row (id=${mappingId})`),
        undefined,
        { service: 'accountingInvoicePush', accounting_mapping_id: mappingId, partner_id: partnerId },
      );
    }
  } catch (err) {
    captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
      service: 'accountingInvoicePush', accounting_mapping_id: mappingId, partner_id: partnerId,
    });
  }
}

/**
 * `markInvoiceMappingError` in its OWN short, self-committing transaction, and
 * still best-effort: `markInvoiceMappingError` already swallows a failed
 * UPDATE, but opening the context can fail too (pool exhaustion, a dead
 * connection), and that must not replace the caller's real typed error with a
 * raw one. Sentry has the original either way.
 */
async function markInvoiceMappingErrorInOwnContext(
  runInDbContext: DbContextRunner,
  mappingId: string,
  partnerId: string,
  message: string,
  sent: SentCreate | null,
  question?: AccountingPushQuestion | null,
): Promise<void> {
  try {
    await runInDbContext(() => markInvoiceMappingError(mappingId, partnerId, message, sent, question));
  } catch (err) {
    captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
      service: 'accountingInvoicePush', accounting_mapping_id: mappingId, partner_id: partnerId,
    });
  }
}

/**
 * A throttle after the invoice mapping was claimed by a PUSH (Xero W01, ruling
 * P6): the row gets the SAME `error` marker a transient failure leaves — never
 * left `pending`, which would strand a manual push (no sweep re-pushes invoices)
 * and make every later void answer `sync_in_progress` — but with no Sentry
 * event. The wording is true on the manual route too, where nothing retries
 * (P6b). The delayed job's retry re-claims the row via `upsertInvoiceMappingPending`.
 */
async function markInvoiceRateLimitedAndThrow(
  runInDbContext: DbContextRunner,
  mappingId: string,
  partnerId: string,
  provider: AccountingConnection['provider'],
  retryAfterMs: number,
  throttle: unknown,
  sent: SentCreate | null,
  question?: AccountingPushQuestion | null,
): Promise<never> {
  // Worded by WHO throttled (F1); the provider wording is unchanged.
  const throttleSource = rateLimitSourceOf(throttle) ?? 'provider';
  const message = providerRateLimitedRetryLaterMessage(accountingProviderDisplayName(provider), 'push', throttleSource);
  await markInvoiceMappingErrorInOwnContext(runInDbContext, mappingId, partnerId, message, sent, question);
  throw new AccountingInvoicePushError('rate_limited', 429, message, { retryAfterMs, throttleSource, cause: throttle });
}

/**
 * Upserts the invoice's own mapping row to `syncStatus: 'pending'` BEFORE the
 * provider call — a create (no prior row) inserts `link_status: 'create_new'`;
 * a re-push (prior row, any status) updates in place so the provider is called
 * with the existing remoteEntityId/remoteSyncToken (sparse-update path) rather
 * than inserting a second row and colliding with the unique
 * (integrationId, breezeEntityType, breezeEntityId) index. A race that still
 * hits that index (two concurrent first-pushes) is caught and reported as a
 * typed conflict rather than a raw 500 — mirrors upsertMappingRow's
 * unique-violation handling in accountingMappingService.ts.
 */
async function upsertInvoiceMappingPending(params: {
  existing: MappingRow | null;
  integrationId: string;
  partnerId: string;
  invoiceId: string;
  label: string;
  /** This push answers that question: the claim holds only while it is still the open one. */
  answers: AccountingPushQuestion | null;
}): Promise<MappingRow> {
  try {
    if (params.existing) {
      // The WHERE clause's remote-deleted condition (#4544) is what actually
      // closes the race the caller's plain check-then-write left open: a
      // check-then-separate-UPDATE can still straddle a concurrent
      // `markInvoiceDeletedRemotely` commit between the two statements, no
      // matter how small that window is made. Conditioning the UPDATE itself
      // means that write can NEVER clear the marker once it has landed —
      // either this UPDATE claims the row before the marker exists, or the
      // marker already exists and this UPDATE matches zero rows.
      const rows = await db
        .update(accountingEntityMappings)
        .set({
          syncStatus: 'pending', lastError: null, ...touchInvoiceRow(),
          claimedAt: new Date(), // the lease (accountingInvoiceOutbox.ts)
        })
        .where(and(
          eq(accountingEntityMappings.id, params.existing.id),
          eq(accountingEntityMappings.partnerId, params.partnerId),
          or(
            isNull(accountingEntityMappings.lastError),
            notInArray(accountingEntityMappings.lastError, [...INVOICE_REMOTE_DELETED_MARKERS]),
          ),
          params.answers ? sql`${accountingEntityMappings.pushQuestion}->>'id' = ${params.answers.id}` : undefined,
        ))
        .returning();
      const row = (rows as MappingRow[])[0];
      if (!row) {
        // Zero rows: either the remote-deleted marker landed on this row
        // between the caller's read and this UPDATE (the race above), or
        // something else unexpected happened (row deleted entirely, etc).
        // Disambiguate with one more read — this read is diagnostic only,
        // not load-bearing: the UPDATE above already guarantees the marker
        // was never silently cleared, whichever branch this takes.
        const recheck = await db
          .select({ lastError: accountingEntityMappings.lastError })
          .from(accountingEntityMappings)
          .where(and(
            eq(accountingEntityMappings.id, params.existing.id),
            eq(accountingEntityMappings.partnerId, params.partnerId),
          ));
        if (isInvoiceRemoteDeletedMarker(recheck[0]?.lastError)) {
          throw new AccountingInvoicePushError('remote_deleted', 409, invoicePushMessages.remoteDeleted(params.label));
        }
        // Somebody else answered first, for example by linking the invoice.
        if (params.answers) throw new AccountingInvoicePushError('question_stale', 409, invoicePushMessages.questionStale(params.label));
        throw new Error(`invoice mapping pending-update matched no row (id=${params.existing.id})`);
      }
      return row;
    }

    const now = new Date();
    const rows = await db
      .insert(accountingEntityMappings)
      .values({
        createdAt: now, updatedAt: now, createCheckedAt: now,
        integrationId: params.integrationId,
        partnerId: params.partnerId,
        breezeEntityType: 'invoice',
        breezeEntityId: params.invoiceId,
        remoteEntityType: 'Invoice',
        linkStatus: 'create_new',
        syncStatus: 'pending',
        claimedAt: now,
      })
      .returning();
    const row = (rows as MappingRow[])[0];
    if (!row) throw new Error('invoice mapping insert returned no row');
    return row;
  } catch (err) {
    if (isPgUniqueViolation(err, 'accounting_entity_mappings_breeze_uniq')) {
      throw new AccountingInvoicePushError('provider_error', 502, invoicePushMessages.concurrentSync(params.label));
    }
    throw err;
  }
}

/**
 * Persists a successful QBO push. Zero-row UPDATE result means the remote
 * write SUCCEEDED but Breeze failed to record it — the caller must treat that
 * as non-retry-safe (mirrors accountingMappingService's persistRemoteRef).
 */
export async function persistInvoiceRemoteRef(params: {
  mappingId: string;
  partnerId: string;
  remoteEntityId: string;
  remoteSyncToken: string | null;
  remoteDocNumber: string | null;
  syncStatus: 'synced' | 'synced_with_tax_variance';
  label: string;
}): Promise<MappingRow> {
  const rows = await db
    .update(accountingEntityMappings)
    .set({
      remoteEntityId: params.remoteEntityId,
      remoteSyncToken: params.remoteSyncToken,
      remoteDocNumber: params.remoteDocNumber,
      linkStatus: 'confirmed',
      syncStatus: params.syncStatus,
      lastSyncedAt: new Date(),
      lastError: null,
      // The push is done. A void that landed while it was on the wire has put its
      // own debt on this row, and that one stays. Read from the row itself, not
      // from the invoice: a concurrent void holds this row until it commits, and
      // only the row's own columns are re-read after that wait.
      pendingOp: sql`CASE WHEN ${accountingEntityMappings.pendingOp} = 'void' THEN 'void' END`,
      pendingSince: sql`CASE WHEN ${accountingEntityMappings.pendingOp} = 'void' THEN ${accountingEntityMappings.pendingSince} END`,
      claimedAt: null,
      ...touchInvoiceRow(),
      createUnclearSince: null,
      pushQuestion: null,
    })
    .where(and(eq(accountingEntityMappings.id, params.mappingId), eq(accountingEntityMappings.partnerId, params.partnerId)))
    .returning();
  const row = (rows as MappingRow[])[0];
  if (!row) {
    throw new Error(invoicePushMessages.persistNoRow(params.label, params.mappingId));
  }
  return row;
}

// ---------------------------------------------------------------------------
// Payload construction
// ---------------------------------------------------------------------------

// #6467: the worked-vs-billed disclosure (§3.5) used to reach the accounting
// push BY ACCIDENT — it was baked into `description`, which this function
// passes straight through. Now that the disclosure lives in `workedMinutes`
// (structured data, so an editor edit can no longer erase it), it has to be
// appended here explicitly or the accounting copy of the invoice would lose
// the disclosure entirely. Plain English, matching the old baked-in text
// byte-for-byte (no locale concept for this export) and every other
// renderer's condition: empty for a non-time-entry line or when the two
// quantities agree.
//
// #8604 W03: gated by the invoice's frozen `showWorkedTime`, like every other
// surface — a withheld disclosure must not reach the accounting copy either.
function accountingLineNote(
  line: { quantity: string; workedMinutes: number | null },
  detail: InvoiceLineDetail,
): string {
  if (!detail.showWorkedTime) return '';
  const wb = lineWorkedVsBilled(line);
  return wb ? ` — ${wb.worked} h worked, ${wb.billed} h billed` : '';
}

/**
 * #8604 W03: the line title under the invoice's frozen `showNote`. The shared
 * `invoiceLineText` decides whether the technician's note is withheld (title
 * `null`: an unnamed time-entry line with the note off); the generic label is
 * the English one, matching this export's plain-English convention. When the
 * note is shown the legacy `name ?? description` resolution is kept verbatim
 * (no trimming, no '—' placeholder) so default pushes are byte-identical.
 */
function accountingLineTitle(line: InvoiceLineRow, detail: InvoiceLineDetail): string {
  if (invoiceLineText(line, detail).title === null) return documentLabelsFor('en').laborLine;
  return line.name ?? line.description ?? '';
}

function buildLinePayload(line: InvoiceLineRow, detail: InvoiceLineDetail): AccountingInvoiceLinePayload {
  // Untrimmed name-then-description title (see accountingLineTitle: unlike the
  // PDF there is no trim / '—' placeholder, keeping default pushes unchanged).
  const title = accountingLineTitle(line, detail);
  // #7161: a hidden line is KEPT with its description and quantity but pushed
  // at zero — see pushedLineAmounts (accountingInvoiceTotals.ts).
  const { unitPrice, lineTotal } = pushedLineAmounts(line);
  const note = accountingLineNote(line, detail);
  // #8605 W04: the work date travels as structured data — only under the
  // invoice's frozen showDate, and only for a line that has one (held or
  // block-drawn entries never become dated lines). Unlike the PDF, per-day
  // grouping does not move the date to a header: each accounting line is
  // standalone, so it keeps its own date.
  const serviceDate = detail.showDate ? line.workDate ?? null : null;
  return {
    invoiceLineId: line.id,
    description: `${title}${note}`,
    // The disclosure is the suffix a provider cap must keep whole.
    ...(note ? { descriptionSuffix: note } : {}),
    ...(serviceDate ? { serviceDate } : {}),
    quantity: line.quantity,
    unitPrice,
    lineTotal,
    taxable: line.taxable,
  };
}

function buildInvoicePayload(
  inv: InvoiceRow,
  linePayloads: AccountingInvoiceLinePayload[],
  customerRemoteId: string,
  customerSyncToken: string | null,
  invoiceMapping: MappingRow,
): AccountingInvoicePayload {
  return {
    invoiceId: inv.id,
    docNumber: inv.invoiceNumber,
    // Non-draft invoices are stamped with an issueDate at issue time; the
    // fallback only guards the type (string | null), it is not expected to
    // fire on a real pushable invoice.
    txnDate: inv.issueDate ?? new Date().toISOString().slice(0, 10),
    dueDate: inv.dueDate ?? null,
    customerRef: {
      id: customerRemoteId,
      remoteVersion: customerSyncToken ?? undefined,
    },
    currencyCode: inv.currencyCode,
    subtotal: inv.subtotal,
    taxTotal: inv.taxTotal,
    total: inv.total,
    lines: linePayloads,
    mapping: invoiceMapping.remoteEntityId
      ? { remoteEntityId: invoiceMapping.remoteEntityId, remoteSyncToken: invoiceMapping.remoteSyncToken ?? null }
      : null,
  };
}

/**
 * Provider refusals the operator must resolve (Xero W04, refinement 14):
 * terminal 409s, persisted on the mapping row. `remote_missing`, `remote_locked`
 * and `provider_permission` are never reported to Sentry (the worker's
 * `INVOICE_USER_RESOLVABLE_CODES`); `remote_ambiguous` is NOT quiet — the
 * worker still reports it, because two live remote invoices for one Breeze
 * invoice should never happen. Null for anything else. QuickBooks sets these
 * neutral codes only on its lookup (accountingInvoiceMatch.ts); its other errors
 * carry Intuit's numeric fault code and keep the generic retryable handling
 * below. A question to a person (`InvoicePushQuestion`) never gets here.
 */
function invoicePushRefusal(err: unknown, label: string): { code: AccountingInvoicePushErrorCode; message: string } | null {
  switch (refusalCodeOf(err)) {
    case 'remote_missing': return { code: 'remote_missing', message: invoicePushMessages.remoteMissing(label) };
    case 'duplicate_key': return { code: 'remote_ambiguous', message: invoicePushMessages.remoteAmbiguous(label) };
    case 'remote_locked': return { code: 'remote_locked', message: invoicePushMessages.remoteLocked(label) };
    case 'insufficient_scope': return { code: 'provider_permission', message: providerPermissionMessage(label) };
    // #15344: the number is in use, and nothing shows by whom yet. Not terminal.
    case 'remote_not_visible': return { code: 'create_unconfirmed', message: invoicePushMessages.notVisible(label) };
    case 'duplicate_name': case 'remote_archived': return null;
    default: return null;
  }
}

/**
 * The void-side subset of the same refusal mapping (Xero W04). Deliberately
 * NOT `invoicePushRefusal`: a void's `remote_missing` is not an error at all
 * (the provider treats "already gone" as a successful void, handled by the
 * caller falling through with no refusal here) and `remote_locked` on a void
 * is the payment-linked case the caller already names with its own remedy —
 * `invoicePushRefusal`'s messages for both talk about PUSHING, which would be
 * wrong copy for a void. Only `insufficient_scope` and `duplicate_key`
 * (findRemoteInvoice's `onlyLive`, refinement 22, seeing two live remote
 * invoices for this Breeze invoice) carry the same meaning on both paths.
 */
function voidInvoiceRefusal(err: unknown, label: string): { code: AccountingInvoicePushErrorCode; message: string } | null {
  // #15344: the books do not say for certain which invoice an unconfirmed create made.
  if (err instanceof InvoicePushQuestion) return { code: 'remote_ambiguous', message: invoicePushMessages.voidUnclear(label, err.facts) };
  switch (refusalCodeOf(err)) {
    case 'insufficient_scope': return { code: 'provider_permission', message: providerPermissionMessage(label) };
    case 'duplicate_key': return { code: 'remote_ambiguous', message: invoicePushMessages.remoteAmbiguous(label) };
    case 'remote_unclear': return { code: 'remote_ambiguous', message: invoicePushMessages.voidNoCustomer(label) };
    default: return null;
  }
}

/**
 * Is a push of this row on the wire right now? `pending` alone does not say so:
 * a process that stopped leaves it behind. A row claimed by an API version
 * without the lease goes by its last write.
 */
export function pushOnTheWire(row: MappingRow): boolean {
  if (row.syncStatus !== 'pending') return false;
  const since = row.claimedAt ?? (row.createCheckedAt?.getTime() === row.updatedAt.getTime() ? null : row.updatedAt);
  return since !== null && Date.now() - since.getTime() < INVOICE_CLAIM_LEASE_MS;
}

/**
 * The open question of this row, when it is the one that was answered. Otherwise
 * the 409 comes again, with the question that is open now, and nothing is sent.
 */
export function openQuestion(row: MappingRow | null, questionId: string, label: string): AccountingPushQuestion {
  const open = row && !row.remoteEntityId ? row.pushQuestion : null;
  if (!open) throw new AccountingInvoicePushError('question_stale', 409, invoicePushMessages.questionStale(label));
  if (open.id !== questionId) throw questionError(label, open);
  return open;
}

/** Which of these remote invoices belong to OTHER Breeze invoices, so that a lookup never takes one of them. */
export async function remoteIdsOfOtherInvoices(
  remoteIds: readonly string[], invoiceId: string, partnerId: string, connectionId: string,
): Promise<ReadonlySet<string>> {
  if (remoteIds.length === 0) return new Set();
  const rows = await db.select({ remoteEntityId: accountingEntityMappings.remoteEntityId }).from(accountingEntityMappings).where(and(
    eq(accountingEntityMappings.partnerId, partnerId), eq(accountingEntityMappings.integrationId, connectionId),
    eq(accountingEntityMappings.breezeEntityType, 'invoice'), inArray(accountingEntityMappings.remoteEntityId, [...remoteIds]),
    ne(accountingEntityMappings.breezeEntityId, invoiceId),
  ));
  return new Set(rows.map((r) => r.remoteEntityId as string));
}

// ---------------------------------------------------------------------------
// pushInvoiceToAccounting
// ---------------------------------------------------------------------------

export async function pushInvoiceToAccounting(
  invoiceId: string,
  partnerId: string,
  runInDbContext: DbContextRunner,
  target?: ConnectionTarget,
  /**
   * `automatic`: nobody asked for this push. `answer`: a person read the question
   * of that id and chose "create a new one". Without it, or with the id of
   * another question, a push that needs an answer sends nothing and asks (again).
   * "Link this invoice" is accountingInvoiceLink.ts.
   */
  opts: { automatic?: boolean; answer?: { questionId: string; choice: 'create' } } = {},
): Promise<InvoicePushOutcome> {
  assertNoAmbientDbContext('pushInvoiceToAccounting');

  // ---- Phase 1: local loads + guards, one short self-committing context ----
  // No token is resolved here: the currency guard (and every other permanent
  // refusal) must be able to fire WITHOUT triggering a QuickBooks token
  // refresh for an invoice that can never be pushed.
  //
  // Wrapped in try/catch: a throw FROM INSIDE this callback rolls the whole
  // transaction back (DB ACCESS CONTRACT above), so a currency_mismatch write
  // cannot happen in here — it happens in the outer catch below, in its own
  // context, AFTER this one has already rolled back.
  let prep: {
    conn: AccountingConnection;
    inv: InvoiceRow;
    lines: InvoiceLineRow[];
    linePayloads: AccountingInvoiceLinePayload[];
    orgMapping: MappingRow;
    itemMappingRows: MappingRow[];
    label: string;
  };
  try {
    prep = await runInDbContext(async () => {
      const conn = await resolveConnection(partnerId, target).catch(translateMappingError);
      const label = accountingProviderDisplayName(conn.provider);

      const inv = await loadOwnedInvoice(invoiceId, partnerId);
      if (inv.invoiceNumber === null || !PUSHABLE_STATUSES.has(inv.status)) {
        // Covers both a draft (never issued) and a void invoice — void pushes go
        // through voidInvoiceInAccounting, never this entrypoint.
        throw new AccountingInvoicePushError(
          'invoice_not_pushable',
          409,
          invoicePushMessages.notPushable(label),
        );
      }

      // Remote-deleted guard (#4544) runs BEFORE any org/item lookup, token
      // refresh or provider call, same rationale as the currency guard below —
      // a permanent refusal must not pay for work whose only purpose is a push
      // that can never succeed. Phase 1b re-checks this against a fresh read
      // right before claiming the mapping row `pending`, since the reconcile
      // worker can flip it to remote-deleted while the dependency syncs below
      // are still in flight — this early check is a cheap-exit optimization,
      // not the sole enforcement point.
      if (await loadInvoiceMappingIsRemoteDeleted(partnerId, conn.id, inv.id)) {
        throw new AccountingInvoicePushError('remote_deleted', 409, invoicePushMessages.remoteDeleted(label));
      }

      // Currency guard runs BEFORE any org/item lookup, token refresh or provider
      // call (multi-currency §11 contract, accountingCurrency.ts:143-186).
      try {
        assertAccountingInvoicePushCurrency(conn, { currencyCode: inv.currencyCode });
      } catch (err) {
        translateCurrencyError(err, conn);
      }

      const lines = await loadInvoiceLinesOrdered(inv.id);

      // #7161 totals guard, same placement rationale as the currency guard:
      // before any org/item sync, token refresh or provider call. Asserted on
      // the exact line payloads that get pushed below, not a re-derivation.
      // #8604 W03: a pushable invoice is issued, so this reads ONLY the line
      // detail frozen at issue (partner `null`); pre-W03 rows get the defaults.
      const lineDetail = resolveInvoiceLineDetail(inv, null);
      const linePayloads = lines.map((line) => buildLinePayload(line, lineDetail));
      assertPushedLinesMatchSubtotal(inv, linePayloads, label);

      // Xero W04: provider-specific refusals that need no I/O (a missing Xero
      // tax rate or revenue account; tax that cannot be placed on any line).
      // Same placement and persistence as the currency and totals guards: it
      // fires before any dependency sync, token refresh or provider call.
      // QuickBooks declares no preflight.
      const preflight = getAccountingProvider(conn.provider).invoicePushPreflight?.(conn, {
        currencyCode: inv.currencyCode, taxTotal: inv.taxTotal, lines: linePayloads,
      }) ?? null;
      if (preflight) {
        throw new AccountingInvoicePushError(
          preflight.reason === 'settings' ? 'push_settings_incomplete' : 'invoice_totals_mismatch',
          409,
          preflight.message,
        );
      }

      const orgMappingRows = await loadMappingRowsForType(partnerId, conn.id, 'org');
      const orgMapping = orgMappingRows.find((m) => m.breezeEntityId === inv.orgId) ?? null;
      if (!orgMapping || orgMapping.linkStatus === 'unlinked' || orgMapping.linkStatus === 'suggested') {
        throw new AccountingInvoicePushError('customer_not_mapped', 409, invoicePushMessages.customerNotMapped(label));
      }
      if (
        orgMapping.remoteCurrencyCode
        && normalizeCurrencyCode(orgMapping.remoteCurrencyCode) !== normalizeCurrencyCode(inv.currencyCode)
      ) {
        throw new AccountingInvoicePushError(
          'customer_currency_mismatch',
          409,
          invoicePushMessages.customerCurrencyMismatch(label, orgMapping.remoteCurrencyCode, inv.currencyCode),
        );
      }

      const itemMappingRows = await loadMappingRowsForType(partnerId, conn.id, 'catalog_item');
      return { conn, inv, lines, linePayloads, orgMapping, itemMappingRows, label };
    });
  } catch (err) {
    if (err instanceof AccountingInvoicePushError && PERSISTED_PREFLIGHT_CODES.has(err.code)) {
      // Phase 1's transaction above already rolled back on this throw — this
      // persists in its own, separately-committed context (see the comment
      // on `persistInvoicePreflightErrorInOwnContext`).
      await persistInvoicePreflightErrorInOwnContext(runInDbContext, partnerId, invoiceId, err.message, target);
    }
    throw err;
  }

  const { conn, inv, lines } = prep;

  // An answer to a question that is not open sends nothing, not even a customer
  // or an item. Checked again below, and once more when the create leaves.
  if (opts.answer) {
    const { questionId } = opts.answer;
    await runInDbContext(async () => {
      const rows = await loadMappingRowsForType(partnerId, conn.id, 'invoice');
      openQuestion(rows.find((m) => m.breezeEntityId === inv.id) ?? null, questionId, prep.label);
    });
  }

  // ---- Dependency syncs: each opens its own short phases internally ----
  let orgMapping = prep.orgMapping;
  if (orgMapping.syncStatus !== 'synced') {
    orgMapping = await syncMappedEntity({
      partnerId, provider: conn.provider, breezeEntityType: 'org', breezeEntityId: inv.orgId,
    }, runInDbContext).catch(translateNestedSyncError);
  }
  const customerRemoteId = orgMapping.remoteEntityId;
  if (!customerRemoteId) {
    throw new AccountingInvoicePushError('customer_not_mapped', 409, invoicePushMessages.customerSyncNoRemoteId(prep.label));
  }
  const customerSyncToken = orgMapping.remoteSyncToken ?? null;

  const itemMappingByItemId = new Map(prep.itemMappingRows.map((m) => [m.breezeEntityId, m]));

  const lineMappings: AccountingInvoiceLineMapping[] = [];
  for (const line of lines) {
    const rawItemMapping = line.catalogItemId ? itemMappingByItemId.get(line.catalogItemId) ?? null : null;
    const isMapped = !!rawItemMapping && rawItemMapping.linkStatus !== 'unlinked' && rawItemMapping.linkStatus !== 'suggested';
    let itemMapping: MappingRow | null = isMapped ? rawItemMapping : null;

    if (itemMapping && itemMapping.syncStatus !== 'synced' && line.catalogItemId) {
      itemMapping = await syncMappedEntity({
        partnerId, provider: conn.provider, breezeEntityType: 'catalog_item', breezeEntityId: line.catalogItemId,
      }, runInDbContext).catch(translateNestedSyncError);
      // Two lines can reference the same catalog item (e.g. a bundle sold
      // twice on one invoice) — write the synced result back so a LATER line
      // for the same item reuses it instead of re-syncing (and re-hitting
      // QuickBooks) against the same still-stale map entry.
      itemMappingByItemId.set(line.catalogItemId, itemMapping);
    }

    lineMappings.push({
      invoiceLineId: line.id,
      remoteItemRef: itemMapping && itemMapping.remoteEntityId
        ? { id: itemMapping.remoteEntityId, remoteVersion: itemMapping.remoteSyncToken ?? undefined }
        : null,
    });
  }

  // ---- Phase 1b: claim the invoice mapping row as `pending`. COMMITS. ----
  // Its own context on purpose: this row is the durable "a push is in flight"
  // marker `voidInvoiceInAccounting` reads, and the row Phase 2 stamps with
  // either the remote ref or the error. Rolled back with the caller it marks
  // nothing at all.
  const { mappingRow, unclearSince, open, answers } = await runInDbContext(async () => {
    // The invoice row first, and locked: a void holds it while it writes what it
    // owes. So either this push sees the void and sends nothing, or the void
    // sees the claimed row below and puts its own debt on it.
    const [current] = await db.select({ status: invoices.status }).from(invoices)
      .where(and(eq(invoices.id, inv.id), eq(invoices.partnerId, partnerId))).for('share');
    if (current?.status === 'void') {
      throw new AccountingInvoicePushError('invoice_not_pushable', 409, invoicePushMessages.notPushable(prep.label));
    }
    const invoiceMappingRows = await loadMappingRowsForType(partnerId, conn.id, 'invoice');
    const existingInvoiceMapping = invoiceMappingRows.find((m) => m.breezeEntityId === inv.id) ?? null;
    // Re-check remote-deleted against this fresh read (#4544): the reconcile
    // worker's `markInvoiceDeletedRemotely` can land while the org/item
    // dependency syncs above were in flight, after Phase 1's early check
    // already passed. This is the check that actually closes the race —
    // upsertInvoiceMappingPending below would otherwise clear the marker
    // (`lastError: null`) and let the push through, re-creating the invoice
    // in QuickBooks.
    if (isInvoiceRemoteDeletedMarker(existingInvoiceMapping?.lastError)) {
      throw new AccountingInvoicePushError('remote_deleted', 409, invoicePushMessages.remoteDeleted(prep.label));
    }
    const answered = opts.answer ? openQuestion(existingInvoiceMapping, opts.answer.questionId, prep.label) : null;
    const claimed = await upsertInvoiceMappingPending({
      existing: existingInvoiceMapping,
      integrationId: conn.id,
      partnerId,
      invoiceId: inv.id,
      label: prep.label,
      answers: answered,
    });
    return {
      mappingRow: claimed,
      unclearSince: existingInvoiceMapping ? unclearCreateSince(existingInvoiceMapping) : null,
      open: existingInvoiceMapping?.pushQuestion ?? null,
      answers: answered,
    };
  });

  // Token refresh runs with NO context held — `resolveLiveConnection` asserts
  // that and opens its own short system transactions (accountingTokens.ts).
  // The row is already claimed `pending` here, so a throttled refresh must mark
  // it like any other throttle (ruling P6).
  const liveConn = await resolveLiveConnection(conn).catch(async (err: unknown) => {
    const retryAfterMs = rateLimitRetryAfterMs(err);
    if (retryAfterMs !== null) {
      return markInvoiceRateLimitedAndThrow(runInDbContext, mappingRow.id, partnerId, conn.provider, retryAfterMs, err, null);
    }
    return translateMappingError(err);
  });

  const payload = buildInvoicePayload(inv, prep.linePayloads, customerRemoteId, customerSyncToken, mappingRow);
  const providerImpl = getAccountingProvider(conn.provider);

  // A provider retry (QuickBooks: a duplicate document number, a stale
  // SyncToken) is a later write than the one `resolveLiveConnection` rechecked
  // the connection for, so the same recheck runs again before each one. The
  // provider wraps whatever this throws, so its refusal is kept here and raised
  // as itself below, exactly like the recheck before the first write.
  let destinationRefusal: unknown = null;
  const beforeRetry = async (): Promise<void> => {
    try {
      await assertConnectionStillLive(conn);
    } catch (err) {
      destinationRefusal = err;
      throw err;
    }
  };

  // Written down before each create leaves, so that a lost answer, or a process
  // that stops here, is never taken for "nothing was sent" (#15344).
  let sent: SentCreate | null = null;
  let answerUsedAlready = false;
  const beforeCreate = async (): Promise<void> => {
    // One push can send a second create, without our number, after the first was
    // refused. They share the time, so that a refusal of the last one clears it.
    const first = sent === null;
    const at = sent?.at ?? new Date();
    if (!await runInDbContext(() => noteCreateSent(mappingRow.id, partnerId, at, first ? answers : null))) {
      answerUsedAlready = true;
      throw new Error('the answer to this question was used already; the create was not sent');
    }
    sent = { at, refused: false };
  };
  const createRefused = (): void => { if (sent) sent = { ...sent, refused: true }; };
  /** A create that was refused for certain, or never left, does not use up the answer. */
  const questionAfterFailure = () => (answers && (sent as SentCreate | null)?.refused ? answers : undefined);

  const hooks: AccountingInvoicePushHooks = {
    beforeRetry, beforeCreate, createRefused,
    linkedElsewhere: (ids) => runInDbContext(() => remoteIdsOfOtherInvoices(ids, inv.id, partnerId, conn.id)),
    ...(unclearSince ? { earlierCreate: { expired: Date.now() - unclearSince.getTime() > INVOICE_REPEAT_MAX_AGE_MS, automatic: opts.automatic === true, asked: open !== null } } : {}),
    ...(answers ? { createDespite: answers } : {}),
  };

  let result: InvoicePushResult;
  try {
    result = await runOutsideDbContext(() => providerImpl.pushInvoice(
      liveConn, payload, lineMappings, hooks,
    ));
  } catch (err) {
    if (destinationRefusal !== null) translateMappingError(destinationRefusal);
    // The push that used the answer owns the row now; it says how that went.
    if (answerUsedAlready) throw new AccountingInvoicePushError('question_stale', 409, invoicePushMessages.questionStale(prep.label));
    if (err instanceof InvoicePushQuestion) {
      const question = open && sameQuestion(open, err.facts) ? open : { ...err.facts, id: randomUUID(), askedAt: new Date().toISOString() };
      const asked = questionError(prep.label, question, err);
      await markInvoiceMappingErrorInOwnContext(runInDbContext, mappingRow.id, partnerId, asked.message, sent, question);
      throw asked;
    }
    const throttleMs = rateLimitRetryAfterMs(err);
    if (throttleMs !== null) {
      await markInvoiceRateLimitedAndThrow(runInDbContext, mappingRow.id, partnerId, conn.provider, throttleMs, err, sent, questionAfterFailure());
    }
    const label = accountingProviderDisplayName(conn.provider);
    const refusal = invoicePushRefusal(err, label);
    if (refusal) {
      logProviderFault('pushInvoice', mappingRow.id, err);
      // A refusal by the books themselves (voided there, a payment on it) ends the question.
      await markInvoiceMappingErrorInOwnContext(runInDbContext, mappingRow.id, partnerId, refusal.message, sent,
        refusal.code === 'remote_missing' ? null : questionAfterFailure());
      throw new AccountingInvoicePushError(refusal.code, 409, refusal.message, { cause: err });
    }
    const message = sanitizeInvoiceSyncErrorMessage(err, label);
    logProviderFault('pushInvoice', mappingRow.id, err);
    if (!(opts.automatic && isRepeatedInvoiceFailure(mappingRow))) {
      captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
        // Provider tags FIRST so a provider can never overwrite a core key.
        ...providerTelemetryTags(err),
        service: 'accountingInvoicePush',
        accounting_mapping_id: mappingRow.id,
        invoice_id: inv.id,
      });
    }
    // Phase 2 (failure) — own short context so the marker COMMITS before the throw.
    await markInvoiceMappingErrorInOwnContext(runInDbContext, mappingRow.id, partnerId, message, sent, questionAfterFailure());
    throw new AccountingInvoicePushError('provider_error', 502, message);
  }

  const variance = computeRemoteVariance(result, inv);
  const remoteDocNumber = result.docNumber && result.docNumber !== inv.invoiceNumber ? result.docNumber : null;

  // ---- Phase 2 (success): record the remote ref, then reconcile a void race ----
  let persisted: MappingRow;
  try {
    persisted = await runInDbContext(() => persistInvoiceRemoteRef({
      mappingId: mappingRow.id,
      partnerId,
      remoteEntityId: result.id,
      remoteSyncToken: result.remoteVersion ?? null,
      remoteDocNumber,
      syncStatus: variance.syncStatus,
      label: prep.label,
    }));
  } catch (dbErr) {
    captureException(dbErr instanceof Error ? dbErr : new Error(String(dbErr)), undefined, {
      service: 'accountingInvoicePush', accounting_mapping_id: mappingRow.id, remote_entity_id: result.id,
    });
    const message = invoicePushMessages.recordFailed(prep.label, result.id);
    // Best-effort: the row is currently stuck at sync_status='pending' with no
    // remote id, which a stale-pending reaper would re-push and duplicate the
    // QuickBooks invoice. markInvoiceMappingError is a separate UPDATE in its
    // own context (the one above already failed/returned zero rows) — if THIS
    // one also fails, it no-ops silently and the Sentry capture above is the
    // only backstop, same as every other best-effort mark-error call here.
    await markInvoiceMappingErrorInOwnContext(runInDbContext, mappingRow.id, partnerId, message, sent);
    throw new AccountingInvoicePushError('record_failed', 502, message);
  }

  await afterInvoiceIsInTheBooks(inv.id, partnerId, conn.id, runInDbContext);

  return {
    mappingId: persisted.id,
    // Straight from the just-succeeded provider result, not re-read off
    // `persisted` — the mapping row's remoteEntityId column is nullable by
    // schema (it's null before any sync), so `result.id` (typed non-null on
    // InvoicePushResult) is the source of truth here, not a cast.
    remoteEntityId: result.id,
    docNumber: persisted.remoteDocNumber ?? inv.invoiceNumber,
    syncStatus: variance.syncStatus,
    taxVarianceCents: variance.taxVarianceCents,
    totalVarianceCents: variance.totalVarianceCents,
  };
}

/**
 * What follows once an invoice of ours is in the books and recorded, whether a
 * push created it or a person linked it.
 */
export async function afterInvoiceIsInTheBooks(
  invoiceId: string, partnerId: string, connectionId: string, runInDbContext: DbContextRunner,
): Promise<void> {
  // The invoice can be voided while this push is mid-flight: the void job saw
  // a `pending` row with no remote id, threw `sync_in_progress` and is backing
  // off. Now that the remote id IS recorded, re-read the status and re-enqueue
  // the void ourselves so QuickBooks does not keep a voided invoice open.
  // Imported lazily: `accountingSyncWorker` imports THIS module, so a static
  // import would be a cycle (and would drag BullMQ/Redis into every unit test
  // of the coordinator).
  const becameVoid = await runInDbContext(async () => {
    const rows = await db
      .select({ status: invoices.status })
      .from(invoices)
      .where(and(eq(invoices.id, invoiceId), eq(invoices.partnerId, partnerId)));
    if ((rows as Array<{ status: string }>)[0]?.status !== 'void') return false;
    // The void transaction has normally put its debt on the row already. Not
    // when an API version without the outbox voided it, so make sure.
    await oweInvoiceVoid(db, invoiceId, partnerId);
    return true;
  });
  if (becameVoid) {
    const { enqueueAccountingInvoiceVoid } = await import('../../jobs/accountingSyncWorker');
    // The connection this push just used (Xero W01: the void targets it too).
    await enqueueAccountingInvoiceVoid(invoiceId, partnerId, connectionId);
  }

  // ...but NOT for an invoice that went void mid-flight: the void job enqueued
  // just above is about to remove it from QuickBooks, and every payment this
  // would fan out gets a pending mapping the payment coordinator then refuses
  // terminally with `invoice_void` — a red sync badge per payment for work that
  // was never going to land.
  //
  // Fan out this invoice's payments (spec decision 10). Runs in BOTH modes: in
  // `manual` it is the ONLY way payments reach QuickBooks, and in `auto` it
  // catches payments recorded while this push was still in flight — their own
  // `requestPaymentPush` returned null because the invoice had no remote id yet.
  // The COORDINATOR is a plain static import (accountingPaymentPush does not
  // import this module); only the ENQUEUE is lazy, for the same reason the void
  // enqueue above is — accountingSyncWorker imports THIS module, so a static
  // import of it would be a cycle (and would drag BullMQ/Redis into every unit
  // test of the coordinator).
  // Best-effort: the invoice push has already landed and been recorded, so
  // failing here would report an error for work that succeeded and send the
  // caller's retry back down the create path. The reconcile sweep re-enqueues
  // any mapping row this leaves pending.
  try {
    const owed = becameVoid ? [] : await fanOutOwedPayments(invoiceId, partnerId, runInDbContext);
    if (owed.length > 0) {
      const { enqueueAccountingPaymentPush } = await import('../../jobs/accountingSyncWorker');
      for (const mappingId of owed) await enqueueAccountingPaymentPush(mappingId, partnerId);
    }
  } catch (err) {
    // Tag keys must be in sentry.ts ALLOWED_TAG_NAMES (guarded by
    // sentry.test.ts, #4828) — the phase rides in the error message instead.
    captureException(
      new Error(`payment-fan-out failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err }),
      undefined,
      { service: 'accountingInvoicePush', invoice_id: invoiceId },
    );
  }
}

// ---------------------------------------------------------------------------
// voidInvoiceInAccounting
// ---------------------------------------------------------------------------

/**
 * No-op if the invoice was never pushed (no mapping row, or one with no
 * remoteEntityId and not mid-push). Same phase split and same no-ambient-context
 * contract as `pushInvoiceToAccounting` above.
 */
export async function voidInvoiceInAccounting(
  invoiceId: string,
  partnerId: string,
  runInDbContext: DbContextRunner,
  target?: ConnectionTarget,
): Promise<void> {
  assertNoAmbientDbContext('voidInvoiceInAccounting');

  const prep = await runInDbContext(async () => {
    const conn = await resolveConnection(partnerId, target).catch(translateMappingError);

    const invoiceMappingRows = await loadMappingRowsForType(partnerId, conn.id, 'invoice');
    const mappingRow = invoiceMappingRows.find((m) => m.breezeEntityId === invoiceId) ?? null;
    if (!mappingRow) return null;
    if (!mappingRow.remoteEntityId) {
      // A `pending` row with no remote id means a push is IN FLIGHT right now:
      // its Phase 1b claimed the row and its Phase 2 has not landed the remote
      // id yet. Voiding "nothing" here would leave the invoice open in
      // QuickBooks forever once that push completes. Deliberately NON-terminal
      // (absent from the worker's TERMINAL_CODES) so BullMQ retries with
      // backoff and picks up the remote id on a later attempt. After the
      // lease, that push is gone and the row counts as unknown below.
      if (pushOnTheWire(mappingRow)) {
        throw new AccountingInvoicePushError(
          'sync_in_progress',
          409,
          invoicePushMessages.voidPushInFlight(accountingProviderDisplayName(conn.provider)),
        );
      }
      // Nothing was ever sent, or all of it was refused: there is nothing to void.
      if (unclearCreateSince(mappingRow) === null) return null;
      // Refinement 22, and #15344 for QuickBooks: a row without a remote id can
      // hide a create whose answer was lost. Ask the provider for the invoice.
      if (getAccountingProvider(conn.provider).findRemoteInvoice) {
        const inv = await loadOwnedInvoice(invoiceId, partnerId);
        const orgRows = await loadMappingRowsForType(partnerId, conn.id, 'org');
        const customerId = orgRows.find((m) => m.breezeEntityId === inv.orgId)?.remoteEntityId ?? null;
        return { conn, mappingRow, inv, recover: true, customerId };
      }
      return null;
    }

    // Already remote-deleted (#4544): QuickBooks reports this invoice gone,
    // and `markInvoiceDeletedRemotely` deliberately leaves `remoteEntityId`
    // set (see its own doc comment) so this branch is reached instead of the
    // no-remote-id no-op above. There is nothing left in QuickBooks to void —
    // calling `provider.voidInvoice` against a remote id QuickBooks no
    // longer recognizes would very likely fail, and the catch block below
    // would then overwrite (clobber) this EXACT marker with a generic
    // QuickBooks error message, silently undoing the guard
    // `pushInvoiceToAccounting` relies on to refuse to resurrect the invoice.
    if (isInvoiceRemoteDeletedMarker(mappingRow.lastError)) return null;

    const inv = await loadOwnedInvoice(invoiceId, partnerId);
    return { conn, mappingRow, inv, recover: false, customerId: null };
  });
  if (!prep) return;

  const { conn, mappingRow, inv } = prep;
  // Only an invoice that is void in Breeze is voided in the accounting system.
  // Both producers (`voidInvoice`'s post-commit hook and the push coordinator's
  // became-void re-check) enqueue after the status is `void`, so a job for any
  // other status is not one Breeze asked for: refuse it terminally and leave
  // the remote invoice and the mapping as they are.
  if (inv.status !== 'void') {
    throw new AccountingInvoicePushError(
      'invoice_not_pushable', 409, `Invoice is ${inv.status} in Breeze, not void; the accounting invoice was left unchanged`,
    );
  }
  const liveConn = await resolveLiveConnection(conn).catch(translateMappingError);
  const providerImpl = getAccountingProvider(conn.provider);

  const voidPayload: AccountingVoidInvoicePayload = {
    invoiceId: inv.id,
    docNumber: mappingRow.remoteDocNumber ?? inv.invoiceNumber,
    currencyCode: inv.currencyCode,
  };
  let mappingSeam: AccountingEntityMappingSeam | null = prep.recover ? null : {
    remoteEntityId: mappingRow.remoteEntityId as string,
    remoteSyncToken: mappingRow.remoteSyncToken ?? null,
  };

  let voidResult: InvoiceVoidResult | null;
  try {
    voidResult = await runOutsideDbContext(async () => {
      if (!mappingSeam) {
        // Refinement 22: the create's response (and the recovery lookup) were
        // lost — find the invoice Xero already holds by its Breeze id before
        // voiding it. Nothing in the provider is the no-op this always was.
        const found = await providerImpl.findRemoteInvoice!(liveConn, inv.id, {
          docNumber: mappingRow.remoteDocNumber ?? inv.invoiceNumber, customerId: prep.customerId,
          currencyCode: inv.currencyCode, subtotal: inv.subtotal, txnDate: inv.issueDate,
          linkedElsewhere: (ids) => runInDbContext(() => remoteIdsOfOtherInvoices(ids, inv.id, partnerId, conn.id)),
        });
        if (!found) return null;
        mappingSeam = { remoteEntityId: found.id, remoteSyncToken: found.remoteVersion ?? null };
      }
      return providerImpl.voidInvoice(liveConn, voidPayload, mappingSeam);
    });
  } catch (err) {
    // Throttled (ruling P6a): NO marker and no Sentry. The void claims no row,
    // so nothing can be stranded, and a marker on this synced row would outlive
    // the delayed void's success (that path leaves last_error alone). The
    // message is never persisted; the worker (the only caller) delays the job.
    const throttleMs = rateLimitRetryAfterMs(err);
    if (throttleMs !== null) {
      const throttleSource = rateLimitSourceOf(err) ?? 'provider';
      throw new AccountingInvoicePushError(
        'rate_limited', 429, providerRateLimitedMessage(accountingProviderDisplayName(conn.provider), throttleSource),
        { retryAfterMs: throttleMs, throttleSource, cause: err },
      );
    }
    // Xero W04: a scope refusal or a remote ambiguity is terminal. A missing
    // remote invoice never reaches here — the provider treats "already gone"
    // as a successful void.
    const voidRefusal = voidInvoiceRefusal(err, accountingProviderDisplayName(conn.provider));
    if (voidRefusal) {
      logProviderFault('voidInvoice', mappingRow.id, err);
      await markInvoiceMappingErrorInOwnContext(runInDbContext, mappingRow.id, partnerId, voidRefusal.message, null);
      throw new AccountingInvoicePushError(voidRefusal.code, 409, voidRefusal.message, { cause: err });
    }
    // #5180: separate "QuickBooks is unhappy right now" from "QuickBooks will
    // never allow this". A payment applied to the invoice in QuickBooks makes
    // the void permanently impossible until an operator removes it there, so
    // the message names that action instead of the generic sync failure.
    const blockedByPayments = providerErrorKindOf(err) === 'payment_linked';
    const label = accountingProviderDisplayName(conn.provider);
    const message = blockedByPayments
      ? voidBlockedByPaymentsMessage(err, label)
      : sanitizeInvoiceSyncErrorMessage(err, label);
    logProviderFault('voidInvoice', mappingRow.id, err);
    if (!isRepeatedInvoiceFailure(mappingRow)) {
      captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
        // Provider tags FIRST so a provider can never overwrite a core key.
        ...providerTelemetryTags(err),
        service: 'accountingInvoicePush',
        accounting_mapping_id: mappingRow.id,
        invoice_id: invoiceId,
      });
    }
    // Own short context so the marker COMMITS before the throw below.
    await markInvoiceMappingErrorInOwnContext(runInDbContext, mappingRow.id, partnerId, message, null);
    if (blockedByPayments) throw new AccountingInvoicePushError('void_blocked_by_payments', 409, message);
    throw new AccountingInvoicePushError('provider_error', 502, message);
  }
  // The provider shows no such invoice. That is the last word only when a create
  // had the time to become visible; until then the void stays owed (#15344).
  if (!voidResult || !mappingSeam) {
    const owedFor = mappingRow.pendingOp === 'void' && mappingRow.pendingSince ? Date.now() - mappingRow.pendingSince.getTime() : 0;
    if (owedFor >= INVOICE_NOT_FOUND_FINAL_MS) return;
    throw new AccountingInvoicePushError(
      'create_unconfirmed', 409, invoicePushMessages.voidNotVisible(accountingProviderDisplayName(conn.provider)),
    );
  }
  const seam = mappingSeam;

  // Success: sync_status/last_error are left exactly as they were (still
  // 'synced'/null from the original push) — a void does not change whether
  // the invoice's LAST sync succeeded.
  //
  // The SyncToken IS new state, though: a void bumps the Invoice's revision,
  // so keeping the old one hands the next write a guaranteed 5010 (walk item
  // 37). BEST EFFORT ON PURPOSE — QuickBooks has already voided the invoice, so
  // failing the caller here would report a void that actually happened as an
  // error, and the stale token is self-healing anyway (`pushInvoice` and
  // `voidInvoice` both re-read on 5010). Skipped entirely when the response
  // carried no token, so a tokenless reply cannot NULL out a good one.
  if (prep.recover) {
    // Refinement 22: this row never recorded a remote id at all — record the
    // one the recovery lookup found, and confirm the link, same best-effort
    // shape and zero-row capture as the SyncToken persist below.
    try {
      const rows = await runInDbContext(() => db
        .update(accountingEntityMappings)
        .set({
          remoteEntityId: seam.remoteEntityId,
          remoteSyncToken: voidResult.remoteVersion ?? seam.remoteSyncToken,
          linkStatus: 'confirmed',
          ...touchInvoiceRow(),
          createUnclearSince: null,
        })
        .where(and(
          eq(accountingEntityMappings.id, mappingRow.id),
          eq(accountingEntityMappings.partnerId, partnerId),
          // A push can land its own remote id on this row between the
          // recovery lookup above and this write (the row was `error`, not
          // locked against a concurrent push) — never overwrite a link that
          // already exists, even with the same value the lookup itself found.
          isNull(accountingEntityMappings.remoteEntityId),
        ))
        .returning({ id: accountingEntityMappings.id }));
      if (!rows[0]) {
        captureException(
          new Error(`void recovery persist matched no accounting_entity_mappings row, or it was already linked (id=${mappingRow.id})`),
          undefined,
          { service: 'accountingInvoicePush', accounting_mapping_id: mappingRow.id, invoice_id: invoiceId },
        );
      }
    } catch (dbErr) {
      captureException(dbErr instanceof Error ? dbErr : new Error(String(dbErr)), undefined, {
        service: 'accountingInvoicePush', accounting_mapping_id: mappingRow.id, invoice_id: invoiceId,
      });
    }
  } else if (voidResult.remoteVersion && voidResult.remoteVersion !== mappingRow.remoteSyncToken) {
    try {
      const rows = await runInDbContext(() => db
        .update(accountingEntityMappings)
        .set({ remoteSyncToken: voidResult.remoteVersion, ...touchInvoiceRow() })
        .where(and(
          eq(accountingEntityMappings.id, mappingRow.id),
          eq(accountingEntityMappings.partnerId, partnerId),
        ))
        .returning({ id: accountingEntityMappings.id }));
      if (!rows[0]) {
        captureException(
          new Error(`void SyncToken persist matched no accounting_entity_mappings row (id=${mappingRow.id})`),
          undefined,
          { service: 'accountingInvoicePush', accounting_mapping_id: mappingRow.id, invoice_id: invoiceId },
        );
      }
    } catch (dbErr) {
      captureException(dbErr instanceof Error ? dbErr : new Error(String(dbErr)), undefined, {
        service: 'accountingInvoicePush', accounting_mapping_id: mappingRow.id, invoice_id: invoiceId,
      });
    }
  }
}
