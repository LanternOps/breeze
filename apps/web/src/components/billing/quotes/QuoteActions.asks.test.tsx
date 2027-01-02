import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pageAsks } from '@/lib/__tests__/windowAsks';

import QuoteActions from './QuoteActions';
import type { QuoteDetail } from './quoteTypes';
import { fetchWithAuth } from '../../../stores/auth';
import { navigateTo } from '@/lib/navigation';

vi.mock('../../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock('../../../stores/orgStore', () => ({ useOrgStore: (sel: (s: { organizations: unknown[] }) => unknown) => sel({ organizations: [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Globex' }] }) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(() => null, { getState: () => ({ tokens: null }) }),
}));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));

const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
const draft = {
  quote: {
    id: 'q-1', quoteNumber: 'Q-1', title: 'Firewall', partnerId: 'p-1', orgId: 'org-1', siteId: null, status: 'draft',
    currencyCode: 'USD', issueDate: null, expiryDate: null, subtotal: '100.00', taxRate: null, taxTotal: '0.00', total: '100.00',
    oneTimeTotal: '100.00', monthlyRecurringTotal: '0.00', annualRecurringTotal: '0.00', dueOnAcceptanceTotal: '100.00',
    billToName: 'Acme', introNotes: null, terms: null, termsAndConditions: null, sellerSnapshot: null, acceptedAt: null,
    declinedAt: null, convertedAt: null, convertedInvoiceId: null, sentAt: null, viewedAt: null, createdBy: null,
    createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z',
  },
  blocks: [{ id: 'b-1', quoteId: 'q-1', orgId: 'org-1', blockType: 'line_items', content: {}, sortOrder: 0, createdAt: '' }],
  lines: [{
    id: 'l-1', quoteId: 'q-1', blockId: 'b-1', orgId: 'org-1', sourceType: 'manual', catalogItemId: null, parentLineId: null,
    unitCost: null, sku: null, partNumber: 'P-1', name: 'Support', description: null, quantity: '1.00', unitPrice: '100.00',
    taxable: false, customerVisible: true, lineTotal: '100.00', recurrence: 'one_time', termMonths: null,
    billingFrequency: null, sortOrder: 0, createdAt: '',
  }],
} as unknown as QuoteDetail;

let post: () => Promise<Response> | Response;
beforeEach(() => {
  vi.clearAllMocks();
  post = () => json({ data: { id: 'q-2' } });
  vi.mocked(fetchWithAuth).mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return post();
    if (url.startsWith('/orgs/organizations/')) return json({ billingContact: { email: 'ap@example.com' } });
    return json({ data: {} });
  });
  render(<QuoteActions detail={draft} variant="header" />);
});

const asks = () => screen.queryByTestId('settings-discard-dialog') !== null;
const dialogOf = (testId: string) => screen.getByTestId(testId).closest('[role="dialog"]') as HTMLElement;
const escape = (testId: string) => fireEvent.keyDown(dialogOf(testId), { key: 'Escape' });
const cancel = (testId: string) => fireEvent.click(Array.from(dialogOf(testId).querySelectorAll('button')).find((b) => b.textContent === 'Cancel')!);
const set = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });

const openSend = async () => {
  fireEvent.click(screen.getByTestId('quote-send'));
  await waitFor(() => expect(screen.getByTestId('quote-send-to')).toHaveValue('ap@example.com'));
};
const openClone = () => {
  fireEvent.click(screen.getByTestId('quote-actions-menu'));
  fireEvent.click(screen.getByTestId('quote-clone'));
};

describe('the e-mail of a quote', () => {
  it('closes freely with only what it filled in itself', async () => {
    await openSend();
    expect(pageAsks()).toBe(false);
    escape('quote-send-to');
    expect(asks()).toBe(false);
    expect(screen.queryByTestId('quote-send-to')).toBeNull();
  });

  it.each([['quote-send-to', 'other@example.com'], ['quote-send-subject', 'Our offer'], ['quote-send-message', 'As discussed']])('asks for a typed %s, and keeps it', async (field, value) => {
    await openSend();
    set(field, value);
    for (const leave of [escape, cancel]) {
      leave('quote-send-to');
      expect(asks()).toBe(true);
      fireEvent.keyDown(screen.getByTestId('settings-discard-dialog'), { key: 'Escape' });
      await waitFor(() => expect(asks()).toBe(false));
      expect(screen.getByTestId(field)).toHaveValue(value);
    }
    expect(pageAsks()).toBe(true);
    escape('quote-send-to');
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByTestId('quote-send-to')).toBeNull());
    expect(pageAsks()).toBe(false);
  });

  it('stays while it is sent, keeps the text after a refusal, and asks nothing once sent', async () => {
    let answer!: (r: Response) => void;
    post = () => new Promise<Response>((r) => { answer = r; });
    await openSend();
    set('quote-send-message', 'As discussed');
    fireEvent.click(screen.getByTestId('quote-send-confirm'));
    await act(async () => {});
    escape('quote-send-to');
    expect(asks()).toBe(false);
    expect(screen.getByTestId('quote-send-message')).toBeInTheDocument();
    await act(async () => answer(json({ error: 'no' }, 409)));
    expect(screen.getByTestId('quote-send-message')).toHaveValue('As discussed');
    escape('quote-send-to');
    expect(asks()).toBe(true);
    fireEvent.keyDown(screen.getByTestId('settings-discard-dialog'), { key: 'Escape' });
    post = () => json({ data: {} });
    fireEvent.click(screen.getByTestId('quote-send-confirm'));
    await waitFor(() => expect(screen.queryByTestId('quote-send-to')).toBeNull());
    expect(pageAsks()).toBe(false);
  });
});

describe('a copy of a quote', () => {
  it('closes freely with the title it filled in itself', () => {
    openClone();
    expect(pageAsks()).toBe(false);
    cancel('quote-clone-title');
    expect(asks()).toBe(false);
    expect(screen.queryByTestId('quote-clone-title')).toBeNull();
  });

  it('asks for a typed title, stays while it is made, keeps it after a refusal, and leaves without a question once made', async () => {
    openClone();
    set('quote-clone-title', 'Firewall, second site');
    escape('quote-clone-title');
    expect(asks()).toBe(true);
    fireEvent.keyDown(screen.getByTestId('settings-discard-dialog'), { key: 'Escape' });

    let answer!: (r: Response) => void;
    post = () => new Promise<Response>((r) => { answer = r; });
    fireEvent.click(screen.getByTestId('quote-clone-confirm'));
    await act(async () => {});
    escape('quote-clone-title');
    expect(asks()).toBe(false);
    await act(async () => answer(json({ error: 'no' }, 409)));
    expect(screen.getByTestId('quote-clone-title')).toHaveValue('Firewall, second site');

    let askedOnLeaving: boolean | null = null;
    vi.mocked(navigateTo).mockImplementation(async () => { askedOnLeaving = pageAsks(); return 'soft'; });
    post = () => json({ data: { id: 'q-2' } });
    fireEvent.click(screen.getByTestId('quote-clone-confirm'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/quotes/q-2'));
    expect(askedOnLeaving).toBe(false);
  });
});
