import { paymentIntentDescription } from './autopay/paymentDescription';
import { getTableColumns } from 'drizzle-orm';
import { prepareCardPayAndSave, cardSaveStripeFields, bindCardPayAndSave, withPaymentDescription } from './autopay/payAndSave';
import { assertNoActiveCollection, holdsClientMoney, lockInvoiceForCollection } from './autopay/reservation';
import type { Tx } from './autopay/types';
import { and, eq } from 'drizzle-orm';
import { computeCheckoutCharge, buildStripeCurrencyWarning, type StripeCurrencyWarning } from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { invoices, invoiceStripePayments, partners, stripeConnectAccounts } from '../db/schema';
import { getPartnerStripeClient, PartnerStripeError } from './partnerStripe';
import { mapStripeCheckoutError } from './stripeCheckoutErrors';
import { InvoiceServiceError, type InvoiceActor } from './invoiceTypes';
import { requireOrgAccess, requireSiteAccess } from './invoiceService';
import { assertInvoiceBillingEnabled } from './invoiceBillingGate';
import { assertNoPendingRevocation, markSessionRevocationRequestedInTx } from './stripeSessionRevocation';
import { portalBase } from './portalUrl';
import { assertNoHeldDbContextForStripe } from './stripeSettle';
import { expireUnreturnedCheckoutSession } from './unreturnedCheckoutSession';

const HOUR_S = 3600;
/** Buckets open this long before the anchor's phase, absorbing an app clock that
 * trails the database clock which stamped `created_at` (#10736). */
const ANCHOR_LEAD_S = 5 * 60;

/**
 * Provider-side expiry for a new Checkout session (defence in depth).
 *
 * Stripe expires an unclaimed session after 24h anyway; asking for it EXPLICITLY
 * means the bound is recorded on our side (`provider_expires_at`) and survives a
 * future Stripe default change.
 *
 * Quantised to one-hour buckets on purpose. Stripe rejects an idempotent replay
 * whose parameters differ from the first use, so a per-millisecond `expires_at`
 * would turn the double-click dedupe both producers rely on into an
 * `idempotency_key_in_use` error. The bucket start (`quantum`) is therefore ALSO
 * folded into the idempotency key, and `expires_at` is a pure function of it:
 * one key always carries one `expires_at`. Two clicks in the same bucket reuse
 * one session; a click in a later bucket mints a fresh one, and every one of
 * them is revoked together by the intent phase.
 *
 * The buckets are anchored to the INVOICE (#10736), not to the wall-clock hour.
 * Wall-clock buckets split a public quote accept at 08:59:59 (which creates the
 * invoice and mints the session) from the customer's Pay at 09:00:01 into two
 * keys, so Stripe minted a second session for one checkout. Anchored buckets
 * open at `anchor − ANCHOR_LEAD_S + k·1h`, so a Pay up to 55 min after the
 * invoice was created always replays the accept's request. The lead absorbs an
 * app clock that trails the database clock which stamped `created_at`. Only the
 * anchor's phase within the hour is used, so the bucket always opens in
 * (now − 1h, now] whatever the clock skew.
 *
 * Yields 22h00m01s–23h ahead — comfortably inside Stripe's [30 min, 24 h] window
 * with no risk of tripping the upper bound on a slow request.
 */
export function checkoutSessionExpiry(anchor: Date, now: Date = new Date()): { expiresAt: number; quantum: number } {
  const phase = (((Math.floor(anchor.getTime() / 1000) - ANCHOR_LEAD_S) % HOUR_S) + HOUR_S) % HOUR_S;
  const nowS = Math.floor(now.getTime() / 1000);
  const quantum = Math.floor((nowS - phase) / HOUR_S) * HOUR_S + phase;
  return { expiresAt: quantum + 23 * HOUR_S, quantum };
}

/**
 * The part of a Checkout idempotency key that changes when the invoice's
 * customer link is reset. A reset ends every open Checkout page for the
 * invoice; without this part, a Pay in the same hour would send Stripe the
 * same request again and get the ended page back. Empty for an invoice whose
 * link was never reset, so those keys stay byte-identical.
 */
export function checkoutLinkResetKeyPart(publicLinkResetAt: Date | null | undefined): string {
  return publicLinkResetAt ? `_r${publicLinkResetAt.getTime().toString(36)}` : '';
}

// Statuses whose balance can be collected online. Mirrors the customer-portal
// PAYABLE set (routes/portal/invoices.ts) — drafts/paid/void are excluded.
export const PAYABLE: ReadonlySet<string> = new Set(['sent', 'partially_paid', 'overdue']);

/** The refusal both Checkout producers give for a balance the invoice currency
 *  cannot express (#3803 item 8). Customer-safe wording: the portal returns it
 *  verbatim. */
export const BALANCE_NOT_REPRESENTABLE_MESSAGE =
  'This invoice balance cannot be paid online. Contact your provider to settle it.';

/** Internal publication gate shared by the portal and partner Checkout producers.
 * Caller must keep this transaction open through mapping and revocation intent.
 */
export async function checkCheckoutPublicationInTx(
  tx: Tx,
  // `publicLinkResetAt` as read when the pay request was authorized. Omit it
  // only for a caller that does not act on the public link (racedLinkReset is
  // then always false).
  inv: Pick<typeof invoices.$inferSelect, 'id' | 'currencyCode'> & Partial<Pick<typeof invoices.$inferSelect, 'publicLinkResetAt'>>,
  chargeMinor: number,
): Promise<{ racedCollection: boolean; racedBalance: boolean; racedLinkReset: boolean }> {
  const collection = await lockInvoiceForCollection(tx, inv.id);
  const resetMs = (d: Date | null | undefined): number | null => (d ? d.getTime() : null);
  // Same rule the producer minted with. A locked balance the currency cannot
  // express is a race too: rounding it could match a session that charges more,
  // or less, than is owed.
  const locked = computeCheckoutCharge({ depositDue: collection.invoice.depositDue, amountPaid: collection.invoice.amountPaid, balance: collection.invoice.balance }, collection.invoice.currencyCode);
  return {
    racedCollection: collection.reservedAmount !== '0.00',
    racedBalance: !PAYABLE.has(collection.invoice.status)
      || collection.invoice.currencyCode !== inv.currencyCode
      || locked.kind !== 'charge'
      || locked.minor !== chargeMinor,
    // The invoice link was reset while this request waited on Stripe: the
    // session belongs to a link that no longer works, and must not outlive it
    // or exchange for the link the reset issued (checkoutReturnExchange).
    racedLinkReset: inv.publicLinkResetAt !== undefined
      && resetMs(collection.invoice.publicLinkResetAt) !== resetMs(inv.publicLinkResetAt),
  };
}

/**
 * Partner-initiated "Send payment link": open a Stripe Checkout session on the
 * partner's OWN Stripe account (using their stored API key — no Connect) for the
 * invoice's outstanding balance and return the hosted-checkout URL. The webhook
 * (routes/webhooks/stripe.ts → stripeReconcile) records the resulting payment
 * idempotently via the `invoice_stripe_payments` mapping, so this only creates
 * the session + a pending mapping row.
 *
 * Twin of the customer-driven POST /portal/invoices/:id/pay.
 *
 * #1448 — this route opts out of the auth middleware's auto request-transaction
 * (see selfManagedDbContextRoutes.ts), so there is NO ambient DB context here.
 * Each DB step opens its own short `withSystemDbAccessContext` and the slow
 * Stripe HTTP call runs OUTSIDE any transaction — a pooled connection is never
 * held idle across the network round-trip (#1105 class). Tenant isolation does
 * not rely on RLS scope here: the explicit `requireOrgAccess(actor, inv.orgId)`
 * app-layer guard blocks cross-tenant access regardless of the read scope, and
 * the mapping INSERT runs inside a context so it isn't a contextless 0-row
 * no-op (#1375).
 */
export interface InvoiceCheckoutUrls {
  /** Overrides for the Checkout return URLs. The public invoice-link path uses
   *  session-id-only URLs so the durable bearer token never reaches Stripe's
   *  logs (2026-08-21 spec §5); the default is the authenticated portal detail
   *  page, unchanged for the portal/MSP callers. */
  successUrl?: string;
  cancelUrl?: string;
  /** Discriminates the Stripe idempotency key when the return URLs differ from
   *  the default — identical keys with different params make Stripe reject the
   *  replay outright, so each URL shape needs its own key family. Omitted for
   *  the historical portal/MSP path to keep its keys byte-identical. */
  idempotencySuffix?: string;
  saveForAutopay?: boolean;
  consentAccepted?: true;
  disclosureHash?: string;
  ip?: string | null;
  userAgent?: string | null;
}

export async function createInvoicePayLink(
  invoiceId: string, actor: InvoiceActor, urls: InvoiceCheckoutUrls = {},
  // Public pay links keep issued invoices payable with billing off (spec §3.8);
  // every other caller is gated, after the access checks below.
  //
  // `linkResetBaseline`: the invoice's `publicLinkResetAt` as read together
  // with the public link the request presented. When given, it is the baseline
  // for the link-reset race instead of this function's own later read, so a
  // reset that lands between the link check and that read cannot let the old
  // link open a session (whose return would exchange for the new link).
  //
  // `returnBindingHash`: SHA-256 of the return cookie a public Pay gave the
  // browser (checkoutReturnBinding.ts). Stored with a NEW session only; a
  // reused session keeps the binding of the Pay that opened it.
  opts: { billingGate?: boolean; linkResetBaseline?: Date | null; returnBindingHash?: string | null } = {},
): Promise<{ url: string; warning?: StripeCurrencyWarning }> {
  const [inv] = await withSystemDbAccessContext(() =>
    db.select({ ...getTableColumns(invoices), partnerName: partners.name }).from(invoices)
      .leftJoin(partners, eq(partners.id, invoices.partnerId)).where(eq(invoices.id, invoiceId)).limit(1)
  );
  if (!inv) throw new InvoiceServiceError('Invoice not found', 404, 'INVOICE_NOT_FOUND');
  requireOrgAccess(actor, inv.orgId);
  // Site-axis guard: a site-restricted caller must not mint a pay link for an
  // out-of-site invoice. No-op for unrestricted (partner/system/portal) actors.
  requireSiteAccess(actor, inv.siteId);
  const linkResetBaseline = opts.linkResetBaseline !== undefined ? opts.linkResetBaseline : inv.publicLinkResetAt;
  if (opts.linkResetBaseline !== undefined
    && (linkResetBaseline?.getTime() ?? null) !== (inv.publicLinkResetAt?.getTime() ?? null)) {
    // The link the request presented was reset after it was checked: refuse
    // before a session exists, and before any check that would describe the
    // invoice (payable, payment in progress) to a link that no longer opens it.
    // The public route answers it as a dead link.
    throw new InvoiceServiceError('This link is invalid or has expired', 409, 'INVOICE_LINK_RESET');
  }
  if (opts.billingGate !== false) await withSystemDbAccessContext(() => assertInvoiceBillingEnabled(inv.orgId));
  await withSystemDbAccessContext(async () => {
    await assertNoActiveCollection(db, inv.id);
    // Card Pay starts a new payment: refuse it while Stripe holds money captured for this
    // invoice that could not be applied, as the bank and pay-and-save offers do (B1-2).
    if (await holdsClientMoney(db, inv.id)) {
      throw new InvoiceServiceError('A payment for this invoice was received and is being reviewed', 409, 'COLLECTION_IN_PROGRESS');
    }
  });
  if (!PAYABLE.has(inv.status)) throw new InvoiceServiceError('Invoice is not payable', 409, 'NOT_PAYABLE');
  // Producer gate. Once a transition has recorded revocation intent for
  // this invoice, minting another session would re-open the very window the
  // intent exists to close — and the new session would not be covered by the
  // in-flight revocation. Refuse until the sweep has settled the old ones.
  // Elects its own system scope — never wrap it in a bare context here (#5611).
  await assertNoPendingRevocation(inv.id);

  // Deposit-first: charge the deposit remaining while unmet, else the full
  // balance, in currency-aware minor units (zero-decimal currencies are not
  // ×100). computeCheckoutCharge owns the whole rule — never reimplement it here.
  const charge = computeCheckoutCharge({
    depositDue: inv.depositDue, amountPaid: inv.amountPaid, balance: inv.balance,
  }, inv.currencyCode);
  if (charge.kind === 'not_representable') {
    throw new InvoiceServiceError(BALANCE_NOT_REPRESENTABLE_MESSAGE, 409, 'BALANCE_NOT_REPRESENTABLE');
  }
  if (charge.kind === 'nothing') throw new InvoiceServiceError('Nothing to pay', 409, 'NOTHING_TO_PAY');
  const chargeNow = { amount: charge.amount, isDeposit: charge.isDeposit };
  const chargeMinor = charge.minor;
  const { expiresAt, quantum } = checkoutSessionExpiry(inv.createdAt);
  const capture = await prepareCardPayAndSave(inv.id, inv.orgId, urls,
    `inv_${inv.id}_${chargeMinor}_${chargeNow.isDeposit ? 'dep' : 'bal'}${urls.idempotencySuffix ?? ''}_e${quantum}`);

  // The partner charges on their OWN Stripe account using their stored key (no
  // platform/Connect). stripe_connect_accounts is a partner-axis table (reused by
  // the #1610 API-key model), so read it in a short system-scoped context (#1448 —
  // there is no ambient request tx here). One read returns both the client and the
  // account id (for the mapping row).
  let stripe, stripeAccountId: string, defaultCurrency: string | null;
  try {
    ({ stripe, stripeAccountId, defaultCurrency } = await withSystemDbAccessContext(() =>
      getPartnerStripeClient(inv.partnerId)));
  } catch (err) {
    // Only "no key configured" is a benign 409. A decrypt/unreadable-key fault is an
    // internal error — surface it as such (and let it be logged) instead of lying
    // "connect Stripe first" when the key is actually corrupt/misconfigured.
    if (err instanceof PartnerStripeError && err.code === 'NO_STRIPE_KEY') {
      throw new InvoiceServiceError('Online payment is not available — connect Stripe first', 409, 'STRIPE_NOT_CONNECTED');
    }
    // Log at this layer too: a non-NO_STRIPE_KEY error here may be an unreadable key
    // (already logged in partnerStripe) OR an unexpected DB/context failure from the
    // wrapping read — don't let the latter collapse into a generic 500 with no trace.
    console.error('[invoiceCheckout] failed to initialize partner Stripe client', { partnerId: inv.partnerId, err });
    throw new InvoiceServiceError('Could not initialize payment — please contact support', 500, 'STRIPE_INIT_FAILED');
  }

  // Shared portal-URL resolution (honors PUBLIC_PORTAL_URL and appends the
  // portal base path to app-origin fallbacks — the /portal segment is no
  // longer hand-appended below).
  const portalBaseUrl = portalBase();


  // Truly outside any DB context/transaction — no pooled connection is held
  // across this ~hundreds-of-ms round trip.
  // Check before escaping ALS: runOutsideDbContext cannot release a caller's transaction.
  assertNoHeldDbContextForStripe('createInvoicePayLink');
  let session;
  try {
    session = await runOutsideDbContext(() => stripe.checkout.sessions.create({
    mode: 'payment',
    // CARD-ONLY IS A REVOCATION CONTRACT (#5611): `expireOneSession` in
    // services/stripeSessionRevocation.ts maps a `complete` + `unpaid` session to
    // `revoked` on the strength of this pin — card sessions never settle
    // asynchronously. Adding a delayed method here (bank debit / transfer)
    // requires changing that mapping first. Mirror: routes/portal/invoices.ts.
    payment_method_types: ['card'],
    // FP-20: the PaymentIntent names the invoice and MSP, as autopay ones do.
    ...withPaymentDescription(cardSaveStripeFields(capture), paymentIntentDescription(inv.invoiceNumber, inv.partnerName)),
    // Defence in depth: an explicit provider-side death clock, so an
    // unrevoked session cannot outlive the day even if every local control fails.
    expires_at: expiresAt,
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
    // {CHECKOUT_SESSION_ID} is substituted by Stripe on redirect — the portal
    // verify-on-return handler reads it to settle server-side. Provider-side
    // reversals are observed independently by the direct-account event poller.
    success_url: urls.successUrl ?? `${portalBaseUrl}/invoices/${inv.id}?paid=1&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: urls.cancelUrl ?? `${portalBaseUrl}/invoices/${inv.id}`,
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
    // Identical (invoice, charge-now amount, phase) reuses the session instead of
    // creating a second pending mapping — safe for repeated "send link" clicks. A
    // 50%-deposit invoice has the SAME chargeMinor for the deposit and the later
    // balance charge (different product name but equal amount), so the amount
    // alone can't disambiguate — the explicit dep/bal discriminator does.
    // `_e<quantum>`: `expires_at` is part of the request, and Stripe
    // refuses an idempotent replay whose parameters moved. Folding the
    // invoice-anchored bucket start into the key keeps the replay identical
    // within the bucket instead of erroring across one (checkoutSessionExpiry).
    // `_pd`: the request now carries a PaymentIntent description; a new key family keeps an
    // in-bucket replay of a pre-description request from failing as a parameter mismatch.
    // `_r<reset>`: a link reset ended the pages opened before it; a Pay after
    // it must get a new page, not a replay of an ended one (checkoutLinkResetKeyPart).
    idempotencyKey: `inv_${inv.id}_${chargeMinor}_${chargeNow.isDeposit ? 'dep' : 'bal'}${urls.idempotencySuffix ?? ''}${capture ? `_save_${capture.id}` : ''}_e${quantum}_pd${checkoutLinkResetKeyPart(linkResetBaseline)}`,
  }));
  } catch (err) {
    // Friendly mapping (spec §10): a currency the account cannot present becomes a
    // partner-facing 409 STRIPE_CURRENCY_UNSUPPORTED; everything else propagates.
    const mapped = mapStripeCheckoutError(err, inv.currencyCode);
    if (mapped) throw mapped;
    throw err;
  }

  if (!session.url) {
    await expireUnreturnedCheckoutSession(stripe, session.id, 'invoiceCheckout');
    throw new InvoiceServiceError('Stripe did not return a checkout URL', 500, 'STRIPE_NO_URL');
  }

  // Fresh short context so the pending-mapping write isn't a contextless 0-row
  // no-op under forced-RLS breeze_app (#1375).
  let raced = false;
  let racedCollection = false;
  let racedBalance = false;
  let racedLinkReset = false;
  let connectionChanged = false;
  await withSystemDbAccessContext(async () => {
    ({ racedCollection, racedBalance, racedLinkReset } = await checkCheckoutPublicationInTx(
      db, { ...inv, publicLinkResetAt: linkResetBaseline }, chargeMinor));
    // Serialize the final mapping insert against account replacement. If the
    // key changed during the external Checkout call, never return an orphaned
    // payment URL whose future reversals cannot be observed.
    const [currentConnection] = await db.select({ id: stripeConnectAccounts.id })
      .from(stripeConnectAccounts).where(and(
        eq(stripeConnectAccounts.partnerId, inv.partnerId),
        eq(stripeConnectAccounts.stripeAccountId, stripeAccountId),
        eq(stripeConnectAccounts.status, 'connected'),
      )).limit(1).for('share');
    if (!currentConnection) { connectionChanged = true; return; }
    // Did a reset/void/pay record revocation intent WHILE the Stripe
    // round-trip was in flight? Read it here, but never refuse before the
    // mapping is written — a session that exists on Stripe with no mapping row
    // is an orphan no revocation can ever find, which is strictly worse than
    // the race we are closing. The mapping commits first; the caller then
    // revokes it and refuses.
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
      providerExpiresAt: session.expires_at ? new Date(session.expires_at * 1000) : new Date(expiresAt * 1000),
      checkoutReturnBindingHash: opts.returnBindingHash ?? null,
    }).onConflictDoNothing({target:invoiceStripePayments.stripeObjectId}).returning({invoiceId:invoiceStripePayments.invoiceId});
    if(!insertedMapping){
      const [existingMapping]=await db.select().from(invoiceStripePayments).where(eq(invoiceStripePayments.stripeObjectId,session.id)).limit(1);
      if(!existingMapping||existingMapping.invoiceId!==inv.id||existingMapping.stripeAccountId!==stripeAccountId)
        throw new InvoiceServiceError('Checkout session belongs to a different invoice',409,'INVALID_STATE');
    }
    if (raced) {
      // Stamp intent on THIS transaction handle. Escaping to a second transaction
      // to re-take the invoice lock would deadlock against our publication lock.
      // The sweep expires the session within 60s.
      await markSessionRevocationRequestedInTx(session.id, 'raced_revocation', actor.userId, db);
    }
  });

  if (connectionChanged) {
    // No mapping was written, so no revocation could ever find this session: expire it now.
    await expireUnreturnedCheckoutSession(stripe, session.id, 'invoiceCheckout');
    throw new InvoiceServiceError('Stripe connection changed while creating the payment link — please retry', 409, 'STRIPE_NOT_CONNECTED');
  }
  if (racedCollection) {
    throw new InvoiceServiceError('A payment is already processing', 409, 'COLLECTION_IN_PROGRESS');
  }
  if (raced) {
    throw new InvoiceServiceError(
      'A payment link for this invoice is still being revoked — try again in a moment.',
      409, 'STRIPE_REVOCATION_PENDING',
    );
  }

  await bindCardPayAndSave(capture, session);

  // Warn-don't-block (spec §10): the session is ALWAYS minted in the document
  // currency; a differing account default is surfaced so the partner knows they
  // bear the FX spread. Built from the cached column returned with the client —
  // no extra query, no Stripe refresh on the pay path. The key is omitted (not
  // `undefined`) when there is nothing to warn about.
  const warning = buildStripeCurrencyWarning(inv.currencyCode, defaultCurrency);
  return warning ? { url: session.url, warning } : { url: session.url };
}
