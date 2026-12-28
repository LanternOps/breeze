import { beforeEach, describe, expect, it, vi } from 'vitest';

const queued: unknown[][] = [];
const selects = vi.hoisted(() => ({ count: 0 }));
vi.mock('../db', () => {
  const chain: Record<string, unknown> = {};
  for (const m of ['from', 'where', 'limit']) chain[m] = vi.fn(() => chain);
  chain.select = vi.fn(() => { selects.count += 1; return chain; });
  chain.then = (resolve: (v: unknown) => unknown) => resolve(queued.shift() ?? []);
  return { db: chain };
});

import { describeCurrencyBlockers, withContractRecordNames, withOverageInvoiceNames } from './contractRecordNames';

const all = { actor: {}, canReadInvoices: true, canReadOrganizations: true };
const inv = (id: string, over = {}) => ({
  id, invoiceNumber: 'INV-7', status: 'sent', total: '80.00', currencyCode: 'USD', createdAt: new Date('2026-06-01T00:00:00Z'), ...over,
});
const data = {
  contract: { id: 'c1', orgId: 'o1' },
  periods: [{ id: 'p1', invoiceId: 'i1' }, { id: 'p2', invoiceId: 'i2' }, { id: 'p3', invoiceId: null }] as Array<{ id: string; invoiceId: string | null }> | null,
};

beforeEach(() => { queued.length = 0; selects.count = 0; });

describe('withContractRecordNames', () => {
  it('names the organization and the invoice of each period', async () => {
    queued.push([{ id: 'o1', name: 'Acme' }], [inv('i1'), inv('i2', { invoiceNumber: null, status: 'draft' })]);
    const out = await withContractRecordNames(data, all);
    expect(out.organization).toEqual({ id: 'o1', name: 'Acme' });
    expect(out.periods).toEqual([
      { id: 'p1', invoiceId: 'i1', invoiceNumber: 'INV-7', invoiceStatus: 'sent' },
      { id: 'p2', invoiceId: 'i2', invoiceNumber: null, invoiceStatus: 'draft' },
      { id: 'p3', invoiceId: null, invoiceNumber: null, invoiceStatus: null },
    ]);
  });

  it('gives a reader without those permissions no name, and reads nothing for them', async () => {
    const out = await withContractRecordNames(data, { actor: {}, canReadInvoices: false, canReadOrganizations: false });
    expect(out.organization).toBeNull();
    expect(out.periods!.map((p) => p.invoiceNumber)).toEqual([null, null, null]);
    expect(selects.count).toBe(0);
  });

  it('gives no number of an invoice that the read did not return', async () => {
    queued.push([], [inv('i2')]);
    const out = await withContractRecordNames(data, all);
    expect(out.organization).toBeNull();
    expect(out.periods!.map((p) => p.invoiceNumber)).toEqual([null, 'INV-7', null]);
  });

  it('keeps a withheld history withheld', async () => {
    expect((await withContractRecordNames({ ...data, periods: null }, all)).periods).toBeNull();
  });
});

describe('withOverageInvoiceNames', () => {
  it('names the invoice, and reads nothing without the permission', async () => {
    queued.push([{ orgId: 'o1' }], [inv('i1')]);
    expect(await withOverageInvoiceNames('c1', [{ overageInvoiceId: 'i1' }, { overageInvoiceId: null }], all)).toEqual([
      { overageInvoiceId: 'i1', overageInvoiceNumber: 'INV-7', overageInvoiceStatus: 'sent' },
      { overageInvoiceId: null, overageInvoiceNumber: null, overageInvoiceStatus: null },
    ]);
    selects.count = 0;
    const [row] = await withOverageInvoiceNames('c1', [{ overageInvoiceId: 'i1' }], { ...all, canReadInvoices: false });
    expect(row!.overageInvoiceNumber).toBeNull();
    expect(selects.count).toBe(0);
  });
});

describe('describeCurrencyBlockers', () => {
  it('describes draft invoices by the period they bill', async () => {
    queued.push([{ orgId: 'o1' }], [{ id: 'p1', invoiceId: 'i1', periodStart: '2026-06-01', periodEnd: '2026-07-01' }],
      [inv('i1', { invoiceNumber: null, status: 'draft' })]);
    const rows = await describeCurrencyBlockers('c1', { draftInvoiceIds: ['i1'] }, all);
    expect(rows).toEqual([expect.objectContaining({
      id: 'i1', invoiceId: 'i1', invoiceNumber: null, invoiceStatus: 'draft', invoiceTotal: '80.00',
      periodStart: '2026-06-01', periodEnd: '2026-07-01',
    })]);
  });

  it('describes a blocking line by its text and its invoice', async () => {
    queued.push([{ orgId: 'o1' }], [{ id: 'l1', invoiceId: 'i1', description: 'Backup' }], [inv('i1')]);
    expect(await describeCurrencyBlockers('c1', { lineIds: ['l1'] }, all))
      .toEqual([expect.objectContaining({ id: 'l1', invoiceId: 'i1', description: 'Backup' })]);
  });

  it('describes a billing period by its dates', async () => {
    queued.push([{ orgId: 'o1' }], [{ id: 'p1', invoiceId: null, periodStart: '2026-06-01', periodEnd: '2026-07-01' }]);
    expect(await describeCurrencyBlockers('c1', { billingPeriodIds: ['p1'] }, all))
      .toEqual([expect.objectContaining({ id: 'p1', invoiceId: null, periodStart: '2026-06-01' })]);
  });

  it('leaves out invoices and lines for a reader who may not read invoices', async () => {
    queued.push([{ orgId: 'o1' }]);
    expect(await describeCurrencyBlockers('c1', { lineIds: ['l1'] }, { ...all, canReadInvoices: false })).toEqual([]);
    queued.push([{ orgId: 'o1' }], [{ id: 'p1', invoiceId: 'i1', periodStart: '2026-06-01', periodEnd: '2026-07-01' }]);
    expect(await describeCurrencyBlockers('c1', { draftInvoiceIds: ['i1'] }, { ...all, canReadInvoices: false })).toEqual([]);
  });

  it('reads nothing for an error that names no rows', async () => {
    expect(await describeCurrencyBlockers('c1', undefined, all)).toEqual([]);
    expect(selects.count).toBe(0);
  });
});
