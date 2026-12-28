/** The Invoices date range filters on the issue date. Real Postgres, as breeze_app. */
import './setup';
import { describe, expect, it } from 'vitest';
import { listInvoices } from '../../services/invoiceService';
import { seedInvoices, seedTenant } from './billingListFixtures';

describe('invoice list: issue date filter', () => {
  it('includes both ends, leaves drafts without an issue date out, and combines with the status', async () => {
    const t = await seedTenant();
    await seedInvoices(t, [
      { invoiceNumber: 'A', status: 'sent', issueDate: '2026-02-28' },
      { invoiceNumber: 'B', status: 'sent', issueDate: '2026-03-01' },
      { invoiceNumber: 'C', status: 'paid', issueDate: '2026-03-15' },
      { invoiceNumber: 'D', status: 'sent', issueDate: '2026-03-31' },
      { invoiceNumber: 'E', status: 'sent', issueDate: '2026-04-01' },
      { invoiceNumber: null, status: 'draft', issueDate: null, notes: 'draft' },
    ]);
    const numbers = async (q: Record<string, string>) =>
      (await t.asPartner(() => listInvoices({ limit: 50, ...q }, t.partnerActor))).map((i) => i.invoiceNumber).sort();
    expect(await numbers({ from: '2026-03-01', to: '2026-03-31' })).toEqual(['B', 'C', 'D']);
    expect(await numbers({ from: '2026-03-31' })).toEqual(['D', 'E']);
    expect(await numbers({ to: '2026-03-01' })).toEqual(['A', 'B']);
    expect(await numbers({ from: '2026-03-01', to: '2026-03-31', status: 'paid' })).toEqual(['C']);
    expect(await numbers({})).toHaveLength(6);
  });
});
