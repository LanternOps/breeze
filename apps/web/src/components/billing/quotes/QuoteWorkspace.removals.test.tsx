/** What the page makes of a quote while a removal still waits for Undo: the server has the line until its DELETE. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QUOTE_DTO_FIXTURES } from '@breeze/shared/documents';

vi.mock('../../../stores/auth', async (original) => ({ ...(await original<object>()), fetchWithAuth: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const showToast = vi.fn();
vi.mock('../../shared/Toast', () => ({ showToast: (toast: unknown) => showToast(toast) }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));

import QuoteWorkspace from './QuoteWorkspace';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import type { UndoClock } from '@/lib/undoClock';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: async () => payload, blob: async () => new Blob() }) as unknown as Response;

const line = (id: string, sortOrder: number) => ({
  id, quoteId: 'q-1', blockId: 'b-1', catalogItemId: null, name: `Item ${id}`, description: null, quantity: '1.00',
  unitPrice: '100.00', unitCost: null, taxable: false, customerVisible: true, recurrence: 'one_time', lineTotal: '100.00', sortOrder,
});
const quote = {
  id: 'q-1', quoteNumber: 'Q-2026-0001', partnerId: 'p-1', orgId: 'org-1', siteId: null, title: 'New laptops',
  status: 'draft', currencyCode: 'USD', issueDate: null, expiryDate: null, subtotal: '200.00',
  taxRate: null, taxTotal: '0.00', total: '200.00', oneTimeTotal: '200.00', monthlyRecurringTotal: '0.00',
  annualRecurringTotal: '0.00', billToName: 'Acme', introNotes: null, terms: null,
  termsAndConditions: null, sellerSnapshot: null, acceptedAt: null, declinedAt: null,
  convertedAt: null, convertedInvoiceId: null, sentAt: null, viewedAt: null,
  createdBy: null, createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z',
};

/** What was asked of the server, in order; its lines go with a DELETE that it accepts. */
let asked: string[];
let stored: ReturnType<typeof line>[];
/** A DELETE of a line waits here until the test answers it; null = answered at once. */
let holdDelete: Promise<Response> | null;
let refuseDraft: boolean;
/** The quote cannot be read from now on. */
let readsFail: boolean;
/** A line that somebody else deletes as soon as this page sends a change of it. */
let goneLine: string | null;
const removeLine = (id: string) => { stored = stored.filter((l) => l.id !== id); };

const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const sent = (what: RegExp) => asked.filter((a) => what.test(a));
const lineDeletes = () => sent(/^DELETE .*\/lines\//);
const pdfs = () => sent(/\/pdf$/);
const undo = () => showToast.mock.calls.map(([toast]) => toast as { type: string; clock: UndoClock }).findLast((toast) => toast.type === 'undo')!;

async function openAndRemove() {
  const page = render(<QuoteWorkspace id="q-1" />);
  await settle();
  fireEvent.click(screen.getByTestId('quote-line-actions-l-1'));
  fireEvent.click(screen.getByTestId('quote-line-remove-l-1'));
  await settle();
  fireEvent.click(screen.getByTestId('quote-line-remove-confirm'));
  await settle();
  expect(screen.queryByTestId('quote-line-l-1')).toBeNull();
  expect(lineDeletes()).toHaveLength(0);
  return page;
}
const openPreview = async () => { fireEvent.click(screen.getByTestId('quote-tab-preview')); await settle(); };

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(2000);
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  window.URL.createObjectURL = vi.fn(() => 'blob:x');
  window.URL.revokeObjectURL = vi.fn();
  localStorage.clear();
  window.history.replaceState(null, '', '/billing/quotes/q-1');
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never });
  asked = [];
  stored = [line('l-1', 0), line('l-2', 1)];
  holdDelete = null;
  refuseDraft = false;
  readsFail = false;
  goneLine = null;
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    asked.push(`${method} ${url}`);
    if (method === 'DELETE' && url.includes('/lines/')) {
      const answer = await (holdDelete ?? json({ data: {} }));
      if (answer.ok) removeLine(url.split('/').at(-1)!);
      return answer;
    }
    if (method === 'DELETE' && refuseDraft) return json({ error: 'no' }, 500);
    if (method === 'PATCH' && goneLine && url.includes(`/lines/${goneLine}`)) {
      removeLine(goneLine);
      return json({ error: 'Line not found', code: 'LINE_NOT_FOUND' }, 404);
    }
    if (method !== 'GET') return json({ data: {} });
    if (url === '/quotes/q-1') {
      if (readsFail) return json({ error: 'no' }, 500);
      return json({ data: { quote, blocks: [{ id: 'b-1', quoteId: 'q-1', blockType: 'line_items', sortOrder: 0, content: {} }], lines: stored } });
    }
    if (url === '/quotes/q-1/customer-view') return json({ data: QUOTE_DTO_FIXTURES.issued });
    return json({ data: [] });
  });
});
afterEach(() => { vi.useRealTimers(); });

describe('a PDF made while a removal waits for Undo', () => {
  it.each([
    ['the header', async () => {}, 'quote-download-pdf'],
    ['the Preview', openPreview, 'quote-preview-download-pdf'],
  ])('from %s is fetched once the line is gone from the server', async (_where, go, button) => {
    await openAndRemove();
    await go();
    let answer!: (r: Response) => void;
    holdDelete = new Promise((resolve) => { answer = resolve; });
    fireEvent.click(screen.getByTestId(button));
    fireEvent.click(screen.getByTestId(button));
    await settle();
    expect(lineDeletes()).toEqual(['DELETE /quotes/q-1/lines/l-1']);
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
    fireEvent.click(screen.getByTestId('quote-download-pdf'));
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
    fireEvent.click(screen.getByTestId('quote-download-pdf'));
    await settle();
    expect(pdfs()).toHaveLength(0);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(screen.getByTestId('quote-line-l-1')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('quote-download-pdf'));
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
    render(<QuoteWorkspace id="q-1" />);
    await settle();
    await openPreview();
    expect(screen.queryByTestId('preview-removal-waiting')).toBeNull();
  });
});

describe('Clone and Accept on behalf while a removal waits for Undo', () => {
  const CLONE = ['Clone', async () => {
    fireEvent.click(screen.getByTestId('quote-actions-menu'));
    fireEvent.click(screen.getByTestId('quote-clone'));
  }, 'quote-clone-confirm'] as const;
  const ACCEPT = ['Accept on behalf', async () => {
    fireEvent.click(screen.getByTestId('quote-accept-on-behalf'));
  }, 'accept-on-behalf-submit'] as const;

  it.each([CLONE, ACCEPT])('one press on %s sends the removal and opens the window when it is gone', async (_what, press, window) => {
    await openAndRemove();
    let answer!: (r: Response) => void;
    holdDelete = new Promise((resolve) => { answer = resolve; });
    await press();
    await settle();
    expect(lineDeletes()).toHaveLength(1);
    expect(screen.queryByTestId(window)).toBeNull();
    await act(async () => answer(json({ data: {} })));
    await settle(400);
    expect(screen.getByTestId(window)).toBeInTheDocument();
  });

  it.each([CLONE, ACCEPT])('%s opens nothing when the removal was refused, and says so', async (_what, press, window) => {
    await openAndRemove();
    holdDelete = Promise.resolve(json({ error: 'no' }, 500));
    await press();
    await settle(400);
    expect(screen.queryByTestId(window)).toBeNull();
    expect(showToast).toHaveBeenCalledWith({ type: 'error', message: expect.stringContaining('nothing else was done') });
  });

  it('Clone opens when the removal went through and the quote could not be read after it', async () => {
    await openAndRemove();
    readsFail = true;
    await CLONE[1]();
    await settle(400);
    expect(lineDeletes()).toHaveLength(1);
    expect(screen.getByTestId('quote-clone-confirm')).toBeEnabled();
    expect(screen.queryByTestId('quote-line-l-1')).toBeNull();
  });

  it('Accept on behalf opens nothing when the removal took the last item', async () => {
    stored = [line('l-1', 0)];
    await openAndRemove();
    await ACCEPT[1]();
    await settle(400);
    expect(screen.queryByTestId('accept-on-behalf-submit')).toBeNull();
    expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: 'Add at least one item before accepting.' });
  });
});

describe('deleting the draft while a removal waits for Undo', () => {
  const deleteDraft = async () => {
    fireEvent.click(screen.getByTestId('quote-actions-menu'));
    fireEvent.click(screen.getByTestId('quote-delete-open'));
    fireEvent.click(screen.getByTestId('quote-delete-confirm'));
    await settle();
  };

  it('drops the removal with its message: nothing is sent for a line of a draft that is gone', async () => {
    const page = await openAndRemove();
    const taken = vi.fn();
    undo().clock.onEnd(taken);
    await deleteDraft();
    expect(sent(/^DELETE \/quotes\/q-1$/)).toHaveLength(1);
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

describe('a line that somebody else deleted', () => {
  it('says so, goes, and keeps what is typed elsewhere', async () => {
    render(<QuoteWorkspace id="q-1" />);
    await settle();
    goneLine = 'l-1';
    const name = screen.getByTestId('quote-line-name-l-2');
    const qty = screen.getByTestId('quote-line-qty-l-1');
    fireEvent.change(qty, { target: { value: '5' } });
    fireEvent.blur(qty);
    fireEvent.change(name, { target: { value: 'Half a na' } });
    await settle(1000);

    expect(showToast.mock.calls.map(([toast]) => (toast as { message: string }).message)).toEqual([
      'Someone else deleted this line in the meantime.',
    ]);
    expect(screen.queryByTestId('quote-line-l-1')).toBeNull();
    expect(screen.getByTestId('quote-line-name-l-2')).toHaveValue('Half a na');

    fireEvent.change(name, { target: { value: 'Item l-2' } });
    fireEvent.blur(name);
    await settle(1000);
    expect(screen.getByTestId('quote-send')).toBeEnabled();
  });
});
