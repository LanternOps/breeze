import { renoticeSchedule, getInvoiceAutopayView } from './autopay/invoiceControls';
import { planAutopayForInvoice } from './autopay/scheduler';
import { assertCollectionAmountAvailable, assertNoActiveCollection } from './autopay/reservation';
import { randomUUID } from 'node:crypto';
import { and, eq, desc, lt, inArray, notInArray, or, sql, count, getTableColumns, isNull, exists } from 'drizzle-orm';
import { assertInTransaction, db, getCurrentDbAccessContext, runOutsideDbContext, withDbTransactionIfHeld, withSystemDbAccessContext } from '../db';
import type { AccountingPushQuestion } from '@breeze/shared';
import { requestLikeFromSnapshot, writeAuditEvent } from './auditEvents';
import {
  invoiceCollectionAttempts, invoices, invoiceLines, invoiceLineDevices, invoicePayments, invoiceStripePayments, organizations, partners,
  catalogBundleComponents, catalogItems, contracts, contractLines, timeEntries, ticketParts, tickets,
  accountingEntityMappings, accountingConnections, portalBranding, aiUsageCharges
} from '../db/schema';
import { sqlOpenForOverdue } from '../db/schema/invoices';
import { getConnection } from './stripeConnectService';
import { computeLineTotal, computeInvoiceTotals, resolveEffectiveTaxRate, deriveInvoiceStatus, toCents, fromCents } from './invoiceMath';
import { cameFromQuote, signedValuesOf } from './invoiceSource';
import { computeDueDate, resolveInvoiceTermsDays } from './invoiceTerms';
import { billingJobDay, partnerCalendarDay, partnersBehindUtcDay } from './partnerCalendarDay';
import { resolvePrice, computeBundleEconomics, CatalogServiceError, type CatalogActor } from './catalogService';
import { snapshotCost } from './catalogPricing';
// formatInvoiceNumber is shared with the standalone allocator; issueInvoice
// inlines the counter upsert itself (rather than calling allocateInvoiceCounter)
// to keep allocation atomic with the number write inside its single transaction.
import { formatInvoiceNumber } from './invoiceNumbers';
import { emitInvoiceEvent } from './invoiceEvents';
import { resolveDraftBillTo, invoiceTicketNumberSql, invoiceTicketCategorySql, invoiceLineTicketNumberSql, invoiceLineTicketSubjectSql, invoiceLineTicketCategorySql } from './invoiceRenderHelpers';
import { freezeDocumentFooter } from './documentFooter';
import { resolveOrgTaxRate, resolveOrgTaxRateOn, OrgNotVisibleForTaxError, PartnerNotVisibleForTaxError } from './taxRateResolver';
import { stampedPresentation } from './invoicePresentation';
import { partnerPageSizeWire } from './documentThemes';
import { enqueueInvoicePdfRender } from '../jobs/invoiceWorker';
import {
  enqueueAccountingInvoicePush, enqueueAccountingInvoiceVoid,
  enqueueAccountingPaymentPush, enqueueAccountingPaymentDelete,
} from '../jobs/accountingSyncWorker';
import type { MappingSyncStatus } from './accounting/accountingMappingService';
import { requestPaymentPush, requestPaymentDelete, fanOutOwedPayments } from './accounting/accountingPaymentPush';
import { resolveActiveConnectionFor } from './accounting/accountingConnectionService';
import { oweInvoicePush, oweInvoiceVoid } from './accounting/accountingInvoiceOutbox';
import { captureException } from './sentry';
import type { DbContextRunner } from './accounting/dbContextGuard';
import { isInvoiceRemoteDeletedMarker, type AccountingProviderId } from './accounting/types';
import { accountingProviderDisplayName, LEGACY_UNTARGETED_JOB_PROVIDER } from './accounting/providerRegistry';
import { gatherOrgTimeEntries, gatherOrgParts, gatherOrgAiUsageCharges, gatherTicketBillables, mergeAssembly, type AssemblyResult, type DraftLineSpec, type MissingRateSpec } from './invoiceAssembly';
import {
  countLeftOut, findDraftsHolding, leftOutOfOrg, leftOutOfTicket, lockInvoiceAssembly, workOnDraftError, type AssemblyActor, type LeftOutWork,
} from './invoiceAssemblyReview';
import { buildSellerSnapshot, buildBillToAddress } from './sellerSnapshot';
import { hourBlockHoldWindows, isHeldForHourBlock } from './contractHourBlockHolds';
import {
  asShown, invoiceSourceChanges, invoiceTimeChanges, planTimeLineRefresh, sameSourceChange, sameSourceChanges, sameTimeChanges, summarizeRefresh, tookOverAsShown,
  type InvoiceSourceChange, type InvoiceTimeChange, type RefreshEntry, type ShownSourceChange, type ShownTimeChange, type SourceChangesAnswer,
  type TimeLineRefreshOutcome, type TimeLineRefreshSummary,
} from './invoiceTimeLineRefresh';
import { InvoiceServiceError, assertAppendixChoosable, requireOrgAccess } from './invoiceTypes';
import { invoiceAccessConditions, invoiceListConditions, invoiceListSort, type InvoiceListFilter, type InvoiceListSort } from './invoiceListQuery';
import { afterCursor, cursorSelection, listOrderBy, type ListSortDirection } from './billingListSql';
import { findPaymentByIdempotencyKey, assertSameRecordedPayment, type InvoicePaymentRow } from './invoicePaymentIdempotency';
import {
  assertInvoiceSessionsRevoked,
  requestInvoiceSessionRevocation,
} from './stripeSessionRevocation';
import { assignProfileToOrg, clearOrgAssignment } from './billingProfileService';
import { changeOrgCurrency } from './orgCurrencyService';
import { readOrgStampingDefaults, OrgCurrencyServiceError, type DbExecutor as OrgLockExecutor } from './orgCurrencyCore';
import { buildAutomationEligibleOrgPredicate } from './tenantStatus';

/**
 * Boundary mapping for the org SHARE barrier (#3778, review finding 1).
 * `orgCurrencyCore` is domain-neutral by design and throws its own
 * `OrgCurrencyServiceError`; this service's route boundary rethrows anything it
 * does not recognise, so an unmapped ORG_NOT_FOUND would surface as a 500
 * instead of the 404 this path returned before the barrier existed. Only
 * ORG_NOT_FOUND is translated — a serialization failure, a deadlock or a
 * genuine helper bug must keep its own identity.
 */
async function lockOrgStampingDefaults(tx: OrgLockExecutor, orgId: string): Promise<{ currencyCode: string }> {
  try {
    return await readOrgStampingDefaults(tx, orgId);
  } catch (err) {
    if (err instanceof OrgCurrencyServiceError && err.code === 'ORG_NOT_FOUND') {
      throw new InvoiceServiceError('Organization not found', 404, 'ORG_NOT_FOUND');
    }
    throw err;
  }
}

import { resolvePartnerDocumentLocale } from './documentLocale';
import { retryOnTransientLockError } from '../utils/pgErrors';
import { mergeBillingContact, type ContactBlob } from './contacts/compat';
import type { InvoiceActor } from './invoiceTypes';
import { lockTicketsForWrite } from './ticketRowLock';
import { assertInvoiceBillingEnabled, assertInvoiceBillingEnabledById } from './invoiceBillingGate';
import { isRepresentableInCurrency, minorUnitExponent, roundToCurrency, buildStripeCurrencyWarning, stampInvoiceLineDetail, resolveInvoiceLineDetail, invoiceLineText, type InvoiceLineDetail, type InvoiceLineGrouping, type ManualLineInput, type RecordPaymentInput } from '@breeze/shared';

import { documentLabelsFor, type CustomerInvoiceHeaderDto, type CustomerInvoiceLineCore, type DocumentBillToAddress, type DocumentSellerSnapshot } from '@breeze/shared/documents';

function requirePartner(actor: InvoiceActor): string {
  if (!actor.partnerId) throw new InvoiceServiceError('Partner could not be resolved', 400, 'PARTNER_UNRESOLVABLE');
  return actor.partnerId;
}

export { requireOrgAccess };

/**
 * Site-axis guard mirroring `siteAccessCheck` (middleware/auth.ts). An actor
 * with no `allowedSiteIds` (undefined) is unrestricted — this is a no-op, so
 * partner/system callers and all-sites org users are unaffected. A site-restricted
 * actor may only touch a siteId in its allowlist; a null/undefined siteId (an
 * org-level invoice with no site) is DENIED, exactly as the auth closure denies a
 * restricted caller for a null site.
 */
export function requireSiteAccess(actor: InvoiceActor, siteId: string | null | undefined): void {
  if (!actor.allowedSiteIds) return; // unrestricted (partner/system, or all-sites org user)
  if (!siteId || !actor.allowedSiteIds.includes(siteId)) {
    throw new InvoiceServiceError('Site access denied', 403, 'SITE_DENIED');
  }
}

/** Org + site guard for a loaded invoice row (the common case). */
export function requireInvoiceAccess(actor: InvoiceActor, inv: { orgId: string; siteId: string | null }): void {
  requireOrgAccess(actor, inv.orgId);
  requireSiteAccess(actor, inv.siteId);
}

/**
 * Org + site guard for an invoice row loaded under a SYSTEM context (no RLS),
 * where the row is found whoever asks. An invoice in an organization the actor
 * cannot reach answers 404 INVOICE_NOT_FOUND, exactly like a missing id, so the
 * answer never tells an outsider which ids exist. The site leg is unchanged
 * (403 SITE_DENIED): it only runs for an actor inside the invoice's org.
 */
export function requireInvoiceVisible(actor: InvoiceActor, inv: { orgId: string; siteId: string | null }): void {
  if (actor.accessibleOrgIds !== null && !actor.accessibleOrgIds.includes(inv.orgId)) {
    throw new InvoiceServiceError('Invoice not found', 404, 'INVOICE_NOT_FOUND');
  }
  requireSiteAccess(actor, inv.siteId);
}

/** Either the ambient `db` handle or a `db.transaction` callback handle. */
type DbExecutor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function getOwnedInvoiceOr404(id: string, dbc: DbExecutor = db) {
  const rows = await dbc.select().from(invoices).where(eq(invoices.id, id)).limit(1);
  if (!rows[0]) throw new InvoiceServiceError('Invoice not found', 404, 'INVOICE_NOT_FOUND');
  return rows[0];
}

function assertDraft(inv: { status: string }): void {
  if (inv.status !== 'draft') throw new InvoiceServiceError('Invoice is not a draft', 409, 'NOT_A_DRAFT');
}

/**
 * #8972 W0 (spec "Ticketing: merge, SLA calendars, routing" §3.5): issuing or
 * voiding an invoice flips the billing status of time entries and parts,
 * which are ticket child rows, so it locks their TICKETS before those rows:
 * `FOR UPDATE` in ascending id order (lockTicketsForWrite), AFTER the
 * contracts / contract_lines and BEFORE time_entries. That is the billing
 * run's order: generateDueInvoice locks the contract first (#3778) and its
 * hour-block close then locks the tickets of the entries it claims
 * (lockHourBlockSourceTickets). Taking the tickets ahead of the invoice and
 * contract rows deadlocked against that run. No ticket-side writer locks an
 * invoice, line, contract or charge, so tickets after them cannot cycle.
 * No org SHARE: it cannot be this transaction's first lock, and issue / void
 * never took it before W0.
 *
 * `timeIds` / `partIds` come from the LOCKED invoice lines; their tickets are
 * read unlocked. A source relinked to another ticket after that read is then
 * flipped without its new ticket's lock: that is safe, because this
 * transaction never requests a ticket lock after it has locked a source row
 * (no late lock), so it can never hold a child row while waiting on a ticket.
 */
async function lockInvoiceSourceTickets(timeIds: readonly string[], partIds: readonly string[]): Promise<void> {
  const ticketIds = [
    ...(timeIds.length
      ? (await db.select({ ticketId: timeEntries.ticketId }).from(timeEntries).where(inArray(timeEntries.id, timeIds))).map((r) => r.ticketId)
      : []),
    ...(partIds.length
      ? (await db.select({ ticketId: ticketParts.ticketId }).from(ticketParts).where(inArray(ticketParts.id, partIds))).map((r) => r.ticketId)
      : []),
  ].filter((id): id is string => !!id);
  if (ticketIds.length === 0) return; // no ticket child rows on this invoice: nothing to take
  await lockTicketsForWrite(db, ticketIds);
}

/**
 * B10 lock-order anchor (#3774): every draft line/header writer takes the
 * INVOICE row lock first, then mutates lines, then recomputes totals — all in
 * one transaction. issueInvoice locks in the same order (invoice → lines →
 * source rows), so writer-vs-issue interleavings serialize on the invoice row
 * instead of deadlocking (the old line→invoice recompute order was AB/BA
 * against issuance) or leaving a line invisible to the frozen totals. The
 * invoice lock is also what serializes line-insert phantoms — line-level
 * FOR UPDATE alone cannot.
 */
async function lockDraftInvoice(tx: DbExecutor, invoiceId: string) {
  const rows = await tx.select().from(invoices).where(eq(invoices.id, invoiceId)).limit(1).for('update');
  if (!rows[0]) throw new InvoiceServiceError('Invoice not found', 404, 'INVOICE_NOT_FOUND');
  assertDraft(rows[0]);
  return rows[0];
}

/**
 * Invoice-first lock anchor for the interactive contract-line producer.
 * The caller continues with the contract lock in the same ambient transaction,
 * matching addContractLine's canonical invoice -> contract order. Exporting the
 * narrow authorized wrapper keeps lockDraftInvoice itself private.
 */
async function lockContractLineDestinationAndSource(
  tx: DbExecutor,
  invoiceId: string,
  contractId: string,
  actor: InvoiceActor,
) {
  const inv = await lockDraftInvoice(tx, invoiceId);
  requireInvoiceAccess(actor, inv);
  const [contractRow] = await tx.select({
    id: contracts.id, orgId: contracts.orgId, currencyCode: contracts.currencyCode,
  }).from(contracts).where(eq(contracts.id, contractId)).limit(1).for('update');
  if (!contractRow) throw new InvoiceServiceError('Contract not found', 404, 'INVALID_STATE');
  if (contractRow.orgId !== inv.orgId) {
    throw new InvoiceServiceError('Contract line is not available for this invoice', 404, 'INVALID_STATE');
  }
  return { invoice: inv, contract: contractRow };
}

export async function lockContractLineMaterializationSource(
  invoiceId: string,
  contractId: string,
  actor: InvoiceActor,
) {
  assertInTransaction('lockContractLineMaterializationSource');
  return lockContractLineDestinationAndSource(db, invoiceId, contractId, actor);
}

export async function createManualInvoice(input: { orgId: string; siteId?: string; notes?: string; termsAndConditions?: string; currencyCode?: string }, actor: InvoiceActor) {
  const partnerId = requirePartner(actor);
  requireOrgAccess(actor, input.orgId);
  requireSiteAccess(actor, input.siteId ?? null);
  await assertInvoiceBillingEnabled(input.orgId);
  // Stamp the document currency at creation (spec §5): the explicit override
  // (used internally by contract generation, which copies the CONTRACT's stamp)
  // or the org's currency — never the partner's, and never a DB default.
  // Creation barrier (#3778): the org default is read under a SHARE lock held
  // to commit, so `changeOrgCurrency`'s FOR UPDATE either sees this draft in its
  // in-lock summary or this insert re-reads the NEW default — a default-derived
  // stamp can never commit unseen. An explicit `currencyCode` is a source copy
  // (contract generation) and must NOT reread the org.
  const rows = await db.transaction(async (tx) => {
    let currencyCode = input.currencyCode;
    if (!currencyCode) {
      currencyCode = (await lockOrgStampingDefaults(tx, input.orgId)).currencyCode;
    }
    return tx.insert(invoices).values({
      partnerId, orgId: input.orgId, siteId: input.siteId ?? null, status: 'draft',
      notes: input.notes ?? null, termsAndConditions: input.termsAndConditions ?? null,
      currencyCode, createdBy: actor.userId
    }).returning();
  });
  return rows[0]!;
}

/** Draft-time effective tax rate, org → partner → 0 (#6227, settings audit M18) —
 *  the SAME precedence issue applies, through the shared resolver core, so a
 *  draft's persisted totals match what issue will charge (until a rate changes;
 *  issue still re-resolves and stamps the rate current at issue).
 *
 *  resolveOrgTaxRateOn reads on `dbc` — the caller's locked transaction — and
 *  never escalates: resolveOrgTaxRate's partner-axis escape would open a second
 *  pooled transaction while this one holds the invoice row lock (quorum
 *  amendment 6). An invisible org maps to the usual 404; an invisible partner
 *  (PartnerNotVisibleForTaxError — a caller without partner/system scope, which
 *  no current path is) propagates as a 500 rather than silently dropping the
 *  partner rate. Returns the persisted numeric(8,5) fraction, never null. */
async function effectiveRateForOrg(inv: { orgId: string; partnerId: string }, dbc: DbExecutor = db): Promise<string> {
  try {
    return (await resolveOrgTaxRateOn(dbc, { orgId: inv.orgId, partnerId: inv.partnerId })) ?? NO_TAX_RATE;
  } catch (err) {
    if (err instanceof OrgNotVisibleForTaxError) {
      throw new InvoiceServiceError('Organization not found', 404, 'ORG_NOT_FOUND');
    }
    if (err instanceof PartnerNotVisibleForTaxError) {
      // Unreachable from today's partner/system-scoped callers — if it fires, a
      // new caller broke that assumption. Log the context so the 500 is traceable.
      console.error('[invoiceService] DRAFT_TAX_PARTNER_NOT_VISIBLE', { orgId: inv.orgId, partnerId: inv.partnerId });
    }
    throw err;
  }
}

/** The footer that a document whose footer was never frozen prints now: an invoice issued before #7216. */
async function footerOfToday(inv: { orgId: string; partnerId: string }): Promise<string> {
  const [partner] = await db.select({ footer: partners.invoiceFooter }).from(partners).where(eq(partners.id, inv.partnerId)).limit(1);
  const [branding] = await db.select({ footer: portalBranding.footerText }).from(portalBranding).where(eq(portalBranding.orgId, inv.orgId)).limit(1);
  return freezeDocumentFooter({ documentTerms: null, partnerFooter: partner?.footer ?? null, brandingFooter: branding?.footer ?? null });
}
const NO_TAX_RATE = resolveEffectiveTaxRate({ taxExempt: true, orgRate: null, partnerRate: null });

/** Recompute subtotal/tax/total/balance from the invoice's current lines. Draft-time
 *  uses the org → partner effective rate (a reissued quote invoice: the signed rate); on issue the snapshotted tax_rate is passed instead.
 *  Writers holding the invoice row lock pass their `tx` so the recompute stays inside
 *  the same transaction (a global-db call here would escape the lock scope). */
export async function recomputeInvoiceTotals(invoiceId: string, taxRateOverride?: string | null, dbc: DbExecutor = db) {
  const inv = await getOwnedInvoiceOr404(invoiceId, dbc);
  // Frozen invoices can never be re-totaled by a direct call. issueInvoice computes
  // totals inline with the snapshot rate and does NOT call this; assembly recomputes
  // a fresh draft (still draft here), so this guard is safe on both paths.
  assertDraft(inv);
  const lines = await dbc.select({
    lineTotal: invoiceLines.lineTotal, taxable: invoiceLines.taxable, customerVisible: invoiceLines.customerVisible
  }).from(invoiceLines).where(eq(invoiceLines.invoiceId, invoiceId));
  let taxRate = taxRateOverride;
  if (taxRate === undefined) {
    const signed = await signedValuesOf(dbc, inv);
    taxRate = signed ? signed.taxRate : await effectiveRateForOrg(inv, dbc);
  }
  const totals = computeInvoiceTotals(lines, taxRate, inv.currencyCode);
  const balance = fromCents(toCents(totals.total) - toCents(inv.amountPaid));
  await dbc.update(invoices).set({
    subtotal: totals.subtotal, taxRate, taxTotal: totals.taxTotal, total: totals.total, balance, updatedAt: new Date()
  }).where(eq(invoices.id, invoiceId));
}

/** The catalog-side actor for a price resolution on behalf of an invoice actor. */
function catalogActorFrom(actor: InvoiceActor): CatalogActor {
  return { userId: actor.userId, partnerId: actor.partnerId, accessibleOrgIds: actor.accessibleOrgIds };
}

/**
 * Multi-currency wave 3 (#3775): resolve a catalog item's sell price in the
 * INVOICE's currency on the already-locked tx (invoice → lines → catalog plain
 * SELECTs — no new lock edge). A price-book gap is mapped to the invoice's own
 * typed 409; every other catalog error propagates unchanged.
 */
async function resolveInvoicePrice(tx: DbExecutor, catalogItemId: string, inv: { currencyCode: string; orgId: string }, actor: InvoiceActor) {
  try {
    return await resolvePrice(catalogItemId, inv.currencyCode, inv.orgId, catalogActorFrom(actor), tx);
  } catch (err) {
    if (err instanceof CatalogServiceError && (err.code === 'NO_PRICE_FOR_CURRENCY' || err.code === 'PRICE_NOT_REPRESENTABLE')) {
      throw new InvoiceServiceError(err.message, 409, err.code);
    }
    throw err;
  }
}

/**
 * Wave-6 release gate (W6-G1-1): every hand-entered money value persisted on an
 * invoice line must be representable in the INVOICE's stamped currency — never
 * the org's current one, and never silently re-rounded (owner-fixed: no
 * conversion, snapshots rule). Mirrors catalogService's assertRepresentable.
 */
function assertRepresentable(value: string, currencyCode: string): void {
  if (!isRepresentableInCurrency(value, currencyCode)) {
    throw new InvoiceServiceError(
      `${value} is not representable in ${currencyCode} — this currency has ${minorUnitExponent(currencyCode)} decimal place(s)`,
      400, 'PRICE_NOT_REPRESENTABLE'
    );
  }
}

async function insertLineAndRecompute(
  tx: DbExecutor,
  invoiceId: string,
  orgId: string,
  spec: Omit<typeof invoiceLines.$inferInsert, 'invoiceId' | 'orgId' | 'sortOrder'>
) {
  const sortRows = await tx.select({ max: invoiceLines.sortOrder }).from(invoiceLines)
    .where(eq(invoiceLines.invoiceId, invoiceId)).orderBy(desc(invoiceLines.sortOrder)).limit(1);
  const nextSort = (sortRows[0]?.max ?? 0) + 1;
  const [line] = await tx.insert(invoiceLines).values({ ...spec, invoiceId, orgId, sortOrder: nextSort }).returning();
  await recomputeInvoiceTotals(invoiceId, undefined, tx);
  return line!;
}

export async function addManualLine(invoiceId: string, input: ManualLineInput, actor: InvoiceActor) {
  return db.transaction(async (tx) => {
    const inv = await lockDraftInvoice(tx, invoiceId); requireInvoiceAccess(actor, inv); await assertInvoiceBillingEnabled(inv.orgId);
    const unitPrice = Number(input.unitPrice).toFixed(2);
    const costBasis = input.costBasis != null ? Number(input.costBasis).toFixed(2) : null;
    assertRepresentable(unitPrice, inv.currencyCode);
    if (costBasis != null) assertRepresentable(costBasis, inv.currencyCode);
    const lineTotal = computeLineTotal(String(input.quantity), String(input.unitPrice), inv.currencyCode);
    return insertLineAndRecompute(tx, invoiceId, inv.orgId, {
      sourceType: 'manual', sourceId: null, catalogItemId: null, parentLineId: null, ticketId: null,
      name: input.name ?? null, description: input.description ?? null, quantity: String(input.quantity), unitPrice,
      costBasis,
      taxable: input.taxable, customerVisible: true, lineTotal, isUnapprovedTime: false
    });
  });
}

export async function addCatalogLine(invoiceId: string, catalogItemId: string, quantity: number, actor: InvoiceActor) {
  return db.transaction(async (tx) => {
    const inv = await lockDraftInvoice(tx, invoiceId); requireInvoiceAccess(actor, inv); await assertInvoiceBillingEnabled(inv.orgId);
    // Price book in the invoice's currency (org override → catalog_item_prices),
    // never another currency's row, never converted.
    const resolved = await resolveInvoicePrice(tx, catalogItemId, inv, actor);
    const [item] = await tx.select({ name: catalogItems.name, description: catalogItems.description, isBundle: catalogItems.isBundle }).from(catalogItems).where(eq(catalogItems.id, catalogItemId)).limit(1);
    if (item?.isBundle) throw new InvoiceServiceError('Use addBundleLine for bundles', 400, 'INVALID_STATE');
    const qty = String(quantity);
    return insertLineAndRecompute(tx, invoiceId, inv.orgId, {
      sourceType: 'catalog', sourceId: null, catalogItemId, parentLineId: null, ticketId: null,
      name: item?.name ?? 'Catalog item', description: item?.description ?? null, quantity: qty, unitPrice: resolved.unitPrice,
      // Cost is only meaningful in the line's currency: a cost stamped in another
      // currency makes the margin unavailable (no conversion), so snapshot null.
      costBasis: resolved.marginAvailable ? resolved.costBasis : null,
      taxable: resolved.taxable, customerVisible: true,
      lineTotal: computeLineTotal(qty, resolved.unitPrice, inv.currencyCode), isUnapprovedTime: false
    });
  });
}

export async function addBundleLine(invoiceId: string, bundleId: string, quantity: number, actor: InvoiceActor) {
  return db.transaction(async (tx) => {
    const inv = await lockDraftInvoice(tx, invoiceId); requireInvoiceAccess(actor, inv); await assertInvoiceBillingEnabled(inv.orgId);
    // Economics in the INVOICE's currency on the locked tx (throws NOT_A_BUNDLE etc.).
    // The bundle's own gap and any component gap are typed 409s — a bundle is
    // never billed from a partial price book (wave 3, #3775).
    const econ = await computeBundleEconomics(bundleId, inv.currencyCode, inv.orgId, catalogActorFrom(actor), tx);
    if (econ.headlinePrice === null) {
      // Both headline gaps are typed 409s here (#3775 review #1). A legacy
      // non-representable row keeps the resolver's actionable text — telling the
      // operator to "add a price" when a wrong one already exists is a dead end.
      throw new InvoiceServiceError(
        econ.headlineGapMessage ?? `Bundle has no ${inv.currencyCode} price`,
        409,
        econ.headlineGap === 'PRICE_NOT_REPRESENTABLE' ? 'PRICE_NOT_REPRESENTABLE' : 'NO_PRICE_FOR_CURRENCY'
      );
    }
    if (!econ.priceBookComplete) {
      throw new InvoiceServiceError(
        `Bundle has no ${inv.currencyCode} price for ${econ.missingPriceComponentIds.length} component(s)`,
        409, 'PRICE_BOOK_INCOMPLETE'
      );
    }
    const [bundle] = await tx.select({ name: catalogItems.name, description: catalogItems.description }).from(catalogItems).where(eq(catalogItems.id, bundleId)).limit(1);
    const qty = String(quantity);
    const parent = await insertLineAndRecompute(tx, invoiceId, inv.orgId, {
      sourceType: 'bundle', sourceId: null, catalogItemId: bundleId, parentLineId: null, ticketId: null,
      name: bundle?.name ?? 'Bundle', description: bundle?.description ?? null, quantity: qty, unitPrice: econ.headlinePrice,
      costBasis: econ.totalCost, // null when any component's cost is unknown (NULL, #9223) or in another currency (margin unavailable)
      taxable: true, customerVisible: true,
      lineTotal: computeLineTotal(qty, econ.headlinePrice, inv.currencyCode), isUnapprovedTime: false
    });
    // child component lines (unit_price 0, visibility per show_on_invoice)
    const comps = await tx.select({
      componentItemId: catalogBundleComponents.componentItemId, quantity: catalogBundleComponents.quantity,
      showOnInvoice: catalogBundleComponents.showOnInvoice, revenueAllocation: catalogBundleComponents.revenueAllocation,
      allocationCurrency: catalogBundleComponents.allocationCurrency,
      name: catalogItems.name, description: catalogItems.description,
      costBasis: catalogItems.costBasis, costCurrency: catalogItems.costCurrency
    }).from(catalogBundleComponents)
      .innerJoin(catalogItems, eq(catalogItems.id, catalogBundleComponents.componentItemId))
      .where(eq(catalogBundleComponents.bundleItemId, bundleId));
    for (const comp of comps) {
      await tx.insert(invoiceLines).values({
        invoiceId, orgId: inv.orgId, sourceType: 'bundle', sourceId: null, catalogItemId: comp.componentItemId,
        parentLineId: parent.id, ticketId: null, name: comp.name, description: comp.description ?? null, quantity: comp.quantity, unitPrice: '0.00',
        // Child cost snapshots only when stamped in the invoice's currency AND
        // representable in it (a legacy fractional-yen cost is a gap, #3775 review #4).
        costBasis: snapshotCost(comp.costBasis, comp.costCurrency, inv.currencyCode),
        // An allocation travels onto the line only when authored in the
        // invoice's currency (#3775 review #7); otherwise it is unavailable
        // (null) — never relabelled as an invoice-currency amount.
        revenueAllocation: comp.allocationCurrency === inv.currencyCode ? comp.revenueAllocation : null,
        taxable: false,
        customerVisible: comp.showOnInvoice, lineTotal: '0.00', isUnapprovedTime: false,
        sortOrder: parent.sortOrder // children sort directly under the parent
      });
    }
    await recomputeInvoiceTotals(invoiceId, undefined, tx);
    return parent;
  });
}

/**
 * Add a line sourced from a recurring contract (sub-project 3). This is an
 * internal engine helper — callers MUST supply org-scoped, engine-resolved
 * inputs (quantity computed by the contract engine, sourceId scoped to the
 * originating contract_line). Do NOT wire this directly to an HTTP endpoint.
 *
 * When catalogItemId is supplied the price, taxable flag, and costBasis are
 * authoritative from resolvePrice in the INVOICE's currency (tenant-scoped;
 * throws if inaccessible). **Price-book gap fallback (wave 3, #3775):** when the
 * catalog has no price in that currency (NO_PRICE_FOR_CURRENCY) the line is
 * billed at the CONTRACT LINE's stamped snapshot (`input.unitPrice` /
 * `input.taxable`, costBasis null) instead of failing the billing run or
 * converting. The B2 guard below has already proven that snapshot is in the
 * invoice's currency, so the fallback never crosses currencies. The gap is
 * never silent: the result carries `pricedFrom: 'contract_snapshot'` so
 * generateDueInvoice can report it (GenerateResult.priceBookGaps) and the
 * contract worker can log it. Any other CatalogServiceError still propagates.
 * On the non-catalog path the caller-supplied unitPrice and taxable are used,
 * with numeric normalization and a non-negative guard applied (reported as
 * `pricedFrom: 'contract_snapshot'` too — a non-catalog line IS its snapshot).
 * sourceId carries the originating contract_line id (already org-scoped by
 * the contract engine — no additional scoping is applied here).
 */
export type ContractLinePricedFrom = 'org_override' | 'price_book' | 'contract_snapshot';

/** invoice_lines.name is varchar(255). */
const INVOICE_LINE_NAME_MAX = 255;

/**
 * #9664: the title + blurb of a contract-sourced invoice line. The staff
 * views, the invoice PDF and the portal print `name` as the title and
 * `description` as the blurb under it (falling back to `description` as the
 * title only when `name` is NULL), so a contract line stored with name NULL
 * showed an empty Name box in the editor. The accounting push sends only the
 * title (`name ?? description`), never the blurb.
 *
 * The title is the catalog item's name when the line references one, else the
 * first non-blank line of the contract line's text. `description` then keeps
 * only what the title does not already say — a blurb that repeats the title
 * would print twice on the PDF and portal. When the title had to be capped to
 * the column, the full text stays as the blurb so nothing is lost.
 *
 * `titleSuffix` (a derived line's marker, e.g. the hour-block overage period)
 * is appended to the TITLE and always survives the cap, so a multi-line base
 * text can never push it down into the blurb.
 */
function contractInvoiceLineLabel(
  text: string, catalogName: string | null, titleSuffix = '',
): { name: string | null; description: string | null } {
  const capped = (s: string) => {
    const room = INVOICE_LINE_NAME_MAX - titleSuffix.length;
    return s.length <= room
      ? { value: `${s}${titleSuffix}`, truncated: false }
      : { value: `${s.slice(0, room - 1)}…${titleSuffix}`, truncated: true };
  };
  const full = text.trim();
  const catalogTitle = catalogName?.trim();
  if (catalogTitle) {
    const { value } = capped(catalogTitle);
    return { name: value, description: full && full !== catalogTitle ? full : null };
  }
  const [first = '', ...rest] = full.split(/\r?\n/);
  const firstLine = first.trim();
  // Unreachable while contract_lines.description is validated non-blank; a
  // blank text stays a legacy (name NULL) line rather than a '—' title.
  if (!firstLine) return { name: titleSuffix.trim() || null, description: full || null };
  const { value, truncated } = capped(firstLine);
  if (truncated) return { name: value, description: full };
  const blurb = rest.join('\n').trim();
  return { name: value, description: blurb || null };
}

export async function addContractLine(
  invoiceId: string,
  input: {
    description: string;
    quantity: string;        // fixed-2-decimal string
    unitPrice: string;       // fixed-2-decimal string (used on non-catalog path)
    taxable: boolean;        // used on non-catalog path
    catalogItemId?: string | null;
    sourceId?: string | null; // contract_line id
    /**
     * #3205 W04: per-unit cost basis for a DERIVED line (an overage) that
     * inherits its origin line's basis, so computeInvoiceProfit does not report
     * it as pure margin. Honoured on the NON-CATALOG path only — on the catalog
     * path the price resolver stays authoritative for cost as well as price.
     */
    costBasis?: string | null;
    /** The owning CONTRACT id — durable lineage (#3778). REQUIRED: a
     *  source_type='contract' line without it is a 500-worthy bug, never a
     *  silent insert, because the ACTIVE-contract restamp keys on this column. */
    contractId: string;
    /** #9664: appended to the line's title (not its text), e.g. the hour-block
     *  overage period, so it stays in the title for a multi-line base text. */
    titleSuffix?: string;
  },
  actor: InvoiceActor
): Promise<{ line: typeof invoiceLines.$inferSelect; pricedFrom: ContractLinePricedFrom }> {
  return db.transaction(async (tx) => {
    // Wave 6 (#3778): the contract id is not optional at the service layer.
    if (!input.contractId) {
      throw new InvoiceServiceError('contractId is required for a contract-sourced line', 500, 'INVALID_STATE');
    }

    // PRODUCER SERIALIZATION (#3778): lock the PARENT CONTRACT after the invoice
    // lock and before validating/inserting, preserving the established
    // `invoice -> contract` order. Without it, a concurrent ACTIVE-contract
    // restamp could commit between this read and this insert, leaving an
    // old-currency line on a live draft that eligibility never saw.
    const { invoice: inv, contract: contractRow } = await lockContractLineDestinationAndSource(
      tx, invoiceId, input.contractId, actor,
    );

    // B2 guard (spec §5): a contract-sourced line may only land on an invoice in
    // the SAME currency as its contract — no conversion, no silent restamp. This
    // is the source-vs-header validation for contract lines; time entries/parts
    // are asserted the same way on the locked rows in issueInvoice (wave 4, #3776).
    // Asserted against the LOCKED contract row (wave 6) rather than an unlocked
    // contract_lines join, so the stamp cannot move underneath it.
    if (contractRow.currencyCode !== inv.currencyCode) {
      throw new InvoiceServiceError(
        `Contract is in ${contractRow.currencyCode}; this invoice is in ${inv.currencyCode} — contract lines cannot cross currencies`,
        400, 'CURRENCY_MISMATCH'
      );
    }

    // Quantity is always engine-supplied (e.g. device count) — normalize but do not override.
    const quantity = String(input.quantity);

    let unitPrice: string;
    let taxable: boolean;
    let costBasis: string | null = null;
    let pricedFrom: ContractLinePricedFrom;
    let catalogName: string | null = null;

    if (input.catalogItemId) {
      // Catalog path: resolve price through the tenant-scoped catalog service in
      // the invoice's currency, on the locked tx. resolvePrice throws if the item
      // is not accessible to the actor's org/partner, closing the cross-tenant
      // catalog reference hole (Finding 1). A price-book GAP is not an error
      // here — see the doc-comment: bill the contract line's stamped snapshot.
      let resolved: Awaited<ReturnType<typeof resolvePrice>> | null;
      try {
        resolved = await resolvePrice(input.catalogItemId, inv.currencyCode, inv.orgId, catalogActorFrom(actor), tx);
      } catch (err) {
        // PRICE_NOT_REPRESENTABLE (legacy fractional-yen row, #3775 review #4)
        // is the same class of gap — the book is unusable in this currency —
        // so billing falls back to the contract snapshot too, never the bad row.
        if (err instanceof CatalogServiceError && (err.code === 'NO_PRICE_FOR_CURRENCY' || err.code === 'PRICE_NOT_REPRESENTABLE')) resolved = null;
        else throw err;
      }
      if (resolved) {
        unitPrice = resolved.unitPrice;
        taxable = resolved.taxable;
        costBasis = resolved.marginAvailable ? resolved.costBasis : null;
        pricedFrom = resolved.source;
      } else {
        unitPrice = Number(input.unitPrice).toFixed(2);
        assertRepresentable(unitPrice, inv.currencyCode);
        taxable = input.taxable;
        costBasis = null;
        pricedFrom = 'contract_snapshot';
      }
      // #9664: the line's title. resolvePrice has already proven the item is
      // the actor's (it throws before a price-book gap otherwise).
      const [item] = await tx.select({ name: catalogItems.name }).from(catalogItems)
        .where(eq(catalogItems.id, input.catalogItemId)).limit(1);
      catalogName = item?.name ?? null;
    } else {
      // Non-catalog path: normalize like addManualLine/updateLine (Finding 2).
      unitPrice = Number(input.unitPrice).toFixed(2);
      assertRepresentable(unitPrice, inv.currencyCode);
      taxable = input.taxable;
      pricedFrom = 'contract_snapshot';
      if (Number(quantity) < 0 || Number(unitPrice) < 0) {
        throw new InvoiceServiceError('Negative amounts not allowed', 400, 'INVALID_AMOUNT');
      }
      costBasis = input.costBasis != null ? Number(input.costBasis).toFixed(2) : null;
      if (costBasis != null) assertRepresentable(costBasis, inv.currencyCode);
    }

    const line = await insertLineAndRecompute(tx, invoiceId, inv.orgId, {
      sourceType: 'contract', sourceId: input.sourceId ?? null, sourceContractId: input.contractId,
      catalogItemId: input.catalogItemId ?? null,
      parentLineId: null, ticketId: null, ...contractInvoiceLineLabel(input.description, catalogName, input.titleSuffix), quantity,
      unitPrice, costBasis, taxable, customerVisible: true,
      lineTotal: computeLineTotal(quantity, unitPrice, inv.currencyCode), isUnapprovedTime: false
    });
    return { line, pricedFrom };
  });
}

export async function updateLine(invoiceId: string, lineId: string, patch: { name?: string | null; description?: string | null; quantity?: number; unitPrice?: number; taxable?: boolean; customerVisible?: boolean }, actor: InvoiceActor) {
  return db.transaction(async (tx) => {
    const inv = await lockDraftInvoice(tx, invoiceId); requireInvoiceAccess(actor, inv); await assertInvoiceBillingEnabled(inv.orgId);
    const [existing] = await tx.select().from(invoiceLines).where(and(eq(invoiceLines.id, lineId), eq(invoiceLines.invoiceId, invoiceId))).limit(1);
    if (!existing) throw new InvoiceServiceError('Line not found', 404, 'LINE_NOT_FOUND');
    const quantity = patch.quantity != null ? String(patch.quantity) : existing.quantity;
    const unitPrice = patch.unitPrice != null ? Number(patch.unitPrice).toFixed(2) : existing.unitPrice;
    if (patch.unitPrice != null) assertRepresentable(unitPrice, inv.currencyCode);
    // #8606: only an ACTUAL description change marks the line hand-edited, so
    // a full-row save that resends the same text never opts it out of refresh.
    const descriptionChanged = patch.description !== undefined && patch.description !== existing.description;
    await tx.update(invoiceLines).set({
      name: patch.name !== undefined ? patch.name : existing.name,
      description: patch.description !== undefined ? patch.description : existing.description, quantity, unitPrice,
      descriptionEdited: descriptionChanged ? true : existing.descriptionEdited,
      taxable: patch.taxable ?? existing.taxable, customerVisible: patch.customerVisible ?? existing.customerVisible,
      lineTotal: computeLineTotal(quantity, unitPrice, inv.currencyCode)
    }).where(eq(invoiceLines.id, lineId));
    await recomputeInvoiceTotals(invoiceId, undefined, tx);
    return getOwnedInvoiceOr404(invoiceId, tx);
  });
}

/** The columns of a source entry that the refresh and the hours check read. */
const refreshEntryColumns = () => ({
  id: timeEntries.id, orgId: timeEntries.orgId, ticketId: timeEntries.ticketId, description: timeEntries.description,
  durationMinutes: timeEntries.durationMinutes, billableMinutes: timeEntries.billableMinutes,
  hourlyRate: timeEntries.hourlyRate, isApproved: timeEntries.isApproved, isBillable: timeEntries.isBillable,
  billingStatus: timeEntries.billingStatus, currencyCode: timeEntries.currencyCode,
  startedAt: timeEntries.startedAt, endedAt: timeEntries.endedAt,
});

/** The columns of a part that the comparison with its line reads. */
const refreshPartColumns = () => ({
  id: ticketParts.id, orgId: ticketParts.orgId, ticketId: ticketParts.ticketId, catalogItemId: ticketParts.catalogItemId,
  description: ticketParts.description, quantity: ticketParts.quantity, unitPrice: ticketParts.unitPrice,
  costBasis: ticketParts.costBasis, isBillable: ticketParts.isBillable, billingStatus: ticketParts.billingStatus,
  currencyCode: ticketParts.currencyCode,
});

/** A draft's time lines with their source entries, and what is needed to compare them. */
async function readDraftTimeLines(dbc: DbExecutor, inv: Pick<InvoiceRow, 'id' | 'orgId' | 'partnerId' | 'currencyCode'>, opts: { lock: boolean }) {
  const lines = await dbc.select({
    id: invoiceLines.id, sourceId: invoiceLines.sourceId, description: invoiceLines.description,
    descriptionEdited: invoiceLines.descriptionEdited, quantity: invoiceLines.quantity,
    unitPrice: invoiceLines.unitPrice, lineTotal: invoiceLines.lineTotal, customerVisible: invoiceLines.customerVisible,
    workDate: invoiceLines.workDate, workedMinutes: invoiceLines.workedMinutes, isUnapprovedTime: invoiceLines.isUnapprovedTime,
  }).from(invoiceLines)
    .where(and(eq(invoiceLines.invoiceId, inv.id), eq(invoiceLines.sourceType, 'time_entry')))
    .orderBy(invoiceLines.sortOrder, invoiceLines.id);
  const sourceIds = [...new Set(lines.map((l) => l.sourceId).filter((id): id is string => id !== null))];
  const read = dbc.select(refreshEntryColumns()).from(timeEntries).where(inArray(timeEntries.id, sourceIds)).orderBy(timeEntries.id);
  // FOR SHARE, in id order (the order issueInvoice takes FOR UPDATE on the
  // same rows): another invoice cannot bill, and a timesheet edit cannot
  // change, an entry between this eligibility read and the line write.
  // Lock order stays invoice → sources, like every other draft writer.
  const entries = sourceIds.length === 0 ? [] : await (opts.lock ? read.for('share') : read);
  // Same zone and hold rule assembly uses, so a refreshed line matches what
  // a fresh assembly of the entry would write.
  const [partner] = await dbc.select({ timezone: partners.timezone }).from(partners).where(eq(partners.id, inv.partnerId)).limit(1);
  const windows = lines.length === 0 ? [] : await hourBlockHoldWindows(inv.orgId);
  return {
    lines,
    byId: new Map(entries.map((e) => [e.id, e])),
    ctx: {
      orgId: inv.orgId, currencyCode: inv.currencyCode, timeZone: partner?.timezone || 'UTC',
      isHeld: (endedAt: Date) => isHeldForHourBlock(windows, endedAt),
    },
  };
}

/**
 * #8606: "Refresh from time entries" on an unissued draft. Re-reads each
 * time_entry line's source entry and refreshes the snapshot fields assembly
 * copied (description, work_date, worked_minutes, is_unapproved_time) through
 * the same helper assembly uses (planTimeLineRefresh → timeEntryToLineSpec).
 *
 * Never changes quantity, unit price, line total or the invoice totals; never
 * adds or removes a line. A hand-edited description (`description_edited`) is
 * kept. A line whose entry would now bill a different quantity is reported
 * `quantityDrifted` and left alone; an entry that assembly would no longer
 * gather (billed elsewhere, deleted, contract/no-charge, held for a block of
 * hours, ...) is skipped with its reason. Draft gathering never flips
 * billing_status, so `not_billed` is the only refreshable source state.
 *
 * Lock order matches every draft writer (B10): the invoice row first
 * (lockDraftInvoice → 409 NOT_A_DRAFT on anything issued), then lines.
 */
export async function refreshDraftTimeLines(invoiceId: string, actor: InvoiceActor): Promise<{
  invoiceId: string; orgId: string; summary: TimeLineRefreshSummary; lines: TimeLineRefreshOutcome[];
}> {
  return db.transaction(async (tx) => {
    const inv = await lockDraftInvoice(tx, invoiceId); requireInvoiceAccess(actor, inv); await assertInvoiceBillingEnabled(inv.orgId);
    const { lines, byId, ctx } = await readDraftTimeLines(tx, inv, { lock: true });
    const outcomes: TimeLineRefreshOutcome[] = [];
    for (const line of lines) {
      const plan = planTimeLineRefresh(line, line.sourceId ? byId.get(line.sourceId) : undefined, ctx);
      if (plan.set) await tx.update(invoiceLines).set(plan.set).where(eq(invoiceLines.id, line.id));
      outcomes.push(plan.outcome);
    }
    const summary = summarizeRefresh(outcomes);
    if (summary.refreshed > 0) await tx.update(invoices).set({ updatedAt: new Date() }).where(eq(invoices.id, invoiceId));
    return { invoiceId, orgId: inv.orgId, summary, lines: outcomes };
  });
}

/** The time lines of a draft whose entry now bills other hours (#15335). An issued invoice has none to ask about. */
export async function getInvoiceTimeChanges(invoiceId: string, actor: InvoiceActor): Promise<InvoiceTimeChange[]> {
  const inv = await getOwnedInvoiceOr404(invoiceId);
  requireInvoiceAccess(actor, inv); await assertInvoiceBillingEnabled(inv.orgId);
  if (inv.status !== 'draft') return [];
  const { lines, byId, ctx } = await readDraftTimeLines(db, inv, { lock: false });
  return invoiceTimeChanges(lines, byId, ctx);
}

/**
 * Takes the hours of the timesheet over into the named lines of a draft, at the
 * price of each line, with the rest of what the refresh copies (#15335). The
 * caller names the hours it saw, and may name the amounts: when they are others
 * by now, nothing is written (409 TIME_ENTRY_CHANGED), so nobody agrees to one number
 * and gets another.
 */
export async function takeOverTimeHours(
  invoiceId: string, wanted: ReadonlyArray<{ lineId: string; entryQuantity: string } & Partial<ShownTimeChange>>, actor: InvoiceActor,
): Promise<{ invoiceId: string; orgId: string; lines: InvoiceTimeChange[] }> {
  return db.transaction(async (tx) => {
    const inv = await lockDraftInvoice(tx, invoiceId); requireInvoiceAccess(actor, inv); await assertInvoiceBillingEnabled(inv.orgId);
    const { lines, byId, ctx } = await readDraftTimeLines(tx, inv, { lock: true });
    const changes = new Map(invoiceTimeChanges(lines, byId, ctx).map((change) => [change.lineId, change]));
    const taken: InvoiceTimeChange[] = [];
    for (const shown of wanted) {
      const { lineId } = shown;
      const change = changes.get(lineId);
      if (!change || !asShown(change, shown)) {
        throw new InvoiceServiceError('The hours of a time entry changed again. Read the differences once more.', 409, 'TIME_ENTRY_CHANGED');
      }
      const line = lines.find((l) => l.id === lineId)!;
      const { set } = planTimeLineRefresh({ ...line, quantity: change.entryQuantity }, byId.get(change.timeEntryId), ctx);
      await tx.update(invoiceLines).set({ ...set, quantity: change.entryQuantity, lineTotal: change.entryTotal }).where(eq(invoiceLines.id, lineId));
      taken.push(change);
    }
    await recomputeInvoiceTotals(invoiceId, undefined, tx);
    return { invoiceId, orgId: inv.orgId, lines: taken };
  });
}

/** A draft's lines that bill time or parts, with their sources and what differs. With `lock` the
 *  sources are held FOR SHARE in the order of issueInvoice: time entries, then parts, each by id. */
async function readDraftSourceChanges(dbc: DbExecutor, inv: Pick<InvoiceRow, 'id' | 'orgId' | 'partnerId' | 'currencyCode'>, opts: { lock: boolean }) {
  const time = await readDraftTimeLines(dbc, inv, opts);
  const lines = await dbc.select({
    id: invoiceLines.id, sourceType: invoiceLines.sourceType, sourceId: invoiceLines.sourceId, description: invoiceLines.description,
    quantity: invoiceLines.quantity, unitPrice: invoiceLines.unitPrice, lineTotal: invoiceLines.lineTotal,
    workDate: invoiceLines.workDate, customerVisible: invoiceLines.customerVisible,
  }).from(invoiceLines)
    .where(and(eq(invoiceLines.invoiceId, inv.id), inArray(invoiceLines.sourceType, ['time_entry', 'part'])))
    .orderBy(invoiceLines.sortOrder, invoiceLines.id);
  const partIds = [...new Set(lines.flatMap((l) => (l.sourceType === 'part' && l.sourceId ? [l.sourceId] : [])))];
  const read = dbc.select(refreshPartColumns()).from(ticketParts).where(inArray(ticketParts.id, partIds)).orderBy(ticketParts.id);
  const parts = new Map((partIds.length === 0 ? [] : await (opts.lock ? read.for('share') : read)).map((p) => [p.id, p]));
  return { time, lines, parts, changes: invoiceSourceChanges(lines, { entries: time.byId, parts }, inv) };
}

/** What `getInvoiceTimeChanges` says, and every line whose hours, quantity or price are others now, or whose work is not billed any more. */
export async function getInvoiceSourceChanges(
  invoiceId: string, actor: InvoiceActor,
): Promise<{ lines: InvoiceTimeChange[]; changes: InvoiceSourceChange[] }> {
  const inv = await getOwnedInvoiceOr404(invoiceId);
  requireInvoiceAccess(actor, inv); await assertInvoiceBillingEnabled(inv.orgId);
  if (inv.status !== 'draft') return { lines: [], changes: [] };
  const { time, changes } = await readDraftSourceChanges(db, inv, { lock: false });
  return { lines: invoiceTimeChanges(time.lines, time.byId, time.ctx), changes };
}

/** The drafts among `ids` that the caller may see and that bill time or parts, hidden lines included. */
export async function draftsWithSourceLines(ids: readonly string[], actor: InvoiceActor): Promise<string[]> {
  const rows = await db.select({ id: invoices.id }).from(invoices).where(and(
    ...invoiceAccessConditions({}, actor), inArray(invoices.id, [...ids]), eq(invoices.status, 'draft'),
    exists(db.select({ one: sql`1` }).from(invoiceLines)
      .where(and(eq(invoiceLines.invoiceId, invoices.id), inArray(invoiceLines.sourceType, ['time_entry', 'part'])))),
  )).orderBy(invoices.createdAt, invoices.id);
  return rows.map((row) => row.id);
}

const sourceChangedError = () => new InvoiceServiceError(
  'The time or parts on this draft are not what was shown. Read the differences once more.', 409, 'TIME_ENTRY_CHANGED');

/**
 * Takes over into the named lines of a draft what their time entry or part says
 * now: its quantity and its price, or the line comes off when the work is not
 * billed any more. The caller names every amount it was shown, so nobody agrees
 * to one amount and gets another (409 TIME_ENTRY_CHANGED, nothing written).
 */
export async function takeOverSourceChanges(
  invoiceId: string, wanted: readonly ShownSourceChange[], actor: InvoiceActor,
): Promise<{ invoiceId: string; orgId: string; changes: InvoiceSourceChange[] }> {
  return db.transaction(async (tx) => {
    const inv = await lockDraftInvoice(tx, invoiceId); requireInvoiceAccess(actor, inv); await assertInvoiceBillingEnabled(inv.orgId);
    const { time, parts, lines, changes } = await readDraftSourceChanges(tx, inv, { lock: true });
    const taken: InvoiceSourceChange[] = [];
    for (const shown of wanted) {
      const change = changes.find((c) => c.lineId === shown.lineId);
      if (!change || !sameSourceChange(change, shown)) throw sourceChangedError();
      taken.push(change);
      const { sourceQuantity: quantity, sourceUnitPrice: unitPrice, sourceTotal: lineTotal } = change;
      if (quantity === null || unitPrice === null || lineTotal === null) {
        await tx.delete(invoiceLines).where(and(eq(invoiceLines.id, change.lineId), eq(invoiceLines.invoiceId, invoiceId)));
        continue;
      }
      const sourceId = lines.find((l) => l.id === change.lineId)!.sourceId!;
      const timeLine = time.lines.find((l) => l.id === change.lineId);
      const rest = timeLine
        ? planTimeLineRefresh({ ...timeLine, quantity }, time.byId.get(sourceId), time.ctx).set
        : { costBasis: parts.get(sourceId)!.costBasis };
      await tx.update(invoiceLines).set({ ...rest, quantity, unitPrice, lineTotal }).where(eq(invoiceLines.id, change.lineId));
    }
    const [visible] = await tx.select({ id: invoiceLines.id }).from(invoiceLines)
      .where(and(eq(invoiceLines.invoiceId, invoiceId), eq(invoiceLines.customerVisible, true))).limit(1);
    if (!visible) throw new InvoiceServiceError('Nothing would be left on this invoice', 409, 'NO_VISIBLE_LINES');
    await recomputeInvoiceTotals(invoiceId, undefined, tx);
    return { invoiceId, orgId: inv.orgId, changes: taken };
  });
}

export async function removeLine(invoiceId: string, lineId: string, actor: InvoiceActor) {
  return db.transaction(async (tx) => {
    const inv = await lockDraftInvoice(tx, invoiceId); requireInvoiceAccess(actor, inv); await assertInvoiceBillingEnabled(inv.orgId);
    // cascade FK removes bundle children when a parent is deleted
    await tx.delete(invoiceLines).where(and(eq(invoiceLines.id, lineId), eq(invoiceLines.invoiceId, invoiceId)));
    await recomputeInvoiceTotals(invoiceId, undefined, tx);
    return getOwnedInvoiceOr404(invoiceId, tx);
  });
}

/** Returns the deleted invoice's id and org so the caller can audit the delete. */
export async function deleteDraftInvoice(invoiceId: string, actor: InvoiceActor): Promise<{ id: string; orgId: string }> {
  return db.transaction(async (tx) => {
    const inv = await lockDraftInvoice(tx, invoiceId); requireInvoiceAccess(actor, inv); await assertInvoiceBillingEnabled(inv.orgId);
    await tx.delete(invoices).where(eq(invoices.id, invoiceId)); // lines cascade
    return { id: inv.id, orgId: inv.orgId };
  });
}

/** Draft-only header edit (notes/site/dueDate/termsAndConditions). Only provided fields are written;
 *  siteId can be explicitly set to null to clear it. issue() overwrites dueDate
 *  with issueDate + the resolved payment terms (org override ?? partner default,
 *  resolveInvoiceTermsDays), so a draft dueDate is advisory until then. */
export async function updateInvoice(
  invoiceId: string,
  patch: {
    notes?: string; siteId?: string | null; dueDate?: string; termsAndConditions?: string | null;
    // #8604 per-invoice line itemization override; null = inherit the partner default.
    lineGrouping?: InvoiceLineGrouping | null; lineShowDate?: boolean | null;
    lineShowNote?: boolean | null; lineShowWorkedTime?: boolean | null;
  },
  actor: InvoiceActor
) {
  return db.transaction(async (tx) => {
    const inv = await lockDraftInvoice(tx, invoiceId);
    requireInvoiceAccess(actor, inv); await assertInvoiceBillingEnabled(inv.orgId);
    // A site-restricted caller may not move the invoice to a site it can't access
    // (nor clear it to null, which a restricted caller can never see).
    if (patch.siteId !== undefined) requireSiteAccess(actor, patch.siteId);
    const set: Record<string, unknown> = { updatedAt: new Date() };
    if (patch.notes !== undefined) set.notes = patch.notes;
    if (patch.siteId !== undefined) set.siteId = patch.siteId;     // null clears it
    if (patch.dueDate !== undefined) set.dueDate = patch.dueDate;  // date string
    if (patch.termsAndConditions !== undefined) set.termsAndConditions = patch.termsAndConditions;
    // #8604: draft-only by construction (lockDraftInvoice above); frozen at issue.
    if (patch.lineGrouping !== undefined) set.lineGrouping = patch.lineGrouping;
    if (patch.lineShowDate !== undefined) set.lineShowDate = patch.lineShowDate;
    if (patch.lineShowNote !== undefined) set.lineShowNote = patch.lineShowNote;
    if (patch.lineShowWorkedTime !== undefined) set.lineShowWorkedTime = patch.lineShowWorkedTime;
    await tx.update(invoices).set(set).where(eq(invoices.id, invoiceId));
    return getOwnedInvoiceOr404(invoiceId, tx);
  });
}

/**
 * Draft-only atomic change-currency operation (multi-currency wave 2, #3774).
 * A draft's stamped currency is immutable through every other mutation path —
 * no PATCH schema admits currencyCode — so this is the ONLY way the stamp
 * moves, and only while the document is a draft. With monetary lines present
 * the change is refused (CURRENCY_LOCKED 409) unless the caller opts into
 * `clearLines`, which deletes the lines and restamps in ONE transaction, or
 * into `reprice` (wave 3, #3775), which re-resolves catalog-sourced lines from
 * the price book in the new currency. Amounts are never converted or
 * reinterpreted.
 */
export async function changeInvoiceCurrency(
  invoiceId: string,
  input: { currencyCode: string; clearLines?: boolean; reprice?: boolean },
  actor: InvoiceActor
) {
  return db.transaction(async (tx) => {
    // Invoice row lock FIRST (Task 8 lock order: invoices → invoice_lines) so a
    // concurrent issue or line write serializes against the restamp instead of
    // deadlocking or observing a half-changed draft.
    const inv = await lockDraftInvoice(tx, invoiceId);
    requireInvoiceAccess(actor, inv); await assertInvoiceBillingEnabled(inv.orgId);
    if (inv.currencyCode === input.currencyCode) return inv; // no-op restamp

    const lineRows = await tx.select({
      id: invoiceLines.id, sourceType: invoiceLines.sourceType, catalogItemId: invoiceLines.catalogItemId,
      parentLineId: invoiceLines.parentLineId, quantity: invoiceLines.quantity,
    }).from(invoiceLines).where(eq(invoiceLines.invoiceId, invoiceId)).orderBy(invoiceLines.id);
    if (lineRows.length > 0 && input.reprice) {
      // Multi-currency wave 3 (#3775): re-resolve every catalog-sourced line
      // from the price book in the NEW currency on the locked tx (invoice →
      // lines → catalog plain SELECTs). Bundle parents/children, contract,
      // time-entry, part and manual lines are NOT repriceable — their presence
      // refuses the whole operation. One gap aborts the transaction: never a
      // partial reprice, never a converted number.
      const repriceable = lineRows.filter((l) => l.sourceType === 'catalog' && l.catalogItemId !== null && l.parentLineId === null);
      const rest = lineRows.length - repriceable.length;
      if (rest > 0) {
        throw new InvoiceServiceError(`${rest} non-catalog line(s) cannot be repriced — pass clearLines instead`, 409, 'CURRENCY_LOCKED');
      }
      const target = { currencyCode: input.currencyCode, orgId: inv.orgId };
      for (const line of repriceable) {
        const resolved = await resolveInvoicePrice(tx, line.catalogItemId!, target, actor);
        await tx.update(invoiceLines).set({
          unitPrice: resolved.unitPrice,
          lineTotal: computeLineTotal(line.quantity, resolved.unitPrice, input.currencyCode),
          // Cost is only meaningful in the line's currency (no conversion).
          costBasis: resolved.marginAvailable ? resolved.costBasis : null,
        }).where(eq(invoiceLines.id, line.id));
      }
      // Header restamp first so the recompute rounds in the NEW currency, then
      // sum the repriced lines (the [] shortcut below is only valid line-less).
      await tx.update(invoices).set({ currencyCode: input.currencyCode, depositDue: null, updatedAt: new Date() }).where(eq(invoices.id, invoiceId));
      await recomputeInvoiceTotals(invoiceId, undefined, tx);
      return getOwnedInvoiceOr404(invoiceId, tx);
    }
    if (lineRows.length > 0) {
      if (!input.clearLines) {
        throw new InvoiceServiceError(
          `Invoice has ${lineRows.length} line(s) priced in ${inv.currencyCode} — pass clearLines to remove them, or delete the draft`,
          409, 'CURRENCY_LOCKED'
        );
      }
      // Clear-and-restamp. Draft gathering never flips source billing_status
      // (time entries/parts stay 'not_billed' until issueInvoice flips them),
      // so a draft holds no billed claim and there is nothing to release here.
      // Deliberately NOT mirroring voidInvoice's unconditional reset: another
      // invoice may have legitimately billed these sources since this draft
      // gathered them, and resetting would corrupt that claim (#3774 addendum).
      await tx.delete(invoiceLines).where(eq(invoiceLines.invoiceId, invoiceId));
    }

    // Lines are guaranteed gone (or never existed): totals recompute to zero,
    // rounded in the NEW currency. The draft-time taxRate snapshot is kept.
    const totals = computeInvoiceTotals([], inv.taxRate, input.currencyCode);
    const balance = fromCents(toCents(totals.total) - toCents(inv.amountPaid));
    const [updated] = await tx.update(invoices).set({
      // A deposit (only a reissued quote invoice has one here) is an amount in the old currency.
      currencyCode: input.currencyCode, depositDue: null,
      subtotal: totals.subtotal, taxTotal: totals.taxTotal, total: totals.total, balance,
      updatedAt: new Date(),
    }).where(eq(invoices.id, invoiceId)).returning();
    return updated!;
  });
}

/**
 * Due-date carve-out (deposit spec): the ONE field editable on an ISSUED invoice.
 * Due date is scheduling metadata, not signed financial content — the immutability
 * rule (billing-v1.1 roadmap) covers money/lines, which stay locked. Status is
 * re-derived so pushing the date out un-flags a premature 'overdue'.
 */
export async function updateIssuedDueDate(invoiceId: string, dueDate: string, actor: InvoiceActor) {
  return db.transaction(async tx => {
    const [inv] = await tx.select().from(invoices).where(eq(invoices.id, invoiceId)).limit(1).for('update');
    if (!inv) throw new InvoiceServiceError('Invoice not found', 404, 'INVOICE_NOT_FOUND');
    requireInvoiceAccess(actor, inv); await assertInvoiceBillingEnabled(inv.orgId);
    if (!['sent', 'partially_paid', 'overdue'].includes(inv.status)) {
      throw new InvoiceServiceError('Due date can only be changed on an open issued invoice', 409, 'INVALID_STATE');
    }
    await tx.update(invoices).set({ dueDate, updatedAt: new Date() }).where(eq(invoices.id, invoiceId));
    await recomputeInvoiceStatus(invoiceId, tx);
    await renoticeSchedule(tx, invoiceId);
    const [updated] = await tx.select().from(invoices).where(eq(invoices.id, invoiceId)).limit(1);
    return { invoice: updated!, audit: { orgId: inv.orgId, invoiceId, oldDueDate: inv.dueDate, newDueDate: dueDate } };
  });
}

export interface InvoiceAccountingSync {
  provider: AccountingProviderId;
  syncStatus: MappingSyncStatus;
  lastSyncedAt: string | null;
  lastError: string | null;
  remoteDocNumber: string | null;
  /**
   * True when this mapping row carries the `markInvoiceDeletedRemotely`
   * marker (#4544) — the reconcile worker saw the provider delete/void an
   * invoice Breeze previously pushed. Computed here, server-side, from the
   * one place that knows the exact sentinel `lastError` strings
   * (`isInvoiceRemoteDeletedMarker`), so the web layer never has to
   * string-match `lastError` to decide whether re-pushing is safe.
   */
  remoteDeleted: boolean;
  /** An invoice in the books may be this one, and a person has to decide (#15344). */
  question: AccountingPushQuestion | null;
  /** It is in the books of an accounting that is connected now: what changes here later has to change there too. */
  inBooks: boolean;
}

/**
 * Accounting push status for this invoice's `accounting_entity_mappings` row
 * (Phase C, Task 5), for whichever provider owns it (`provider` comes from the
 * join). `accounting_entity_mappings` is a partner-axis (shape 3) RLS table —
 * this is a plain read through the ambient `db` (the caller's request-scoped
 * context), so it deliberately does NOT escalate to a system context: an
 * org-scoped token has no partner access and the read returns no rows, which
 * this function reports as `null` (fail closed) with no special-casing needed.
 * The join to `accounting_connections` scopes the mapping to THIS partner's own
 * connection (never another partner's row with a colliding breezeEntityId,
 * which the schema's uniqueness constraints make impossible anyway, but the
 * join keeps the read self-contained).
 */
async function getInvoiceAccountingSync(invoiceId: string, partnerId: string, partnerWide: boolean): Promise<InvoiceAccountingSync | null> {
  const rows = await db
    .select({
      provider: accountingConnections.provider,
      syncStatus: accountingEntityMappings.syncStatus,
      lastSyncedAt: accountingEntityMappings.lastSyncedAt,
      lastError: accountingEntityMappings.lastError,
      remoteDocNumber: accountingEntityMappings.remoteDocNumber,
      remoteEntityId: accountingEntityMappings.remoteEntityId,
      pushQuestion: accountingEntityMappings.pushQuestion,
      connectionStatus: accountingConnections.status,
    })
    .from(accountingEntityMappings)
    .innerJoin(accountingConnections, and(
      eq(accountingConnections.id, accountingEntityMappings.integrationId),
      eq(accountingConnections.partnerId, partnerId),
    ))
    .where(and(
      eq(accountingEntityMappings.partnerId, partnerId),
      eq(accountingEntityMappings.breezeEntityType, 'invoice'),
      eq(accountingEntityMappings.breezeEntityId, invoiceId),
    ))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  return {
    provider: row.provider as AccountingProviderId,
    syncStatus: row.syncStatus as MappingSyncStatus,
    lastSyncedAt: row.lastSyncedAt ? row.lastSyncedAt.toISOString() : null,
    lastError: row.lastError,
    remoteDocNumber: row.remoteDocNumber,
    remoteDeleted: isInvoiceRemoteDeletedMarker(row.lastError),
    // An API version without questions can finish the push and leave one behind.
    question: row.remoteEntityId || !row.pushQuestion ? null : visibleQuestion(row.pushQuestion, partnerWide),
    inBooks: !!row.remoteEntityId && row.connectionStatus !== 'disconnected' && !isInvoiceRemoteDeletedMarker(row.lastError),
  };
}

/** The money of another customer is for people who see every organization of the partner. The others learn only that the number is taken. */
function visibleQuestion(question: AccountingPushQuestion, partnerWide: boolean): AccountingPushQuestion {
  if (partnerWide) return question;
  return { ...question, found: question.found.map((f) => (f.role === 'candidate' ? f : { ...f, total: null, date: null })) };
}

export async function getInvoice(invoiceId: string, actor: InvoiceActor) {
  const inv = await getOwnedInvoiceOr404(invoiceId); requireInvoiceAccess(actor, inv);
  const rawLines = await db.select({
    ...getTableColumns(invoiceLines),
    ticketNumber: invoiceLineTicketNumberSql(inv.status),
    ticketSubject: invoiceLineTicketSubjectSql(inv.status),
    ticketCategory: invoiceLineTicketCategorySql(inv.status),
  }).from(invoiceLines)
    .leftJoin(tickets, and(
      eq(invoiceLines.ticketId, tickets.id),
      eq(tickets.orgId, inv.orgId),
      isNull(tickets.deletedAt),
    ))
    .where(eq(invoiceLines.invoiceId, invoiceId))
    .orderBy(invoiceLines.sortOrder);

  // #3205 W07 ruling 3: one grouped aggregate per invoice DETAIL view. Keep it
  // out of listInvoices and the customer projection.
  const evidenceCounts = await db
    .select({ lineId: invoiceLineDevices.invoiceLineId, n: count() })
    .from(invoiceLineDevices)
    .where(eq(invoiceLineDevices.invoiceId, invoiceId))
    .groupBy(invoiceLineDevices.invoiceLineId);
  const deviceCountByLine = new Map(evidenceCounts.map((row) => [row.lineId, Number(row.n)]));
  const linesWithDeviceCount = rawLines.map((line) => ({
    ...line,
    deviceCount: deviceCountByLine.get(line.id) ?? 0,
  }));
  // Whether this invoice's partner can collect online (gates the "Send payment
  // link" UI). Partner-axis read under a partner/system request scope, so the
  // actor's own connection row is RLS-visible. Best-effort: a failed lookup is
  // `null` (unknown), as in GET /quotes/:id, never "not connected". In a
  // savepoint, or the failure would take the whole request with it.
  const conn = await withDbTransactionIfHeld(() => getConnection(inv.partnerId)).catch(() => undefined);
  const stripeConnected: boolean | null = conn === undefined ? null : conn?.status === 'connected';
  // Best-effort, same fail-closed rationale as the Stripe lookup above: a
  // lookup failure (e.g. no accounting connection row) must never fail the
  // whole invoice detail load.
  const accountingSync = await withDbTransactionIfHeld(() => getInvoiceAccountingSync(invoiceId, inv.partnerId, actor.partnerWide === true)).catch(() => null);
  // Draft BILL TO fallback (sweep paper cut #16): a draft has no bill-to
  // snapshot yet (billToName/billToAddress/billToTaxId are stamped only at
  // issue — issueInvoice below), so the detail card would otherwise show "No
  // billing contact set" even for an org with a name and a billing contact.
  // Same resolver the PDF renderer uses (loadInvoiceForRender, invoicePdf.ts)
  // — display-only, never written back to the invoices row, and a no-op once
  // issued (resolveDraftBillTo short-circuits on status !== 'draft').
  let billToEmail: string | null = null;
  let displayInvoice = inv;
  if (inv.status === 'draft' && !inv.billToName?.trim()) {
    const [org] = await db
      .select({ name: organizations.name, billingContact: organizations.billingContact })
      .from(organizations).where(eq(organizations.id, inv.orgId)).limit(1);
    const resolved = resolveDraftBillTo({
      status: inv.status, billToName: inv.billToName,
      orgName: org?.name ?? null, orgBillingContact: org?.billingContact ?? null,
    });
    displayInvoice = { ...inv, billToName: resolved.billToName };
    billToEmail = resolved.billToEmail;
  }
  // #6338: surface the rate that WILL apply at issue, READ-ONLY. Since #6227
  // (M18) a draft's committed tax_rate already resolves org → partner at every
  // recompute, but it is only as fresh as the draft's LAST mutation: a partner
  // or org rate changed since then is not on the row until the next line edit,
  // while issueInvoice re-resolves at issue. This preview is the live value, so
  // the editor can flag the difference before the tech issues.
  //
  // Resolved by the ONE shared resolver, so tax_exempt and an org-level rate
  // win over the partner default exactly as they will at issue. Drafts only:
  // an issued invoice's rate is already committed on the row.
  //
  // Best-effort like the Stripe and accounting lookups above — a resolution
  // failure degrades to null and NEVER to the partner rate, keeping
  // resolveOrgTaxRate's fail-closed contract (OrgNotVisibleForTaxError must not
  // silently tax an invisible, possibly exempt, org at the partner default).
  //
  // Deliberately NOT quoteService's mapping of that error to a 404: there the
  // rate is being COMMITTED to a row, so an invisible org must stop the write.
  // Here it decorates a read of an invoice the caller has already been granted
  // (requireInvoiceAccess passed above) — 404-ing the whole detail load because
  // the org went archived/suspended would break opening the very invoices that
  // still need collecting. Dropping the preview is the proportionate response.
  // Every OTHER error is unexpected (DB connectivity, a timeout) and would
  // otherwise vanish without a trace on a money surface, so it gets a line.
  let effectiveTaxRate: string | null = null;
  if (inv.status === 'draft') {
    try {
      // In a savepoint, or a failed query would end the request with it.
      effectiveTaxRate = await withDbTransactionIfHeld(async () => {
        const signed = await signedValuesOf(db, inv);
        // A signed "no tax" is a known rate; null would read as still open.
        return signed ? signed.taxRate ?? NO_TAX_RATE : resolveOrgTaxRate({ orgId: inv.orgId, partnerId: inv.partnerId });
      });
    } catch (err) {
      if (!(err instanceof OrgNotVisibleForTaxError)) {
        console.error('[invoiceService] EFFECTIVE_TAX_RATE_PREVIEW_FAILED', {
          invoiceId, orgId: inv.orgId, error: err instanceof Error ? err.message : String(err),
        });
      }
      effectiveTaxRate = null;
    }
  }
  // Multi-currency (#3777, spec §10): surface the CACHED account currency and a
  // warn-don't-block mismatch so the detail page can flag the FX spread before
  // the partner sends a pay link. Cached columns only — no Stripe call here.
  const [attention] = await db.select({count:sql<number>`count(*)::int`}).from(invoiceCollectionAttempts).where(and(
    eq(invoiceCollectionAttempts.invoiceId,inv.id),eq(invoiceCollectionAttempts.orgId,inv.orgId),
    eq(invoiceCollectionAttempts.state,'unapplied'),
  ));
  return {
    unappliedCount: attention?.count ?? 0,
    autopay: await getInvoiceAutopayView(db, inv),
    invoice: displayInvoice, lines: linesWithDeviceCount, stripeConnected, // accounting view (all lines)
    effectiveTaxRate,
    stripeAccountCurrency: stripeConnected ? conn?.defaultCurrency ?? null : null,
    currencyWarning: stripeConnected ? buildStripeCurrencyWarning(inv.currencyCode, conn?.defaultCurrency) : null,
    accountingSync,
    billToEmail,
    // #8604: the line itemization this document renders with — a draft
    // previews override ?? partner default; issued reads the frozen columns.
    // The raw nullable overrides stay on `invoice` for the draft editor.
    lineDetail: await resolveDocumentLineDetail(inv),
  };
}

/** #8604: resolved line itemization for the staff invoice view. Only a draft
 *  consults the partner row (resolveInvoiceLineDetail ignores it otherwise).
 *  Exported for the staff customer-view assembler (customerDocument.ts, #9402),
 *  which resolves a draft's partner defaults BEFORE projecting its lines. */
export async function resolveDocumentLineDetail(inv: InvoiceRow): Promise<InvoiceLineDetail> {
  if (inv.status !== 'draft') return resolveInvoiceLineDetail(inv, null);
  const [partner] = await db.select({
    invoiceLineGrouping: partners.invoiceLineGrouping, invoiceLineShowDate: partners.invoiceLineShowDate,
    invoiceLineShowNote: partners.invoiceLineShowNote, invoiceLineShowWorkedTime: partners.invoiceLineShowWorkedTime,
  }).from(partners).where(eq(partners.id, inv.partnerId)).limit(1);
  return resolveInvoiceLineDetail(inv, partner ?? null);
}

/** The customer line projection (#9402: the DTO's core keyset; the OD-9 keys are
 *  added only by customerDocument.ts's loader). Field notes:
 *  - `name` mirrors invoice_lines.name (#3319). NULL for legacy lines, where
 *    `description` holds the title — renderers show `name ?? description` as the
 *    title and `description` as a sub-line only when `name` is set.
 *  - `workedMinutes` (#6467) is withheld (null) when the #8604 worked-time
 *    toggle is off; `workDate` (#8604) is null unless the invoice prints dates. */
export type CustomerInvoiceLine = CustomerInvoiceLineCore;

export type InvoiceRow = typeof invoices.$inferSelect;

/** The customer invoice header minus `displayStatus`, which the assembler adds. */
export type CustomerInvoiceHeader = Omit<CustomerInvoiceHeaderDto, 'displayStatus'>;

type CustomerInvoiceLineSource = {
  /** invoice_lines.id — the line's opaque row key in the customer DTO (#9402). */
  id: string;
  parentLineId?: string | null;
  ticketId?: string | null;
  ticketNumber?: string | null;
  ticketSubject?: string | null;
  ticketCategory?: string | null;
  name?: string | null;
  description?: string | null;
  quantity: string;
  unitPrice: string;
  taxable: boolean;
  lineTotal: string;
  workedMinutes?: number | null;
  sourceType?: string | null;
  workDate?: string | null;
};

/** #8604: the customer view's line itemization. Customer surfaces only ever
 *  show issued invoices, so this reads the frozen columns (a NULL column =
 *  issued before #8604 = the default document). */
export function customerLineDetail(invoice: Pick<InvoiceRow,
  'status' | 'lineGrouping' | 'lineShowDate' | 'lineShowNote' | 'lineShowWorkedTime'>): InvoiceLineDetail {
  return resolveInvoiceLineDetail(invoice, null);
}

/** Explicit serialization boundary: never spread an invoice_lines row here.
 *  #8604: the line-detail toggles are applied HERE, server-side, so a
 *  withheld note / worked time / date never reaches the customer payload. A
 *  hidden time-entry note is replaced by the localised generic labor label. */
export function toCustomerInvoiceLine(
  line: CustomerInvoiceLineSource,
  // Required (no default): an omitted detail must not fail open and ship a
  // withheld note / worked time to the customer (#8604).
  detail: InvoiceLineDetail,
  locale = 'en',
): CustomerInvoiceLine {
  const text = invoiceLineText(line, detail);
  const noteWithheld = !detail.showNote && line.sourceType === 'time_entry';
  // Never emits ticketSubject / isChild even though the source selects
  // ticketSubject: only customerDocument.ts's loader adds the OD-9 keys.
  return {
    id: line.id,
    ticketNumber: line.ticketNumber ?? null,
    ticketCategory: line.ticketCategory ?? null,
    // Carry BOTH fields (#3319). This previously collapsed to
    // `description ?? name`, which is the INVERSE of the fallback every other
    // renderer uses, so a line with both set showed the customer only the
    // blurb and never the title.
    name: noteWithheld ? (text.title ?? documentLabelsFor(locale).laborLine) : line.name ?? null,
    description: noteWithheld ? '' : line.description ?? '',
    quantity: line.quantity,
    unitPrice: line.unitPrice,
    taxable: line.taxable,
    lineTotal: line.lineTotal,
    workedMinutes: detail.showWorkedTime ? line.workedMinutes ?? null : null,
    workDate: detail.showDate ? line.workDate ?? null : null,
  };
}

/** Explicit portal serialization boundary: never spread an invoices row here. */
export function toCustomerInvoiceHeader(invoice: InvoiceRow): CustomerInvoiceHeader {
  return {
    id: invoice.id,
    invoiceNumber: invoice.invoiceNumber,
    status: invoice.status,
    currencyCode: invoice.currencyCode,
    issueDate: invoice.issueDate,
    dueDate: invoice.dueDate,
    subtotal: invoice.subtotal,
    taxRate: invoice.taxRate,
    taxTotal: invoice.taxTotal,
    total: invoice.total,
    amountPaid: invoice.amountPaid,
    balance: invoice.balance,
    depositDue: invoice.depositDue,
    billToName: invoice.billToName,
    billToAddress: asDocumentBillToAddress(invoice.billToAddress),
    billToTaxId: invoice.billToTaxId ?? null,
    terms: invoice.terms ?? null,
    notes: invoice.notes,
    sellerSnapshot: asDocumentSellerSnapshot(invoice.sellerSnapshot),
    termsAndConditions: invoice.termsAndConditions,
    lineGrouping: customerLineDetail(invoice).grouping,
  };
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** Narrow the untyped `bill_to_address` jsonb to the DTO address; same rebuild-from-known-keys rule as the seller. */
export function asDocumentBillToAddress(value: unknown): DocumentBillToAddress | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const a = value as Record<string, unknown>;
  return {
    line1: str(a.line1), line2: str(a.line2), city: str(a.city),
    region: str(a.region), postalCode: str(a.postalCode), country: str(a.country),
  };
}

/** Narrow the untyped `seller_snapshot` jsonb to the customer DTO shape. Rebuilds
 *  the object from the known keys, so an unexpected key frozen into a legacy
 *  snapshot can never ride into a customer payload; a non-object reads as null. */
export function asDocumentSellerSnapshot(value: unknown): DocumentSellerSnapshot | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const a = v.address && typeof v.address === 'object' && !Array.isArray(v.address) ? v.address as Record<string, unknown> : null;
  return {
    name: str(v.name),
    address: a ? {
      line1: str(a.line1), line2: str(a.line2), city: str(a.city),
      region: str(a.region), postalCode: str(a.postalCode), country: str(a.country),
    } : null,
    phone: str(v.phone),
    email: str(v.email),
    website: str(v.website),
  };
}

/**
 * The portal's invoice row read: RLS-scoped load plus an app-layer org guard
 * (defense-in-depth over RLS). A mismatch is the same 404 as a missing row —
 * never 403 — so the portal cannot probe for another tenant's invoice ids.
 * Returns the raw row; the caller keeps its own draft refusal and hands the row
 * to customerDocument.ts for the customer projection (#9402).
 */
export async function getPortalInvoiceRowOr404(invoiceId: string, orgId: string): Promise<InvoiceRow> {
  const inv = await getOwnedInvoiceOr404(invoiceId);
  if (inv.orgId !== orgId) throw new InvoiceServiceError('Invoice not found', 404, 'INVOICE_NOT_FOUND');
  return inv;
}

export async function listInvoices(
  query: InvoiceListFilter & { limit: number; cursor?: string; sort?: InvoiceListSort; dir?: ListSortDirection },
  actor: InvoiceActor,
) {
  const conds = invoiceListConditions(query, actor);
  const sort = invoiceListSort(query);
  // Deterministic keyset: (sort value,) createdAt, id. The cursor is the last
  // row's id; its position is read back, and only when this caller may see it.
  if (query.cursor) {
    const [at] = await db.select(cursorSelection(invoices, sort)).from(invoices)
      .where(and(...invoiceAccessConditions(query, actor), eq(invoices.id, query.cursor))).limit(1);
    if (at) conds.push(afterCursor(invoices, sort, query.cursor, at));
  }
  const rows = await db.select().from(invoices).where(conds.length ? and(...conds) : undefined)
    .orderBy(...listOrderBy(invoices, sort)).limit(query.limit);
  return rows;
}

// ---------------------------------------------------------------------------
// Billing settings (Task 6.3): partner-level invoice config + per-org tax/address.
// Only provided fields are written; `null` explicitly clears a nullable column.
// ---------------------------------------------------------------------------

export async function updatePartnerBillingSettings(
  patch: {
    currencyCode: string; defaultTaxRate?: number | null; invoiceNumberPrefix: string;
    invoiceTermsDays: number; defaultMarkupPercent?: number | null; autoTaxHardware?: boolean;
    invoiceDeviceAppendix?: boolean;
    invoiceLineGrouping?: InvoiceLineGrouping;
    invoiceLineShowDate?: boolean;
    invoiceLineShowNote?: boolean;
    invoiceLineShowWorkedTime?: boolean;
    autoEmailInvoiceOnQuoteAccept?: boolean;
    notifyCustomerOnBehalfAcceptance?: boolean;
    catalogAiStyle?: string | null;
    invoiceFooter?: string | null;
    // #12097: null = no choice → the partner's region default.
    documentTheme?: 'classic' | 'condensed'; documentPageSize?: 'letter' | 'a4' | null;
    billingCompanyName?: string | null; billingPhone?: string | null; billingWebsite?: string | null;
    billingAddressLine1?: string | null; billingAddressLine2?: string | null; billingAddressCity?: string | null;
    billingAddressRegion?: string | null; billingAddressPostalCode?: string | null; billingAddressCountry?: string | null;
    billingTermsAndConditions?: string | null;
    // #9075 W4a: agreement-request defaults (read only via agreementRequestDefaults.ts).
    agreementDefaultExpiryDays?: number;
    agreementReminderIntervalDays?: number | null;
    agreementMaxReminders?: number;
  },
  actor: InvoiceActor
) {
  const partnerId = requirePartner(actor);
  const set: Record<string, unknown> = {
    currencyCode: patch.currencyCode,
    invoiceNumberPrefix: patch.invoiceNumberPrefix,
    invoiceTermsDays: patch.invoiceTermsDays,
  };
  // Numeric columns take fixed-string values; null clears the optional rate/footer.
  if (patch.defaultTaxRate !== undefined) {
    set.defaultTaxRate = patch.defaultTaxRate === null ? null : Number(patch.defaultTaxRate).toFixed(5);
  }
  if (patch.defaultMarkupPercent !== undefined) {
    set.defaultMarkupPercent = patch.defaultMarkupPercent === null ? null : Number(patch.defaultMarkupPercent).toFixed(2);
  }
  if (patch.autoTaxHardware !== undefined) set.autoTaxHardware = patch.autoTaxHardware;
  if (patch.invoiceDeviceAppendix !== undefined) set.invoiceDeviceAppendix = patch.invoiceDeviceAppendix;
  if (patch.invoiceLineGrouping !== undefined) set.invoiceLineGrouping = patch.invoiceLineGrouping;
  if (patch.invoiceLineShowDate !== undefined) set.invoiceLineShowDate = patch.invoiceLineShowDate;
  if (patch.invoiceLineShowNote !== undefined) set.invoiceLineShowNote = patch.invoiceLineShowNote;
  if (patch.invoiceLineShowWorkedTime !== undefined) set.invoiceLineShowWorkedTime = patch.invoiceLineShowWorkedTime;
  if (patch.autoEmailInvoiceOnQuoteAccept !== undefined) set.autoEmailInvoiceOnQuoteAccept = patch.autoEmailInvoiceOnQuoteAccept;
  if (patch.notifyCustomerOnBehalfAcceptance !== undefined) set.notifyCustomerOnBehalfAcceptance = patch.notifyCustomerOnBehalfAcceptance;
  if (patch.catalogAiStyle !== undefined) set.catalogAiStyle = patch.catalogAiStyle?.trim() || null;
  if (patch.invoiceFooter !== undefined) set.invoiceFooter = patch.invoiceFooter;
  if (patch.documentTheme !== undefined) set.documentTheme = patch.documentTheme;
  if (patch.documentPageSize !== undefined) set.documentPageSize = patch.documentPageSize;
  for (const key of [
    'billingCompanyName', 'billingPhone', 'billingWebsite', 'billingAddressLine1', 'billingAddressLine2',
    'billingAddressCity', 'billingAddressRegion', 'billingAddressPostalCode', 'billingAddressCountry',
    'billingTermsAndConditions',
    // null interval = automatic reminders off.
    'agreementDefaultExpiryDays', 'agreementReminderIntervalDays', 'agreementMaxReminders',
  ] as const) {
    if (patch[key] !== undefined) set[key] = patch[key];
  }
  const [row] = await db.update(partners).set(set).where(eq(partners.id, partnerId)).returning({
    currencyCode: partners.currencyCode, defaultTaxRate: partners.defaultTaxRate,
    invoiceNumberPrefix: partners.invoiceNumberPrefix, invoiceTermsDays: partners.invoiceTermsDays,
    defaultMarkupPercent: partners.defaultMarkupPercent, autoTaxHardware: partners.autoTaxHardware,
    invoiceDeviceAppendix: partners.invoiceDeviceAppendix,
    invoiceLineGrouping: partners.invoiceLineGrouping, invoiceLineShowDate: partners.invoiceLineShowDate,
    invoiceLineShowNote: partners.invoiceLineShowNote, invoiceLineShowWorkedTime: partners.invoiceLineShowWorkedTime,
    autoEmailInvoiceOnQuoteAccept: partners.autoEmailInvoiceOnQuoteAccept,
    notifyCustomerOnBehalfAcceptance: partners.notifyCustomerOnBehalfAcceptance,
    catalogAiStyle: partners.catalogAiStyle, invoiceFooter: partners.invoiceFooter,
    documentTheme: partners.documentTheme, documentPageSize: partners.documentPageSize,
    agreementDefaultExpiryDays: partners.agreementDefaultExpiryDays,
    agreementReminderIntervalDays: partners.agreementReminderIntervalDays,
    agreementMaxReminders: partners.agreementMaxReminders,
    // #12097: read back only to resolve the region default below, never returned.
    billingAddressCountry: partners.billingAddressCountry, settings: partners.settings,
  });
  if (!row) throw new InvoiceServiceError('Partner could not be resolved', 400, 'PARTNER_UNRESOLVABLE');
  const { billingAddressCountry: _country, settings: _settings, ...saved } = row;
  return { ...saved, ...partnerPageSizeWire(row) };
}

/** Org billing-settings projection. `currencyCode` is included (#3778) so the
 *  web form reads the org's currency back from the same response it PATCHes. */
const orgBillingProjection = () => ({
  id: organizations.id, taxId: organizations.taxId, taxExempt: organizations.taxExempt, taxRate: organizations.taxRate,
  billingContact: organizations.billingContact,
  billingAddressLine1: organizations.billingAddressLine1, billingAddressLine2: organizations.billingAddressLine2,
  billingAddressCity: organizations.billingAddressCity, billingAddressRegion: organizations.billingAddressRegion,
  billingAddressPostalCode: organizations.billingAddressPostalCode, billingAddressCountry: organizations.billingAddressCountry,
  currencyCode: organizations.currencyCode,
  invoiceTermsDays: organizations.invoiceTermsDays,
});

export async function updateOrgBillingSettings(
  orgId: string,
  patch: {
    billingProfileId?: string | null;
    taxId?: string | null; taxExempt?: boolean; taxRate?: number | null;
    invoiceTermsDays?: number | null;
    billingContactEmail?: string | null; billingContactName?: string | null;
    billingAddressLine1?: string | null; billingAddressLine2?: string | null;
    billingAddressCity?: string | null; billingAddressRegion?: string | null;
    billingAddressPostalCode?: string | null; billingAddressCountry?: string | null;
    // Multi-currency wave 6 (#3778): the currency branch is delegated wholesale
    // to orgCurrencyService (org row FOR UPDATE, optimistic precondition,
    // explicit confirmation). See the currency-only rule below.
    currencyCode?: string; expectedCurrentCurrencyCode?: string; confirmSnapshotRetention?: boolean;
  },
  actor: InvoiceActor
) {
  requireOrgAccess(actor, orgId);
  // --- currency branch (#3778) -------------------------------------------
  // A currency-carrying PATCH is deliberately currency-ONLY. The contact-merge
  // path below opens its own transaction whose first statement is a plain
  // `SELECT id`; combining it with the currency change would either put the org
  // `FOR UPDATE` behind that read (breaking the wave-6 lock order, which
  // requires the organizations lock to be the FIRST statement of its
  // transaction) or split one request across two transactions with a partial
  // success. The plan sanctions this fallback explicitly (Task 11, Step 5) and
  // the wave-6 UI sends a currency-only payload, so nothing legitimate is lost.
  if (patch.currencyCode !== undefined) {
    const CURRENCY_KEYS = ['currencyCode', 'expectedCurrentCurrencyCode', 'confirmSnapshotRetention'];
    const others = Object.entries(patch)
      .filter(([k, v]) => v !== undefined && !CURRENCY_KEYS.includes(k))
      .map(([k]) => k);
    if (others.length > 0) {
      throw new InvoiceServiceError(
        `A currency change must be sent on its own (also received: ${others.join(', ')})`,
        400, 'INVALID_STATE'
      );
    }
    if (patch.expectedCurrentCurrencyCode === undefined) {
      throw new InvoiceServiceError('expectedCurrentCurrencyCode is required when currencyCode is supplied', 400, 'INVALID_STATE');
    }
    const change = await changeOrgCurrency(orgId, {
      currencyCode: patch.currencyCode,
      expectedCurrentCurrencyCode: patch.expectedCurrentCurrencyCode,
      confirmSnapshotRetention: patch.confirmSnapshotRetention
    }, actor);
    const [current] = await db.select(orgBillingProjection()).from(organizations).where(eq(organizations.id, orgId)).limit(1);
    if (!current) throw new InvoiceServiceError('Organization not found', 404, 'ORG_NOT_FOUND');
    return { ...current, currencyChange: change };
  }

  const set: Record<string, unknown> = {};
  if (patch.taxId !== undefined) set.taxId = patch.taxId;
  if (patch.taxExempt !== undefined) set.taxExempt = patch.taxExempt;
  if (patch.taxRate !== undefined) set.taxRate = patch.taxRate === null ? null : Number(patch.taxRate).toFixed(5);
  // #6229: null = inherit the partner default; 0 is a real value (due on receipt).
  if (patch.invoiceTermsDays !== undefined) set.invoiceTermsDays = patch.invoiceTermsDays;
  // billingContactEmail/Name edit the org's BILLING contact — the org-level
  // contact holding the `billing` role — through the contacts compat service,
  // which then re-projects `organizations.billing_contact` (the invoice/quote
  // recipient) from it. They never touch the primary contact or any other
  // contact; clearing both unassigns the billing role and deletes nothing. Only
  // built when a contact field is in the patch.
  const contactPatch: ContactBlob = {};
  if (patch.billingContactEmail !== undefined) contactPatch.email = patch.billingContactEmail;
  if (patch.billingContactName !== undefined) contactPatch.name = patch.billingContactName;
  if (patch.billingAddressLine1 !== undefined) set.billingAddressLine1 = patch.billingAddressLine1;
  if (patch.billingAddressLine2 !== undefined) set.billingAddressLine2 = patch.billingAddressLine2;
  if (patch.billingAddressCity !== undefined) set.billingAddressCity = patch.billingAddressCity;
  if (patch.billingAddressRegion !== undefined) set.billingAddressRegion = patch.billingAddressRegion;
  if (patch.billingAddressPostalCode !== undefined) set.billingAddressPostalCode = patch.billingAddressPostalCode;
  if (patch.billingAddressCountry !== undefined) set.billingAddressCountry = patch.billingAddressCountry;
  const projection = orgBillingProjection();

  // The assignment, contact merge, and column update must commit or roll back together.
  const row = await db.transaction(async (tx) => {
    if (patch.billingProfileId !== undefined) {
      const partnerId = requirePartner(actor);
      // Lock the org before assignment rows. The helper's SHARE currency barrier
      // alone would need upgrading for the settings UPDATE and can deadlock
      // with another save holding SHARE while waiting on the same assignment.
      const [org] = await tx.select({ id: organizations.id }).from(organizations)
        .where(and(eq(organizations.id, orgId), eq(organizations.partnerId, partnerId)))
        .for('update').limit(1);
      if (!org) throw new InvoiceServiceError('Organization not found', 404, 'ORG_NOT_FOUND');
      if (patch.billingProfileId === null) {
        await clearOrgAssignment(orgId, partnerId, tx);
      } else {
        if (!actor.userId) throw new InvoiceServiceError('An assignment requires a user', 403, 'ORG_DENIED');
        // Acquire the org currency barrier before any contact/settings writes.
        await assignProfileToOrg(orgId, partnerId, patch.billingProfileId, actor.userId, tx);
      }
    }
    if (Object.keys(contactPatch).length > 0) {
      // Existence check, scoped to the contact path ONLY. The merge can insert
      // a `contacts` row for the org, so an unknown orgId would raise an FK
      // violation where this endpoint has always returned a clean 404. A patch
      // with no contact field does no read at all, exactly as before.
      const [exists] = await tx
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, orgId))
        .limit(1);
      if (!exists) throw new InvoiceServiceError('Organization not found', 404, 'INVOICE_NOT_FOUND');

      // Merged FIRST so the projection read below observes the re-projected
      // blob. The compat call takes the org row lock before touching contacts.
      await mergeBillingContact(
        tx, orgId, contactPatch, 'staff', actor.userId ?? null,
        ...(actor.reportRecipientAuthority ? [actor.reportRecipientAuthority] as const : [] as const),
      );
    }

    // `set` is empty only when the patch carried ONLY contact fields, and
    // drizzle rejects `.set({})` — read the same projection back instead.
    if (Object.keys(set).length === 0) {
      const [r] = await tx.select(projection).from(organizations).where(eq(organizations.id, orgId)).limit(1);
      if (!r) throw new InvoiceServiceError('Organization not found', 404, 'INVOICE_NOT_FOUND');
      return r;
    }
    const [r] = await tx.update(organizations).set(set).where(eq(organizations.id, orgId)).returning(projection);
    if (!r) throw new InvoiceServiceError('Organization not found', 404, 'INVOICE_NOT_FOUND');
    return r;
  });
  return row;
}

// ---------------------------------------------------------------------------
// Assembly: materialize draft lines from unbilled source rows (Task 3.5)
// ---------------------------------------------------------------------------

async function materializeLines(invoiceId: string, orgId: string, specs: DraftLineSpec[]): Promise<void> {
  if (specs.length === 0) return;
  let sort = 0;
  await db.insert(invoiceLines).values(specs.map((s) => ({
    invoiceId, orgId, sourceType: s.sourceType, sourceId: s.sourceId, catalogItemId: s.catalogItemId,
    parentLineId: null, ticketId: s.ticketId, description: s.description, quantity: s.quantity,
    unitPrice: s.unitPrice, costBasis: s.costBasis, taxable: s.taxable, customerVisible: s.customerVisible,
    lineTotal: s.lineTotal, isUnapprovedTime: s.isUnapprovedTime, workedMinutes: s.workedMinutes, workDate: s.workDate,
    sortOrder: sort++
  })));
}

/** The partner settings assembly reads before creating a draft.
 *  - timeZone (#8603): the zone a draft's time-entry lines are dated in
 *    (`invoice_lines.work_date`). `partners.timezone` is NOT NULL DEFAULT 'UTC';
 *    the fallback only covers a row the context cannot see, and an unknown zone
 *    string is handled downstream by `toPartnerLocalDate` (UTC).
 *  - documentLocale (#9669): groups the numbers in generated line text. An
 *    invoice has no stamped document_locale until issue/send, so a draft uses
 *    the partner's language (`resolvePartnerDocumentLocale`, 'en' fallback).
 *  Runs in the caller's DB context — a partner request can read its own
 *  partners row. Never blocks assembly. */
async function readPartnerAssemblyDefaults(partnerId: string): Promise<{ timeZone: string; documentLocale: string }> {
  const [row] = await db.select({ timezone: partners.timezone, settings: partners.settings })
    .from(partners).where(eq(partners.id, partnerId)).limit(1);
  return { timeZone: row?.timezone || 'UTC', documentLocale: resolvePartnerDocumentLocale(row) };
}

/** One blocked group on an assembly response: unbilled work snapshotted in a
 *  currency other than the draft header's (multi-currency wave 4, #3776). */
export interface BlockedCurrencySummary { currencyCode: string; count: number; amount: string }

/** Count + sum the blocked specs per currency, rounded at THAT currency's minor
 *  unit. The defensive `UNKNOWN` key (null snapshot — impossible while the DB
 *  CHECK holds) is summed at the 2-decimal exponent via 'USD'. */
export function summarizeBlocked(blocked: Record<string, DraftLineSpec[]>): BlockedCurrencySummary[] {
  return Object.entries(blocked).map(([currencyCode, specs]) => ({
    currencyCode,
    count: specs.length,
    amount: roundToCurrency(
      specs.reduce((sum, sp) => sum + Number(sp.lineTotal), 0),
      currencyCode === 'UNKNOWN' ? 'USD' : currencyCode
    )
  }));
}

/** One time entry on an assembly response that is billable but has no hourly
 *  rate (review #1, #3776). Never materialized — it would bill at zero and be
 *  marked billed. Set a rate on the entry and assemble again. */
export interface MissingRateEntry { timeEntryId: string; ticketId: string | null; description: string; hours: string;
  /** Whether the entry is approved: then only a person who may change every entry can set its rate. */
  isApproved: boolean;
  /** Timesheet day (`YYYY-MM-DD`) and technician of the entry, when known. The name only for who sees the time of everybody. */
  day?: string; technicianId?: string; technicianName?: string }

/** `withNames`: the technician's name goes to who sees the time of everybody. */
export function summarizeMissingRate(missing: MissingRateSpec[], withNames: boolean): MissingRateEntry[] {
  return missing.map((m) => ({ timeEntryId: m.sourceId, ticketId: m.ticketId, description: m.description, hours: m.quantity, isApproved: m.isApproved,
    ...(m.day ? { day: m.day } : {}), ...(m.technicianId ? { technicianId: m.technicianId } : {}),
    ...(withNames && m.technicianName ? { technicianName: m.technicianName } : {}) }));
}

/** Shared tail of both assembly paths: materialize only the header-currency
 *  specs; on an empty `included` delete the transient draft and explain WHY
 *  (blocked groups → ALL_BLOCKED_BY_CURRENCY with details; only rate-less time
 *  → ALL_MISSING_RATE with the entries; nothing at all → NOTHING_TO_INVOICE).
 *  Never converts, never silently drops a blocked row, never bills a NULL rate
 *  as zero.
 *  `draftsSeen`: the page asks before work goes on a second draft. Work on
 *  drafts other than the ones it stands for → WORK_ON_DRAFT, and no draft is
 *  made. Absent (a page that does not know the question) → not asked. */
async function finishAssembly(
  inv: { id: string; orgId: string; currencyCode: string },
  gathered: AssemblyResult,
  nothingMessage: string,
  actor: AssemblyActor,
  leftOut: LeftOutWork,
  draftsSeen: string | undefined
) {
  const blockedByCurrency = summarizeBlocked(gathered.blockedByCurrency);
  const missingRate = summarizeMissingRate(gathered.missingRate, actor.seesAllTime === true);
  // #8181: entries a block of hours will bill at its period close. Always on
  // the result (and on every empty-gather 409) so the caller can say why work
  // it can see did not land on the draft.
  const heldForHourBlock = gathered.heldForHourBlock;
  if (gathered.included.length === 0) {
    await db.delete(invoices).where(eq(invoices.id, inv.id));
    if (blockedByCurrency.length > 0) {
      throw new InvoiceServiceError(
        `All unbilled work is in ${blockedByCurrency.map((b) => b.currencyCode).join(', ')}; this draft is in ${inv.currencyCode} — assemble a draft in that currency instead`,
        409, 'ALL_BLOCKED_BY_CURRENCY', { blockedByCurrency, missingRate, heldForHourBlock, leftOut }
      );
    }
    if (missingRate.length > 0) {
      throw new InvoiceServiceError(
        `${missingRate.length} billable time ${missingRate.length === 1 ? 'entry has' : 'entries have'} no hourly rate in ${inv.currencyCode} — set a rate on ${missingRate.length === 1 ? 'it' : 'them'} and assemble again`,
        409, 'ALL_MISSING_RATE', { missingRate, heldForHourBlock, leftOut }
      );
    }
    if (heldForHourBlock.count > 0) {
      const n = heldForHourBlock.count;
      throw new InvoiceServiceError(
        `${nothingMessage} — ${n} ${n === 1 ? 'entry' : 'entries'} (${heldForHourBlock.hours} h) ${n === 1 ? 'is' : 'are'} held for a block of hours and will bill when its period closes`,
        409, 'NOTHING_TO_INVOICE', { heldForHourBlock, leftOut }
      );
    }
    throw new InvoiceServiceError(nothingMessage, 409, 'NOTHING_TO_INVOICE', countLeftOut(leftOut) > 0 ? { leftOut } : undefined);
  }
  if (draftsSeen !== undefined) {
    const onDrafts = await findDraftsHolding(inv, gathered.included, actor);
    if (onDrafts && onDrafts.seen !== draftsSeen) {
      await db.delete(invoices).where(eq(invoices.id, inv.id));
      throw workOnDraftError(onDrafts);
    }
  }
  await materializeLines(inv.id, inv.orgId, gathered.included);
  await recomputeInvoiceTotals(inv.id);
  return { ...(await getInvoice(inv.id, actor)), blockedByCurrency, missingRate, heldForHourBlock, leftOut };
}

export async function assembleDraftFromOrg(
  input: { orgId: string; siteId?: string; from: string; to: string; currencyCode?: string; draftsSeen?: string },
  actor: AssemblyActor
) {
  const partnerId = requirePartner(actor);
  requireOrgAccess(actor, input.orgId);
  requireSiteAccess(actor, input.siteId ?? null);
  await assertInvoiceBillingEnabled(input.orgId);
  // Read BEFORE the draft insert so a failed read cannot orphan an empty draft.
  const { timeZone, documentLocale } = await readPartnerAssemblyDefaults(partnerId);
  const from = new Date(input.from + 'T00:00:00Z');
  const to = new Date(input.to + 'T23:59:59Z');
  await lockInvoiceAssembly(input.orgId);
  // Create the draft FIRST so the gathered line totals are rounded in the
  // invoice row's actual currency (JPY drafts must not persist cent-fraction
  // line totals). On an empty gather the transient draft is deleted again.
  // Header currency: the org's current currency (spec §5), or an explicit
  // override so pre-change billables (snapshotted in the org's OLD currency)
  // stay invoiceable (spec §7). Never a conversion — rows in any other currency
  // are returned under `blockedByCurrency`. The default read takes the org
  // SHARE barrier so the stamp cannot lose a race with changeOrgCurrency (#3778).
  const [inv] = await db.transaction(async (tx) => {
    const org = await lockOrgStampingDefaults(tx, input.orgId);
    const currencyCode = input.currencyCode ?? org.currencyCode;
    return tx.insert(invoices).values({ partnerId, orgId: input.orgId, siteId: input.siteId ?? null, status: 'draft', currencyCode, createdBy: actor.userId }).returning();
  });
  // AI usage charges (#7608) are org-level and gathered through `to` with no
  // lower bound (a closed month's charge only exists from the 1st of the next
  // month; see gatherOrgAiUsageCharges). The ticket path
  // (assembleDraftFromTicket) intentionally does not gather them.
  const gathered = mergeAssembly(
    await gatherOrgTimeEntries(input.orgId, from, to, inv!.currencyCode, new Date(), timeZone),
    await gatherOrgParts(input.orgId, from, to, inv!.currencyCode),
    await gatherOrgAiUsageCharges(input.orgId, to, inv!.currencyCode, documentLocale)
  );
  const leftOut = await leftOutOfOrg(input.orgId, { from: input.from, to: input.to, timeZone }, actor);
  return finishAssembly(inv!, gathered, 'No unbilled billable work in range', actor, leftOut, input.draftsSeen);
}

export async function assembleDraftFromTicket(ticketId: string, actor: AssemblyActor, opts: { currencyCode?: string; draftsSeen?: string } = {}) {
  const partnerId = requirePartner(actor);
  const [tk] = await db.select({ orgId: tickets.orgId }).from(tickets).where(eq(tickets.id, ticketId)).limit(1);
  if (!tk) throw new InvoiceServiceError('Ticket not found', 404, 'INVOICE_NOT_FOUND');
  requireOrgAccess(actor, tk.orgId);
  await assertInvoiceBillingEnabled(tk.orgId);
  // This path produces an org-level (null-site) invoice; a site-restricted caller
  // can never see such a row, so deny it up front rather than orphan an invoice.
  requireSiteAccess(actor, null);
  // Read BEFORE the draft insert so a failed read cannot orphan an empty draft.
  const { timeZone } = await readPartnerAssemblyDefaults(partnerId);
  await lockInvoiceAssembly(tk.orgId);
  // Draft first: gathered line totals must round in the invoice row's actual
  // currency (see assembleDraftFromOrg). Empty gathers delete the transient draft.
  // Ticket org's currency (spec §5) or the explicit old-currency override (spec §7),
  // read under the org SHARE barrier (#3778).
  const [inv] = await db.transaction(async (tx) => {
    const org = await lockOrgStampingDefaults(tx, tk.orgId);
    const currencyCode = opts.currencyCode ?? org.currencyCode;
    return tx.insert(invoices).values({ partnerId, orgId: tk.orgId, status: 'draft', currencyCode, createdBy: actor.userId }).returning();
  });
  const gathered = await gatherTicketBillables(ticketId, inv!.currencyCode, new Date(), timeZone);
  const leftOut = await leftOutOfTicket(ticketId, actor);
  return finishAssembly(inv!, gathered, 'Nothing billable on this ticket', actor, leftOut, opts.draftsSeen);
}

// ---------------------------------------------------------------------------
// Issue: numbering, double-bill guard, freeze, snapshot, source flip (Task 3.6)
// ---------------------------------------------------------------------------

export interface IssueInvoiceOptions {
  /** The billed-devices appendix choice made for this issue; wins over the one
   *  stored on the draft and over the partner default. Pass it here, never as a
   *  write of your own beforehand: issue locks the row on its own connection,
   *  so a caller whose open transaction already wrote it would wait for itself. */
  deviceAppendix?: boolean;
  /** Runs inside the issue transaction, right after the draft is locked and
   *  checked. What it writes commits or rolls back with the issue, and an error
   *  from it refuses the issue. Automatic contract issue marks its own issue
   *  here (services/contractAutoIssue.ts). */
  underDraftLock?: () => Promise<void>;
  /** What a person answered about hours corrected since the draft was made:
   *  `kept` are the differences to issue as they are, `taken` the lines that
   *  took the hours of the timesheet over before this call. Anything else under
   *  the locks refuses the issue (409 TIME_ENTRY_CHANGED) and nothing is
   *  written. Left out: issued with the hours on the invoice, and the answer
   *  names the differences. */
  timeChanges?: { kept: readonly ShownTimeChange[]; taken: readonly ShownTimeChange[] };
  /** The same about everything that time entries and parts say now: hours,
   *  quantity, price, written off, deleted. Wins over `timeChanges`. */
  sourceChanges?: SourceChangesAnswer;
}

export async function issueInvoice(
  invoiceId: string, actor: InvoiceActor, opts: IssueInvoiceOptions = {},
): Promise<InvoiceRow & { timeEntryChanges?: InvoiceTimeChange[] }> {
  // Fast-fail pre-checks only. NOT authoritative: everything is re-checked on
  // the LOCKED row inside the system transaction below (B10) — this read runs
  // under the caller's RLS scope purely to 404/409 cheaply before opening a
  // system tx.
  const pre = await getOwnedInvoiceOr404(invoiceId);
  assertAppendixChoosable(pre, opts.deviceAppendix);
  assertDraft(pre);
  requireInvoiceAccess(actor, pre);
  await assertInvoiceBillingEnabled(pre.orgId);

  // Everything below runs in ONE system transaction (withSystemDbAccessContext
  // wraps its callback in baseDb.transaction — db/index.ts). Lock order is the
  // repo-wide invoice contract (see lockDraftInvoice): invoices row → invoice
  // lines → source rows (contracts before contract_lines, then the source
  // rows' tickets (#8972 W0, lockInvoiceSourceTickets), then time_entries,
  // then ticket_parts, then ai_usage_charges (#7608), each deduplicated +
  // ORDER BY id; a later source type appends after ai_usage_charges). The AI
  // monthly close never locks an existing charge (it only inserts new ones),
  // so it cannot wait on or deadlock with this chain. ALL validation happens
  // on the locked rows; the gapless counter upsert, the number/snapshot write,
  // and the source-row flips are atomic with it — a failed issue rolls the
  // counter back too (no committed gap). We inline the counter upsert rather
  // than calling allocateInvoiceCounter() — that helper does its own
  // runOutsideDbContext, which would exit THIS transaction and break atomicity.
  const issueTx = () => runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    // 1. Invoice row lock. Recheck draft state and re-run actor authorization
    //    against the LOCKED row — the system tx bypasses RLS, so the pre-tx
    //    check above is a fast-fail only, not authoritative.
    const [inv] = await db.select().from(invoices).where(eq(invoices.id, invoiceId)).limit(1).for('update');
    if (!inv) throw new InvoiceServiceError('Invoice not found', 404, 'INVOICE_NOT_FOUND');
    assertAppendixChoosable(inv, opts.deviceAppendix);
    assertDraft(inv); // a concurrent issue that won the lock leaves 'sent' → NOT_A_DRAFT
    requireInvoiceAccess(actor, inv);
    await opts.underDraftLock?.();

    // 2. Lock the lines. ONLY these locked rows feed source-id collection AND
    //    totals — a pre-tx snapshot would let a line added/removed mid-flight
    //    desync the frozen totals from the flipped sources.
    const lines = await db.select().from(invoiceLines)
      .where(eq(invoiceLines.invoiceId, invoiceId)).orderBy(invoiceLines.id).for('update');
    if (!lines.some((l) => l.customerVisible)) throw new InvoiceServiceError('Invoice has no customer-visible lines', 409, 'NO_VISIBLE_LINES');
    const sourceIds = (type: string) => [...new Set(
      lines.filter((l) => l.sourceType === type && l.sourceId).map((l) => l.sourceId!)
    )].sort();
    /** The lines behind refused sources, by the words that are on the invoice. */
    const nameLines = (type: string, ids: readonly string[]) => {
      const refused = lines.filter((l) => l.sourceType === type && l.sourceId && ids.includes(l.sourceId));
      const names = refused.map((l) => (l.name || l.description)?.split('\n')[0]?.slice(0, 120)).filter(Boolean).map((name) => `"${name}"`);
      return { names: names.join(', ') || `${refused.length} line(s)`, details: { lineIds: refused.map((l) => l.id) } };
    };
    const timeIds = sourceIds('time_entry');
    const partIds = sourceIds('part');
    const aiChargeIds = sourceIds('ai_usage');
    const contractLineIds = sourceIds('contract');

    // 3. Lock ALL referenced source rows with NO billing-status filter (the old
    //    guard's inverted predicate locked nothing when rows were not_billed),
    //    then validate on the locked rows.
    if (contractLineIds.length) {
      // Parent contracts lock BEFORE contract_lines (repo lock order). The
      //  unlocked discovery read only maps line → contract; membership is
      //  re-verified on the locked rows below.
      const discovered = await db.select({ contractId: contractLines.contractId })
        .from(contractLines).where(inArray(contractLines.id, contractLineIds));
      const contractIds = [...new Set(discovered.map((r) => r.contractId))].sort();
      const lockedContracts = contractIds.length
        ? await db.select({ id: contracts.id, orgId: contracts.orgId, currencyCode: contracts.currencyCode })
            .from(contracts).where(inArray(contracts.id, contractIds)).orderBy(contracts.id).for('update')
        : [];
      const contractById = new Map(lockedContracts.map((c) => [c.id, c]));
      const lockedContractLines = await db.select({ id: contractLines.id, contractId: contractLines.contractId })
        .from(contractLines).where(inArray(contractLines.id, contractLineIds)).orderBy(contractLines.id).for('update');
      const contractLineById = new Map(lockedContractLines.map((l) => [l.id, l]));
      for (const id of contractLineIds) {
        const cl = contractLineById.get(id);
        const parent = cl ? contractById.get(cl.contractId) : undefined;
        if (!cl || !parent || parent.orgId !== inv.orgId) {
          const named = nameLines('contract', [id]);
          throw new InvoiceServiceError(`The contract behind this line no longer exists for this organization: ${named.names}`, 409, 'SOURCE_NOT_FOUND', named.details);
        }
        // B2 under lock: the contract's currency must match the header.
        if (parent.currencyCode !== inv.currencyCode) {
          throw new InvoiceServiceError(
            `Contract is in ${parent.currencyCode}; this invoice is in ${inv.currencyCode} — contract lines cannot cross currencies`,
            400, 'CURRENCY_MISMATCH'
          );
        }
      }
    }
    const validateBillable = (
      label: string, type: string, ids: string[],
      locked: Array<{ id: string; orgId: string | null; billingStatus: string; currencyCode: string | null }>
    ) => {
      const byId = new Map(locked.map((r) => [r.id, r]));
      const missing = ids.filter((id) => byId.get(id)?.orgId !== inv.orgId);
      if (missing.length) {
        const { names, details } = nameLines(type, missing);
        throw new InvoiceServiceError(`${label} no longer exist for this organization: ${names}`, 409, 'SOURCE_NOT_FOUND', details);
      }
      // #4617: held time is unbilled but not invoiceable — its own refusal, not "already billed".
      const held = ids.filter((id) => byId.get(id)!.billingStatus === 'awaiting_approval');
      if (held.length) {
        throw new InvoiceServiceError(
          `${label} are awaiting customer approval and cannot be invoiced yet: ${nameLines(type, held).names}`, 409, 'SOURCE_AWAITING_APPROVAL');
      }
      const billed = ids.filter((id) => byId.get(id)!.billingStatus !== 'not_billed');
      if (billed.length) {
        const { names, details } = nameLines(type, billed);
        throw new InvoiceServiceError(`${label} already billed: ${names}`, 409, 'SOURCE_ALREADY_BILLED', details);
      }
      const foreign = ids.filter((id) => byId.get(id)!.currencyCode !== inv.currencyCode);
      if (foreign.length) {
        const codes = [...new Set(foreign.map((id) => byId.get(id)!.currencyCode ?? 'no currency'))].join(', ');
        throw new InvoiceServiceError(
          `${label} are in ${codes}; this invoice is in ${inv.currencyCode} — lines cannot cross currencies`,
          400, 'CURRENCY_MISMATCH'
        );
      }
    };
    // #8972 W0: the source rows' tickets, after the contracts and before the
    // ticket child rows (lockInvoiceSourceTickets has the order).
    await lockInvoiceSourceTickets(timeIds, partIds);
    const lockedTime = timeIds.length === 0 ? [] : await db.select(refreshEntryColumns())
      .from(timeEntries).where(inArray(timeEntries.id, timeIds)).orderBy(timeEntries.id).for('update');
    const lockedParts = partIds.length === 0 ? [] : await db.select(refreshPartColumns())
      .from(ticketParts).where(inArray(ticketParts.id, partIds)).orderBy(ticketParts.id).for('update');
    const lockedTimeById = new Map<string, RefreshEntry>(lockedTime.map((r) => [r.id, r]));
    // Before the refusals below: work that was deleted or written off after the
    // question is asked about once more, in words, instead of being refused.
    if (opts.sourceChanges) {
      const { kept, taken } = opts.sourceChanges;
      const changes = invoiceSourceChanges(lines, { entries: lockedTimeById, parts: new Map(lockedParts.map((p) => [p.id, p])) }, inv);
      if (!tookOverAsShown(lines, taken) || !sameSourceChanges(changes, kept)) throw sourceChangedError();
    }
    if (timeIds.length) {
      validateBillable('Time entries', 'time_entry', timeIds, lockedTime);
      // #8970: assembly and refresh hold block-covered time, but a draft built
      // before the hold applied (block line added later, contract paused at
      // assembly, void-and-reissue) can still carry it. Billing it here would
      // bill hourly the time the period close is about to draw from the block.
      // Same predicate as the close (billable, not_billed, ended inside a
      // window); every row is not_billed in inv.orgId after validateBillable.
      // Plain reads of the Shape-1 contract tables — no new lock class. A
      // window that opens after this read serializes as "issued first": the
      // close then skips the billed rows (it claims only not_billed).
      const windows = await hourBlockHoldWindows(inv.orgId);
      const held = lockedTime
        .filter((r) => r.isBillable && r.endedAt !== null && isHeldForHourBlock(windows, r.endedAt))
        .map((r) => r.id);
      if (held.length) {
        throw new InvoiceServiceError(
          `Time entries are held for a block of hours and bill when its period closes; remove them from this draft to issue it: ${nameLines('time_entry', held).names}`,
          409, 'SOURCE_HELD_FOR_HOUR_BLOCK', { heldEntryIds: held });
      }
    }
    // The lines whose entry says something else than the invoice (#15335), on the
    // locked rows; held time was refused above. Hours and amounts do not depend
    // on the partner's zone, and the work date named is the line's own.
    const timeEntryChanges = invoiceTimeChanges(lines.filter((l) => l.sourceType === 'time_entry'), lockedTimeById, {
      orgId: inv.orgId, currencyCode: inv.currencyCode, timeZone: 'UTC', isHeld: () => false,
    });
    if (opts.timeChanges && !opts.sourceChanges) {
      const { kept, taken } = opts.timeChanges;
      const tookOver = taken.every((shown) => lines.some((l) => l.id === shown.lineId
        && Number(l.quantity) === Number(shown.entryQuantity) && Number(l.lineTotal) === Number(shown.entryTotal)));
      if (!tookOver || !sameTimeChanges(timeEntryChanges, kept)) {
        throw new InvoiceServiceError('The hours of a time entry were corrected since this draft was made.', 409, 'TIME_ENTRY_CHANGED');
      }
    }
    if (partIds.length) validateBillable('Parts', 'part', partIds, lockedParts);
    // AI usage charges (#7608) lock LAST in the source order (after ticket_parts).
    if (aiChargeIds.length) {
      validateBillable('AI usage charges', 'ai_usage', aiChargeIds, await db
        .select({ id: aiUsageCharges.id, orgId: aiUsageCharges.orgId, billingStatus: aiUsageCharges.billingStatus, currencyCode: aiUsageCharges.currencyCode })
        .from(aiUsageCharges).where(inArray(aiUsageCharges.id, aiChargeIds)).orderBy(aiUsageCharges.id).for('update'));
    }
    // Source-vs-header currency is asserted in validateBillable on the LOCKED rows (wave 4, #3776).

    // 4. Snapshot inputs, totals from the LOCKED lines, number allocation LAST
    //    before the guarded write.
    const [org] = await db.select().from(organizations).where(eq(organizations.id, inv.orgId)).limit(1);
    const [partner] = await db.select().from(partners).where(eq(partners.id, inv.partnerId)).limit(1);
    // #7510: the portal-branding footer for the invoice's org is the org override
    // in the shared footer chain (resolveDocumentFooter, documentFooter.ts),
    // ahead of the partner default. Read here, after all locks, alongside the org/partner snapshot reads: a pure
    // additional SELECT on a read-only table, no new lock class.
    const [issueBranding] = await db.select({ footerText: portalBranding.footerText })
      .from(portalBranding).where(eq(portalBranding.orgId, inv.orgId)).limit(1);
    // The invoice of an accepted quote keeps what the customer signed when it is reissued.
    const signed = await signedValuesOf(db, inv);
    const taxRate = signed ? signed.taxRate : resolveEffectiveTaxRate({ taxExempt: org?.taxExempt ?? false, orgRate: org?.taxRate ?? null, partnerRate: partner?.defaultTaxRate ?? null });
    // The moment is taken once. Issue day, due date and number year all come from
    // the partner's calendar day at that moment (zone from the row read above).
    const issuedAt = new Date();
    const issueDate = partnerCalendarDay(partner, issuedAt);
    // Settings consolidation W06 (#6229): org override ?? partner default ?? 30,
    // frozen here as due_date. Issued invoices are never restamped.
    const dueDate = computeDueDate(issueDate, resolveInvoiceTermsDays(org?.invoiceTermsDays, partner?.invoiceTermsDays));
    const year = Number(issueDate.slice(0, 4));

    const { subtotal, taxTotal, total } = computeInvoiceTotals(lines, taxRate, inv.currencyCode);
    const billToAddress = buildBillToAddress(org);

    // Gapless-safe counter allocation, atomic with the rest of this transaction.
    const counterRows = await db.execute(sql`
      INSERT INTO partner_invoice_sequences (partner_id, year, counter)
      VALUES (${inv.partnerId}, ${year}, 1)
      ON CONFLICT (partner_id, year)
      DO UPDATE SET counter = partner_invoice_sequences.counter + 1
      RETURNING counter
    `);
    const counter = Number((counterRows as unknown as Array<{ counter: number }>)[0]?.counter);
    if (!Number.isFinite(counter) || counter < 1) throw new InvoiceServiceError('Failed to allocate invoice number', 500, 'NUMBER_ALLOCATION_FAILED');
    const number = formatInvoiceNumber(partner?.invoiceNumberPrefix ?? 'INV', year, counter);

    const updated = await db.update(invoices).set({
      // status 'sent' is the lifecycle "issued/finalized" state. sentAt is left
      // NULL here on purpose — it means "emailed to the customer" and is stamped
      // only by sendInvoiceEmail. That lets the UI distinguish "Issued" (no email
      // yet) from "Sent" (emailed) instead of mislabeling a plain Issue as Sent.
      // currencyCode is deliberately NOT written here (B1): the draft's stamped
      // header currency is a snapshot and must survive issue verbatim — totals
      // above are already rounded with inv.currencyCode, so header and totals agree.
      status: 'sent', invoiceNumber: number,
      issueDate, dueDate,
      taxRate, subtotal, taxTotal, total, balance: total,
      billToName: org?.name ?? null, billToAddress, billToTaxId: org?.taxId ?? null,
      billToTaxExempt: signed ? signed.billToTaxExempt : org?.taxExempt ?? false,
      // `terms` is the small footer line (org footer, else partner.invoiceFooter); `termsAndConditions`
      // is the labeled Terms & Conditions block (from partner.billingTermsAndConditions).
      // Resolved through the SHARED chain (settings audit rule 5, finding 22)
      // so issue time sees the portal-branding fallback the render path always
      // had. `documentTerms` is null because a draft's `terms` is not yet
      // stamped (except on a reissued quote invoice, which keeps the signed one) — this call is what establishes it. freezeDocumentFooter stamps
      // '' (frozen "no footer") rather than NULL when no level sets one: NULL
      // means "not frozen" to the render path, which would then print a footer
      // added after issue on this invoice (#7216).
      terms: freezeDocumentFooter({
        documentTerms: signed ? inv.terms : null,
        partnerFooter: partner?.invoiceFooter ?? null,
        brandingFooter: issueBranding?.footerText ?? null,
      }),
      sellerSnapshot: buildSellerSnapshot(partner),
      termsAndConditions: inv.termsAndConditions ?? partner?.billingTermsAndConditions ?? null,
      // Render-locale snapshot (#3777): stamped ONCE at issue from the partner's
      // language and never restamped — `??` keeps a locale the draft already
      // carries. Pure key addition using the `partner` row read above (after
      // all locks): no new read, no new lock class.
      documentLocale: inv.documentLocale ?? resolvePartnerDocumentLocale(partner),
      // #3205 W07 decision 14a: resolve the appendix choice ONCE, here on the
      // locked row (the caller's choice for this issue first), and write
      // a concrete boolean. After this the column is a settled fact, not an
      // override-or-inherit tri-state, and loadInvoiceForRender reads ONLY this
      // column — so a later change to the partner default cannot alter what a
      // sanctioned re-render produces. Same two-writer rule document_locale
      // follows, for the same reason.
      deviceAppendix: opts.deviceAppendix ?? inv.deviceAppendix ?? partner?.invoiceDeviceAppendix ?? false,
      // #8604: freeze the line itemization (date / note / worked time /
      // grouping) the same way — resolved override ?? partner default, written
      // as concrete values the renderer reads exclusively from now on.
      ...stampInvoiceLineDetail(inv, partner),
      // #6227 presentation snapshot (settings audit rule 6): freeze the theme
      // and page size the customer will see, through the ONE resolver. A draft
      // carries NULL (live partner preview), so this resolves the partner's
      // current values; `inv` first keeps the same `??` two-writer rule as
      // documentLocale. Same `partner` row read above — no new read or lock.
      ...stampedPresentation(inv, partner),
      updatedAt: issuedAt
    }).where(and(eq(invoices.id, invoiceId), eq(invoices.status, 'draft'))).returning({ id: invoices.id });
    // Guarded write: impossible to miss while we hold the row lock and asserted
    // draft above — a mismatch means the locking contract broke, so fail loudly.
    if (updated.length !== 1) {
      throw new InvoiceServiceError('Invoice changed under the issuance lock', 500, 'CONCURRENT_MODIFICATION');
    }

    // Ticket-label snapshot (settings audit rule 6, sweep C4): freeze the
    // "Ticket #…" each line prints, beside the presentation snapshot above.
    // Same join predicate as the draft readers (same org, not soft-deleted), so
    // the issued document shows exactly what the draft previewed. The lines are
    // already locked above; tickets is only read — no new lock class.
    // The group header's subject + category are frozen in the same statement
    // (#6955 / #6674). This tx is SYSTEM scope, so the partner-axis
    // ticket_categories row resolves whoever issues — the org-scoped portal,
    // which cannot read that table, then renders the stamp.
    await db.update(invoiceLines).set({
      ticketLabel: invoiceTicketNumberSql(),
      ticketSubject: sql`${tickets.subject}`,
      ticketCategory: invoiceTicketCategorySql(),
    })
      .from(tickets)
      .where(and(
        eq(invoiceLines.invoiceId, invoiceId),
        eq(invoiceLines.ticketId, tickets.id),
        eq(tickets.orgId, inv.orgId),
        isNull(tickets.deletedAt),
      ));

    // Guarded source flips (belt-and-braces under the held locks — also stops
    // an unconditional flip of a deleted/foreign/already-billed row).
    if (timeIds.length) {
      const flipped = await db.update(timeEntries).set({ billingStatus: 'billed', updatedAt: issuedAt })
        .where(and(inArray(timeEntries.id, timeIds), eq(timeEntries.orgId, inv.orgId), eq(timeEntries.billingStatus, 'not_billed')))
        .returning({ id: timeEntries.id });
      if (flipped.length !== timeIds.length) {
        throw new InvoiceServiceError('Time entries changed under the issuance lock', 500, 'CONCURRENT_MODIFICATION');
      }
    }
    if (partIds.length) {
      const flipped = await db.update(ticketParts).set({ billingStatus: 'billed', updatedAt: issuedAt })
        .where(and(inArray(ticketParts.id, partIds), eq(ticketParts.orgId, inv.orgId), eq(ticketParts.billingStatus, 'not_billed')))
        .returning({ id: ticketParts.id });
      if (flipped.length !== partIds.length) {
        throw new InvoiceServiceError('Parts changed under the issuance lock', 500, 'CONCURRENT_MODIFICATION');
      }
    }
    if (aiChargeIds.length) {
      const flipped = await db.update(aiUsageCharges).set({ billingStatus: 'billed', updatedAt: issuedAt })
        .where(and(inArray(aiUsageCharges.id, aiChargeIds), eq(aiUsageCharges.orgId, inv.orgId), eq(aiUsageCharges.billingStatus, 'not_billed')))
        .returning({ id: aiUsageCharges.id });
      if (flipped.length !== aiChargeIds.length) {
        throw new InvoiceServiceError('AI usage charges changed under the issuance lock', 500, 'CONCURRENT_MODIFICATION');
      }
    }
    await planAutopayForInvoice(db, invoiceId);
    // The accounting push is owed from here on; the job below is only a nudge.
    await oweInvoicePush(db, invoiceId, inv.partnerId);
    return { inv, timeEntryChanges };
  }));

  // Single retry on a transient lock error (40P01 deadlock / 40001
  // serialization): the new invoice-first lock order cannot deadlock against
  // itself, but during a rolling deploy old-code orderings (line → invoice)
  // may still run; one fresh transaction absorbs that window. issueTx is a
  // fresh TOP-LEVEL system transaction (runOutsideDbContext), so the helper's
  // nested-savepoint caveat does not apply — a failed attempt rolls back
  // cleanly and the retry starts a brand-new transaction.
  const { inv, timeEntryChanges } = await retryOnTransientLockError('issueInvoice', issueTx, { attempts: 2 });

  await emitInvoiceEvent({ type: 'invoice.issued', invoiceId, orgId: inv.orgId, partnerId: inv.partnerId, actorUserId: actor.userId });
  // Async PDF render (worker stores invoice_documents). enqueueInvoicePdfRender is
  // itself Redis-outage-safe (try/catch + Sentry), but wrap defensively too so no
  // unexpected throw — e.g. a transient import/connection error — can fail an
  // otherwise-committed issuance. The email/send path renders synchronously and
  // does NOT depend on this job, so a missed enqueue only delays the cached PDF.
  try {
    await enqueueInvoicePdfRender(invoiceId);
  } catch (err) {
    console.error('[invoiceService] enqueueInvoicePdfRender failed (issuance already committed)', `invoiceId=${invoiceId}`, err instanceof Error ? err.message : err);
  }
  // Auto-push to the partner's accounting system (Phase C, Task 4). Enqueued
  // only when the partner has an invoice-push-capable connection, and the job
  // carries that connection's id (Xero W01 producer gate). The worker still
  // decides connected/pushMode:'auto'. enqueueAccountingInvoicePush is itself
  // Redis-outage-safe (try/catch + Sentry); the try/catch here also covers the
  // connection read — same defensive belt-and-braces as the PDF render above.
  try {
    const conn = await resolveActiveConnectionFor(inv.partnerId, 'invoicePush');
    if (conn) await enqueueAccountingInvoicePush(invoiceId, inv.partnerId, conn.id);
  } catch (err) {
    console.error('[invoiceService] accounting auto-push failed (issuance already committed)', `invoiceId=${invoiceId}`, err instanceof Error ? err.message : err);
    captureException(err instanceof Error ? err : new Error(String(err)));
  }
  const issued = await getOwnedInvoiceOr404(invoiceId);
  return timeEntryChanges.length > 0 ? { ...issued, timeEntryChanges } : issued;
}

// ---------------------------------------------------------------------------
// Payments + status recompute (Task 3.7)
// ---------------------------------------------------------------------------

/** The moment `deriveInvoiceStatus` judges past-due by: now, or the start of the
 *  partner's day while that is still the due day (`billingJobDay`). Only an
 *  invoice due yesterday in UTC can differ, so only that one reads the partner. */
async function pastDueAsOf(inv: { partnerId: string; dueDate: string | null }, dbc: DbExecutor): Promise<Date> {
  const now = new Date();
  if (inv.dueDate !== new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10)) return now;
  const [partner] = await dbc.select({ timezone: partners.timezone, settings: partners.settings })
    .from(partners).where(eq(partners.id, inv.partnerId)).limit(1);
  return billingJobDay(partner, now) === inv.dueDate ? new Date(`${inv.dueDate}T00:00:00Z`) : now;
}

/** Derive amount_paid/balance/status from the payment rows and persist them.
 *  The locking payment writers (recordPayment, voidPayment, recordStripePayment)
 *  hold the invoice row lock and pass their `tx`, so the sum read here is
 *  consistent with the write (B10) — a global-db call from a locked writer
 *  would escape the transaction and race the lock it holds. Stripe refunds and
 *  disputes reach this through applyStripeFinancialEvent (stripeReversalState.ts),
 *  which takes the invoice row FOR UPDATE first and calls this with the ambient
 *  `db`, i.e. inside that same system-context transaction. */
export async function recomputeInvoiceStatus(invoiceId: string, dbc: DbExecutor = db): Promise<void> {
  const inv = await getOwnedInvoiceOr404(invoiceId, dbc);
  // #3792: `refunded` is terminal. It holds no payment (the database refuses
  // one: invoice_payments_not_refunded_guard), so there is nothing to derive,
  // and deriving would pick sent/overdue and make it payable again (the
  // invoices_refunded_terminal_guard trigger would also refuse that write).
  if (inv.status === 'refunded') return;
  const paidRows = await dbc.select({ amount: invoicePayments.amount }).from(invoicePayments).where(eq(invoicePayments.invoiceId, invoiceId));
  const amountPaid = fromCents(paidRows.reduce((s, r) => s + toCents(r.amount), 0));
  const balance = fromCents(toCents(inv.total) - toCents(amountPaid));
  const issued = inv.invoiceNumber !== null;
  const status = deriveInvoiceStatus({ voided: inv.voidedAt !== null, issued, total: inv.total, amountPaid, dueDate: inv.dueDate, asOf: await pastDueAsOf(inv, dbc) });
  const patch: Record<string, unknown> = { amountPaid, balance, status, updatedAt: new Date() };
  if (status === 'paid' && inv.paidAt === null) patch.paidAt = new Date();
  // #4542: paid_at was STAMPED but never CLEARED, so an invoice that fell back
  // out of `paid` — a voided payment, a QuickBooks-side reversal, a Stripe
  // refund — kept reporting a payment date it no longer had, and every
  // "paid in period" report counted it twice. Only written when it actually
  // changes, so an ordinary recompute of an unpaid invoice writes no churn.
  if (status !== 'paid' && inv.paidAt !== null) patch.paidAt = null;
  if (status === 'overdue' && inv.markedOverdueAt === null) patch.markedOverdueAt = new Date();
  await dbc.update(invoices).set(patch).where(eq(invoices.id, invoiceId));
}

/** Thrown wherever a write would take money for, or change, a refunded invoice. */
export function invoiceRefundedError(action: string): InvoiceServiceError {
  return new InvoiceServiceError(
    `Cannot ${action} a refunded invoice. A refunded invoice is final; bill again with a new invoice.`,
    409, 'INVOICE_REFUNDED',
  );
}

/**
 * #3792: put a fully refunded invoice into the terminal `refunded` state.
 * Called by the Stripe reversal path when a capture has just been refunded in
 * full, inside its transaction and under the invoice row lock it already
 * holds, AFTER the payment change and recomputeInvoiceStatus.
 *
 * "Fully refunded" is judged on the invoice, not the one capture — the
 * decision makes a FULL refund terminal and keeps partial refunds as they are:
 *   - no payment of any kind is left (a manual payment that survives a Stripe
 *     refund leaves the invoice partially paid);
 *   - fully refunded Stripe captures cover the invoice total, so a refunded
 *     deposit or part-payment reopens the balance (today's behaviour) instead
 *     of stranding the rest of the receivable in a state nothing reopens;
 *   - no Stripe payment on it is under a dispute that could still be won and
 *     restored (the restore would be refused on a refunded invoice).
 * Mirrored by the backfill in 2027-02-10-100510-invoice-refunds-terminal-guards.sql.
 * Returns whether the invoice is now refunded.
 */
export async function markInvoiceRefunded(invoiceId: string, dbc: DbExecutor = db): Promise<boolean> {
  const inv = await getOwnedInvoiceOr404(invoiceId, dbc);
  if (inv.status === 'refunded') return true;
  if (inv.status === 'draft' || inv.status === 'void') return false;
  const [remaining] = await dbc.select({ id: invoicePayments.id }).from(invoicePayments)
    .where(eq(invoicePayments.invoiceId, invoiceId)).limit(1);
  if (remaining) return false;
  const mappings = await dbc.select({
    status: invoiceStripePayments.status, amount: invoiceStripePayments.amount, source: invoiceStripePayments.source,
    paymentReceivedAt: invoiceStripePayments.paymentReceivedAt, paymentCapturedAt: invoiceStripePayments.paymentCapturedAt,
  }).from(invoiceStripePayments).where(eq(invoiceStripePayments.invoiceId, invoiceId));
  if (mappings.some((m) => m.status === 'disputed' || m.status === 'partially_disputed')) return false;
  const refundedPrincipalCents = mappings
    // Only captures that were applied to the invoice: an autopay charge refunded
    // before it was ever applied (no received/captured stamp) never paid it.
    .filter((m) => m.status === 'refunded'
      && (m.paymentReceivedAt !== null || m.paymentCapturedAt !== null || m.source === 'checkout'))
    .reduce((sum, m) => sum + toCents(m.amount), 0);
  if (refundedPrincipalCents < toCents(inv.total) || toCents(inv.total) <= 0) return false;
  await dbc.update(invoices).set({
    status: 'refunded', amountPaid: '0.00', balance: '0.00', paidAt: null, updatedAt: new Date(),
  }).where(eq(invoices.id, invoiceId));
  return true;
}

/**
 * Queue the QuickBooks work an ORG-SCOPED caller could not queue itself.
 *
 * `requestPaymentPush`/`requestPaymentDelete` write to partner-axis tables that
 * an organization-scoped principal cannot see, so from a customer-facing flow
 * (quote acceptance taking a deposit, the portal) they report the skip and write
 * nothing. This runs the same work in a SYSTEM context once the caller's
 * transaction is done with it.
 *
 * `runOutsideDbContext` FIRST is not optional: `withDbAccessContext` is a no-op
 * when a context is already open (it deliberately keeps the caller's scope), so
 * without escaping first this would run under the very org scope it exists to
 * get out of.
 *
 * Best-effort throughout. The money is already committed; a QuickBooks push that
 * could not be queued is recoverable (the next invoice push fans it out) and
 * must never fail the payment.
 */
async function inSystemContext<T>(label: string, fn: (runner: DbContextRunner) => Promise<T>): Promise<T> {
  return runOutsideDbContext(() => {
    const runner: DbContextRunner = (inner) => withSystemDbAccessContext(inner, label);
    return fn(runner);
  });
}

/** The answer to a retry whose key already names a recorded payment (#3803). */
function replayedPaymentResult(invoice: Awaited<ReturnType<typeof getOwnedInvoiceOr404>>, prior: InvoicePaymentRow) {
  return {
    invoice,
    audit: {
      orgId: invoice.orgId,
      paymentId: prior.id,
      invoiceId: invoice.id,
      amount: prior.amount,
      method: prior.method,
      reference: prior.reference,
      recordedBy: prior.recordedBy,
    },
    replayed: true as const,
  };
}

export async function recordPayment(invoiceId: string, input: RecordPaymentInput, actor: InvoiceActor) {
  const idempotencyKey = input.idempotencyKey ?? null;
  // Status PRE-CHECK, before any revocation intent is written (#5611). The
  // revocation below is irreversible — it expires the invoice's live Stripe
  // pay links — and used to run before the draft/void validation inside the
  // transaction, so a mistaken recordPayment on a draft or a void invoice
  // killed its links and THEN 409'd. This unlocked read only decides whether
  // to start the revocation at all; the check against the LOCKED row inside
  // the transaction remains the authoritative one (an issued invoice never
  // returns to draft, and a void that lands in between has already revoked
  // its own sessions, so the in-tx 409 is the only thing that can change).
  const [pre] = await db.select({ status: invoices.status, orgId: invoices.orgId, siteId: invoices.siteId }).from(invoices)
    .where(eq(invoices.id, invoiceId)).limit(1);
  if (!pre) throw new InvoiceServiceError('Invoice not found', 404, 'INVOICE_NOT_FOUND');
  // Idempotent replay PRE-CHECK (#3803), ahead of the status checks and the
  // revocation for the same reason as the status pre-check: a retry of a
  // payment that already landed records nothing, so it must not expire a pay
  // link minted since for the remaining balance. The in-lock lookup below stays
  // authoritative for retries that race the original.
  if (idempotencyKey) {
    const prior = await findPaymentByIdempotencyKey(db, invoiceId, idempotencyKey);
    if (prior) {
      requireInvoiceAccess(actor, pre);
      assertSameRecordedPayment(prior, input);
      return replayedPaymentResult(await getOwnedInvoiceOr404(invoiceId), prior);
    }
  }
  if (pre.status === 'draft') throw new InvoiceServiceError('Cannot record payment on a draft', 409, 'INVALID_STATE');
  if (pre.status === 'void') throw new InvoiceServiceError('Cannot record payment on a void invoice', 409, 'INVALID_STATE');
  if (pre.status === 'refunded') throw invoiceRefundedError('record a payment on');

  // FAIL-CLOSED, phases 1-2, BEFORE the transaction.
  //
  // Recording an alternate payment clears the balance a Stripe Checkout session
  // was minted to collect. Leaving that session payable is the worst outcome in
  // the finding: a second REAL charge for money already collected. Every open
  // session on the invoice is asked to die here — not just the one covering this
  // amount: a deposit/balance pair can both still be payable, and identifying
  // "the covering session" from partially-applied amounts is exactly the kind of
  // arithmetic that fails open.
  //
  // Deliberately outside the transaction below: Stripe I/O must never enter a
  // request transaction (#1105), and the intent must survive a rollback so the
  // sweep can finish it. Phase 3 is the assert under the invoice lock.
  await requestInvoiceSessionRevocation({
    invoiceId, reason: 'manual_payment', requestedByUserId: actor.userId, actor,
  });

  // Captured BEFORE the transaction: the ambient scope decides whether the
  // in-transaction outbox write is possible at all.
  const orgScoped = getCurrentDbAccessContext()?.scope === 'organization';
  // ONE transaction, invoice row lock FIRST (B10 lock order — every payment
  // writer: manual record, manual void, Stripe reconcile). All validation runs
  // against the LOCKED row and the in-tx payment sum; a check-then-insert
  // against a pre-lock snapshot let two concurrent full-balance payments both
  // land. Every helper gets the `tx` handle — inside a request context this
  // transaction is a savepoint on the request tx, and a stray global-`db` call
  // would escape it.
  const outcome = await db.transaction(async (tx) => {
    const [inv] = await tx.select().from(invoices).where(eq(invoices.id, invoiceId)).limit(1).for('update');
    if (!inv) throw new InvoiceServiceError('Invoice not found', 404, 'INVOICE_NOT_FOUND');
    // Re-authorize against the locked row (it may have moved site/org since any
    // earlier unlocked read the caller made).
    requireInvoiceAccess(actor, inv);
    // Authoritative idempotency lookup (#3803), under the lock and before any
    // check that the original payment itself changed (a full payoff makes the
    // balance 0, so a retry must not reach OVERPAYMENT). A retry that raced the
    // original waited on this lock and now sees its committed row. recordPayment
    // is the only writer of keyed rows and holds this lock across the lookup and
    // the insert, so the unique index is a backstop this path should never trip.
    if (idempotencyKey) {
      const prior = await findPaymentByIdempotencyKey(tx, invoiceId, idempotencyKey);
      if (prior) {
        assertSameRecordedPayment(prior, input);
        return { kind: 'replayed' as const, prior, updated: await getOwnedInvoiceOr404(invoiceId, tx) };
      }
    }
    if (inv.status === 'draft') throw new InvoiceServiceError('Cannot record payment on a draft', 409, 'INVALID_STATE');
    if (inv.status === 'void') throw new InvoiceServiceError('Cannot record payment on a void invoice', 409, 'INVALID_STATE');
    if (inv.status === 'refunded') throw invoiceRefundedError('record a payment on');
    await assertCollectionAmountAvailable(tx, invoiceId, String(input.amount));
    // Phase 3, under the invoice lock so a session minted between phase
    // 2 and here cannot slip through. Refuses with 503 STRIPE_REVOCATION_PENDING
    // and rolls the whole payment back; the durable intent stays and the sweep
    // retries. `tx`, never the global db — a global call would escape this
    // transaction and read outside the lock it holds.
    await assertInvoiceSessionsRevoked(invoiceId, tx);

    // Authoritative balance: recompute from invoice_payments UNDER the lock.
    // Consistent because every payment writer locks the invoice row first —
    // the header's balance column is only a cache of this sum.
    const paidRows = await tx.select({ amount: invoicePayments.amount })
      .from(invoicePayments).where(eq(invoicePayments.invoiceId, invoiceId));
    const balanceCents = toCents(inv.total) - paidRows.reduce((s, r) => s + toCents(r.amount), 0);
    // Exact integer-cents comparison — robust against float representation error.
    const amountCents = toCents(input.amount);

    if (!isRepresentableInCurrency(fromCents(balanceCents), inv.currencyCode)) {
      // Legacy escape hatch: invoices created before currency-aware rounding
      // can carry a zero-decimal-currency balance with cent fractions (e.g.
      // JPY '1000.50'). ONLY the exact payoff may land on such a balance —
      // requiring representability would strand the invoice forever, and a
      // smaller representable payment would strand a non-representable residue
      // (e.g. '0.50') that no later payment could clear. Evaluated against the
      // LOCKED balance: a stale pre-lock balance could let both an exact payoff
      // and an underpayment through.
      if (amountCents !== balanceCents) {
        throw new InvoiceServiceError(
          'Invoice balance is not representable in its currency; only the exact payoff amount can be recorded',
          400, 'INVALID_AMOUNT'
        );
      }
    } else {
      if (!isRepresentableInCurrency(input.amount, inv.currencyCode)) {
        throw new InvoiceServiceError('Payment amount has more precision than the invoice currency allows', 400, 'INVALID_AMOUNT');
      }
      if (amountCents > balanceCents) {
        throw new InvoiceServiceError('Payment exceeds balance', 400, 'OVERPAYMENT');
      }
    }

    const [payment] = await tx.insert(invoicePayments).values({
      invoiceId, orgId: inv.orgId, amount: Number(input.amount).toFixed(2), method: input.method,
      reference: input.reference ?? null, receivedAt: input.receivedAt, recordedBy: actor.userId, note: input.note ?? null,
      idempotencyKey,
    }).returning();
    await recomputeInvoiceStatus(invoiceId, tx);
    // The mapping row is the OUTBOX and it is written HERE, in the same
    // transaction as the payment — not from a post-commit hook. If the process
    // dies before the enqueue below, the reconcile sweep finds the pending row
    // and pushes it anyway; if this transaction rolls back, no promise to
    // QuickBooks survives it either. Null = nothing owed (push disabled, manual
    // push mode, or the invoice itself is not in QuickBooks yet — the invoice
    // push fans its payments out when it lands).
    const paymentPushMappingId = await requestPaymentPush(tx, {
      invoicePaymentId: payment!.id, invoiceId, partnerId: inv.partnerId,
    });
    const updated = await getOwnedInvoiceOr404(invoiceId, tx);
    return { kind: 'recorded' as const, inv, payment: payment!, updated, paymentPushMappingId };
  });
  // A replay recorded nothing: no event, no QuickBooks push, no audit entry.
  if (outcome.kind === 'replayed') return replayedPaymentResult(outcome.updated, outcome.prior);
  const { inv, payment, updated, paymentPushMappingId } = outcome;

  // Registered after db.transaction returns (the payment is final), but
  // PUBLISHED only once the outermost transaction commits (#3803 item 9): on
  // the request path db.transaction is a savepoint of the request-wide
  // transaction, which still holds the invoice row lock here. Redis is never
  // waited on under that lock, and a request that rolls back publishes nothing.
  await emitInvoiceEvent({ type: 'payment.recorded', invoiceId, orgId: inv.orgId, partnerId: inv.partnerId, paymentId: payment.id, actorUserId: actor.userId });
  if (updated.status === 'paid') await emitInvoiceEvent({ type: 'invoice.paid', invoiceId, orgId: inv.orgId, partnerId: inv.partnerId, actorUserId: actor.userId });
  // Fire-and-forget nudge, AFTER the transaction callback returned.
  // `enqueueAccountingPaymentPush` is itself Redis-outage-safe; the extra
  // try/catch is the same defensive belt as the issue-side push hook, so no
  // unexpected throw can fail a payment that is already committed.
  if (paymentPushMappingId) {
    try {
      await enqueueAccountingPaymentPush(paymentPushMappingId, inv.partnerId);
    } catch (err) {
      console.error('[invoiceService] enqueueAccountingPaymentPush failed (payment already committed)', `paymentId=${payment.id}`, err instanceof Error ? err.message : err);
    }
  } else if (orgScoped) {
    // The org-scoped caller could not write the outbox row (partner-axis tables
    // are invisible to it), so do it here in a system context. `fanOutOwedPayments`
    // is the right tool rather than a second `requestPaymentPush`: it already
    // refuses a payment recorded before `push_payments_since`, an invoice whose
    // own mapping is not synced, and a payment that already carries a mapping.
    try {
      const mappingIds = await inSystemContext(
        'invoiceService.recordPayment.orgScopedFanOut',
        (runner) => fanOutOwedPayments(invoiceId, inv.partnerId, runner),
      );
      for (const mappingId of mappingIds) {
        await enqueueAccountingPaymentPush(mappingId, inv.partnerId);
      }
    } catch (err) {
      console.error(
        '[invoiceService] org-scoped payment fan-out failed (payment already committed)',
        `paymentId=${payment.id}`, err instanceof Error ? err.message : err,
      );
    }
  }
  // Surface the persisted payment alongside the refreshed invoice so the route
  // can write a durable audit_logs entry for this money-path mutation. The
  // emitInvoiceEvent bus above is intentionally unconsumed and is NOT the
  // durable chain.
  return {
    invoice: updated,
    audit: {
      orgId: inv.orgId,
      paymentId: payment.id,
      invoiceId,
      amount: payment.amount,
      method: payment.method,
      reference: payment.reference,
      recordedBy: payment.recordedBy,
    },
    replayed: false as const,
  };
}

export async function voidPayment(paymentId: string, actor: InvoiceActor) {
  // Unlocked discovery read: the caller supplies a payment id, but the lock
  // order is invoice row FIRST (B10) — so resolve the parent invoice id, then
  // lock invoice → payment inside one transaction and re-validate both.
  const [pre] = await db.select({ invoiceId: invoicePayments.invoiceId }).from(invoicePayments).where(eq(invoicePayments.id, paymentId)).limit(1);
  if (!pre) throw new InvoiceServiceError('Payment not found', 404, 'PAYMENT_NOT_FOUND');

  // ORG-SCOPED PRE-CHECK. Both reads the QuickBooks-origin guard needs — the
  // payment's mapping and the connection's `pull_payments` — are partner-axis,
  // so an org-scoped caller reads ZERO rows and the guard would pass a payment
  // it must refuse. Done here, BEFORE the transaction, because escalating scope
  // inside the caller's transaction is not something a void should do. Read-only
  // and race-free in the way that matters: a payment's ORIGIN never changes.
  const orgScoped = getCurrentDbAccessContext()?.scope === 'organization';
  const preCheck = orgScoped
    ? await inSystemContext('invoiceService.voidPayment.originPreCheck', (runner) => runner(async () => {
      const [mapping] = await db
        .select({ breezeOrigin: accountingEntityMappings.breezeOrigin })
        .from(accountingEntityMappings)
        .where(and(
          eq(accountingEntityMappings.breezeEntityType, 'payment'),
          eq(accountingEntityMappings.breezeEntityId, paymentId),
        ))
        .limit(1);
      if (!mapping || mapping.breezeOrigin) return { mapping: mapping ?? null, providerWillReimport: false, provider: null };
      const [inv] = await db
        .select({ partnerId: invoices.partnerId })
        .from(invoices).where(eq(invoices.id, pre.invoiceId)).limit(1);
      if (!inv) return { mapping, providerWillReimport: false, provider: null };
      // The partner's ONE accounting connection (accounting_connections_partner_idx).
      const [conn] = await db
        .select({
          provider: accountingConnections.provider,
          status: accountingConnections.status,
          pullPayments: accountingConnections.pullPayments,
        })
        .from(accountingConnections)
        .where(eq(accountingConnections.partnerId, inv.partnerId))
        .limit(1);
      return {
        mapping,
        providerWillReimport: !!conn && conn.status === 'connected' && conn.pullPayments,
        provider: (conn?.provider ?? null) as AccountingProviderId | null,
      };
    }))
    : null;

  const { inv, audit, deleteMappingId, owningProvider } = await db.transaction(async (tx) => {
    // The payment row carries orgId but not siteId; the parent invoice drives the
    // site-axis guard (a site-restricted caller must not void a payment on an
    // out-of-site invoice) — run it against the LOCKED row.
    const [parentInv] = await tx.select().from(invoices).where(eq(invoices.id, pre.invoiceId)).limit(1).for('update');
    if (!parentInv) throw new InvoiceServiceError('Invoice not found', 404, 'INVOICE_NOT_FOUND');
    requireInvoiceAccess(actor, parentInv);
    // Re-read the payment under the invoice lock: a concurrent void or Stripe
    // full-refund may have deleted it while we waited.
    const [pay] = await tx.select().from(invoicePayments).where(eq(invoicePayments.id, paymentId)).limit(1).for('update');
    if (!pay || pay.invoiceId !== pre.invoiceId) throw new InvoiceServiceError('Payment not found', 404, 'PAYMENT_NOT_FOUND');

    // QuickBooks-origin payments are refused at the SERVICE layer, not just
    // hidden in the UI (spec decision 15). QuickBooks is the system of record
    // for them: a Breeze-side void would not touch the books, and the next CDC
    // sweep would pull the payment straight back in — leaving an audit trail of
    // a void that did nothing. Read with the same (type, entity id) shape
    // `requestPaymentDelete` uses so the two can never disagree about which row
    // they are looking at; unscoped by partner on purpose, so a row that somehow
    // belonged to another partner refuses the void instead of slipping past it.
    // `accounting_entity_mappings` is partner-axis under RLS, so an org-scoped
    // principal reads ZERO rows here and this probe would report "no accounting
    // mapping" — the COMMON case, and an ordinary no-op — letting a
    // QuickBooks-owned payment be voided (review wave 2, finding 5). Refusing
    // outright was wrong too: org-scoped voids are legitimate. The answer comes
    // from the system-context pre-check taken BEFORE this transaction instead;
    // under partner/system scope nothing changes.
    const [existingMapping] = orgScoped ? [preCheck!.mapping ?? undefined] : await tx
      .select({ breezeOrigin: accountingEntityMappings.breezeOrigin })
      .from(accountingEntityMappings)
      .where(and(
        eq(accountingEntityMappings.breezeEntityType, 'payment'),
        eq(accountingEntityMappings.breezeEntityId, paymentId),
      ))
      .limit(1);
    // ...but ONLY while a sweep would actually re-import it (review wave 2,
    // finding 8). The refusal's entire argument is "the next CDC sweep would
    // pull it straight back in". With `pull_payments` off — or the realm
    // disconnected, or the connection deleted — no such sweep runs: the CDC pass
    // skips every QuickBooks-origin change (`skipped_pull_disabled`), so the
    // refusal stops protecting anything and instead makes the payment
    // PERMANENTLY unremovable in Breeze. In that state the void is allowed and
    // touches nothing in QuickBooks: `requestPaymentDelete` deletes a
    // QuickBooks-origin mapping outright and returns null, so no delete job is
    // enqueued and Breeze never asks QuickBooks to remove a Payment it did not
    // create. The audit says so explicitly, because the QuickBooks record
    // surviving is the part a reader must not have to infer.
    let providerRecordUntouched = false;
    let untouchedReason: 'pull_disabled' | 'not_connected' | 'no_connection' | null = null;
    // The provider that owns the payment. A remote-origin mapping row cannot
    // outlive its connection (composite FK, ON DELETE CASCADE), so the fallback
    // only covers the "no connection" shape, where every pre-Xero row was
    // QuickBooks by construction.
    let owningProvider: AccountingProviderId = LEGACY_UNTARGETED_JOB_PROVIDER;
    if (existingMapping && !existingMapping.breezeOrigin) {
      // The partner's ONE accounting connection (accounting_connections_partner_idx).
      const [conn] = orgScoped ? [undefined] : await tx
        .select({
          provider: accountingConnections.provider,
          status: accountingConnections.status,
          pullPayments: accountingConnections.pullPayments,
        })
        .from(accountingConnections)
        .where(eq(accountingConnections.partnerId, parentInv.partnerId))
        .limit(1);
      const connProvider = orgScoped ? preCheck!.provider : (conn?.provider ?? null) as AccountingProviderId | null;
      owningProvider = connProvider ?? LEGACY_UNTARGETED_JOB_PROVIDER;
      const willReimport = orgScoped
        ? preCheck!.providerWillReimport
        : !!conn && conn.status === 'connected' && conn.pullPayments;
      if (willReimport) {
        const label = accountingProviderDisplayName(owningProvider);
        // apps/web reads the message, not the code (Xero W05 refinement 21).
        throw new InvoiceServiceError(
          `This payment came from ${label}; reverse it in ${label} instead`,
          409, 'PROVIDER_OWNED_PAYMENT',
        );
      }
      providerRecordUntouched = true;
      untouchedReason = orgScoped
        ? 'pull_disabled'
        : !conn ? 'no_connection' : conn.status !== 'connected' ? 'not_connected' : 'pull_disabled';
    }

    // Stripe is the system of record for Stripe-backed payment reversals. Keep
    // this lookup under the already-held invoice/payment locks so a manual
    // void cannot race durable refund/dispute reconciliation. The QuickBooks
    // mapping checks above are deliberately preserved: a Stripe capture may
    // also have a Breeze-origin QuickBooks outbox row.
    const [stripeMapping] = await tx
      .select({ id: invoiceStripePayments.id })
      .from(invoiceStripePayments)
      .where(eq(invoiceStripePayments.invoicePaymentId, paymentId))
      .limit(1)
      .for('update');
    if (stripeMapping) {
      throw new InvoiceServiceError(
        'Stripe-backed payments must be refunded or disputed in Stripe and reconciled automatically.',
        409,
        'STRIPE_PAYMENT_MANAGED_EXTERNALLY',
      );
    }

    // Capture the destroyed row's financial details BEFORE the delete so the voided
    // payment survives in the durable audit chain even after the row is gone.
    const audit = {
      orgId: pay.orgId,
      paymentId,
      invoiceId: pay.invoiceId,
      amount: pay.amount,
      method: pay.method,
      reference: pay.reference,
      recordedBy: pay.recordedBy,
      // Present ONLY on the QuickBooks-origin branch above, so an ordinary void
      // does not carry a field that reads as meaningful when it is not.
      ...(providerRecordUntouched ? { providerRecordUntouched: true, untouchedReason } : {}),
    };
    // Settle the 'payment' accounting_entity_mappings row FIRST, inside this
    // same transaction. breeze_entity_id is polymorphic (no FK, so nothing
    // cascades — see orgMerge.runPostPassFixups' orphan-sweep comment): deleting
    // the payment row first would strand the mapping, and a later QuickBooks CDC
    // delivery for that Payment would then read as "already applied" and
    // silently skip re-recording it. Replaces Phase D's
    // `clearPaymentMappingForInvoicePayment`, which only ever deleted the row: a
    // Breeze-origin payment that reached QuickBooks now KEEPS its mapping with
    // pending_op='delete' until QuickBooks confirms the removal. Null (nothing
    // to enqueue) is the normal case — a manual or Stripe payment usually has no
    // accounting mapping at all.
    const deleteMappingId = await requestPaymentDelete(tx, paymentId);
    await tx.delete(invoicePayments).where(eq(invoicePayments.id, paymentId));
    await recomputeInvoiceStatus(pay.invoiceId, tx);
    const inv = await getOwnedInvoiceOr404(pay.invoiceId, tx);
    return { inv, audit, deleteMappingId, owningProvider };
  });
  // PERSISTED HERE, not left to the caller (review wave 3, finding D2). The
  // route's own `invoice.payment.voided` entry carries the flag too, but the
  // AI/MCP `manage_invoices` path writes no route audit at all — so the fact
  // that a QuickBooks-origin payment was voided while its QuickBooks record was
  // left standing reached no durable store on that path. Writing it in the
  // service covers every caller, present and future. Fire-and-forget, exactly
  // like the enqueue below: the void has already committed and an audit failure
  // must not undo it.
  if (audit.providerRecordUntouched) {
    writeAuditEvent(requestLikeFromSnapshot({}), {
      orgId: audit.orgId,
      // Persisted action string — kept byte-identical; `details.provider` names
      // the provider (Xero W05 refinement 21).
      action: 'invoice.payment.voided_quickbooks_untouched',
      resourceType: 'invoice_payment',
      resourceId: audit.paymentId,
      actorType: actor.userId ? 'user' : 'system',
      actorId: actor.userId ?? null,
      result: 'success',
      details: {
        invoiceId: audit.invoiceId,
        amount: audit.amount,
        reason: audit.untouchedReason,
        provider: owningProvider,
      },
    });
  }
  // Published only once the outermost transaction commits (#3803 item 9), so
  // the request's invoice row lock never waits on Redis and a rolled-back void
  // announces nothing. See emitInvoiceEvent.
  await emitInvoiceEvent({ type: 'payment.voided', invoiceId: audit.invoiceId, orgId: audit.orgId, partnerId: inv.partnerId, paymentId, actorUserId: actor.userId });
  // Same fire-and-forget contract as the record hook above: the mapping row
  // already carries pending_op='delete', so a failed enqueue only delays the
  // removal until the reconcile sweep re-enqueues it.
  if (deleteMappingId) {
    try {
      await enqueueAccountingPaymentDelete(deleteMappingId, inv.partnerId);
    } catch (err) {
      console.error('[invoiceService] enqueueAccountingPaymentDelete failed (void already committed)', `paymentId=${paymentId}`, err instanceof Error ? err.message : err);
    }
  } else if (orgScoped) {
    // The org-scoped transaction could not write the outbox flip, so do it now
    // in a system context. Unlike the record path's fan-out this genuinely
    // works from here: the mapping row already EXISTED and was committed long
    // before this transaction, so a separate connection can see and flip it —
    // `requestPaymentDelete` reads only the mapping, never the `invoice_payments`
    // row this void is deleting.
    try {
      const mappingId = await inSystemContext(
        'invoiceService.voidPayment.orgScopedDelete',
        (runner) => runner(() => requestPaymentDelete(db, paymentId)),
      );
      if (mappingId) await enqueueAccountingPaymentDelete(mappingId, inv.partnerId);
    } catch (err) {
      console.error(
        '[invoiceService] org-scoped payment delete request failed (void already committed)',
        `paymentId=${paymentId}`, err instanceof Error ? err.message : err,
      );
    }
  }
  return { invoice: inv, audit };
}

export async function listPayments(invoiceId: string, actor: InvoiceActor) {
  const inv = await getOwnedInvoiceOr404(invoiceId);
  requireInvoiceAccess(actor, inv);
  const rows = await db.select().from(invoicePayments).where(eq(invoicePayments.invoiceId, invoiceId)).orderBy(invoicePayments.receivedAt);
  // Tag each payment's origin so the UI can badge online (Stripe) payments and
  // hide manual-void on them (Stripe payments are refunded through Stripe, not
  // voided by hand). A payment is Stripe-sourced when a succeeded mapping links it.
  const linked = await db
    .select({ invoicePaymentId: invoiceStripePayments.invoicePaymentId })
    .from(invoiceStripePayments)
    .where(and(eq(invoiceStripePayments.invoiceId, invoiceId), eq(invoiceStripePayments.status, 'succeeded')));
  const stripeIds = new Set(linked.map((r) => r.invoicePaymentId).filter((x): x is string => !!x));
  // Accounting-sourced payments (Phase D pull-back) carry a 'payment' mapping row
  // keyed on the invoice_payments id, and name the provider that owns them (the
  // mapping's own connection). Same purpose as the Stripe badge: the UI must not
  // offer a hand-void on a row the accounting system owns — voiding it here would
  // just be re-pulled on the next sweep. (`qboLinked` is a legacy name.) Partner-scoped for the same reason
  // every other accounting_entity_mappings read is: RLS is stricter than the app
  // layer, and this read must never depend on it alone.
  const paymentIds = rows.map((r) => r.id);
  const qboLinked = paymentIds.length === 0 ? [] : await db
    .select({
      breezeEntityId: accountingEntityMappings.breezeEntityId,
      breezeOrigin: accountingEntityMappings.breezeOrigin,
      syncStatus: accountingEntityMappings.syncStatus,
      lastError: accountingEntityMappings.lastError,
      // The provider that owns the mapping: its own connection (integration_id).
      provider: accountingConnections.provider,
    })
    .from(accountingEntityMappings)
    .innerJoin(accountingConnections, and(
      eq(accountingConnections.id, accountingEntityMappings.integrationId),
      eq(accountingConnections.partnerId, accountingEntityMappings.partnerId),
    ))
    .where(and(
      eq(accountingEntityMappings.partnerId, inv.partnerId),
      eq(accountingEntityMappings.breezeEntityType, 'payment'),
      inArray(accountingEntityMappings.breezeEntityId, paymentIds),
    ));
  const mappingByPaymentId = new Map(qboLinked.map((r) => [r.breezeEntityId, r]));
  // Stripe wins a (structurally impossible) double link: it is the badge that
  // gates the destructive hand-void affordance.
  return rows.map((r) => {
    const mapping = mappingByPaymentId.get(r.id) ?? null;
    // `quickbooks` means "QuickBooks OWNS this row", which is true only for a
    // payment the pull created (spec decision 15). A Breeze-origin payment that
    // Breeze PUSHED to QuickBooks stays manual/stripe — it is still hand-voidable
    // and the void propagates the deletion — and instead carries a sync badge.
    const source = stripeIds.has(r.id)
      ? ('stripe' as const)
      : mapping && !mapping.breezeOrigin ? (mapping.provider as AccountingProviderId) : ('manual' as const);
    return {
      ...r,
      source,
      accountingSync: mapping && mapping.breezeOrigin
        ? { status: mapping.syncStatus, lastError: mapping.lastError, provider: mapping.provider as AccountingProviderId }
        : null,
    };
  });
}

// ---------------------------------------------------------------------------
// Void + reissue + overdue sweep + viewed (Task 3.8)
// ---------------------------------------------------------------------------

// #3205 W07: same body as contractService.ts's chunksOf — two callers in two
// services is this repo's existing pattern; not extracted to a shared util.
function chunksOf<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Void an issued invoice and optionally reissue it as a fresh draft.
 *
 * WAVE 6 (#3778) LOCK DISCIPLINE. Until wave 6 the invoice and its lines were
 * read BEFORE the transaction opened, and the transaction then flipped the
 * status and RELEASED the source rows off that unlocked snapshot — so a void
 * could interleave with issueInvoice, with line mutation, or with source
 * attachment/removal, and release rows that a concurrent issue had just claimed.
 * The source release is the dangerous half and it happens with AND without
 * reissue, so ALL authoritative reads now live inside one transaction and take
 * the established chain in order:
 *
 *     invoices -> invoice_lines -> contracts -> contract_lines
 *              -> time_entries -> ticket_parts -> ai_usage_charges (#7608)
 *
 * HISTORICAL REISSUE EDGE. After an ACTIVE-contract restamp, cloning an old
 * contract-sourced invoice would carry the HISTORICAL currency while issue
 * validation demands the contract's live one — an invoice that can never be
 * issued. `reissue: true` is therefore rejected with CURRENCY_MISMATCH when any
 * referenced contract now carries a different currency; void WITHOUT reissue
 * still works, and the operator creates an explicit old-currency correction
 * draft. Sources are never detached, historical lines are never restamped, and
 * issue validation is never bypassed (owner-fixed: no conversion, snapshots rule).
 */
export async function voidInvoice(invoiceId: string, reason: string, opts: { reissue?: boolean }, actor: InvoiceActor) {
  // Billing master switch BEFORE the revocation request below, which writes.
  await assertInvoiceBillingEnabledById(invoiceId);
  // FAIL-CLOSED, phases 1-2, BEFORE the transaction. #5180 already
  // refuses a void with applied payments, so a voidable invoice has no
  // legitimate open payment capability — a Checkout session that survives the
  // void can still collect money for work nobody will bill. Same three-phase
  // shape as recordPayment: intent + Stripe outside the transaction, assert
  // under the lock inside it. In a BULK void this runs per invoice, so one
  // unreachable partner refuses its own invoice and never the batch.
  await requestInvoiceSessionRevocation({
    invoiceId, reason: 'invoice_void', requestedByUserId: actor.userId, actor,
  });

  // Void + (optional) reissue commit atomically in ONE system transaction: the
  // void/release and the fresh-draft clone must not be observable independently.
  let draftId: string | null = null;
  let voidedOrgId = '';
  let voidedPartnerId = '';
  await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    // 1. Invoice row first, FOR UPDATE — status is re-validated on the LOCKED row.
    const [inv] = await db.select().from(invoices).where(eq(invoices.id, invoiceId)).limit(1).for('update');
    if (!inv) throw new InvoiceServiceError('Invoice not found', 404, 'INVOICE_NOT_FOUND');
    requireInvoiceVisible(actor, inv);
    if (inv.status === 'draft') throw new InvoiceServiceError('Delete drafts instead of voiding', 409, 'INVALID_STATE');
    if (inv.status === 'void') throw new InvoiceServiceError('Already void', 409, 'INVALID_STATE');
    // #3792: terminal. Its money was returned; voiding would rewrite the record.
    if (inv.status === 'refunded') throw invoiceRefundedError('void');
    await assertNoActiveCollection(db, invoiceId);

    // 1b. APPLIED PAYMENTS BLOCK THE VOID (#5180).
    //
    // Voiding a settled invoice used to succeed locally and then fail forever
    // downstream: QuickBooks will not void an invoice a Payment settles, so the
    // accounting job burned its whole five-attempt ladder on a deterministic
    // refusal, and the next payment pull flagged the mapping in error because
    // Breeze said void while QuickBooks said paid. It is wrong locally too — the
    // void releases the source time entries and parts for re-invoicing while
    // money that was collected against them stays recorded, so a reissue
    // double-counts the revenue.
    //
    // REFUSE rather than auto-unapply (the spec's two options, #5180). Deleting
    // a payment row is money movement: it needs its own audit event, its own
    // permission and its own QuickBooks delete, all of which `voidPayment`
    // already owns. Silently performing it inside a void would make an
    // irreversible ledger change the operator never asked for; refusing costs
    // them one extra explicit step and leaves the invoice exactly as it was.
    // The billing spec is silent on this case (it says only "any issued status
    // → void"), so this is the first decision on it rather than a reversal.
    //
    // Authoritative under the FOR UPDATE lock taken above: every payment writer
    // locks the invoice row before inserting, so no payment can land between
    // this sum and the status flip below.
    const appliedRows = await db.select({ amount: invoicePayments.amount })
      .from(invoicePayments).where(eq(invoicePayments.invoiceId, invoiceId));
    const appliedCents = appliedRows.reduce((sum, r) => sum + toCents(r.amount), 0);
    if (appliedCents > 0) {
      throw new InvoiceServiceError(
        `This invoice has ${fromCents(appliedCents)} ${inv.currencyCode} of payments applied to it. `
        + 'Remove those payments first (and in QuickBooks, if it is synced there), then void the invoice',
        409, 'INVOICE_HAS_PAYMENTS'
      );
    }

    // Phase 3, under the invoice lock taken above. `db` IS this
    // transaction's handle inside withSystemDbAccessContext.
    await assertInvoiceSessionsRevoked(invoiceId, db);

    voidedOrgId = inv.orgId;
    voidedPartnerId = inv.partnerId;

    // 2. Lines FOR UPDATE (deterministic id order), so a concurrent line
    //    mutation or source attach/detach cannot slip between read and release.
    const srcLines = await db.select().from(invoiceLines)
      .where(eq(invoiceLines.invoiceId, invoiceId)).orderBy(invoiceLines.id).for('update');
    const timeIds = [...new Set(srcLines.filter((l) => l.sourceType === 'time_entry' && l.sourceId).map((l) => l.sourceId!))].sort();
    const partIds = [...new Set(srcLines.filter((l) => l.sourceType === 'part' && l.sourceId).map((l) => l.sourceId!))].sort();
    const aiChargeIds = [...new Set(srcLines.filter((l) => l.sourceType === 'ai_usage' && l.sourceId).map((l) => l.sourceId!))].sort();
    const contractLineIds = [...new Set(srcLines.filter((l) => l.sourceType === 'contract' && l.sourceId).map((l) => l.sourceId!))].sort();

    // 3. Contracts, then contract_lines (parents before children, repo order).
    //    Durable lineage first (#3778); the contract_lines join is the legacy
    //    fallback for rows written before the column existed.
    const legacy = contractLineIds.length
      ? await db.select({ contractId: contractLines.contractId })
          .from(contractLines).where(inArray(contractLines.id, contractLineIds))
      : [];
    const contractIds = [...new Set([
      ...srcLines.map((l) => l.sourceContractId).filter((x): x is string => !!x),
      ...legacy.map((r) => r.contractId),
    ])].sort();
    const lockedContracts = contractIds.length
      ? await db.select({ id: contracts.id, currencyCode: contracts.currencyCode })
          .from(contracts).where(inArray(contracts.id, contractIds)).orderBy(contracts.id).for('update')
      : [];
    if (contractLineIds.length) {
      await db.select({ id: contractLines.id }).from(contractLines)
        .where(inArray(contractLines.id, contractLineIds)).orderBy(contractLines.id).for('update');
    }

    // 4. Source rows FOR UPDATE before they are released — their tickets
    //    first (#8972 W0, lockInvoiceSourceTickets has the order).
    await lockInvoiceSourceTickets(timeIds, partIds);
    if (timeIds.length) {
      await db.select({ id: timeEntries.id }).from(timeEntries)
        .where(inArray(timeEntries.id, timeIds)).orderBy(timeEntries.id).for('update');
    }
    if (partIds.length) {
      await db.select({ id: ticketParts.id }).from(ticketParts)
        .where(inArray(ticketParts.id, partIds)).orderBy(ticketParts.id).for('update');
    }
    if (aiChargeIds.length) {
      // AI usage charges (#7608) lock LAST, after ticket_parts (same order as issue).
      await db.select({ id: aiUsageCharges.id }).from(aiUsageCharges)
        .where(inArray(aiUsageCharges.id, aiChargeIds)).orderBy(aiUsageCharges.id).for('update');
    }

    // 5. Historical-reissue guard, on the LOCKED contract rows.
    if (opts.reissue) {
      const drifted = lockedContracts.filter((c) => c.currencyCode !== inv.currencyCode);
      if (drifted.length) {
        const codes = [...new Set(drifted.map((c) => c.currencyCode))].join(', ');
        throw new InvoiceServiceError(
          `This invoice is in ${inv.currencyCode} but its contract(s) are now in ${codes} — reissue would create a draft that can never be issued. Void without reissue and create an explicit ${inv.currencyCode} correction draft instead`,
          400, 'CURRENCY_MISMATCH'
        );
      }
    }

    const now = new Date();
    // paid_at cleared with the same reasoning as recomputeInvoiceStatus above
    // (#4542): this update bypasses the recompute entirely, so a paid invoice
    // that is voided would otherwise keep its payment date forever.
    await db.update(invoices).set({ status: 'void', voidedAt: now, voidReason: reason, paidAt: null, updatedAt: now }).where(eq(invoices.id, invoiceId));
    // release source rows so they can be re-invoiced
    if (timeIds.length) await db.update(timeEntries).set({ billingStatus: 'not_billed', updatedAt: now }).where(inArray(timeEntries.id, timeIds));
    if (partIds.length) await db.update(ticketParts).set({ billingStatus: 'not_billed', updatedAt: now }).where(inArray(ticketParts.id, partIds));
    if (aiChargeIds.length) await db.update(aiUsageCharges).set({ billingStatus: 'not_billed', updatedAt: now }).where(inArray(aiUsageCharges.id, aiChargeIds));
    // The accounting void is owed from here on; the job after the commit is only a nudge.
    await oweInvoiceVoid(db, invoiceId, voidedPartnerId);

    if (!opts.reissue) return;
    // Clone source-backed lines into a fresh draft (released rows are not_billed
    // again). The clone copies the ORIGINAL document's currency, not the org's
    // current setting (spec §5) — line totals are copied verbatim, so they only
    // make sense in the currency they were rounded in. document_locale is
    // likewise NOT copied: it is an issue-time snapshot, restamped when this
    // draft issues (#3777).
    const [draft] = await db.insert(invoices).values({
      partnerId: inv.partnerId, orgId: inv.orgId, siteId: inv.siteId, status: 'draft', notes: inv.notes,
      currencyCode: inv.currencyCode, replacesInvoiceId: invoiceId, createdBy: actor.userId,
      // #3205 W07 decision 15a: copied verbatim. document_locale is NOT copied
      // (it is an issue-time snapshot, restamped when this draft issues);
      // evidence_version IS, because the evidence itself is being cloned — a
      // clone must not read as a pre-W07 invoice.
      evidenceVersion: inv.evidenceVersion,
      // Who was told that nothing is collected automatically is not charged after a correction.
      autopayExcluded: inv.autopayExcluded,
      // #8604: the voided invoice's frozen line itemization becomes the
      // replacement draft's override, so the reissue keeps the presentation
      // the customer already saw (still editable while it is a draft). An
      // invoice issued before #8604 carries NULLs → the draft inherits.
      lineGrouping: inv.lineGrouping, lineShowDate: inv.lineShowDate,
      lineShowNote: inv.lineShowNote, lineShowWorkedTime: inv.lineShowWorkedTime,
      // What the customer signed with the quote (acceptQuote put it on the
      // invoice). Applied payments refuse the void above, so the deposit is
      // open in full. '' means "no terms": null would take the partner's of today.
      // `terms` also marks the draft as one that keeps the signed values (signedValuesOf).
      ...(await cameFromQuote(db, inv) ? {
        depositDue: inv.depositDue, taxRate: inv.taxRate, terms: inv.terms ?? await footerOfToday(inv), termsAndConditions: inv.termsAndConditions ?? '',
      } : {}),
    }).returning();
    draftId = draft!.id;
    await db.update(invoices).set({ replacedByInvoiceId: draft!.id }).where(eq(invoices.id, invoiceId));
    // Cloned from the rows LOCKED in step 2 — not re-read unlocked.
    srcLines.sort((a, b) => a.sortOrder - b.sortOrder);

    // Two-pass clone to preserve bundle hierarchy: insert parents (parentLineId IS
    // NULL) first, map old line id → new line id, then insert children with their
    // parentLineId remapped to the cloned parent.
    const cloneValues = (l: typeof srcLines[number], parentLineId: string | null) => ({
      invoiceId: draft!.id, orgId: l.orgId, sourceType: l.sourceType, sourceId: l.sourceId, catalogItemId: l.catalogItemId,
      sourceContractId: l.sourceContractId,
      parentLineId, ticketId: l.ticketId, name: l.name, description: l.description, quantity: l.quantity, unitPrice: l.unitPrice,
      costBasis: l.costBasis, revenueAllocation: l.revenueAllocation, taxable: l.taxable, customerVisible: l.customerVisible,
      lineTotal: l.lineTotal, isUnapprovedTime: l.isUnapprovedTime, workedMinutes: l.workedMinutes,
      // #8603: copied verbatim — the reissue keeps the date the work was done,
      // never re-derived from the (possibly edited) time entry.
      workDate: l.workDate, descriptionEdited: l.descriptionEdited, sortOrder: l.sortOrder
    });
    // Mint every new line id UP FRONT — parents AND children — so the map is
    // complete and order-independent before a single row is written.
    //
    // The old shape built the map POSITIONALLY from `.returning({ id })`
    // (`parents.forEach((l, i) => oldToNew.set(l.id, inserted[i]!.id))`), which
    // assumes RETURNING comes back in input order. Postgres does not promise
    // that. Today the consequence would be invisible (the map only re-pointed
    // parentLineId among sibling bundle rows); attach billing evidence to it and
    // a reordered RETURNING silently files device rows under the WRONG line.
    // Pre-generated uuids remove the assumption instead of adding a second one.
    // The children insert also never returned ids at all, so the map was
    // parents-only — evidence on a bundle child had nowhere to go.
    const oldToNew = new Map<string, string>(srcLines.map((l) => [l.id, randomUUID()]));
    const newId = (oldLineId: string): string => {
      const id = oldToNew.get(oldLineId);
      // The old child clone used `oldToNew.get(l.parentLineId!) ?? null`, which
      // silently PROMOTED a child to a top-level line when its parent was
      // missing. Throw instead.
      if (!id) throw new InvoiceServiceError(`Reissue clone: no mapping for line ${oldLineId}`, 500, 'INVALID_STATE');
      return id;
    };
    const parents = srcLines.filter((l) => l.parentLineId === null);
    if (parents.length) {
      await db.insert(invoiceLines).values(parents.map((l) => ({ id: newId(l.id), ...cloneValues(l, null) })));
    }
    const children = srcLines.filter((l) => l.parentLineId !== null);
    if (children.length) {
      await db.insert(invoiceLines).values(
        children.map((l) => ({ id: newId(l.id), ...cloneValues(l, newId(l.parentLineId!)) })),
      );
    }

    // #3205 W07: clone the evidence through the SAME map. Device pointers are
    // copied VERBATIM — device_id, hostname, device_role, site_id, counted_as —
    // so a row detached before the reissue (deleted or moved device) stays
    // detached on the clone rather than being resurrected.
    const srcEvidence = await db.select().from(invoiceLineDevices)
      .where(eq(invoiceLineDevices.invoiceId, invoiceId));
    for (const chunk of chunksOf(srcEvidence, 500)) {
      await db.insert(invoiceLineDevices).values(chunk.map((e) => ({
        invoiceLineId: newId(e.invoiceLineId), invoiceId: draft!.id, orgId: e.orgId,
        deviceId: e.deviceId, hostname: e.hostname, deviceRole: e.deviceRole,
        siteId: e.siteId, countedAs: e.countedAs,
      })));
    }
  }));

  await emitInvoiceEvent({ type: 'invoice.voided', invoiceId, orgId: voidedOrgId, partnerId: voidedPartnerId, actorUserId: actor.userId });
  // Auto-void in the accounting system (Phase C, Task 4). Fire-and-forget, own
  // try/catch — mirrors the issue-side push hook, including its producer gate
  // (Xero W01). VOID jobs process regardless of pushMode: books must not keep a
  // voided invoice open just because auto-push is off (voidInvoiceInAccounting
  // itself no-ops when the invoice was never pushed).
  try {
    const conn = await resolveActiveConnectionFor(voidedPartnerId, 'invoicePush');
    if (conn) await enqueueAccountingInvoiceVoid(invoiceId, voidedPartnerId, conn.id);
  } catch (err) {
    console.error('[invoiceService] accounting void sync failed (void already committed)', `invoiceId=${invoiceId}`, err instanceof Error ? err.message : err);
    captureException(err instanceof Error ? err : new Error(String(err)));
  }

  if (opts.reissue && draftId) {
    await recomputeInvoiceTotals(draftId);
    return getInvoice(draftId, actor);
  }
  return getInvoice(invoiceId, actor);
}

/**
 * Daily sweep: flip sent/partially_paid past their due date (balance>0) to overdue.
 *
 * One guarded UPDATE ... RETURNING (#3803 item 2), not select-then-update-by-id.
 * Payment record/void, void and due-date changes all hold the invoice row
 * FOR UPDATE while they write. When this UPDATE reaches a row one of them holds,
 * it waits; once that writer commits, Postgres re-evaluates this WHERE against
 * the committed row (READ COMMITTED re-check). An invoice paid, voided or given
 * a later due date in that window no longer matches and is left alone. The old
 * update keyed on id alone and stamped those rows overdue, a voided invoice
 * included.
 */
export async function runOverdueSweep(asOf: Date = new Date()): Promise<number> {
  const flipped = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const today = asOf.toISOString().slice(0, 10);
    // Due dates are partner days. For a partner whose day has not turned yet,
    // an invoice due yesterday (UTC) is still in its due day: leave it.
    const yesterday = new Date(asOf.getTime() - 86_400_000).toISOString().slice(0, 10);
    const behind = await partnersBehindUtcDay(asOf);
    return db.update(invoices)
      .set({ status: 'overdue', markedOverdueAt: asOf, updatedAt: asOf })
      .where(and(
        sqlOpenForOverdue(invoices),
        lt(invoices.dueDate, today),
        behind.length ? or(lt(invoices.dueDate, yesterday), notInArray(invoices.partnerId, behind)) : undefined,
        sql`${invoices.balance} > 0`,
        // Org-lifecycle Wave 4: never flip an ARCHIVED/purging/merging tenant's
        // invoice to overdue. The org is hidden and read-only for its whole
        // retention window, so the status change (and its invoice.overdue event
        // → notification/webhook) would be work nobody can see or act on,
        // landing inside a tenant counting down to erasure.
        buildAutomationEligibleOrgPredicate(invoices.orgId),
      ))
      .returning({ id: invoices.id, orgId: invoices.orgId, partnerId: invoices.partnerId });
  }));
  // Announce only rows this sweep actually flipped, and only after its
  // transaction has committed: no Redis round-trip while the row locks are held,
  // and no event for a status change that rolled back.
  for (const r of flipped) {
    await emitInvoiceEvent({ type: 'invoice.overdue', invoiceId: r.id, orgId: r.orgId, partnerId: r.partnerId });
  }
  return flipped.length;
}

/** Portal/email open: stamp viewed timestamps (independent of status). */
export async function markViewed(invoiceId: string, orgId?: string): Promise<void> {
  const inv = await getOwnedInvoiceOr404(invoiceId);
  // App-layer org guard (defense-in-depth over RLS). 404, not 403 — don't leak existence to the portal.
  if (orgId !== undefined && inv.orgId !== orgId) throw new InvoiceServiceError('Invoice not found', 404, 'INVOICE_NOT_FOUND');
  const now = new Date();
  // SQL CASE keeps first_viewed_at write-once so concurrent calls can't both set it.
  // Bind `now` as an ISO string cast to `timestamp` — a raw JS Date in the
  // fragment is inferred as timestamptz (OID 1184), which mismatches this
  // column's `timestamp` (OID 1114) and makes the CASE bind fail at the driver.
  const nowParam = sql`${now.toISOString()}::timestamp`;
  await db.update(invoices).set({
    viewedAt: now,
    firstViewedAt: sql`CASE WHEN ${invoices.firstViewedAt} IS NULL THEN ${nowParam} ELSE ${invoices.firstViewedAt} END`
  }).where(eq(invoices.id, invoiceId));
  if (inv.firstViewedAt === null) await emitInvoiceEvent({ type: 'invoice.viewed', invoiceId, orgId: inv.orgId, partnerId: inv.partnerId });
}
