import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const api = vi.hoisted(() => ({ listContractCurrencyMismatches: vi.fn() }));
vi.mock('../../lib/api/contracts', async (orig) => ({ ...(await orig<typeof import('../../lib/api/contracts')>()), ...api }));

const mayReadInvoices = vi.hoisted(() => ({ current: true }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ can: (resource: string, action: string) => resource === 'invoices' && action === 'read' && mayReadInvoices.current }),
}));

import CurrencyMismatchesTab from './CurrencyMismatchesTab';

const resp = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;
const row = (id: string) => ({
  contractId: id, contractName: id, orgId: 'org-1', orgName: 'Acme', status: 'active',
  contractCurrencyCode: 'USD', orgCurrencyCode: 'EUR', nextBillingAt: '2026-09-01T00:00:00Z',
  draftMonetaryInvoiceCount: 0, blockingDraftInvoiceIds: [], orphanedBillingPeriodCount: 0,
  activeChangeEligible: true, ineligibleReason: null,
});
const page = (ids: string[], nextCursor: string | null = null) => resp({ data: { items: ids.map(row), nextCursor } });

beforeEach(() => { vi.clearAllMocks(); mayReadInvoices.current = true; });

describe('CurrencyMismatchesTab when the report could not be read', () => {
  it.each([
    ['a refusal', () => api.listContractCurrencyMismatches.mockResolvedValue(resp({}, 500))],
    ['a lost connection', () => api.listContractCurrencyMismatches.mockRejectedValue(new Error('Failed to fetch'))],
    ['an answer without a list', () => api.listContractCurrencyMismatches.mockResolvedValue(resp({ data: {} }))],
  ])('shows only the error after %s, never "no mismatches"', async (_name, fail) => {
    fail();
    render(<CurrencyMismatchesTab />);
    const error = await screen.findByTestId('currency-mismatches-error');
    // The page's own words, not the browser's.
    expect(error).toHaveTextContent('Could not load the currency mismatch report');
    expect(error).toHaveAttribute('role', 'alert');
    expect(screen.queryByTestId('currency-mismatches-empty')).toBeNull();

    api.listContractCurrencyMismatches.mockResolvedValue(page(['ct-1']));
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('currency-mismatch-row-ct-1')).toBeInTheDocument();
    expect(screen.queryByTestId('currency-mismatches-error')).toBeNull();
  });

  it('keeps the rows when a later page fails, and Retry reads that page', async () => {
    api.listContractCurrencyMismatches.mockResolvedValueOnce(page(['ct-1'], 'c2'));
    render(<CurrencyMismatchesTab />);
    await screen.findByTestId('currency-mismatch-row-ct-1');
    api.listContractCurrencyMismatches.mockResolvedValueOnce(resp({}, 500));
    fireEvent.click(screen.getByTestId('currency-mismatches-load-more'));
    const error = await screen.findByTestId('currency-mismatches-error');
    expect(screen.getByTestId('currency-mismatch-row-ct-1')).toBeInTheDocument();

    api.listContractCurrencyMismatches.mockResolvedValueOnce(page(['ct-2']));
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    await screen.findByTestId('currency-mismatch-row-ct-2');
    expect(screen.getByTestId('currency-mismatch-row-ct-1')).toBeInTheDocument();
    expect(api.listContractCurrencyMismatches).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'c2' }));
    await waitFor(() => expect(screen.queryByTestId('currency-mismatches-error')).toBeNull());
  });

  it('says that there are no mismatches after an empty answer', async () => {
    api.listContractCurrencyMismatches.mockResolvedValue(page([]));
    render(<CurrencyMismatchesTab />);
    expect(await screen.findByTestId('currency-mismatches-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('currency-mismatches-error')).toBeNull();
  });
});

it('links the contract and the organization of a row, and heads the page', async () => {
  api.listContractCurrencyMismatches.mockResolvedValue(page(['ct-1']));
  render(<CurrencyMismatchesTab />);
  const line = await screen.findByTestId('currency-mismatch-row-ct-1');
  expect(within(line).getByRole('link', { name: 'Acme' })).toHaveAttribute('href', '/organizations/org-1');
  expect(within(line).getByTestId('currency-mismatch-link-ct-1')).toHaveAttribute('href', '/contracts/ct-1');
  expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Currency mismatches');
});

describe('the draft invoices that block a change of currency', () => {
  const blocked = (invoiceIds: string[]) => api.listContractCurrencyMismatches.mockResolvedValue(resp({ data: {
    items: [{ ...row('ct-1'), draftMonetaryInvoiceCount: invoiceIds.length, blockingDraftInvoiceIds: invoiceIds, activeChangeEligible: false, ineligibleReason: 'UNISSUED_MONETARY_DRAFTS' }],
    nextCursor: null,
  } }));

  it('opens each of them', async () => {
    blocked(['inv-1', 'inv-2']);
    render(<CurrencyMismatchesTab />);
    const cell = await screen.findByTestId('currency-mismatch-eligibility-ct-1');
    expect(within(cell).getAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Draft invoice (1)', '/billing/invoices/inv-1'],
      ['Draft invoice (2)', '/billing/invoices/inv-2'],
    ]);
  });

  it('gives a person who may not read invoices the number only', async () => {
    mayReadInvoices.current = false;
    blocked(['inv-1']);
    render(<CurrencyMismatchesTab />);
    const cell = await screen.findByTestId('currency-mismatch-eligibility-ct-1');
    expect(cell).toHaveTextContent('1 draft invoice');
    expect(within(cell).queryByRole('link')).toBeNull();
  });
});
