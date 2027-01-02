import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { navigateTo } from '@/lib/navigation';
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const api = vi.hoisted(() => ({ listContractCurrencyMismatches: vi.fn() }));
vi.mock('../../lib/api/contracts', async (orig) => ({ ...(await orig<typeof import('../../lib/api/contracts')>()), ...api }));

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

beforeEach(() => { vi.clearAllMocks(); });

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

  it('an ended session goes to the sign-in page and never reads as "no mismatches"', async () => {
    api.listContractCurrencyMismatches.mockResolvedValue(resp({}, 401));
    render(<CurrencyMismatchesTab />);
    await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(screen.queryByTestId('currency-mismatches-empty')).toBeNull();
    expect(screen.queryByTestId('currency-mismatches-error')).toBeNull();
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

it('shows the day of the next billing as it is set, also west of Greenwich', async () => {
  vi.stubEnv('TZ', 'America/Denver');
  try {
    api.listContractCurrencyMismatches.mockResolvedValue(page(['ct-1']));
    render(<CurrencyMismatchesTab />);
    expect(await screen.findByTestId('currency-mismatch-row-ct-1')).toHaveTextContent('9/1/2026');
  } finally {
    vi.unstubAllEnvs();
  }
});

describe('the draft invoices that block a change of currency', () => {
  const draft = (n: number, extra: object = {}) => ({
    id: `inv-${n}`, invoiceNumber: null, issueDate: null, createdAt: '2026-08-01T12:00:00Z', total: '1250.00', currencyCode: 'USD', ...extra,
  });
  const blocked = (count: number, drafts?: object[]) => api.listContractCurrencyMismatches.mockResolvedValue(resp({ data: {
    items: [{
      ...row('ct-1'), draftMonetaryInvoiceCount: count, blockingDraftInvoiceIds: Array.from({ length: count }, (_, i) => `inv-${i + 1}`),
      ...(drafts ? { blockingDraftInvoices: drafts } : {}), activeChangeEligible: false, ineligibleReason: 'UNBILLED_MONETARY_ROWS',
    }],
    nextCursor: null,
  } }));
  const cell = () => screen.findByTestId('currency-mismatch-eligibility-ct-1');

  it('says number, date and amount of each, and links it', async () => {
    blocked(2, [draft(1, { invoiceNumber: 'INV-0042', issueDate: '2026-07-15' }), draft(2)]);
    render(<CurrencyMismatchesTab />);
    const list = within(await cell());
    expect(list.getAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['INV-0042', '/billing/invoices/inv-1'],
      ['Draft invoice', '/billing/invoices/inv-2'],
    ]);
    const lines = list.getAllByRole('listitem').map((line) => line.textContent);
    expect(lines[0]).toMatch(/INV-0042.*7\/15\/2026.*\$1,250\.00/);
    expect(lines[1]).toMatch(/Draft invoice.*Created 8\/1\/2026.*\$1,250\.00/);
    expect(await cell()).not.toHaveTextContent('more');
  });

  it('says how many it does not show', async () => {
    blocked(13, Array.from({ length: 10 }, (_, i) => draft(i + 1)));
    render(<CurrencyMismatchesTab />);
    expect(within(await cell()).getAllByRole('link')).toHaveLength(10);
    expect(await cell()).toHaveTextContent('13 draft invoices');
    expect(await cell()).toHaveTextContent('and 3 more');
  });

  it('gives a person who may not read invoices the number only', async () => {
    blocked(1);
    render(<CurrencyMismatchesTab />);
    expect(await cell()).toHaveTextContent('1 draft invoice');
    expect(within(await cell()).queryByRole('link')).toBeNull();
    expect(await cell()).not.toHaveTextContent('more');
  });
});

describe('on a phone', () => {
  it('each contract is a card that says what its row says and links the same records', async () => {
    api.listContractCurrencyMismatches.mockResolvedValue(page(['ct-1']));
    render(<CurrencyMismatchesTab />);
    const card = await screen.findByTestId('currency-mismatch-card-ct-1');
    expect(within(card).getByRole('link', { name: 'ct-1' })).toHaveAttribute('href', '/contracts/ct-1');
    expect(within(card).getByRole('link', { name: 'Acme' })).toHaveAttribute('href', '/organizations/org-1');
    expect(card).toHaveTextContent('USD → EUR');
    expect(card).toHaveTextContent('Ready to restamp');
    expect(within(card).getByTestId('currency-mismatch-card-status-ct-1')).toHaveTextContent('Active');
  });
});

describe('a report that was read in part', () => {
  const shown = () => screen.queryByTestId('currency-mismatches-shown');

  it('says how many contracts are shown and that there are more, until all are', async () => {
    api.listContractCurrencyMismatches.mockResolvedValueOnce(page(['ct-1', 'ct-2'], 'c2'));
    render(<CurrencyMismatchesTab />);
    await screen.findByTestId('currency-mismatch-row-ct-1');
    expect(shown()).toHaveTextContent('Contracts shown so far: 2. There are more.');
    api.listContractCurrencyMismatches.mockResolvedValueOnce(page(['ct-3']));
    fireEvent.click(screen.getByTestId('currency-mismatches-load-more'));
    await screen.findByTestId('currency-mismatch-row-ct-3');
    expect(shown()).toBeNull();
    expect(screen.queryByTestId('currency-mismatches-load-more')).toBeNull();
  });

  it('offers no order: the report holds more than what is on screen', async () => {
    api.listContractCurrencyMismatches.mockResolvedValueOnce(page(['ct-1'], 'c2'));
    render(<CurrencyMismatchesTab />);
    await screen.findByTestId('currency-mismatch-row-ct-1');
    expect(screen.queryByRole('button', { name: /^Sort by/ })).toBeNull();
  });

  it('draws a contract once that both pages hold', async () => {
    api.listContractCurrencyMismatches.mockResolvedValueOnce(page(['ct-1', 'ct-2'], 'c2'));
    render(<CurrencyMismatchesTab />);
    await screen.findByTestId('currency-mismatch-row-ct-1');
    api.listContractCurrencyMismatches.mockResolvedValueOnce(page(['ct-2', 'ct-3']));
    fireEvent.click(screen.getByTestId('currency-mismatches-load-more'));
    await screen.findByTestId('currency-mismatch-row-ct-3');
    expect(screen.getAllByTestId(/^currency-mismatch-row-/)).toHaveLength(3);
  });
});
