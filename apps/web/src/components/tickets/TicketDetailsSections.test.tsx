import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const fetchWithAuth = vi.fn();
const rights = vi.hoisted(() => ({ may: (_permission: string): boolean => true, scope: null as string | null }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: (r: string, a: string) => rights.may(`${r}:${a}`) }) }));
vi.mock('../../lib/partnerOnlyFeatures', () => ({ useIsOrganizationScope: () => rights.scope === 'organization' }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel({ tokens: null }), { getState: () => ({ tokens: null }) }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
// Has its own reads and its own suite.
vi.mock('./TicketApprovalRail', () => ({ default: () => null }));
const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...a: unknown[]) => navigateTo(...a) }));

import TicketDetailsSections from './TicketDetailsSections';
import type { TicketDetail } from './ticketConfig';

type Answer = () => Response | Promise<Response>;
const ok = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ data }) }) as Response;
const failed = (status: number, body: unknown = { error: 'x' }) => ({ ok: false, status, json: async () => body }) as Response;
const summary = {
  time: { totalMinutes: 90, billableMinutes: 60, billableAmounts: [{ currencyCode: 'EUR', amount: '150.00' }] },
  parts: { partsCount: 1, billableTotals: [] },
};
const part = { id: 'p-1', description: 'SSD', quantity: '1', unitPrice: '10', costBasis: null, isBillable: true, catalogItemId: null, currencyCode: 'EUR' };

/** GET answers by path after the ticket id; everything else is an empty list. */
let answers: Record<string, Answer>;
let invoiceAnswer: Answer;
const invoiceCalls = () => fetchWithAuth.mock.calls.filter(([u, init]) => String(u).includes('/invoice') && init?.method === 'POST');
const invoiceButton = () => screen.getByTestId('ticket-workbench-create-invoice');

beforeEach(() => {
  rights.may = () => true;
  rights.scope = null;
  navigateTo.mockReset();
  answers = {
    'tk-1/billing-summary': () => ok(summary),
    'tk-1/parts': () => ok([part]),
  };
  invoiceAnswer = () => ok({ invoice: { id: 'inv-1' }, blockedByCurrency: [], missingRate: [] });
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return invoiceAnswer();
    return (answers[url.replace(/^\/tickets\//, '').split('?')[0]] ?? (() => ok([])))();
  });
});

const ui = (id: string, merged = false) => (
  <TicketDetailsSections
    ticket={{ id, orgId: 'o-1', ticketType: 'incident', tags: [], createdAt: '2026-06-01T00:00:00Z' } as unknown as TicketDetail}
    merged={merged}
    canEdit
    canWrite
    categories={[]}
    onTypeChange={() => {}}
    onCategoryChange={() => {}}
    onFieldSave={() => {}}
  />
);

describe('Create invoice and the billing read', () => {
  it('offers the invoice once the totals were read', async () => {
    render(ui('tk-1'));
    await waitFor(() => expect(invoiceButton()).toBeEnabled());
    expect(invoiceButton()).not.toHaveAttribute('title');
    fireEvent.click(invoiceButton());
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/invoices/inv-1'));
  });

  it.each([
    ['a 500', () => failed(500), /could not be loaded/],
    ['a network failure', () => Promise.reject(new TypeError('Failed to fetch')), /could not be loaded/],
    ['no answer yet', () => new Promise<Response>(() => {}), /still loading/],
  ])('does not offer it after %s, and the title says why', async (_name, answer, reason) => {
    answers['tk-1/billing-summary'] = answer as Answer;
    render(ui('tk-1'));
    await screen.findByTestId('ticket-part-p-1');
    await act(async () => {});
    fireEvent.click(invoiceButton());
    await act(async () => {});
    expect(invoiceCalls()).toEqual([]);
    expect(invoiceButton()).toBeDisabled();
    expect(invoiceButton()).toHaveAttribute('title', expect.stringMatching(reason));
  });

  // Creating an invoice needs no right to read time; the server prices it.
  it('keeps offering it to someone who may not read time entries (403)', async () => {
    answers['tk-1/billing-summary'] = () => failed(403);
    answers['tk-1/time-entries'] = () => failed(403);
    render(ui('tk-1'));
    await screen.findByTestId('ticket-billing-no-access');
    await waitFor(() => expect(invoiceButton()).toBeEnabled());
    expect(invoiceButton()).not.toHaveAttribute('title');
    fireEvent.click(invoiceButton());
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/invoices/inv-1'));
  });

  it('a refusal on one ticket does not offer it on the next one before that is answered', async () => {
    answers['tk-1/billing-summary'] = () => failed(403);
    answers['tk-2/billing-summary'] = () => new Promise<Response>(() => {});
    const { rerender } = render(ui('tk-1'));
    await waitFor(() => expect(invoiceButton()).toBeEnabled());
    rerender(ui('tk-2'));
    expect(invoiceButton()).toBeDisabled();
  });

  it('Retry that succeeds offers it again', async () => {
    answers['tk-1/billing-summary'] = () => failed(500);
    render(ui('tk-1'));
    fireEvent.click(await screen.findByTestId('ticket-billing-retry').then((b) => {
      answers['tk-1/billing-summary'] = () => ok(summary);
      return b;
    }));
    await waitFor(() => expect(invoiceButton()).toBeEnabled());
  });

  it('a ticket switch takes away the offer and the amounts that belong to the earlier ticket', async () => {
    invoiceAnswer = () => failed(409, {
      error: 'x', code: 'ALL_BLOCKED_BY_CURRENCY',
      details: { blockedByCurrency: [{ currencyCode: 'EUR', count: 2, amount: '250.00' }] },
    });
    answers['tk-2/billing-summary'] = () => failed(500);
    const { rerender } = render(ui('tk-1'));
    await waitFor(() => expect(invoiceButton()).toBeEnabled());
    fireEvent.click(invoiceButton());
    await screen.findByTestId('ticket-assemble-in-EUR');
    rerender(ui('tk-2'));
    expect(screen.queryByTestId('ticket-assemble-in-EUR')).toBeNull();
    expect(invoiceButton()).toBeDisabled();
  });
});

it('the section summaries drop the facts of the earlier ticket when the new reads fail', async () => {
  answers['tk-2/billing-summary'] = () => failed(500);
  answers['tk-2/parts'] = () => failed(500);
  const { rerender } = render(ui('tk-1'));
  await waitFor(() => expect(screen.getByTestId('ticket-details-parts-summary')).toHaveTextContent('1 part'));
  await waitFor(() => expect(screen.getByTestId('ticket-details-billing-summary')).toHaveTextContent('1h 30m'));
  rerender(ui('tk-2'));
  await screen.findByTestId('ticket-parts-error');
  await screen.findByTestId('ticket-billing-error');
  expect(screen.getByTestId('ticket-details-parts-summary')).toHaveTextContent(/^Parts$/);
  expect(screen.getByTestId('ticket-details-billing-summary')).toHaveTextContent(/^Time & Billing$/);
});

describe('the drafts and invoices of a ticket', () => {
  const invoice = { id: 'inv-7', invoiceNumber: 'INV-2026-0007', status: 'paid', sentAt: null, createdAt: '2026-04-30T12:00:00Z', issueDate: '2026-05-01' };
  const reads = () => fetchWithAuth.mock.calls.filter(([u]) => String(u).endsWith('/invoices'));
  beforeEach(() => { answers['tk-1/invoices'] = () => ok([invoice]); });

  it.each([
    ['a person who may read invoices and make none', false, (permission: string) => permission !== 'invoices:write'],
    ['a merged ticket', true, () => true],
  ])('are listed for %s, without "Create invoice"', async (_name, merged, may) => {
    rights.may = may;
    render(ui('tk-1', merged));
    expect(await screen.findByTestId('ticket-invoice-link-inv-7')).toHaveAttribute('href', '/billing/invoices/inv-7');
    expect(screen.queryByTestId('ticket-workbench-create-invoice')).toBeNull();
    expect(reads()).toHaveLength(1);
  });

  it('are listed once where "Create invoice" lists them already', async () => {
    render(ui('tk-1'));
    expect(await screen.findAllByTestId('ticket-invoice-link-inv-7')).toHaveLength(1);
    expect(reads()).toHaveLength(1);
  });

  it.each([
    ['who may not read invoices', () => { rights.may = (permission) => !permission.startsWith('invoices:'); }],
    ['of an organization, whom the route refuses', () => { rights.may = (permission) => permission !== 'invoices:write'; rights.scope = 'organization'; }],
  ])('are not asked for by a person %s', async (_name, who) => {
    who();
    render(ui('tk-1'));
    await act(async () => {});
    expect(reads()).toEqual([]);
    expect(screen.queryByTestId('ticket-invoices')).toBeNull();
  });
});
