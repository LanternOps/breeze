import { captureException } from '../services/sentry';
import {invoicePaySchema,getBankAutopayOffer,startInvoiceBankSetup,collectAfterBankSetup} from '../services/autopay/bankPayment';
import { getTrustedClientIpOrUndefined } from '../services/clientIp';
import { getInvoiceAutopayOffer } from '../services/autopay/payAndSave';
import { Hono } from 'hono';
import { z } from 'zod';
import { zValidator } from '../lib/validation';
import { eq, sql } from 'drizzle-orm';
import { computeChargeNow, computeCheckoutCharge, ERROR_CODES } from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { partners } from '../db/schema/orgs';
import { portalBranding } from '../db/schema/portal';
import { resolveDocumentBrand } from '../services/partnerDocumentBrand';
import { resolveInvoiceByLinkToken, getOrMintInvoiceLink, buildPublicInvoiceUrl } from '../services/invoiceLinkToken';
import { markViewed } from '../services/invoiceService';
import { assembleCustomerInvoiceDocument } from '../services/customerDocument';
import { getInvoicePdf, renderInvoicePdf } from '../services/invoicePdf';
import { createInvoicePayLink } from '../services/invoiceCheckout';
import { publicInvoiceCheckoutUrls } from '../services/quoteAcceptCheckout';
import { isPartnerOnlinePaymentAvailableOnCallerConnection } from '../services/partnerStripe';
import { CUSTOMER_SAFE_CURRENCY_UNSUPPORTED_MESSAGE } from '../services/stripeCheckoutErrors';
import { HeldDbContextForStripeError, settleCheckoutSession } from '../services/stripeSettle';
import { InvoiceServiceError } from '../services/invoiceTypes';
import { safeContentDispositionFilename } from '../utils/httpHeaders';
import { resolveInvoicePresentation } from '../services/invoicePresentation';
import { getRedis } from '../services/redis';
import { rateLimiter } from '../services/rate-limit';
import { resolveOrgLinkGate, PUBLIC_LINK_ORG_UNAVAILABLE } from '../services/publicLinkOrgGate';
import { readInFlightCollection } from '../services/autopay/reservation';
import { releaseInvoiceConfirmation } from '../services/autopay/confirmPayment';
import { getCustomerInvoiceAutopay } from '../services/autopay/customerInvoiceStatus';
import { checkoutReturnMayRevealLink, loadCheckoutReturn } from '../services/checkoutReturnExchange';
import { checkoutReturnFromBoundBrowser, prepareCheckoutReturnBinding } from '../services/checkoutReturnBinding';

/**
 * Unauthenticated, token-gated PUBLIC INVOICE surface — the customer's durable
 * no-login view-and-pay link (spec: docs/superpowers/specs/billing/
 * 2026-08-21-public-invoice-pay-link-design.md). Twin of quotesPublic.ts.
 *
 * SECURITY: this router has NO auth middleware, so every DB op runs through
 * runOutsideDbContext(() => withSystemDbAccessContext(...)). The bearer token
 * is the only authorization: the invoice is resolved BY token hash
 * (invoiceLinkToken.resolveInvoiceByLinkToken — expiry + non-draft enforced
 * there), and every subsequent read/write is scoped to the resolved row's
 * id/org_id. Mounted at /invoices/public BEFORE the auth-gated /invoices
 * router in index.ts (same ordering trick as /quotes/public).
 *
 * Responses carry no-store / no-referrer / noindex headers: the URL itself is
 * the capability, so it must never land in caches, referrer logs, or crawlers.
 */

const tokenParam = z.object({ token: z.string().min(20).max(128) });
const settleReturnSchema = z.object({ sessionId: z.string().trim().min(1).max(255) });

/** Invoice statuses that may be paid online — mirrors the portal PAYABLE set. */
const PAYABLE = new Set(['sent', 'partially_paid', 'overdue']);

function applyPublicLinkHeaders(c: { header: (k: string, v: string) => void }): void {
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Robots-Tag', 'noindex, nofollow, noarchive');
}

/**
 * Per-key limiter for the Stripe-backed mutations (the isolated per-IP bucket
 * in globalRateLimit caps the surface as a whole; this bounds a single
 * token/session being hammered from many IPs). Delegates to the MULTI-atomic
 * sliding-window rateLimiter — a hand-rolled INCR-then-EXPIRE here could
 * strand a TTL-less counter that 429s an invoice's Pay button forever. The
 * one policy difference: FAIL-OPEN on Redis outage (rateLimiter itself fails
 * closed) — /pay is idempotency-keyed and /settle-return is idempotent, so
 * availability wins over a strict cap.
 */
async function overPublicOpLimit(kind: string, key: string, limit: number, windowSeconds = 60): Promise<boolean> {
  const redis = getRedis();
  if (!redis) return false;
  try {
    const result = await rateLimiter(redis, `invoice-public:${kind}:${key}`, limit, windowSeconds);
    return !result.allowed;
  } catch {
    return false;
  }
}

const invalidLink = { error: 'This link is invalid or has expired' } as const;

type ResolvedInvoice = NonNullable<Awaited<ReturnType<typeof resolveInvoiceByLinkToken>>>;

/** Resolve the token inside a system context, or null. */
async function resolve(token: string): Promise<ResolvedInvoice | null> {
  return runOutsideDbContext(() => withSystemDbAccessContext(() => resolveInvoiceByLinkToken(token)));
}

/**
 * Org-lifecycle gate (Wave 4): this durable bearer link outlives an archive, so
 * every handler re-checks the CURRENT owning tenant with ONE system-context
 * read before serving or writing. `inv.orgId` is already the post-merge org, so
 * a merged-away invoice gates on its survivor. Reads gate too — an archived
 * tenant's invoice must read as gone, not as a payable document.
 */
async function orgLinkGone(inv: { orgId: string }): Promise<boolean> {
  return (await resolveOrgLinkGate(inv.orgId)).blocked;
}

export const invoicesPublicRoutes = new Hono();

// GET /:token — the customer view. One generic 401 for unknown/expired/draft
// (no existence leak). Void invoices resolve but render the no-amounts state.
invoicesPublicRoutes.get('/:token', zValidator('param', tokenParam), async (c) => {
  applyPublicLinkHeaders(c);
  const inv = await resolve(c.req.valid('param').token);
  if (!inv) return c.json(invalidLink, 401);
  if (await orgLinkGone(inv)) return c.json(PUBLIC_LINK_ORG_UNAVAILABLE, 410);

  const data = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    // Void: the calm no-amounts state — status + who to contact, nothing else.
    // It never reaches the customer-document assembler (no lines, no amounts).
    if (inv.status === 'void') {
      const [partner] = await db.select({
        name: partners.name, billingEmail: partners.billingEmail,
        documentTheme: partners.documentTheme, documentPageSize: partners.documentPageSize,
        billingAddressCountry: partners.billingAddressCountry,
        settings: partners.settings,
      }).from(partners).where(eq(partners.id, inv.partnerId)).limit(1);
      const [brand] = await db.select({ logoUrl: portalBranding.logoUrl, primaryColor: portalBranding.primaryColor })
        .from(portalBranding).where(eq(portalBranding.orgId, inv.orgId)).limit(1);
      return {
        invoice: {
          id: inv.id, invoiceNumber: inv.invoiceNumber, status: inv.status,
          replaced: inv.replacedByInvoiceId != null,
        },
        lines: [], chargeNow: null, payable: false,
        branding: brandingBlock(inv, partner, brand),
      };
    }

    // #9402: the one customer projection — customer-visible lines of THIS org's
    // invoice, #8604 toggles from the frozen columns, branding, document locale.
    // `resolve` already refused drafts, so 'public' never sees one.
    const doc = await assembleCustomerInvoiceDocument(inv, 'public');

    // "Link fetched" stamp — an email scanner can trigger this, so it is a
    // signal, not proof of human viewing. Best-effort; never fails the render.
    try { await markViewed(inv.id, inv.orgId); } catch (err) {
      console.error('[invoicesPublic] markViewed failed', { invoiceId: inv.id, err });
    }

    // The Checkout rule the Pay button mints with (#3803 item 8), so the amount
    // shown is the amount charged. A balance the currency cannot express gets no
    // Pay CTA (the mint refuses it) and is displayed exactly, never rounded.
    const depositInput = { depositDue: inv.depositDue, amountPaid: inv.amountPaid, balance: inv.balance };
    const checkoutCharge = computeCheckoutCharge(depositInput, inv.currencyCode);
    const chargeNow = checkoutCharge.kind === 'charge'
      ? { amount: checkoutCharge.amount, isDeposit: checkoutCharge.isDeposit }
      : computeChargeNow(depositInput);
    // #7824: advisory in-flight autopay state (the pay route's 409 is the gate).
    let collectionInProgress: { amount: string; actionRequired: boolean } | null = null;
    try {
      const inFlight = await readInFlightCollection(db, inv.id);
      if (inFlight.inProgress) collectionInProgress = { amount: inFlight.amount, actionRequired: inFlight.actionRequired === true };
    } catch (err) {
      console.error('[invoicesPublic] in-flight collection lookup failed', { invoiceId: inv.id, err });
    }
    // D-4: how this invoice will be paid. An enrolled client is told, and is not
    // offered automatic-payment setup again (the save-card offer is withheld).
    // R9: unknown enrollment fails closed: no offer that saves a method.
    let customerAutopay: Awaited<ReturnType<typeof getCustomerInvoiceAutopay>> = { enrolled: false, status: null };
    let autopayKnown = true;
    try {
      customerAutopay = await getCustomerInvoiceAutopay(db, { invoiceId: inv.id, orgId: inv.orgId });
    } catch (err) {
      autopayKnown = false;
      console.error('[invoicesPublic] autopay status lookup failed', { invoiceId: inv.id, err });
      captureException(err, undefined, { autopay_phase: 'invoice_status' });
    }
    return {
      invoice: { ...doc.invoice, paidAt: inv.paidAt },
      collectionInProgress,
      autopayStatus: customerAutopay.status,
      autopayEnrolled: customerAutopay.enrolled,
      lines: doc.lines,
      chargeNow,
      // #7509: no Pay CTA unless the partner can actually take online payment.
      // #9585: read on THIS handler's system-context connection — the default
      // variant would open a second connection inside this open transaction.
      payable: PAYABLE.has(inv.status) && checkoutCharge.kind === 'charge'
        && await isPartnerOnlinePaymentAvailableOnCallerConnection(inv.partnerId),
      autopay: customerAutopay.enrolled || !autopayKnown ? null : await getInvoiceAutopayOffer(inv.orgId, inv.id),
      bankAutopay: autopayKnown ? await getBankAutopayOffer(inv.id,inv.orgId) : null,
      branding: { ...doc.branding, partnerName: doc.branding.partnerName ?? 'Invoice' },
      documentLocale: doc.documentLocale,
    };
  }));
  return c.json({ data });
});

function brandingBlock(
  inv: { documentTheme: string | null; documentPageSize: string | null },
  partner: { name: string; billingEmail: string | null; documentTheme: string | null; documentPageSize: string | null; billingAddressCountry: string | null; settings: unknown } | undefined,
  brand: { logoUrl: string | null; primaryColor: string | null } | undefined,
) {
  // #9676: org portal_branding wins; the partner's Branding settings fill the rest.
  const docBrand = resolveDocumentBrand(brand, partner?.settings);
  return {
    partnerName: partner?.name ?? 'Invoice',
    contactEmail: partner?.billingEmail ?? null,
    logoUrl: docBrand.logoUrl,
    primaryColor: docBrand.primaryColor,
    // #6227: the invoice's issue-time snapshot (every non-draft invoice carries
    // one since 2026-10-29-100100), partner live values only as the fallback.
    ...resolveInvoicePresentation(inv, partner),
  };
}

// GET /:token/pdf — stream the stored PDF (render on demand if absent).
invoicesPublicRoutes.get('/:token/pdf', zValidator('param', tokenParam), async (c) => {
  applyPublicLinkHeaders(c);
  const inv = await resolve(c.req.valid('param').token);
  if (!inv) return c.json(invalidLink, 401);
  if (await orgLinkGone(inv)) return c.json(PUBLIC_LINK_ORG_UNAVAILABLE, 410);
  if (inv.status === 'void') return c.json({ error: 'This invoice is no longer available', code: ERROR_CODES.CONFLICT }, 409);
  if (await overPublicOpLimit('pdf', inv.id, 10)) return c.json({ error: 'Too many requests', code: ERROR_CODES.RATE_LIMITED }, 429);

  // System context like every other handler here — these reads/renders run
  // with NO auth middleware, so a bare call would execute without a DB access
  // context and RLS would return zero rows (500 on every public download).
  const pdf = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    let bytes = await getInvoicePdf(inv.id);
    if (!bytes) {
      await renderInvoicePdf(inv.id);
      bytes = await getInvoicePdf(inv.id);
    }
    return bytes;
  }));
  if (!pdf) return c.json({ error: 'Failed to generate invoice PDF' }, 500);
  const filename = safeContentDispositionFilename(`${inv.invoiceNumber || `invoice-${inv.id}`}.pdf`);
  return new Response(new Uint8Array(pdf), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': String(pdf.length),
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex, nofollow, noarchive',
    },
  });
});

// POST /:token/pay — mint a Stripe hosted-checkout session for the amount due
// now (deposit-aware). Return URLs carry ONLY the session id — the durable
// bearer token must never reach Stripe's logs (spec §5); the return page
// exchanges the session id back into the public URL via /settle-return.
invoicesPublicRoutes.post('/:token/pay', zValidator('param', tokenParam), zValidator('json',invoicePaySchema), async (c) => {
  applyPublicLinkHeaders(c);
  // Same-origin fetch shape: the page always POSTs JSON. A cross-site form
  // can't set this header, and there is no ambient credential to ride anyway.
  if (!(c.req.header('content-type') ?? '').includes('application/json')) {
    return c.json({ error: 'Invalid request' }, 400);
  }
  const body=c.req.valid('json');
  const inv = await resolve(c.req.valid('param').token);
  if (!inv) return c.json(invalidLink, 401);
  if (await orgLinkGone(inv)) return c.json(PUBLIC_LINK_ORG_UNAVAILABLE, 410);
  if (await overPublicOpLimit('pay', inv.id, 10)) return c.json({ error: 'Too many requests', code: ERROR_CODES.RATE_LIMITED }, 429);

  try {
    if('methodType' in body && body.methodType==='us_bank_account'){
      const result=body.phase==='setup'
        ? await startInvoiceBankSetup({invoiceId:inv.id,orgId:inv.orgId,terms:body,returnTo:'public',
          ip:getTrustedClientIpOrUndefined(c)??null,userAgent:c.req.header('user-agent')??null,
          linkResetBaseline:inv.publicLinkResetAt??null,linkTokenHashBaseline:inv.publicLinkTokenHash??null})
        : await collectAfterBankSetup({invoiceId:inv.id,orgId:inv.orgId,setupSessionId:body.setupSessionId!});
      if ('outcome' in result && result.outcome !== 'created') return c.json({error:'Payment has not started. Review the invoice payment status.',data:result,code:ERROR_CODES.CONFLICT},409);
      return c.json({data:result});
    }
    // Only this browser's Checkout return is handed the invoice link. The
    // cookie is sent only with an opened Checkout page: a refused Pay carries
    // the same headers as an unknown link.
    const returnBinding = prepareCheckoutReturnBinding(c);
    // The producer owns short committed contexts. Do not hide a caller's held
    // transaction with runOutsideDbContext: its Stripe guard must see it.
    const link = await createInvoicePayLink(inv.id, { userId: null, partnerId: null, accessibleOrgIds: [inv.orgId] }, {
      // Shared with the public quote accept's Sign & pay (#8231): one session
      // family, so the two never mint competing sessions for the same charge.
      ...publicInvoiceCheckoutUrls(),
      ...body, ip: getTrustedClientIpOrUndefined(c) ?? null, userAgent: c.req.header('user-agent') ?? null,
    }, {
      billingGate: false, linkResetBaseline: inv.publicLinkResetAt ?? null,
      returnBindingHash: returnBinding.hash,
    });
    returnBinding.setCookie();
    return c.json({ data: { url: link.url } });
  } catch (err) {
    if (err instanceof InvoiceServiceError) {
      // The link was reset while this request ran: same answer as a dead link.
      // The reason stays in the server log; the caller cannot tell it from an
      // unknown or expired link.
      if (err.code === 'INVOICE_LINK_RESET') {
        console.warn('[invoicesPublic] pay refused: link reset during the request', { invoiceId: inv.id, code: err.code });
        return c.json(invalidLink, 401);
      }
      // A reset that landed while Stripe opened the page ends that page and
      // refuses it as "still being revoked". Answer the old link as a dead link
      // too: it no longer opens the invoice, or it opens one reset since.
      if (err.code === 'STRIPE_REVOCATION_PENDING') {
        const now = await resolve(c.req.valid('param').token);
        if (!now || (now.publicLinkResetAt?.getTime() ?? null) !== (inv.publicLinkResetAt?.getTime() ?? null)) {
          console.warn('[invoicesPublic] pay refused: link reset during the request', { invoiceId: inv.id, code: err.code });
          return c.json(invalidLink, 401);
        }
      }
      // Local compatibility translation until the shared autopay error mapper lands.
      if (('saveForAutopay' in body && body.saveForAutopay) && err.status === 404 && err.code === 'INVALID_STATE'
        && err.message === 'Automatic payments unavailable') {
        return c.json({ error: 'Automatic payments are not enabled', code: 'autopay_not_enabled' }, 404);
      }
      if (err.code === 'COLLECTION_IN_PROGRESS') {
        return c.json({ error: 'A payment is already processing', code: err.code }, 409);
      }
      // Customer-facing wording for the benign 409s.
      if (err.code === 'STRIPE_NOT_CONNECTED') {
        return c.json({ error: 'Online payment is not available for this invoice — please contact the sender', code: err.code }, 409);
      }
      // The partner-facing message names their Stripe account setup — never
      // leak it to the customer (spec §10).
      if (err.code === 'STRIPE_CURRENCY_UNSUPPORTED') {
        return c.json({ error: CUSTOMER_SAFE_CURRENCY_UNSUPPORTED_MESSAGE, code: err.code }, 409);
      }
      return c.json({ error: err.message, code: err.code }, err.status);
    }
    throw err;
  }
});

// POST /:token/autopay-confirmation — the invoice page's way out of an
// off-session payment waiting on bank authentication (3DS). Does what the
// emailed confirm link does: cancels that PaymentIntent and releases the
// reservation so the customer can pay on-session with the Pay button.
invoicesPublicRoutes.post('/:token/autopay-confirmation', zValidator('param', tokenParam), async (c) => {
  applyPublicLinkHeaders(c);
  if (!(c.req.header('content-type') ?? '').includes('application/json')) {
    return c.json({ error: 'Invalid request' }, 400);
  }
  const inv = await resolve(c.req.valid('param').token);
  if (!inv) return c.json(invalidLink, 401);
  if (await orgLinkGone(inv)) return c.json(PUBLIC_LINK_ORG_UNAVAILABLE, 410);
  if (await overPublicOpLimit('autopay-confirmation', inv.id, 10)) return c.json({ error: 'Too many requests', code: ERROR_CODES.RATE_LIMITED }, 429);
  try {
    return c.json({ data: await releaseInvoiceConfirmation({ invoiceId: inv.id, orgId: inv.orgId }) });
  } catch (err) {
    if (err instanceof InvoiceServiceError && err.status < 500) return c.json({ error: err.message, code: err.code }, err.status);
    throw err;
  }
});

// POST /settle-return — verify-on-return WITHOUT the invoice token: the customer
// lands on <portal>/invoice/return?session_id=cs_… after Checkout. The session
// id (unguessable, ours) is exchanged for settlement and, while the session is
// fresh and unrevoked (checkoutReturnMayRevealLink), the canonical public URL
// so the browser can land back on the durable page. Idempotent.
invoicesPublicRoutes.post('/settle-return', zValidator('json', settleReturnSchema), async (c) => {
  applyPublicLinkHeaders(c);
  const { sessionId } = c.req.valid('json');
  if (await overPublicOpLimit('settle', sessionId, 20)) return c.json({ error: 'Too many requests', code: ERROR_CODES.RATE_LIMITED }, 429);

  // #7065 — three phases so no transaction spans the Stripe call. This route
  // is unauthenticated, so no ambient request transaction is held and
  // runOutsideDbContext is a guard, not an escape from a held connection.
  //
  // Phase 1 (short system context): authorize the session and gate the org.
  const pre = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    // The session must be one WE created — the mapping row is the authority.
    const found = await loadCheckoutReturn(sessionId);
    if (!found) return null;
    const { mapping, inv } = found;

    // Org-lifecycle gate, checked BEFORE settling: this handler has no token,
    // so the invoice row is the only thing that names the tenant. The gate
    // reuses THIS system transaction (resolveOrgLinkGate escalates only from a
    // narrower ambient context), so no second connection is pinned across it.
    if ((await resolveOrgLinkGate(inv.orgId)).blocked) return 'org_gone' as const;
    return { mapping, inv };
  }));

  if (pre === 'org_gone') return c.json(PUBLIC_LINK_ORG_UNAVAILABLE, 410);
  if (!pre) return c.json({ error: 'Unknown payment session', code: ERROR_CODES.NOT_FOUND }, 404);
  const { mapping, inv } = pre;

  // Phase 2 (NO context): settle. settleCheckoutSession owns its own short
  // transactions around the Stripe retrieve and commits the capture before it
  // returns.
  //
  // Only an actual SUCCESS is "settled" — a failed/refunded mapping is also
  // not-pending, and reporting settled:true for those would paint a
  // "Payment received" banner over a payment that failed or was refunded.
  const alreadySettled = mapping.status === 'succeeded';
  const terminalNonSuccess = mapping.status !== 'pending' && !alreadySettled;
  let settled = alreadySettled;
  let justSettled = false;
  if (!alreadySettled && !terminalNonSuccess) {
    try {
      // Called bare, NOT via runOutsideDbContext: if a context were ever held
      // here, escaping would open a second pooled connection (#6671) and hide
      // it; settleCheckoutSession's assertion is the tripwire instead.
      ({ settled } = await settleCheckoutSession(inv.partnerId, sessionId));
      justSettled = settled;
    } catch (err) {
      // A held-context assertion is a programming error — surface it (500 +
      // Sentry via the error handler), never as "still confirming" (#7065).
      if (err instanceof HeldDbContextForStripeError) throw err;
      // Never strand the customer — the reconcile sweep settles it within the
      // minute; report unsettled so the page shows "confirming payment".
      console.error('[invoicesPublic] settle-return failed', { invoiceId: inv.id, sessionId, err });
      settled = false;
    }
  }

  // Phase 3 (short system context): the session-id → url exchange.
  //
  // Bounded by checkoutReturnMayRevealLink: only a session that is still
  // active, was opened recently, has not passed Stripe's expiry, and predates
  // the invoice's latest link reset. Anything else gets settlement only, so a
  // session id never becomes a lasting way to fetch the invoice's current link.
  // The rule is re-checked right before the link is issued, under the invoice
  // row lock: a reset or revocation can land while phase 2 waits on Stripe,
  // and one racing the mint below must not hand back the link it issued.
  //
  // And only to the browser that pressed Pay: its return cookie must hash to
  // the value stored with the session (checkoutReturnBinding). Another device,
  // cleared cookies, or a session opened before browsers were bound gets
  // settlement only. A reload in the same browser keeps working.
  let publicUrl: string | null = null;
  if (checkoutReturnFromBoundBrowser(c, mapping.checkoutReturnBindingHash) && checkoutReturnMayRevealLink(mapping, inv)) {
    try {
      publicUrl = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
        const fresh = await loadCheckoutReturn(sessionId, { lockInvoice: true });
        if (!fresh || fresh.inv.id !== inv.id || fresh.mapping.checkoutReturnBindingHash !== mapping.checkoutReturnBindingHash
          || !checkoutReturnMayRevealLink(fresh.mapping, fresh.inv)) return null;
        const link = await getOrMintInvoiceLink({
          id: fresh.inv.id, dueDate: fresh.inv.dueDate,
          publicLinkTokenHash: fresh.inv.publicLinkTokenHash,
          publicLinkTokenCt: fresh.inv.publicLinkTokenCt,
          publicLinkExpiresAt: fresh.inv.publicLinkExpiresAt,
        });
        return buildPublicInvoiceUrl(link.token);
      }));
    } catch (err) {
      console.error('[invoicesPublic] could not resolve public url on return', { invoiceId: inv.id, err });
    }
  }
  return c.json({ data: { settled, publicUrl } });
});
