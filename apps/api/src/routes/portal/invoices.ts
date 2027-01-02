import { captureException } from '../../services/sentry';
import {invoicePaySchema,getBankAutopayOffer,startInvoiceBankSetup,collectAfterBankSetup} from '../../services/autopay/bankPayment';
import { getTrustedClientIpOrUndefined } from '../../services/clientIp';
import { getInvoiceAutopayOffer, prepareCardPayAndSave, cardSaveStripeFields, bindCardPayAndSave, withPaymentDescription } from '../../services/autopay/payAndSave';
import { paymentIntentDescription } from '../../services/autopay/paymentDescription';
import { assertNoActiveCollection, holdsClientMoney, readInFlightCollection } from '../../services/autopay/reservation';
import { releaseInvoiceConfirmation } from '../../services/autopay/confirmPayment';
import { getCustomerInvoiceAutopay } from '../../services/autopay/customerInvoiceStatus';
import { isAutopayEnabledForPartner } from '../../services/autopay/autopayGate';
import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '../../lib/validation';
import { and, desc, eq, getTableColumns, ne, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { invoices, invoiceStripePayments, partners, stripeConnectAccounts } from '../../db/schema';
import { listSchema, ticketParamSchema } from './schemas';
import {
  applyPortalCacheHeaders,
  buildWeakEtag,
  getPagination,
  isEtagFresh,
  portalFinancialMutationGuard,
} from './helpers';
import { getPortalInvoiceRowOr404, markViewed } from '../../services/invoiceService';
import { assembleCustomerInvoiceDocument, preloadCustomerDocumentBranding } from '../../services/customerDocument';
import { getInvoicePdf, loadInvoiceRenderPartnerContext, renderInvoicePdf } from '../../services/invoicePdf';
import { portalOrgDbAccessContext } from './portalDbContext';
import { portalBase } from '../../services/portalUrl';
import { safeContentDispositionFilename } from '../../utils/httpHeaders';
import { InvoiceServiceError } from '../../services/invoiceTypes';
import { getPartnerStripeClient, isPartnerOnlinePaymentAvailable, PartnerStripeError } from '../../services/partnerStripe';
import { assertNoHeldDbContextForStripe, HeldDbContextForStripeError, settleCheckoutSession } from '../../services/stripeSettle';
import { computeCheckoutCharge, ERROR_CODES } from '@breeze/shared';
import { mapStripeCheckoutError, CUSTOMER_SAFE_CURRENCY_UNSUPPORTED_MESSAGE } from '../../services/stripeCheckoutErrors';
import { expireUnreturnedCheckoutSession } from '../../services/unreturnedCheckoutSession';
import { BALANCE_NOT_REPRESENTABLE_MESSAGE, checkoutLinkResetKeyPart, checkoutSessionExpiry, checkCheckoutPublicationInTx } from '../../services/invoiceCheckout';
import {
  assertNoPendingRevocation,
  markSessionRevocationRequestedInTx,
  REVOCATION_PENDING_CODE,
} from '../../services/stripeSessionRevocation';

// The Checkout session id Stripe substitutes into success_url ({CHECKOUT_SESSION_ID}).
const settleSchema = z.object({ sessionId: z.string().trim().min(1).max(255) });

// Invoice statuses that may be paid online. Drafts/paid/void are excluded.
const PAYABLE = new Set(['sent', 'partially_paid', 'overdue']);
// One body for a missing, other-org and draft invoice on the read, PDF, pay and
// settle routes, so they never tell a portal user that an unissued invoice
// exists. /autopay-confirmation does not use it yet (#8254).
const INVOICE_NOT_FOUND_BODY = { error: 'Invoice not found', code: ERROR_CODES.NOT_FOUND };

/**
 * The customer-facing name of an invoice, which carries no title column: the
 * newest proposal converted into it, or into an invoice it was reissued from,
 * else its first customer-visible line. The reissues are followed as in
 * `reissuedFrom` (invoiceSource.ts), ten at most. All of it is read within the organization of the invoice.
 * Correlated on a hand-written `invoices.id` — in a join-free select Drizzle
 * renders an interpolated column as bare `"id"`, which inside the subselect
 * binds to the subquery's own table and makes every title NULL. Exported so
 * portalInvoiceTitle.integration.test.ts can run it against real Postgres.
 */
export const invoiceDerivedTitleSql = sql<string | null>`coalesce(
  (select q.title from quotes q where q.org_id = invoices.org_id
    and (q.converted_invoice_id = invoices.id or q.converted_invoice_id = any(array(
      with recursive replaced as (
        select p.id, p.replaces_invoice_id, 1 as hop from invoices p
          where p.id = invoices.replaces_invoice_id and p.org_id = invoices.org_id
        union all
        select p.id, p.replaces_invoice_id, r.hop + 1 from replaced r
          join invoices p on p.id = r.replaces_invoice_id and p.org_id = invoices.org_id
          where r.hop < 10
      )
      select replaced.id from replaced
    )))
    order by q.converted_invoice_id = invoices.id desc, q.created_at desc limit 1),
  (select il.name from invoice_lines il where il.invoice_id = invoices.id and il.customer_visible order by il.sort_order limit 1)
)`;

export const invoiceRoutes = new Hono();
invoiceRoutes.use('*', portalFinancialMutationGuard);

// GET /portal/invoices — this org's issued (status != 'draft') invoices.
// Drafts are MSP-internal and must never surface to the customer.
invoiceRoutes.get('/invoices', zValidator('query', listSchema), async (c) => {
  const auth = c.get('portalAuth');
  const query = c.req.valid('query');
  const { page, limit, offset } = getPagination(query);

  const conditions = and(eq(invoices.orgId, auth.user.orgId), ne(invoices.status, 'draft'));

  const countResult = await db.select({ count: sql<number>`count(*)` }).from(invoices).where(conditions);
  const total = Number(countResult[0]?.count ?? 0);

  const data = await db
    .select({
      id: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      status: invoices.status,
      currencyCode: invoices.currencyCode,
      issueDate: invoices.issueDate,
      dueDate: invoices.dueDate,
      total: invoices.total,
      amountPaid: invoices.amountPaid,
      balance: invoices.balance,
      depositDue: invoices.depositDue,
      // The customer-facing name (see invoiceDerivedTitleSql); NULL for a bare
      // invoice, where the portal falls back to the number.
      title: invoiceDerivedTitleSql,
    })
    .from(invoices)
    .where(conditions)
    .orderBy(desc(invoices.issueDate), desc(invoices.createdAt), desc(invoices.id))
    .limit(limit)
    .offset(offset);

  const payload = { data, pagination: { page, limit, total } };

  applyPortalCacheHeaders(c, {
    scope: 'private',
    browserMaxAgeSeconds: 15,
    staleWhileRevalidateSeconds: 90,
    vary: ['Authorization', 'Cookie'],
  });
  const etag = buildWeakEtag(payload);
  c.header('ETag', etag);
  if (isEtagFresh(c.req.header('if-none-match'), etag)) {
    return new Response(null, { status: 304, headers: c.res.headers });
  }
  return c.json(payload);
});

// GET /portal/invoices/:id — the customer view (visible lines only). The org
// guard lives in getPortalInvoiceRowOr404 (404, not 403, so we don't leak
// existence cross-tenant); the customer projection is the one assembler
// (customerDocument.ts, #9402). markViewed stamps the open.
//
// #9585: self-managed DB context (selfManagedDbContextRoutes.ts). The partner-axis
// reads below (branding, online-payment availability, the card and bank autopay
// offers) are invisible to the portal's org scope, and each opens a system context
// of its own. Under the middleware's request transaction every one of them took a
// SECOND pooled connection while the first sat idle in transaction; behind a
// pending ACCESS EXCLUSIVE lock (TRUNCATE, DDL) the two wait on each other. So the
// handler runs its org-scoped work in short org transactions of its own (exactly
// the middleware's scope: portalOrgDbAccessContext) and every system-context read
// with no transaction open:
//   1. org tx: authorize the row (RLS + the explicit org guard), refuse a draft;
//   2. no tx:  branding, availability and the autopay rollout flag, keyed on that row;
//   3. org tx: assemble, stamp the view, read in-flight and autopay status;
//   4. no tx:  the autopay offers, gated on the status read in 3 as before.
invoiceRoutes.get('/invoices/:id', zValidator('param', ticketParamSchema), async (c) => {
  const auth = c.get('portalAuth');
  const { id } = c.req.valid('param');
  const orgId = auth.user.orgId;

  const row = await inPortalOrgScope(orgId, () => readPortalInvoiceRow(id, orgId));
  if ('notFound' in row) return c.json(row.notFound.body, row.notFound.status);
  const invoice = row.invoice;

  // Branding (partner-axis, fail-soft) for the assembler, read before its transaction.
  const preloaded = await preloadCustomerDocumentBranding(invoice);

  // #7509: partner-axis read (invisible to this org scope) via the shared
  // resolver. On a lookup failure report "unavailable" — hiding a Pay button is
  // safer than showing one that 409s — and log it.
  let onlinePaymentAvailable = false;
  try {
    onlinePaymentAvailable = await isPartnerOnlinePaymentAvailable(invoice.partnerId);
  } catch (err) {
    console.error('[portal/invoices] online-payment availability lookup failed', { invoiceId: id, partnerId: invoice.partnerId, err });
  }

  // The partner's autopay rollout flag, which the autopay status read in step 3 needs
  // for an open schedule; under the org scope it would escape to a second connection.
  // A failure is held and surfaces inside that read, so it fails closed as before (R9).
  const autopayFlag = await runOutsideDbContext(() => withSystemDbAccessContext(() => isAutopayEnabledForPartner(db, invoice.partnerId)))
    .then((enabled) => ({ enabled }), (error: unknown) => ({ error }));
  const partnerAutopayEnabled = async (partnerId: string): Promise<boolean> => {
    if (partnerId !== invoice.partnerId) throw new Error(`autopay flag preloaded for ${invoice.partnerId}, asked for ${partnerId}`);
    if ('error' in autopayFlag) throw autopayFlag.error;
    return autopayFlag.enabled;
  };

  const { doc, collectionInProgress, customerAutopay, autopayKnown } = await inPortalOrgScope(orgId, async () => {
    // Header, customer-visible lines, branding and the document locale — the same
    // document the public link and the staff Preview render.
    const doc = await assembleCustomerInvoiceDocument(invoice, 'portal', { preloaded });

    // Best-effort view stamp — never fail the read if the stamp write hiccups.
    try {
      await markViewed(id, orgId);
    } catch (err) {
      console.error('[portal] markViewed failed', { invoiceId: id, orgId, err });
    }

    // #7824: surface an in-flight autopay collection so the Pay button can be
    // replaced by a "payment processing" state. Same reserving-state set the pay
    // route's 409 uses; advisory only (the pay route still refuses). A failed read
    // degrades to "nothing in flight" — the server refusal is the backstop.
    let collectionInProgress: { amount: string; actionRequired: boolean } | null = null;
    try {
      const inFlight = await readInFlightCollection(db, id);
      if (inFlight.inProgress) collectionInProgress = { amount: inFlight.amount, actionRequired: inFlight.actionRequired === true };
    } catch (err) {
      console.error('[portal/invoices] in-flight collection lookup failed', { invoiceId: id, err });
    }

    // D-4: how this invoice will be paid; an enrolled client is not offered setup again.
    // R9: when the status can't be read, enrollment is unknown, so fail closed: offer nothing
    // that saves a method (it could silently replace an enrolled client's).
    let customerAutopay: Awaited<ReturnType<typeof getCustomerInvoiceAutopay>> = { enrolled: false, status: null };
    let autopayKnown = true;
    try {
      customerAutopay = await getCustomerInvoiceAutopay(db, { invoiceId: id, orgId }, { partnerAutopayEnabled });
    } catch (err) {
      autopayKnown = false;
      console.error('[portal/invoices] autopay status lookup failed', { invoiceId: id, err });
      captureException(err, undefined, { autopay_phase: 'invoice_status' });
    }
    return { doc, collectionInProgress, customerAutopay, autopayKnown };
  });

  // Both offers read partner-axis settings in system contexts of their own, keyed on
  // the authenticated org (getBankAutopayOffer re-filters the invoice by it too). No
  // transaction is open here; runOutsideDbContext only keeps getBankAutopayOffer's plain
  // withSystemDbAccessContext from silently inheriting an ambient org scope should this
  // handler ever run under one (it then takes the old second connection, not a 0-row read).
  const autopay = customerAutopay.enrolled || !autopayKnown ? null : await getInvoiceAutopayOffer(orgId, id);
  const bankAutopay = autopayKnown ? await runOutsideDbContext(() => getBankAutopayOffer(id, orgId)) : null;

  return c.json({
    invoice: doc.invoice,
    lines: doc.lines,
    onlinePaymentAvailable,
    collectionInProgress,
    autopayStatus: customerAutopay.status,
    autopayEnrolled: customerAutopay.enrolled,
    autopay,
    bankAutopay,
    // D14: theme + page size are the invoice's frozen presentation.
    branding: doc.branding,
    documentLocale: doc.documentLocale,
  });
});

/** Run `fn` in an org transaction of exactly the portal middleware's scope (#9585). */
function inPortalOrgScope<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
  return withDbAccessContext(portalOrgDbAccessContext(orgId), fn);
}

type PortalInvoiceRow = Awaited<ReturnType<typeof getPortalInvoiceRowOr404>>;

/**
 * The portal read of one invoice row: the org guard (getPortalInvoiceRowOr404, 404
 * not 403) and the draft refusal, both answered with the one not-found body. Run it
 * under the portal org scope.
 */
async function readPortalInvoiceRow(id: string, orgId: string): Promise<
  | { invoice: PortalInvoiceRow }
  | { notFound: { body: { error: string; code?: string }; status: InvoiceServiceError['status'] } }
> {
  let invoice: PortalInvoiceRow;
  try {
    invoice = await getPortalInvoiceRowOr404(id, orgId);
  } catch (err) {
    if (err instanceof InvoiceServiceError) {
      return { notFound: err.status === 404 ? { body: INVOICE_NOT_FOUND_BODY, status: 404 } : { body: { error: err.message }, status: err.status } };
    }
    throw err;
  }
  // Drafts are never customer-visible even though the row read is org-scoped.
  // Refused HERE, before the assembler (which would throw on a portal draft).
  if (invoice.status === 'draft') return { notFound: { body: INVOICE_NOT_FOUND_BODY, status: 404 } };
  return { invoice };
}

// POST /portal/invoices/:id/autopay-confirmation — the invoice page's way out of
// an off-session payment waiting on bank authentication (3DS): cancels that
// PaymentIntent and releases the reservation so the Pay button works. Self-managed
// DB context (selfManagedDbContextRoutes.ts): the Stripe cancel runs outside any
// transaction, and the service scopes every read to the portal user's org.
invoiceRoutes.post('/invoices/:id/autopay-confirmation', zValidator('param', ticketParamSchema), async (c) => {
  const auth = c.get('portalAuth');
  const { id } = c.req.valid('param');
  try {
    return c.json(await releaseInvoiceConfirmation({ invoiceId: id, orgId: auth.user.orgId }));
  } catch (err) {
    if (err instanceof InvoiceServiceError && err.status === 404) {
      // The service gives a missing, other-org and draft invoice one 404; answer
      // it with the body the other portal invoice routes use (#8254).
      return c.json({ error: 'Invoice not found', code: ERROR_CODES.NOT_FOUND }, 404);
    }
    if (err instanceof InvoiceServiceError && err.status < 500) return c.json({ error: err.message, code: err.code }, err.status);
    throw err;
  }
});

// GET /portal/invoices/:id/pdf — stream the stored PDF (render on demand if absent).
// #9585: self-managed DB context, like the detail read above. An on-demand render
// needs the partner row and online-payment availability, both invisible to the org
// scope: they are preloaded in a system context with no transaction open, keyed on
// the authorized row, and the render then runs in an org transaction of its own.
invoiceRoutes.get('/invoices/:id/pdf', zValidator('param', ticketParamSchema), async (c) => {
  const auth = c.get('portalAuth');
  const { id } = c.req.valid('param');
  const orgId = auth.user.orgId;

  // Org-guard via the service (404 cross-tenant) and the draft refusal, then the stored artifact.
  const stored = await inPortalOrgScope(orgId, async () => {
    const row = await readPortalInvoiceRow(id, orgId);
    return 'notFound' in row ? row : { invoice: row.invoice, pdf: await getInvoicePdf(id) };
  });
  if ('notFound' in stored) return c.json(stored.notFound.body, stored.notFound.status);
  const { invoice } = stored;

  let pdf = stored.pdf;
  if (!pdf) {
    const partnerContext = await loadInvoiceRenderPartnerContext(invoice.partnerId);
    pdf = await inPortalOrgScope(orgId, async () => {
      await renderInvoicePdf(id, { partnerContext });
      return getInvoicePdf(id);
    });
  }
  if (!pdf) return c.json({ error: 'Failed to generate invoice PDF' }, 500);

  // invoice_number is partner-controlled (invoice_number_prefix); sanitize it
  // before embedding in the Content-Disposition header to block CRLF injection.
  const filename = safeContentDispositionFilename(`${invoice.invoiceNumber || `invoice-${invoice.id}`}.pdf`);
  return new Response(new Uint8Array(pdf), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': String(pdf.length),
    },
  });
});

// POST /portal/invoices/:id/pay — open a Stripe Checkout session on the partner's
// OWN Stripe account using their stored API key (no Connect).
//
// #1448 — this route opts out of the auth middleware's auto request-transaction
// (see selfManagedDbContextRoutes.ts), so there is NO ambient DB context here.
// Each DB step opens its own short `withSystemDbAccessContext` and the slow
// Stripe HTTP call runs OUTSIDE any transaction, so a pooled connection is never
// held idle across the network round-trip (#1105 class). Tenant isolation does
// not rely on RLS scope: the invoice SELECT is explicitly filtered to the
// authenticated `auth.user.orgId`, and the mapping INSERT runs inside a context
// so it isn't a contextless 0-row no-op (#1375).
invoiceRoutes.post('/invoices/:id/pay', zValidator('param', ticketParamSchema), zValidator('json',invoicePaySchema), async (c) => {
  const auth = c.get('portalAuth');
  const body=c.req.valid('json');
  const { id } = c.req.valid('param');

  const [inv] = await withSystemDbAccessContext(() =>
    db.select({ ...getTableColumns(invoices), partnerName: partners.name }).from(invoices)
      .leftJoin(partners, eq(partners.id, invoices.partnerId))
      .where(and(eq(invoices.id, id), eq(invoices.orgId, auth.user.orgId), ne(invoices.status, 'draft')))
      .limit(1)
  );
  if (!inv) return c.json(INVOICE_NOT_FOUND_BODY, 404);
  if (!PAYABLE.has(inv.status)) return c.json({ error: 'Invoice is not payable', code: ERROR_CODES.CONFLICT }, 409);

  if('methodType' in body && body.methodType==='us_bank_account'){
    try{
      const result=body.phase==='setup'
        ? await startInvoiceBankSetup({invoiceId:inv.id,orgId:inv.orgId,terms:body,returnTo:'portal',
          ip:getTrustedClientIpOrUndefined(c)??null,userAgent:c.req.header('user-agent')??null})
        : await collectAfterBankSetup({invoiceId:inv.id,orgId:inv.orgId,setupSessionId:body.setupSessionId!});
      if ('outcome' in result && result.outcome !== 'created') return c.json({error:'Payment has not started. Review the invoice payment status.',data:result,code:ERROR_CODES.CONFLICT},409);
      return c.json(result);
    }catch(error){if(error instanceof InvoiceServiceError)return c.json({error:error.message,code:error.code},error.status);throw error;}
  }
  // Producer gate — twin of createInvoicePayLink's. A session minted
  // while a revocation is in flight would not be covered by that revocation, so
  // the customer is asked to retry rather than handed a link nobody can kill.
  // Elects its own system scope — never wrap it in a bare context here (#5611).
  try {
    await withSystemDbAccessContext(async () => {
      await assertNoActiveCollection(db, inv.id);
      // Twin of createInvoicePayLink's guard: no card Pay while captured money is unapplied (B1-2).
      if (await holdsClientMoney(db, inv.id)) {
        throw new InvoiceServiceError('A payment for this invoice was received and is being reviewed', 409, 'COLLECTION_IN_PROGRESS');
      }
    });
    await assertNoPendingRevocation(inv.id);
  } catch (err) {
    if (err instanceof InvoiceServiceError && (err.code === REVOCATION_PENDING_CODE || err.code === 'COLLECTION_IN_PROGRESS')) {
      return c.json({ error: err.message, code: err.code }, 409);
    }
    throw err;
  }

  // Deposit-first: charge the deposit remaining while unmet, else the full
  // balance, in currency-aware minor units — zero-decimal currencies (JPY, KRW,
  // …) are NOT multiplied by 100. computeCheckoutCharge owns the whole rule,
  // shared with createInvoicePayLink — never reimplement it here.
  const charge = computeCheckoutCharge({
    depositDue: inv.depositDue, amountPaid: inv.amountPaid, balance: inv.balance,
  }, inv.currencyCode);
  // A legacy balance the currency cannot express (JPY '1000.50') has no correct
  // Checkout amount (#3803 item 8). Refused before any Stripe work.
  if (charge.kind === 'not_representable') {
    return c.json({ error: BALANCE_NOT_REPRESENTABLE_MESSAGE, code: 'BALANCE_NOT_REPRESENTABLE' }, 409);
  }
  if (charge.kind === 'nothing') return c.json({ error: 'Nothing to pay', code: ERROR_CODES.CONFLICT }, 409);
  const chargeNow = { amount: charge.amount, isDeposit: charge.isDeposit };
  const chargeMinor = charge.minor;
  const { expiresAt: providerExpiresAtEpoch, quantum: expiryQuantum } = checkoutSessionExpiry(inv.createdAt);
  let capture: Awaited<ReturnType<typeof prepareCardPayAndSave>>;
  try {
    capture = await prepareCardPayAndSave(inv.id, auth.user.orgId, {
      ...body, contactEmail: auth.user.email, ip: getTrustedClientIpOrUndefined(c) ?? null, userAgent: c.req.header('user-agent') ?? null,
    }, `inv_${inv.id}_${chargeMinor}_${chargeNow.isDeposit ? 'dep' : 'bal'}_e${expiryQuantum}`);
  } catch (err) {
    if (err instanceof InvoiceServiceError) {
      // Local compatibility translation until the shared autopay error mapper lands.
      if (('saveForAutopay' in body && body.saveForAutopay) && err.status === 404 && err.code === 'INVALID_STATE'
        && err.message === 'Automatic payments unavailable') {
        return c.json({ error: 'Automatic payments are not enabled', code: 'autopay_not_enabled' }, 404);
      }
      return c.json({ error: err.message, code: err.code }, err.status);
    }
    throw err;
  }

  // stripe_connect_accounts is a partner-axis table (reused by the #1610 API-key
  // model). This handler runs with NO ambient DB context (#1448 opt-out), and even
  // when it did it ran under the portal user's ORGANIZATION scope, where
  // breeze_has_partner_access is false — a bare read would be silently RLS-filtered
  // to 0 rows with no error (the #1375 class), making the pay route always 409. Read
  // the partner's key + build their client in a short system-scoped context (a no-op
  // nest if a context is somehow already active).
  let stripe: Awaited<ReturnType<typeof getPartnerStripeClient>>['stripe'];
  let stripeAccountId: string;
  try {
    ({ stripe, stripeAccountId } = await withSystemDbAccessContext(() =>
      getPartnerStripeClient(inv.partnerId)));
  } catch (err) {
    // "No key configured" is a benign 409 (partner hasn't set up online payment).
    // A decrypt/unreadable-key fault is a real 500 — don't lie "not available" when
    // the key is actually corrupt/misconfigured (it's already logged in the service).
    if (err instanceof PartnerStripeError && err.code === 'NO_STRIPE_KEY') {
      return c.json({ error: 'Online payment is not available', code: ERROR_CODES.CONFLICT }, 409);
    }
    if (err instanceof PartnerStripeError) {
      return c.json({ error: 'Could not initialize payment — please contact support' }, 500);
    }
    // Unexpected (non-PartnerStripeError) — e.g. a DB/context failure from the
    // wrapping read. Log it before rethrowing so it isn't an opaque 500.
    console.error('[portal/invoices] failed to initialize partner Stripe client', { partnerId: inv.partnerId, err });
    throw err;
  }

  // Customer-facing portal base URL (shared resolution — includes the portal
  // base path, so it is no longer hand-appended in the URLs below).
  const portalBaseUrl = portalBase();

  // Truly outside any DB context/transaction — no pooled connection is held
  // across this ~hundreds-of-ms round trip.

  assertNoHeldDbContextForStripe('portal.invoicePay');
  let session;
  try {
    session = await runOutsideDbContext(() => stripe.checkout.sessions.create({
    mode: 'payment',
    // Defence in depth: an explicit provider-side death clock, so an
    // unrevoked session cannot outlive the day even if every local control fails.
    expires_at: providerExpiresAtEpoch,
    // v1 is card-only. Restricting payment_method_types keeps the recorded
    // invoice_payments.method ('card') accurate and avoids enabling async/
    // delayed-settlement methods (which would land as 'unpaid' on completion).
    // CARD-ONLY IS ALSO A REVOCATION CONTRACT (#5611): `expireOneSession` in
    // services/stripeSessionRevocation.ts maps a `complete` + `unpaid` session
    // to `revoked` on the strength of this pin. Adding a delayed method here
    // requires changing that mapping first. Mirror: services/invoiceCheckout.ts.
    payment_method_types: ['card'],
    // FP-20: the PaymentIntent names the invoice and MSP, as autopay ones do.
    ...withPaymentDescription(cardSaveStripeFields(capture), paymentIntentDescription(inv.invoiceNumber, inv.partnerName)),
    line_items: [{
      price_data: {
        currency: inv.currencyCode.toLowerCase(),
        unit_amount: chargeMinor,
        product_data: {
          name: chargeNow.isDeposit
            ? `Deposit — Invoice ${inv.invoiceNumber ?? inv.id}`
            : `Invoice ${inv.invoiceNumber ?? inv.id}`,
        },
      },
      quantity: 1,
    }],
    // {CHECKOUT_SESSION_ID} is substituted by Stripe on redirect — the verify-on-return
    // handler reads it to settle server-side. Refund/dispute observation is
    // independent and uses the direct-account event poller.
    success_url: `${portalBaseUrl}/invoices/${inv.id}?paid=1&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${portalBaseUrl}/invoices/${inv.id}`,
    metadata: {
      ...(capture ? { autopay_setup_attempt_id: capture.id } : {}),
      invoice_id: inv.id,
      org_id: inv.orgId,
      partner_id: inv.partnerId,
      // Historically the full balance; now the amount actually charged in THIS
      // session (deposit or balance). Write-only — the settle path (stripeSettle.ts)
      // records what Stripe reports paid via session.amount_total, never this field.
      invoice_balance_cents: String(chargeMinor),
    },
  }, {
    // Dedupe double-click / retry: identical (invoice, charge-now amount, phase) reuses
    // the same Checkout session instead of creating a second pending mapping row. A
    // 50%-deposit invoice has the SAME chargeMinor for the deposit and the later
    // balance charge (different product name but equal amount), so the amount alone
    // can't disambiguate — the explicit dep/bal discriminator does.
    // `_e<quantum>`: `expires_at` is part of the request and Stripe
    // refuses an idempotent replay whose parameters moved, so the invoice-anchored bucket start
    // is folded into the key — see checkoutSessionExpiry().
    // `_pd`: the request carries a PaymentIntent description (see services/invoiceCheckout.ts).
    // `_r<reset>`: a Pay after a link reset gets a new page, not the ended one (checkoutLinkResetKeyPart).
    idempotencyKey: `inv_${inv.id}_${chargeMinor}_${chargeNow.isDeposit ? 'dep' : 'bal'}${capture ? `_save_${capture.id}` : ''}_e${expiryQuantum}_pd${checkoutLinkResetKeyPart(inv.publicLinkResetAt)}`,
  }));
  } catch (err) {
    // Customer-facing path (spec §10): a currency the partner's account cannot
    // present is logged for the partner's benefit and answered with the
    // customer-safe wording — never the account-setup detail. Everything else
    // propagates unchanged.
    const mapped = mapStripeCheckoutError(err, inv.currencyCode);
    if (mapped) {
      console.error('[portal/invoices] Stripe rejected currency', { invoiceId: inv.id, currency: inv.currencyCode, message: mapped.message });
      return c.json({ error: CUSTOMER_SAFE_CURRENCY_UNSUPPORTED_MESSAGE, code: 'STRIPE_CURRENCY_UNSUPPORTED' }, 409);
    }
    throw err;
  }

  // Fresh short context so the pending-mapping write isn't a contextless 0-row
  // no-op under forced-RLS breeze_app (#1375).
  let raced = false;
  let racedCollection = false;
  let racedBalance = false;
  let racedLinkReset = false;
  const mappingPersisted = await withSystemDbAccessContext(async () => {
    // racedLinkReset: a reset of the invoice's public link during the Stripe
    // call. The session id can be posted to the public return exchange, so it
    // must not outlive the reset any more than a public-link session may.
    ({ racedCollection, racedBalance, racedLinkReset } = await checkCheckoutPublicationInTx(db, inv, chargeMinor));
    const [currentConnection] = await db.select({ id: stripeConnectAccounts.id })
      .from(stripeConnectAccounts).where(and(
        eq(stripeConnectAccounts.partnerId, inv.partnerId),
        eq(stripeConnectAccounts.stripeAccountId, stripeAccountId),
        eq(stripeConnectAccounts.status, 'connected'),
      )).limit(1).for('share');
    if (!currentConnection) {
      return false;
    }
    // A transition may have recorded revocation intent while the Stripe
    // round-trip was in flight. Never refuse before the mapping is written — a
    // session on Stripe with no mapping row is an orphan no revocation can find,
    // strictly worse than the race being closed. Commit, then revoke and refuse.
    const [racedRevocation] = await db.select({ id: invoiceStripePayments.id })
      .from(invoiceStripePayments)
      .where(and(
        eq(invoiceStripePayments.invoiceId, inv.id),
        eq(invoiceStripePayments.stripeObjectType, 'checkout_session'),
        eq(invoiceStripePayments.revocationState, 'revocation_requested'),
      )).limit(1);
    raced = racedRevocation !== undefined || racedCollection || racedBalance || racedLinkReset;
    const [insertedMapping]=await db.insert(invoiceStripePayments).values({
      orgId: inv.orgId,
      invoiceId: inv.id,
      stripeAccountId,
      stripeObjectType: 'checkout_session',
      stripeObjectId: session.id,
      stripePaymentIntentId: typeof session.payment_intent === 'string' ? session.payment_intent : null,
      amount: chargeNow.amount,
      currency: inv.currencyCode,
      status: 'pending',
      providerExpiresAt: session.expires_at
        ? new Date(session.expires_at * 1000)
        : new Date(providerExpiresAtEpoch * 1000),
    }).onConflictDoNothing({target:invoiceStripePayments.stripeObjectId}).returning({invoiceId:invoiceStripePayments.invoiceId});
    if(!insertedMapping){
      const [existingMapping]=await db.select().from(invoiceStripePayments).where(eq(invoiceStripePayments.stripeObjectId,session.id)).limit(1);
      if(!existingMapping||existingMapping.invoiceId!==inv.id||existingMapping.stripeAccountId!==stripeAccountId)
        throw new InvoiceServiceError('Checkout session belongs to a different invoice',409,'INVALID_STATE');
    }
    if (raced) {
      // Intent on THIS transaction handle — escaping to re-take the invoice row
      // FOR UPDATE would self-deadlock against the FOR KEY SHARE the INSERT above
      // holds. The sweep expires it within 60s.
      await markSessionRevocationRequestedInTx(session.id, 'raced_revocation', null, db);
    }
    return true;
  });
  if (racedCollection) return c.json({ error: 'A payment is already processing', code: 'COLLECTION_IN_PROGRESS' }, 409);
  if (raced) {
    return c.json({
      error: 'A payment link for this invoice is still being revoked — try again in a moment.',
      code: REVOCATION_PENDING_CODE,
    }, 409);
  }
  if (!mappingPersisted) {
    // No mapping was written, so no revocation could ever find this session: expire it now.
    await expireUnreturnedCheckoutSession(stripe, session.id, 'portal/invoices');
    return c.json({
      error: 'Online payment setup changed — please refresh and try again.',
      code: 'STRIPE_NOT_CONNECTED',
    }, 409);
  }

  await bindCardPayAndSave(capture, session);
  return c.json({ url: session.url });
});

// POST /portal/invoices/:id/settle — verify-on-return: the customer just came back
// from Checkout (success_url carries &session_id={CHECKOUT_SESSION_ID}). Settle the
// payment server-side NOW for instant feedback. The API-key model has no inbound
// webhook, so the reconcile sweep is the eventual backstop — this is the fast path,
// and it is idempotent (safe to call twice / alongside the sweep).
invoiceRoutes.post('/invoices/:id/settle',
  zValidator('param', ticketParamSchema),
  zValidator('json', settleSchema),
  async (c) => {
    const auth = c.get('portalAuth');
    const { id } = c.req.valid('param');
    const { sessionId } = c.req.valid('json');

    // #7065 — this route owns its DB context (SELF_MANAGED_DB_CONTEXT_ROUTES):
    // the portal middleware opens no request transaction, so the ownership reads
    // below run in one short context and the settle (Stripe retrieve + capture)
    // runs with NO context held — it opens its own short transactions around the
    // Stripe call instead of pinning a pooled connection across it.
    //
    // System scope with explicit org filters, like POST /invoices/:id/pay: the
    // invoice must belong to this portal user's org (404, not 403, so we don't
    // leak existence cross-tenant), and the session must be one WE created for
    // THIS invoice in THIS org — which blocks a customer from passing a foreign
    // session_id to settle (and reveal) someone else's checkout.
    const owned = await withSystemDbAccessContext(async () => {
      const [inv] = await db.select({ id: invoices.id, partnerId: invoices.partnerId })
        .from(invoices)
        .where(and(eq(invoices.id, id), eq(invoices.orgId, auth.user.orgId), ne(invoices.status, 'draft')))
        .limit(1);
      if (!inv) return null;
      const [mapping] = await db.select({ id: invoiceStripePayments.id })
        .from(invoiceStripePayments)
        .where(and(
          eq(invoiceStripePayments.stripeObjectId, sessionId),
          eq(invoiceStripePayments.invoiceId, inv.id),
          eq(invoiceStripePayments.orgId, auth.user.orgId),
        ))
        .limit(1);
      return { inv, hasMapping: !!mapping };
    });
    if (!owned) return c.json(INVOICE_NOT_FOUND_BODY, 404);
    if (!owned.hasMapping) return c.json({ settled: false });
    const { inv } = owned;

    try {
      const result = await settleCheckoutSession(inv.partnerId, sessionId);
      return c.json(result);
    } catch (err) {
      // A held-context assertion means this route lost its SELF_MANAGED
      // registration — a programming error. Surface it (500 + Sentry via the
      // error handler), never as "processing" (#7065).
      if (err instanceof HeldDbContextForStripeError) throw err;
      // Never strand the customer on an error just because instant-settle hiccuped —
      // the sweep settles it within the minute. Log + report unsettled (200), so the
      // page can show "processing" rather than a failure.
      console.error('[portal] verify-on-return settle failed', { invoiceId: inv.id, sessionId, err });
      return c.json({ settled: false });
    }
  });
