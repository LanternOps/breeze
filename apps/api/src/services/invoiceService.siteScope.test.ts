vi.mock('./autopay/invoiceControls', () => ({ getInvoiceAutopayView: vi.fn().mockResolvedValue(null), renoticeSchedule: vi.fn() }));
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Site-axis (sub-org) authorization guard for invoiceService (SR5-14). Mirrors the
// controllable Drizzle-chain mock in invoiceService.test.ts: every builder method
// returns the same chain; a query resolves when awaited, yielding the next queued
// result. These tests lock the site-scope branch of the org/site guards — the
// SQL-level list filtering is additionally proven against real Postgres in the
// integration suite.
const results: unknown[][] = [];
function queueResult(rows: unknown[]) { results.push(rows); }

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
    (chain as { then: unknown }).then = (resolve: (v: unknown) => unknown) => {
      const rows = results.shift() ?? [];
      return Promise.resolve(rows).then(resolve);
    };
    return chain;
  };
  const db = makeChain();
  // Draft writers wrap their invoice-first lock + mutation in db.transaction
  // (#3774 B10); the callback gets the same chain so queued results behave
  // identically inside it.
  (db as { transaction?: unknown }).transaction = vi.fn(
    async (fn: (tx: unknown) => unknown) => fn(db)
  );
  return {
    db,
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withSystemDbAccessContext: (fn: () => unknown) => fn(),
    withDbTransactionIfHeld: (fn: () => unknown) => fn(),
    // Phase D2: the payment outbox reads the ambient scope to decide whether
    // an org-scoped caller can write the partner-axis mapping row.
    getCurrentDbAccessContext: () => undefined
  };
});

vi.mock('./catalogService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./catalogService')>();
  return { ...actual, resolvePrice: vi.fn(), computeBundleEconomics: vi.fn() };
});
vi.mock('./invoiceEvents', () => ({ emitInvoiceEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./stripeConnectService', () => ({ getConnection: vi.fn().mockResolvedValue(null) }));

import * as svc from './invoiceService';
import { db } from '../db';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

/** The condition of the last read, as Postgres gets it. */
const lastWhere = () => {
  const calls = (db as unknown as { where: { mock: { calls: unknown[][] } } }).where.mock.calls;
  return new PgDialect().sqlToQuery(calls.at(-1)![0] as SQL);
};

// A site-restricted org actor (allowedSiteIds present) that can reach org1 and only siteA.
const restricted = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'], allowedSiteIds: ['siteA'] };
// An unrestricted actor (allowedSiteIds undefined) — partner/system scope or all-sites org user.
const unrestricted = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: ['org1'] };

describe('invoiceService site-axis guard', () => {
  beforeEach(() => { results.length = 0; vi.clearAllMocks(); });

  it('getInvoice denies a site-restricted actor an out-of-site invoice (SITE_DENIED 403)', async () => {
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', siteId: 'siteB' }]);
    await expect(svc.getInvoice('i1', restricted)).rejects.toMatchObject({ code: 'SITE_DENIED', status: 403 });
  });

  it('getInvoice denies a site-restricted actor a null-site (org-level) invoice (SITE_DENIED 403)', async () => {
    // Null-site semantics: a restricted caller can never see an org-level invoice,
    // matching auth.ts siteAccessCheck which denies a restricted caller a null site.
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', siteId: null }]);
    await expect(svc.getInvoice('i1', restricted)).rejects.toMatchObject({ code: 'SITE_DENIED', status: 403 });
  });

  it('getInvoice allows a site-restricted actor an in-site invoice', async () => {
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', siteId: 'siteA' }]); // getOwnedInvoiceOr404
    queueResult([]); // lines
    queueResult([]); // grouped evidence counts
    queueResult([]); // accounting_entity_mappings (no QuickBooks mapping)
    const result = await svc.getInvoice('i1', restricted);
    expect(result.invoice.id).toBe('i1');
  });

  it('getInvoice is unaffected for an unrestricted actor (out-of-site & null-site both visible)', async () => {
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', siteId: 'siteB' }]);
    queueResult([]); // lines
    queueResult([]); // grouped evidence counts
    queueResult([]); // accounting_entity_mappings (no QuickBooks mapping)
    const result = await svc.getInvoice('i1', unrestricted);
    expect(result.invoice.id).toBe('i1');
  });

  it('updateInvoice denies editing an out-of-site draft (SITE_DENIED 403)', async () => {
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', siteId: 'siteB' }]);
    await expect(svc.updateInvoice('i1', { notes: 'x' }, restricted)).rejects.toMatchObject({ code: 'SITE_DENIED', status: 403 });
  });

  it('updateInvoice denies MOVING an in-site draft to an out-of-site siteId (SITE_DENIED 403)', async () => {
    // Existing site (siteA) is accessible, but the requested move target (siteB) is not.
    queueResult([{ id: 'i1', status: 'draft', orgId: 'org1', partnerId: 'p1', siteId: 'siteA' }]);
    await expect(svc.updateInvoice('i1', { siteId: 'siteB' }, restricted)).rejects.toMatchObject({ code: 'SITE_DENIED', status: 403 });
  });

  it('createManualInvoice rejects an out-of-site siteId (SITE_DENIED 403)', async () => {
    await expect(
      svc.createManualInvoice({ orgId: 'org1', siteId: 'siteB' }, restricted)
    ).rejects.toMatchObject({ code: 'SITE_DENIED', status: 403 });
  });

  it('createManualInvoice rejects a null-site invoice for a restricted actor (SITE_DENIED 403)', async () => {
    await expect(
      svc.createManualInvoice({ orgId: 'org1' }, restricted)
    ).rejects.toMatchObject({ code: 'SITE_DENIED', status: 403 });
  });

  it('recordPayment denies a payment on an out-of-site invoice (SITE_DENIED 403)', async () => {
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', siteId: 'siteB', balance: '50.00' }]); // pre-check read (#5611)
    queueResult([{ id: 'i1', status: 'sent', orgId: 'org1', partnerId: 'p1', siteId: 'siteB', balance: '50.00' }]);
    await expect(
      svc.recordPayment('i1', { amount: 10, method: 'check', receivedAt: '2026-06-14' }, restricted)
    ).rejects.toMatchObject({ code: 'SITE_DENIED', status: 403 });
  });

  it('listInvoices adds a site filter for a restricted actor beside the organizations', async () => {
    queueResult([]); // final rows
    await svc.listInvoices({ limit: 25 }, restricted);
    const where = lastWhere();
    expect(where.sql).toContain('"invoices"."org_id" in');
    expect(where.sql).toContain('"invoices"."site_id" in');
    expect(where.params).toEqual(['org1', 'siteA']);
  });

  it('listInvoices adds NO site filter for an unrestricted actor and names the organizations', async () => {
    queueResult([]); // final rows
    await svc.listInvoices({ limit: 25 }, unrestricted);
    const where = lastWhere();
    expect(where.sql).toBe('"invoices"."org_id" in ($1)');
    expect(where.params).toEqual(['org1']);
  });
});
