/**
 * Void with reissue for the invoice of an accepted quote, over the real routes,
 * real Postgres and the unprivileged app role: the new invoice keeps the
 * deposit, the tax rate and the terms that the customer signed, and the quote,
 * its payment link and both invoices lead to the invoice that counts now.
 */
import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';

vi.mock('../../services/invoiceEvents', () => ({ emitInvoiceEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../jobs/invoiceWorker', () => ({ enqueueInvoicePdfRender: vi.fn().mockResolvedValue(undefined) }));
const who = vi.hoisted(() => ({ auth: null as unknown, grants: [] as { resource: string; action: string }[] }));
vi.mock('../../middleware/auth', async (original) => ({
  ...await original<object>(),
  requireScope: () => async (_c: unknown, next: () => Promise<void>) => next(),
  requirePermission: () => async (_c: unknown, next: () => Promise<void>) => next(),
}));
const stripe = vi.hoisted(() => ({ create: vi.fn(), account: '' }));
vi.mock('../../services/partnerStripe', async (original) => ({
  ...await original<object>(),
  getPartnerStripeClient: async () => ({ stripe: { checkout: { sessions: { create: stripe.create } } }, stripeAccountId: stripe.account }),
}));

import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { invoiceLines, invoicePayments, invoices, organizations, partners } from '../../db/schema';
import { stripeConnectAccounts } from '../../db/schema/stripePayments';
import { dbAccessContextFromAuth, type AuthContext } from '../../middleware/auth';
import { invoiceCrudRoutes } from '../../routes/invoices/invoices';
import { invoiceLifecycleRoutes } from '../../routes/invoices/lifecycle';
import { quotesPublicRoutes } from '../../routes/quotesPublic';
import { quoteCrudRoutes } from '../../routes/quotes/quotes';
import {
  addManualLine as addInvoiceLine, changeInvoiceCurrency, createManualInvoice, getInvoice, issueInvoice, updateLine, voidInvoice,
} from '../../services/invoiceService';
import { acceptQuote } from '../../services/quoteAcceptService';
import { createQuoteAcceptToken, revokeQuoteAcceptJti } from '../../services/quoteAcceptToken';
import { sendQuote } from '../../services/quoteLifecycle';
import { createQuotePayLink } from '../../services/quotePay';
import { addManualLine, createQuote, updateQuote } from '../../services/quoteService';
import { seedGateOrg, type GateOrgFixture } from './multiCurrencyWave6GateFixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const sys = <T,>(fn: () => Promise<T>) => withSystemDbAccessContext(fn);
const authOf = (f: GateOrgFixture) => ({
  user: { id: f.userId, email: 't@example.com', name: 'T' }, scope: 'partner', partnerId: f.partnerId, orgId: null,
  accessibleOrgIds: [f.orgId], orgCondition: () => undefined, canAccessOrg: (id: string) => id === f.orgId,
}) as unknown as AuthContext;
const as = <T,>(f: GateOrgFixture, fn: () => Promise<T>) => withDbAccessContext(dbAccessContextFromAuth(authOf(f)), fn);
const app = new Hono();
app.use('*', async (c, next) => {
  c.set('auth' as never, who.auth as never);
  c.set('permissions' as never, { permissions: who.grants } as never);
  await withDbAccessContext(dbAccessContextFromAuth(who.auth as AuthContext), next);
});
app.route('/quotes', quoteCrudRoutes);
app.route('/invoices', invoiceCrudRoutes);
app.route('/invoices', invoiceLifecycleRoutes);
// The customer's side: no sign-in and no database context of the request.
const customer = new Hono().route('/quotes/public', quotesPublicRoutes);
const signIn = (f: GateOrgFixture, grants = [{ resource: '*', action: '*' }]) => { who.auth = authOf(f); who.grants = grants; };
const get = async (path: string) => (await (await app.request(path)).json() as { data: Record<string, any> }).data;

const row = async (id: string) => (await sys(() => db.select().from(invoices).where(eq(invoices.id, id))))[0]!;
const setRate = (f: GateOrgFixture, taxRate: string | null, taxExempt = false) =>
  sys(() => db.update(organizations).set({ taxRate, taxExempt }).where(eq(organizations.id, f.orgId)));
const signed = async (id: string) => {
  const i = await row(id);
  return { rate: Number(i.taxRate), subtotal: i.subtotal, tax: i.taxTotal, total: i.total, balance: i.balance,
    deposit: i.depositDue, terms: i.termsAndConditions, footer: i.terms, exempt: i.billToTaxExempt };
};

/** Quote of 1 × price at 10 %, half of it as a deposit, accepted; afterwards every default changes. */
async function accepted(currency: string, price: number, over: { deposit?: boolean; terms?: string | null; rate?: string | null } = {}) {
  const f = await seedGateOrg(currency);
  const actor = { userId: f.userId, partnerId: f.partnerId, accessibleOrgIds: [f.orgId] };
  await setRate(f, over.rate === undefined ? '0.10000' : over.rate);
  const quote = await sys(() => createQuote({ orgId: f.orgId, currencyCode: currency }, actor));
  await sys(() => addManualLine(quote.id, { sourceType: 'manual', description: 'Setup', quantity: 1, unitPrice: price, taxable: true, customerVisible: true, recurrence: 'one_time' } as never, actor));
  await sys(() => updateQuote(quote.id, {
    ...(over.deposit === false ? {} : { depositType: 'percent', depositPercent: 50 }),
    termsAndConditions: over.terms === undefined ? 'Signed terms' : over.terms,
  } as never, actor));
  await sys(() => sendQuote(quote.id, actor));
  // As the public page does it: the link is used up, and stays good for the payment.
  const { token, jti } = await createQuoteAcceptToken({ quoteId: quote.id, orgId: f.orgId, partnerId: f.partnerId });
  await sys(() => acceptQuote({ quoteId: quote.id, signerName: 'Signer', acceptanceTokenJti: jti }));
  await revokeQuoteAcceptJti(jti);
  const [{ convertedInvoiceId }] = await sys(() => db.execute(
    `select converted_invoice_id as "convertedInvoiceId" from quotes where id = '${quote.id}'` as never)) as unknown as [{ convertedInvoiceId: string }];
  await setRate(f, '0.20000');
  await sys(() => db.update(partners).set({ billingTermsAndConditions: 'Terms of today', invoiceFooter: 'Footer of today' }).where(eq(partners.id, f.partnerId)));
  return { f, actor, quoteId: quote.id, invoiceId: convertedInvoiceId, token };
}
type Made = Awaited<ReturnType<typeof accepted>>;
const reissue = async (m: Made, id: string) => (await as(m.f, () => voidInvoice(id, 'Typing mistake', { reissue: true }, m.f.actor))).invoice.id;
const issue = (m: Made, id: string) => as(m.f, () => issueInvoice(id, m.f.actor));

describe('reissuing the invoice of an accepted quote', () => {
  describe.each([
    { currency: 'USD', price: 1000, subtotal: '1000.00', tax: '100.00', total: '1100.00', deposit: '550.00', more: { price: 200, tax: '120.00', total: '1320.00' } },
    { currency: 'JPY', price: 10000, subtotal: '10000.00', tax: '1000.00', total: '11000.00', deposit: '5500.00', more: { price: 2000, tax: '1200.00', total: '13200.00' } },
  ])('in $currency', ({ currency, price, subtotal, tax, total, deposit, more }) => {
    runDb('keeps deposit, tax rate and terms on the draft, when issued, and when it is reissued once more', async () => {
      const m = await accepted(currency, price);
      const before = await signed(m.invoiceId);
      expect(before).toMatchObject({ rate: 0.1, subtotal, tax, total, balance: total, deposit, terms: 'Signed terms' });

      const draftId = await reissue(m, m.invoiceId);
      expect(await signed(draftId)).toEqual(before);
      // The preview of the rate is the rate that issuing will apply, so no page warns of a change.
      expect(Number((await as(m.f, () => getInvoice(draftId, m.f.actor))).effectiveTaxRate)).toBe(0.1);
      await issue(m, draftId);
      expect(await signed(draftId)).toEqual(before);

      const again = await reissue(m, draftId);
      await issue(m, again);
      expect(await signed(again)).toEqual(before);
      // Nothing of the void invoice was rewritten.
      expect({ ...await signed(m.invoiceId) }).toEqual(before);
    });

    runDb('a line that is corrected on the new draft is taxed at the signed rate', async () => {
      const m = await accepted(currency, price);
      const draftId = await reissue(m, m.invoiceId);
      await as(m.f, () => addInvoiceLine(draftId, { description: 'Forgotten', quantity: 1, unitPrice: more.price, taxable: true, customerVisible: true } as never, m.f.actor));
      expect(await signed(draftId)).toMatchObject({ rate: 0.1, tax: more.tax, total: more.total, deposit });
      await issue(m, draftId);
      expect(await signed(draftId)).toMatchObject({ rate: 0.1, tax: more.tax, total: more.total, deposit, terms: 'Signed terms' });
    });
  });

  runDb('a quote without deposit and terms gets none of today', async () => {
    const m = await accepted('USD', 1000, { deposit: false, terms: null });
    const before = await signed(m.invoiceId);
    expect(before.deposit).toBeNull();
    const draftId = await reissue(m, m.invoiceId);
    await issue(m, draftId);
    const after = await signed(draftId);
    expect(after.deposit).toBeNull();
    expect(after.terms || null).toBeNull();
    expect({ ...after, terms: null }).toEqual({ ...before, terms: null });
  });

  runDb('a customer who became tax-exempt later still gets what was signed', async () => {
    const m = await accepted('USD', 1000);
    await setRate(m.f, '0.20000', true);
    const draftId = await reissue(m, m.invoiceId);
    await issue(m, draftId);
    expect(await signed(draftId)).toMatchObject({ total: '1100.00', exempt: false });
  });

  runDb('a reissued draft in another currency asks for no deposit of the old one', async () => {
    const m = await accepted('USD', 1000);
    const draftId = await reissue(m, m.invoiceId);
    await as(m.f, () => changeInvoiceCurrency(draftId, { currencyCode: 'JPY', clearLines: true }, m.f.actor));
    expect(await row(draftId)).toMatchObject({ currencyCode: 'JPY', depositDue: null, total: '0.00' });
  });

  runDb('an invoice that did not come from a quote takes the rate and terms of today, as before', async () => {
    const f = await seedGateOrg('USD');
    await setRate(f, '0.10000');
    const inv = await as(f, () => createManualInvoice({ orgId: f.orgId, termsAndConditions: 'Own terms' }, f.actor));
    await as(f, () => addInvoiceLine(inv.id, { description: 'Work', quantity: 1, unitPrice: 1000, taxable: true, customerVisible: true } as never, f.actor));
    await as(f, () => issueInvoice(inv.id, f.actor));
    await setRate(f, '0.20000');
    const draftId = (await as(f, () => voidInvoice(inv.id, 'x', { reissue: true }, f.actor))).invoice.id;
    expect(await row(draftId)).toMatchObject({ total: '1200.00', termsAndConditions: null, depositDue: null });
    await as(f, () => issueInvoice(draftId, f.actor));
    expect(await row(draftId)).toMatchObject({ total: '1200.00', depositDue: null });
  });

  runDb('a draft that was reissued before this version keeps its amounts and the rate of today', async () => {
    const m = await accepted('USD', 1000);
    const draftId = await reissue(m, m.invoiceId);
    // What the old version left behind.
    await sys(() => db.update(invoices).set({ taxRate: '0.20000', taxTotal: '200.00', total: '1200.00', balance: '1200.00', depositDue: null, terms: null, termsAndConditions: null })
      .where(eq(invoices.id, draftId)));
    const [line] = await sys(() => db.select({ id: invoiceLines.id }).from(invoiceLines).where(eq(invoiceLines.invoiceId, draftId)));
    signIn(m.f);
    expect((await get(`/invoices/${draftId}`)).invoice.total).toBe('1200.00');
    await as(m.f, () => updateLine(draftId, line!.id, { description: 'Setup, corrected' } as never, m.f.actor));
    await issue(m, draftId);
    expect(await signed(draftId)).toMatchObject({ total: '1200.00', deposit: null, terms: 'Terms of today' });
  });

  runDb('such a draft takes the rate of today also when both rates were the same at the reissue', async () => {
    const m = await accepted('USD', 1000);
    const draftId = await reissue(m, m.invoiceId);
    await sys(() => db.update(invoices).set({ depositDue: null, terms: null, termsAndConditions: null }).where(eq(invoices.id, draftId)));
    expect((await row(draftId)).total).toBe('1100.00');
    await issue(m, draftId);
    expect(await signed(draftId)).toMatchObject({ rate: 0.2, total: '1200.00', deposit: null });
  });

  runDb('a quote without tax stays without tax, and the draft says so', async () => {
    const m = await accepted('USD', 1000, { rate: null });
    expect((await row(m.invoiceId)).total).toBe('1000.00');
    const draftId = await reissue(m, m.invoiceId);
    expect(Number((await as(m.f, () => getInvoice(draftId, m.f.actor))).effectiveTaxRate ?? NaN)).toBe(0);
    await issue(m, draftId);
    expect((await row(draftId)).total).toBe('1000.00');
  });

  runDb('an invoice whose footer was never frozen keeps its signed rate, and gets the footer that it prints now', async () => {
    const m = await accepted('USD', 1000);
    await sys(() => db.update(invoices).set({ terms: null }).where(eq(invoices.id, m.invoiceId)));
    const draftId = await reissue(m, m.invoiceId);
    await issue(m, draftId);
    expect(await signed(draftId)).toMatchObject({ total: '1100.00', deposit: '550.00', footer: 'Footer of today' });
  });

  runDb.each([true, false])('an invoice from a quote and any other take over whether they are excluded from automatic payment (%s)', async (excluded) => {
    const m = await accepted('USD', 1000);
    const plain = await as(m.f, () => createManualInvoice({ orgId: m.f.orgId }, m.f.actor));
    await as(m.f, () => addInvoiceLine(plain.id, { description: 'Work', quantity: 1, unitPrice: 1000, taxable: false, customerVisible: true } as never, m.f.actor));
    await issue(m, plain.id);
    for (const id of [m.invoiceId, plain.id]) {
      await sys(() => db.update(invoices).set({ autopayExcluded: excluded }).where(eq(invoices.id, id)));
      const draftId = await reissue(m, id);
      expect((await row(draftId)).autopayExcluded).toBe(excluded);
      await issue(m, draftId);
      expect(await row(draftId)).toMatchObject({ status: 'sent', autopayExcluded: excluded });
      expect((await row(id)).autopayExcluded).toBe(excluded);
    }
  });

  runDb('a payment on the old invoice still blocks the void', async () => {
    const m = await accepted('USD', 1000);
    await sys(() => db.insert(invoicePayments).values({ invoiceId: m.invoiceId, orgId: m.f.orgId, amount: '550.00', method: 'check', receivedAt: '2026-01-05' } as never));
    await expect(reissue(m, m.invoiceId)).rejects.toMatchObject({ status: 409, code: 'INVOICE_HAS_PAYMENTS' });
    expect((await row(m.invoiceId)).status).toBe('sent');
  });
});

describe('what leads to the invoice that counts now', () => {
  beforeEach(() => {
    stripe.create.mockReset().mockImplementation(async () => ({ id: `cs_${Math.random().toString(36).slice(2)}`, url: 'https://checkout.example.com/pay', payment_intent: null }));
  });

  runDb('the payment link of the quote charges the new invoice, and nothing while it is a draft', async () => {
    const m = await accepted('USD', 1000);
    stripe.account = `acct_${Math.random().toString(36).slice(2, 12)}`;
    await sys(() => db.insert(stripeConnectAccounts).values({ partnerId: m.f.partnerId, stripeAccountId: stripe.account, apiKey: 'enc:synthetic', keyLast4: 'test', livemode: false }));
    const draftId = await reissue(m, m.invoiceId);
    await expect(createQuotePayLink(m.quoteId, m.f.actor)).rejects.toMatchObject({ code: 'NOT_PAYABLE' });
    expect(stripe.create).not.toHaveBeenCalled();
    await issue(m, draftId);
    await expect(createQuotePayLink(m.quoteId, m.f.actor)).resolves.toMatchObject({ url: 'https://checkout.example.com/pay' });
    expect(stripe.create.mock.calls[0]![0].line_items[0].price_data.unit_amount).toBe(55000);
    expect(stripe.create.mock.calls[0]![0].metadata).toMatchObject({ invoice_id: draftId });
  });

  runDb.each([
    { currency: 'USD', price: 1000, deposit: '550.00', minor: 55000 },
    { currency: 'JPY', price: 10000, deposit: '5500.00', minor: 5500 },
  ])('the customer pays on the link of the quote: the old invoice, nothing while the new one is a draft, then the new one ($currency)', async ({ currency, price, deposit, minor }) => {
    const m = await accepted(currency, price);
    stripe.account = `acct_${Math.random().toString(36).slice(2, 12)}`;
    await sys(() => db.insert(stripeConnectAccounts).values({ partnerId: m.f.partnerId, stripeAccountId: stripe.account, apiKey: 'enc:synthetic', keyLast4: 'test', livemode: false }));
    const payment = async () => {
      const res = await customer.request(`/quotes/public/${m.token}/payment`);
      expect(res.status).toBe(200);
      return (await res.json() as { data: { payment: unknown } }).data.payment;
    };
    const pay = async () => {
      const res = await customer.request(`/quotes/public/${m.token}/pay`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      return { status: res.status, body: await res.json() };
    };
    expect(await payment()).toMatchObject({ amount: deposit, currencyCode: currency, isDeposit: true, invoiceNumber: (await row(m.invoiceId)).invoiceNumber });

    const draftId = await reissue(m, m.invoiceId);
    expect(await payment()).toBeNull();
    expect(await pay()).toMatchObject({ status: 409, body: { code: 'NOT_PAYABLE' } });
    expect(stripe.create).not.toHaveBeenCalled();

    await issue(m, draftId);
    expect(await payment()).toMatchObject({ amount: deposit, currencyCode: currency, isDeposit: true, invoiceNumber: (await row(draftId)).invoiceNumber });
    expect(await pay()).toEqual({ status: 200, body: { data: { url: 'https://checkout.example.com/pay' } } });
    expect(stripe.create).toHaveBeenCalledTimes(1);
    expect(stripe.create.mock.calls[0]![0]).toMatchObject({
      metadata: { invoice_id: draftId }, line_items: [{ price_data: { unit_amount: minor, currency: currency.toLowerCase() } }],
    });
  });

  runDb('the quote names the live invoice, and both invoices name each other and the quote', async () => {
    const m = await accepted('USD', 1000);
    signIn(m.f);
    expect((await get(`/quotes/${m.quoteId}`)).liveInvoice).toMatchObject({ id: m.invoiceId, status: 'sent' });
    const draftId = await reissue(m, m.invoiceId);
    const number = (await row(m.invoiceId)).invoiceNumber;
    expect((await get(`/quotes/${m.quoteId}`)).liveInvoice).toEqual({ id: draftId, invoiceNumber: null, status: 'draft' });
    expect((await get(`/invoices/${m.invoiceId}`)).source).toMatchObject({ fromQuote: true, replaces: null, replacedBy: { id: draftId, invoiceNumber: null } });
    expect((await get(`/invoices/${draftId}`)).invoice.replacesInvoiceId).toBe(m.invoiceId);
    expect((await get(`/invoices/${draftId}`)).source).toMatchObject({
      fromQuote: true, replaces: { id: m.invoiceId, invoiceNumber: number }, replacedBy: null, quote: { id: m.quoteId },
    });
    // Who may not read quotes, or invoices, is given no name of one.
    signIn(m.f, [{ resource: 'invoices', action: 'read' }]);
    expect((await get(`/invoices/${draftId}`)).source).toMatchObject({ fromQuote: true, quote: null });
    signIn(m.f, [{ resource: 'quotes', action: 'read' }]);
    expect((await get(`/quotes/${m.quoteId}`)).liveInvoice).toBeNull();
  });

  runDb('a void invoice without a replacement stays the invoice of the quote', async () => {
    const m = await accepted('USD', 1000);
    signIn(m.f);
    await as(m.f, () => voidInvoice(m.invoiceId, 'x', {}, m.f.actor));
    expect((await get(`/quotes/${m.quoteId}`)).liveInvoice).toMatchObject({ id: m.invoiceId, status: 'void' });
    await expect(createQuotePayLink(m.quoteId, m.f.actor)).rejects.toMatchObject({ code: 'NOT_PAYABLE' });
  });
});
