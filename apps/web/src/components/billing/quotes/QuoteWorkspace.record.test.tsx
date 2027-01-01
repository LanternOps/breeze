/**
 * What the quote's page promises whatever draws its frame: what it reads, which
 * actions it offers to whom, what each asks first, and its addresses.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../stores/auth', async (original) => ({ ...(await original<object>()), fetchWithAuth: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));

import QuoteWorkspace from './QuoteWorkspace';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;

const line = {
  id: 'ql-1', quoteId: 'q-1', blockId: 'b-1', catalogItemId: null, name: 'Consulting', description: 'Consulting', quantity: '1.00',
  unitPrice: '100.00', unitCost: null, taxable: false, customerVisible: true, recurrence: 'one_time', lineTotal: '100.00', sortOrder: 0,
};
const quote = (status: string, over: Record<string, unknown> = {}, rest: Record<string, unknown> = {}) => ({
  quote: {
    id: 'q-1', quoteNumber: 'Q-2026-0001', partnerId: 'p-1', orgId: 'org-1', siteId: null, title: 'New laptops',
    status, currencyCode: 'USD', issueDate: null, expiryDate: null, subtotal: '100.00',
    taxRate: null, taxTotal: '0.00', total: '100.00', oneTimeTotal: '100.00', monthlyRecurringTotal: '0.00',
    annualRecurringTotal: '0.00', billToName: 'Acme', introNotes: null, terms: null,
    termsAndConditions: null, sellerSnapshot: null, acceptedAt: null, declinedAt: null,
    convertedAt: null, convertedInvoiceId: null, sentAt: status === 'draft' ? null : '2026-06-01T00:00:00Z', viewedAt: null,
    createdBy: null, createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z', ...over,
  },
  blocks: [{ id: 'b-1', quoteId: 'q-1', blockType: 'line_items', sortOrder: 0, content: {} }],
  lines: [line],
  ...rest,
});

const grant = (...permissions: string[]) =>
  useAuthStore.setState({
    user: { id: 'u1', permissions: permissions.map((p) => ({ resource: p.split(':')[0]!, action: p.split(':')[1]! })) } as never,
  });

/** Every request but the reads, as `METHOD path`. */
const changes = () =>
  fetchMock.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET').map(([url, init]) => `${init!.method} ${url}`);

function open(detail: ReturnType<typeof quote>, hash = '') {
  window.history.replaceState(null, '', `/billing/quotes/q-1${hash}`);
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/quotes/q-1') return json({ data: detail });
    if (url.startsWith('/catalog')) return json({ data: [] });
    return json({ data: {} });
  });
  return render(<QuoteWorkspace id="q-1" />);
}

const ACTIONS = [
  'quote-send', 'quote-accept-on-behalf', 'quote-decline-on-behalf', 'quote-resend', 'quote-copy-share-link',
  'quote-revise', 'quote-clone', 'quote-download-pdf', 'quote-delete-open',
];
/** The actions in front, and those of the quote's own menu. */
const offered = () => {
  const menu = screen.queryByTestId('quote-actions-menu');
  if (menu) fireEvent.click(menu);
  return ACTIONS.filter((id) => screen.queryByTestId(id));
};

beforeEach(() => {
  vi.clearAllMocks();
  // jsdom measures every width as 0, and the tab strip would fold its tabs away.
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(2000);
  localStorage.clear();
  grant('*:*');
});

describe('the actions of a quote', () => {
  it.each<[string, string[], string[]]>([
    ['draft', ['*:*'], ['quote-send', 'quote-accept-on-behalf', 'quote-clone', 'quote-download-pdf', 'quote-delete-open']],
    ['draft', ['quotes:read', 'quotes:send'], ['quote-send', 'quote-download-pdf']],
    ['draft', ['quotes:read', 'quotes:write'], ['quote-clone', 'quote-download-pdf', 'quote-delete-open']],
    ['draft', ['quotes:read', 'quotes:accept'], ['quote-accept-on-behalf', 'quote-download-pdf']],
    ['draft', ['quotes:read'], ['quote-download-pdf']],
    ['sent', ['*:*'], ['quote-accept-on-behalf', 'quote-decline-on-behalf', 'quote-resend', 'quote-copy-share-link', 'quote-revise', 'quote-clone', 'quote-download-pdf']],
    ['sent', ['quotes:read', 'quotes:send'], ['quote-resend', 'quote-copy-share-link', 'quote-download-pdf']],
    ['sent', ['quotes:read', 'quotes:accept'], ['quote-accept-on-behalf', 'quote-decline-on-behalf', 'quote-download-pdf']],
    ['accepted', ['quotes:read', 'quotes:write', 'quotes:accept'], ['quote-clone', 'quote-download-pdf']],
    ['declined', ['quotes:read', 'quotes:write'], ['quote-revise', 'quote-clone', 'quote-download-pdf']],
  ])('on a %s one for %j are %j', async (status, permissions, expected) => {
    grant(...permissions);
    open(quote(status));
    await screen.findByTestId('quote-workspace-status');
    expect(offered()).toEqual(expected);
  });

  it.each(['preview', 'detail'])('are there on the %s tab too', async (tab) => {
    open(quote('draft'), `#${tab}`);
    await screen.findByTestId('quote-workspace-status');
    expect(offered()).toContain('quote-send');
  });

  it('Delete asks first and then sends one request', async () => {
    open(quote('draft'));
    await screen.findByTestId('quote-workspace-status');
    offered();
    fireEvent.click(screen.getByTestId('quote-delete-open'));
    await screen.findByTestId('quote-delete-confirm');
    expect(changes()).toEqual([]);
    fireEvent.click(screen.getByTestId('quote-delete-confirm'));
    await waitFor(() => expect(changes()).toEqual(['DELETE /quotes/q-1']));
  });

  it('Send opens the message and sends nothing yet', async () => {
    open(quote('draft'));
    fireEvent.click(await screen.findByTestId('quote-send'));
    expect(await screen.findByTestId('quote-send-confirm')).toBeInTheDocument();
    expect(changes()).toEqual([]);
  });
});

describe('the addresses of a quote', () => {
  it.each([
    ['draft', '', 'editor'],
    ['draft', '#preview', 'preview'],
    ['draft', '#detail', 'detail'],
    ['draft', '#edit', 'editor'],
    ['sent', '', 'detail'],
    ['sent', '#editor', 'detail'],
    ['sent', '#preview', 'preview'],
  ])('a %s one at "%s" opens on %s, and the address stays', async (status, hash, tab) => {
    open(quote(status), hash);
    expect(await screen.findByTestId(`quote-tab-${tab}`)).toHaveAttribute('aria-selected', 'true');
    expect(window.location.hash).toBe(hash);
  });

  it('a tab is a step that Back takes back', async () => {
    open(quote('draft'));
    const steps = window.history.length;
    fireEvent.click(await screen.findByTestId('quote-tab-preview'));
    expect(window.location.hash).toBe('#preview');
    expect(window.history.length).toBe(steps + 1);
    window.history.back();
    await waitFor(() => expect(screen.getByTestId('quote-tab-editor')).toHaveAttribute('aria-selected', 'true'));
  });
});

describe('what a quote shows around its document', () => {
  it('a draft: its title as a field and its customer as a choice, and both keep what was typed on another tab', async () => {
    open(quote('draft'));
    const title = await screen.findByTestId('quote-title');
    expect(title).toHaveValue('New laptops');
    expect(screen.getByRole('heading', { level: 1, name: 'New laptops' })).toBeInTheDocument();
    expect(screen.getByTestId('quote-header-customer')).toBeInTheDocument();
    fireEvent.change(title, { target: { value: 'Typed' } });
    fireEvent.click(screen.getByTestId('quote-tab-preview'));
    expect(screen.getByTestId('quote-title')).toHaveValue('Typed');
  });

  it('a draft keeps its editor mounted, hidden, while another tab is open', async () => {
    open(quote('draft'));
    const editor = await screen.findByTestId('quote-editor');
    fireEvent.click(screen.getByTestId('quote-tab-preview'));
    expect(screen.getByTestId('quote-editor')).toBe(editor);
    expect(editor.closest('.hidden, [hidden]')).not.toBeNull();
    fireEvent.click(screen.getByTestId('quote-tab-editor'));
    expect(screen.getByTestId('quote-editor')).toBe(editor);
  });

  it('a sent one: its title as the heading, no field and no choice of customer', async () => {
    open(quote('sent'));
    expect(await screen.findByTestId('quote-workspace-title')).toHaveTextContent('New laptops');
    expect(screen.queryByTestId('quote-title')).toBeNull();
    expect(screen.queryByTestId('quote-header-customer')).toBeNull();
  });

  it('is read once, and nothing is written', async () => {
    open(quote('draft'));
    await screen.findByTestId('quote-workspace-status');
    expect(fetchMock.mock.calls.filter(([url]) => url === '/quotes/q-1')).toHaveLength(1);
    expect(changes()).toEqual([]);
  });
});

describe('a quote that cannot be shown', () => {
  const answer = (status: number, body: unknown = {}) => {
    window.history.replaceState(null, '', '/billing/quotes/q-1');
    fetchMock.mockImplementation(async (url: string) => (url === '/quotes/q-1' ? json(body, status) : json({ data: {} })));
  };
  const toList = () => screen.getByRole('link', { name: 'Back to quotes' });

  it('gone: says so, with the way to the list and no Retry', async () => {
    answer(404);
    render(<QuoteWorkspace id="q-1" />);
    expect(await screen.findByText('This quote was not found')).toBeInTheDocument();
    expect(toList()).toHaveAttribute('href', '/billing/quotes');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('no access: says so, and not that it failed or is gone', async () => {
    answer(403);
    render(<QuoteWorkspace id="q-1" />);
    expect(await screen.findByTestId('quote-workspace-forbidden')).toBeInTheDocument();
    expect(toList()).toHaveAttribute('href', '/billing/quotes');
    expect(screen.queryByText('Failed to load quote')).toBeNull();
    expect(screen.queryByText('This quote was not found')).toBeNull();
  });

  it.each([
    ['the server fails', 500, {}],
    ['the answer holds no quote', 200, { data: {} }],
  ])('not read, because %s: Retry reads it again and shows it', async (_why, status, body) => {
    answer(status, body);
    render(<QuoteWorkspace id="q-1" />);
    expect(await screen.findByText('Failed to load quote')).toBeInTheDocument();
    answer(200, { data: quote('sent') });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('quote-workspace-title')).toHaveTextContent('New laptops');
  });
});

it('a late answer for the quote before it never shows under the next one', async () => {
  let late!: (r: Response) => void;
  fetchMock.mockImplementation((url: string) => {
    if (url === '/quotes/q-1') return new Promise<Response>((resolve) => { late = resolve; });
    return Promise.resolve(json({ data: url === '/quotes/q-2' ? quote('sent', { id: 'q-2', title: 'The second' }) : {} }));
  });
  const view = render(<QuoteWorkspace id="q-1" />);
  await waitFor(() => expect(late).toBeDefined());
  view.rerender(<QuoteWorkspace id="q-2" />);
  expect(await screen.findByTestId('quote-workspace-title')).toHaveTextContent('The second');
  await act(async () => { late(json({ data: quote('sent') })); });
  expect(screen.getByTestId('quote-workspace-title')).toHaveTextContent('The second');
});

describe('the frame of a quote', () => {
  it('leads back to the list, and keeps title, actions and tabs in view', async () => {
    open(quote('draft'));
    const block = await screen.findByTestId('quote-workspace-pinned');
    expect(within(block).getByRole('link', { name: 'Quotes' })).toHaveAttribute('href', '/billing/quotes');
    for (const id of ['quote-title', 'quote-header-customer', 'quote-send', 'quote-tab-preview']) {
      expect(block).toContainElement(screen.getByTestId(id));
    }
  });

  it('says whose a sent one is; a draft says it once, in the switcher', async () => {
    const view = open(quote('sent'));
    expect(await screen.findByTestId('quote-workspace-scope-badge')).toHaveTextContent('Acme');
    view.unmount();
    open(quote('draft'));
    await screen.findByTestId('quote-header-customer');
    expect(screen.queryByTestId('quote-workspace-scope-badge')).toBeNull();
  });

  it('names a revision on every tab, once', async () => {
    open(quote('draft', {}, { revisionOf: { id: 'q-0', quoteNumber: 'Q-2026-0000' } }));
    for (const tab of ['preview', 'detail', 'editor']) {
      fireEvent.click(await screen.findByTestId(`quote-tab-${tab}`));
      expect(screen.getAllByTestId('quote-workspace-revision-banner')).toHaveLength(1);
    }
  });

  it('is named by number and title in the browser tab', async () => {
    document.title = 'Quote | Breeze RMM';
    open(quote('sent'));
    await screen.findByTestId('quote-workspace-title');
    await waitFor(() => expect(document.title).toContain('Q-2026-0001 New laptops'));
  });
});

it('an id in capitals opens the same quote', async () => {
  fetchMock.mockImplementation(async (url: string) => json({ data: url === '/quotes/Q-1' ? quote('sent') : [] }));
  render(<QuoteWorkspace id="Q-1" />);
  expect(await screen.findByTestId('quote-workspace-title')).toHaveTextContent('New laptops');
});

it('a late failure of an earlier read does not take the page away', async () => {
  const waiting: Array<(r: Response) => void> = [];
  fetchMock.mockImplementation((url: string) => {
    if (url === '/quotes/q-1') return new Promise<Response>((resolve) => { waiting.push(resolve); });
    return Promise.resolve(json({ data: url === '/quotes/q-2' ? quote('sent', { id: 'q-2', title: 'The second' }) : {} }));
  });
  const view = render(<QuoteWorkspace id="q-1" />);
  await waitFor(() => expect(waiting).toHaveLength(1));
  view.rerender(<QuoteWorkspace id="q-2" />);
  await screen.findByTestId('quote-workspace-title');
  view.rerender(<QuoteWorkspace id="q-1" />);
  await waitFor(() => expect(waiting).toHaveLength(2));
  await act(async () => { waiting[1]!(json({ data: quote('draft') })); });
  await screen.findByTestId('quote-title');
  await act(async () => { waiting[0]!(json({}, 500)); });
  expect(screen.getByTestId('quote-title')).toBeInTheDocument();
});
