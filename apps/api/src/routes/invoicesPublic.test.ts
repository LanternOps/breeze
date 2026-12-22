const sentryCapture=vi.hoisted(()=>vi.fn());
vi.mock('../services/sentry',()=>({captureException:sentryCapture}));
const bankRoutes=vi.hoisted(()=>({setup:vi.fn(),collect:vi.fn(),offer:vi.fn(async()=>null)}));
vi.mock('../services/autopay/bankPayment',async original=>({
 ...await original<typeof import('../services/autopay/bankPayment')>(),
 startInvoiceBankSetup:bankRoutes.setup,collectAfterBankSetup:bankRoutes.collect,getBankAutopayOffer:bankRoutes.offer,
}));
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { createHash } from 'node:crypto';

// DB mock for the branding/lines/mapping reads (select chains resolve queued
// row sets; orderBy joins the chain for the lines query).
const { dbResults, ctx } = vi.hoisted(() => ({ dbResults: [] as unknown[][], ctx: { depth: 0 } }));
vi.mock('../db', () => {
  const makeChain = () => {
    const chain: Record<string, unknown> = {};
    for (const m of ['select', 'from', 'leftJoin', 'where', 'limit', 'orderBy', 'for']) chain[m] = vi.fn(() => chain);
    (chain as { then: unknown }).then = (resolve: (v: unknown) => unknown) =>
      Promise.resolve(dbResults.shift() ?? []).then(resolve);
    return chain;
  };
  return {
    db: makeChain(),
    getCurrentDbAccessContext: () => undefined,
    runOutsideDbContext: (fn: () => unknown) => fn(),
    // Tracks nesting so a test can prove the settle runs with NO context held (#7065).
    withSystemDbAccessContext: async (fn: () => Promise<unknown>) => {
      ctx.depth++;
      try { return await fn(); } finally { ctx.depth--; }
    },
  };
});

const { resolveMock, mintMock } = vi.hoisted(() => ({ resolveMock: vi.fn(), mintMock: vi.fn() }));
vi.mock('../services/invoiceLinkToken', () => ({
  resolveInvoiceByLinkToken: resolveMock,
  getOrMintInvoiceLink: mintMock,
  buildPublicInvoiceUrl: (t: string) => `https://portal.example.test/portal/invoice/${t}`,
}));

// #9585: the view reads availability on its own system-context connection; the
// second-connection variant must never run inside that open transaction.
const { onlinePayMock, nestedOnlinePayMock, onlinePayDepths } = vi.hoisted(() => {
  const depths: number[] = [];
  return { onlinePayMock: vi.fn(), nestedOnlinePayMock: vi.fn(), onlinePayDepths: depths };
});
vi.mock('../services/partnerStripe', () => ({
  isPartnerOnlinePaymentAvailable: nestedOnlinePayMock,
  isPartnerOnlinePaymentAvailableOnCallerConnection: onlinePayMock,
}));

const { markViewedMock } = vi.hoisted(() => ({ markViewedMock: vi.fn() }));
vi.mock('../services/invoiceService', async (importActual) => {
  const actual = await importActual<typeof import('../services/invoiceService')>();
  return {
    ...actual,
    markViewed: markViewedMock,
  };
});

const { inFlightMock, releaseMock, customerAutopayMock, offerMock } = vi.hoisted(() => ({ inFlightMock: vi.fn(), releaseMock: vi.fn(),
  customerAutopayMock: vi.fn(async () => ({ enrolled: false, status: null })), offerMock: vi.fn(async () => null) }));
vi.mock('../services/autopay/customerInvoiceStatus', () => ({ getCustomerInvoiceAutopay: customerAutopayMock }));
vi.mock('../services/autopay/confirmPayment', () => ({ releaseInvoiceConfirmation: releaseMock }));
vi.mock('../services/autopay/reservation', () => ({ readInFlightCollection: inFlightMock }));

const { payLinkMock } = vi.hoisted(() => ({ payLinkMock: vi.fn() }));
vi.mock('../services/invoiceCheckout', () => ({ createInvoicePayLink: payLinkMock }));

const { settleMock, HeldCtxError } = vi.hoisted(() => ({
  settleMock: vi.fn(),
  HeldCtxError: class HeldDbContextForStripeError extends Error {},
}));
vi.mock('../services/stripeSettle', () => ({ settleCheckoutSession: settleMock, HeldDbContextForStripeError: HeldCtxError }));

const { getPdfMock, renderPdfMock } = vi.hoisted(() => ({ getPdfMock: vi.fn(), renderPdfMock: vi.fn() }));
vi.mock('../services/invoicePdf', () => ({
  getInvoicePdf: getPdfMock, renderInvoicePdf: renderPdfMock,
  // The db is mocked, so the ticket-label expression is never compiled here;
  // the snapshot semantics are covered by invoiceTicketLabelSnapshot.integration
  // and invoiceTicketHeaderSnapshot.integration.
  invoiceLineTicketNumberSql: vi.fn(() => 'ticket_label_sql'),
  invoiceLineTicketSubjectSql: vi.fn(() => 'ticket_subject_sql'),
  invoiceLineTicketCategorySql: vi.fn(() => 'ticket_category_sql'),
}));

vi.mock('../services/portalUrl', () => ({ portalBase: () => 'https://portal.example.test/portal' }));
vi.mock('../services/redis', () => ({ getRedis: () => null })); // limiter fails open
vi.mock('../services/documentThemes', () => ({
  resolveThemeId: (t: unknown) => t ?? 'classic',
  resolvePageSize: (p: unknown) => p ?? 'letter',
  resolvePartnerPageSize: (p: { documentPageSize?: unknown } | null | undefined) => p?.documentPageSize ?? 'letter',
}));

// Org-lifecycle gate (Wave 4 review fix C-A.1): each handler runs one extra
// system-context org-status read. Stubbed OPEN by default so it does not
// consume the FIFO dbResults queue; the gate's own query is covered by
// services/publicLinkOrgGate.test.ts and the 410s are pinned below.
vi.mock('../services/publicLinkOrgGate', async (importActual) => {
  const actual = await importActual<typeof import('../services/publicLinkOrgGate')>();
  return {
    ...actual,
    resolveOrgLinkGate: vi.fn(async () => actual.PUBLIC_LINK_ORG_GATE_OPEN),
  };
});

import { invoicesPublicRoutes } from './invoicesPublic';
import { db } from '../db';
import { InvoiceServiceError } from '../services/invoiceTypes';
import { resolveOrgLinkGate, PUBLIC_LINK_ORG_UNAVAILABLE } from '../services/publicLinkOrgGate';

const TOKEN = 'A'.repeat(43);
const INV_ID = '11111111-1111-1111-1111-111111111111';
const ORG_ID = '22222222-2222-2222-2222-222222222222';

function invoice(overrides: Record<string, unknown> = {}) {
  return {
    id: INV_ID, orgId: ORG_ID, partnerId: 'p1',
    invoiceNumber: 'INV-2026-0007', status: 'sent',
    currencyCode: 'USD', dueDate: '2026-09-01',
    total: '100.00', amountPaid: '0.00', balance: '100.00', depositDue: null,
    paidAt: null, replacedByInvoiceId: null,
    publicLinkTokenHash: 'h', publicLinkTokenCt: 'ct',
    publicLinkExpiresAt: new Date(Date.now() + 3600_000),
    ...overrides,
  };
}

const PARTNER_ROW = [{ name: 'Lantern MSP', billingEmail: 'billing@lantern.test', documentTheme: null, documentPageSize: null }];
const BRAND_ROW = [{ logoUrl: null, primaryColor: null }];

function app() {
  const a = new Hono();
  a.route('/invoices/public', invoicesPublicRoutes);
  return a;
}

// The browser that pressed Pay holds this value in its return cookie; the
// session mapping stores its SHA-256.
const BIND = 'b'.repeat(64);
const BIND_HASH = createHash('sha256').update(BIND).digest('hex');
const BIND_COOKIE = `breeze_checkout_return=${BIND}`;

beforeEach(() => {
  vi.clearAllMocks();
  dbResults.length = 0;
  resolveMock.mockResolvedValue(null);
  onlinePayDepths.length = 0;
  onlinePayMock.mockImplementation(async () => { onlinePayDepths.push(ctx.depth); return true; });
  nestedOnlinePayMock.mockResolvedValue(true);
  inFlightMock.mockResolvedValue({ inProgress: false, amount: '0.00' });
  settleMock.mockResolvedValue({ settled: true, invoiceId: INV_ID });
  mintMock.mockResolvedValue({ token: TOKEN, expiresAt: new Date(), origin: 'reproduced' });
});

describe('GET /invoices/public/:token', () => {
  it('401s with ONE generic message for an unknown token', async () => {
    const res = await app().request(`/invoices/public/${TOKEN}`);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'This link is invalid or has expired' });
  });

  it('is NOT payable when the partner has no online payment set up (#7509)', async () => {
    onlinePayMock.mockResolvedValue(false);
    resolveMock.mockResolvedValue(invoice());
    dbResults.push([{ id: 'l1', name: 'RMM seat', quantity: '5' }], PARTNER_ROW, BRAND_ROW);
    const { data } = await (await app().request(`/invoices/public/${TOKEN}`)).json();
    expect(data.payable).toBe(false);
    expect(data.chargeNow).toMatchObject({ amount: '100.00' }); // amounts still shown
  });

  // #3803 item 8: the mint refuses a balance the currency cannot express, so the
  // view must not offer a Pay CTA for it (the page shows "online payment
  // unavailable" instead). The exact amount owed is still displayed.
  it('is NOT payable for a legacy JPY balance the currency cannot express', async () => {
    resolveMock.mockResolvedValue(invoice({ currencyCode: 'JPY', total: '1000.50', balance: '1000.50' }));
    dbResults.push([{ id: 'l1', name: 'RMM seat', quantity: '5' }], PARTNER_ROW, BRAND_ROW);
    const { data } = await (await app().request(`/invoices/public/${TOKEN}`)).json();
    expect(data.payable).toBe(false);
    expect(data.chargeNow).toMatchObject({ amount: '1000.50', isDeposit: false });
  });

  it('shows the amount the Checkout will charge for a zero-decimal invoice (currency-aware, not USD rounding)', async () => {
    resolveMock.mockResolvedValue(invoice({ currencyCode: 'JPY', total: '2000.00', balance: '2000.00', depositDue: '1000.50' }));
    dbResults.push([{ id: 'l1', name: 'RMM seat', quantity: '5' }], PARTNER_ROW, BRAND_ROW);
    const { data } = await (await app().request(`/invoices/public/${TOKEN}`)).json();
    expect(data.payable).toBe(true);
    expect(data.chargeNow).toMatchObject({ amount: '1001.00', isDeposit: true });
  });

  it('reads online-payment availability on the view\'s own system-context connection, never a nested one (#9585)', async () => {
    resolveMock.mockResolvedValue(invoice());
    dbResults.push([{ id: 'l1', name: 'RMM seat', quantity: '5' }], PARTNER_ROW, BRAND_ROW);
    const { data } = await (await app().request(`/invoices/public/${TOKEN}`)).json();
    expect(data.payable).toBe(true);
    expect(onlinePayMock).toHaveBeenCalledWith('p1');
    // Exactly one system context is open around the read: the handler's own.
    expect(onlinePayDepths).toEqual([1]);
    expect(nestedOnlinePayMock).not.toHaveBeenCalled();
  });

  it('returns the customer view with chargeNow + payable and stamps viewed', async () => {
    resolveMock.mockResolvedValue(invoice());
    dbResults.push([{ id: 'l1', name: 'RMM seat', quantity: '5' }], PARTNER_ROW, BRAND_ROW);
    const res = await app().request(`/invoices/public/${TOKEN}`);
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.payable).toBe(true);
    expect(data.chargeNow).toMatchObject({ amount: '100.00' });
    expect(data.invoice.invoiceNumber).toBe('INV-2026-0007');
    expect(data.branding.partnerName).toBe('Lantern MSP');
    expect(markViewedMock).toHaveBeenCalledWith(INV_ID, ORG_ID);
  });

  it('reports an in-flight autopay collection from the server-side reservation (#7824)', async () => {
    resolveMock.mockResolvedValue(invoice());
    inFlightMock.mockResolvedValue({ inProgress: true, amount: '100.00' });
    dbResults.push([{ id: 'l1', name: 'RMM seat', quantity: '5' }], PARTNER_ROW, BRAND_ROW);
    const { data } = await (await app().request(`/invoices/public/${TOKEN}`)).json();
    expect(data.collectionInProgress).toEqual({ amount: '100.00', actionRequired: false });
    expect(inFlightMock).toHaveBeenCalledWith(expect.anything(), INV_ID);
  });

  it('tells the customer when the in-flight autopay payment is waiting on their bank', async () => {
    resolveMock.mockResolvedValue(invoice());
    inFlightMock.mockResolvedValue({ inProgress: true, amount: '100.00', actionRequired: true });
    dbResults.push([{ id: 'l1', name: 'RMM seat', quantity: '5' }], PARTNER_ROW, BRAND_ROW);
    const { data } = await (await app().request(`/invoices/public/${TOKEN}`)).json();
    expect(data.collectionInProgress).toEqual({ amount: '100.00', actionRequired: true });
  });

  it('reports collectionInProgress=null when nothing is in flight (#7824)', async () => {
    resolveMock.mockResolvedValue(invoice());
    dbResults.push([], PARTNER_ROW, BRAND_ROW);
    const { data } = await (await app().request(`/invoices/public/${TOKEN}`)).json();
    expect(data.collectionInProgress).toBeNull();
  });

  it('a void invoice carries no collection state (#7824)', async () => {
    resolveMock.mockResolvedValue(invoice({ status: 'void' }));
    dbResults.push(PARTNER_ROW, BRAND_ROW);
    const { data } = await (await app().request(`/invoices/public/${TOKEN}`)).json();
    expect(data.collectionInProgress ?? null).toBeNull();
    expect(inFlightMock).not.toHaveBeenCalled();
  });

  // #6227: an issued invoice renders the presentation frozen at issue, not the
  // partner's live default (settings audit rule 6).
  it("renders the invoice's frozen theme/page size, not the partner's current ones", async () => {
    resolveMock.mockResolvedValue(invoice({ documentTheme: 'condensed', documentPageSize: 'letter' }));
    dbResults.push(
      [{ id: 'l1', name: 'RMM seat', quantity: '5' }],
      [{ ...PARTNER_ROW[0], documentTheme: 'classic', documentPageSize: 'a4' }],
      BRAND_ROW,
    );
    const res = await app().request(`/invoices/public/${TOKEN}`);
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.branding).toMatchObject({ theme: 'condensed', pageSize: 'letter' });
  });

  it('a void invoice also keeps its frozen presentation', async () => {
    resolveMock.mockResolvedValue(invoice({ status: 'void', documentTheme: 'condensed', documentPageSize: 'letter' }));
    dbResults.push([{ ...PARTNER_ROW[0], documentTheme: 'classic', documentPageSize: 'a4' }], BRAND_ROW);
    const res = await app().request(`/invoices/public/${TOKEN}`);
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.branding).toMatchObject({ theme: 'condensed', pageSize: 'letter' });
  });

  it('a void invoice falls back to the partner Branding logo/colour (#9676)', async () => {
    resolveMock.mockResolvedValue(invoice({ status: 'void' }));
    dbResults.push(
      [{ ...PARTNER_ROW[0], settings: { branding: { logoUrl: 'https://cdn.example.test/p.png', primaryColor: '#112233' } } }],
      [{ logoUrl: null, primaryColor: null }],
    );
    const { data } = await (await app().request(`/invoices/public/${TOKEN}`)).json();
    expect(data.branding).toMatchObject({ logoUrl: 'https://cdn.example.test/p.png', primaryColor: '#112233' });
  });

  // #5856: the route selects ticketId/ticketSubject for grouping, but the wire
  // DTO is the customer projection — ticket number + category only.
  it('carries ticket number and category but never ticketId or subject', async () => {
    resolveMock.mockResolvedValue(invoice());
    dbResults.push([{
      id: 'l1', ticketId: 'tk-internal-uuid', ticketNumber: 'T-9', ticketSubject: 'Internal subject', ticketCategory: 'Hardware',
      name: 'Repair', description: 'Replaced rollers', quantity: '1.00', unitPrice: '90.00',
      taxable: true, lineTotal: '90.00', workedMinutes: null,
    }], PARTNER_ROW, BRAND_ROW);
    const res = await app().request(`/invoices/public/${TOKEN}`);
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.lines[0]).toMatchObject({ ticketNumber: 'T-9', ticketCategory: 'Hardware', name: 'Repair' });
    expect(data.lines[0]).not.toHaveProperty('ticketId');
    expect(data.lines[0]).not.toHaveProperty('ticketSubject');
  });

  // #8604: the public link applies the invoice's FROZEN line-detail toggles
  // server-side — a withheld note never reaches the customer payload.
  it('applies the frozen line detail: date + per-day carried, note and worked time withheld', async () => {
    resolveMock.mockResolvedValue(invoice({ lineGrouping: 'day', lineShowDate: true, lineShowNote: false, lineShowWorkedTime: false }));
    dbResults.push([{
      id: 'l1', ticketId: null, ticketNumber: null, ticketCategory: null, name: null, description: 'Diagnosed paper jam',
      quantity: '1.50', unitPrice: '100.00', taxable: false, lineTotal: '150.00', workedMinutes: 110,
      sourceType: 'time_entry', workDate: '2026-09-16',
    }], PARTNER_ROW, BRAND_ROW);
    const { data } = await (await app().request(`/invoices/public/${TOKEN}`)).json();
    expect(data.invoice.lineGrouping).toBe('day');
    expect(data.lines[0]).toMatchObject({ name: 'Labor', description: '', workedMinutes: null, workDate: '2026-09-16' });
    expect(data.lines[0]).not.toHaveProperty('sourceType');
    expect(JSON.stringify(data)).not.toContain('Diagnosed paper jam');
  });

  it('an invoice issued before #8604 (NULL columns) keeps the default customer view', async () => {
    resolveMock.mockResolvedValue(invoice());
    dbResults.push([{
      id: 'l1', ticketId: null, ticketNumber: null, ticketCategory: null, name: null, description: 'Diagnosed paper jam',
      quantity: '1.50', unitPrice: '100.00', taxable: false, lineTotal: '150.00', workedMinutes: 110,
      sourceType: 'time_entry', workDate: '2026-09-16',
    }], PARTNER_ROW, BRAND_ROW);
    const { data } = await (await app().request(`/invoices/public/${TOKEN}`)).json();
    expect(data.invoice.lineGrouping).toBe('entry');
    expect(data.lines[0]).toMatchObject({ name: null, description: 'Diagnosed paper jam', workedMinutes: 110, workDate: null });
  });

  it('renders the calm no-amounts state for a void invoice', async () => {
    resolveMock.mockResolvedValue(invoice({ status: 'void', replacedByInvoiceId: 'r1' }));
    dbResults.push(PARTNER_ROW, BRAND_ROW);
    const res = await app().request(`/invoices/public/${TOKEN}`);
    const { data } = await res.json();
    expect(data).toMatchObject({ payable: false, chargeNow: null, lines: [] });
    expect(data.invoice).toEqual({ id: INV_ID, invoiceNumber: 'INV-2026-0007', status: 'void', replaced: true });
    // No amounts anywhere in the void payload.
    expect(JSON.stringify(data.invoice)).not.toContain('100.00');
    expect(markViewedMock).not.toHaveBeenCalled();
  });

  it('a paid invoice resolves but is not payable', async () => {
    resolveMock.mockResolvedValue(invoice({ status: 'paid', balance: '0.00', paidAt: new Date() }));
    dbResults.push([], PARTNER_ROW, BRAND_ROW);
    const { data } = await (await app().request(`/invoices/public/${TOKEN}`)).json();
    expect(data.payable).toBe(false);
  });

  it('sets the capability-url hardening headers', async () => {
    const res = await app().request(`/invoices/public/${TOKEN}`);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('x-robots-tag')).toContain('noindex');
  });
});

describe('POST /invoices/public/:token/pay', () => {
  it.each([
    ['stale disclosure', 409, 'The terms changed. Review them and try again.', 'INVALID_STATE'],
    ['unavailable enrollment', 409, 'Request automatic payments first', 'INVALID_STATE'],
    ['disabled rollout', 404, 'Automatic payments unavailable', 'autopay_not_enabled'],
  ] as const)('pay preserves the customer response for %s', async (_case, status, message, code) => {
    resolveMock.mockResolvedValue(invoice());
    payLinkMock.mockRejectedValueOnce(new InvoiceServiceError(message, status, 'INVALID_STATE'));
    const res = await app().request(`/invoices/public/${TOKEN}/pay`, { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ saveForAutopay: true, consentAccepted: true, disclosureHash: 'a'.repeat(64) }) });
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error: code === 'autopay_not_enabled' ? 'Automatic payments are not enabled' : message, code });
    expect(payLinkMock).toHaveBeenCalledTimes(1);
  });

  const post = (token = TOKEN) => app().request(`/invoices/public/${token}/pay`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });

  it('401s for an unknown token', async () => {
    expect((await post()).status).toBe(401);
    expect(payLinkMock).not.toHaveBeenCalled();
  });

  it('rejects a non-JSON request shape', async () => {
    resolveMock.mockResolvedValue(invoice());
    const res = await app().request(`/invoices/public/${TOKEN}/pay`, { method: 'POST' });
    expect(res.status).toBe(400);
    expect(payLinkMock).not.toHaveBeenCalled();
  });

  it('mints checkout with session-id-only return urls and the _pub idempotency family', async () => {
    resolveMock.mockResolvedValue(invoice());
    payLinkMock.mockResolvedValue({ url: 'https://checkout.stripe.com/c/x' });
    const res = await post();
    expect(res.status).toBe(200);
    expect((await res.json()).data.url).toContain('checkout.stripe.com');
    const [id, actor, urls] = payLinkMock.mock.calls[0]!;
    expect(id).toBe(INV_ID);
    expect(actor).toEqual({ userId: null, partnerId: null, accessibleOrgIds: [ORG_ID] });
    expect(urls.idempotencySuffix).toBe('_pub');
    // The durable bearer token must never reach Stripe.
    expect(urls.successUrl).not.toContain(TOKEN);
    expect(urls.cancelUrl).not.toContain(TOKEN);
    expect(urls.successUrl).toContain('/invoice/return?session_id={CHECKOUT_SESSION_ID}');
  });

  it('hands the producer the reset time read with the link, so a later reset cannot be crossed', async () => {
    const resetAt = new Date('2026-12-01T10:00:00.000Z');
    resolveMock.mockResolvedValue(invoice({ publicLinkResetAt: resetAt }));
    payLinkMock.mockResolvedValue({ url: 'https://checkout.stripe.com/c/x' });
    expect((await post()).status).toBe(200);
    expect(payLinkMock.mock.calls[0]![3]).toEqual({ billingGate: false, linkResetBaseline: resetAt, returnBindingHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    resolveMock.mockResolvedValue(invoice({ publicLinkResetAt: null }));
    payLinkMock.mockClear();
    expect((await post()).status).toBe(200);
    expect(payLinkMock.mock.calls[0]![3]).toEqual({ billingGate: false, linkResetBaseline: null, returnBindingHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  it('gives the paying browser an http-only return cookie and stores its hash with the session', async () => {
    resolveMock.mockResolvedValue(invoice());
    payLinkMock.mockResolvedValue({ url: 'https://checkout.stripe.com/c/x' });
    const res = await post();
    expect(res.status).toBe(200);
    const cookie = res.headers.get('set-cookie') ?? '';
    const value = /^breeze_checkout_return=([0-9a-f]{64});/.exec(cookie)?.[1];
    expect(value).toBeDefined();
    expect(cookie).toContain('Max-Age=7200');
    expect(cookie).toContain('Path=/');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).not.toContain('Secure');
    expect(payLinkMock.mock.calls[0]![3]).toMatchObject({ returnBindingHash: createHash('sha256').update(value!).digest('hex') });
  });

  it('keeps the browser\'s host-only return cookie on a second Pay, so a reused Checkout page still matches', async () => {
    resolveMock.mockResolvedValue(invoice());
    payLinkMock.mockResolvedValue({ url: 'https://checkout.stripe.com/c/x' });
    const res = await app().request(`https://portal.example.test/invoices/public/${TOKEN}/pay`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: `__Host-${BIND_COOKIE}` }, body: '{}',
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toContain(`__Host-breeze_checkout_return=${BIND};`);
    expect(payLinkMock.mock.calls[0]![3]).toMatchObject({ returnBindingHash: BIND_HASH });
  });

  it('over plain HTTP, never reuses a return cookie the browser presents', async () => {
    resolveMock.mockResolvedValue(invoice());
    payLinkMock.mockResolvedValue({ url: 'https://checkout.stripe.com/c/x' });
    const res = await app().request(`/invoices/public/${TOKEN}/pay`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: BIND_COOKIE }, body: '{}',
    });
    expect(res.status).toBe(200);
    const value = /^breeze_checkout_return=([0-9a-f]{64});/.exec(res.headers.get('set-cookie') ?? '')?.[1];
    expect(value).toBeDefined();
    expect(value).not.toBe(BIND);
    expect(payLinkMock.mock.calls[0]![3].returnBindingHash).not.toBe(BIND_HASH);
  });

  it('replaces a return cookie that is not one it issued', async () => {
    resolveMock.mockResolvedValue(invoice());
    payLinkMock.mockResolvedValue({ url: 'https://checkout.stripe.com/c/x' });
    const res = await app().request(`/invoices/public/${TOKEN}/pay`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: 'breeze_checkout_return=chosen' }, body: '{}',
    });
    expect(res.headers.get('set-cookie')).not.toContain('breeze_checkout_return=chosen');
    expect(payLinkMock.mock.calls[0]![3].returnBindingHash).not.toBe(createHash('sha256').update('chosen').digest('hex'));
  });

  it('over HTTPS the return cookie is Secure and host-only', async () => {
    resolveMock.mockResolvedValue(invoice());
    payLinkMock.mockResolvedValue({ url: 'https://checkout.stripe.com/c/x' });
    const res = await app().request(`https://portal.example.test/invoices/public/${TOKEN}/pay`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    const cookie = res.headers.get('set-cookie') ?? '';
    expect(cookie).toMatch(/^__Host-breeze_checkout_return=[0-9a-f]{64};/);
    expect(cookie).toContain('Secure');
    expect(cookie).not.toContain('Domain=');
  });

  it('answers a link reset during the request with the generic invalid-link response', async () => {
    resolveMock.mockResolvedValue(invoice());
    payLinkMock.mockRejectedValue(new InvoiceServiceError('reset', 409, 'INVOICE_LINK_RESET'));
    const res = await post();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'This link is invalid or has expired' });
  });

  it('answers a link reset with exactly the headers of an unknown link, return cookie included', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const unknown = await post();
    resolveMock.mockResolvedValue(invoice());
    payLinkMock.mockRejectedValueOnce(new InvoiceServiceError('reset', 409, 'INVOICE_LINK_RESET'));
    const resetDuring = await post();
    resolveMock.mockResolvedValueOnce(invoice()).mockResolvedValueOnce(null);
    payLinkMock.mockRejectedValueOnce(new InvoiceServiceError('still being revoked', 409, 'STRIPE_REVOCATION_PENDING'));
    const resetWhileOpening = await post();
    warn.mockRestore();
    expect(unknown.status).toBe(401);
    expect(unknown.headers.get('set-cookie')).toBeNull();
    for (const res of [resetDuring, resetWhileOpening]) {
      expect(res.status).toBe(401);
      expect([...res.headers.entries()]).toEqual([...unknown.headers.entries()]);
    }
  });

  it('sets the return cookie only when a Checkout page was opened', async () => {
    resolveMock.mockResolvedValue(invoice());
    payLinkMock.mockRejectedValue(new InvoiceServiceError('A payment is already processing', 409, 'COLLECTION_IN_PROGRESS'));
    const res = await post();
    expect(res.status).toBe(409);
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('answers a link reset that ended its new Checkout page with the generic invalid-link response', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    resolveMock.mockResolvedValueOnce(invoice({ publicLinkResetAt: null }));
    // Re-read after the refusal: the link the request presented no longer opens the invoice.
    resolveMock.mockResolvedValueOnce(null);
    payLinkMock.mockRejectedValue(new InvoiceServiceError('still being revoked', 409, 'STRIPE_REVOCATION_PENDING'));
    const res = await post();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'This link is invalid or has expired' });
    // The reason stays in the server log.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('link reset'), expect.objectContaining({ invoiceId: INV_ID }));
    warn.mockRestore();
  });

  it('keeps the revocation-pending answer when the link presented is still the current one', async () => {
    const resetAt = new Date('2026-12-01T10:00:00.000Z');
    resolveMock.mockReset();
    resolveMock.mockResolvedValue(invoice({ publicLinkResetAt: resetAt }));
    payLinkMock.mockRejectedValue(new InvoiceServiceError('still being revoked', 409, 'STRIPE_REVOCATION_PENDING'));
    const res = await post();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('STRIPE_REVOCATION_PENDING');
  });

  it('maps STRIPE_NOT_CONNECTED to customer-facing wording', async () => {
    resolveMock.mockResolvedValue(invoice());
    payLinkMock.mockRejectedValue(new InvoiceServiceError('connect Stripe first', 409, 'STRIPE_NOT_CONNECTED'));
    const res = await post();
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain('contact the sender');
    expect(body.error).not.toContain('Stripe');
  });

  it('maps STRIPE_CURRENCY_UNSUPPORTED to customer-safe wording (no account-setup detail)', async () => {
    resolveMock.mockResolvedValue(invoice({ currencyCode: 'CHF' }));
    payLinkMock.mockRejectedValue(new InvoiceServiceError(
      'Your Stripe account cannot accept payments in CHF. Enable CHF in your Stripe Dashboard.', 409, 'STRIPE_CURRENCY_UNSUPPORTED'));
    const res = await post();
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toEqual({
      error: 'Online payment is not available for this invoice — please contact the sender.',
      code: 'STRIPE_CURRENCY_UNSUPPORTED',
    });
    expect(body.error).not.toContain('Stripe');
  });

  it('returns only { data: { url } } — the partner currency-mismatch warning never reaches the customer', async () => {
    resolveMock.mockResolvedValue(invoice({ currencyCode: 'EUR' }));
    payLinkMock.mockResolvedValue({
      url: 'https://checkout.stripe.com/c/x',
      warning: { code: 'CURRENCY_DIFFERS_FROM_STRIPE_ACCOUNT', documentCurrency: 'EUR', accountCurrency: 'USD', message: 'FX spread' },
    });
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { url: 'https://checkout.stripe.com/c/x' } });
  });

  it('passes through NOT_PAYABLE', async () => {
    resolveMock.mockResolvedValue(invoice({ status: 'paid' }));
    payLinkMock.mockRejectedValue(new InvoiceServiceError('Invoice is not payable', 409, 'NOT_PAYABLE'));
    const res = await post();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('NOT_PAYABLE');
  });
});

describe('POST /invoices/public/:token/autopay-confirmation', () => {
  const post = (init: RequestInit = { headers: { 'content-type': 'application/json' }, body: '{}' }) =>
    app().request(`/invoices/public/${TOKEN}/autopay-confirmation`, { method: 'POST', ...init });

  it('cancels the off-session payment for the token\'s own invoice with no DB context held', async () => {
    resolveMock.mockResolvedValue(invoice());
    releaseMock.mockImplementation(async () => { expect(ctx.depth).toBe(0); return { outcome: 'released' }; });
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { outcome: 'released' } });
    expect(releaseMock).toHaveBeenCalledWith({ invoiceId: INV_ID, orgId: ORG_ID });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('401s for an unknown token and never reaches Stripe', async () => {
    expect((await post()).status).toBe(401);
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it('rejects a non-JSON request shape', async () => {
    resolveMock.mockResolvedValue(invoice());
    expect((await post({})).status).toBe(400);
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it('returns the customer-safe refusal when the cancellation has not landed', async () => {
    resolveMock.mockResolvedValue(invoice());
    releaseMock.mockRejectedValue(new InvoiceServiceError('Payment is still processing', 409, 'INVALID_STATE'));
    const res = await post();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Payment is still processing', code: 'INVALID_STATE' });
  });
});

describe('POST /invoices/public/settle-return', () => {
  const post = (sessionId = 'cs_test_123') => app().request('/invoices/public/settle-return', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId }),
  });

  it('404s for a session we did not create', async () => {
    dbResults.push([]); // no mapping row
    expect((await post()).status).toBe(404);
    expect(settleMock).not.toHaveBeenCalled();
  });

  it('settles a pending mapping and returns the canonical public url', async () => {
    const mapping = {
      invoiceId: INV_ID, status: 'pending', createdAt: new Date(Date.now() - 60_000),
      revocationState: 'active', providerExpiresAt: new Date(Date.now() + 22 * 3600_000),
      checkoutReturnBindingHash: BIND_HASH,
    };
    // Read once to authorize the return, once more just before the link is issued.
    dbResults.push([mapping], [invoice()], [mapping], [invoice()], [mapping]);
    const res = await app().request('/invoices/public/settle-return', {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: BIND_COOKIE },
      body: JSON.stringify({ sessionId: 'cs_test_123' }),
    });
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.settled).toBe(true);
    expect(data.publicUrl).toBe(`https://portal.example.test/portal/invoice/${TOKEN}`);
    expect(settleMock).toHaveBeenCalledWith('p1', 'cs_test_123');
  });

  it('settles with NO DB context held — the Stripe call must not span a transaction (#7065)', async () => {
    dbResults.push([{ invoiceId: INV_ID, status: 'pending', updatedAt: new Date() }]);
    dbResults.push([invoice()]);
    let depthAtSettle = -1;
    settleMock.mockImplementation(async () => { depthAtSettle = ctx.depth; return { settled: true, invoiceId: INV_ID }; });
    const res = await post();
    expect(res.status).toBe(200);
    expect(depthAtSettle).toBe(0);
  });

  it('reports unsettled (not an error) when instant settle hiccups', async () => {
    dbResults.push([{ invoiceId: INV_ID, status: 'pending', updatedAt: new Date() }]);
    dbResults.push([invoice()]);
    settleMock.mockRejectedValue(new Error('stripe down'));
    const res = await post();
    expect(res.status).toBe(200);
    expect((await res.json()).data.settled).toBe(false);
  });

  it('does NOT swallow the held-DB-context assertion as "still confirming" (#7065)', async () => {
    dbResults.push([{ invoiceId: INV_ID, status: 'pending', updatedAt: new Date() }]);
    dbResults.push([invoice()]);
    settleMock.mockRejectedValue(new HeldCtxError('held'));
    const res = await post();
    expect(res.status).toBe(500);
  });

  it('does not hand out the url for a stale, already-settled session', async () => {
    dbResults.push([{
      invoiceId: INV_ID, status: 'succeeded', updatedAt: new Date(Date.now() - 2 * 3600_000),
      createdAt: new Date(Date.now() - 3 * 3600_000), revocationState: 'active', providerExpiresAt: null,
    }]);
    dbResults.push([invoice()]);
    const res = await post();
    const { data } = await res.json();
    expect(data.settled).toBe(true);
    expect(data.publicUrl).toBeNull();
    // Already settled — no second settle call.
    expect(settleMock).not.toHaveBeenCalled();
  });

  it('a FAILED mapping is never reported settled (no false payment-received banner)', async () => {
    dbResults.push([{ invoiceId: INV_ID, status: 'failed', updatedAt: new Date() }]);
    dbResults.push([invoice()]);
    const res = await post();
    const { data } = await res.json();
    expect(data.settled).toBe(false);
    // Terminal non-success: no settle replay either.
    expect(settleMock).not.toHaveBeenCalled();
  });
});

describe('POST /invoices/public/settle-return — link exchange bounds', () => {
  // By default the return comes from the browser that pressed Pay.
  const post = (sessionId = 'cs_test_456', cookie: string | null = BIND_COOKIE, url = '/invoices/public/settle-return') => app().request(url, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify({ sessionId }),
  });
  const MIN = 60_000;
  // A Checkout mapping row as the route reads it. Defaults: a session opened
  // five minutes ago, still active, with Stripe's own expiry a day out.
  function session(overrides: Record<string, unknown> = {}) {
    return {
      invoiceId: INV_ID, status: 'pending', updatedAt: new Date(),
      createdAt: new Date(Date.now() - 5 * MIN),
      revocationState: 'active',
      providerExpiresAt: new Date(Date.now() + 22 * 60 * MIN),
      checkoutReturnBindingHash: BIND_HASH,
      ...overrides,
    };
  }
  // The route reads the session and its invoice once to authorize the return,
  // and again just before it hands out the link: session, invoice (locked),
  // then the session once more under that lock.
  function queue(mapping: Record<string, unknown>, inv: Record<string, unknown>, again = { mapping, inv }) {
    dbResults.push([mapping], [inv], [again.mapping], [again.inv], [again.mapping]);
  }

  it('locks the invoice row before it issues the link', async () => {
    queue(session(), invoice());
    const order: string[] = [];
    // The mocked chain: every builder method, `for` included, returns the chain.
    const chain = db as unknown as { for: ReturnType<typeof vi.fn> };
    chain.for.mockImplementationOnce(() => { order.push('lock'); return chain; });
    mintMock.mockImplementationOnce(async () => { order.push('mint'); return { token: TOKEN, expiresAt: new Date(), origin: 'reproduced' }; });
    await post();
    expect(chain.for).toHaveBeenCalledWith('update');
    expect(order).toEqual(['lock', 'mint']);
  });

  it('returns the link to a customer who just paid', async () => {
    queue(session(), invoice());
    const { data } = await (await post()).json();
    expect(data).toEqual({ settled: true, publicUrl: `https://portal.example.test/portal/invoice/${TOKEN}` });
  });

  it('returns the link to a customer who came back without paying', async () => {
    settleMock.mockResolvedValue({ settled: false, invoiceId: INV_ID });
    queue(session(), invoice());
    const { data } = await (await post()).json();
    expect(data).toEqual({ settled: false, publicUrl: `https://portal.example.test/portal/invoice/${TOKEN}` });
  });

  it('returns the link to a customer who cancelled out of a reused session', async () => {
    settleMock.mockResolvedValue({ settled: false, invoiceId: INV_ID });
    queue(session({ createdAt: new Date(Date.now() - 90 * MIN) }), invoice());
    const { data } = await (await post()).json();
    expect(data.publicUrl).toBe(`https://portal.example.test/portal/invoice/${TOKEN}`);
  });

  it('returns no link for a session opened longer ago than the return window', async () => {
    settleMock.mockResolvedValue({ settled: false, invoiceId: INV_ID });
    queue(session({ createdAt: new Date(Date.now() - 3 * 60 * MIN) }), invoice());
    const { data } = await (await post()).json();
    expect(data.publicUrl).toBeNull();
    expect(mintMock).not.toHaveBeenCalled();
  });

  it('returns no link for an old session even when it settles on this return', async () => {
    queue(session({ createdAt: new Date(Date.now() - 3 * 60 * MIN) }), invoice());
    const { data } = await (await post()).json();
    expect(data.settled).toBe(true);
    expect(data.publicUrl).toBeNull();
    expect(mintMock).not.toHaveBeenCalled();
  });

  it.each(['revocation_requested', 'revoked', 'revocation_blocked', 'charged_repair', 'legacy_unbounded'])(
    'returns no link for a session in revocation state %s', async (revocationState) => {
      settleMock.mockResolvedValue({ settled: false, invoiceId: INV_ID });
      queue(session({ revocationState }), invoice());
      const { data } = await (await post()).json();
      expect(data.publicUrl).toBeNull();
      expect(mintMock).not.toHaveBeenCalled();
    });

  it('returns no link for a session past its Checkout expiry', async () => {
    settleMock.mockResolvedValue({ settled: false, invoiceId: INV_ID });
    queue(session({ providerExpiresAt: new Date(Date.now() - MIN) }), invoice());
    const { data } = await (await post()).json();
    expect(data.publicUrl).toBeNull();
    expect(mintMock).not.toHaveBeenCalled();
  });

  it('returns no link when the invoice link was reset after the session was opened', async () => {
    settleMock.mockResolvedValue({ settled: false, invoiceId: INV_ID });
    queue(session(), invoice({ publicLinkResetAt: new Date(Date.now() - MIN) }));
    const { data } = await (await post()).json();
    expect(data.publicUrl).toBeNull();
    expect(mintMock).not.toHaveBeenCalled();
  });

  it('returns no link to a paid session when the link was reset after it was opened', async () => {
    queue(session({ status: 'succeeded' }), invoice({ publicLinkResetAt: new Date(Date.now() - MIN) }));
    const { data } = await (await post()).json();
    expect(data.settled).toBe(true);
    expect(data.publicUrl).toBeNull();
  });

  it('returns the link when the reset happened before the session was opened', async () => {
    queue(session(), invoice({ publicLinkResetAt: new Date(Date.now() - 30 * MIN) }));
    const { data } = await (await post()).json();
    expect(data.publicUrl).toBe(`https://portal.example.test/portal/invoice/${TOKEN}`);
  });

  it('returns no link when the session is revoked while the return is settling', async () => {
    settleMock.mockResolvedValue({ settled: false, invoiceId: INV_ID });
    queue(session(), invoice(), { mapping: session({ revocationState: 'revoked' }), inv: invoice() });
    const { data } = await (await post()).json();
    expect(data.publicUrl).toBeNull();
    expect(mintMock).not.toHaveBeenCalled();
  });

  it('returns no link when the link is reset while the return is settling', async () => {
    settleMock.mockResolvedValue({ settled: false, invoiceId: INV_ID });
    queue(session(), invoice(), { mapping: session(), inv: invoice({ publicLinkResetAt: new Date() }) });
    const { data } = await (await post()).json();
    expect(data.publicUrl).toBeNull();
    expect(mintMock).not.toHaveBeenCalled();
  });

  it('returns no link to a browser that holds no return cookie, and still settles', async () => {
    queue(session(), invoice());
    const { data } = await (await post('cs_test_456', null)).json();
    expect(data).toEqual({ settled: true, publicUrl: null });
    expect(settleMock).toHaveBeenCalledWith('p1', 'cs_test_456');
    expect(mintMock).not.toHaveBeenCalled();
  });

  it('returns no link to a browser whose return cookie belongs to another Pay', async () => {
    queue(session(), invoice());
    const { data } = await (await post('cs_test_456', `breeze_checkout_return=${'c'.repeat(64)}`)).json();
    expect(data.publicUrl).toBeNull();
    expect(mintMock).not.toHaveBeenCalled();
  });

  it('returns the link to the browser that pressed Pay, and again when it reloads the page', async () => {
    queue(session(), invoice());
    const first = (await (await post()).json()).data;
    settleMock.mockClear();
    queue(session({ status: 'succeeded' }), invoice());
    const reload = (await (await post()).json()).data;
    expect(first.publicUrl).toBe(`https://portal.example.test/portal/invoice/${TOKEN}`);
    expect(reload).toEqual({ settled: true, publicUrl: `https://portal.example.test/portal/invoice/${TOKEN}` });
  });

  it('returns no link for a session opened before browsers were tied to their returns', async () => {
    queue(session({ checkoutReturnBindingHash: null }), invoice());
    const { data } = await (await post()).json();
    expect(data).toEqual({ settled: true, publicUrl: null });
    expect(mintMock).not.toHaveBeenCalled();
  });

  it('returns no link for a session the signed-in portal opened (its own return page is authenticated)', async () => {
    // The portal Pay stores no browser binding; a cookie from a public Pay does not unlock it.
    queue(session({ checkoutReturnBindingHash: null, createdAt: new Date(Date.now() - MIN) }), invoice());
    const { data } = await (await post()).json();
    expect(data.publicUrl).toBeNull();
    expect(mintMock).not.toHaveBeenCalled();
  });

  it('over HTTPS, only the host-only return cookie counts', async () => {
    queue(session(), invoice());
    const plain = (await (await post('cs_test_456', BIND_COOKIE, 'https://portal.example.test/invoices/public/settle-return')).json()).data;
    expect(plain.publicUrl).toBeNull();
    dbResults.length = 0; // the refused return never reads the rows queued for issuing the link
    queue(session(), invoice());
    const hostOnly = (await (await post('cs_test_456', `__Host-${BIND_COOKIE}`, 'https://portal.example.test/invoices/public/settle-return')).json()).data;
    expect(hostOnly.publicUrl).toBe(`https://portal.example.test/portal/invoice/${TOKEN}`);
  });

  it('issues the link from the invoice row read just before it is handed out', async () => {
    const fresh = invoice({ publicLinkTokenHash: 'h2', publicLinkTokenCt: 'ct2' });
    queue(session(), invoice(), { mapping: session(), inv: fresh });
    await post();
    expect(mintMock).toHaveBeenCalledWith(expect.objectContaining({ publicLinkTokenHash: 'h2', publicLinkTokenCt: 'ct2' }));
  });
});

// ── org-lifecycle gate (Wave 4 review fix C-A.1)───────────────────────────
// The public invoice link is a DURABLE bearer capability, so it outlives an
// archive: without this gate an archived tenant keeps taking card payments for
// the whole retention window and then has the payment rows erased under it.
describe('invoicesPublic org-lifecycle gate', () => {
  const blocked = { orgId: ORG_ID, status: 'archived', partnerStatus: 'active', blocked: true };

  // vi.clearAllMocks() (global beforeEach) clears CALLS but not
  // implementations, so a mockResolvedValue set by one case would leak into
  // the next and quietly make the live-org case vacuous.
  beforeEach(() => {
    vi.mocked(resolveOrgLinkGate).mockResolvedValue({ orgId: null, status: null, partnerStatus: null, blocked: false });
  });

  it('410s the customer view for an archived org', async () => {
    resolveMock.mockResolvedValue(invoice());
    vi.mocked(resolveOrgLinkGate).mockResolvedValue(blocked);
    const res = await app().request(`/invoices/public/${TOKEN}`);
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual(PUBLIC_LINK_ORG_UNAVAILABLE);
    expect(markViewedMock).not.toHaveBeenCalled();
  });

  it('410s the PDF download for an archived org', async () => {
    resolveMock.mockResolvedValue(invoice());
    vi.mocked(resolveOrgLinkGate).mockResolvedValue(blocked);
    const res = await app().request(`/invoices/public/${TOKEN}/pdf`);
    expect(res.status).toBe(410);
    expect(getPdfMock).not.toHaveBeenCalled();
  });

  it('410s the pay-link mint for an archived org (no Stripe session)', async () => {
    resolveMock.mockResolvedValue(invoice());
    vi.mocked(resolveOrgLinkGate).mockResolvedValue(blocked);
    const res = await app().request(`/invoices/public/${TOKEN}/pay`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    expect(res.status).toBe(410);
    expect(payLinkMock).not.toHaveBeenCalled();
  });

  it('410s settle-return for an archived org WITHOUT settling', async () => {
    dbResults.push([{ invoiceId: INV_ID, status: 'pending', updatedAt: new Date() }]);
    dbResults.push([invoice()]);
    vi.mocked(resolveOrgLinkGate).mockResolvedValue(blocked);
    const res = await app().request('/invoices/public/settle-return', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'cs_test_123' }),
    });
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual(PUBLIC_LINK_ORG_UNAVAILABLE);
    expect(settleMock).not.toHaveBeenCalled();
    expect(mintMock).not.toHaveBeenCalled();
  });

  it('serves normally for a live org (the gate is not a blanket refusal)', async () => {
    resolveMock.mockResolvedValue(invoice());
    dbResults.push([], PARTNER_ROW, BRAND_ROW);
    const res = await app().request(`/invoices/public/${TOKEN}`);
    expect(res.status).toBe(200);
    expect(resolveOrgLinkGate).toHaveBeenCalledWith(ORG_ID);
  });
});

it('public pay returns the reservation conflict without exposing a payment URL', async () => {
  resolveMock.mockResolvedValue(invoice());
  payLinkMock.mockRejectedValueOnce(new InvoiceServiceError('A payment is already processing', 409, 'COLLECTION_IN_PROGRESS'));
  const response = await app().request(`/invoices/public/${TOKEN}/pay`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: 'A payment is already processing', code: 'COLLECTION_IN_PROGRESS' });
});

vi.mock('../services/autopay/payAndSave', async importOriginal => {
  const actual = await importOriginal<typeof import('../services/autopay/payAndSave')>();
  return { ...actual, getInvoiceAutopayOffer: offerMock };
});
describe('the invoice page learns how this invoice will be paid (D-4)', () => {
  const offer = { eligible: true, consentText: 'I authorize', consentVersion: 'v', disclosureHash: 'a'.repeat(64) };
  const scheduled = { state: 'scheduled', chargeDate: '2026-11-04', amount: '50.00', fee: '1.50', currency: 'USD',
    methodLabel: 'Visa credit card ending in 4242', methodType: 'card', reason: null, paidAt: null, canPayNow: true };
  it('carries the automatic-payment status and stops offering setup to an enrolled client', async () => {
    resolveMock.mockResolvedValue(invoice());
    offerMock.mockResolvedValueOnce(offer as never);
    customerAutopayMock.mockResolvedValueOnce({ enrolled: true, status: scheduled } as never);
    dbResults.push([], PARTNER_ROW, BRAND_ROW);
    const { data } = await (await app().request(`/invoices/public/${TOKEN}`)).json();
    expect(data.autopayStatus).toEqual(scheduled);
    expect(data.autopayEnrolled).toBe(true);
    expect(data.autopay).toBeNull();
    expect(customerAutopayMock).toHaveBeenCalledWith(expect.anything(), { invoiceId: INV_ID, orgId: ORG_ID });
  });
  it('keeps the save-card offer for a client who is not enrolled', async () => {
    resolveMock.mockResolvedValue(invoice());
    offerMock.mockResolvedValueOnce(offer as never);
    dbResults.push([], PARTNER_ROW, BRAND_ROW);
    const { data } = await (await app().request(`/invoices/public/${TOKEN}`)).json();
    expect(data.autopay).toEqual(offer);
    expect(data.autopayEnrolled).toBe(false);
    expect(data.autopayStatus).toBeNull();
  });
  // R9: the page still renders, but without knowing whether the client is enrolled it must not
  // offer setup or a bank payment that would replace their method: fail closed, and report it.
  it('still renders when the status read fails, offering nothing that saves a method', async () => {
    resolveMock.mockResolvedValue(invoice());
    offerMock.mockResolvedValueOnce(offer as never);
    bankRoutes.offer.mockResolvedValueOnce({ available: true } as never);
    customerAutopayMock.mockRejectedValueOnce(new Error('db down'));
    dbResults.push([], PARTNER_ROW, BRAND_ROW);
    const res = await app().request(`/invoices/public/${TOKEN}`);
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.autopayStatus).toBeNull();
    expect(data.autopay).toBeNull();
    expect(data.bankAutopay).toBeNull();
    expect(sentryCapture).toHaveBeenCalledWith(expect.objectContaining({ message: 'db down' }), undefined, expect.objectContaining({ autopay_phase: 'invoice_status' }));
  });
});
it('public invoice pay forwards only explicit card authorization', async () => {
  resolveMock.mockResolvedValue(invoice()); payLinkMock.mockResolvedValue({ url: 'https://checkout.stripe.com/c/cs_saved' });
  const res = await app().request(`/invoices/public/${TOKEN}/pay`, { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ saveForAutopay: true, consentAccepted: true, disclosureHash: 'a'.repeat(64) }) });
  expect(res.status).toBe(200);
  expect(payLinkMock).toHaveBeenCalledWith(INV_ID, expect.anything(), expect.objectContaining({
    saveForAutopay: true, consentAccepted: true, disclosureHash: 'a'.repeat(64),
  }), { billingGate: false, linkResetBaseline: null, returnBindingHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
});
it('public invoice pay refuses an unaccepted save request before Checkout', async () => {
  resolveMock.mockResolvedValue(invoice());
  const res = await app().request(`/invoices/public/${TOKEN}/pay`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ saveForAutopay: true }) });
  expect(res.status).toBe(400); expect(payLinkMock).not.toHaveBeenCalled();
});

it('bank pay validates strict consent and preserves the setup envelope',async()=>{
 resolveMock.mockResolvedValue(invoice());
 bankRoutes.setup.mockResolvedValue({url:'https://checkout.stripe.com/setup'});
 const body={methodType:'us_bank_account',phase:'setup',consentAccepted:true,principal:'100.00',fee:'0.00',currency:'USD',disclosureHash:'a'.repeat(64)};
 const response=await app().request(`/invoices/public/${TOKEN}/pay`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
 expect(response.status).toBe(200);expect(await response.json()).toEqual({data:{url:'https://checkout.stripe.com/setup'}});
 expect(bankRoutes.setup).toHaveBeenCalledWith(expect.objectContaining({invoiceId:INV_ID,orgId:ORG_ID,returnTo:'public'}));
 const invalid=await app().request(`/invoices/public/${TOKEN}/pay`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...body,consentAccepted:false})});
 expect(invalid.status).toBe(400);
});
it('bank setup carries the link reset baseline and answers a reset during the request as a dead link',async()=>{
 const resetAt=new Date('2026-12-01T00:00:00Z');
 resolveMock.mockResolvedValue(invoice({publicLinkResetAt:resetAt}));
 bankRoutes.setup.mockResolvedValue({url:'https://checkout.stripe.com/setup'});
 const body={methodType:'us_bank_account',phase:'setup',consentAccepted:true,principal:'100.00',fee:'0.00',currency:'USD',disclosureHash:'a'.repeat(64)};
 const send=()=>app().request(`/invoices/public/${TOKEN}/pay`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
 expect((await send()).status).toBe(200);
 expect(bankRoutes.setup).toHaveBeenCalledWith(expect.objectContaining({linkResetBaseline:resetAt,linkTokenHashBaseline:'h'}));
 const warn=vi.spyOn(console,'warn').mockImplementation(()=>undefined);
 bankRoutes.setup.mockRejectedValueOnce(new InvoiceServiceError('reset',409,'INVOICE_LINK_RESET'));
 const refused=await send();
 warn.mockRestore();
 expect(refused.status).toBe(401);
 expect(await refused.json()).toEqual({error:'This link is invalid or has expired'});
});
it('bank collect requires invoice admission and never treats the session ID as authority',async()=>{
 bankRoutes.collect.mockClear();
 resolveMock.mockResolvedValue(null);
 const response=await app().request(`/invoices/public/${TOKEN}/pay`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({
  methodType:'us_bank_account',phase:'collect',consentAccepted:true,principal:'100.00',fee:'0.00',currency:'USD',disclosureHash:'a'.repeat(64),setupSessionId:'cs_test',
 })});
 expect(response.status).toBe(401);expect(bankRoutes.collect).not.toHaveBeenCalled();
});

it.each(['refused','deferred','failed','canceled'])('bank %s is a conflict rather than a successful payment',async outcome=>{
 resolveMock.mockResolvedValue(invoice());
 bankRoutes.collect.mockResolvedValue({attemptId:null,outcome,reason:'unavailable'});
 const response=await app().request(`/invoices/public/${TOKEN}/pay`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({
 methodType:'us_bank_account',phase:'collect',consentAccepted:true,principal:'100.00',fee:'0.00',currency:'USD',disclosureHash:'a'.repeat(64),setupSessionId:'cs_test'
 })});
 expect(response.status).toBe(409);
});
