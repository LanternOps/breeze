/** What the page makes of a draft invoice while a removal still waits for Undo: the server has the line until its DELETE. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INVOICE_DTO_FIXTURES } from '@breeze/shared/documents';

vi.mock('../../stores/auth', async (original) => ({ ...(await original<object>()), fetchWithAuth: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (toast: unknown) => showToast(toast) }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));

import InvoiceWorkspace from './InvoiceWorkspace';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import type { UndoClock } from '@/lib/undoClock';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: async () => payload, blob: async () => new Blob() }) as unknown as Response;

const line = (id: string, sortOrder: number) => ({
  id, invoiceId: 'inv-1', sourceType: 'manual', parentLineId: null, catalogItemId: null, name: `Item ${id}`,
  description: null, quantity: '1.00', unitPrice: '100.00', costBasis: null, revenueAllocation: null,
  taxable: false, customerVisible: true, lineTotal: '100.00', isUnapprovedTime: false, sortOrder, deviceCount: 0,
});
const invoice = {
  id: 'inv-1', invoiceNumber: null, orgId: 'org-1', siteId: null, status: 'draft',
  currencyCode: 'USD', issueDate: '2026-06-01', dueDate: '2026-07-01', sentAt: null,
  subtotal: '200.00', taxRate: null, taxTotal: '0.00', total: '200.00', amountPaid: '0.00', balance: '200.00',
  billToName: 'Acme', notes: '', termsAndConditions: null, sellerSnapshot: null, createdAt: '2026-06-01T00:00:00Z',
};

/** What was asked of the server, in order; its lines go with a DELETE that it accepts. */
let asked: string[];
let stored: ReturnType<typeof line>[];
/** A DELETE of a line waits here until the test answers it; null = answered at once. */
let holdDelete: Promise<Response> | null;
let refuseDraft: boolean;
const removeLine = (id: string) => { stored = stored.filter((l) => l.id !== id); };

const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const sent = (what: RegExp) => asked.filter((a) => what.test(a));
const lineDeletes = () => sent(/^DELETE .*\/lines\//);
const pdfs = () => sent(/\/pdf$/);
const undo = () => showToast.mock.calls.map(([toast]) => toast as { type: string; clock: UndoClock }).findLast((toast) => toast.type === 'undo')!;

async function openAndRemove() {
  const page = render(<InvoiceWorkspace id="inv-1" />);
  await settle();
  fireEvent.click(screen.getByTestId('invoice-line-remove-l-1'));
  await settle();
  expect(screen.queryByTestId('invoice-line-l-1')).toBeNull();
  expect(lineDeletes()).toHaveLength(0);
  return page;
}
const openPreview = async () => { fireEvent.click(screen.getByTestId('invoice-tab-preview')); await settle(); };

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(2000);
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  window.URL.createObjectURL = vi.fn(() => 'blob:x');
  window.URL.revokeObjectURL = vi.fn();
  localStorage.clear();
  window.history.replaceState(null, '', '/billing/invoices/inv-1');
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never });
  asked = [];
  stored = [line('l-1', 0), line('l-2', 1)];
  holdDelete = null;
  refuseDraft = false;
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    asked.push(`${method} ${url}`);
    if (method === 'DELETE' && url.includes('/lines/')) {
      const answer = await (holdDelete ?? json({ data: {} }));
      if (answer.ok) removeLine(url.split('/').at(-1)!);
      return answer;
    }
    if (method === 'DELETE' && refuseDraft) return json({ error: 'no' }, 500);
    if (method !== 'GET') return json({ data: {} });
    if (url === '/invoices/inv-1') {
      return json({ data: { invoice, lines: stored, stripeConnected: false } });
    }
    if (url === '/invoices/inv-1/customer-view') return json({ data: INVOICE_DTO_FIXTURES.issued });
    return json({ data: [] });
  });
});
afterEach(() => { vi.useRealTimers(); });

describe('a PDF made while a removal waits for Undo', () => {
  it.each([
    ['the header', async () => {}, 'invoice-download-pdf'],
    ['the Preview', openPreview, 'invoice-preview-download-pdf'],
  ])('from %s is fetched once the line is gone from the server', async (_where, go, button) => {
    await openAndRemove();
    await go();
    let answer!: (r: Response) => void;
    holdDelete = new Promise((resolve) => { answer = resolve; });
    fireEvent.click(screen.getByTestId(button));
    fireEvent.click(screen.getByTestId(button));
    await settle();
    expect(lineDeletes()).toEqual(['DELETE /invoices/inv-1/lines/l-1']);
    expect(pdfs()).toHaveLength(0);
    await act(async () => answer(json({ data: {} })));
    await settle();
    expect(pdfs()).toHaveLength(1);
  });

  it('waits for a DELETE that the clock had sent already', async () => {
    await openAndRemove();
    let answer!: (r: Response) => void;
    holdDelete = new Promise((resolve) => { answer = resolve; });
    await settle(21_000);
    expect(lineDeletes()).toHaveLength(1);
    fireEvent.click(screen.getByTestId('invoice-download-pdf'));
    await settle();
    expect(pdfs()).toHaveLength(0);
    await act(async () => answer(json({ data: {} })));
    await settle();
    expect(pdfs()).toHaveLength(1);
    expect(lineDeletes()).toHaveLength(1);
  });

  it('is not fetched when the removal was refused, and can be asked for again', async () => {
    await openAndRemove();
    holdDelete = Promise.resolve(json({ error: 'no' }, 500));
    fireEvent.click(screen.getByTestId('invoice-download-pdf'));
    await settle();
    expect(pdfs()).toHaveLength(0);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(screen.getByTestId('invoice-line-l-1')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('invoice-download-pdf'));
    await settle();
    expect(pdfs()).toHaveLength(1);
  });
});

describe('the Preview while a removal waits for Undo', () => {
  it('says that the line is still in the document, and leaves Undo alone', async () => {
    await openAndRemove();
    await openPreview();
    expect(screen.getByTestId('preview-removal-waiting')).toHaveTextContent('still shown in this document');
    expect(lineDeletes()).toHaveLength(0);
    expect(undo().clock.cancel()).toBe(true);
  });

  it('shows it without the line on request, and the focus stays above the document', async () => {
    await openAndRemove();
    await openPreview();
    const views = () => sent(/customer-view$/).length;
    const before = views();
    const button = screen.getByTestId('preview-show-without');
    button.focus();
    fireEvent.click(button);
    await settle(400);
    expect(lineDeletes()).toHaveLength(1);
    expect(views()).toBeGreaterThan(before);
    expect(screen.queryByTestId('preview-removal-waiting')).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
  });

  it('says nothing when nothing was removed', async () => {
    render(<InvoiceWorkspace id="inv-1" />);
    await settle();
    await openPreview();
    expect(screen.queryByTestId('preview-removal-waiting')).toBeNull();
  });
});

describe('deleting the draft while a removal waits for Undo', () => {
  const deleteDraft = async () => {
    fireEvent.click(screen.getByTestId('invoice-delete-open'));
    fireEvent.click(screen.getByTestId('invoice-delete-confirm'));
    await settle();
  };

  it('drops the removal with its message: nothing is sent for a line of a draft that is gone', async () => {
    const page = await openAndRemove();
    const taken = vi.fn();
    undo().clock.onEnd(taken);
    await deleteDraft();
    expect(sent(/^DELETE \/invoices\/inv-1$/)).toHaveLength(1);
    expect(taken).toHaveBeenCalledExactlyOnceWith(true);
    page.unmount();
    await settle(21_000);
    expect(lineDeletes()).toHaveLength(0);
  });

  it('keeps it when the draft could not be deleted', async () => {
    await openAndRemove();
    refuseDraft = true;
    await deleteDraft();
    await settle(21_000);
    expect(lineDeletes()).toHaveLength(1);
  });
});
