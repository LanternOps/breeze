const controls = vi.hoisted(() => ({ renotice: vi.fn(), view: vi.fn().mockResolvedValue(null) }));
vi.mock('./autopay/invoiceControls', () => ({ renoticeSchedule: controls.renotice, getInvoiceAutopayView: controls.view }));
const { plan } = vi.hoisted(() => ({ plan: vi.fn().mockResolvedValue(null) }));
vi.mock('./autopay/scheduler', () => ({ planAutopayForInvoice: plan }));

// Partner billing master switch: driven by `billingGate.off`; the real gate is
// proven in invoiceBillingGate.test.ts.
const billingGate = vi.hoisted(() => ({ off: false, orgIds: [] as unknown[] }));
vi.mock('./invoiceBillingGate', async () => {
  const { InvoiceServiceError } = await import('./invoiceTypes');
  const check = async (orgId?: unknown) => {
    billingGate.orgIds.push(orgId);
    if (billingGate.off) throw new InvoiceServiceError('Not found', 404, 'BILLING_DISABLED');
  };
  return { assertInvoiceBillingEnabled: check, assertInvoiceBillingEnabledById: check };
});

vi.mock('./autopay/reservation', () => ({
  assertCollectionAmountAvailable: vi.fn().mockResolvedValue(undefined),
  assertNoActiveCollection: vi.fn().mockResolvedValue(undefined),
}));

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Controllable Drizzle chain mock: every builder method returns the same
// chain; a query is resolved when it is awaited (the chain is a thenable that
// yields the next queued result). Tests queue the rows each db call should
// resolve to. This locks the guard/branch logic of invoiceService; the data
// path (totals, snapshots, source flips) is proven by the integration tests.
const results: unknown[][] = [];
function queueResult(rows: unknown[]) { results.push(rows); }

// Every `.set({...})` object handed to the chain, in call order. #4542 asserts
// on the PATCH itself (is `paidAt` present? is it null?), which a
// `toHaveBeenCalled`-style mock assertion cannot express: the bug was a missing
// KEY, not a missing call.
const setCalls = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));

// The fail-closed Checkout-session revocation phases run BEFORE this
// suite's transaction and issue their own queries. This file drives a
// hand-rolled Drizzle mock whose result queue would be consumed by them, so the
// revocation is stubbed out here and proved for real — against Postgres, with a
// mocked Stripe SDK — in __tests__/integration/stripeSessionRevocation.integration.test.ts.
vi.mock('./stripeSessionRevocation', () => ({
  requestInvoiceSessionRevocation: vi.fn(async () => ({
    requested: 0, revoked: 0, charged: 0, blocked: 0, stillPending: 0,
  })),
  assertInvoiceSessionsRevoked: vi.fn(async () => undefined),
  assertNoPendingRevocation: vi.fn(async () => undefined),
  markSiblingRevocationIntentInTx: vi.fn(async () => 0),
  markSessionChargedRepair: vi.fn(async () => false),
  REVOCATION_PENDING_CODE: 'STRIPE_REVOCATION_PENDING',
}));

vi.mock('../db', () => {
  const makeChain = () => {
    const chain: Record<string, unknown> = {};
    const methods = ['select', 'from', 'where', 'limit', 'orderBy', 'groupBy', 'insert', 'values', 'returning', 'update', 'set', 'delete', 'for', 'innerJoin', 'leftJoin', 'execute'];
    for (const m of methods) chain[m] = vi.fn(() => chain);
    chain.set = vi.fn((patch: unknown) => {
      if (patch && typeof patch === 'object') setCalls.calls.push(patch as Record<string, unknown>);
      return chain;
    });
    // Make the chain awaitable: resolve to the next queued result (or []).
    (chain as { then: unknown }).then = (resolve: (v: unknown) => unknown) => {
      const rows = results.shift() ?? [];
      return Promise.resolve(rows).then(resolve);
    };
    return chain;
  };
  const db = makeChain();
  // updateOrgBillingSettings wraps the contact merge and the column update in
  // one transaction; the callback gets the same chain so queued results behave
  // identically inside it.
  (db as { transaction?: unknown }).transaction = vi.fn(
    async (fn: (tx: unknown) => unknown) => fn(db)
  );
  return {
    db,
    // The ambient DB scope the partner-axis accounting reads fail closed on.
    getCurrentDbAccessContext: () => ({ scope: ambientScope }),
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withSystemDbAccessContext: (fn: () => unknown) => fn(),
    withDbTransactionIfHeld: (fn: () => unknown) => fn()
  };
});
let ambientScope: 'system' | 'partner' | 'organization' = 'partner';

vi.mock('./billingProfileService', () => ({
  assignProfileToOrg: vi.fn().mockResolvedValue(undefined),
  clearOrgAssignment: vi.fn().mockResolvedValue(undefined),
}));
import { assignProfileToOrg, clearOrgAssignment } from './billingProfileService';
import * as orgCurrencyService from './orgCurrencyService';

// The compat service owns the jsonb merge now; its own suite proves the SQL
// shape. Here it is stubbed so these tests assert delegation, not re-assert it.
vi.mock('./contacts/compat', () => ({
  mergeBillingContact: vi.fn().mockResolvedValue(undefined),
}));

// The system audit writer voidPayment uses to persist the
// "QuickBooks record untouched" fact for EVERY caller (the AI/MCP path writes
// no route audit of its own).
const { writeAuditEventMock } = vi.hoisted(() => ({ writeAuditEventMock: vi.fn() }));
vi.mock('./auditEvents', () => ({
  writeAuditEvent: writeAuditEventMock,
  requestLikeFromSnapshot: () => ({ req: { header: () => undefined } }),
}));

// Multi-currency wave 3 (#3775): the resolver + bundle economics are mocked;
// CatalogServiceError stays real so the NO_PRICE_FOR_CURRENCY mapping path is
// exercised with the genuine class (an `instanceof undefined` would throw).
vi.mock('./catalogService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./catalogService')>();
  return { ...actual, resolvePrice: vi.fn(), computeBundleEconomics: vi.fn() };
});
vi.mock('./invoiceEvents', () => ({ emitInvoiceEvent: vi.fn().mockResolvedValue(undefined) }));
// Assembly gathers are module-mocked: the partition/rounding contract is proven
// in invoiceAssembly.test.ts; here we lock how the service consumes
// `{ included, blockedByCurrency }` (Task 11, #3776).
vi.mock('./invoiceAssembly', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./invoiceAssembly')>()),
  gatherOrgTimeEntries: vi.fn(),
  gatherOrgParts: vi.fn(),
  gatherOrgAiUsageCharges: vi.fn(),
  gatherTicketBillables: vi.fn(),
}));
// The question about other drafts and the work left out: proven on PostgreSQL in
// invoiceTakesTheRightWork.integration.test.ts.
vi.mock('./invoiceAssemblyReview', async (importOriginal) => {
  const none = () => ({ older: { count: 0, entries: [] }, waiting: { count: 0, entries: [] }, running: { count: 0, entries: [] } });
  return {
    ...(await importOriginal<typeof import('./invoiceAssemblyReview')>()),
    lockInvoiceAssembly: vi.fn(async () => undefined),
    leftOutOfOrg: vi.fn(async () => none()),
    leftOutOfTicket: vi.fn(async () => none()),
  };
});

// issueInvoice enqueues an async PDF render; stub it so the unit path never
// opens a BullMQ socket.
vi.mock('../jobs/invoiceWorker', () => ({ enqueueInvoicePdfRender: vi.fn().mockResolvedValue(undefined) }));

// issueInvoice/voidInvoice also enqueue QuickBooks push/void jobs (Phase C,
// Task 4) — same reason as the PDF render mock above.
vi.mock('../jobs/accountingSyncWorker', () => ({
  enqueueAccountingInvoicePush: vi.fn().mockResolvedValue(undefined),
  enqueueAccountingInvoiceVoid: vi.fn().mockResolvedValue(undefined),
  enqueueAccountingPaymentPush: vi.fn().mockResolvedValue(true),
  enqueueAccountingPaymentDelete: vi.fn().mockResolvedValue(true),
}));

// Xero W01 producer gate: the issue/void hooks only enqueue when the partner
// has an invoice-push-capable connection, and the job carries its id. Defaults
// to a connected QuickBooks row so every existing hook test drives the same path.
vi.mock('./accounting/accountingConnectionService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./accounting/accountingConnectionService')>()),
  resolveActiveConnectionFor: vi.fn().mockResolvedValue({ id: 'c1', provider: 'quickbooks' }),
}));

// #15344: what an issue or void owes the accounting system. The writes run on
// real Postgres in accountingInvoiceOutbox.integration.test.ts.
vi.mock('./accounting/accountingInvoiceOutbox', () => ({
  oweInvoicePush: vi.fn(async () => {}), oweInvoiceVoid: vi.fn(async () => {}),
}));

// The Phase D2 payment push/delete REQUEST helpers recordPayment/voidPayment
// call inside their own transaction. Mocked so these tests assert the
// DELEGATION (transaction handle, arguments, ordering against the enqueue),
// not a second copy of the coordinator's own suite.
vi.mock('./accounting/accountingPaymentPush', () => ({
  requestPaymentPush: vi.fn().mockResolvedValue(null),
  requestPaymentDelete: vi.fn().mockResolvedValue(null),
  fanOutOwedPayments: vi.fn().mockResolvedValue([]),
}));

const { captureExceptionMock } = vi.hoisted(() => ({ captureExceptionMock: vi.fn() }));
vi.mock('./sentry', () => ({ captureException: captureExceptionMock }));

import { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { Mock } from 'vitest';
import * as svc from './invoiceService';
import { DEFAULT_INVOICE_LINE_DETAIL } from '@breeze/shared';
import { db } from '../db';
import { InvoiceServiceError } from './invoiceTypes';
import { resolvePrice, computeBundleEconomics, CatalogServiceError } from './catalogService';
import { mergeBillingContact } from './contacts/compat';
import {
  enqueueAccountingInvoicePush, enqueueAccountingInvoiceVoid,
  enqueueAccountingPaymentPush, enqueueAccountingPaymentDelete,
} from '../jobs/accountingSyncWorker';
import { requestPaymentPush, requestPaymentDelete, fanOutOwedPayments } from './accounting/accountingPaymentPush';
import { requestInvoiceSessionRevocation } from './stripeSessionRevocation';
import { resolveActiveConnectionFor } from './accounting/accountingConnectionService';
import { oweInvoicePush, oweInvoiceVoid } from './accounting/accountingInvoiceOutbox';
const resolveActiveConnectionForMock = vi.mocked(resolveActiveConnectionFor);

const requestPaymentPushMock = vi.mocked(requestPaymentPush);
const requestPaymentDeleteMock = vi.mocked(requestPaymentDelete);
const fanOutOwedPaymentsMock = vi.mocked(fanOutOwedPayments);
const enqueuePaymentPushMock = vi.mocked(enqueueAccountingPaymentPush);
const enqueuePaymentDeleteMock = vi.mocked(enqueueAccountingPaymentDelete);

const enqueueAccountingInvoicePushMock = vi.mocked(enqueueAccountingInvoicePush);
const enqueueAccountingInvoiceVoidMock = vi.mocked(enqueueAccountingInvoiceVoid);
import { gatherOrgTimeEntries, gatherOrgParts, gatherOrgAiUsageCharges, gatherTicketBillables, type DraftLineSpec } from './invoiceAssembly';

const resolvePriceMock = vi.mocked(resolvePrice);
const bundleEconMock = vi.mocked(computeBundleEconomics);
/** A price-book resolution in USD with margin available (cost in USD). */
const resolvedUsd = (over: Partial<Awaited<ReturnType<typeof resolvePrice>>> = {}) => ({
  unitPrice: '10.00', currencyCode: 'USD', costBasis: '4.00', costCurrency: 'USD',
  marginAvailable: true, taxable: true, taxCategory: null, source: 'price_book' as const, ...over,
});

describe('invoiceService guards', () => {
  beforeEach(() => { results.length = 0; vi.clearAllMocks(); });

  const invoiceId = 'i1';
  const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
  const { recordPayment } = svc;

  it('addManualLine rejects a non-draft invoice with NOT_A_DRAFT (409)', async () => {
    // getOwnedInvoiceOr404 → a sent invoice
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1' }]);
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    await expect(
      svc.addManualLine('i1', { description: 'x', quantity: 1, unitPrice: 1, taxable: false }, actor)
    ).rejects.toMatchObject({ code: 'NOT_A_DRAFT', status: 409 });
  });

  it('updateInvoice rejects a non-draft invoice with NOT_A_DRAFT (409)', async () => {
    // getOwnedInvoiceOr404 → a sent invoice
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1' }]);
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    await expect(
      svc.updateInvoice('i1', { notes: 'edit' }, actor)
    ).rejects.toMatchObject({ code: 'NOT_A_DRAFT', status: 409 });
  });

  it('addManualLine denies an actor without access to the invoice org (ORG_DENIED 403)', async () => {
    // draft invoice for org1, but actor can only access other-org
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1' }]);
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['other-org'] };
    await expect(
      svc.addManualLine('i1', { description: 'x', quantity: 1, unitPrice: 1, taxable: false }, actor)
    ).rejects.toMatchObject({ code: 'ORG_DENIED', status: 403 });
  });

  it('addManualLine throws INVOICE_NOT_FOUND (404) when the invoice is absent', async () => {
    queueResult([]); // getOwnedInvoiceOr404 finds nothing (RLS-scoped empty)
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: null };
    await expect(
      svc.addManualLine('missing', { description: 'x', quantity: 1, unitPrice: 1, taxable: false }, actor)
    ).rejects.toMatchObject({ code: 'INVOICE_NOT_FOUND', status: 404 });
  });

  it('addCatalogLine routes a bundle item to an INVALID_STATE error', async () => {
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1' }]); // invoice
    resolvePriceMock.mockResolvedValue(resolvedUsd({ costBasis: null }));
    queueResult([{ name: 'Bundle X', isBundle: true }]); // catalog item lookup
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    await expect(
      svc.addCatalogLine('i1', 'cat-bundle', 1, actor)
    ).rejects.toMatchObject({ code: 'INVALID_STATE', status: 400 });
  });

  it('createManualInvoice requires a resolvable partner (PARTNER_UNRESOLVABLE 400)', async () => {
    const actor = { userId: 'u1', partnerId: null, accessibleOrgIds: ['org1'] };
    await expect(
      svc.createManualInvoice({ orgId: 'org1' }, actor)
    ).rejects.toBeInstanceOf(InvoiceServiceError);
  });

  it('createManualInvoice stamps the draft with the org currency (spec §5)', async () => {
    queueResult([{ currencyCode: 'EUR' }]); // org lookup
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'EUR' }]); // insert returning
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    await svc.createManualInvoice({ orgId: 'org1' }, actor);
    const valuesMock = (db as unknown as { values: Mock }).values;
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ currencyCode: 'EUR' }));
  });

  it('createManualInvoice: an explicit currencyCode wins over the org currency', async () => {
    // No org lookup is queued: the override short-circuits the org read, so the
    // only db call is the insert. GBP in the insert values proves the override
    // wins even for an org whose currency differs.
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'GBP' }]); // insert returning
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    await svc.createManualInvoice({ orgId: 'org1', currencyCode: 'GBP' }, actor);
    const valuesMock = (db as unknown as { values: Mock }).values;
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ currencyCode: 'GBP' }));
  });

  it('createManualInvoice throws ORG_NOT_FOUND (404) when the org row is missing', async () => {
    queueResult([]); // org lookup finds nothing (RLS-scoped empty)
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: null };
    await expect(
      svc.createManualInvoice({ orgId: 'missing-org' }, actor)
    ).rejects.toMatchObject({ code: 'ORG_NOT_FOUND', status: 404 });
  });

  // recordPayment runs in ONE transaction (B10). In-tx query order:
  //   0. status pre-check read (unlocked, #5611) → invoice row
  //   1. invoices lock select (FOR UPDATE) → invoice row
  //   2. invoice_payments sum select → prior payments (balance = total − sum)
  //   3. payment insert returning → payment row
  //   4-6. recomputeInvoiceStatus(tx): invoice re-read, payments re-read, update
  //   7. final invoice re-read (returned to the caller)
  // Guard rejections consume only entries 0-2. The mock rows must carry `total`
  // + `currencyCode` — the header's balance column is no longer read.

  it('recordPayment rejects payment on a draft (INVALID_STATE 409)', async () => {
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD', total: '0.00' }]); // lock select
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    await expect(
      svc.recordPayment('i1', { amount: 10, method: 'check', receivedAt: '2026-06-14' }, actor)
    ).rejects.toMatchObject({ code: 'INVALID_STATE', status: 409 });
  });

  // #5611 item 2: the revocation (phases 1-2) used to run BEFORE the
  // draft/void status check, so a mistaken recordPayment on a draft or a void
  // invoice irreversibly expired its live pay links and THEN 409'd. The status is
  // now pre-checked on an unlocked read before any revocation intent is written;
  // the in-transaction check on the locked row stays authoritative.
  it.each(['draft', 'void'])('recordPayment on a %s invoice 409s WITHOUT touching Stripe sessions', async (status) => {
    queueResult([{ id: 'i1', status, orgId: 'org1', partnerId: 'p1', currencyCode: 'USD', total: '0.00' }]); // pre-check read
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    await expect(
      svc.recordPayment('i1', { amount: 10, method: 'check', receivedAt: '2026-06-14' }, actor)
    ).rejects.toMatchObject({ code: 'INVALID_STATE', status: 409 });
    expect(requestInvoiceSessionRevocation).not.toHaveBeenCalled();
  });

  it('recordPayment on an unknown invoice 404s WITHOUT touching Stripe sessions', async () => {
    queueResult([]); // pre-check read → no row
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    await expect(
      svc.recordPayment('missing', { amount: 10, method: 'check', receivedAt: '2026-06-14' }, actor)
    ).rejects.toMatchObject({ code: 'INVOICE_NOT_FOUND', status: 404 });
    expect(requestInvoiceSessionRevocation).not.toHaveBeenCalled();
  });

  it('recordPayment rejects an overpayment against the in-tx balance (OVERPAYMENT 400)', async () => {
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD', total: '80.00' }]); // pre-check read (#5611)
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD', total: '80.00' }]); // lock select
    queueResult([{ amount: '30.00' }]); // prior payments → balance 50.00, NOT the header column
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    await expect(
      svc.recordPayment('i1', { amount: 60, method: 'check', receivedAt: '2026-06-14' }, actor)
    ).rejects.toMatchObject({ code: 'OVERPAYMENT', status: 400 });
  });

  it('recordPayment rejects exact-cents overpayment at +0.01 (OVERPAYMENT 400)', async () => {
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD', total: '50.00' }]); // pre-check read (#5611)
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD', total: '50.00' }]); // lock select
    queueResult([]); // no prior payments → balance 50.00
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    await expect(
      svc.recordPayment('i1', { amount: 50.01, method: 'check', receivedAt: '2026-06-14' }, actor)
    ).rejects.toMatchObject({ code: 'OVERPAYMENT', status: 400 });
  });

  it('rejects a payment not representable in the invoice currency', async () => {
    const invoice = {
      id: invoiceId,
      status: 'sent',
      orgId: 'org1',
      siteId: null,
      partnerId: 'p1',
      invoiceNumber: 'INV-0001',
      currencyCode: 'JPY',
      total: '2000.00',
      amountPaid: '0.00',
      balance: '2000.00',
      dueDate: '2026-09-01',
      voidedAt: null,
      paidAt: null,
      markedOverdueAt: null,
    };
    queueResult([invoice]); // pre-check read (#5611)
    queueResult([invoice]); // lock select
    queueResult([]); // no prior payments → balance 2000 (representable JPY)

    await expect(recordPayment(invoiceId, { amount: '100.50', method: 'cash', receivedAt: new Date() } as any, actor))
      .rejects.toMatchObject({ status: 400, code: 'INVALID_AMOUNT' });
  });

  it('accepts the exact payoff of a legacy non-representable balance (JPY 1000.50)', async () => {
    // Pre-multi-currency cent math could leave a JPY invoice with a
    // cent-fraction balance. The exact-payoff amount must bypass the
    // representability guard or the invoice can never reach 'paid'.
    const invoice = {
      id: invoiceId,
      status: 'sent',
      orgId: 'org1',
      siteId: null,
      partnerId: 'p1',
      invoiceNumber: 'INV-0002',
      currencyCode: 'JPY',
      total: '1000.50',
      amountPaid: '0.00',
      balance: '1000.50',
      dueDate: '2026-09-01',
      voidedAt: null,
      paidAt: null,
      markedOverdueAt: null,
    };
    queueResult([invoice]); // pre-check read (#5611)
    queueResult([invoice]); // lock select (guards + balance base)
    queueResult([]); // no prior payments → in-tx balance 1000.50 (non-representable)
    queueResult([{ id: 'pay1', amount: '1000.50', method: 'cash', reference: null, recordedBy: actor.userId }]); // payment insert
    queueResult([invoice]); // recomputeInvoiceStatus → invoice re-read
    queueResult([{ amount: '1000.50' }]); // recompute payments sum
    queueResult([]); // invoice status update
    queueResult([{ ...invoice, status: 'paid', amountPaid: '1000.50', balance: '0.00' }]); // final read

    const res = await recordPayment(invoiceId, { amount: '1000.50', method: 'cash', receivedAt: new Date() } as any, actor);
    expect(res.invoice.status).toBe('paid');
    expect(res.audit.paymentId).toBe('pay1');
  });

  it('still rejects a non-representable JPY amount that is NOT the exact payoff', async () => {
    queueResult([{
      id: invoiceId, status: 'sent', orgId: 'org1', siteId: null, partnerId: 'p1',
      currencyCode: 'JPY', total: '1000.50', amountPaid: '0.00', balance: '1000.50',
    }]); // pre-check read (#5611)
    queueResult([{
      id: invoiceId, status: 'sent', orgId: 'org1', siteId: null, partnerId: 'p1',
      currencyCode: 'JPY', total: '1000.50', amountPaid: '0.00', balance: '1000.50',
    }]); // lock select
    queueResult([]); // no prior payments → in-tx balance 1000.50
    await expect(recordPayment(invoiceId, { amount: '500.50', method: 'cash', receivedAt: new Date() } as any, actor))
      .rejects.toMatchObject({ status: 400, code: 'INVALID_AMOUNT' });
  });

  it('rejects a REPRESENTABLE underpayment when the locked balance is non-representable (would strand a residue)', async () => {
    // JPY balance 1000.50: paying 500 (perfectly representable) would leave
    // '500.50' — a residue no later payment could clear. Only the exact payoff
    // may land on a non-representable balance.
    queueResult([{
      id: invoiceId, status: 'sent', orgId: 'org1', siteId: null, partnerId: 'p1',
      currencyCode: 'JPY', total: '1000.50', amountPaid: '0.00', balance: '1000.50',
    }]); // pre-check read (#5611)
    queueResult([{
      id: invoiceId, status: 'sent', orgId: 'org1', siteId: null, partnerId: 'p1',
      currencyCode: 'JPY', total: '1000.50', amountPaid: '0.00', balance: '1000.50',
    }]); // lock select
    queueResult([]); // no prior payments → in-tx balance 1000.50
    await expect(recordPayment(invoiceId, { amount: '500', method: 'cash', receivedAt: new Date() } as any, actor))
      .rejects.toMatchObject({ status: 400, code: 'INVALID_AMOUNT' });
  });

  it('evaluates the representability escape against the IN-TX balance, not the stale header column', async () => {
    // Header still says balance '1000.50', but a concurrent (already-committed)
    // payment of the exact payoff exists in invoice_payments. The re-derived
    // balance is 0.00 — representable — so this second exact-payoff attempt
    // must fall through to the overpay check, NOT ride the legacy escape hatch.
    queueResult([{
      id: invoiceId, status: 'sent', orgId: 'org1', siteId: null, partnerId: 'p1',
      currencyCode: 'JPY', total: '1000.50', amountPaid: '0.00', balance: '1000.50',
    }]); // pre-check read (#5611)
    queueResult([{
      id: invoiceId, status: 'sent', orgId: 'org1', siteId: null, partnerId: 'p1',
      currencyCode: 'JPY', total: '1000.50', amountPaid: '0.00', balance: '1000.50',
    }]); // lock select (stale header balance)
    queueResult([{ amount: '1000.50' }]); // prior payment already landed → in-tx balance 0.00
    await expect(recordPayment(invoiceId, { amount: '1000.50', method: 'cash', receivedAt: new Date() } as any, actor))
      .rejects.toMatchObject({ status: 400, code: 'INVALID_AMOUNT' });
  });

  it('getPortalInvoiceRowOr404 returns 404 INVOICE_NOT_FOUND for a mismatched org (no existence leak)', async () => {
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1' }]);
    await expect(
      svc.getPortalInvoiceRowOr404('i1', 'other-org')
    ).rejects.toMatchObject({ code: 'INVOICE_NOT_FOUND', status: 404 });
  });

  it('getPortalInvoiceRowOr404 returns the raw row for its own org (drafts included: the route refuses them)', async () => {
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1' }]);
    await expect(svc.getPortalInvoiceRowOr404('i1', 'org1')).resolves.toMatchObject({ id: 'i1', status: 'draft', partnerId: 'p1' });
  });

  it('getPortalInvoiceRowOr404 returns 404 for a missing row', async () => {
    queueResult([]);
    await expect(svc.getPortalInvoiceRowOr404('i1', 'org1')).rejects.toMatchObject({ code: 'INVOICE_NOT_FOUND', status: 404 });
  });

  it('toCustomerInvoiceHeader returns the exact customer-safe invoice header keyset', () => {
    const invoice = svc.toCustomerInvoiceHeader({
      id: 'i1',
      partnerId: 'internal-partner-id',
      orgId: 'org1',
      siteId: 'internal-site-id',
      invoiceNumber: 'INV-1',
      status: 'sent',
      currencyCode: 'USD',
      issueDate: '2026-07-01',
      dueDate: '2026-07-31',
      subtotal: '150.00',
      taxRate: '0.05000',
      taxTotal: '7.50',
      total: '157.50',
      amountPaid: '25.00',
      balance: '132.50',
      depositDue: '50.00',
      billToName: 'Customer, Inc.',
      billToAddress: { line1: 'internal-address-field' },
      billToTaxId: 'internal-tax-id',
      billToTaxExempt: false,
      notes: 'Customer-visible note',
      terms: 'implementation-only legacy terms',
      sellerSnapshot: { name: 'MSP, Inc.' },
      termsAndConditions: 'Net 30',
      sentAt: new Date('2026-07-01T00:00:00Z'),
      firstViewedAt: null,
      viewedAt: null,
      paidAt: null,
      markedOverdueAt: null,
      voidedAt: null,
      voidReason: null,
      replacesInvoiceId: 'internal-replaced-invoice-id',
      replacedByInvoiceId: 'internal-replacement-id',
      pdfDocumentRef: 'internal/invoices/i1.pdf',
      pdfSha256: 'internal-pdf-hash',
      createdBy: 'internal-user-id',
      createdAt: new Date('2026-06-30T00:00:00Z'),
      updatedAt: new Date('2026-07-01T00:00:00Z'),
    } as unknown as Parameters<typeof svc.toCustomerInvoiceHeader>[0]);

    expect(Object.keys(invoice).sort()).toEqual([
      'amountPaid',
      'balance',
      'billToAddress',
      'billToName',
      'billToTaxId',
      'currencyCode',
      'depositDue',
      'dueDate',
      'id',
      'invoiceNumber',
      'issueDate',
      'lineGrouping',
      'notes',
      'sellerSnapshot',
      'status',
      'subtotal',
      'taxRate',
      'taxTotal',
      'terms',
      'termsAndConditions',
      'total',
    ].sort());
    // W3a: the three PDF-parity fields the customer already receives in the emailed PDF.
    expect(invoice.billToAddress).toEqual({ line1: 'internal-address-field', line2: null, city: null, region: null, postalCode: null, country: null });
    expect(invoice.billToTaxId).toBe('internal-tax-id');
    expect(invoice.terms).toBe('implementation-only legacy terms');
    expect(invoice).not.toHaveProperty('createdBy');
    expect(invoice).not.toHaveProperty('replacesInvoiceId');
    expect(invoice).not.toHaveProperty('replacedByInvoiceId');
    expect(invoice).not.toHaveProperty('pdfDocumentRef');
    expect(invoice).not.toHaveProperty('pdfSha256');
    expect(invoice).not.toHaveProperty('partnerId');
    expect(invoice).not.toHaveProperty('orgId');
    expect(invoice).not.toHaveProperty('siteId');
    expect(invoice).not.toHaveProperty('createdAt');
    expect(invoice).not.toHaveProperty('updatedAt');
    // The untyped jsonb is rebuilt from the known snapshot keys (#9402).
    expect(invoice.sellerSnapshot).toEqual({ name: 'MSP, Inc.', address: null, phone: null, email: null, website: null });
  });

  it('asDocumentBillToAddress rebuilds from the known keys and nulls everything else (W3a)', () => {
    expect(svc.asDocumentBillToAddress({ line1: 'a', internalNote: 'x', vaultRef: 'y', city: 5 })).toEqual({
      line1: 'a', line2: null, city: null, region: null, postalCode: null, country: null,
    });
    for (const bad of [null, undefined, [], 'str', 42]) expect(svc.asDocumentBillToAddress(bad)).toBeNull();
  });

  it('toCustomerInvoiceHeader carries billToAddress / billToTaxId / terms as null, not absent', () => {
    const h = svc.toCustomerInvoiceHeader({ id: 'i1', status: 'sent', currencyCode: 'USD', billToName: 'C' } as unknown as Parameters<typeof svc.toCustomerInvoiceHeader>[0]);
    expect(h).toMatchObject({ billToAddress: null, billToTaxId: null, terms: null });
    expect(Object.keys(h)).toEqual(expect.arrayContaining(['billToAddress', 'billToTaxId', 'terms']));
  });

  it('asDocumentSellerSnapshot drops unknown keys and non-objects', () => {
    expect(svc.asDocumentSellerSnapshot(null)).toBeNull();
    expect(svc.asDocumentSellerSnapshot('MSP')).toBeNull();
    expect(svc.asDocumentSellerSnapshot([{ name: 'x' }])).toBeNull();
    expect(svc.asDocumentSellerSnapshot({ name: 'MSP', bankAccount: 'secret', address: { line1: 'A', iban: 'x' } })).toEqual({
      name: 'MSP', phone: null, email: null, website: null,
      address: { line1: 'A', line2: null, city: null, region: null, postalCode: null, country: null },
    });
  });

  it('serializes ticketNumber without source metadata', () => {
    expect(svc.toCustomerInvoiceLine({
      id: 'line-1',
      ticketNumber: 'T-100',
      name: 'Support',
      description: 'Printer repair',
      quantity: '1',
      unitPrice: '100',
      taxable: false,
      lineTotal: '100',
    }, DEFAULT_INVOICE_LINE_DETAIL)).toEqual({
      id: 'line-1',
      ticketNumber: 'T-100',
      ticketCategory: null,
      name: 'Support',
      description: 'Printer repair',
      quantity: '1',
      unitPrice: '100',
      taxable: false,
      lineTotal: '100',
      workedMinutes: null,
      workDate: null,
    });
  });

  it('never emits the OD-9 keys even when the source carries ticketSubject / parentLineId', () => {
    const line = svc.toCustomerInvoiceLine({
      id: 'line-1', parentLineId: 'parent-1', ticketNumber: '42', ticketSubject: 'Printer offline',
      name: 'Support', description: '', quantity: '1', unitPrice: '1', taxable: false, lineTotal: '1',
    }, DEFAULT_INVOICE_LINE_DETAIL);
    expect(line).not.toHaveProperty('ticketSubject');
    expect(line).not.toHaveProperty('isChild');
    expect(line).not.toHaveProperty('parentLineId');
  });

  // #8604: the customer payload applies the frozen line-detail toggles itself,
  // so a withheld note / worked time / date never leaves the server.
  describe('toCustomerInvoiceLine — #8604 line detail', () => {
    const te = {
      id: 'line-te', ticketNumber: null, name: null, description: 'Diagnosed paper jam', quantity: '1.50', unitPrice: '100.00',
      taxable: false, lineTotal: '150.00', workedMinutes: 110, sourceType: 'time_entry', workDate: '2026-09-16',
    };
    const D = { grouping: 'entry' as const, showDate: false, showNote: true, showWorkedTime: true };

    it('defaults: note and worked minutes travel, the date does not', () => {
      expect(svc.toCustomerInvoiceLine(te, DEFAULT_INVOICE_LINE_DETAIL)).toMatchObject({ name: null, description: 'Diagnosed paper jam', workedMinutes: 110, workDate: null });
    });
    it('date ON carries the work date', () => {
      expect(svc.toCustomerInvoiceLine(te, { ...D, showDate: true }).workDate).toBe('2026-09-16');
    });
    it('note OFF withholds a time-entry note and titles the line with the localised labor label', () => {
      expect(svc.toCustomerInvoiceLine(te, { ...D, showNote: false })).toMatchObject({ name: 'Labor', description: '' });
      expect(svc.toCustomerInvoiceLine(te, { ...D, showNote: false }, 'pt-BR')).toMatchObject({ name: 'Mão de obra', description: '' });
      expect(svc.toCustomerInvoiceLine({ ...te, name: 'Remote support' }, { ...D, showNote: false })).toMatchObject({ name: 'Remote support', description: '' });
    });
    it('note OFF leaves non-time lines alone', () => {
      expect(svc.toCustomerInvoiceLine({ ...te, sourceType: 'part', description: 'Fuser unit', workedMinutes: null }, { ...D, showNote: false }))
        .toMatchObject({ name: null, description: 'Fuser unit' });
    });
    it('worked time OFF withholds workedMinutes', () => {
      expect(svc.toCustomerInvoiceLine(te, { ...D, showWorkedTime: false }).workedMinutes).toBeNull();
    });
    // The frozen toggles on an issued row reach the serializer through
    // customerLineDetail (the assembler's path for every issued document).
    it('an issued row\'s frozen toggles withhold the note and worked time', () => {
      const detail = svc.customerLineDetail({ status: 'sent', lineGrouping: 'entry', lineShowDate: true, lineShowNote: false, lineShowWorkedTime: false });
      const line = svc.toCustomerInvoiceLine({ ...te, description: 'Internal tech note' }, detail);
      expect(line).toMatchObject({ name: 'Labor', description: '', workedMinutes: null, workDate: '2026-09-16' });
      expect(JSON.stringify(line)).not.toContain('Internal tech note');
    });
  });

  // #6467: worked/billed disclosure travels as structured data, not prose —
  // the portal DTO must carry it so the note can render (and survive a
  // description edit) exactly like the web/PDF renderers.
  it('serializes workedMinutes through to the customer-safe line', () => {
    expect(svc.toCustomerInvoiceLine({
      id: 'line-1',
      ticketNumber: null,
      name: null,
      description: 'On-site',
      quantity: '1.00',
      unitPrice: '225.00',
      taxable: false,
      lineTotal: '225.00',
      workedMinutes: 30,
    }, DEFAULT_INVOICE_LINE_DETAIL)).toMatchObject({ workedMinutes: 30 });
  });

  // The ticket-join / row-filter SQL moved to customerDocument.ts's single line
  // query (#9402); customerDocument.test.ts renders and asserts it.

  it('toCustomerInvoiceLine returns the exact customer-safe line keyset from a full internal row', () => {
    const line = svc.toCustomerInvoiceLine({
      id: 'internal-line-id',
      invoiceId: 'i1',
      orgId: 'org1',
      sourceType: 'time_entry',
      sourceId: 'internal-source-id',
      catalogItemId: 'internal-catalog-id',
      ticketId: 'internal-ticket-id',
      description: 'Customer-facing work',
      quantity: '2.00',
      unitPrice: '75.00',
      costBasis: '20.00',
      revenueAllocation: { labor: '150.00' },
      taxable: true,
      lineTotal: '150.00',
      isUnapprovedTime: true,
      customerVisible: true,
      sortOrder: 0,
      workedMinutes: null,
    } as Parameters<typeof svc.toCustomerInvoiceLine>[0], DEFAULT_INVOICE_LINE_DETAIL);

    expect(Object.keys(line).sort()).toEqual([
      'description', 'id', 'lineTotal', 'name', 'quantity', 'taxable', 'ticketCategory', 'ticketNumber', 'unitPrice', 'workDate', 'workedMinutes',
    ]);
    expect(line).toEqual({
      id: 'internal-line-id',
      ticketNumber: null,
      ticketCategory: null,
      // Legacy line (source row carries no `name`): description stays the title.
      name: null,
      description: 'Customer-facing work',
      quantity: '2.00',
      unitPrice: '75.00',
      taxable: true,
      lineTotal: '150.00',
      workedMinutes: null,
      workDate: null,
    });
  });

  // #3319: the portal DTO used to collapse the pair as `description ?? name`,
  // the INVERSE of the fallback the PDF and the MSP web views use, so a line
  // with both fields set showed the customer the blurb and never the title.
  it('toCustomerInvoiceLine surfaces name and description as separate fields', () => {
    const line = svc.toCustomerInvoiceLine({
      id: 'internal-line-id',
      sourceType: 'manual',
      name: 'Onboarding & network setup',
      description: 'Network audit, agent deployment, endpoint enrollment',
      quantity: '1.00',
      unitPrice: '1500.00',
      taxable: true,
      lineTotal: '1500.00',
      workedMinutes: null,
    }, DEFAULT_INVOICE_LINE_DETAIL);

    expect(line).toMatchObject({
      name: 'Onboarding & network setup',
      description: 'Network audit, agent deployment, endpoint enrollment',
    });
  });

  it('markViewed returns 404 INVOICE_NOT_FOUND for a mismatched org (no existence leak)', async () => {
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', firstViewedAt: null }]);
    await expect(
      svc.markViewed('i1', 'other-org')
    ).rejects.toMatchObject({ code: 'INVOICE_NOT_FOUND', status: 404 });
  });

  it('updatePartnerBillingSettings requires a resolvable partner (PARTNER_UNRESOLVABLE 400)', async () => {
    const actor = { userId: 'u1', partnerId: null, accessibleOrgIds: ['org1'] };
    await expect(
      svc.updatePartnerBillingSettings(
        { currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30 },
        actor
      )
    ).rejects.toMatchObject({ code: 'PARTNER_UNRESOLVABLE', status: 400 });
  });

  it('updatePartnerBillingSettings writes the partner row and returns it', async () => {
    queueResult([{ currencyCode: 'EUR', defaultTaxRate: '0.200', invoiceNumberPrefix: 'EU', invoiceTermsDays: 14, invoiceFooter: 'Thanks' }]);
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: null };
    const row = await svc.updatePartnerBillingSettings(
      { currencyCode: 'EUR', defaultTaxRate: 0.2, invoiceNumberPrefix: 'EU', invoiceTermsDays: 14, invoiceFooter: 'Thanks' },
      actor
    );
    expect(row.currencyCode).toBe('EUR');
    expect(row.invoiceNumberPrefix).toBe('EU');
  });

  it('updatePartnerBillingSettings includes autoTaxHardware in the returned row', async () => {
    queueResult([{ currencyCode: 'USD', defaultTaxRate: null, invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, invoiceFooter: null, autoTaxHardware: false }]);
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: null };
    const row = await svc.updatePartnerBillingSettings(
      { currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, autoTaxHardware: false },
      actor
    );
    expect(row.autoTaxHardware).toBe(false);
  });

  it('#6635: updatePartnerBillingSettings writes and returns notifyCustomerOnBehalfAcceptance', async () => {
    queueResult([{ currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, notifyCustomerOnBehalfAcceptance: true }]);
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: null };
    const row = await svc.updatePartnerBillingSettings(
      { currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, notifyCustomerOnBehalfAcceptance: true },
      actor,
    );
    const setMock = (db as unknown as { set: { mock: { calls: unknown[][] } } }).set;
    const setArg = setMock.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(setArg.notifyCustomerOnBehalfAcceptance).toBe(true);
    const returning = (db as unknown as { returning: { mock: { calls: unknown[][] } } }).returning;
    expect(Object.keys(returning.mock.calls.at(-1)![0] as object)).toContain('notifyCustomerOnBehalfAcceptance');
    expect(row.notifyCustomerOnBehalfAcceptance).toBe(true);
  });

  it('#8604: updatePartnerBillingSettings writes and returns the four line-detail defaults', async () => {
    const detail = { invoiceLineGrouping: 'day' as const, invoiceLineShowDate: true, invoiceLineShowNote: false, invoiceLineShowWorkedTime: false };
    queueResult([{ currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, ...detail }]);
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: null };
    const row = await svc.updatePartnerBillingSettings(
      { currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, ...detail },
      actor,
    );
    const setMock = (db as unknown as { set: { mock: { calls: unknown[][] } } }).set;
    expect(setMock.mock.calls.at(-1)![0]).toMatchObject(detail);
    const returning = (db as unknown as { returning: { mock: { calls: unknown[][] } } }).returning;
    expect(Object.keys(returning.mock.calls.at(-1)![0] as object)).toEqual(expect.arrayContaining(Object.keys(detail)));
    expect(row).toMatchObject(detail);
  });

  it('#9075 W4a: updatePartnerBillingSettings writes and returns the agreement defaults; omitted ones are left alone', async () => {
    const agreements = { agreementDefaultExpiryDays: 14, agreementReminderIntervalDays: null, agreementMaxReminders: 4 };
    queueResult([{ currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, ...agreements }]);
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: null };
    const row = await svc.updatePartnerBillingSettings(
      { currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, ...agreements },
      actor,
    );
    const setMock = (db as unknown as { set: { mock: { calls: unknown[][] } } }).set;
    expect(setMock.mock.calls.at(-1)![0]).toMatchObject(agreements); // null interval = reminders off, written
    const returning = (db as unknown as { returning: { mock: { calls: unknown[][] } } }).returning;
    expect(Object.keys(returning.mock.calls.at(-1)![0] as object)).toEqual(expect.arrayContaining(Object.keys(agreements)));
    expect(row).toMatchObject(agreements);

    queueResult([{ currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30 }]);
    await svc.updatePartnerBillingSettings({ currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30 }, actor);
    const omitted = setMock.mock.calls.at(-1)![0] as Record<string, unknown>;
    for (const key of Object.keys(agreements)) expect(omitted).not.toHaveProperty(key);
  });

  it('updatePartnerBillingSettings persists a scale-5 tax rate and a 2-decimal markup', async () => {
    queueResult([{ currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30 }]);
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: null };
    await svc.updatePartnerBillingSettings(
      { currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, defaultTaxRate: 0.08875, defaultMarkupPercent: 12.5 },
      actor,
    );
    const setMock = (db as unknown as { set: { mock: { calls: unknown[][] } } }).set;
    const setArg = setMock.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(setArg.defaultTaxRate).toBe('0.08875'); // numeric(8,5): 3 percent decimals preserved
    expect(setArg.defaultMarkupPercent).toBe('12.50'); // numeric(6,2)
  });

  it('updatePartnerBillingSettings writes and returns documentTheme and documentPageSize', async () => {
    queueResult([{
      currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30,
      documentTheme: 'condensed', documentPageSize: 'letter',
    }]);
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: null };
    const row = await svc.updatePartnerBillingSettings(
      { currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, documentTheme: 'condensed', documentPageSize: 'letter' },
      actor,
    );
    expect(row.documentTheme).toBe('condensed');
    expect(row.documentPageSize).toBe('letter');
    const setMock = (db as unknown as { set: { mock: { calls: unknown[][] } } }).set;
    const setArg = setMock.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(setArg.documentTheme).toBe('condensed');
    expect(setArg.documentPageSize).toBe('letter');
  });

  // #12097: null clears the choice; the response carries the region default it now prints on.
  it('updatePartnerBillingSettings clears the page-size choice with null and returns the region default', async () => {
    queueResult([{
      currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30,
      documentTheme: 'classic', documentPageSize: null, billingAddressCountry: 'DE', settings: { secret: 'x' },
    }]);
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: null };
    const row = await svc.updatePartnerBillingSettings(
      { currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, documentPageSize: null },
      actor,
    );
    const setMock = (db as unknown as { set: { mock: { calls: unknown[][] } } }).set;
    const setArg = setMock.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(setArg).toHaveProperty('documentPageSize', null);
    expect(row).toMatchObject({ documentPageSize: 'a4', documentPageSizeChoice: null });
    // The rows read back only to resolve the default never leave the service.
    expect(row).not.toHaveProperty('settings');
    expect(row).not.toHaveProperty('billingAddressCountry');
  });

  it('updatePartnerBillingSettings clears the tax rate and markup when null', async () => {
    queueResult([{ currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30 }]);
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: null };
    await svc.updatePartnerBillingSettings(
      { currencyCode: 'USD', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, defaultTaxRate: null, defaultMarkupPercent: null },
      actor,
    );
    const setMock = (db as unknown as { set: { mock: { calls: unknown[][] } } }).set;
    const setArg = setMock.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(setArg.defaultTaxRate).toBeNull();
    expect(setArg.defaultMarkupPercent).toBeNull();
  });

  it('updateOrgBillingSettings denies an actor without access to the org (ORG_DENIED 403)', async () => {
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['other-org'] };
    await expect(
      svc.updateOrgBillingSettings('org1', { taxExempt: true }, actor)
    ).rejects.toMatchObject({ code: 'ORG_DENIED', status: 403 });
  });

  // Settings consolidation W06 (#6229): the org payment-terms override.
  it('writes the org payment-terms override and returns it in the projection', async () => {
    queueResult([{ id: 'org1', invoiceTermsDays: 14 }]);
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    const out = await svc.updateOrgBillingSettings('org1', { invoiceTermsDays: 14 }, actor);
    const setMock = (db as unknown as { set: { mock: { calls: unknown[][] } } }).set;
    expect(setMock.mock.calls.at(-1)![0]).toEqual({ invoiceTermsDays: 14 });
    const returning = (db as unknown as { returning: { mock: { calls: unknown[][] } } }).returning;
    expect(returning.mock.calls.at(-1)![0]).toHaveProperty('invoiceTermsDays');
    expect(out).toMatchObject({ invoiceTermsDays: 14 });
  });

  it('writes 0 (due on receipt) and null (clear → inherit) verbatim', async () => {
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    const setMock = (db as unknown as { set: { mock: { calls: unknown[][] } } }).set;
    queueResult([{ id: 'org1', invoiceTermsDays: 0 }]);
    await svc.updateOrgBillingSettings('org1', { invoiceTermsDays: 0 }, actor);
    expect(setMock.mock.calls.at(-1)![0]).toEqual({ invoiceTermsDays: 0 });
    queueResult([{ id: 'org1', invoiceTermsDays: null }]);
    await svc.updateOrgBillingSettings('org1', { invoiceTermsDays: null }, actor);
    expect(setMock.mock.calls.at(-1)![0]).toEqual({ invoiceTermsDays: null });
  });

  it('denies a payment-terms write to an org outside the actor (ORG_DENIED, no write)', async () => {
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['other-org'] };
    await expect(svc.updateOrgBillingSettings('org1', { invoiceTermsDays: 7 }, actor))
      .rejects.toMatchObject({ code: 'ORG_DENIED', status: 403 });
    expect(db.update).not.toHaveBeenCalled();
  });

  it.each(['profile1', null])('saves profile %s and billing fields in the same transaction', async billingProfileId => {
    queueResult([{ id: 'org1' }]); // org UPDATE lock
    queueResult([{ id: 'org1' }]);
    queueResult([{ id: 'org1', taxExempt: true }]);
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    await svc.updateOrgBillingSettings('org1', { billingProfileId, taxExempt: true, billingContactName: 'AP' }, actor);
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect((db as any).for).toHaveBeenCalledWith('update');
    const assignment = billingProfileId === null ? clearOrgAssignment : assignProfileToOrg;
    expect(vi.mocked((db as any).for).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(assignment).mock.invocationCallOrder[0]!);
    if (billingProfileId === null) {
      expect(clearOrgAssignment).toHaveBeenCalledWith('org1', 'p1', db);
      expect(assignProfileToOrg).not.toHaveBeenCalled();
    } else {
      expect(assignProfileToOrg).toHaveBeenCalledWith('org1', 'p1', billingProfileId, 'u1', db);
      expect(clearOrgAssignment).not.toHaveBeenCalled();
    }
    expect(mergeBillingContact).toHaveBeenCalledWith(db, 'org1', { name: 'AP' }, 'staff', 'u1');
  });

  it.each(['profile1', null])('rejects a missing or cross-partner org before changing profile %s', async billingProfileId => {
    queueResult([]);
    await expect(svc.updateOrgBillingSettings('org1', { billingProfileId, taxExempt: true },
      { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] })).rejects.toMatchObject({ status: 404, code: 'ORG_NOT_FOUND' });
    expect(assignProfileToOrg).not.toHaveBeenCalled();
    expect(clearOrgAssignment).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('does not change assignments when billingProfileId is omitted', async () => {
    queueResult([{ id: 'org1' }]);
    await svc.updateOrgBillingSettings('org1', { taxExempt: true }, { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] });
    expect(assignProfileToOrg).not.toHaveBeenCalled();
    expect(clearOrgAssignment).not.toHaveBeenCalled();
  });

  it('rejects a denied org before changing its profile', async () => {
    await expect(svc.updateOrgBillingSettings('org1', { billingProfileId: 'profile1' },
      { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['other'] })).rejects.toMatchObject({ status: 403 });
    expect(assignProfileToOrg).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it.each(['profile1', null])('rejects mixing currency changes with profile %s before any writes', async billingProfileId => {
    await expect(svc.updateOrgBillingSettings('org1', { billingProfileId, currencyCode: 'EUR', expectedCurrentCurrencyCode: 'USD' },
      { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(db.transaction).not.toHaveBeenCalled();
    expect(assignProfileToOrg).not.toHaveBeenCalled();
    expect(clearOrgAssignment).not.toHaveBeenCalled();
  });

  it('preserves currency-only delegation without touching profile assignments', async () => {
    const change = { previousCurrencyCode: 'USD', currencyCode: 'EUR' };
    const changeCurrency = vi.spyOn(orgCurrencyService, 'changeOrgCurrency').mockResolvedValueOnce(change as any);
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    const patch = { currencyCode: 'EUR', expectedCurrentCurrencyCode: 'USD', confirmSnapshotRetention: true };
    queueResult([{ id: 'org1', currencyCode: 'EUR' }]);
    try {
      await expect(svc.updateOrgBillingSettings('org1', patch, actor)).resolves.toMatchObject({ currencyCode: 'EUR', currencyChange: change });
      expect(changeCurrency).toHaveBeenCalledWith('org1', patch, actor);
      expect(assignProfileToOrg).not.toHaveBeenCalled();
      expect(clearOrgAssignment).not.toHaveBeenCalled();
      expect(db.transaction).not.toHaveBeenCalled();
    } finally {
      changeCurrency.mockRestore();
    }
  });

  it('aborts the settings transaction on assignment failure', async () => {
    queueResult([{ id: 'org1' }]); // org UPDATE lock
    vi.mocked(assignProfileToOrg).mockRejectedValueOnce(new Error('assignment failed'));
    await expect(svc.updateOrgBillingSettings('org1', { billingProfileId: 'profile1', taxExempt: true, billingContactName: 'AP' },
      { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] })).rejects.toThrow('assignment failed');
    expect(mergeBillingContact).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('rejects the shared transaction if billing settings fail after assignment', async () => {
    queueResult([{ id: 'org1' }]); // org UPDATE lock
    queueResult([]); // failed settings update
    await expect(svc.updateOrgBillingSettings('org1', { billingProfileId: 'profile1', taxExempt: true },
      { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] })).rejects.toMatchObject({ status: 404 });
    expect(assignProfileToOrg).toHaveBeenCalledWith('org1', 'p1', 'profile1', 'u1', db);
    // The rejection must occur INSIDE the callback so the assignment rolls back.
    await expect(vi.mocked(db.transaction).mock.results[0]!.value).rejects.toMatchObject({ status: 404 });
  });

  it('updateOrgBillingSettings writes the org row and returns it', async () => {
    queueResult([{ id: 'org1', taxId: 'GB123', taxExempt: true, taxRate: null, billingAddressCountry: 'GB' }]);
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    const row = await svc.updateOrgBillingSettings('org1', { taxId: 'GB123', taxExempt: true, billingAddressCountry: 'GB' }, actor);
    expect(row.taxExempt).toBe(true);
    expect(row.billingAddressCountry).toBe('GB');
  });

  it('updateOrgBillingSettings delegates the billingContact merge to the contacts compat service', async () => {
    // The jsonb write moved to services/contacts/compat (#3258) so the blob and
    // the `contacts` row are written together. The atomic `COALESCE(...) || patch`
    // SHAPE — a SQL expression rather than a read-modify-write — is asserted at
    // services/contacts/compat.test.ts:94, and the key-preservation + null-clear
    // semantics against real Postgres in orgBillingSettings.integration.test.ts.
    // What this test owns is the delegation: that this service no longer writes
    // the column itself, and hands the merge the exact patch it was given.
    queueResult([{ id: 'org1' }]); // existence probe
    queueResult([{ id: 'org1', billingContact: { email: 'new@x.example', name: 'AP Dept' } }]); // projection read-back
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };

    const row = await svc.updateOrgBillingSettings('org1', { billingContactEmail: 'new@x.example', billingContactName: 'AP Dept' }, actor);

    expect(mergeBillingContact).toHaveBeenCalledTimes(1);
    const [, orgIdArg, patchArg, , actorArg] = (mergeBillingContact as unknown as Mock).mock.calls[0]!;
    expect(orgIdArg).toBe('org1');
    expect(patchArg).toEqual({ email: 'new@x.example', name: 'AP Dept' });
    expect(actorArg).toBe('u1');
    // A contact-only patch leaves nothing for this service to set, so it must
    // not issue a column UPDATE of its own.
    expect(db.update).not.toHaveBeenCalled();
    expect(row.billingContact).toEqual({ email: 'new@x.example', name: 'AP Dept' });
  });

  it('updateOrgBillingSettings hands the caller recipient authority to the billing contact merge', async () => {
    queueResult([{ id: 'org1' }]); // existence probe
    queueResult([{ id: 'org1', billingContact: { email: 'new@x.example' } }]); // projection read-back
    const authority = { auth: { user: { id: 'u1' } }, permissions: undefined } as never;
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'], reportRecipientAuthority: authority };

    await svc.updateOrgBillingSettings('org1', { billingContactEmail: 'new@x.example' }, actor);

    expect(mergeBillingContact).toHaveBeenCalledWith(db, 'org1', { email: 'new@x.example' }, 'staff', 'u1', authority);
  });

  it('updateOrgBillingSettings 404s on an unknown org instead of tripping the contacts FK', async () => {
    // The merge inserts a contacts row, so an unknown orgId would raise a
    // foreign-key violation if the existence probe were removed.
    queueResult([]); // existence probe finds nothing
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };

    await expect(
      svc.updateOrgBillingSettings('org1', { billingContactEmail: 'new@x.example' }, actor)
    ).rejects.toMatchObject({ code: 'INVOICE_NOT_FOUND', status: 404 });
    expect(mergeBillingContact).not.toHaveBeenCalled();
  });

  it('updateOrgBillingSettings does NOT touch billingContact (nor select) when no contact field is in the patch', async () => {
    queueResult([{ id: 'org1', taxExempt: true }]); // returning row only
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };

    await svc.updateOrgBillingSettings('org1', { taxExempt: true }, actor);

    const setMock = (db as unknown as { set: { mock: { calls: unknown[][] } } }).set;
    const setArg = setMock.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(setArg).not.toHaveProperty('billingContact');
    // Assert the pre-read select genuinely never fired — the `not.toHaveProperty`
    // above would pass even if a stray select ran, so prove the branch directly.
    expect((db.select as unknown as { mock: { calls: unknown[][] } }).mock.calls).toHaveLength(0);
  });
});

/**
 * Multi-currency wave 5 (#3777): issueInvoice stamps `document_locale` once, at
 * issue, from the partner's language — unless the draft already carries one
 * (never overwritten). The stamp is a pure key addition to the guarded `.set`
 * using the partner row already read inside the transaction.
 */
describe('issueInvoice document_locale stamp', () => {
  beforeEach(() => { results.length = 0; vi.clearAllMocks(); });

  const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
  const draft = (overrides: Record<string, unknown> = {}) => ({
    id: 'inv1', status: 'draft', orgId: 'org1', siteId: null, partnerId: 'p1',
    currencyCode: 'USD', termsAndConditions: null, documentLocale: null, ...overrides,
  });

  /** Queue the issue transaction's db calls for a manual-line-only draft. */
  function queueIssuePath(
    inv: Record<string, unknown>,
    partner: Record<string, unknown>,
    branding: Record<string, unknown>[] = [],
    orgOverrides: Record<string, unknown> = {},
  ) {
    queueResult([inv]); // 0. pre-tx fast-fail read (RLS-scoped, non-authoritative)
    queueResult([inv]); // 1. invoice row lock
    queueResult([{ id: 'l1', invoiceId: 'inv1', sourceType: 'manual', sourceId: null, lineTotal: '100.00', taxable: false, customerVisible: true }]); // 2. lines lock
    queueResult([{ id: 'org1', name: 'Customer', taxExempt: false, taxRate: null, taxId: null, invoiceTermsDays: null, ...orgOverrides }]); // 3. org
    queueResult([partner]); // 4. partner (read inside the tx, after all locks)
    queueResult(branding); // 5. portal branding for the invoice's org (W02-API: the shared footer chain's last resort)
    queueResult([{ counter: 1 }]); // 6. counter upsert
    queueResult([{ id: 'inv1' }]); // 7. guarded update ... returning
    queueResult([]); // 7b. ticket-label snapshot update (sweep C4)
    queueResult([{ ...inv, status: 'sent' }]); // 8. final re-select
  }

  function issueSet(): Record<string, unknown> {
    const setMock = (db as unknown as { set: Mock }).set;
    const found = setMock.mock.calls.map((c) => c[0] as Record<string, unknown>).find((p) => p.status === 'sent');
    expect(found, 'issue should write the guarded status=sent update').toBeDefined();
    return found!;
  }

  // Settings consolidation W06 (#6229): due date = issue date + the RESOLVED
  // terms (org override ?? partner default ?? 30), frozen at issue.
  describe('due date from resolved payment terms', () => {
    const NOW = new Date('2026-09-23T12:00:00Z');
    beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW); });
    afterEach(() => { vi.useRealTimers(); });

    it('uses the org override over the partner default', async () => {
      queueIssuePath(draft(), { id: 'p1', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, settings: {} }, [], { invoiceTermsDays: 7 });
      await svc.issueInvoice('inv1', actor);
      expect(issueSet().issueDate).toBe('2026-09-23');
      expect(issueSet().dueDate).toBe('2026-09-30');
    });

    it('an org override of 0 makes the invoice due on the issue date', async () => {
      queueIssuePath(draft(), { id: 'p1', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, settings: {} }, [], { invoiceTermsDays: 0 });
      await svc.issueInvoice('inv1', actor);
      expect(issueSet().dueDate).toBe('2026-09-23');
    });

    it('a blank org override inherits the partner default', async () => {
      queueIssuePath(draft(), { id: 'p1', invoiceNumberPrefix: 'INV', invoiceTermsDays: 14, settings: {} }, [], { invoiceTermsDays: null });
      await svc.issueInvoice('inv1', actor);
      expect(issueSet().dueDate).toBe('2026-10-07');
    });
  });

  // The issue day is the partner's own calendar day at the moment of issue; due
  // date, number and counter year all follow from that one day.
  describe("issue day in the partner's time zone", () => {
    afterEach(() => { vi.useRealTimers(); });

    /** The year bound into the partner_invoice_sequences upsert. */
    function counterYear(): unknown {
      const query = new PgDialect().sqlToQuery((db as unknown as { execute: Mock }).execute.mock.calls[0]![0] as SQL);
      expect(query.sql).toContain('partner_invoice_sequences');
      return query.params[1];
    }

    it.each([
      // zone, moment, terms, issue day, due day, year
      ['America/Los_Angeles', '2026-12-16T03:00:00Z', 30, '2026-12-15', '2027-01-14', 2026],
      ['Australia/Sydney', '2026-12-14T21:00:00Z', 30, '2026-12-15', '2027-01-14', 2026],
      ['America/New_York', '2027-01-01T03:00:00Z', 30, '2026-12-31', '2027-01-30', 2026],
      ['Pacific/Auckland', '2026-12-31T20:00:00Z', 30, '2027-01-01', '2027-01-31', 2027],
      ['America/New_York', '2027-01-01T05:00:00Z', 0, '2027-01-01', '2027-01-01', 2027],
      ['Pacific/Auckland', '2026-12-31T10:00:00Z', 0, '2026-12-31', '2026-12-31', 2026],
      // Terms that cross a change of summer time, in both directions.
      ['America/Los_Angeles', '2026-03-02T06:00:00Z', 30, '2026-03-01', '2026-03-31', 2026],
      ['America/Los_Angeles', '2026-10-11T06:30:00Z', 30, '2026-10-10', '2026-11-09', 2026],
      ['America/Los_Angeles', '2026-03-08T07:30:00Z', 0, '2026-03-07', '2026-03-07', 2026],
      ['Europe/Berlin', '2026-10-24T22:30:00Z', 30, '2026-10-25', '2026-11-24', 2026],
      ['Mars/Olympus', '2027-01-01T03:00:00Z', 30, '2027-01-01', '2027-01-31', 2027],
      [null, '2027-01-01T03:00:00Z', 30, '2027-01-01', '2027-01-31', 2027],
    ])('%s at %s, terms %i', async (timezone, at, terms, issueDay, dueDay, year) => {
      vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(at));
      queueIssuePath(draft(), { id: 'p1', timezone, invoiceNumberPrefix: 'INV', invoiceTermsDays: terms, settings: {} });
      await svc.issueInvoice('inv1', actor);
      expect(issueSet()).toMatchObject({
        issueDate: issueDay, dueDate: dueDay, invoiceNumber: `INV-${year}-0001`, updatedAt: new Date(at),
      });
      expect(counterYear()).toBe(year);
    });
  });

  it('stamps documentLocale from the partner language when the draft has none', async () => {
    queueIssuePath(draft(), { id: 'p1', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, settings: { language: 'fr-CA' } });
    await svc.issueInvoice('inv1', actor);
    expect(issueSet().documentLocale).toBe('fr-CA');
    expect(plan).toHaveBeenCalledWith(db, 'inv1');
    expect(plan).toHaveBeenCalledTimes(1);
  });

  it('never overwrites a documentLocale the draft already carries', async () => {
    queueIssuePath(draft({ documentLocale: 'de-DE' }), { id: 'p1', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, settings: { language: 'fr-CA' } });
    await svc.issueInvoice('inv1', actor);
    expect(issueSet().documentLocale).toBe('de-DE');
  });

  it("falls back to 'en' when the partner has no language setting", async () => {
    queueIssuePath(draft(), { id: 'p1', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, settings: {} });
    await svc.issueInvoice('inv1', actor);
    expect(issueSet().documentLocale).toBe('en');
  });

  // Phase C, Task 4: issuance fires an accounting-sync push job post-commit,
  // next to enqueueInvoicePdfRender.
  it('enqueues an accounting push for the issued invoice, keyed off the locked row', async () => {
    queueIssuePath(draft(), { id: 'p1', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, settings: {} });
    await svc.issueInvoice('inv1', actor);
    expect(enqueueAccountingInvoicePushMock).toHaveBeenCalledWith('inv1', 'p1', 'c1');
  });

  it('owes the accounting push before the job is queued, and a write that fails fails the issue (#15344)', async () => {
    queueIssuePath(draft(), { id: 'p1', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, settings: {} });
    vi.mocked(oweInvoicePush).mockClear();
    await svc.issueInvoice('inv1', actor);
    expect(oweInvoicePush).toHaveBeenCalledWith(expect.anything(), 'inv1', 'p1');
    expect(vi.mocked(oweInvoicePush).mock.invocationCallOrder[0]!).toBeLessThan(enqueueAccountingInvoicePushMock.mock.invocationCallOrder.at(-1)!);

    enqueueAccountingInvoicePushMock.mockClear();
    vi.mocked(oweInvoicePush).mockRejectedValueOnce(new Error('mapping insert failed'));
    queueIssuePath(draft(), { id: 'p1', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, settings: {} });
    await expect(svc.issueInvoice('inv1', actor)).rejects.toThrow('mapping insert failed');
    expect(enqueueAccountingInvoicePushMock).not.toHaveBeenCalled();
  });

  it('does not enqueue an auto-push when the partner has no invoice-push-capable connection (Xero W01 producer gate)', async () => {
    queueIssuePath(draft(), { id: 'p1', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, settings: {} });
    resolveActiveConnectionForMock.mockResolvedValueOnce(null);
    await svc.issueInvoice('inv1', actor);
    expect(resolveActiveConnectionForMock).toHaveBeenCalledWith('p1', 'invoicePush');
    expect(enqueueAccountingInvoicePushMock).not.toHaveBeenCalled();
  });

  it('enqueues the auto-push with the active connection id', async () => {
    queueIssuePath(draft(), { id: 'p1', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, settings: {} });
    resolveActiveConnectionForMock.mockResolvedValueOnce({ id: 'c1', provider: 'quickbooks' } as never);
    await svc.issueInvoice('inv1', actor);
    expect(enqueueAccountingInvoicePushMock).toHaveBeenCalledWith('inv1', 'p1', 'c1');
  });

  it('does not let a failed connection read fail the (already-committed) issuance', async () => {
    queueIssuePath(draft(), { id: 'p1', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, settings: {} });
    resolveActiveConnectionForMock.mockRejectedValueOnce(new Error('db blip'));
    await expect(svc.issueInvoice('inv1', actor)).resolves.toBeDefined();
    expect(enqueueAccountingInvoicePushMock).not.toHaveBeenCalled();
    expect(captureExceptionMock).toHaveBeenCalled();
  });

  it('does not let a failed accounting-push enqueue fail the (already-committed) issuance', async () => {
    queueIssuePath(draft(), { id: 'p1', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, settings: {} });
    enqueueAccountingInvoicePushMock.mockRejectedValueOnce(new Error('boom'));
    await expect(svc.issueInvoice('inv1', actor)).resolves.toBeDefined();
  });

  /**
   * Settings consolidation W02-API (M11, audit finding 22): the issue-time
   * `terms` stamp now goes through the SHARED resolveDocumentFooter, so it
   * considers `portal_branding.footerText` — the fallback the render path has
   * always had. Behaviour note: already-issued invoices are untouched (their
   * `terms` column is written and this path never re-runs); a NEWLY issued
   * invoice whose only configured footer is the portal-branding one now
   * FREEZES that text at issue instead of tracking later portal-branding
   * edits. That is the "one snapshot moment" direction rule 6 wants.
   */
  it('stamps terms from the portal-branding footer when the partner has none', async () => {
    queueIssuePath(
      draft(),
      { id: 'p1', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, settings: {}, invoiceFooter: null },
      [{ footerText: 'Powered by Acme Portal' }],
    );
    await svc.issueInvoice('inv1', actor);
    expect(issueSet().terms).toBe('Powered by Acme Portal');
  });

  it('prefers the org (portal-branding) footer over the partner default when both are set (#7510)', async () => {
    queueIssuePath(
      draft(),
      { id: 'p1', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, settings: {}, invoiceFooter: 'Partner footer' },
      [{ footerText: 'Portal footer' }],
    );
    await svc.issueInvoice('inv1', actor);
    expect(issueSet().terms).toBe('Portal footer');
  });

  it('stamps the partner footer when the org sets none', async () => {
    queueIssuePath(
      draft(),
      { id: 'p1', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, settings: {}, invoiceFooter: 'Partner footer' },
      [{ footerText: null }],
    );
    await svc.issueInvoice('inv1', actor);
    expect(issueSet().terms).toBe('Partner footer');
  });

  it("stamps the explicit empty marker '' (not NULL) when neither a partner footer nor a portal footer exists (#7216)", async () => {
    // NULL means "not frozen — resolve live" to the render path, so a NULL
    // stamp let a footer added after issue print on the issued invoice.
    queueIssuePath(
      draft(),
      { id: 'p1', invoiceNumberPrefix: 'INV', invoiceTermsDays: 30, settings: {}, invoiceFooter: null },
      [],
    );
    await svc.issueInvoice('inv1', actor);
    expect(issueSet().terms).toBe('');
  });
});

describe('updateIssuedDueDate', () => {
  beforeEach(() => { results.length = 0; vi.clearAllMocks(); });

  it('updates dueDate on a sent invoice and returns old/new in the audit payload', async () => {
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', dueDate: '2026-06-01' }]); // getOwnedInvoiceOr404
    queueResult([]); // db.update dueDate
    // recomputeInvoiceStatus internals:
    queueResult([{ id: 'i1', orgId: 'org1', invoiceNumber: 'INV-0001', total: '100.00', dueDate: '2026-09-01', voidedAt: null, paidAt: null, markedOverdueAt: null }]); // getOwnedInvoiceOr404
    queueResult([{ amount: '0.00' }]); // paidRows
    queueResult([]); // db.update status patch
    // final getOwnedInvoiceOr404
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', dueDate: '2026-09-01' }]);

    const result = await svc.updateIssuedDueDate('i1', '2026-09-01', actor);
    expect(result.audit).toEqual({ orgId: 'org1', invoiceId: 'i1', oldDueDate: '2026-06-01', newDueDate: '2026-09-01' });
    expect(result.invoice.dueDate).toBe('2026-09-01');
    expect(controls.renotice).toHaveBeenCalledWith(expect.anything(), 'i1');
  });

  it('re-derives status: an overdue invoice moved to a future due date flips back to partially_paid', async () => {
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    queueResult([{ id: 'i1', status: 'overdue', orgId: 'org1', partnerId: 'p1', dueDate: '2026-01-01' }]); // getOwnedInvoiceOr404
    queueResult([]); // db.update dueDate
    // recomputeInvoiceStatus internals: total 100, paid 40 -> balance 60 > 0, dueDate now future -> partially_paid
    queueResult([{ id: 'i1', orgId: 'org1', invoiceNumber: 'INV-0002', total: '100.00', dueDate: '2026-12-01', voidedAt: null, paidAt: null, markedOverdueAt: '2026-02-01' }]);
    queueResult([{ amount: '40.00' }]); // paidRows
    queueResult([]); // db.update status patch
    queueResult([{ id: 'i1', status: 'partially_paid', orgId: 'org1', partnerId: 'p1', dueDate: '2026-12-01' }]); // final getOwnedInvoiceOr404

    const result = await svc.updateIssuedDueDate('i1', '2026-12-01', actor);
    expect(result.invoice.status).toBe('partially_paid');
  });

  it.each(['draft', 'paid', 'void'])('409s (INVALID_STATE) when invoice status is %s', async (status) => {
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    queueResult([{ id: 'i1', status, orgId: 'org1', partnerId: 'p1', dueDate: '2026-06-01' }]);
    await expect(
      svc.updateIssuedDueDate('i1', '2026-09-01', actor)
    ).rejects.toMatchObject({ code: 'INVALID_STATE', status: 409 });
  });

  it('denies an actor without access to the invoice org (ORG_DENIED 403)', async () => {
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', dueDate: '2026-06-01' }]);
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['other-org'] };
    await expect(
      svc.updateIssuedDueDate('i1', '2026-09-01', actor)
    ).rejects.toMatchObject({ code: 'ORG_DENIED', status: 403 });
  });
});

describe('addCatalogLine / addBundleLine price-book resolution (#3775)', () => {
  beforeEach(() => { results.length = 0; vi.clearAllMocks(); });
  const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
  const values = () => (db as unknown as { values: Mock }).values;

  function queueInsertAndRecompute(lineRow: { lineTotal: string } & Record<string, unknown>) {
    queueResult([]);                    // sortOrder lookup
    queueResult([lineRow]);             // insert returning
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', amountPaid: '0.00', currencyCode: 'USD' }]);
    queueResult([{ lineTotal: lineRow.lineTotal, taxable: true, customerVisible: true }]);
    queueResult([{ taxExempt: false, taxRate: null }]);
    queueResult([{ defaultTaxRate: null }]); // recompute: partner tax rate (#6227)
    queueResult([]);                    // update invoices
  }

  it('addCatalogLine resolves in the INVOICE currency on the tx and snapshots cost only when margin is available', async () => {
    resolvePriceMock.mockResolvedValue(resolvedUsd({ unitPrice: '42.00', costBasis: '30.00' }));
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD' }]);
    queueResult([{ name: 'Seat', description: null, isBundle: false }]);
    queueInsertAndRecompute({ id: 'l1', unitPrice: '42.00', lineTotal: '84.00' });

    const line = await svc.addCatalogLine('i1', 'cat-1', 2, actor);
    expect(line.unitPrice).toBe('42.00');
    expect(resolvePrice).toHaveBeenCalledWith(
      'cat-1', 'USD', 'org1',
      expect.objectContaining({ userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] }),
      expect.anything()
    );
    expect(values()).toHaveBeenCalledWith(expect.objectContaining({
      catalogItemId: 'cat-1', unitPrice: '42.00', costBasis: '30.00', taxable: true, lineTotal: '84.00'
    }));
  });

  it('addCatalogLine inserts costBasis null when the cost currency differs (marginAvailable false)', async () => {
    resolvePriceMock.mockResolvedValue(resolvedUsd({ costBasis: '30.00', costCurrency: 'CAD', marginAvailable: false }));
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD' }]);
    queueResult([{ name: 'Seat', description: null, isBundle: false }]);
    queueInsertAndRecompute({ id: 'l1', unitPrice: '10.00', lineTotal: '10.00' });

    await svc.addCatalogLine('i1', 'cat-1', 1, actor);
    expect(values()).toHaveBeenCalledWith(expect.objectContaining({ unitPrice: '10.00', costBasis: null }));
  });

  it('addCatalogLine maps a resolver gap to NO_PRICE_FOR_CURRENCY (409) and inserts nothing', async () => {
    resolvePriceMock.mockRejectedValue(new CatalogServiceError('No EUR price', 409, 'NO_PRICE_FOR_CURRENCY'));
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'EUR' }]);
    await expect(svc.addCatalogLine('i1', 'cat-1', 1, actor))
      .rejects.toMatchObject({ code: 'NO_PRICE_FOR_CURRENCY', status: 409 });
    await expect(svc.addCatalogLine('i1', 'cat-1', 1, actor)).rejects.toBeInstanceOf(InvoiceServiceError);
    expect(values()).not.toHaveBeenCalled();
  });

  it('addCatalogLine maps a PRICE_NOT_REPRESENTABLE legacy row to a typed 409 (#3775 review #4) and inserts nothing', async () => {
    resolvePriceMock.mockRejectedValue(new CatalogServiceError('JPY 100.50 not representable', 409, 'PRICE_NOT_REPRESENTABLE'));
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'JPY' }]);
    await expect(svc.addCatalogLine('i1', 'cat-1', 1, actor))
      .rejects.toMatchObject({ code: 'PRICE_NOT_REPRESENTABLE', status: 409 });
    expect(values()).not.toHaveBeenCalled();
  });

  const econUsd = (over: Partial<Awaited<ReturnType<typeof computeBundleEconomics>>> = {}) => ({
    currencyCode: 'USD', headlinePrice: '100.00', headlineGap: null, headlineGapMessage: null,
    priceBookComplete: true, marginAvailable: true,
    totalCost: '40.00', margin: '60.00', marginPct: 60, allocationTotal: '100.00',
    allocationAvailable: true, allocationMatchesHeadline: true, missingPriceComponentIds: [] as string[],
    missingCostComponentIds: [] as string[], ...over,
  });

  it('addBundleLine computes economics in the INVOICE currency and snapshots child cost only in the same currency', async () => {
    bundleEconMock.mockResolvedValue(econUsd());
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD' }]);
    queueResult([{ name: 'Bundle', description: null }]);
    queueInsertAndRecompute({ id: 'parent', sortOrder: 1, unitPrice: '100.00', lineTotal: '100.00' });
    queueResult([
      { componentItemId: 'c-usd', quantity: '1.00', showOnInvoice: true, revenueAllocation: null, name: 'A', description: null, costBasis: '10.00', costCurrency: 'USD' },
      { componentItemId: 'c-cad', quantity: '1.00', showOnInvoice: false, revenueAllocation: null, name: 'B', description: null, costBasis: '30.00', costCurrency: 'CAD' },
    ]);
    queueResult([]); queueResult([]); // two child inserts
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', amountPaid: '0.00', currencyCode: 'USD' }]);
    queueResult([{ lineTotal: '100.00', taxable: true, customerVisible: true }]);
    queueResult([{ taxExempt: false, taxRate: null }]);
    queueResult([{ defaultTaxRate: null }]); // recompute: partner tax rate (#6227)
    queueResult([]);

    const parent = await svc.addBundleLine('i1', 'b-1', 1, actor);
    expect(parent.id).toBe('parent');
    expect(computeBundleEconomics).toHaveBeenCalledWith(
      'b-1', 'USD', 'org1', expect.objectContaining({ partnerId: 'p1' }), expect.anything()
    );
    expect(values()).toHaveBeenCalledWith(expect.objectContaining({ catalogItemId: 'b-1', unitPrice: '100.00', costBasis: '40.00' }));
    expect(values()).toHaveBeenCalledWith(expect.objectContaining({ catalogItemId: 'c-usd', costBasis: '10.00' }));
    expect(values()).toHaveBeenCalledWith(expect.objectContaining({ catalogItemId: 'c-cad', costBasis: null }));
  });

  it('addBundleLine stamps a NULL parent cost when a component cost is unknown — never a partial or zero sum (#9223)', async () => {
    bundleEconMock.mockResolvedValue(econUsd({
      marginAvailable: false, totalCost: null, margin: null, marginPct: null, missingCostComponentIds: ['c-null'],
    }));
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD' }]);
    queueResult([{ name: 'Bundle', description: null }]);
    queueInsertAndRecompute({ id: 'parent', sortOrder: 1, unitPrice: '100.00', lineTotal: '100.00' });
    queueResult([
      { componentItemId: 'c-usd', quantity: '1.00', showOnInvoice: true, revenueAllocation: null, name: 'A', description: null, costBasis: '10.00', costCurrency: 'USD' },
      { componentItemId: 'c-null', quantity: '1.00', showOnInvoice: false, revenueAllocation: null, name: 'B', description: null, costBasis: null, costCurrency: 'USD' },
    ]);
    queueResult([]); queueResult([]); // two child inserts
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', amountPaid: '0.00', currencyCode: 'USD' }]);
    queueResult([{ lineTotal: '100.00', taxable: true, customerVisible: true }]);
    queueResult([{ taxExempt: false, taxRate: null }]);
    queueResult([{ defaultTaxRate: null }]);
    queueResult([]);

    await svc.addBundleLine('i1', 'b-1', 1, actor);
    expect(values()).toHaveBeenCalledWith(expect.objectContaining({ catalogItemId: 'b-1', unitPrice: '100.00', costBasis: null }));
    expect(values()).toHaveBeenCalledWith(expect.objectContaining({ catalogItemId: 'c-usd', costBasis: '10.00' }));
    expect(values()).toHaveBeenCalledWith(expect.objectContaining({ catalogItemId: 'c-null', costBasis: null }));
  });

  it('addBundleLine (JPY, #3775 review #4/#8): persists the whole-yen parent cost and snapshots a fractional-yen legacy child cost as null', async () => {
    bundleEconMock.mockResolvedValue(econUsd({ currencyCode: 'JPY', headlinePrice: '1000.00', totalCost: '51.00', margin: '949.00', marginPct: 94.9, allocationTotal: '0.00' }));
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'JPY' }]);
    queueResult([{ name: 'Bundle', description: null }]);
    queueInsertAndRecompute({ id: 'parent', sortOrder: 1, unitPrice: '1000.00', lineTotal: '1000.00' });
    queueResult([
      { componentItemId: 'c-ok', quantity: '1.00', showOnInvoice: true, revenueAllocation: null, name: 'A', description: null, costBasis: '250.00', costCurrency: 'JPY' },
      { componentItemId: 'c-legacy', quantity: '0.50', showOnInvoice: true, revenueAllocation: null, name: 'B', description: null, costBasis: '100.50', costCurrency: 'JPY' },
    ]);
    queueResult([]); queueResult([]);
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', amountPaid: '0.00', currencyCode: 'JPY' }]);
    queueResult([{ lineTotal: '1000.00', taxable: true, customerVisible: true }]);
    queueResult([{ taxExempt: false, taxRate: null }]);
    queueResult([{ defaultTaxRate: null }]); // recompute: partner tax rate (#6227)
    queueResult([]);

    await svc.addBundleLine('i1', 'b-1', 1, actor);
    expect(computeBundleEconomics).toHaveBeenCalledWith('b-1', 'JPY', 'org1', expect.anything(), expect.anything());
    expect(values()).toHaveBeenCalledWith(expect.objectContaining({ catalogItemId: 'b-1', unitPrice: '1000.00', costBasis: '51.00' }));
    expect(values()).toHaveBeenCalledWith(expect.objectContaining({ catalogItemId: 'c-ok', costBasis: '250.00' }));
    expect(values()).toHaveBeenCalledWith(expect.objectContaining({ catalogItemId: 'c-legacy', costBasis: null }));
  });

  it('addBundleLine (#3775 review #7): copies a component revenueAllocation only when its allocationCurrency is the INVOICE currency', async () => {
    bundleEconMock.mockResolvedValue(econUsd({ currencyCode: 'EUR', allocationAvailable: false, allocationTotal: null, allocationMatchesHeadline: false }));
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'EUR' }]);
    queueResult([{ name: 'Bundle', description: null }]);
    queueInsertAndRecompute({ id: 'parent', sortOrder: 1, unitPrice: '100.00', lineTotal: '100.00' });
    queueResult([
      { componentItemId: 'c-eur', quantity: '1.00', showOnInvoice: true, revenueAllocation: '60.00', allocationCurrency: 'EUR', name: 'A', description: null, costBasis: '10.00', costCurrency: 'EUR' },
      { componentItemId: 'c-usd', quantity: '1.00', showOnInvoice: true, revenueAllocation: '40.00', allocationCurrency: 'USD', name: 'B', description: null, costBasis: '10.00', costCurrency: 'EUR' },
      { componentItemId: 'c-none', quantity: '1.00', showOnInvoice: true, revenueAllocation: null, allocationCurrency: null, name: 'C', description: null, costBasis: null, costCurrency: 'EUR' },
    ]);
    queueResult([]); queueResult([]); queueResult([]);
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', amountPaid: '0.00', currencyCode: 'EUR' }]);
    queueResult([{ lineTotal: '100.00', taxable: true, customerVisible: true }]);
    queueResult([{ taxExempt: false, taxRate: null }]);
    queueResult([{ defaultTaxRate: null }]); // recompute: partner tax rate (#6227)
    queueResult([]);

    await svc.addBundleLine('i1', 'b-1', 1, actor);
    expect(values()).toHaveBeenCalledWith(expect.objectContaining({ catalogItemId: 'c-eur', revenueAllocation: '60.00' }));
    // USD allocation on an EUR invoice: unavailable (null), never relabelled as EUR 40.00
    expect(values()).toHaveBeenCalledWith(expect.objectContaining({ catalogItemId: 'c-usd', revenueAllocation: null }));
    expect(values()).toHaveBeenCalledWith(expect.objectContaining({ catalogItemId: 'c-none', revenueAllocation: null }));
  });

  it('addBundleLine throws NO_PRICE_FOR_CURRENCY (409) when the bundle has no headline price', async () => {
    bundleEconMock.mockResolvedValue(econUsd({ currencyCode: 'EUR', headlinePrice: null, priceBookComplete: false, totalCost: null }));
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'EUR' }]);
    await expect(svc.addBundleLine('i1', 'b-1', 1, actor))
      .rejects.toMatchObject({ code: 'NO_PRICE_FOR_CURRENCY', status: 409 });
    expect(values()).not.toHaveBeenCalled();
  });

  // #3775 review #1: a legacy non-representable headline (JPY 100.50) is a GAP
  // for economics, not a raw CatalogServiceError. addBundleLine must map it to a
  // typed InvoiceServiceError so the route answers 409 (not 500) and the
  // operator gets the actionable "correct the JPY price" text.
  it('addBundleLine maps a PRICE_NOT_REPRESENTABLE headline gap to a typed 409 and inserts nothing', async () => {
    bundleEconMock.mockResolvedValue(econUsd({
      currencyCode: 'JPY', headlinePrice: null, priceBookComplete: false, totalCost: null,
      headlineGap: 'PRICE_NOT_REPRESENTABLE',
      headlineGapMessage: 'Price-book price 100.50 for "Kit" is not representable in JPY — correct the JPY price before using this item',
    }));
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'JPY' }]);
    await expect(svc.addBundleLine('i1', 'b-1', 1, actor)).rejects.toMatchObject({
      code: 'PRICE_NOT_REPRESENTABLE', status: 409,
      message: expect.stringContaining('not representable in JPY'),
    });
    expect(values()).not.toHaveBeenCalled();
  });

  it('addBundleLine throws PRICE_BOOK_INCOMPLETE (409) when a component lacks a price and inserts nothing', async () => {
    bundleEconMock.mockResolvedValue(econUsd({ currencyCode: 'EUR', priceBookComplete: false, totalCost: null, missingPriceComponentIds: ['c-2', 'c-3'] }));
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'EUR' }]);
    await expect(svc.addBundleLine('i1', 'b-1', 1, actor))
      .rejects.toMatchObject({ code: 'PRICE_BOOK_INCOMPLETE', status: 409, message: 'Bundle has no EUR price for 2 component(s)' });
    expect(values()).not.toHaveBeenCalled();
  });
});

describe('addContractLine', () => {
  beforeEach(() => { results.length = 0; vi.clearAllMocks(); });

  // Helper: queue the 6 DB calls that insertLineAndRecompute + recomputeInvoiceTotals need.
  function queueInsertAndRecompute(lineRow: unknown) {
    queueResult([]);                    // sortOrder lookup (no existing lines)
    queueResult([lineRow]);             // insert invoiceLines → returning new line
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', amountPaid: '0.00' }]); // recomputeInvoiceTotals re-fetch
    queueResult([{ lineTotal: (lineRow as { lineTotal: string }).lineTotal, taxable: false, customerVisible: true }]); // select lines
    queueResult([{ taxExempt: false, taxRate: null }]); // effectiveRateForOrg
    queueResult([{ defaultTaxRate: null }]); // recompute: partner tax rate (#6227)
    queueResult([]);                    // update invoices
  }

  it('non-catalog path: sets sourceType=contract and returns the inserted line with normalized values', async () => {
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD' }]);
    queueResult([{ id: 'ct1', orgId: 'org1', currencyCode: 'USD' }]); // #3778: parent contract locked FOR UPDATE
    queueInsertAndRecompute({ id: 'l1', sourceType: 'contract', sourceId: null, catalogItemId: null,
      description: 'Managed services (flat)', quantity: '1', unitPrice: '500.00',
      lineTotal: '500.00', taxable: false, customerVisible: true });

    const { line, pricedFrom } = await svc.addContractLine('i1', {
      description: 'Managed services (flat)', quantity: '1', unitPrice: '500.00',
      taxable: false, catalogItemId: null, sourceId: null, contractId: 'ct1'
    }, actor);

    expect(line.sourceType).toBe('contract');
    expect(line.lineTotal).toBe('500.00');
    expect(pricedFrom).toBe('contract_snapshot');
    expect(resolvePrice).not.toHaveBeenCalled();
  });

  it('catalog path: resolves price via resolvePrice and uses its unitPrice, taxable, costBasis (not caller-supplied)', async () => {
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    // resolvePrice returns a known price that differs from what caller would supply
    resolvePriceMock.mockResolvedValue(resolvedUsd({ unitPrice: '99.00', costBasis: '45.00' }));
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD' }]);
    queueResult([{ id: 'ct1', orgId: 'org1', currencyCode: 'USD' }]); // #3778: parent contract locked FOR UPDATE — B2 guard reads its currency
    queueResult([{ name: 'Managed endpoint' }]); // #9664: catalog item name → line title
    queueInsertAndRecompute({ id: 'l2', sourceType: 'contract', sourceId: 'cl-1', catalogItemId: 'cat-1',
      description: 'Managed endpoint', quantity: '3', unitPrice: '99.00',
      lineTotal: '297.00', taxable: true, customerVisible: true });

    const { line, pricedFrom } = await svc.addContractLine('i1', {
      description: 'Managed endpoint',
      quantity: '3',
      unitPrice: '999.00', // caller-supplied price — must be ignored on catalog path
      taxable: false,      // caller-supplied taxable — must be overridden by resolvePrice
      catalogItemId: 'cat-1',
      sourceId: 'cl-1',
      contractId: 'ct1',
    }, actor);

    // resolvePrice must have been called in the INVOICE's currency, on the
    // locked tx, with the correct org + actor (wave 3: price-book resolution).
    expect(resolvePrice).toHaveBeenCalledWith(
      'cat-1', 'USD', 'org1',
      expect.objectContaining({ userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] }),
      expect.anything()
    );
    // Line uses the resolved price, not the caller-supplied 999.00
    expect(line.unitPrice).toBe('99.00');
    expect(line.lineTotal).toBe('297.00');
    expect(pricedFrom).toBe('price_book');
    const valuesMock = (db as unknown as { values: Mock }).values;
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ unitPrice: '99.00', costBasis: '45.00', taxable: true }));
  });

  it('catalog path: a PRICE_NOT_REPRESENTABLE legacy row (#3775 review #4) also falls back to the contract snapshot — the bad row never lands', async () => {
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    resolvePriceMock.mockRejectedValue(new CatalogServiceError('JPY 100.50 not representable', 409, 'PRICE_NOT_REPRESENTABLE'));
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'JPY' }]);
    queueResult([{ id: 'ct1', orgId: 'org1', currencyCode: 'JPY' }]); // #3778: parent contract locked FOR UPDATE
    queueResult([{ name: 'Managed endpoint' }]); // #9664: catalog item name → line title
    queueInsertAndRecompute({ id: 'l3', sourceType: 'contract', sourceId: 'cl-1', catalogItemId: 'cat-1',
      description: 'Managed endpoint', quantity: '2', unitPrice: '100.00', lineTotal: '200.00', taxable: true, customerVisible: true });

    const { pricedFrom } = await svc.addContractLine('i1', {
      description: 'Managed endpoint', quantity: '2', unitPrice: '100', taxable: true,
      catalogItemId: 'cat-1', sourceId: 'cl-1', contractId: 'ct1',
    }, actor);

    expect(pricedFrom).toBe('contract_snapshot');
    const valuesMock = (db as unknown as { values: Mock }).values;
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ unitPrice: '100.00', costBasis: null, catalogItemId: 'cat-1' }));
  });

  it('catalog path: a price-book gap falls back to the contract line snapshot (pricedFrom contract_snapshot, costBasis null)', async () => {
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    resolvePriceMock.mockRejectedValue(new CatalogServiceError('No EUR price', 409, 'NO_PRICE_FOR_CURRENCY'));
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'EUR' }]);
    queueResult([{ id: 'ct1', orgId: 'org1', currencyCode: 'EUR' }]); // #3778: parent contract locked FOR UPDATE — B2 guard: the snapshot is in the invoice currency
    queueResult([{ name: 'Managed endpoint' }]); // #9664: catalog item name → line title
    queueInsertAndRecompute({ id: 'l3', sourceType: 'contract', sourceId: 'cl-1', catalogItemId: 'cat-1',
      description: 'Managed endpoint', quantity: '2', unitPrice: '80.00', lineTotal: '160.00', taxable: true, customerVisible: true });

    const { line, pricedFrom } = await svc.addContractLine('i1', {
      description: 'Managed endpoint', quantity: '2', unitPrice: '80', taxable: true,
      catalogItemId: 'cat-1', sourceId: 'cl-1', contractId: 'ct1',
    }, actor);

    expect(pricedFrom).toBe('contract_snapshot');
    expect(line.unitPrice).toBe('80.00');
    const valuesMock = (db as unknown as { values: Mock }).values;
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({
      unitPrice: '80.00', taxable: true, costBasis: null, catalogItemId: 'cat-1', lineTotal: '160.00'
    }));
  });

  it('catalog path: a non-gap CatalogServiceError still propagates (no snapshot fallback)', async () => {
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    resolvePriceMock.mockRejectedValue(new CatalogServiceError('Catalog item not found', 404, 'ITEM_NOT_FOUND'));
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'EUR' }]);
    queueResult([{ id: 'ct1', orgId: 'org1', currencyCode: 'EUR' }]); // #3778: parent contract locked FOR UPDATE
    await expect(
      svc.addContractLine('i1', { description: 'x', quantity: '1', unitPrice: '80.00', taxable: true, catalogItemId: 'cat-1', contractId: 'ct1' }, actor)
    ).rejects.toMatchObject({ status: 404, code: 'ITEM_NOT_FOUND' });
    expect((db as unknown as { values: Mock }).values).not.toHaveBeenCalled();
  });

  it('throws CURRENCY_MISMATCH (400) when the source contract currency differs from the invoice header', async () => {
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'GBP' }]);
    queueResult([{ id: 'ct1', orgId: 'org1', currencyCode: 'EUR' }]); // #3778: parent contract locked FOR UPDATE
    await expect(
      svc.addContractLine('i1', {
        description: 'Managed services (flat)', quantity: '1', unitPrice: '500.00',
        taxable: false, catalogItemId: null, sourceId: 'cl-1', contractId: 'ct1'
      }, actor)
    ).rejects.toMatchObject({ code: 'CURRENCY_MISMATCH', status: 400 });
  });

  it('non-catalog path: throws INVALID_AMOUNT (400) when unitPrice is negative', async () => {
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD' }]);
    queueResult([{ id: 'ct1', orgId: 'org1', currencyCode: 'USD' }]); // #3778: parent contract locked FOR UPDATE
    await expect(
      svc.addContractLine('i1', { description: 'x', quantity: '1', unitPrice: '-5.00', taxable: false, contractId: 'ct1' }, actor)
    ).rejects.toMatchObject({ code: 'INVALID_AMOUNT', status: 400 });
  });

  it('non-catalog path: throws INVALID_AMOUNT (400) when quantity is negative', async () => {
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD' }]);
    queueResult([{ id: 'ct1', orgId: 'org1', currencyCode: 'USD' }]); // #3778: parent contract locked FOR UPDATE
    await expect(
      svc.addContractLine('i1', { description: 'x', quantity: '-2', unitPrice: '10.00', taxable: false, contractId: 'ct1' }, actor)
    ).rejects.toMatchObject({ code: 'INVALID_AMOUNT', status: 400 });
  });

  it('rejects a non-draft invoice with NOT_A_DRAFT (409)', async () => {
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1' }]);
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    await expect(
      svc.addContractLine('i1', { description: 'x', quantity: '1', unitPrice: '100.00', taxable: false, contractId: 'ct1' }, actor)
    ).rejects.toMatchObject({ code: 'NOT_A_DRAFT', status: 409 });
  });

  it('denies an actor without access to the invoice org (ORG_DENIED 403)', async () => {
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1' }]);
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['other-org'] };
    await expect(
      svc.addContractLine('i1', { description: 'x', quantity: '1', unitPrice: '100.00', taxable: false, contractId: 'ct1' }, actor)
    ).rejects.toMatchObject({ code: 'ORG_DENIED', status: 403 });
  });

  // #9664: a contract line used to land with name NULL, so the invoice editor's
  // Name box was empty. The title is the catalog item's name or the contract
  // line text's first line; `description` keeps only what the title does not
  // already say, because every renderer prints name + description as title +
  // blurb and a copied title would print twice on the customer's invoice.
  describe('line name (#9664)', () => {
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    const lineRow = { id: 'l9', sourceType: 'contract', lineTotal: '500.00', taxable: false, customerVisible: true };
    const inserted = () => (db as unknown as { values: Mock }).values.mock.calls[0]![0] as { name: unknown; description: unknown };
    function queueNonCatalog() {
      queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD' }]);
      queueResult([{ id: 'ct1', orgId: 'org1', currencyCode: 'USD' }]);
      queueInsertAndRecompute(lineRow);
    }
    const nonCatalog = (description: string) => svc.addContractLine('i1', {
      description, quantity: '1', unitPrice: '500.00', taxable: false, catalogItemId: null, sourceId: 'cl-1', contractId: 'ct1',
    }, actor);

    it('non-catalog, one-line text: the text is the name and no blurb repeats it', async () => {
      queueNonCatalog();
      await nonCatalog('  Managed services (flat)  ');
      expect(inserted()).toMatchObject({ name: 'Managed services (flat)', description: null });
    });

    it('non-catalog, multi-line text: the first line is the name, the rest is the blurb', async () => {
      queueNonCatalog();
      await nonCatalog('Managed services\n  Includes patching\nand AV  \n');
      expect(inserted()).toMatchObject({ name: 'Managed services', description: 'Includes patching\nand AV' });
    });

    it('non-catalog, leading blank lines are skipped for the name', async () => {
      queueNonCatalog();
      await nonCatalog('\n\n  Backup  \nNightly');
      expect(inserted()).toMatchObject({ name: 'Backup', description: 'Nightly' });
    });

    it('non-catalog, Windows line endings split the same way', async () => {
      queueNonCatalog();
      await nonCatalog('Backup\r\nNightly\r\nOffsite');
      expect(inserted()).toMatchObject({ name: 'Backup', description: 'Nightly\nOffsite' });
    });

    // #9664 review: a derived line (hour-block overage) appends its marker to
    // the TITLE, so a multi-line base text never pushes it into the blurb.
    it('titleSuffix lands on the title line, not after the blurb', async () => {
      queueNonCatalog();
      await svc.addContractLine('i1', {
        description: 'Support hours\nPriority queue', titleSuffix: ' — hours over block, 2026-07-01 – 2026-08-01',
        quantity: '2', unitPrice: '150.00', taxable: false, catalogItemId: null, sourceId: 'cl-1', contractId: 'ct1',
      }, actor);
      expect(inserted()).toMatchObject({
        name: 'Support hours — hours over block, 2026-07-01 – 2026-08-01', description: 'Priority queue',
      });
    });

    it('titleSuffix survives the 255 cap', async () => {
      queueNonCatalog();
      const suffix = ' — hours over block, 2026-07-01 – 2026-08-01';
      await svc.addContractLine('i1', {
        description: 'B'.repeat(300), titleSuffix: suffix,
        quantity: '2', unitPrice: '150.00', taxable: false, catalogItemId: null, sourceId: 'cl-1', contractId: 'ct1',
      }, actor);
      const row = inserted();
      expect((row.name as string).length).toBe(255);
      expect((row.name as string).endsWith(`…${suffix}`)).toBe(true);
      expect(row.description).toBe('B'.repeat(300));
    });

    it('non-catalog, a first line longer than the name column is capped and the full text stays as the blurb', async () => {
      queueNonCatalog();
      const long = 'A'.repeat(300);
      await nonCatalog(long);
      const row = inserted();
      expect((row.name as string).length).toBe(255);
      expect(row.name).toBe('A'.repeat(254) + '…');
      expect(row.description).toBe(long);
    });

    it('catalog path: the catalog item name is the title and the contract text stays as the blurb', async () => {
      resolvePriceMock.mockResolvedValue(resolvedUsd({ unitPrice: '99.00', costBasis: '45.00' }));
      queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD' }]);
      queueResult([{ id: 'ct1', orgId: 'org1', currencyCode: 'USD' }]);
      queueResult([{ name: 'Endpoint Protection' }]); // catalog item name
      queueInsertAndRecompute(lineRow);
      await svc.addContractLine('i1', {
        description: 'Managed endpoint — Dallas office', quantity: '3', unitPrice: '99.00', taxable: true,
        catalogItemId: 'cat-1', sourceId: 'cl-1', contractId: 'ct1',
      }, actor);
      expect(inserted()).toMatchObject({ name: 'Endpoint Protection', description: 'Managed endpoint — Dallas office' });
    });

    it('catalog path: contract text identical to the catalog name is not repeated as a blurb', async () => {
      resolvePriceMock.mockResolvedValue(resolvedUsd({ unitPrice: '99.00', costBasis: '45.00' }));
      queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD' }]);
      queueResult([{ id: 'ct1', orgId: 'org1', currencyCode: 'USD' }]);
      queueResult([{ name: 'Endpoint Protection' }]);
      queueInsertAndRecompute(lineRow);
      await svc.addContractLine('i1', {
        description: ' Endpoint Protection ', quantity: '3', unitPrice: '99.00', taxable: true,
        catalogItemId: 'cat-1', sourceId: 'cl-1', contractId: 'ct1',
      }, actor);
      expect(inserted()).toMatchObject({ name: 'Endpoint Protection', description: null });
    });

    it('catalog path on a price-book gap still names the line from the catalog item', async () => {
      resolvePriceMock.mockRejectedValue(new CatalogServiceError('No EUR price', 409, 'NO_PRICE_FOR_CURRENCY'));
      queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'EUR' }]);
      queueResult([{ id: 'ct1', orgId: 'org1', currencyCode: 'EUR' }]);
      queueResult([{ name: 'Endpoint Protection' }]);
      queueInsertAndRecompute(lineRow);
      await svc.addContractLine('i1', {
        description: 'Managed endpoint', quantity: '2', unitPrice: '80', taxable: true,
        catalogItemId: 'cat-1', sourceId: 'cl-1', contractId: 'ct1',
      }, actor);
      expect(inserted()).toMatchObject({ name: 'Endpoint Protection', description: 'Managed endpoint' });
    });
  });
});

describe('changeInvoiceCurrency (draft currency immutability, #3774)', () => {
  beforeEach(() => { results.length = 0; vi.clearAllMocks(); });
  const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };

  it('rejects a non-draft invoice with NOT_A_DRAFT (409)', async () => {
    // locked invoice select → issued row
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD' }]);
    await expect(
      svc.changeInvoiceCurrency('i1', { currencyCode: 'EUR', clearLines: false }, actor)
    ).rejects.toMatchObject({ code: 'NOT_A_DRAFT', status: 409 });
  });

  it('throws INVOICE_NOT_FOUND (404) when the invoice is absent', async () => {
    queueResult([]);
    await expect(
      svc.changeInvoiceCurrency('missing', { currencyCode: 'EUR', clearLines: false }, actor)
    ).rejects.toMatchObject({ code: 'INVOICE_NOT_FOUND', status: 404 });
  });

  it('refuses to restamp over monetary lines without clearLines (CURRENCY_LOCKED 409)', async () => {
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD', taxRate: null, amountPaid: '0.00' }]);
    queueResult([{ id: 'l1' }]); // one monetary line
    await expect(
      svc.changeInvoiceCurrency('i1', { currencyCode: 'EUR', clearLines: false }, actor)
    ).rejects.toMatchObject({ code: 'CURRENCY_LOCKED', status: 409 });
    const deleteMock = (db as unknown as { delete: Mock }).delete;
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('restamps a line-less draft and returns the new currency', async () => {
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD', taxRate: null, amountPaid: '0.00' }]);
    queueResult([]); // no lines
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'EUR' }]); // update returning
    const updated = await svc.changeInvoiceCurrency('i1', { currencyCode: 'EUR', clearLines: false }, actor);
    expect(updated.currencyCode).toBe('EUR');
    const setMock = (db as unknown as { set: Mock }).set;
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({ currencyCode: 'EUR' }));
    const deleteMock = (db as unknown as { delete: Mock }).delete;
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('clearLines: true deletes the lines and restamps atomically', async () => {
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD', taxRate: null, amountPaid: '0.00' }]);
    queueResult([{ id: 'l1' }, { id: 'l2' }]); // two monetary lines
    queueResult([]); // delete
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'JPY', total: '0.00' }]); // update returning
    const updated = await svc.changeInvoiceCurrency('i1', { currencyCode: 'JPY', clearLines: true }, actor);
    expect(updated.currencyCode).toBe('JPY');
    const deleteMock = (db as unknown as { delete: Mock }).delete;
    expect(deleteMock).toHaveBeenCalledTimes(1);
    const setMock = (db as unknown as { set: Mock }).set;
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      currencyCode: 'JPY', subtotal: '0.00', taxTotal: '0.00', total: '0.00', balance: '0.00'
    }));
  });

  it('same-currency change is a no-op (returns the row untouched)', async () => {
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'EUR', taxRate: null, amountPaid: '0.00' }]);
    const updated = await svc.changeInvoiceCurrency('i1', { currencyCode: 'EUR', clearLines: true }, actor);
    expect(updated.currencyCode).toBe('EUR');
    const setMock = (db as unknown as { set: Mock }).set;
    expect(setMock).not.toHaveBeenCalled();
    const deleteMock = (db as unknown as { delete: Mock }).delete;
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('denies an actor without access to the invoice org (ORG_DENIED 403)', async () => {
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD', taxRate: null, amountPaid: '0.00' }]);
    const denied = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['other-org'] };
    await expect(
      svc.changeInvoiceCurrency('i1', { currencyCode: 'EUR', clearLines: false }, denied)
    ).rejects.toMatchObject({ code: 'ORG_DENIED', status: 403 });
  });
});

describe('assembly consumers — currency override + blocked-by-currency groups (#3776)', () => {
  beforeEach(() => {
    results.length = 0; vi.clearAllMocks();
    // AI chargeback (#7608): no AI usage charges unless a test says otherwise.
    (gatherOrgAiUsageCharges as Mock).mockResolvedValue({ included: [], blockedByCurrency: {}, missingRate: [], heldForHourBlock: { count: 0, hours: 0 } });
  });
  const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
  const spec = (lineTotal: string, sourceId = 'te1'): DraftLineSpec => ({
    sourceType: 'time_entry', sourceId, catalogItemId: null, ticketId: null, description: 'Work',
    quantity: '1.00', unitPrice: lineTotal, costBasis: null, taxable: false, customerVisible: true,
    lineTotal, isUnapprovedTime: false, workedMinutes: null, workDate: '2026-06-03'
  });
  const empty = () => ({ included: [], blockedByCurrency: {}, missingRate: [], heldForHourBlock: { count: 0, hours: 0 } });
  const gap = (sourceId: string, quantity = '1.50') => ({
    sourceType: 'time_entry' as const, sourceId, ticketId: 'tk1', description: 'Work', quantity, currencyCode: 'USD', isApproved: false
  });
  const draftRow = (currencyCode = 'USD') => ({
    id: 'inv1', partnerId: 'p1', orgId: 'org1', siteId: null, status: 'draft', currencyCode,
    taxRate: null, amountPaid: '0.00', subtotal: '0.00', total: '0.00', balance: '0.00'
  });
  const queueTail = (currencyCode = 'USD') => {
    queueResult([]);                  // materializeLines insert
    queueResult([draftRow(currencyCode)]); // recompute: owned invoice
    queueResult([]);                  // recompute: lines
    queueResult([{ taxExempt: false, taxRate: null }]); // recompute: org tax rate
    queueResult([{ defaultTaxRate: null }]);            // recompute: partner tax rate (#6227)
    queueResult([]);                  // recompute: update
    queueResult([draftRow(currencyCode)]); // getInvoice: owned invoice
    queueResult([]);                  // getInvoice: lines
    queueResult([]);                  // getInvoice: grouped evidence counts
    queueResult([]);                  // getInvoice: stripe connection
  };

  it('summarizeBlocked counts and sums per currency at that currency\'s minor unit', () => {
    const out = svc.summarizeBlocked({
      EUR: [spec('100.00'), spec('0.50', 'te2')],
      JPY: [spec('330.00', 'te3')],
      UNKNOWN: [spec('2.50', 'te4')],
    });
    expect(out).toEqual([
      { currencyCode: 'EUR', count: 2, amount: '100.50' },
      { currencyCode: 'JPY', count: 1, amount: '330.00' },
      { currencyCode: 'UNKNOWN', count: 1, amount: '2.50' },
    ]);
    expect(svc.summarizeBlocked({})).toEqual([]);
  });

  it('(a) org: every gathered row blocked → ALL_BLOCKED_BY_CURRENCY 409 with a summary, transient draft deleted', async () => {
    queueResult([{ timezone: 'UTC' }]);        // partner timezone (#8603)
    queueResult([{ currencyCode: 'USD' }]);   // org currency
    queueResult([draftRow('USD')]);            // draft insert returning
    queueResult([]);                           // delete transient draft
    (gatherOrgTimeEntries as Mock).mockResolvedValue({ included: [], blockedByCurrency: { EUR: [spec('100.00')] }, missingRate: [], heldForHourBlock: { count: 0, hours: 0 } });
    (gatherOrgParts as Mock).mockResolvedValue(empty());
    await expect(
      svc.assembleDraftFromOrg({ orgId: 'org1', from: '2026-06-01', to: '2026-06-30' }, actor)
    ).rejects.toMatchObject({
      code: 'ALL_BLOCKED_BY_CURRENCY', status: 409,
      details: { blockedByCurrency: [{ currencyCode: 'EUR', count: 1, amount: '100.00' }] }
    });
    const deleteMock = (db as unknown as { delete: Mock }).delete;
    expect(deleteMock).toHaveBeenCalledTimes(1);
    // No lines were materialized (the only insert is the draft header).
    const insertMock = (db as unknown as { insert: Mock }).insert;
    expect(insertMock).toHaveBeenCalledTimes(1);
  });

  it('(b) org: nothing gathered at all → NOTHING_TO_INVOICE (no details)', async () => {
    queueResult([{ timezone: 'UTC' }]);        // partner timezone (#8603)
    queueResult([{ currencyCode: 'USD' }]);
    queueResult([draftRow('USD')]);
    queueResult([]);
    (gatherOrgTimeEntries as Mock).mockResolvedValue(empty());
    (gatherOrgParts as Mock).mockResolvedValue(empty());
    const err = await svc.assembleDraftFromOrg({ orgId: 'org1', from: '2026-06-01', to: '2026-06-30' }, actor).catch((e) => e);
    expect(err).toBeInstanceOf(InvoiceServiceError);
    expect(err).toMatchObject({ code: 'NOTHING_TO_INVOICE', status: 409 });
    expect(err.details).toBeUndefined();
  });

  it('(c) org: currencyCode override stamps the draft and drives the gathers (old-currency draft path, spec §7)', async () => {
    queueResult([{ timezone: 'UTC' }]);        // partner timezone (#8603)
    queueResult([{ currencyCode: 'GBP' }]);   // org is GBP now
    queueResult([draftRow('EUR')]);            // insert returning (header EUR)
    queueTail('EUR');
    (gatherOrgTimeEntries as Mock).mockResolvedValue({ included: [spec('100.00')], blockedByCurrency: {}, missingRate: [], heldForHourBlock: { count: 0, hours: 0 } });
    (gatherOrgParts as Mock).mockResolvedValue(empty());
    const out = await svc.assembleDraftFromOrg({ orgId: 'org1', from: '2026-06-01', to: '2026-06-30', currencyCode: 'EUR' }, actor);
    const valuesMock = (db as unknown as { values: Mock }).values;
    expect(valuesMock.mock.calls[0]![0]).toEqual(expect.objectContaining({ currencyCode: 'EUR', orgId: 'org1', status: 'draft' }));
    expect(gatherOrgTimeEntries).toHaveBeenCalledWith('org1', expect.any(Date), expect.any(Date), 'EUR', expect.any(Date), 'UTC');
    expect(gatherOrgParts).toHaveBeenCalledWith('org1', expect.any(Date), expect.any(Date), 'EUR');
    expect(out.blockedByCurrency).toEqual([]);
    expect(out.invoice.currencyCode).toBe('EUR');
  });

  it('(c\') org: no override → the org currency is the header', async () => {
    queueResult([{ timezone: 'UTC' }]);        // partner timezone (#8603)
    queueResult([{ currencyCode: 'GBP' }]);
    queueResult([draftRow('GBP')]);
    queueTail('GBP');
    (gatherOrgTimeEntries as Mock).mockResolvedValue({ included: [spec('100.00')], blockedByCurrency: {}, missingRate: [], heldForHourBlock: { count: 0, hours: 0 } });
    (gatherOrgParts as Mock).mockResolvedValue(empty());
    await svc.assembleDraftFromOrg({ orgId: 'org1', from: '2026-06-01', to: '2026-06-30' }, actor);
    const valuesMock = (db as unknown as { values: Mock }).values;
    expect(valuesMock.mock.calls[0]![0]).toEqual(expect.objectContaining({ currencyCode: 'GBP' }));
    expect(gatherOrgTimeEntries).toHaveBeenCalledWith('org1', expect.any(Date), expect.any(Date), 'GBP', expect.any(Date), 'UTC');
  });

  it('(c\'\'\') org: AI usage lines are worded in the partner document locale (#9669)', async () => {
    queueResult([{ timezone: 'UTC', settings: { language: 'de-DE' } }]); // partner timezone (#8603) + document locale (#9669)
    queueResult([{ currencyCode: 'USD' }]);
    queueResult([draftRow('USD')]);
    queueTail('USD');
    (gatherOrgTimeEntries as Mock).mockResolvedValue({ included: [spec('50.00', 'te-usd')], blockedByCurrency: {}, missingRate: [], heldForHourBlock: { count: 0, hours: 0 } });
    (gatherOrgParts as Mock).mockResolvedValue(empty());
    (gatherOrgAiUsageCharges as Mock).mockResolvedValue(empty());
    await svc.assembleDraftFromOrg({ orgId: 'org1', from: '2026-11-01', to: '2026-11-30' }, actor);
    expect((gatherOrgAiUsageCharges as Mock).mock.calls[0]![3]).toBe('de-DE');
  });

  it('(c\'\') org: AI usage charges (#7608) are gathered in the header currency through the range end and materialize with the rest', async () => {
    queueResult([{ timezone: 'UTC' }]);        // partner timezone (#8603)
    queueResult([{ currencyCode: 'USD' }]);
    queueResult([draftRow('USD')]);
    queueTail('USD');
    (gatherOrgTimeEntries as Mock).mockResolvedValue({ included: [spec('50.00', 'te-usd')], blockedByCurrency: {}, missingRate: [], heldForHourBlock: { count: 0, hours: 0 } });
    (gatherOrgParts as Mock).mockResolvedValue(empty());
    (gatherOrgAiUsageCharges as Mock).mockResolvedValue({
      included: [{ ...spec('41.27', 'ch-usd'), sourceType: 'ai_usage', description: 'AI usage' }],
      blockedByCurrency: { EUR: [{ ...spec('9.00', 'ch-eur'), sourceType: 'ai_usage' }] }, missingRate: [], heldForHourBlock: { count: 0, hours: 0 },
    });
    const out = await svc.assembleDraftFromOrg({ orgId: 'org1', from: '2026-11-01', to: '2026-11-30' }, actor);
    // No lower bound: a closed month's charge exists only from the 1st of the
    // next month, so any unbilled charge billed on or before `to` is gathered.
    const aiCall = (gatherOrgAiUsageCharges as Mock).mock.calls[0]!;
    expect(aiCall).toHaveLength(4);
    const [, through, header, locale] = aiCall;
    // #9669: no partner language set → the document locale falls back to 'en'.
    expect([(through as Date).toISOString(), header, locale]).toEqual(['2026-11-30T23:59:59.000Z', 'USD', 'en']);
    const [, from, to] = (gatherOrgTimeEntries as Mock).mock.calls[0]!;
    expect([(from as Date).toISOString(), to]).toEqual(['2026-11-01T00:00:00.000Z', through]);
    const valuesMock = (db as unknown as { values: Mock }).values;
    const lines = valuesMock.mock.calls[1]![0] as Array<{ sourceId: string; sourceType: string }>;
    expect(lines.map((l) => [l.sourceType, l.sourceId])).toEqual([['time_entry', 'te-usd'], ['ai_usage', 'ch-usd']]);
    expect(out.blockedByCurrency).toEqual([{ currencyCode: 'EUR', count: 1, amount: '9.00' }]);
  });

  it('(d) org: mixed → only included specs materialize; blocked groups come back summarized, never as lines', async () => {
    queueResult([{ timezone: 'UTC' }]);        // partner timezone (#8603)
    queueResult([{ currencyCode: 'USD' }]);
    queueResult([draftRow('USD')]);
    queueTail('USD');
    (gatherOrgTimeEntries as Mock).mockResolvedValue({
      included: [spec('50.00', 'te-usd')], blockedByCurrency: { EUR: [spec('100.00', 'te-eur')] }, missingRate: [], heldForHourBlock: { count: 0, hours: 0 }
    });
    (gatherOrgParts as Mock).mockResolvedValue({
      included: [], blockedByCurrency: { EUR: [spec('25.00', 'part-eur')], JPY: [spec('330.00', 'part-jpy')] }, missingRate: [], heldForHourBlock: { count: 0, hours: 0 }
    });
    const out = await svc.assembleDraftFromOrg({ orgId: 'org1', from: '2026-06-01', to: '2026-06-30' }, actor);
    expect(out.blockedByCurrency).toEqual([
      { currencyCode: 'EUR', count: 2, amount: '125.00' },
      { currencyCode: 'JPY', count: 1, amount: '330.00' },
    ]);
    const valuesMock = (db as unknown as { values: Mock }).values;
    // calls[0] = draft header; calls[1] = materialized lines
    const lines = valuesMock.mock.calls[1]![0] as Array<{ sourceId: string }>;
    expect(lines.map((l) => l.sourceId)).toEqual(['te-usd']);
    const deleteMock = (db as unknown as { delete: Mock }).delete;
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('(e) ticket: all blocked → ALL_BLOCKED_BY_CURRENCY with details, draft deleted', async () => {
    queueResult([{ orgId: 'org1' }]);          // ticket
    queueResult([{ timezone: 'UTC' }]);        // partner timezone (#8603)
    queueResult([{ currencyCode: 'GBP' }]);    // org currency
    queueResult([draftRow('GBP')]);            // insert returning
    queueResult([]);                           // delete
    (gatherTicketBillables as Mock).mockResolvedValue({ included: [], blockedByCurrency: { EUR: [spec('100.00')] }, missingRate: [], heldForHourBlock: { count: 0, hours: 0 } });
    await expect(svc.assembleDraftFromTicket('t1', actor)).rejects.toMatchObject({
      code: 'ALL_BLOCKED_BY_CURRENCY', status: 409,
      details: { blockedByCurrency: [{ currencyCode: 'EUR', count: 1, amount: '100.00' }] }
    });
    expect(gatherTicketBillables).toHaveBeenCalledWith('t1', 'GBP', expect.any(Date), 'UTC');
    const deleteMock = (db as unknown as { delete: Mock }).delete;
    expect(deleteMock).toHaveBeenCalledTimes(1);
  });

  it('(f) ticket: currencyCode override stamps the draft and drives the gather', async () => {
    queueResult([{ orgId: 'org1' }]);
    queueResult([{ timezone: 'UTC' }]);        // partner timezone (#8603)
    queueResult([{ currencyCode: 'GBP' }]);
    queueResult([draftRow('EUR')]);
    queueTail('EUR');
    (gatherTicketBillables as Mock).mockResolvedValue({ included: [spec('100.00')], blockedByCurrency: {}, missingRate: [], heldForHourBlock: { count: 0, hours: 0 } });
    const out = await svc.assembleDraftFromTicket('t1', actor, { currencyCode: 'EUR' });
    const valuesMock = (db as unknown as { values: Mock }).values;
    expect(valuesMock.mock.calls[0]![0]).toEqual(expect.objectContaining({ currencyCode: 'EUR', orgId: 'org1' }));
    expect(gatherTicketBillables).toHaveBeenCalledWith('t1', 'EUR', expect.any(Date), 'UTC');
    expect(out.blockedByCurrency).toEqual([]);
  });

  it('(h) org: only rate-less billable time → ALL_MISSING_RATE 409 listing the entries; nothing billed at zero, draft deleted (review #1)', async () => {
    queueResult([{ timezone: 'UTC' }]);        // partner timezone (#8603)
    queueResult([{ currencyCode: 'USD' }]);
    queueResult([draftRow('USD')]);
    queueResult([]);                           // delete transient draft
    (gatherOrgTimeEntries as Mock).mockResolvedValue({ included: [], blockedByCurrency: {}, missingRate: [gap('te-norate')], heldForHourBlock: { count: 0, hours: 0 } });
    (gatherOrgParts as Mock).mockResolvedValue(empty());
    const err = await svc.assembleDraftFromOrg({ orgId: 'org1', from: '2026-06-01', to: '2026-06-30' }, actor).catch((e) => e);
    expect(err).toBeInstanceOf(InvoiceServiceError);
    expect(err).toMatchObject({
      code: 'ALL_MISSING_RATE', status: 409,
      details: { missingRate: [{ timeEntryId: 'te-norate', ticketId: 'tk1', description: 'Work', hours: '1.50', isApproved: false }] }
    });
    expect(err.message).toContain('no hourly rate in USD');
    const insertMock = (db as unknown as { insert: Mock }).insert;
    expect(insertMock).toHaveBeenCalledTimes(1); // draft header only — no zero line
    const deleteMock = (db as unknown as { delete: Mock }).delete;
    expect(deleteMock).toHaveBeenCalledTimes(1);
  });

  it('(h2) a rate-less entry answers its day and technician when they are known, and nothing else', () => {
    const known = { ...gap('te-known'), isApproved: true, day: '2026-06-03', technicianId: 'u-tech', technicianName: 'Tech One' };
    expect(svc.summarizeMissingRate([known, gap('te-unknown')], true)).toEqual([
      { timeEntryId: 'te-known', ticketId: 'tk1', description: 'Work', hours: '1.50', isApproved: true, day: '2026-06-03', technicianId: 'u-tech', technicianName: 'Tech One' },
      { timeEntryId: 'te-unknown', ticketId: 'tk1', description: 'Work', hours: '1.50', isApproved: false }
    ]);
    expect(svc.summarizeMissingRate([gap('te-unknown')], true)[0]).not.toHaveProperty('day');
    // The name goes with the time of everybody; the id is enough to know an entry of one's own.
    expect(svc.summarizeMissingRate([known], false)[0]).toMatchObject({ technicianId: 'u-tech' });
    expect(svc.summarizeMissingRate([known], false)[0]).not.toHaveProperty('technicianName');
  });

  it('(i) org: rate-less time alongside an included row → response.missingRate lists it and it is never materialized', async () => {
    queueResult([{ timezone: 'UTC' }]);        // partner timezone (#8603)
    queueResult([{ currencyCode: 'USD' }]);
    queueResult([draftRow('USD')]);
    queueTail('USD');
    (gatherOrgTimeEntries as Mock).mockResolvedValue({
      included: [spec('50.00', 'te-usd')], blockedByCurrency: {}, missingRate: [gap('te-norate', '0.25')], heldForHourBlock: { count: 0, hours: 0 }
    });
    (gatherOrgParts as Mock).mockResolvedValue(empty());
    const out = await svc.assembleDraftFromOrg({ orgId: 'org1', from: '2026-06-01', to: '2026-06-30' }, actor);
    expect(out.missingRate).toEqual([{ timeEntryId: 'te-norate', ticketId: 'tk1', description: 'Work', hours: '0.25', isApproved: false }]);
    expect(out.blockedByCurrency).toEqual([]);
    const valuesMock = (db as unknown as { values: Mock }).values;
    const lines = valuesMock.mock.calls[1]![0] as Array<{ sourceId: string }>;
    expect(lines.map((l) => l.sourceId)).toEqual(['te-usd']);
  });

  it('(j) ticket: blocked currency + rate-less time, nothing included → ALL_BLOCKED_BY_CURRENCY carries both groups', async () => {
    queueResult([{ orgId: 'org1' }]);
    queueResult([{ timezone: 'UTC' }]);        // partner timezone (#8603)
    queueResult([{ currencyCode: 'GBP' }]);
    queueResult([draftRow('GBP')]);
    queueResult([]);
    (gatherTicketBillables as Mock).mockResolvedValue({
      included: [], blockedByCurrency: { EUR: [spec('100.00')] }, missingRate: [gap('te-norate')], heldForHourBlock: { count: 0, hours: 0 }
    });
    await expect(svc.assembleDraftFromTicket('t1', actor)).rejects.toMatchObject({
      code: 'ALL_BLOCKED_BY_CURRENCY', status: 409,
      details: {
        blockedByCurrency: [{ currencyCode: 'EUR', count: 1, amount: '100.00' }],
        missingRate: [{ timeEntryId: 'te-norate', ticketId: 'tk1', description: 'Work', hours: '1.50', isApproved: false }]
      }
    });
  });

  it('(k) org: the partner timezone drives the gather and workDate is materialized (#8603)', async () => {
    queueResult([{ timezone: 'America/New_York' }]);
    queueResult([{ currencyCode: 'USD' }]);
    queueResult([draftRow('USD')]);
    queueTail('USD');
    (gatherOrgTimeEntries as Mock).mockResolvedValue({ included: [spec('50.00', 'te-usd')], blockedByCurrency: {}, missingRate: [], heldForHourBlock: { count: 0, hours: 0 } });
    (gatherOrgParts as Mock).mockResolvedValue(empty());
    await svc.assembleDraftFromOrg({ orgId: 'org1', from: '2026-06-01', to: '2026-06-30' }, actor);
    expect(gatherOrgTimeEntries).toHaveBeenCalledWith('org1', expect.any(Date), expect.any(Date), 'USD', expect.any(Date), 'America/New_York');
    const valuesMock = (db as unknown as { values: Mock }).values;
    const lines = valuesMock.mock.calls[1]![0] as Array<{ sourceId: string; workDate: string | null }>;
    expect(lines).toEqual([expect.objectContaining({ sourceId: 'te-usd', workDate: '2026-06-03' })]);
  });

  it('(k\') ticket: the partner timezone drives the gather; a missing partner row falls back to UTC (#8603)', async () => {
    queueResult([{ orgId: 'org1' }]);
    queueResult([]);                           // no partner row visible
    queueResult([{ currencyCode: 'GBP' }]);
    queueResult([draftRow('GBP')]);
    queueResult([]);                           // delete
    (gatherTicketBillables as Mock).mockResolvedValue(empty());
    await expect(svc.assembleDraftFromTicket('t1', actor)).rejects.toMatchObject({ code: 'NOTHING_TO_INVOICE' });
    expect(gatherTicketBillables).toHaveBeenCalledWith('t1', 'GBP', expect.any(Date), 'UTC');
  });

  it('(g) ticket: nothing gathered → NOTHING_TO_INVOICE', async () => {
    queueResult([{ orgId: 'org1' }]);
    queueResult([{ timezone: 'UTC' }]);        // partner timezone (#8603)
    queueResult([{ currencyCode: 'GBP' }]);
    queueResult([draftRow('GBP')]);
    queueResult([]);
    (gatherTicketBillables as Mock).mockResolvedValue(empty());
    await expect(svc.assembleDraftFromTicket('t1', actor)).rejects.toMatchObject({ code: 'NOTHING_TO_INVOICE', status: 409 });
  });
});

describe('getInvoice — Stripe account currency exposure (#3777)', () => {
  beforeEach(() => { results.length = 0; vi.clearAllMocks(); });
  const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };

  it('exposes the cached account currency and a warn-dont-block mismatch warning when connected', async () => {
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', currencyCode: 'EUR' }]); // invoice
    queueResult([]); // lines
    queueResult([]); // grouped evidence counts
    queueResult([{ partnerId: 'p1', status: 'connected', defaultCurrency: 'USD', accountCountry: 'US' }]); // stripe_connect_accounts
    queueResult([]); // accounting_entity_mappings (no QuickBooks mapping row)
    const out = await svc.getInvoice('i1', actor);
    expect(out.stripeConnected).toBe(true);
    expect(out.stripeAccountCurrency).toBe('USD');
    expect(out.currencyWarning).toMatchObject({
      code: 'CURRENCY_DIFFERS_FROM_STRIPE_ACCOUNT', documentCurrency: 'EUR', accountCurrency: 'USD',
    });
  });

  // #5856: the staff detail view joins tickets for the grouping header — the
  // join must stay org-scoped and skip soft-deleted tickets, same as the
  // customer projection.
  it('scopes the ticket join to the invoice org and passes ticket fields through', async () => {
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD' }]);
    queueResult([{ id: 'l1', ticketId: 't1', ticketNumber: 'T-7', ticketSubject: 'Printer down', ticketCategory: 'Hardware' }]);
    queueResult([]);
    queueResult([]);
    queueResult([]);
    const out = await svc.getInvoice('i1', actor);
    expect(out.lines[0]).toMatchObject({ ticketNumber: 'T-7', ticketSubject: 'Printer down', ticketCategory: 'Hardware', deviceCount: 0 });
    const ticketJoinCall = (db as unknown as { leftJoin: Mock }).leftJoin.mock.calls.find((call) =>
      new PgDialect().sqlToQuery(call[1] as SQL).sql.includes('"invoice_lines"."ticket_id" = "tickets"."id"'))!;
    expect(ticketJoinCall).toBeDefined();
    const compiled = new PgDialect().sqlToQuery(ticketJoinCall[1] as SQL);
    expect(compiled.sql).toContain('"tickets"."org_id" =');
    expect(compiled.sql).toContain('"tickets"."deleted_at" is null');
    expect(compiled.params).toContain('org1');
  });

  it('no warning when the account settles in the document currency', async () => {
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', currencyCode: 'EUR' }]);
    queueResult([]);
    queueResult([]);
    queueResult([{ partnerId: 'p1', status: 'connected', defaultCurrency: 'EUR', accountCountry: 'DE' }]);
    queueResult([]);
    const out = await svc.getInvoice('i1', actor);
    expect(out.stripeAccountCurrency).toBe('EUR');
    expect(out.currencyWarning).toBeNull();
  });

  it('connected but the account currency was never cached (pre-wave-5 row): explicit UNKNOWN warning, not "no warning" (review F6)', async () => {
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', currencyCode: 'EUR' }]);
    queueResult([]);
    queueResult([]);
    queueResult([{ partnerId: 'p1', status: 'connected', defaultCurrency: null, accountCountry: null }]);
    queueResult([]);
    const out = await svc.getInvoice('i1', actor);
    expect(out.stripeConnected).toBe(true);
    expect(out.stripeAccountCurrency).toBeNull();
    expect(out.currencyWarning).toMatchObject({
      code: 'STRIPE_ACCOUNT_CURRENCY_UNKNOWN', documentCurrency: 'EUR', accountCurrency: null,
    });
  });

  it('both null when the partner is not connected', async () => {
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', currencyCode: 'EUR' }]);
    queueResult([]);
    queueResult([]);
    queueResult([]); // no connection row
    queueResult([]);
    const out = await svc.getInvoice('i1', actor);
    expect(out.stripeConnected).toBe(false);
    expect(out.stripeAccountCurrency).toBeNull();
    expect(out.currencyWarning).toBeNull();
  });
});

describe('getInvoice — accountingSync (QuickBooks Phase C, Task 5)', () => {
  beforeEach(() => { results.length = 0; vi.clearAllMocks(); });
  const partnerActor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };

  it('surfaces the QuickBooks mapping row when a partner-scoped read can see it', async () => {
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD' }]); // invoice
    queueResult([]); // lines
    queueResult([]); // grouped evidence counts
    queueResult([]); // stripe connection (not connected)
    queueResult([{
      provider: 'quickbooks',
      syncStatus: 'synced',
      lastSyncedAt: new Date('2026-09-01T12:00:00.000Z'),
      lastError: null,
      remoteDocNumber: '1042', remoteEntityId: '310', connectionStatus: 'connected',
    }]); // accounting_entity_mappings ⋈ accounting_connections
    const out = await svc.getInvoice('i1', partnerActor);
    expect(out.accountingSync).toEqual({
      provider: 'quickbooks',
      syncStatus: 'synced',
      lastSyncedAt: '2026-09-01T12:00:00.000Z',
      lastError: null,
      remoteDocNumber: '1042',
      remoteDeleted: false,
      question: null,
      inBooks: true,
    });
  });

  // #15344: a question can name the invoice of another customer. Only people who
  // see the whole partner get its money; the others see that there is one.
  it.each([[true, '9.00', '2026-11-02'], [false, null, null], [undefined, null, null]] as const)(
    'a question shows the invoice of another customer in full only with access to the whole partner (%s)', async (partnerWide, total, date) => {
      queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD' }]);
      queueResult([]);
      queueResult([]);
      queueResult([]);
      const ours = { remoteId: '310', number: '1043', total: '107.01', currency: 'USD', date: '2026-12-27', role: 'candidate', canLink: true };
      const theirs = { remoteId: '7', number: 'INV-1', total: '9.00', currency: 'USD', date: '2026-11-02', role: 'other_customer', canLink: false };
      queueResult([{
        provider: 'quickbooks', syncStatus: 'error', lastSyncedAt: null, lastError: 'text', remoteDocNumber: null, remoteEntityId: null,
        pushQuestion: { id: 'q', askedAt: '2026-12-27T10:00:00Z', kind: 'taken', number: 'INV-1', canCreate: true, found: [theirs, ours] },
      }]);
      const out = await svc.getInvoice('i1', { ...partnerActor, ...(partnerWide === undefined ? {} : { partnerWide }) });
      expect(out.accountingSync?.question?.found).toEqual([{ ...theirs, total, date }, ours]);
    });

  // #4544: markInvoiceDeletedRemotely (accountingPaymentPull.ts) writes this
  // exact lastError; getInvoiceAccountingSync must surface it as a typed
  // boolean rather than making the web layer string-match lastError.
  it('surfaces remoteDeleted: true when the mapping carries the remote-deleted marker', async () => {
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD' }]);
    queueResult([]);
    queueResult([]);
    queueResult([]);
    queueResult([{
      provider: 'quickbooks',
      syncStatus: 'error',
      lastSyncedAt: null,
      lastError: 'Deleted in QuickBooks',
      remoteDocNumber: null,
    }]);
    const out = await svc.getInvoice('i1', partnerActor);
    expect(out.accountingSync).toMatchObject({ syncStatus: 'error', remoteDeleted: true });
  });

  it('is null when the mapping read returns no row (never connected, or RLS hides a partner-axis table from an org-scoped read) — fail closed, no special-casing', async () => {
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD' }]);
    queueResult([]);
    queueResult([]);
    queueResult([]);
    // Simulates an org-scoped ambient RLS context on `accounting_entity_mappings`
    // (a partner-axis table): the row exists, but the caller's context can't
    // see it, so the query returns zero rows exactly like "no mapping at all".
    queueResult([]);
    const out = await svc.getInvoice('i1', partnerActor);
    expect(out.accountingSync).toBeNull();
  });
});

// Sweep paper cut #16: a draft has no bill-to snapshot yet, so the detail
// card must fall back to the live org's name (+ billing contact email)
// instead of showing "No billing contact set" for an org that plainly has
// one. An issued invoice's own frozen billToName must never be touched.
describe('getInvoice — draft BILL TO fallback (sweep paper cut #16)', () => {
  beforeEach(() => { results.length = 0; vi.clearAllMocks(); });
  const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };

  it('falls back to the org name + billing contact email on a draft with a blank billToName', async () => {
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD', billToName: null }]);
    queueResult([]); // lines
    queueResult([]); // evidence counts
    queueResult([]); // Stripe connection
    queueResult([]); // accounting sync
    queueResult([{ name: 'Sweep Org B', billingContact: { email: 'ap@sweeporgb.example' } }]); // org read for the fallback

    const detail = await svc.getInvoice('i1', actor);
    expect(detail.invoice.billToName).toBe('Sweep Org B');
    expect(detail.billToEmail).toBe('ap@sweeporgb.example');
  });

  it('does not touch billToName or read the org when the draft already has its own bill-to name', async () => {
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD', billToName: 'Custom Bill-To' }]);
    queueResult([]); // lines
    queueResult([]); // evidence counts
    queueResult([]); // Stripe connection
    queueResult([]); // accounting sync
    // No queued org row — a fallback read here would consume a result meant
    // for nothing and this test would fail with a confusing downstream error.

    const detail = await svc.getInvoice('i1', actor);
    expect(detail.invoice.billToName).toBe('Custom Bill-To');
    expect(detail.billToEmail).toBeNull();
  });

  it('never falls back on an issued invoice, even with a null billToName', async () => {
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD', billToName: null }]);
    queueResult([]); // lines
    queueResult([]); // evidence counts
    queueResult([]); // Stripe connection
    queueResult([]); // accounting sync

    const detail = await svc.getInvoice('i1', actor);
    expect(detail.invoice.billToName).toBeNull();
    expect(detail.billToEmail).toBeNull();
  });
});

describe('getInvoice — billing evidence counts (#3205 W07)', () => {
  beforeEach(() => { results.length = 0; vi.clearAllMocks(); });

  it('#3205 W07 ruling 3: getInvoice adds deviceCount per line; listInvoices does NOT', async () => {
    const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD' }]);
    queueResult([{ id: 'l1' }, { id: 'l2' }]);
    queueResult([{ lineId: 'l1', n: 3 }]);
    queueResult([]); // Stripe connection
    queueResult([]); // accounting sync
    queueResult([{count:0}]); // ungated money attention
    queueResult([{ id: 'i1', orgId: 'org1' }]); // listInvoices

    const detail = await svc.getInvoice('i1', actor);
    expect(detail.lines.every((l) => typeof l.deviceCount === 'number')).toBe(true);
    expect(detail.lines.map((l) => l.deviceCount)).toEqual([3, 0]);
    const list = await svc.listInvoices({ limit: 50 }, actor);
    expect(list.some((i: Record<string, unknown>) => 'deviceCount' in i)).toBe(false);
    // Exactly ONE grouped aggregate per detail view — never a per-row aggregate on
    // the invoice index.
    expect((db as unknown as { groupBy: { mock: { calls: unknown[][] } } }).groupBy.mock.calls).toHaveLength(1);
  });
});

describe('changeInvoiceCurrency reprice (price-book reprice of catalog lines, #3775)', () => {
  beforeEach(() => { results.length = 0; vi.clearAllMocks(); });
  const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
  const draft = { id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD', taxRate: null, amountPaid: '0.00' };

  it('reprices a catalog line, restamps, and recomputes totals from the repriced lines', async () => {
    queueResult([draft]);
    queueResult([{ id: 'l1', sourceType: 'catalog', catalogItemId: 'cat1', parentLineId: null, quantity: '2.00' }]);
    resolvePriceMock.mockResolvedValueOnce({
      unitPrice: '20.00', currencyCode: 'EUR', costBasis: '15.00', costCurrency: 'EUR',
      marginAvailable: true, taxable: true, taxCategory: null, source: 'price_book',
    });
    queueResult([]); // line update
    queueResult([]); // header currency update
    // recomputeInvoiceTotals: invoice select, lines select, org tax select, totals update
    queueResult([{ ...draft, currencyCode: 'EUR' }]);
    queueResult([{ lineTotal: '40.00', taxable: true, customerVisible: true }]);
    queueResult([{ taxExempt: false, taxRate: null }]);
    queueResult([{ defaultTaxRate: null }]); // recompute: partner tax rate (#6227)
    queueResult([]);
    queueResult([{ ...draft, currencyCode: 'EUR', subtotal: '40.00', total: '40.00', balance: '40.00' }]); // final select

    const updated = await svc.changeInvoiceCurrency('i1', { currencyCode: 'EUR', reprice: true }, actor);
    expect(updated.currencyCode).toBe('EUR');
    expect(updated.total).toBe('40.00');
    expect(resolvePriceMock).toHaveBeenCalledTimes(1);
    expect(resolvePriceMock).toHaveBeenCalledWith('cat1', 'EUR', 'org1', { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] }, db);
    const setMock = (db as unknown as { set: Mock }).set;
    expect(setMock.mock.calls[0]![0]).toEqual({ unitPrice: '20.00', lineTotal: '40.00', costBasis: '15.00' });
    expect(setMock.mock.calls[1]![0]).toMatchObject({ currencyCode: 'EUR' });
    // totals recompute summed the repriced line (not the [] shortcut)
    expect(setMock.mock.calls[2]![0]).toMatchObject({ subtotal: '40.00', total: '40.00' });
    expect((db as unknown as { delete: Mock }).delete).not.toHaveBeenCalled();
  });

  it('refuses reprice when a non-catalog line exists (CURRENCY_LOCKED 409)', async () => {
    queueResult([draft]);
    queueResult([
      { id: 'l1', sourceType: 'catalog', catalogItemId: 'cat1', parentLineId: null, quantity: '1.00' },
      { id: 'l2', sourceType: 'time_entry', catalogItemId: null, parentLineId: null, quantity: '1.00' },
      { id: 'l3', sourceType: 'bundle', catalogItemId: 'b1', parentLineId: null, quantity: '1.00' },
    ]);
    await expect(
      svc.changeInvoiceCurrency('i1', { currencyCode: 'EUR', reprice: true }, actor)
    ).rejects.toMatchObject({ code: 'CURRENCY_LOCKED', status: 409, message: expect.stringContaining('2 non-catalog line(s) cannot be repriced — pass clearLines instead') });
    expect(resolvePriceMock).not.toHaveBeenCalled();
    expect((db as unknown as { set: Mock }).set).not.toHaveBeenCalled();
    expect((db as unknown as { delete: Mock }).delete).not.toHaveBeenCalled();
  });

  it('a price-book gap aborts the reprice as NO_PRICE_FOR_CURRENCY (409) — header never restamped', async () => {
    queueResult([draft]);
    queueResult([{ id: 'l1', sourceType: 'catalog', catalogItemId: 'cat1', parentLineId: null, quantity: '1.00' }]);
    resolvePriceMock.mockRejectedValueOnce(new CatalogServiceError('No price for "Onboarding" in EUR', 409, 'NO_PRICE_FOR_CURRENCY'));
    await expect(
      svc.changeInvoiceCurrency('i1', { currencyCode: 'EUR', reprice: true }, actor)
    ).rejects.toMatchObject({ code: 'NO_PRICE_FOR_CURRENCY', status: 409, message: expect.stringContaining('Onboarding') });
    expect((db as unknown as { set: Mock }).set).not.toHaveBeenCalled();
  });
});

// Wave-6 release gate (W6-G1-1): the representability guard on every hand-entered
// money value persisted on an invoice line, validated against the INVOICE's
// stamped currency — never the org's current one, and never silently rounded.
describe('invoiceService currency representability guard (W6-G1-1)', () => {
  beforeEach(() => { results.length = 0; vi.clearAllMocks(); });

  const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
  const draft = (currencyCode: string) => ({ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode });

  it('addManualLine rejects a fractional minor unit on a JPY invoice (PRICE_NOT_REPRESENTABLE 400)', async () => {
    queueResult([draft('JPY')]);
    await expect(
      svc.addManualLine('i1', { description: 'x', quantity: 1, unitPrice: 100.5, taxable: false }, actor)
    ).rejects.toMatchObject({ code: 'PRICE_NOT_REPRESENTABLE', status: 400 });
    // Nothing may be written once the guard fires.
    expect((db as unknown as { insert: Mock }).insert).not.toHaveBeenCalled();
  });

  it('addManualLine rejects a fractional JPY costBasis even when the unit price is whole', async () => {
    queueResult([draft('JPY')]);
    await expect(
      svc.addManualLine('i1', { description: 'x', quantity: 1, unitPrice: 100, costBasis: 40.5, taxable: false }, actor)
    ).rejects.toMatchObject({ code: 'PRICE_NOT_REPRESENTABLE', status: 400 });
    expect((db as unknown as { insert: Mock }).insert).not.toHaveBeenCalled();
  });

  it('addManualLine accepts a whole-unit JPY price', async () => {
    queueResult([draft('JPY')]);
    queueResult([{ max: 0 }]);                                    // next sortOrder
    queueResult([{ id: 'l1', unitPrice: '100.00' }]);              // insert … returning
    queueResult([draft('JPY')]);                                  // recompute: invoice re-read
    queueResult([{ lineTotal: '100', taxable: false, customerVisible: true }]); // recompute: lines
    queueResult([{ taxExempt: false, taxRate: null }]);            // recompute: org tax rate
    queueResult([{ defaultTaxRate: null }]); // recompute: partner tax rate (#6227)
    queueResult([]);                                              // recompute: header update
    await expect(
      svc.addManualLine('i1', { description: 'x', quantity: 1, unitPrice: 100, taxable: false }, actor)
    ).resolves.toMatchObject({ id: 'l1' });
  });

  it('addManualLine leaves a 2-decimal currency unchanged — 100.50 USD is accepted', async () => {
    queueResult([draft('USD')]);
    queueResult([{ max: 0 }]);
    queueResult([{ id: 'l1', unitPrice: '100.50' }]);
    queueResult([draft('USD')]);
    queueResult([{ lineTotal: '100.50', taxable: false, customerVisible: true }]);
    queueResult([{ taxExempt: false, taxRate: null }]);
    queueResult([{ defaultTaxRate: null }]); // recompute: partner tax rate (#6227)
    queueResult([]);
    await expect(
      svc.addManualLine('i1', { description: 'x', quantity: 1, unitPrice: 100.5, taxable: false }, actor)
    ).resolves.toMatchObject({ id: 'l1' });
  });

  // #6227 (M18): draft recompute resolves org → partner on the locked tx and fails closed.
  it('draft recompute persists the PARTNER rate when the org has none', async () => {
    queueResult([draft('USD')]);
    queueResult([{ max: 0 }]);
    queueResult([{ id: 'l1', unitPrice: '100.00' }]);
    queueResult([draft('USD')]);
    queueResult([{ lineTotal: '100.00', taxable: true, customerVisible: true }]);
    queueResult([{ taxExempt: false, taxRate: null }]);
    queueResult([{ defaultTaxRate: '0.07000' }]);
    queueResult([]);
    await svc.addManualLine('i1', { description: 'x', quantity: 1, unitPrice: 100, taxable: true }, actor);
    const set = (db as unknown as { update: Mock }).update.mock.results.at(-1)!.value.set as Mock;
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ taxRate: '0.07000', taxTotal: '7.00', total: '107.00' }));
  });

  it('draft recompute maps an invisible org to a 404, never a 0% rate', async () => {
    queueResult([draft('USD')]);
    queueResult([{ max: 0 }]);
    queueResult([{ id: 'l1', unitPrice: '100.00' }]);
    queueResult([draft('USD')]);
    queueResult([{ lineTotal: '100.00', taxable: true, customerVisible: true }]);
    queueResult([]); // org hidden by RLS
    await expect(
      svc.addManualLine('i1', { description: 'x', quantity: 1, unitPrice: 100, taxable: true }, actor)
    ).rejects.toMatchObject({ code: 'ORG_NOT_FOUND', status: 404 });
  });

  it('draft recompute fails loudly (logged, rethrown) on an invisible partner, never the org-only rate', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    queueResult([draft('USD')]);
    queueResult([{ max: 0 }]);
    queueResult([{ id: 'l1', unitPrice: '100.00' }]);
    queueResult([draft('USD')]);
    queueResult([{ lineTotal: '100.00', taxable: true, customerVisible: true }]);
    queueResult([{ taxExempt: false, taxRate: null }]);
    queueResult([]); // partner hidden by RLS
    await expect(
      svc.addManualLine('i1', { description: 'x', quantity: 1, unitPrice: 100, taxable: true }, actor)
    ).rejects.toThrow(/not visible for tax resolution/);
    expect(errSpy).toHaveBeenCalledWith('[invoiceService] DRAFT_TAX_PARTNER_NOT_VISIBLE', expect.objectContaining({ partnerId: expect.any(String) }));
    errSpy.mockRestore();
  });

  it('updateLine rejects a patch that would make an existing JPY line fractional', async () => {
    queueResult([draft('JPY')]);
    queueResult([{ id: 'l1', quantity: '1', unitPrice: '100.00' }]); // existing line
    await expect(
      svc.updateLine('i1', 'l1', { unitPrice: 100.5 }, actor)
    ).rejects.toMatchObject({ code: 'PRICE_NOT_REPRESENTABLE', status: 400 });
    expect((db as unknown as { update: Mock }).update).not.toHaveBeenCalled();
  });

  it('addContractLine rejects a fractional non-catalog JPY snapshot price', async () => {
    queueResult([draft('JPY')]);
    queueResult([{ id: 'ct1', orgId: 'org1', currencyCode: 'JPY' }]); // #3778: parent contract locked FOR UPDATE
    await expect(
      svc.addContractLine('i1', { description: 'x', quantity: '1', unitPrice: '100.5', taxable: false, contractId: 'ct1' }, actor)
    ).rejects.toMatchObject({ code: 'PRICE_NOT_REPRESENTABLE', status: 400 });
    expect((db as unknown as { insert: Mock }).insert).not.toHaveBeenCalled();
  });

  it('addContractLine rejects a fractional injected JPY costBasis', async () => {
    queueResult([draft('JPY')]);
    queueResult([{ id: 'ct1', orgId: 'org1', currencyCode: 'JPY' }]);
    await expect(
      svc.addContractLine('i1', {
        description: 'Overage', quantity: '1', unitPrice: '100', costBasis: '40.5',
        taxable: false, contractId: 'ct1',
      }, actor)
    ).rejects.toMatchObject({ code: 'PRICE_NOT_REPRESENTABLE', status: 400 });
    expect((db as unknown as { insert: Mock }).insert).not.toHaveBeenCalled();
  });
});

// ── overdue sweep tenant scope (org-lifecycle Wave 4 review fix C-A.2) ──────
// The sweep runs fleet-wide under a SYSTEM context, so RLS answers nothing
// here: without an explicit org-status predicate it flips an ARCHIVED tenant's
// invoices to overdue (and emits invoice.overdue → notifications/webhooks) for
// the entire retention window, inside a tenant nobody can open.
describe('runOverdueSweep tenant scope', () => {
  const dialect = new PgDialect();

  beforeEach(() => {
    results.length = 0;
    vi.clearAllMocks();
  });

  it('restricts the due-invoice select to automation-eligible orgs (compiled SQL)', async () => {
    queueResult([]); // no due invoices — only the WHERE clause is under test

    await svc.runOverdueSweep(new Date('2026-08-26T00:00:00Z'));

    const whereArg = (db as unknown as { where: Mock }).where.mock.calls[0]![0] as SQL;
    const { sql, params } = dialect.sqlToQuery(whereArg);
    expect(sql).toContain('automation_eligible_org.id = "invoices"."org_id"');
    expect(sql).toContain('automation_eligible_org.status::text IN');
    // The frozen statuses are the ones that must NOT be admitted.
    expect(params).toEqual(expect.arrayContaining(['active', 'trial', 'suspended', 'churned', 'offboarding']));
    expect(params).not.toContain('archived');
    expect(params).not.toContain('purging');
    expect(params).not.toContain('merging');
  });

  it('holds back invoices due yesterday (UTC) for partners whose own day has not turned yet', async () => {
    queueResult([
      { id: 'p-la', timezone: 'America/Los_Angeles', settings: {} },
      { id: 'p-utc', timezone: 'UTC', settings: {} },
      { id: 'p-syd', timezone: 'Australia/Sydney', settings: {} },
      { id: 'p-bad', timezone: 'Mars/Olympus', settings: {} },
    ]);
    queueResult([]);

    await svc.runOverdueSweep(new Date('2026-08-26T06:08:00Z'));

    const { sql, params } = dialect.sqlToQuery((db as unknown as { where: Mock }).where.mock.calls[0]![0] as SQL);
    expect(sql).toMatch(/"due_date" < \$\d+ or "invoices"."partner_id" not in \(\$\d+\)/);
    expect(params).toEqual(expect.arrayContaining(['2026-08-26', '2026-08-25', 'p-la']));
    expect(params).not.toContain('p-utc');
    expect(params).not.toContain('p-syd');
    expect(params).not.toContain('p-bad');
  });

  it('still carries the pre-existing due/balance predicates alongside it', async () => {
    queueResult([]);

    await svc.runOverdueSweep(new Date('2026-08-26T00:00:00Z'));

    const whereArg = (db as unknown as { where: Mock }).where.mock.calls[0]![0] as SQL;
    const { sql } = dialect.sqlToQuery(whereArg);
    expect(sql).toContain('"invoices"."due_date" <');
    expect(sql).toContain('"invoices"."balance" > 0');
  });
});

// ---------------------------------------------------------------------------
// Phase D2 (QuickBooks payment PUSH, Task 5): the record/void hooks, the
// QuickBooks-origin void refusal, and the widened listPayments row shape.
// ---------------------------------------------------------------------------

describe('recordPayment -> QuickBooks push hook', () => {
  beforeEach(() => {
    results.length = 0; setCalls.calls.length = 0; vi.clearAllMocks();
    requestPaymentPushMock.mockResolvedValue(null);
    fanOutOwedPaymentsMock.mockResolvedValue([]);
    ambientScope = 'partner';
  });

  const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
  const invoice = {
    id: 'i1', orgId: 'org1', partnerId: 'p1', siteId: null, status: 'sent', invoiceNumber: 'INV-0001',
    currencyCode: 'USD', total: '100.00', amountPaid: '0.00', balance: '100.00', dueDate: null,
    voidedAt: null, paidAt: null, markedOverdueAt: null,
  };

  /** The reads recordPayment issues inside its one transaction, in order. */
  function queueRecordPayment() {
    queueResult([invoice]);                                                    // pre-check read (#5611)
    queueResult([invoice]);                                                    // invoice FOR UPDATE
    queueResult([]);                                                           // prior payments (balance 100.00)
    queueResult([{ id: 'pay1', amount: '10.00', method: 'check', reference: null, recordedBy: 'u1' }]); // insert returning
    queueResult([invoice]);                                                    // recompute: invoice re-read
    queueResult([{ amount: '10.00' }]);                                        // recompute: payment sum
    queueResult([]);                                                           // recompute: invoice update
    queueResult([{ ...invoice, status: 'partially_paid', amountPaid: '10.00', balance: '90.00' }]); // final read
  }

  const record = () => svc.recordPayment('i1', { amount: '10.00', method: 'check', receivedAt: '2026-09-02' } as never, actor);

  it('requests the push INSIDE the payment transaction and enqueues only AFTER it returns', async () => {
    // The mapping row is the outbox and must be written in the SAME transaction
    // as the payment; the Redis nudge must not happen until that transaction has
    // returned, or a rolled-back payment could still leave a job behind.
    const order: string[] = [];
    requestPaymentPushMock.mockImplementation(async () => { order.push('request'); return 'map-1'; });
    enqueuePaymentPushMock.mockImplementation(async () => { order.push('enqueue'); return true; });
    const txMock = (db as unknown as { transaction: Mock }).transaction;
    txMock.mockImplementationOnce(async (fn: (tx: unknown) => unknown) => {
      const out = await fn(db);
      order.push('tx-returned');
      return out;
    });
    queueRecordPayment();

    await record();

    // `db` IS the transaction handle the callback receives, so this also proves
    // the request did not escape to a fresh connection.
    expect(requestPaymentPushMock).toHaveBeenCalledWith(db, {
      invoicePaymentId: 'pay1', invoiceId: 'i1', partnerId: 'p1',
    });
    expect(order).toEqual(['request', 'tx-returned', 'enqueue']);
    expect(enqueuePaymentPushMock).toHaveBeenCalledWith('map-1', 'p1');
  });

  it('does not enqueue when nothing is owed (push disabled, manual mode, or the invoice is not in QuickBooks)', async () => {
    requestPaymentPushMock.mockResolvedValue(null);
    queueRecordPayment();

    await record();

    expect(enqueuePaymentPushMock).not.toHaveBeenCalled();
    // ...and no fan-out either: a partner-scoped null means "nothing owed", not
    // "I could not write it".
    expect(fanOutOwedPaymentsMock).not.toHaveBeenCalled();
  });

  it('an ORG-SCOPED recording does not throw, and re-runs the push request in a SYSTEM context', async () => {
    // The org-scoped transaction cannot write the outbox row at all (the
    // partner-axis tables are invisible to it), so `requestPaymentPush` returns
    // null and reports the skip. Throwing instead broke quote acceptance, which
    // takes its deposit in exactly this context (review wave 5). The recovery is
    // a system-context fan-out — `fanOutOwedPayments`, not a second
    // `requestPaymentPush`, because it already refuses a payment outside
    // `push_payments_since` and an invoice whose mapping is not synced.
    ambientScope = 'organization';
    requestPaymentPushMock.mockResolvedValue(null);
    fanOutOwedPaymentsMock.mockResolvedValue(['map-9']);
    queueRecordPayment();

    await expect(record()).resolves.toMatchObject({ audit: { paymentId: 'pay1' } });

    expect(fanOutOwedPaymentsMock).toHaveBeenCalledWith('i1', 'p1', expect.any(Function));
    expect(enqueuePaymentPushMock).toHaveBeenCalledWith('map-9', 'p1');
  });

  it('a partner-scoped recording never reaches the fan-out fallback', async () => {
    // The fallback is keyed on the SCOPE, not on the null: a partner-scoped
    // caller that legitimately owes nothing must not trigger an extra fan-out.
    ambientScope = 'partner';
    requestPaymentPushMock.mockResolvedValue(null);
    queueRecordPayment();

    await record();

    expect(fanOutOwedPaymentsMock).not.toHaveBeenCalled();
  });

  it('never fails a committed payment because Redis is down', async () => {
    requestPaymentPushMock.mockResolvedValue('map-1');
    enqueuePaymentPushMock.mockRejectedValue(new Error('redis down'));
    queueRecordPayment();

    const res = await record();

    expect(res.audit).toMatchObject({ paymentId: 'pay1', amount: '10.00' });
  });
});

describe('voidPayment -> QuickBooks delete hook', () => {
  beforeEach(() => {
    results.length = 0; setCalls.calls.length = 0; vi.clearAllMocks();
    requestPaymentDeleteMock.mockResolvedValue(null);
  });

  const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };

  /** Queues the reads voidPayment issues, in order. */
  function queueVoidPaymentReads(
    payment: Record<string, unknown>,
    mappingRows: Array<Record<string, unknown>> = [],
    // Only read when the mapping probe says QuickBooks-origin, so the ordinary
    // Breeze-payment path queues nothing extra.
    connectionRows?: Array<Record<string, unknown>>,
    // The org-scope pre-check, which runs in its own system context BETWEEN the
    // discovery read and the transaction: mapping, then invoice, then connection
    // (the last two only when the mapping is QuickBooks-origin).
    preCheckRows?: Array<Array<Record<string, unknown>>>,
  ) {
    queueResult([{ invoiceId: 'i1' }]);                                                  // unlocked discovery read
    for (const rows of preCheckRows ?? []) queueResult(rows);                            // org-scope pre-check
    queueResult([{ id: 'i1', status: 'partially_paid', orgId: 'org1', partnerId: 'p1' }]); // invoice FOR UPDATE
    queueResult([payment]);                                                              // payment re-read under lock
    // Under org scope the in-transaction origin/connection probes do NOT run —
    // the pre-check above already answered — so they queue nothing.
    if (!preCheckRows) {
      queueResult(mappingRows);                                                          // payment mapping origin probe
      if (connectionRows) queueResult(connectionRows);                                   // QuickBooks connection probe
    }
    queueResult([]);                                                                     // no Stripe mapping
    queueResult([]);                                                                     // delete invoice_payments
    queueResult([{ id: 'i1', status: 'partially_paid', orgId: 'org1', partnerId: 'p1', total: '100.00', invoiceNumber: 'INV-1', dueDate: null, paidAt: null, markedOverdueAt: null }]); // recompute: getOwnedInvoiceOr404
    queueResult([]);                                                                     // recompute: payment sum
    queueResult([]);                                                                     // recompute: update invoice
    queueResult([{ id: 'i1', status: 'partially_paid', orgId: 'org1', partnerId: 'p1' }]); // final getOwnedInvoiceOr404
  }

  const payment = (over: Record<string, unknown> = {}) => ({
    id: 'pay1', invoiceId: 'i1', orgId: 'org1', amount: '40.00', method: 'check',
    reference: '10441', recordedBy: null, ...over,
  });

  beforeEach(() => { ambientScope = 'partner'; });

  it('requests the delete with the SAME transaction handle, BEFORE the payment row is destroyed', async () => {
    requestPaymentDeleteMock.mockResolvedValue('map-1');
    queueVoidPaymentReads(payment(), [{ breezeOrigin: true }]);

    await svc.voidPayment('pay1', actor);

    expect(requestPaymentDeleteMock).toHaveBeenCalledWith(db, 'pay1');
    // breeze_entity_id is polymorphic with no FK to cascade: deleting the
    // payment row first would strand the mapping row behind it, and the
    // coordinator's own guard trigger then refuses to recreate it.
    const requestOrder = requestPaymentDeleteMock.mock.invocationCallOrder[0]!;
    const deleteOrder = (db as unknown as { delete: Mock }).delete.mock.invocationCallOrder[0]!;
    expect(requestOrder).toBeLessThan(deleteOrder);
  });

  it('enqueues the delete only AFTER the transaction returns', async () => {
    const order: string[] = [];
    requestPaymentDeleteMock.mockImplementation(async () => { order.push('request'); return 'map-1'; });
    enqueuePaymentDeleteMock.mockImplementation(async () => { order.push('enqueue'); return true; });
    const txMock = (db as unknown as { transaction: Mock }).transaction;
    txMock.mockImplementationOnce(async (fn: (tx: unknown) => unknown) => {
      const out = await fn(db);
      order.push('tx-returned');
      return out;
    });
    queueVoidPaymentReads(payment(), [{ breezeOrigin: true }]);

    await svc.voidPayment('pay1', actor);

    expect(order).toEqual(['request', 'tx-returned', 'enqueue']);
    expect(enqueuePaymentDeleteMock).toHaveBeenCalledWith('map-1', 'p1');
  });

  it('does not enqueue when there was nothing to delete (an ordinary manual payment)', async () => {
    requestPaymentDeleteMock.mockResolvedValue(null);
    queueVoidPaymentReads(payment({ method: 'cash', reference: null, recordedBy: 'u1' }), []);

    const res = await svc.voidPayment('pay1', actor);

    expect(res.audit).toMatchObject({ paymentId: 'pay1', amount: '40.00', method: 'cash' });
    expect(enqueuePaymentDeleteMock).not.toHaveBeenCalled();
  });

  it('never fails a committed void because Redis is down', async () => {
    requestPaymentDeleteMock.mockResolvedValue('map-1');
    enqueuePaymentDeleteMock.mockRejectedValue(new Error('redis down'));
    queueVoidPaymentReads(payment(), [{ breezeOrigin: true }]);

    await expect(svc.voidPayment('pay1', actor)).resolves.toMatchObject({ audit: { paymentId: 'pay1' } });
  });

  it('an ORG-SCOPED void of a QuickBooks-origin payment is still REFUSED, via the system pre-check', async () => {
    // The in-transaction origin probe reads a PARTNER-axis table, so an
    // org-scoped principal sees zero rows and the guard would pass a payment it
    // must refuse. Refusing every org-scoped void was wrong too — they are
    // legitimate — so the answer comes from a read-only system-context
    // pre-check taken BEFORE the transaction (review wave 5).
    ambientScope = 'organization';
    queueVoidPaymentReads(payment(), [], undefined, [
      [{ breezeOrigin: false }],                        // the mapping: QuickBooks-origin
      [{ partnerId: 'p1' }],                            // its invoice, for the partner id
      [{ status: 'connected', pullPayments: true }],    // ...and a realm that WOULD re-import
    ]);

    await expect(svc.voidPayment('pay1', actor)).rejects.toMatchObject({
      status: 409, code: 'PROVIDER_OWNED_PAYMENT',
    });
    expect(requestPaymentDeleteMock).not.toHaveBeenCalled();
    expect((db as unknown as { delete: Mock }).delete).not.toHaveBeenCalled();
  });

  it('an ORG-SCOPED void of a BREEZE payment is allowed, and requests the delete after commit', async () => {
    // The in-transaction `requestPaymentDelete` cannot write from an org context,
    // so it returns null; the post-commit system-context call is what actually
    // flips the mapping — and that one works, because the mapping row was
    // committed long before this transaction.
    ambientScope = 'organization';
    queueVoidPaymentReads(payment(), [], undefined, [
      [{ breezeOrigin: true }], // pre-check: Breeze-origin, so it stops there
    ]);
    requestPaymentDeleteMock.mockResolvedValueOnce(null);   // in-tx, org-scoped: skipped
    requestPaymentDeleteMock.mockResolvedValueOnce('map-1'); // post-commit, system context

    const res = await svc.voidPayment('pay1', actor);

    expect(res.audit).toMatchObject({ paymentId: 'pay1' });
    expect(requestPaymentDeleteMock).toHaveBeenCalledTimes(2);
    expect(enqueuePaymentDeleteMock).toHaveBeenCalledWith('map-1', 'p1');
  });

  it('REFUSES a QuickBooks-origin payment at the service layer, not just in the UI', async () => {
    // Until now only the UI hid the button, so any API client could void a row
    // QuickBooks owns — and the next CDC sweep would pull it straight back in,
    // leaving an audit trail of a void that did nothing.
    queueVoidPaymentReads(payment(), [{ breezeOrigin: false }], [{ status: 'connected', pullPayments: true }]);

    await expect(svc.voidPayment('pay1', actor)).rejects.toMatchObject({
      status: 409, code: 'PROVIDER_OWNED_PAYMENT',
    });
    expect(requestPaymentDeleteMock).not.toHaveBeenCalled();
    expect((db as unknown as { delete: Mock }).delete).not.toHaveBeenCalled();
    expect(enqueuePaymentDeleteMock).not.toHaveBeenCalled();
  });

  it('ALLOWS voiding a QuickBooks-origin payment when pull_payments is off', async () => {
    // The refusal's whole argument is "the next CDC sweep would pull it straight
    // back in". With pull off there is no such sweep — Breeze skips every
    // QuickBooks-origin change — so the refusal makes the payment permanently
    // unremovable instead of protecting anything (review wave 2, finding 8).
    requestPaymentDeleteMock.mockResolvedValue(null); // QBO-origin: the mapping is DELETED, nothing enqueued
    queueVoidPaymentReads(payment(), [{ breezeOrigin: false }], [{ status: 'connected', pullPayments: false }]);

    const res = await svc.voidPayment('pay1', actor);

    expect(res.audit).toMatchObject({ paymentId: 'pay1', providerRecordUntouched: true });
    expect(requestPaymentDeleteMock).toHaveBeenCalled();
    // No QuickBooks write: Breeze never created that Payment.
    expect(enqueuePaymentDeleteMock).not.toHaveBeenCalled();
  });

  it('PERSISTS the untouched-QuickBooks fact itself, so every caller records it', async () => {
    // The flag rode home on the return value only, and the AI/MCP path writes no
    // audit at all — so on that path the fact that a QuickBooks-origin payment
    // was voided while its QuickBooks record was left standing reached no
    // durable store anywhere (review wave 3, finding D2). The service writes it,
    // which covers every caller including future ones.
    requestPaymentDeleteMock.mockResolvedValue(null);
    queueVoidPaymentReads(payment(), [{ breezeOrigin: false }], [{ status: 'connected', pullPayments: false }]);

    await svc.voidPayment('pay1', actor);

    expect(writeAuditEventMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'invoice.payment.voided_quickbooks_untouched',
      orgId: 'org1',
      resourceType: 'invoice_payment',
      resourceId: 'pay1',
      details: expect.objectContaining({ invoiceId: 'i1', reason: 'pull_disabled' }),
    }));
  });

  it('keeps the persisted audit action and names the provider (Xero W05 refinement 21)', async () => {
    // Reuse the setup of the existing "writes its own durable audit" test for a
    // remote-origin void with pull off.
    requestPaymentDeleteMock.mockResolvedValue(null);
    queueVoidPaymentReads(payment(), [{ breezeOrigin: false }], [{ status: 'connected', pullPayments: false }]);

    await svc.voidPayment('pay1', actor);

    expect(writeAuditEventMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'invoice.payment.voided_quickbooks_untouched',
      details: expect.objectContaining({ provider: 'quickbooks' }),
    }));
  });

  it('writes no such audit for an ordinary Breeze payment void', async () => {
    requestPaymentDeleteMock.mockResolvedValue('map-1');
    queueVoidPaymentReads(payment(), [{ breezeOrigin: true }]);

    await svc.voidPayment('pay1', actor);

    expect(writeAuditEventMock.mock.calls.some(
      (call) => (call[1] as { action?: string }).action === 'invoice.payment.voided_quickbooks_untouched',
    )).toBe(false);
  });

  it('ALLOWS voiding a QuickBooks-origin payment when the connection is not connected', async () => {
    requestPaymentDeleteMock.mockResolvedValue(null);
    queueVoidPaymentReads(payment(), [{ breezeOrigin: false }], [{ status: 'reauth_required', pullPayments: true }]);

    const res = await svc.voidPayment('pay1', actor);

    expect(res.audit).toMatchObject({ providerRecordUntouched: true });
  });

  it('ALLOWS voiding a QuickBooks-origin payment when the connection is gone entirely', async () => {
    requestPaymentDeleteMock.mockResolvedValue(null);
    queueVoidPaymentReads(payment(), [{ breezeOrigin: false }], []);

    await expect(svc.voidPayment('pay1', actor)).resolves.toMatchObject({
      audit: { providerRecordUntouched: true },
    });
  });

  it('does not flag an ordinary Breeze payment as QuickBooks-untouched', async () => {
    requestPaymentDeleteMock.mockResolvedValue('map-1');
    queueVoidPaymentReads(payment(), [{ breezeOrigin: true }]);

    const res = await svc.voidPayment('pay1', actor);

    expect(res.audit).not.toHaveProperty('providerRecordUntouched');
  });

  // Xero W01: the refusal and the untouched audit name the connection's provider.
  it('keeps the exact QuickBooks refusal message for a QuickBooks connection', async () => {
    queueVoidPaymentReads(payment(), [{ breezeOrigin: false }], [{ provider: 'quickbooks', status: 'connected', pullPayments: true }]);

    await expect(svc.voidPayment('pay1', actor)).rejects.toMatchObject({
      status: 409, code: 'PROVIDER_OWNED_PAYMENT',
      message: 'This payment came from QuickBooks; reverse it in QuickBooks instead',
    });
  });

  it('names the owning provider in the refusal, keeping the PROVIDER_OWNED_PAYMENT code', async () => {
    queueVoidPaymentReads(payment(), [{ breezeOrigin: false }], [{ provider: 'xero', status: 'connected', pullPayments: true }]);

    await expect(svc.voidPayment('pay1', actor)).rejects.toMatchObject({
      status: 409, code: 'PROVIDER_OWNED_PAYMENT',
      message: 'This payment came from Xero; reverse it in Xero instead',
    });
  });

  it('the untouched audit carries the connection\'s provider, and the returned audit shape is unchanged', async () => {
    requestPaymentDeleteMock.mockResolvedValue(null);
    queueVoidPaymentReads(payment(), [{ breezeOrigin: false }], [{ provider: 'quickbooks', status: 'connected', pullPayments: false }]);

    const res = await svc.voidPayment('pay1', actor);

    expect(writeAuditEventMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'invoice.payment.voided_quickbooks_untouched',
      details: { invoiceId: 'i1', amount: '40.00', reason: 'pull_disabled', provider: 'quickbooks' },
    }));
    expect(res.audit).not.toHaveProperty('provider');
  });
});

describe('listPayments source tagging + accountingSync', () => {
  beforeEach(() => { results.length = 0; setCalls.calls.length = 0; vi.clearAllMocks(); });

  const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };

  /** invoice → payment rows → stripe links → quickbooks mapping rows. */
  function queueListPayments(
    payments: Array<Record<string, unknown>>,
    stripeLinked: string[],
    mappings: Array<Record<string, unknown>>,
  ) {
    queueResult([{ id: 'i1', status: 'partially_paid', orgId: 'org1', partnerId: 'p1' }]);
    queueResult(payments);
    queueResult(stripeLinked.map((id) => ({ invoicePaymentId: id })));
    queueResult(mappings);
  }

  const mapping = (over: Record<string, unknown> = {}) => ({
    breezeEntityId: 'pay1', breezeOrigin: true, syncStatus: 'synced', lastError: null,
    provider: 'quickbooks', // the joined accounting_connections.provider (Xero W01)
    ...over,
  });

  it('classifies a QUICKBOOKS-ORIGIN mapped payment as quickbooks with no sync card', async () => {
    // QuickBooks owns the row: the UI must not offer a hand-void, and there is
    // no Breeze-side push state to report on it.
    queueListPayments([{ id: 'pay1', method: 'check' }], [], [mapping({ breezeOrigin: false })]);

    const rows = await svc.listPayments('i1', actor);

    expect(rows).toEqual([expect.objectContaining({ id: 'pay1', source: 'quickbooks', accountingSync: null })]);
  });

  it('tags a remote-origin payment with the provider of the mapping\'s own connection (Xero W01)', async () => {
    queueListPayments([{ id: 'pay1', method: 'check' }], [], [mapping({ breezeOrigin: false, provider: 'xero' })]);

    const rows = await svc.listPayments('i1', actor);

    expect(rows[0]).toMatchObject({ source: 'xero', accountingSync: null });
  });

  it('classifies a BREEZE-ORIGIN mapped payment as manual, with its sync state attached', async () => {
    // A payment Breeze PUSHED to QuickBooks stays hand-voidable (the void
    // propagates the deletion) — it only gains a sync badge.
    queueListPayments([{ id: 'pay1', method: 'check' }], [], [mapping({ syncStatus: 'synced' })]);

    const rows = await svc.listPayments('i1', actor);

    expect(rows[0]).toMatchObject({ source: 'manual', accountingSync: { status: 'synced', lastError: null } });
  });

  it("a Breeze-origin payment's sync state names the provider it was pushed to (Xero W04)", async () => {
    queueListPayments([{ id: 'pay1', method: 'check' }], [], [mapping({ syncStatus: 'synced', provider: 'xero' })]);

    const rows = await svc.listPayments('i1', actor);

    expect(rows[0]!.accountingSync).toEqual({ status: 'synced', lastError: null, provider: 'xero' });
  });

  it('surfaces a push failure on a Stripe payment without changing its source', async () => {
    queueListPayments(
      [{ id: 'pay1', method: 'card' }],
      ['pay1'],
      [mapping({ syncStatus: 'error', lastError: 'QuickBooks rejected the payment sync (HTTP 400)' })],
    );

    const rows = await svc.listPayments('i1', actor);

    expect(rows[0]).toMatchObject({
      source: 'stripe',
      accountingSync: { status: 'error', lastError: 'QuickBooks rejected the payment sync (HTTP 400)' },
    });
  });

  it('leaves an unmapped payment with a null sync card', async () => {
    queueListPayments([{ id: 'pay1', method: 'cash' }], [], []);

    const rows = await svc.listPayments('i1', actor);

    expect(rows[0]).toMatchObject({ source: 'manual', accountingSync: null });
  });

  it('tags a succeeded Stripe mapping as stripe and everything else as manual', async () => {
    queueListPayments(
      [{ id: 'pay-stripe', method: 'card' }, { id: 'pay-manual', method: 'cash' }],
      ['pay-stripe'],
      [],
    );

    const rows = await svc.listPayments('i1', actor);

    expect(rows.map((r) => r.source)).toEqual(['stripe', 'manual']);
  });

  it('reports stripe when a QuickBooks-owned row somehow carries BOTH links (stripe wins)', async () => {
    // Structurally impossible today — asserted so the precedence is a decision
    // in the code rather than an accident of lookup order.
    queueListPayments([{ id: 'pay1', method: 'card' }], ['pay1'], [mapping({ breezeOrigin: false })]);

    const rows = await svc.listPayments('i1', actor);

    expect(rows[0]!.source).toBe('stripe');
  });

  it('does not query the accounting mappings at all when the invoice has no payments', async () => {
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1' }]);
    queueResult([]);

    await expect(svc.listPayments('i1', actor)).resolves.toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// #4542 — paid_at is STAMPED but was never CLEARED. Every path that drops an
// invoice out of `paid` (a voided payment, a Stripe refund, a QuickBooks-side
// reversal, a void) left the payment date behind, so "paid in period" reports
// counted the invoice again in the period it was un-paid.
// ---------------------------------------------------------------------------

describe('recomputeInvoiceStatus paid_at lifecycle (#4542)', () => {
  beforeEach(() => { results.length = 0; setCalls.calls.length = 0; vi.clearAllMocks(); });

  /** An issued invoice; `total` and `paidAt` are what the assertions turn on. */
  const issued = (over: Record<string, unknown> = {}) => ({
    id: 'i1', orgId: 'org1', partnerId: 'p1', siteId: null, status: 'sent',
    invoiceNumber: 'INV-0001', currencyCode: 'USD', total: '100.00', amountPaid: '0.00',
    balance: '100.00', dueDate: null, voidedAt: null, paidAt: null, markedOverdueAt: null,
    ...over,
  });

  /** recomputeInvoiceStatus reads: invoice → payment rows → (update). */
  function queueRecompute(inv: Record<string, unknown>, payments: Array<{ amount: string }>) {
    queueResult([inv]);
    queueResult(payments);
    queueResult([]);
  }

  const lastPatch = () => setCalls.calls.at(-1)!;

  it('stamps paid_at when the invoice becomes paid', async () => {
    queueRecompute(issued({ paidAt: null }), [{ amount: '100.00' }]);

    await svc.recomputeInvoiceStatus('i1');

    expect(lastPatch()).toMatchObject({ status: 'paid', amountPaid: '100.00', balance: '0.00', paidAt: expect.any(Date) });
  });

  it.each([
    ['America/Los_Angeles', '2026-12-15', '2026-12-16T03:00:00Z', 'partially_paid'], // still the due day there
    ['America/Los_Angeles', '2026-12-15', '2026-12-16T09:00:00Z', 'overdue'],
    ['America/Los_Angeles', '2026-12-14', '2026-12-16T03:00:00Z', 'overdue'],
    ['UTC', '2026-12-15', '2026-12-16T03:00:00Z', 'overdue'],
    ['Mars/Olympus', '2026-12-15', '2026-12-16T03:00:00Z', 'overdue'],
  ])('a part payment is judged past due on the partner day: %s, due %s, at %s', async (timezone, dueDate, at, status) => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(at));
    try {
      queueResult([issued({ dueDate })]);
      queueResult([{ amount: '40.00' }]);
      if (dueDate === '2026-12-15') queueResult([{ timezone, settings: {} }]); // the only day the zone can change the answer
      queueResult([]);
      await svc.recomputeInvoiceStatus('i1');
    } finally { vi.useRealTimers(); }
    expect(lastPatch()).toMatchObject({ status });
  });

  it('CLEARS paid_at when a reversal drops the invoice out of paid', async () => {
    // The bug: paid_at survived the reversal, so a partially_paid invoice still
    // reported a payment date and every "paid in period" report double-counted it.
    queueRecompute(issued({ paidAt: new Date('2026-09-01T00:00:00Z') }), [{ amount: '40.00' }]);

    await svc.recomputeInvoiceStatus('i1');

    expect(lastPatch()).toMatchObject({ status: 'partially_paid', balance: '60.00', paidAt: null });
  });

  it('CLEARS paid_at when every payment is reversed and the invoice falls back to sent', async () => {
    queueRecompute(issued({ paidAt: new Date('2026-09-01T00:00:00Z') }), []);

    await svc.recomputeInvoiceStatus('i1');

    expect(lastPatch()).toMatchObject({ status: 'sent', amountPaid: '0.00', paidAt: null });
  });

  it('leaves paid_at alone when the invoice is still paid (no needless rewrite of the payment date)', async () => {
    queueRecompute(issued({ paidAt: new Date('2026-09-01T00:00:00Z') }), [{ amount: '100.00' }]);

    await svc.recomputeInvoiceStatus('i1');

    expect(lastPatch()).toMatchObject({ status: 'paid' });
    expect('paidAt' in lastPatch()).toBe(false);
  });

  it('leaves paid_at alone when an unpaid invoice stays unpaid (no null churn on every recompute)', async () => {
    queueRecompute(issued({ paidAt: null }), [{ amount: '40.00' }]);

    await svc.recomputeInvoiceStatus('i1');

    expect(lastPatch()).toMatchObject({ status: 'partially_paid' });
    expect('paidAt' in lastPatch()).toBe(false);
  });
});

describe('voidInvoice clears paid_at (#4542)', () => {
  beforeEach(() => { results.length = 0; setCalls.calls.length = 0; vi.clearAllMocks(); });

  const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };

  it('nulls paid_at on the void update, which bypasses recomputeInvoiceStatus entirely', async () => {
    // A PAID invoice that is voided would otherwise keep its payment date
    // forever: this update writes `status: 'void'` directly and never runs the
    // recompute whose paid_at branch was just fixed.
    queueResult([{
      id: 'i1', orgId: 'org1', partnerId: 'p1', siteId: null, status: 'paid', invoiceNumber: 'INV-0001',
      currencyCode: 'USD', total: '100.00', amountPaid: '100.00', balance: '0.00', dueDate: null,
      voidedAt: null, paidAt: new Date('2026-09-01T00:00:00Z'), markedOverdueAt: null,
    }]); // invoice FOR UPDATE
    // No invoice_payments rows: the operator removed the payment first, as the
    // #5180 guard below now requires. `paid_at` survives that removal (the
    // recompute never clears it — see its sibling test above), which is exactly
    // why the void still has to null it.
    queueResult([]); // invoice_payments sum (#5180)
    queueResult([]); // invoice_lines FOR UPDATE (no source-backed lines)
    queueResult([]); // the void update itself
    queueResult([{ id: 'i1', orgId: 'org1', partnerId: 'p1', status: 'void', currencyCode: 'USD' }]); // getInvoice re-read

    await svc.voidInvoice('i1', 'duplicate', {}, actor);

    const voidPatch = setCalls.calls.find((p) => p.status === 'void')!;
    expect(voidPatch).toMatchObject({ voidedAt: expect.any(Date), voidReason: 'duplicate', paidAt: null });
  });
});

describe('voidInvoice refuses an invoice with applied payments (#5180)', () => {
  beforeEach(() => { results.length = 0; setCalls.calls.length = 0; vi.clearAllMocks(); });

  const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
  const sentInvoice = (overrides: Record<string, unknown> = {}) => ({
    id: 'i1', orgId: 'org1', partnerId: 'p1', siteId: null, status: 'sent', invoiceNumber: 'INV-0001',
    currencyCode: 'USD', total: '100.00', amountPaid: '0.00', balance: '100.00', dueDate: null,
    voidedAt: null, paidAt: null, markedOverdueAt: null, ...overrides,
  });

  it('throws 409 INVOICE_HAS_PAYMENTS and writes NOTHING when a payment is applied', async () => {
    // The production failure (#5180): the local void succeeded, QuickBooks
    // refused it five times, and the payment pull then flagged the mapping —
    // Breeze said void, QuickBooks said paid. It is wrong locally too: the void
    // releases the source rows for re-invoicing while collected money stays
    // recorded against them.
    queueResult([sentInvoice({ status: 'partially_paid', amountPaid: '40.00', balance: '60.00' })]); // invoice FOR UPDATE
    queueResult([{ amount: '40.00' }]); // invoice_payments

    await expect(svc.voidInvoice('i1', 'duplicate', {}, actor))
      .rejects.toMatchObject({ status: 409, code: 'INVOICE_HAS_PAYMENTS' });

    // No status flip, and — the dangerous half — no source-row release.
    expect(setCalls.calls).toEqual([]);
  });

  it('names the amount, the currency and the remedy, so the operator knows the next step', async () => {
    queueResult([sentInvoice({ status: 'paid', currencyCode: 'EUR', amountPaid: '100.00', balance: '0.00' })]);
    queueResult([{ amount: '60.00' }, { amount: '40.00' }]); // two partial payments

    await expect(svc.voidInvoice('i1', 'duplicate', {}, actor)).rejects.toThrow(
      /100\.00 EUR of payments applied.*Remove those payments first.*QuickBooks/s,
    );
  });

  it('still voids an unpaid invoice — the guard is on applied payments, not on status', async () => {
    queueResult([sentInvoice()]); // invoice FOR UPDATE
    queueResult([]); // invoice_payments: none
    queueResult([]); // invoice_lines FOR UPDATE
    queueResult([]); // the void update
    queueResult([{ id: 'i1', orgId: 'org1', partnerId: 'p1', status: 'void', currencyCode: 'USD' }]); // getInvoice re-read

    await svc.voidInvoice('i1', 'duplicate', {}, actor);

    expect(setCalls.calls.find((p) => p.status === 'void')).toBeTruthy();
  });

  // Xero W01 producer gate on the void hook, same contract as the issue hook.
  function queueUnpaidVoid() {
    queueResult([sentInvoice()]); // invoice FOR UPDATE
    queueResult([]); // invoice_payments: none
    queueResult([]); // invoice_lines FOR UPDATE
    queueResult([]); // the void update
    queueResult([{ id: 'i1', orgId: 'org1', partnerId: 'p1', status: 'void', currencyCode: 'USD' }]); // getInvoice re-read
  }

  it('enqueues the accounting void with the active connection id', async () => {
    queueUnpaidVoid();
    await svc.voidInvoice('i1', 'duplicate', {}, actor);
    expect(resolveActiveConnectionForMock).toHaveBeenCalledWith('p1', 'invoicePush');
    expect(enqueueAccountingInvoiceVoidMock).toHaveBeenCalledWith('i1', 'p1', 'c1');
  });

  it('owes the accounting void before the job is queued (#15344)', async () => {
    queueUnpaidVoid();
    vi.mocked(oweInvoiceVoid).mockClear();
    await svc.voidInvoice('i1', 'duplicate', {}, actor);
    expect(oweInvoiceVoid).toHaveBeenCalledWith(expect.anything(), 'i1', 'p1');
    expect(vi.mocked(oweInvoiceVoid).mock.invocationCallOrder[0]!).toBeLessThan(enqueueAccountingInvoiceVoidMock.mock.invocationCallOrder.at(-1)!);
  });

  it('does not enqueue an accounting void when the partner has no invoice-push-capable connection', async () => {
    queueUnpaidVoid();
    resolveActiveConnectionForMock.mockResolvedValueOnce(null);
    await svc.voidInvoice('i1', 'duplicate', {}, actor);
    expect(enqueueAccountingInvoiceVoidMock).not.toHaveBeenCalled();
  });

  // Mirrors the issue-hook's "does not let a failed connection read fail the
  // (already-committed) issuance" test above: the void hook's own try/catch
  // must swallow a resolveActiveConnectionFor rejection (e.g. a decrypt
  // failure before the Task 5 minor fix) rather than let it escape and fail
  // the already-committed void.
  it('does not let a failed connection read fail the (already-committed) void', async () => {
    queueUnpaidVoid();
    resolveActiveConnectionForMock.mockRejectedValueOnce(new Error('db blip'));
    await expect(svc.voidInvoice('i1', 'duplicate', {}, actor)).resolves.toBeDefined();
    expect(enqueueAccountingInvoiceVoidMock).not.toHaveBeenCalled();
    expect(captureExceptionMock).toHaveBeenCalled();
  });

  it('answers 404 INVOICE_NOT_FOUND for an invoice in an organization the actor cannot access, as for a missing id', async () => {
    queueResult([sentInvoice({ orgId: 'org-other' })]); // invoice FOR UPDATE: exists, another org
    await expect(svc.voidInvoice('i1', 'duplicate', {}, actor))
      .rejects.toMatchObject({ status: 404, code: 'INVOICE_NOT_FOUND' });
    expect(setCalls.calls).toEqual([]);
    expect(enqueueAccountingInvoiceVoidMock).not.toHaveBeenCalled();

    queueResult([]); // invoice FOR UPDATE: no such id
    await expect(svc.voidInvoice('i1', 'duplicate', {}, actor))
      .rejects.toMatchObject({ status: 404, code: 'INVOICE_NOT_FOUND' });
  });

  it('still answers 403 SITE_DENIED to a site-restricted actor inside the invoice organization', async () => {
    queueResult([sentInvoice({ siteId: 'site-b' })]);
    await expect(svc.voidInvoice('i1', 'duplicate', {}, { ...actor, allowedSiteIds: ['site-a'] }))
      .rejects.toMatchObject({ status: 403, code: 'SITE_DENIED' });
    expect(setCalls.calls).toEqual([]);
  });

  it('refuses a fully-refunded-looking row too: any non-zero applied total blocks it', async () => {
    // Guards the boundary the reduce() makes easy to get wrong — a single cent
    // applied is still money against the document.
    queueResult([sentInvoice({ status: 'partially_paid' })]);
    queueResult([{ amount: '0.01' }]);

    await expect(svc.voidInvoice('i1', 'duplicate', {}, actor))
      .rejects.toMatchObject({ code: 'INVOICE_HAS_PAYMENTS' });
  });
});

describe('getInvoice — effectiveTaxRate on drafts (#6338)', () => {
  beforeEach(() => { results.length = 0; vi.clearAllMocks(); });
  const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
  const draftInvoice = { id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', currencyCode: 'USD', taxRate: null, billToName: 'Acme' };

  function queueDetailPreamble(inv: Record<string, unknown>) {
    queueResult([inv]); // owned invoice
    queueResult([]);    // lines
    queueResult([]);    // grouped evidence counts
    queueResult([]);    // stripe connection (not connected)
    queueResult([]);    // accounting mapping
  }

  it('surfaces the PARTNER default as the rate that will apply at issue when the org rate is blank', async () => {
    queueDetailPreamble(draftInvoice);
    queueResult([{ taxExempt: false, taxRate: null }]);   // taxRateResolver: organizations
    queueResult([{ defaultTaxRate: '0.07500' }]);          // taxRateResolver: partners
    const out = await svc.getInvoice('i1', actor);
    expect(out.invoice.taxRate).toBeNull(); // the stored draft rate is NOT rewritten
    expect(out.effectiveTaxRate).toBe('0.07500');
  });

  it('a tax-exempt org resolves to null even when the partner has a default', async () => {
    queueDetailPreamble(draftInvoice);
    queueResult([{ taxExempt: true, taxRate: null }]);
    queueResult([{ defaultTaxRate: '0.07500' }]);
    const out = await svc.getInvoice('i1', actor);
    expect(out.effectiveTaxRate).toBeNull();
  });

  it('the org rate wins over the partner default', async () => {
    queueDetailPreamble(draftInvoice);
    queueResult([{ taxExempt: false, taxRate: '0.09000' }]);
    queueResult([{ defaultTaxRate: '0.07500' }]);
    const out = await svc.getInvoice('i1', actor);
    expect(out.effectiveTaxRate).toBe('0.09000');
  });

  it('degrades to null (never the partner default) when the org row is not RLS-visible', async () => {
    queueDetailPreamble(draftInvoice);
    queueResult([]); // organizations: no visible row -> OrgNotVisibleForTaxError
    const out = await svc.getInvoice('i1', actor);
    expect(out.effectiveTaxRate).toBeNull();
  });

  it('is null for an issued invoice — its rate is already committed on the row', async () => {
    queueDetailPreamble({ ...draftInvoice, status: 'sent', taxRate: '0.07500' });
    // Queue rows that WOULD resolve to 7.5%, so this discriminates the
    // `status === 'draft'` guard itself. Without them the resolver would throw
    // OrgNotVisibleForTaxError on an empty org read and degrade to null anyway,
    // and the assertion would pass whether the guard existed or not.
    queueResult([{ taxExempt: false, taxRate: null }]);
    queueResult([{ defaultTaxRate: '0.07500' }]);
    const out = await svc.getInvoice('i1', actor);
    expect(out.effectiveTaxRate).toBeNull();
  });
});

it('projects all unresolved money after invoice authorization even with no autopay panel',async()=>{
 results.length=0; vi.clearAllMocks();
 const actor={userId:'u1',partnerId:'p1',accessibleOrgIds:['org1']};
 queueResult([{id:'i1',orgId:'org1',partnerId:'p1',status:'sent'}]);
 queueResult([]); // lines
 queueResult([]); // evidence
 queueResult([]); // Stripe
 queueResult([]); // accounting
 queueResult([{count:2}]);
 const detail=await svc.getInvoice('i1',actor);
 expect(detail.unappliedCount).toBe(2);
 const predicate=(db as unknown as {where:Mock}).where.mock.calls.at(-1)![0] as SQL;
 expect(new PgDialect().sqlToQuery(predicate).params).toEqual(['i1','org1','unapplied']);
 expect(detail.autopay).toBeNull();
});

describe('partner billing master switch (billing_enabled=false)', () => {
  const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };
  const draft = { id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', siteId: null, currencyCode: 'USD' };
  const sent = { ...draft, status: 'sent' };
  beforeEach(() => { results.length = 0; setCalls.calls.length = 0; billingGate.orgIds.length = 0; billingGate.off = true; vi.clearAllMocks(); });
  afterEach(() => { billingGate.off = false; });

  const cases: Array<[string, unknown[], () => Promise<unknown>]> = [
    ['createManualInvoice', [], () => svc.createManualInvoice({ orgId: 'org1' }, actor)],
    ['assembleDraftFromOrg', [], () => svc.assembleDraftFromOrg({ orgId: 'org1', from: '2026-01-01', to: '2026-01-31' }, actor)],
    ['assembleDraftFromTicket', [{ orgId: 'org1' }], () => svc.assembleDraftFromTicket('t1', actor)],
    ['updateInvoice', [draft], () => svc.updateInvoice('i1', { notes: 'x' }, actor)],
    ['deleteDraftInvoice', [draft], () => svc.deleteDraftInvoice('i1', actor)],
    ['addManualLine', [draft], () => svc.addManualLine('i1', { name: 'x', quantity: 1, unitPrice: 1, taxable: false } as never, actor)],
    ['addCatalogLine', [draft], () => svc.addCatalogLine('i1', 'cat1', 1, actor)],
    ['addBundleLine', [draft], () => svc.addBundleLine('i1', 'b1', 1, actor)],
    ['updateLine', [draft], () => svc.updateLine('i1', 'l1', { quantity: 2 }, actor)],
    ['removeLine', [draft], () => svc.removeLine('i1', 'l1', actor)],
    ['changeInvoiceCurrency', [draft], () => svc.changeInvoiceCurrency('i1', { currencyCode: 'EUR' }, actor)],
    ['updateIssuedDueDate', [sent], () => svc.updateIssuedDueDate('i1', '2026-12-01', actor)],
    ['refreshDraftTimeLines', [draft], () => svc.refreshDraftTimeLines('i1', actor)],
    ['issueInvoice', [draft], () => svc.issueInvoice('i1', actor)],
    ['voidInvoice', [], () => svc.voidInvoice('i1', 'dup', {}, actor)],
  ];

  it.each(cases)('%s -> 404 BILLING_DISABLED, no write attempted', async (_name, rows, run) => {
    if (rows.length) queueResult(rows);
    await expect(run()).rejects.toMatchObject({ status: 404, code: 'BILLING_DISABLED', message: 'Not found' });
    expect(setCalls.calls).toEqual([]);
    expect(billingGate.orgIds.length).toBeGreaterThan(0);
  });

  it.each(cases.filter(([n]) => !['createManualInvoice', 'assembleDraftFromOrg', 'assembleDraftFromTicket', 'voidInvoice'].includes(n)))(
    '%s resolves the org from the already-loaded invoice row (no extra query)', async (_name, rows, run) => {
      queueResult(rows);
      await expect(run()).rejects.toMatchObject({ code: 'BILLING_DISABLED' });
      expect(billingGate.orgIds).toEqual(['org1']);
    });

  it('recordPayment and getInvoice are never gated (gate not consulted)', async () => {
    queueResult([draft]);
    await svc.recordPayment('i1', { amount: 1, method: 'cash', paidAt: '2026-01-01T00:00:00Z' } as never, actor).catch(() => undefined);
    await svc.getInvoice('i1', actor).catch(() => undefined);
    expect(billingGate.orgIds).toEqual([]);
  });
});
