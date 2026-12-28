import { planAutopayForInvoice } from './autopay/scheduler';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { quotes, quoteBlocks, quoteLines, quoteAcceptances, quoteRecipients } from '../db/schema/quotes';
import { invoices, invoiceLines } from '../db/schema/invoices';
import { organizations, partners, sites } from '../db/schema/orgs';
import { deviceGroups } from '../db/schema/devices';
import { contracts } from '../db/schema/contracts';
import { resolvePartnerDocumentLocale } from './documentLocale';
import { QuoteServiceError } from './quoteTypes';
import { computeQuoteSha256 } from './quoteContentHash';
import { getAcceptanceProvider } from './acceptanceProvider';
import { computeLineTotal, computeInvoiceTotals } from './invoiceMath';
import { snapshotCost } from './catalogPricing';
import { computeDueDate, resolveInvoiceTermsDays } from './invoiceTerms';
import { partnerCalendarDay } from './partnerCalendarDay';
import { formatInvoiceNumber } from './invoiceNumbers';
import { isQuoteExpired } from './quoteExpiry';
import { emitInvoiceEvent } from './invoiceEvents';
import { enqueueInvoicePdfRender } from '../jobs/invoiceWorker';
import { enqueueAccountingInvoicePush } from '../jobs/accountingSyncWorker';
import { resolveActiveConnectionFor } from './accounting/accountingConnectionService';
import { oweInvoicePush } from './accounting/accountingInvoiceOutbox';
import { buildContractSpecsFromQuote, type QuoteLineForContract } from './quoteToContract';
import { createContractWithLinesDetailed } from './contractService';
import { stagePax8OrderFromQuote } from './quoteToPax8Order';
import { captureException } from './sentry';
import {
  isQuoteLineSiteDeleted, stampInvoiceLineDetail,
  RELATED_CONTRACT_STATUSES, contractsOverlapCadence, type RelatedContractStatus,
} from '@breeze/shared';
import type { ContractBlockRenderData } from './contractTemplateRender';
import { getOrMintInvoiceLink, buildPublicInvoiceUrl } from './invoiceLinkToken';
import { stampedPresentation, quotePresentationAsInvoiceSource } from './invoicePresentation';
import {
  assertContractRenderDataComplete,
  buildContractHashParts,
  createExecutedDocuments,
  type SignedAgreementEvidence,
} from './contractDocumentService';
// One-way import: quoteLifecycle does NOT import this module, so there is no
// cycle (verify with `grep -n quoteAcceptService services/quoteLifecycle.ts`).
import {
  assertQuoteHasCustomerVisibleLine,
  assertQuoteSendGates,
  claimQuoteSent,
  resolveParentToSupersede,
  type QuoteSupersedeResult,
} from './quoteLifecycle';
import type { QuoteLineForMath } from './quoteMath';
import { syncDraftQuoteTaxRate } from './quoteService';

export interface AcceptQuoteParams {
  quoteId: string;
  /** The organizations the quote may live under. A capability-link caller
   *  (the public accept route) passes the set its token resolves to (its own
   *  org plus merge survivors): the quote is then locked only inside that set,
   *  and an empty set refuses with 404 before any read. Omitted by callers
   *  whose own scoped read already bound the quote to the caller's org. */
  orgIds?: readonly string[];
  signerName: string;
  signerEmail?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  acceptanceTokenJti?: string | null;
  actorUserId?: string | null;
  /** Who produced this acceptance. 'customer' (the default) is a portal or
   *  public-link click; 'on_behalf' is an MSP tech recording an agreement
   *  reached elsewhere (spec 2026-09-21). The two differ in exactly three
   *  places: the eligible statuses, whether a draft is claimed inline, and
   *  whether the acceptance provider runs. Everything after the acceptance
   *  insert is identical. */
  origin?: 'customer' | 'on_behalf';
  /** on_behalf: the request enum (verbal|email|signed_document|
   *  purchase_order|other). Ignored on the customer path, which takes the
   *  provider's own method. */
  method?: string | null;
  /** on_behalf only: where a dispute reviewer would find the agreement.
   *  Required by the route schema; the DB CHECK is the backstop. */
  reference?: string | null;
  // Pre-fetched contract-block render data (pinned template versions), resolved
  // by the route handler OUTSIDE this transaction — the dual-axis template rows
  // are invisible to an org-scoped RLS context (see contractTemplateRender's
  // loadContractBlockRenderData). Required whenever the quote embeds contract
  // blocks; a missing/incomplete set hard-fails the accept (CONTRACT_RENDER_DATA_MISSING).
  contractRenderData?: ContractBlockRenderData[];
}

type QuoteRow = typeof quotes.$inferSelect;

export interface OverlappingExistingContract {
  id: string;
  name: string;
  status: RelatedContractStatus;
  intervalMonths: number;
}

export interface AcceptQuoteResult {
  quote: QuoteRow;
  acceptanceId: string;
  invoiceId: string;
  invoiceIssued: boolean;
  /** The number allocated when the accept auto-issued the invoice; null when
   *  nothing was issued. The on-behalf audit entry records it (Task 8) without
   *  re-reading the invoice row. */
  invoiceNumber: string | null;
  contractIds: string[];
  pax8OrderId: string | null;
  // Executed contract_documents snapshot ids created for this accept (one per
  // contract block); empty when the quote embeds no contract blocks.
  contractDocumentIds: string[];
  /** #9303: the org's contracts that ALREADY existed (draft/active/paused) on
   *  the same cadence with an overlapping term as a contract this accept
   *  created. Activating both would bill the customer twice, so the on-behalf
   *  UI names them after the accept. Empty when there are none. */
  overlappingContracts: OverlappingExistingContract[];
  /** Set when an on-behalf accept claimed a DRAFT revision and so retired its
   *  parent, so the route can audit it exactly as `/send` does. */
  superseded?: QuoteSupersedeResult;
}

/**
 * #3205 W05. A device-set line whose group or site was deleted carries a
 * stamped NAME and a NULL id. Accepting it would either fail deep inside
 * contract creation (group) or silently build an ORG-WIDE contract line from a
 * site-scoped quote (site). Refuse the whole accept here — before the hash,
 * before provider.capture, before any insert — so nothing is written.
 *
 * Aborting the WHOLE accept (not just the line) is right: the customer is
 * signing one document at one total, and dropping a line would change the price
 * they agreed to.
 *
 * The message is customer-safe: the accept path is unauthenticated and the
 * error reaches the person clicking Accept. The refusal is logged here with
 * ids only (never names) so the operator can find the line; `meta` carries the
 * detail for in-process callers and is not serialized to the customer.
 */
const QUOTE_LINE_REFERENCE_DELETED_MESSAGE =
  'This quote can no longer be accepted: one of the device sets it prices no longer exists. Please contact your provider for an updated quote.';

/** The subset of a quote_lines row this guard reads. The two ids are mutable
 *  here because the FOR SHARE re-read above nulls one that did not come back —
 *  "the row is not ours / is gone" and "the FK already nulled it" are the same
 *  state and must be reported the same way. */
interface AcceptableQuoteLine {
  id: string;
  contractLineType: string | null;
  deviceGroupId: string | null;
  deviceGroupName: string | null;
  siteId: string | null;
  siteName: string | null;
}

export function assertQuoteLinesAcceptable(lines: readonly AcceptableQuoteLine[]): void {
  for (const l of lines) {
    if (!l.contractLineType) continue;
    if (l.deviceGroupName !== null && l.deviceGroupId === null) {
      console.warn('[quotes] accept refused: line %s references a deleted device group', l.id);
      throw new QuoteServiceError(
        QUOTE_LINE_REFERENCE_DELETED_MESSAGE,
        409,
        'QUOTE_LINE_REFERENCE_DELETED',
        { quoteLineId: l.id, reference: 'device_group', name: l.deviceGroupName },
      );
    }
    if (isQuoteLineSiteDeleted(l)) {
      console.warn('[quotes] accept refused: line %s references a deleted site', l.id);
      throw new QuoteServiceError(
        QUOTE_LINE_REFERENCE_DELETED_MESSAGE,
        409,
        'QUOTE_LINE_REFERENCE_DELETED',
        { quoteLineId: l.id, reference: 'site', name: l.siteName ?? undefined },
      );
    }
  }
}

/**
 * Shared accept pipeline for both the portal and public paths. The CALLER is
 * responsible for establishing the DB access context: portal handlers run under
 * org scope; the public route wraps this in
 * runOutsideDbContext(withSystemDbAccessContext(...)) because it's unauthenticated.
 *
 * Pipeline: lock quote row → guard status → compute content hash →
 * provider.capture → insert quote_acceptances → convert ONE-TIME lines to a
 * draft invoice via invoiceMath → status→converted.
 *
 * The caller's context wraps this in ONE Postgres transaction, so the whole
 * accept is atomic. The opening SELECT ... FOR UPDATE serializes concurrent
 * accepts of the same quote (double-submit / two tabs): the second transaction
 * blocks on the row lock, then re-reads status='converted' and 409s — preventing
 * duplicate acceptances + duplicate draft invoices. Revoking the public token's
 * jti is left to the caller, post-commit (so a rolled-back accept never revokes).
 */
export async function acceptQuote(
  params: AcceptQuoteParams
): Promise<AcceptQuoteResult> {
  // FOR UPDATE: serialize concurrent accepts on the same quote (we're already in
  // the caller's transaction). Without the row lock two READ COMMITTED accepts
  // both pass the status guard and each create an invoice (atom-1/C2).
  if (params.orgIds && params.orgIds.length === 0) throw new QuoteServiceError('Quote not found', 404, 'QUOTE_NOT_FOUND');
  const quoteMatch = params.orgIds
    ? and(eq(quotes.id, params.quoteId), inArray(quotes.orgId, [...params.orgIds]))
    : eq(quotes.id, params.quoteId);
  const [quote] = await db.select().from(quotes).where(quoteMatch).for('update').limit(1);
  if (!quote) throw new QuoteServiceError('Quote not found', 404, 'QUOTE_NOT_FOUND');
  // Durable single-use backstop (#2875, wave-3 schema 2026-08-06-c): a
  // token-based response whose jti was already consumed on this row is a
  // replay — even when the Redis revocation marker was lost (flush/failover/
  // TTL). Checked BEFORE the status guard and with a 401 (not 409) so a
  // replayed link fails exactly like the Redis resolve() gate does.
  if (
    params.acceptanceTokenJti
    && quote.publicResponseConsumedAt != null
    && quote.publicResponseJti === params.acceptanceTokenJti
  ) {
    throw new QuoteServiceError('This link is invalid or has expired', 401, 'RESPONSE_CONSUMED');
  }
  // Forward-compat guard for the wave-3 v1 model (response jti persisted at
  // send with public_token_version=1): a version-1 row may only ever be
  // consumed by the exact jti it was issued with — a different signed token
  // must never claim or rewrite the stored response jti. Inert for today's
  // version-0 rows.
  if (
    params.acceptanceTokenJti
    && (quote.publicTokenVersion ?? 0) !== 0
    && quote.publicResponseJti !== params.acceptanceTokenJti
  ) {
    throw new QuoteServiceError('This link is invalid or has expired', 401, 'RESPONSE_CONSUMED');
  }
  // A replaced quote is gone, not merely in a wrong state: 410 tells the
  // customer (and the portal) that this specific document is permanently
  // retired rather than temporarily unacceptable. Checked BEFORE the generic
  // status guard so a superseded quote never reports as a plain 409.
  // publicLinkRevokedAt remains a forward-compatibility guard for any future
  // standalone link revoke that does not also change the quote status.
  if (quote.status === 'superseded' || quote.publicLinkRevokedAt != null) {
    throw new QuoteServiceError('This quote has been replaced by a newer version', 410, 'QUOTE_SUPERSEDED');
  }
  const origin = params.origin ?? 'customer';
  // The on-behalf path may accept a DRAFT: the tech closed the deal before the
  // proposal ever went out, and making them send it first would email the
  // customer a live accept link for something already agreed. It is claimed to
  // 'sent' below — frozen and customer-bound, with no link minted.
  const acceptableStatuses = origin === 'on_behalf'
    ? ['draft', 'sent', 'viewed']
    : ['sent', 'viewed'];
  if (!acceptableStatuses.includes(quote.status)) {
    // 'expired' and 'declined' are terminal for this action and Revise is the
    // path forward — say so, rather than reporting a bare INVALID_STATE the
    // tech cannot act on. Everything else keeps the pre-existing code.
    if (origin === 'on_behalf' && (quote.status === 'expired' || quote.status === 'declined')) {
      throw new QuoteServiceError(
        `This quote is ${quote.status} and can no longer be accepted — use Revise to issue a new version.`,
        409, 'QUOTE_NOT_ACCEPTABLE',
      );
    }
    throw new QuoteServiceError(`Cannot accept a quote in status ${quote.status}`, 409, 'INVALID_STATE');
  }
  // Read-time expiry guard (Phase 3): a quote past its expiry_date can't be accepted
  // even if the sweep hasn't flipped it to 'expired' yet — closes the gap between
  // expiry and the next sweep tick. Shares the date-only definition with the sweep.
  if (isQuoteExpired(quote.expiryDate)) {
    throw new QuoteServiceError('This quote has expired and can no longer be accepted', 410, 'QUOTE_EXPIRED');
  }

  // Accept date, resolved ONCE so the draft claim below, the acceptance
  // timestamps, the Phase-4 contract start date, the {{dates.effective}} auto
  // variable, and the executed-document snapshot all agree. Date-only UTC for
  // the contract/variable use.
  const now = new Date();
  const effectiveDate = now.toISOString().slice(0, 10);

  // Content reads. The quote row has been held FOR UPDATE since the top and
  // every draft edit path takes that same lock, so no concurrent edit can land
  // between these reads and the claim below; the claim itself writes only the
  // quotes row. That is what lets the send-time gates below inspect the real
  // blocks and lines BEFORE anything is written.
  const blocks = await db
    .select()
    .from(quoteBlocks)
    .where(eq(quoteBlocks.quoteId, quote.id))
    .orderBy(quoteBlocks.sortOrder);
  const lines = await db
    .select()
    .from(quoteLines)
    .where(eq(quoteLines.quoteId, quote.id))
    .orderBy(quoteLines.sortOrder);

  // Empty-quote gate (#9963), for EVERY status and origin, before anything is
  // written: an item-less quote used to convert into a $0 draft invoice. A
  // draft refuses through the shared send gate's wording; a quote that already
  // went out empty (sent before the send gate existed) cannot be edited, so the
  // copy names the way forward for whoever is looking at it.
  if (!lines.some((l) => l.customerVisible)) {
    if (quote.status === 'draft') assertQuoteHasCustomerVisibleLine(lines, 'accept');
    throw new QuoteServiceError(
      origin === 'on_behalf'
        ? 'This quote has no items, so there is nothing to accept — use Revise to issue a version with items.'
        : 'This quote has no items to accept. Please contact your provider for an updated quote.',
      422,
      'QUOTE_EMPTY',
    );
  }

  // Draft claim (spec §5). Inside the caller's transaction, so a later failure
  // rolls the claim back with everything else.
  let supersededByClaim: QuoteSupersedeResult | undefined;
  if (origin === 'on_behalf' && quote.status === 'draft') {
    // This path claims the draft to 'sent' with sendQuote's own helper, so it
    // owes sendQuote's own send-time gates — and they run BEFORE the claim so a
    // refusal writes nothing. Without them an on-behalf accept could execute a
    // contract document whose declared variables are unresolved (the renderer
    // substitutes '' and reports an "unreachable" Sentry capture), or convert a
    // quote whose deposit terms became unsatisfiable while it was drafted.
    //
    // Tax snapshot moment first (#7507), exactly as sendQuote does: this claim
    // is when the draft becomes customer-bound, so the deposit gate, the content
    // hash and the issued invoice must all use the rate current NOW. The row is
    // already held FOR UPDATE; overlay the refreshed row onto the in-memory one.
    if (await syncDraftQuoteTaxRate(quote.id)) {
      const [refreshed] = await db.select().from(quotes).where(eq(quotes.id, quote.id)).limit(1);
      Object.assign(quote, refreshed);
    }
    assertQuoteSendGates(quote, blocks, lines as QuoteLineForMath[], params.contractRenderData ?? [], 'accept');
    // Same helper, same lock order as sendQuote. On a revision the parent is
    // retired, so a customer still holding the PARENT's link cannot accept it
    // after the tech accepted the child.
    const parentToSupersede = await resolveParentToSupersede(quote, 'accepted');
    // No acceptTokenColumns: nothing the customer could act on is minted.
    const claim = await claimQuoteSent(quote, { now, parentToSupersede });
    supersededByClaim = claim.superseded;
    // The in-memory row predates the freeze; overlay the committed values so
    // the content hash, the contract variables and the issued invoice all see
    // the same customer/seller identity a later re-read would.
    Object.assign(quote, {
      status: 'sent',
      quoteNumber: claim.quoteNumber,
      issueDate: claim.issueDate,
      billToName: claim.billToName,
      billToAddress: claim.billToAddress,
      billToTaxId: claim.billToTaxId,
      sellerSnapshot: claim.sellerSnapshot,
      presentationSnapshot: claim.presentationSnapshot,
      documentLocale: claim.documentLocale,
      termsAndConditions: claim.termsAndConditions,
      terms: claim.terms,
    });
  }

  // Contract legal snapshot (Task 15): a quote that embeds contract blocks must
  // carry its pre-fetched render data. Guard BEFORE computing the hash / recording
  // anything so a missing snapshot aborts the accept with nothing written. The
  // contract parts (version sha + resolved variables) fold into the content hash,
  // so a later template republish or manual-variable edit invalidates the signature.
  assertContractRenderDataComplete(blocks, params.contractRenderData);

  // #3205 W05 decision 10. The stamps tell us what the line REFERENCES; these
  // reads tell us the rows still exist, and FOR SHARE keeps them existing until
  // COMMIT. Both predicates are org-scoped, so a forged id from another tenant
  // simply does not come back and is reported as deleted.
  //
  // FOR SHARE is the correct strength: acceptance does not modify these rows, it
  // only needs them to still exist. Its counterpart is deleteDeviceGroup's
  // FOR UPDATE (W02) — mutually exclusive, so a concurrent delete either WAITS
  // for this accept to commit and then finds the quote converted, or it WINS and
  // this lock request blocks until it commits, at which point the read below
  // comes back empty and the accept fails cleanly, before provider.capture().
  // Lock order is quote row (already held) → groups then sites, each by id
  // ascending. That deterministic order is strictly deeper than
  // deleteDeviceGroup's group-then-contract order and shares no cycle with it.
  const setLines = lines.filter((l) => l.contractLineType !== null);
  if (setLines.length > 0) {
    const groupIds = [...new Set(setLines.map((l) => l.deviceGroupId).filter((v): v is string => !!v))].sort();
    const siteIds = [...new Set(setLines.map((l) => l.siteId).filter((v): v is string => !!v))].sort();
    const liveGroups = groupIds.length === 0 ? [] : await db.select({ id: deviceGroups.id })
      .from(deviceGroups)
      .where(and(inArray(deviceGroups.id, groupIds), eq(deviceGroups.orgId, quote.orgId)))
      .orderBy(deviceGroups.id)
      .for('share');
    const liveSites = siteIds.length === 0 ? [] : await db.select({ id: sites.id })
      .from(sites)
      .where(and(inArray(sites.id, siteIds), eq(sites.orgId, quote.orgId)))
      .orderBy(sites.id)
      .for('share');
    const liveGroupIds = new Set(liveGroups.map((g) => g.id));
    const liveSiteIds = new Set(liveSites.map((s) => s.id));
    // Treat "the id is set but the row did not come back" exactly like the
    // stamped-orphan state below: deleted, or never ours.
    for (const l of setLines) {
      if (l.deviceGroupId && !liveGroupIds.has(l.deviceGroupId)) l.deviceGroupId = null;
      if (l.siteId && !liveSiteIds.has(l.siteId)) l.siteId = null;
    }
  }
  assertQuoteLinesAcceptable(lines);

  const contractRenderData = params.contractRenderData ?? [];
  // Partner row (language setting + invoice numbering), read ONCE: the render
  // locale below and the invoice issue fields further down must agree on it.
  const [partner] = await db
    .select({
      prefix: partners.invoiceNumberPrefix, termsDays: partners.invoiceTermsDays, settings: partners.settings,
      // Zone of the auto-issued invoice's issue day.
      timezone: partners.timezone,
      // #3205 W07: read alongside the other issue-time partner defaults so the
      // appendix stamp below costs no extra query.
      invoiceDeviceAppendix: partners.invoiceDeviceAppendix,
      // #8604: line itemization defaults, frozen below beside the appendix.
      invoiceLineGrouping: partners.invoiceLineGrouping, invoiceLineShowDate: partners.invoiceLineShowDate,
      invoiceLineShowNote: partners.invoiceLineShowNote, invoiceLineShowWorkedTime: partners.invoiceLineShowWorkedTime,
      // #6227: fallback for the invoice presentation stamp when the quote
      // carries no presentation snapshot (legacy pre-snapshot quotes).
      documentTheme: partners.documentTheme, documentPageSize: partners.documentPageSize,
      // #12097: region signal for a partner that never chose a page size.
      billingAddressCountry: partners.billingAddressCountry,
      // #6229: the quote org's payment-terms override rides on this read (NULL
      // = inherit the partner's), resolved below by resolveInvoiceTermsDays.
      // The join is pinned to the same partner, so a mismatched org can only
      // yield NULL (inherit), never another tenant's value.
      orgTermsDays: organizations.invoiceTermsDays,
      // #9778: client name for the auto-created contract's name.
      orgName: organizations.name,
    })
    .from(partners)
    .leftJoin(organizations, and(eq(organizations.id, quote.orgId), eq(organizations.partnerId, partners.id)))
    .where(eq(partners.id, quote.partnerId)).limit(1);
  // Render locale for the contract parts + executed PDF: the quote's send-time
  // snapshot (every non-draft quote carries one since 2026-09-01-b), falling
  // back to the PARTNER's language for an unstamped row — the same fallback the
  // portal/public render, the quote branding and the invoice stamp below use.
  // A bare 'en' fallback here would hash and PDF in English a document the
  // customer was shown in the partner's language. Legacy acceptances do not
  // depend on this: 2026-09-01-b stamped render_locale on every historical row,
  // so verification reads the persisted value (acceptanceRenderLocale).
  const renderLocale = quote.documentLocale ?? resolvePartnerDocumentLocale(partner);
  const contractParts = buildContractHashParts(blocks, contractRenderData, quote, effectiveDate, renderLocale);

  const quoteSha256 = computeQuoteSha256(quote as any, blocks as any, lines as any, contractParts, 2);
  // The on-behalf path builds the capture result directly rather than routing
  // through getAcceptanceProvider(). The provider abstraction represents HOW
  // THE CUSTOMER SIGNED; an MSP-recorded acceptance is not a signature, and
  // labelling it 'typed-signature' would put a claim the customer never made
  // into the permanent record.
  let captured: { signerName: string; signerEmail: string | null; method: string };
  if (origin === 'on_behalf') {
    // The route schema validates this too, but it must not be the ONLY guard:
    // the acceptance row is a permanent legal record and a blank signer names
    // nobody as having agreed. TypedSignatureProvider refuses exactly this on
    // the customer path, so the direct capture cannot be laxer. A
    // QuoteServiceError (not the provider's bare Error) so the route reports a
    // 400 rather than a 500. Inside the transaction, so a draft claimed just
    // above rolls back with it and stays a draft.
    const signerName = params.signerName.trim();
    if (!signerName) {
      throw new QuoteServiceError(
        'A signer name is required to record an acceptance', 400, 'INVALID_SIGNER_NAME',
      );
    }
    const signerEmail = params.signerEmail?.trim();
    captured = {
      signerName,
      signerEmail: signerEmail && signerEmail.length > 0 ? signerEmail : null,
      method: params.method ?? 'other',
    };
  } else {
    captured = await getAcceptanceProvider().capture({
      quoteId: quote.id,
      signerName: params.signerName,
      signerEmail: params.signerEmail,
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
      acceptanceTokenJti: params.acceptanceTokenJti,
    });
  }

  // 1. Record the acceptance.
  const acceptanceValues = {
    quoteId: quote.id,
    orgId: quote.orgId,
    signerName: captured.signerName,
    signerEmail: captured.signerEmail,
    // Defense-in-depth: routes already resolve a single validated client IP,
    // but ip_address is varchar(64) — clamp so a stray long value can never
    // overflow and roll back the whole accept (C1). On the on-behalf path
    // this is the TECH's IP and user agent, not the customer's.
    ipAddress: params.ipAddress ? params.ipAddress.slice(0, 64) : null,
    userAgent: params.userAgent ?? null,
    quoteSha256,
    hashVersion: 2,
    acceptanceTokenJti: params.acceptanceTokenJti ?? null,
    renderLocale,
    origin,
    method: captured.method,
    reference: origin === 'on_behalf' ? (params.reference ?? null) : null,
    recordedByUserId: origin === 'on_behalf' ? (params.actorUserId ?? null) : null,
  };
  const [acceptance] = await db
    .insert(quoteAcceptances)
    .values(acceptanceValues)
    .returning({ id: quoteAcceptances.id, signedAt: quoteAcceptances.signedAt });

  // #8865 W1b: the signer-evidence snapshot every executed contract document
  // carries, so it outlives the quote. Built from the SAME values just
  // inserted, with signed_at taken from the DB default as returned — exactly
  // what the 2026-12-31-210000 back-fill copied onto legacy rows.
  const signedAgreementEvidence: SignedAgreementEvidence = {
    signerName: acceptanceValues.signerName,
    signerEmail: acceptanceValues.signerEmail,
    signedAt: acceptance!.signedAt,
    signerIp: acceptanceValues.ipAddress,
    signerUserAgent: acceptanceValues.userAgent,
    acceptanceOrigin: origin,
    acceptanceMethod: acceptanceValues.method,
    acceptanceReference: acceptanceValues.reference,
    recordedByUserId: acceptanceValues.recordedByUserId,
    contentSha256: acceptanceValues.quoteSha256,
    contentHashVersion: acceptanceValues.hashVersion,
    acceptanceRenderLocale: acceptanceValues.renderLocale,
  };

  // 2. Convert ONE-TIME lines to a draft invoice (Phase 2: recurring lines deferred to the Phase 4 Contract).
  //    document_locale is NOT copied onto the draft here: it is an issue-time
  //    snapshot, stamped below when the invoice auto-issues (one-time lines) or
  //    by issueInvoice when it issues later (#3777).
  const oneTime = lines.filter((l) => l.recurrence === 'one_time' && l.customerVisible);
  const [invoice] = await db
    .insert(invoices)
    .values({
      partnerId: quote.partnerId,
      orgId: quote.orgId,
      siteId: quote.siteId ?? null,
      status: 'draft',
      currencyCode: quote.currencyCode,
      taxRate: quote.taxRate ?? null,
      createdBy: params.actorUserId ?? null,
      notes: quote.quoteNumber ? `Converted from quote ${quote.quoteNumber}` : 'Converted from quote',
    })
    .returning();

  const totalsLines: { lineTotal: string; taxable: boolean; customerVisible: boolean }[] = [];
  for (let i = 0; i < oneTime.length; i++) {
    const l = oneTime[i]!;
    const lineTotal = computeLineTotal(l.quantity, l.unitPrice, quote.currencyCode);
    await db.insert(invoiceLines).values({
      invoiceId: invoice!.id,
      orgId: quote.orgId,
      sourceType: 'manual',
      sourceId: null,
      catalogItemId: l.catalogItemId ?? null,
      parentLineId: null,
      ticketId: null,
      // Carry BOTH label fields from the quote line (#3319). invoice_lines.name
      // is the title and `description` the sub-line blurb (migration
      // 2026-07-03-quote-invoice-line-name); renderers read `name ?? description`.
      // Dropping `name` here made every converted invoice look like a legacy
      // line, so an accepted "Onboarding & network setup" line showed only its
      // blurb on the invoice and PDF.
      //
      // Blank-normalized, not just null-coalesced: the renderers key the blurb
      // off `name` being truthy, so a name of '' would render the title as '—'
      // AND suppress the description — losing BOTH labels. '' is reachable
      // because the line validators allow an empty string. Storing NULL makes
      // such a line a well-formed legacy line instead.
      name: l.name?.trim() || null,
      description: l.description,
      quantity: l.quantity,
      unitPrice: l.unitPrice,
      // Per-unit cost snapshot for margin reporting (#9221). The quote line's
      // unit_cost is stored in the quote currency, which is the invoice
      // currency here; snapshotCost keeps it only when exact at the currency's
      // minor unit, else NULL (unknown cost — never coerced to zero). Internal
      // cost is not part of the acceptance hash (computeQuoteSha256 allowlists
      // its line fields), so this cannot move a recorded quote_sha256.
      costBasis: snapshotCost(l.unitCost, quote.currencyCode, quote.currencyCode),
      taxable: l.taxable,
      customerVisible: true,
      lineTotal,
      isUnapprovedTime: false,
      sortOrder: i,
    });
    totalsLines.push({ lineTotal, taxable: l.taxable, customerVisible: true });
  }
  const totals = computeInvoiceTotals(totalsLines, quote.taxRate ?? null, quote.currencyCode);

  // Auto-issue on accept (Phase 3): if the converted invoice has payable (one-time)
  // lines, ISSUE it now — allocate a gapless invoice number and flip to 'sent' — so
  // the customer can pay immediately via createInvoicePayLink (PAYABLE excludes
  // 'draft'). We deliberately KEEP the quote's snapshotted totals/taxRate (computed
  // above) rather than re-resolving org/partner tax like issueInvoice does: the
  // charge must equal the accepted quote. A degenerate recurring-only quote ($0, no
  // one-time lines) stays draft — there's nothing to collect. The counter upsert is
  // inlined (no runOutsideDbContext) to stay atomic inside the caller's accept
  // transaction; the quote row lock above already serializes concurrent accepts, so
  // there's no double-allocation.
  // Partial<$inferInsert> (not Record<string, unknown>) so a typo'd column or a
  // wrong value type (e.g. money-string vs number) is a compile error, not a silent
  // no-op on the update.
  const issueFields: Partial<typeof invoices.$inferInsert> = {
    subtotal: totals.subtotal,
    taxTotal: totals.taxTotal,
    total: totals.total,
    balance: totals.total,
    updatedAt: now,
  };
  if (oneTime.length > 0) {
    // Same rule as issueInvoice: day, due date and number year from the partner's calendar day.
    const issueDate = partnerCalendarDay(partner, now);
    const year = Number(issueDate.slice(0, 4));
    const counterRows = await db.execute(sql`
      INSERT INTO partner_invoice_sequences (partner_id, year, counter)
      VALUES (${quote.partnerId}, ${year}, 1)
      ON CONFLICT (partner_id, year)
      DO UPDATE SET counter = partner_invoice_sequences.counter + 1
      RETURNING counter
    `);
    const counter = Number((counterRows as unknown as Array<{ counter: number }>)[0]?.counter
      ?? (counterRows as unknown as { rows?: Array<{ counter: number }> }).rows?.[0]?.counter);
    if (!Number.isFinite(counter) || counter < 1) {
      throw new QuoteServiceError('Failed to allocate invoice number', 500, 'INVALID_STATE');
    }
    const dueDate = computeDueDate(issueDate, resolveInvoiceTermsDays(partner?.orgTermsDays, partner?.termsDays));
    issueFields.status = 'sent';
    issueFields.invoiceNumber = formatInvoiceNumber(partner?.prefix ?? 'INV', year, counter);
    issueFields.issueDate = issueDate;
    issueFields.dueDate = dueDate;
    issueFields.billToName = quote.billToName ?? null;
    issueFields.billToAddress = quote.billToAddress ?? null;
    issueFields.billToTaxId = quote.billToTaxId ?? null;
    issueFields.sellerSnapshot = quote.sellerSnapshot ?? null;
    // This IS the invoice's issue moment (it never goes through issueInvoice),
    // so stamp its render locale here (#3777). The accepted quote's own stamp
    // is the natural value — the same rule sellerSnapshot follows above — with
    // the partner's language only as a fallback for an unstamped quote. Same
    // expression as `renderLocale` above, so the executed contract and the
    // invoice it issues can never be rendered in two different languages.
    issueFields.documentLocale = renderLocale;
    // #3205 W07 decision 14a: this IS the invoice's issue moment (it never goes
    // through issueInvoice), so the appendix choice is frozen here too — the
    // same reason documentLocale is stamped on this line.
    issueFields.deviceAppendix = invoice!.deviceAppendix ?? partner?.invoiceDeviceAppendix ?? false;
    // #8604: same issue moment, same freeze for the line itemization.
    Object.assign(issueFields, stampInvoiceLineDetail(invoice!, partner));
    // #6227 presentation snapshot: this IS the issue moment, so freeze the
    // theme / page size here too — from the accepted quote's own send-time
    // presentationSnapshot (the proposal the customer signed), the same rule
    // sellerSnapshot and documentLocale follow, with the partner's current
    // values only as the fallback for a pre-snapshot quote. Same precedence
    // as quoteBranding, resolved through the invoice resolver.
    Object.assign(issueFields, stampedPresentation(
      quotePresentationAsInvoiceSource(quote.presentationSnapshot),
      partner,
    ));
    issueFields.termsAndConditions = quote.termsAndConditions ?? null;
    issueFields.terms = quote.terms ?? null;
    // Deposit terms travel from the signed quote onto the issued invoice.
    // depositAmount was validated < dueOnAcceptanceTotal by assertQuoteSendGates
    // — at send for a quote that was sent, and inline above (before the claim)
    // for a draft accepted on behalf — and the quote row has been locked since,
    // so it is safe to snapshot verbatim. Guard on a POSITIVE
    // amount, not just non-null: a $0.00 deposit is "no deposit" and must never
    // be snapshotted. (computeQuoteTotals now persists null for a zero deposit;
    // this is belt-and-suspenders against any legacy/foreign write that stored "0.00".)
    if (quote.depositType !== 'none' && Number(quote.depositAmount) > 0) {
      issueFields.depositDue = quote.depositAmount;
    }
  }
  await db.update(invoices).set(issueFields).where(eq(invoices.id, invoice!.id));
  if (oneTime.length > 0) {
    await planAutopayForInvoice(db, invoice!.id);
    // As in issueInvoice: owed with the issue, the job after the commit is only a nudge.
    await oweInvoicePush(db, invoice!.id, quote.partnerId);
  }

  // 3. Transition the quote to converted.
  await db
    .update(quotes)
    .set({
      status: 'converted',
      acceptedAt: now,
      convertedAt: now,
      convertedInvoiceId: invoice!.id,
      updatedAt: now,
      // Durable response-capability consumption (#2875): for a token-based
      // (public) accept, claim + consume the response jti in the SAME
      // transaction as the status change. Redis stays the hot-path revocation
      // check; these columns are the durable authority a Redis flush cannot
      // erase. Portal accepts carry no token and leave them NULL — the quote
      // status machine already blocks any later public response.
      ...(params.acceptanceTokenJti
        ? {
            publicResponseJti: params.acceptanceTokenJti,
            publicResponseConsumedAt: now,
            publicResponseOutcome: 'accepted',
          }
        : {}),
    })
    .where(eq(quotes.id, quote.id));

  // Note: the public token's jti is revoked by the CALLER after the transaction
  // commits (atom-2) — revoking here would fire even if the txn later rolled back.

  // Phase 4: recurring (monthly/annual) lines -> draft Contracts, grouped by
  // cadence. Runs inside this same system-scope accept transaction, so a failure
  // rolls back the whole accept. accept's SELECT ... FOR UPDATE convert guard
  // already makes this at-most-once. Quotes carry currency/terms snapshotted at
  // send, so the contract inherits the accepted terms. (No document_locale:
  // contracts have no locale column — their documents resolve it at render.)
  const startDate = effectiveDate; // accept date, date-only UTC (shared with the snapshot)
  const contractSpecs = buildContractSpecsFromQuote(
    {
      quoteId: quote.id,
      orgId: quote.orgId,
      partnerId: quote.partnerId,
      quoteNumber: quote.quoteNumber ?? quote.id,
      title: quote.title ?? null,
      orgName: partner?.orgName ?? null,
      currencyCode: quote.currencyCode,
      terms: quote.terms ?? null,
    },
    lines.map((l) => ({
      sourceQuoteLineId: l.id,
      recurrence: l.recurrence,
      customerVisible: l.customerVisible,
      name: l.name ?? null,
      description: l.description,
      unitPrice: l.unitPrice,
      quantity: l.quantity,
      taxable: l.taxable,
      catalogItemId: l.catalogItemId ?? null,
      termMonths: l.termMonths ?? null,
      // The SQL invariant admits only these four non-null values on quote
      // lines; the shared Postgres enum type is wider because contracts also
      // use its flat/manual members.
      contractLineType: l.contractLineType as QuoteLineForContract['contractLineType'],
      deviceRoles: l.deviceRoles as QuoteLineForContract['deviceRoles'],
      deviceGroupId: l.deviceGroupId,
      deviceGroupName: l.deviceGroupName,
      siteId: l.siteId,
      siteName: l.siteName,
      includedQuantity: l.includedQuantity,
      overageMode: l.overageMode,
      overageUnitPrice: l.overageUnitPrice,
    })),
    startDate,
    params.actorUserId ?? null,
  );

  // #9303: read the org's existing live contracts BEFORE creating the new ones,
  // so the on-behalf UI can say "this org already has a contract on the same
  // cadence" — the double-billing trap when a hand-built draft already exists.
  // A read only: the accept still creates its own draft(s) exactly as before.
  // Explicit org filter: this transaction runs in SYSTEM scope.
  const overlappingContracts = await findOverlappingExistingContracts(quote.orgId, contractSpecs);

  const contractIds: string[] = [];
  const contractLineLinks: Array<{ quoteLineId: string; contractLineId: string }> = [];
  for (const spec of contractSpecs) {
    const created = await createContractWithLinesDetailed(spec);
    contractIds.push(created.contract.id);
    for (const line of created.lines) {
      if (line.sourceQuoteLineId) {
        contractLineLinks.push({
          quoteLineId: line.sourceQuoteLineId,
          contractLineId: line.id,
        });
      }
    }
  }

  // Task 15: freeze each contract block into an executed contract_documents row.
  // Placed AFTER the Phase-4 loop (so contractIds exists to link the document to
  // the first billing contract) and BEFORE the final re-select. Same transaction:
  // a render/insert failure here rolls back the entire accept — an acceptance is
  // never recorded without its legal snapshot. effectiveDate matches the value
  // folded into quoteSha256's contract parts above.
  const contractDocumentIds = await createExecutedDocuments(
    quote,
    acceptance!.id,
    contractIds,
    contractRenderData,
    blocks,
    effectiveDate,
    renderLocale,
    signedAgreementEvidence,
  );

  // Phase 5: stage any Pax8-backed fulfillment in this exact transaction,
  // alongside the Phase 4 contracts it references. Nothing is sent to Pax8
  // here: customer acceptance records intent; a technician supplies the
  // provisioning details and explicitly submits it later.
  const pax8Staged = await stagePax8OrderFromQuote({
    quoteId: quote.id,
    orgId: quote.orgId,
    partnerId: quote.partnerId,
    contractIds,
    contractLineLinks,
    lines: lines.map((line) => ({
      id: line.id,
      catalogItemId: line.catalogItemId ?? null,
      quantity: line.quantity,
      recurrence: line.recurrence,
      customerVisible: line.customerVisible,
    })),
    actorUserId: params.actorUserId ?? null,
  });

  const [updated] = await db.select().from(quotes).where(eq(quotes.id, quote.id)).limit(1);
  // invoiceIssued mirrors the `oneTime.length > 0` branch above that flips the
  // invoice to status='sent' with a real number; a $0/no-one-time accept leaves
  // the invoice unissued. The caller emits lifecycle side effects post-commit.
  return {
    quote: updated!,
    acceptanceId: acceptance!.id,
    invoiceId: invoice!.id,
    invoiceIssued: oneTime.length > 0,
    invoiceNumber: issueFields.invoiceNumber ?? null,
    contractIds,
    pax8OrderId: pax8Staged.orderId,
    contractDocumentIds,
    overlappingContracts,
    superseded: supersededByClaim,
  };
}

/** The org's draft/active/paused contracts that bill on the same cadence over
 *  an overlapping term as any contract this accept is about to create (#9303).
 *  Empty when the quote has no recurring lines. */
async function findOverlappingExistingContracts(
  orgId: string,
  specs: ReadonlyArray<{ intervalMonths: number; startDate: string; endDate?: string | null }>,
): Promise<OverlappingExistingContract[]> {
  if (specs.length === 0) return [];
  const existing = await db.select({
    id: contracts.id, name: contracts.name, status: contracts.status,
    intervalMonths: contracts.intervalMonths, startDate: contracts.startDate, endDate: contracts.endDate,
  }).from(contracts)
    .where(and(eq(contracts.orgId, orgId), inArray(contracts.status, [...RELATED_CONTRACT_STATUSES])))
    .orderBy(contracts.createdAt, contracts.id);
  return existing
    .filter((c) => specs.some((spec) => contractsOverlapCadence(c, { ...spec, endDate: spec.endDate ?? null })))
    .map((c) => ({
      id: c.id, name: c.name, status: c.status as RelatedContractStatus, intervalMonths: c.intervalMonths,
    }));
}

/**
 * Fire-and-forget lifecycle side effects for an accept that issued an invoice:
 * the `invoice.issued` event, the async PDF render and the QuickBooks auto-push. MUST be called AFTER the
 * accept transaction commits — both are Redis/BullMQ ops, and emitting inside the
 * transaction would fire even on a later rollback (the same reason the public
 * token's jti revoke is deferred to the caller). No-op when no invoice was issued.
 * Mirrors the post-commit tail of invoiceService.issueInvoice so quote-originated
 * invoices land on the events bus and get a cached PDF like any other.
 */
export async function emitAcceptInvoiceIssued(
  res: { invoiceId: string; invoiceIssued: boolean; quote: QuoteRow },
  actorUserId: string | null,
): Promise<void> {
  if (!res.invoiceIssued) return;
  await emitInvoiceEvent({
    type: 'invoice.issued',
    invoiceId: res.invoiceId,
    orgId: res.quote.orgId,
    partnerId: res.quote.partnerId,
    actorUserId,
  });
  try {
    await enqueueInvoicePdfRender(res.invoiceId);
  } catch (err) {
    console.error('[quoteAccept] enqueueInvoicePdfRender failed (accept already committed)', `invoiceId=${res.invoiceId}`, err instanceof Error ? err.message : err);
    captureException(err instanceof Error ? err : new Error(String(err)));
  }
  // Accounting auto-push, as issueInvoice does (#7135): enqueued only when the
  // partner has an invoice-push-capable connection, carrying its id (Xero W01
  // producer gate). The worker applies the connected / pushMode gates.
  try {
    const conn = await resolveActiveConnectionFor(res.quote.partnerId, 'invoicePush');
    if (conn) await enqueueAccountingInvoicePush(res.invoiceId, res.quote.partnerId, conn.id);
  } catch (err) {
    console.error('[quoteAccept] enqueueAccountingInvoicePush failed (accept already committed)', `invoiceId=${res.invoiceId}`, err instanceof Error ? err.message : err);
    captureException(err instanceof Error ? err : new Error(String(err)));
  }
}

/**
 * Mint (or reproduce) the just-issued invoice's durable public view-and-pay
 * url — the accept response's replacement for the retired one-shot Stripe
 * `payUrl` (2026-08-21 spec §8: the browser lands on the durable page, which
 * offers payment; nothing lives only in one response). Post-commit,
 * best-effort: returns null rather than failing an accept the customer
 * already completed. Runs in its own system context.
 */
export async function resolveAcceptInvoiceUrl(
  res: { invoiceId: string; invoiceIssued: boolean },
): Promise<string | null> {
  if (!res.invoiceIssued) return null;
  try {
    return await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
      const [inv] = await db.select({
        id: invoices.id, dueDate: invoices.dueDate,
        publicLinkTokenHash: invoices.publicLinkTokenHash,
        publicLinkTokenCt: invoices.publicLinkTokenCt,
        publicLinkExpiresAt: invoices.publicLinkExpiresAt,
      }).from(invoices).where(eq(invoices.id, res.invoiceId)).limit(1);
      if (!inv) return null;
      const link = await getOrMintInvoiceLink(inv);
      return buildPublicInvoiceUrl(link.token);
    }));
  } catch (err) {
    console.error('[quoteAccept] public invoice link mint failed after accept', `invoiceId=${res.invoiceId}`, err instanceof Error ? err.message : err);
    captureException(err instanceof Error ? err : new Error(String(err)));
    return null;
  }
}

/**
 * Auto-email the just-issued invoice (with its public pay link) after an
 * accept — DEFAULT ON, gated by partners.auto_email_invoice_on_quote_accept.
 * This is what makes closing the confirmation tab harmless: the durable link
 * lands in the customer's inbox without the MSP doing anything.
 *
 * Recipients: the quote's recorded send recipients ∪ the org billing contact
 * (deliverInvoiceEmail's own fallback when the quote has none on record) —
 * KNOWN addresses only, never the unverified signer-entered email.
 *
 * Post-commit and best-effort like every other accept side effect: a failure
 * is logged + captured, never surfaced to the accepting customer. Runs in its
 * own system context (the accept transaction is already committed and closed).
 */
export async function autoEmailAcceptedInvoice(
  res: { invoiceId: string; invoiceIssued: boolean; quote: QuoteRow },
): Promise<void> {
  if (!res.invoiceIssued) return;
  try {
    await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
      const [partner] = await db.select({ auto: partners.autoEmailInvoiceOnQuoteAccept })
        .from(partners).where(eq(partners.id, res.quote.partnerId)).limit(1);
      // Same `!== false` shape as the settings read-back — default ON.
      if (partner?.auto === false) return;
      const recips = await db.select({ email: quoteRecipients.email })
        .from(quoteRecipients).where(eq(quoteRecipients.quoteId, res.quote.id));
      const to = Array.from(new Set(recips.map((r) => r.email.trim().toLowerCase()).filter(Boolean)));
      // Lazy import mirrors sendInvoiceEmail's own issueInvoice import — the
      // invoicePdf module pulls the whole email/PDF stack.
      const { sendInvoiceEmail } = await import('./invoicePdf');
      const result = await sendInvoiceEmail(
        res.invoiceId,
        { userId: null, partnerId: res.quote.partnerId, accessibleOrgIds: [res.quote.orgId] },
        to.length > 0 ? { to } : {},
      );
      if (!result.emailed) {
        console.warn('[quoteAccept] auto-email skipped', `invoiceId=${res.invoiceId}`, `reason=${result.reason}`);
      }
    }));
  } catch (err) {
    console.error('[quoteAccept] auto-email failed (accept already committed)', `invoiceId=${res.invoiceId}`, err instanceof Error ? err.message : err);
    captureException(err instanceof Error ? err : new Error(String(err)));
  }
}
