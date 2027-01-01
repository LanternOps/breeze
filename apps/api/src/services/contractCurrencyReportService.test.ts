/**
 * Multi-currency wave 6 (#3778) — the mismatch report must not compute an
 * eligibility verdict it is going to throw away.
 *
 * reasonFor short-circuits to STATUS_NOT_ACTIVE for any non-active contract, so
 * for cancelled / expired / draft / paused rows the four-query eligibility
 * computation was pure waste — up to 100 of them, plus 100 org-wide
 * invoice_lines scans, on one connection per operator page load.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

// vi.hoisted: vi.mock factories are hoisted above these declarations, so the
// spies they close over must be hoisted too.
const h = vi.hoisted(() => ({
  inspectContractCurrencyEligibility: vi.fn(async () => ({
    eligible: true,
    draftInvoiceIds: [] as string[],
    orphanedBillingPeriodIds: [] as string[],
    orphanedContractSourceLineIds: [] as string[],
    brokenLineageInvoiceIds: [] as string[],
  })),
  rows: [] as Record<string, unknown>[],
  invoiceRows: [] as Record<string, unknown>[],
  invoiceReads: vi.fn(),
  transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn({})),
}));
const { inspectContractCurrencyEligibility, rows, invoiceRows, invoiceReads, transaction } = h;

vi.mock('../db', () => ({
  db: {
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: () => ({
            orderBy: () => ({ limit: () => Promise.resolve(h.rows) }),
          }),
        }),
        // The drafts behind the numbers: the only read without a join.
        where: () => ({
          orderBy: () => { h.invoiceReads(); return Promise.resolve(h.invoiceRows); },
        }),
      }),
    }),
    transaction: h.transaction,
  },
}));

vi.mock('./contractService', () => ({
  inspectContractCurrencyEligibility: h.inspectContractCurrencyEligibility,
}));

import { listContractCurrencyMismatches } from './contractCurrencyReportService';
import type { ContractActor } from './contractTypes';

const actor = { userId: 'u1', partnerId: 'p1', accessibleOrgIds: null } as unknown as ContractActor;

function row(id: string, status: string, orgId = 'org-A') {
  return {
    contractId: id, contractName: `C ${id}`, orgId, orgName: 'Org A',
    status, contractCurrencyCode: 'USD', orgCurrencyCode: 'EUR', nextBillingAt: null,
  };
}

beforeEach(() => {
  rows.length = 0;
  invoiceRows.length = 0;
  invoiceReads.mockClear();
  inspectContractCurrencyEligibility.mockClear();
  transaction.mockClear();
});

describe('listContractCurrencyMismatches — eligibility is computed only where it can matter', () => {
  it('issues NO eligibility queries for non-active rows', async () => {
    rows.push(row('c1', 'cancelled'), row('c2', 'expired'), row('c3', 'draft'), row('c4', 'paused'));

    const res = await listContractCurrencyMismatches({}, actor);

    expect(inspectContractCurrencyEligibility).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(res.items.map((i) => i.ineligibleReason)).toEqual(
      ['STATUS_NOT_ACTIVE', 'STATUS_NOT_ACTIVE', 'STATUS_NOT_ACTIVE', 'STATUS_NOT_ACTIVE'],
    );
    expect(res.items.every((i) => i.activeChangeEligible === false)).toBe(true);
  });

  it('computes eligibility for ACTIVE rows only, skipping the non-active ones in the same page', async () => {
    rows.push(row('c1', 'active'), row('c2', 'cancelled'), row('c3', 'active'));

    const res = await listContractCurrencyMismatches({}, actor);

    expect(inspectContractCurrencyEligibility).toHaveBeenCalledTimes(2);
    const inspected = inspectContractCurrencyEligibility.mock.calls.map((c) => (c as unknown[])[1]);
    expect(inspected).toEqual(['c1', 'c3']);
    expect(res.items.find((i) => i.contractId === 'c2')!.ineligibleReason).toBe('STATUS_NOT_ACTIVE');
    expect(res.items.find((i) => i.contractId === 'c1')!.activeChangeEligible).toBe(true);
  });

  it('shares ONE orphan-scan memo across every row of the page', async () => {
    rows.push(row('c1', 'active'), row('c2', 'active'), row('c3', 'active', 'org-B'));

    await listContractCurrencyMismatches({}, actor);

    const caches = inspectContractCurrencyEligibility.mock.calls
      .map((c) => ((c as unknown[])[2] as { orphanScanCache?: Map<string, string[]> }).orphanScanCache);
    expect(caches).toHaveLength(3);
    expect(caches[0]).toBeInstanceOf(Map);
    // Same object identity for every row — that is what makes the org-wide scan
    // run once per org rather than once per row.
    expect(caches[1]).toBe(caches[0]);
    expect(caches[2]).toBe(caches[0]);
  });

  it('does not leak the memo between separate report calls', async () => {
    rows.push(row('c1', 'active'));
    await listContractCurrencyMismatches({}, actor);
    const first = (inspectContractCurrencyEligibility.mock.calls[0] as unknown[])[2] as { orphanScanCache?: Map<string, string[]> };

    inspectContractCurrencyEligibility.mockClear();
    await listContractCurrencyMismatches({}, actor);
    const second = (inspectContractCurrencyEligibility.mock.calls[0] as unknown[])[2] as { orphanScanCache?: Map<string, string[]> };

    expect(second.orphanScanCache).not.toBe(first.orphanScanCache);
  });
});

describe('listContractCurrencyMismatches — the drafts behind the number', () => {
  const draft = (id: string) => ({
    id, invoiceNumber: null, issueDate: null, createdAt: new Date('2026-07-01T06:00:00Z'), total: '500.00', currencyCode: 'USD',
  });
  const blockedBy = (ids: string[]) => inspectContractCurrencyEligibility.mockResolvedValueOnce({
    eligible: false, draftInvoiceIds: ids, orphanedBillingPeriodIds: [], orphanedContractSourceLineIds: [], brokenLineageInvoiceIds: [],
  });
  const many = Array.from({ length: 12 }, (_, i) => `inv-${i + 1}`);

  it('names at most ten of them for a reader of invoices, and still counts all', async () => {
    rows.push(row('c1', 'active'));
    blockedBy(many);
    invoiceRows.push(...many.map(draft));

    const res = await listContractCurrencyMismatches({}, actor, { canReadInvoices: true });

    expect(res.items[0]!.draftMonetaryInvoiceCount).toBe(12);
    expect(res.items[0]!.blockingDraftInvoices).toEqual(many.slice(0, 10).map((id) => ({ ...draft(id), createdAt: '2026-07-01T06:00:00.000Z' })));
  });

  it('gives each contract its own drafts, with one read for the page', async () => {
    rows.push(row('c1', 'active'), row('c2', 'active'), row('c3', 'active'));
    blockedBy(['inv-1', 'inv-3']);
    blockedBy(['inv-2', 'inv-3']);
    invoiceRows.push(draft('inv-3'), draft('inv-2'), draft('inv-1'));

    const res = await listContractCurrencyMismatches({}, actor, { canReadInvoices: true });

    expect(res.items.map((i) => i.blockingDraftInvoices!.map((d) => d.id))).toEqual([['inv-3', 'inv-1'], ['inv-3', 'inv-2'], []]);
    expect(invoiceReads).toHaveBeenCalledTimes(1);
  });

  it.each([['who may not read invoices', { canReadInvoices: false }], ['whose permission is not known', undefined]])(
    'reads and names none for a caller %s: only the number', async (_who, reader) => {
      rows.push(row('c1', 'active'));
      blockedBy(['inv-1']);
      invoiceRows.push(draft('inv-1'));

      const res = await listContractCurrencyMismatches({}, actor, reader);

      expect(res.items[0]!.draftMonetaryInvoiceCount).toBe(1);
      expect(res.items[0]).not.toHaveProperty('blockingDraftInvoices');
      expect(invoiceReads).not.toHaveBeenCalled();
    });

  it('reads no invoices when nothing blocks', async () => {
    rows.push(row('c1', 'active'), row('c2', 'cancelled'));
    await listContractCurrencyMismatches({}, actor, { canReadInvoices: true });
    expect(invoiceReads).not.toHaveBeenCalled();
  });
});
