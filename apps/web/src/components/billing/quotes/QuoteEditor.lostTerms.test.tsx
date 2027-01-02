import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import QuoteWorkspace from './QuoteWorkspace';
import { fetchWithAuth } from '../../../stores/auth';
import { showToast } from '../../shared/Toast';

vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext: vi.fn() }) }));
vi.mock('../../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: { resource: string; action: string }[] } }) => unknown) =>
      selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('../../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: { organizations: { id: string; name: string }[] }) => unknown) => selector({ organizations: [] }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;
const lost = () => { throw new TypeError('network'); };

let held: string;
let read: () => Promise<Response>;
let write: (terms: string) => Promise<Response> | Response;
const quote = () => ({
  quote: {
    id: 'q-1', quoteNumber: 'Q-1', partnerId: 'p-1', orgId: 'org-1', siteId: null,
    status: 'draft', currencyCode: 'USD', issueDate: null, expiryDate: null, subtotal: '0.00',
    taxRate: null, taxTotal: '0.00', total: '0.00', oneTimeTotal: '0.00', monthlyRecurringTotal: '0.00',
    annualRecurringTotal: '0.00', billToName: 'Acme', introNotes: null, terms: null,
    termsAndConditions: held, sellerSnapshot: null, acceptedAt: null, declinedAt: null,
    convertedAt: null, convertedInvoiceId: null, sentAt: null, viewedAt: null,
    createdBy: null, createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z',
  },
  blocks: [], lines: [], recipients: [],
});
const readable = () => { read = async () => json({ data: quote() }); };
const save = () => (terms: string) => { held = terms; return json({ data: {} }); };

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  held = 'Net 10';
  readable();
  write = save();
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') return write((JSON.parse(String(init.body)) as { termsAndConditions: string }).termsAndConditions);
    if (url === '/quotes/q-1') return read();
    return json({ data: [] });
  });
});

const field = () => screen.getByTestId('quote-terms');
const card = () => within(field().parentElement!);
const patches = () => fetchMock.mock.calls.filter(([, i]) => i?.method === 'PATCH').length;
const REPLACES = 'Someone else changed the terms meanwhile. Saving replaces their text.';
const replaces = () => screen.queryByTestId('quote-terms-replace');
const messages = () => vi.mocked(showToast).mock.calls.map(([x]) => x.message);
const type = async (text = 'Net 30') => {
  render(<QuoteWorkspace id="q-1" />);
  fireEvent.change(await screen.findByTestId('quote-terms'), { target: { value: text } });
  fireEvent.blur(field());
  await act(async () => {});
};

/** Any other edit that is saved makes the page read the quote again. */
const readByAnotherEdit = async (footer: string) => {
  const reads = () => fetchMock.mock.calls.filter(([u, i]) => u === '/quotes/q-1' && !i?.method).length;
  const before = reads();
  write = () => json({ data: {} });
  fireEvent.change(screen.getByTestId('quote-footer'), { target: { value: footer } });
  fireEvent.blur(screen.getByTestId('quote-footer'));
  await waitFor(() => expect(reads()).toBeGreaterThan(before));
  await act(async () => { await new Promise((r) => { setTimeout(r, 20); }); });
};

describe('terms of a quote whose save has no answer', () => {
  it.each([['no answer', lost], ['a gateway answer', () => json(null, 504)]])('lost after the server (%s): they are saved, and it says so', async (_n, answer) => {
    write = (terms) => { held = terms; return answer(); };
    await type();
    await waitFor(() => expect(screen.getByTestId('quote-terms-saved')).toHaveTextContent('Saved'));
    expect(card().queryByText('Unsaved')).toBeNull();
    expect(field()).toHaveValue('Net 30');
    expect(messages()).toEqual([]);
    fireEvent.blur(field());
    await act(async () => {});
    expect(patches()).toBe(1);
  });

  it('lost before the server: says that they are not saved, keeps the text, and leaving the field again saves it', async () => {
    write = lost;
    await type();
    await waitFor(() => expect(messages()).toEqual([expect.stringContaining('the terms are not saved')]));
    expect(field()).toHaveValue('Net 30');
    expect(card().getByText('Unsaved')).toBeInTheDocument();
    expect(replaces()).toBeNull();
    write = save();
    fireEvent.blur(field());
    await waitFor(() => expect(screen.getByTestId('quote-terms-saved')).toHaveTextContent('Saved'));
    expect(held).toBe('Net 30');
    expect(patches()).toBe(2);
  });

  it.each([
    ['they are saved', true, true], ['they are not saved', false, false],
  ])('unreadable too: not known, and the read after "online" says that %s', async (_n, arrived, saved) => {
    write = (terms) => { if (arrived) held = terms; read = async () => lost(); return lost(); };
    await type();
    await waitFor(() => expect(messages()).toEqual([expect.stringContaining('not known whether the terms were saved')]));
    expect(await screen.findByTestId('quote-stale')).not.toHaveTextContent('went through');
    expect(field()).toHaveValue('Net 30');
    readable();
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(screen.queryByTestId('quote-stale')).toBeNull());
    expect(field()).toHaveValue('Net 30');
    expect(card().queryByText('Unsaved') === null).toBe(saved);
    expect(messages().slice(1)).toEqual(saved ? [] : [expect.stringContaining('the terms are not saved')]);
    expect(patches()).toBe(1);
  });

  it('keeps what was typed after the lost save when the read comes', async () => {
    write = (terms) => { held = terms; read = async () => lost(); return lost(); };
    await type();
    await screen.findByTestId('quote-stale');
    fireEvent.change(field(), { target: { value: 'Net 30, no discount' } });
    readable();
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(screen.queryByTestId('quote-stale')).toBeNull());
    expect(field()).toHaveValue('Net 30, no discount');
    expect(card().getByText('Unsaved')).toBeInTheDocument();
  });

  it('keeps the typed text when the read brings the terms of someone else', async () => {
    write = () => { read = async () => lost(); return lost(); };
    await type();
    await screen.findByTestId('quote-stale');
    fireEvent.change(field(), { target: { value: 'Net 30, no discount' } });
    held = 'Net 60';
    readable();
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(messages()).toHaveLength(2));
    expect(field()).toHaveValue('Net 30, no discount');
    expect(replaces()).toHaveTextContent(REPLACES);
    expect(field()).toHaveAccessibleDescription(REPLACES);
    expect(card().getByText('Unsaved')).toBeInTheDocument();
  });

  it('terms of someone else are stored: the typed text stays through the reads that follow, and is saved when the field is left', async () => {
    write = () => { held = 'Net 60'; return lost(); };
    await type();
    await waitFor(() => expect(messages()).toEqual([expect.stringContaining('the terms are not saved')]));
    expect(replaces()).toHaveTextContent(REPLACES);
    fireEvent.change(field(), { target: { value: 'Net 30, no discount' } });
    for (let read_ = 0; read_ < 2; read_ += 1) {
      await readByAnotherEdit(`Footer ${read_}`);
      expect(field()).toHaveValue('Net 30, no discount');
    }
    expect(card().getByText('Unsaved')).toBeInTheDocument();
    expect(messages()).toHaveLength(1);
    expect(replaces()).toHaveTextContent(REPLACES);
    write = save();
    fireEvent.blur(field());
    await waitFor(() => expect(screen.getByTestId('quote-terms-saved')).toHaveTextContent('Saved'));
    expect(held).toBe('Net 30, no discount');
    expect(replaces()).toBeNull();
  });

  it('a second save is lost too: it still says that saving replaces their text', async () => {
    write = () => { held = 'Net 60'; return lost(); };
    await type();
    await waitFor(() => expect(replaces()).toHaveTextContent(REPLACES));
    await readByAnotherEdit('Footer');
    write = lost;
    fireEvent.blur(field());
    await waitFor(() => expect(messages()).toHaveLength(2));
    await act(async () => { await new Promise((r) => { setTimeout(r, 30); }); });
    expect(replaces()).toHaveTextContent(REPLACES);
  });

  it('the lost save arrives late, after more was typed: the newer text stays', async () => {
    write = lost;
    await type();
    await waitFor(() => expect(messages()).toHaveLength(1));
    fireEvent.change(field(), { target: { value: 'Net 30, no discount' } });
    await act(async () => { await new Promise((r) => { setTimeout(r, 30); }); });
    held = 'Net 30';
    await readByAnotherEdit('Footer');
    expect(field()).toHaveValue('Net 30, no discount');
    expect(card().getByText('Unsaved')).toBeInTheDocument();
  });

  it('a refusal: one message with the reason, and the text stays', async () => {
    write = () => json({ error: 'This quote is not a draft' }, 409);
    await type();
    await waitFor(() => expect(messages()).toHaveLength(1));
    expect(messages()[0]).not.toMatch(/No answer/);
    expect(field()).toHaveValue('Net 30');
    expect(card().getByText('Unsaved')).toBeInTheDocument();
  });

  it('a slow answer: leaving the field again saves nothing twice', async () => {
    let answer!: (r: Response) => void;
    write = (terms) => new Promise<Response>((r) => { answer = (x) => { held = terms; r(x); }; });
    await type();
    fireEvent.blur(field());
    await act(async () => {});
    expect(patches()).toBe(1);
    await act(async () => answer(json({ data: {} })));
    await waitFor(() => expect(screen.getByTestId('quote-terms-saved')).toHaveTextContent('Saved'));
  });
});
