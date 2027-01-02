import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BulkIssueQuestion } from './BulkIssueQuestion';
import type { InvoiceSummary } from './invoiceTypes';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({ fetchWithAuth }));

const row = (id: string, currencyCode = 'USD') => ({ id, orgId: 'org-1', invoiceNumber: null, currencyCode, status: 'draft' }) as unknown as InvoiceSummary;
const asked = { ids: ['a', 'b', 'c'], rows: [row('a'), row('b', 'JPY'), row('c')] };
const shownRate = { lineId: 'l1', kind: 'changed', lineQuantity: '1.00', lineUnitPrice: '100.00', lineTotal: '100.00', sourceQuantity: '1.00', sourceUnitPrice: '50.00', sourceTotal: '50.00' };
const shownGone = { lineId: 'l2', kind: 'gone', lineQuantity: '2.00', lineUnitPrice: '3000.00', lineTotal: '6000.00', sourceQuantity: null, sourceUnitPrice: null, sourceTotal: null };
const rate = { ...shownRate, sourceType: 'time_entry', keepable: true, description: 'Work', workDate: null };
const gone = { ...shownGone, sourceType: 'part', keepable: false, description: 'Toner', workDate: null };
const onIssue = vi.fn();
const open = async (canTakeOver = true) => {
  render(<BulkIssueQuestion asked={asked} records={null} orgName={() => 'Acme'} canTakeOver={canTakeOver} onClose={() => {}} onIssue={onIssue} />);
  await screen.findByTestId('invoices-bulk-issue-hours');
};
const click = (id: string) => fireEvent.click(screen.getByTestId(id));

describe('BulkIssueQuestion: everything that changed since the drafts were made', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchWithAuth.mockResolvedValue({ ok: true, json: async () => ({ data: [], changes: [{ invoiceId: 'a', changes: [rate] }, { invoiceId: 'b', changes: [gone] }] }) });
  });

  it('shows both prices and what was deleted, each in the currency of its draft', async () => {
    await open();
    expect(screen.getByTestId('invoices-bulk-issue-hours-a')).toHaveTextContent('1 h ($100.00) · Price: $100.00');
    expect(screen.getByTestId('invoices-bulk-issue-hours-a')).toHaveTextContent('1 h ($50.00) · Price: $50.00');
    const b = screen.getByTestId('invoices-bulk-issue-hours-b');
    expect(b).toHaveTextContent('2 (¥6,000) · Price: ¥3,000');
    expect(b).toHaveTextContent('Deleted, or moved to another organization');
  });

  it('a draft with a deleted part cannot be kept, also not by the answer for all', async () => {
    await open();
    expect(screen.queryByTestId('invoices-bulk-issue-keep-b')).toBeNull();
    click('invoices-bulk-issue-all-keep');
    expect(screen.getByTestId('invoices-bulk-issue-keep-a')).toBeChecked();
    expect(screen.getByTestId('invoices-bulk-issue-leaveOut-b')).toBeChecked();
    click('invoices-bulk-issue-take-b');
    expect(screen.getByTestId('invoices-bulk-issue-line-l2')).toBeChecked();
    expect(screen.getByTestId('invoices-bulk-issue-line-l2')).toBeDisabled();
    click('invoices-bulk-issue-confirm');
    // The draft in which nothing differed is answered for as well: the server checks that this is still so.
    expect(onIssue).toHaveBeenCalledWith(['a', 'b', 'c'], [
      { invoiceId: 'a', take: [], keep: [], changes: { take: [], keep: [shownRate] } },
      { invoiceId: 'b', take: [], keep: [], changes: { take: [shownGone], keep: [] } },
      { invoiceId: 'c', take: [], keep: [], changes: { take: [], keep: [] } },
    ]);
  });

  it('a line whose price would go up starts without its tick, and can be ticked', async () => {
    const discounted = { ...rate, lineId: 'l3', lineUnitPrice: '80.00', lineTotal: '80.00', sourceUnitPrice: '100.00', sourceTotal: '100.00' };
    fetchWithAuth.mockResolvedValue({ ok: true, json: async () => ({ data: [], changes: [{ invoiceId: 'a', changes: [rate, discounted] }] }) });
    await open();
    click('invoices-bulk-issue-take-a');
    expect(screen.getByTestId('invoices-bulk-issue-line-l1')).toBeChecked();
    expect(screen.getByTestId('invoices-bulk-issue-line-l3')).not.toBeChecked();
    click('invoices-bulk-issue-confirm');
    expect(onIssue.mock.calls[0]![1][0].changes).toEqual({ take: [shownRate], keep: [expect.objectContaining({ lineId: 'l3', lineUnitPrice: '80.00' })] });
    click('invoices-bulk-issue-line-l3');
    expect(screen.getByTestId('invoices-bulk-issue-line-l3')).toBeChecked();
  });

  it('someone who may not edit can only leave that draft out, and is told why', async () => {
    await open(false);
    const b = screen.getByTestId('invoices-bulk-issue-hours-b');
    expect(within(b).getAllByRole('radio')).toHaveLength(1);
    expect(b).toHaveTextContent('Someone who may edit invoices');
    click('invoices-bulk-issue-confirm');
    expect(onIssue).toHaveBeenCalledWith(['c'], [expect.objectContaining({ invoiceId: 'c' })]);
  });

  it('an API that names hours only gets the answer that it knows', async () => {
    fetchWithAuth.mockResolvedValue({ ok: true, json: async () => ({ data: [{ invoiceId: 'a', lines: [
      { lineId: 'l1', description: 'Work', workDate: null, lineQuantity: '1.00', lineTotal: '100.00', entryQuantity: '2.00', entryTotal: '200.00' }] }] }) });
    await open();
    expect(screen.getByTestId('invoices-bulk-issue-hours-a')).not.toHaveTextContent('Price');
    click('invoices-bulk-issue-keep-a');
    click('invoices-bulk-issue-confirm');
    await waitFor(() => expect(onIssue).toHaveBeenCalledWith(['a', 'b', 'c'], [
      { invoiceId: 'a', take: [], keep: [{ lineId: 'l1', lineQuantity: '1.00', lineTotal: '100.00', entryQuantity: '2.00', entryTotal: '200.00' }] },
    ]));
  });
});
