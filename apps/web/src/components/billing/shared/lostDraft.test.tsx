/**
 * A create request without an answer: the page looks in the list for the draft
 * before the same button may be pressed again. Each button is pressed twice after
 * each kind of answer, and the server counts what was made.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import InvoicesPage from '../InvoicesPage';
import QuotesPage from '../quotes/QuotesPage';
import { fetchWithAuth } from '../../../stores/auth';

vi.mock('../../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ user: { id: 'user-1', permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));
const showToast = vi.fn();
vi.mock('../../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

// A short wait, so that the tests need not sit through the real one.
vi.mock('./secondLook', () => ({ SECOND_LOOK_MS: 60 }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  ({ ok: status < 400, status, statusText: '', headers: new Headers(headers), json: async () => payload, blob: vi.fn() }) as unknown as Response;
const row = (over: Record<string, unknown>) => ({
  id: 'old-1', orgId: 'org-1', siteId: null, status: 'draft', title: 'Office move', quoteNumber: 'Q-1', invoiceNumber: null, currencyCode: 'USD',
  subtotal: '0.00', taxTotal: '0.00', total: '0.00', oneTimeTotal: '0.00', monthlyRecurringTotal: '0.00', annualRecurringTotal: '0.00',
  amountPaid: '0.00', balance: '0.00', issueDate: null, dueDate: null, sentAt: null, expiryDate: null, billToName: null,
  createdBy: 'user-1', createdAt: new Date(Date.now() - 3_600_000).toISOString(), ...over,
});

type Answer = 'ok' | 'late' | 'lost before' | 'lost after' | 'refused' | 'gateway' | 'slow';
let answers: Answer[];
let rows: ReturnType<typeof row>[];
let made: number;
let posts: number;
let listWorks: boolean;
let serverSkew: number | null;
let finish: (() => void) | null;
let made2: Record<string, unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  answers = []; rows = [row({})]; made = 0; posts = 0; listWorks = true; serverSkew = null; finish = null; made2 = {};
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    if (input.startsWith('/orgs/organizations')) return json({ data: [{ id: 'org-1', name: 'Acme Corp' }, { id: 'org-2', name: 'Globex' }] });
    if (input.startsWith('/orgs/sites')) return json({ data: [] });
    if (input.includes('/totals')) return json({ data: null }, 404);
    if (init?.method === 'POST') {
      posts += 1;
      const answer = answers.shift() ?? 'ok';
      const make = () => {
        made += 1;
        rows = [row({ id: `new-${made}`, title: null, createdAt: new Date(Date.now() + (serverSkew ?? 0)).toISOString(), ...made2 }), ...rows];
        return json({ data: { id: `new-${made}` } });
      };
      if (answer === 'refused') return json({ error: 'Not for this organization', code: 'NO' }, 409);
      if (answer === 'lost before') throw new TypeError('Failed to fetch');
      // The gateway gives up, and the server makes the draft after the first look.
      if (answer === 'late') { setTimeout(make, 30); return json(null, 504); }
      if (answer === 'slow') return new Promise<Response>((resolve) => { finish = () => resolve(make()); });
      const response = make();
      if (answer === 'lost after') throw new TypeError('Failed to fetch');
      return answer === 'gateway' ? json(null, 504) : response;
    }
    if (!listWorks) throw new TypeError('Failed to fetch');
    return json({ data: rows, total: rows.length }, 200, serverSkew === null ? {} : { date: new Date(Date.now() + serverSkew).toUTCString() });
  });
});

const messages = () => showToast.mock.calls.map(([toast]) => toast as { type: string; message: string });
const settle = () => act(async () => { await new Promise((r) => { setTimeout(r, 30); }); });

const surfaces = [
  {
    name: 'New quote', submit: 'quotes-create-submit', notice: 'quotes-create-lost', url: '/billing/quotes/', success: 'Draft quote created', says: true,
    open: async () => {
      made2 = { title: 'Lobby' };
      render(<QuotesPage />);
      await screen.findByTestId('quotes-table');
      fireEvent.click(screen.getByTestId('quotes-create-open'));
      fireEvent.change(await screen.findByTestId('quotes-create-org'), { target: { value: 'org-1' } });
      fireEvent.change(screen.getByTestId('quotes-create-title'), { target: { value: 'Lobby' } });
    },
    keeps: () => expect(screen.getByTestId('quotes-create-title')).toHaveValue('Lobby'),
  },
  {
    name: 'Duplicate', submit: 'quotes-duplicate-old-1', notice: 'quotes-duplicate-lost', url: '/billing/quotes/', success: '', says: false,
    open: async () => {
      made2 = { title: 'Office move' };
      render(<QuotesPage />);
      await screen.findByTestId('quotes-table');
    },
    keeps: () => undefined,
  },
  {
    name: 'Blank invoice', submit: 'invoices-assemble-submit', notice: 'invoices-blank-lost', url: '/billing/invoices/', success: 'Draft invoice created', says: true,
    open: async () => {
      render(<InvoicesPage />);
      await screen.findByTestId('invoices-table');
      fireEvent.click(screen.getByTestId('invoices-assemble-open'));
      fireEvent.click(await screen.findByTestId('invoices-mode-blank'));
      fireEvent.change(screen.getByTestId('invoices-assemble-org'), { target: { value: 'org-1' } });
    },
    keeps: () => expect(screen.getByTestId('invoices-assemble-org')).toHaveValue('org-1'),
  },
];

describe.each(surfaces)('$name without an answer', ({ name, submit, notice, url, success, says, open, keeps }) => {
  const button = () => (name === 'Duplicate' ? within(screen.getByTestId('quotes-table')).getByTestId(submit) : screen.getByTestId(submit));
  const press = () => fireEvent.click(button());

  it.each(['lost after', 'gateway'] as const)('%s: finds the draft, opens it, and never says that it failed', async (answer) => {
    answers = [answer];
    await open();
    press();
    press();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(`${url}new-1`));
    expect(made).toBe(1);
    expect(posts).toBe(1);
    expect(screen.queryByTestId(notice)).toBeNull();
    expect(messages()).toEqual(says ? [{ type: 'success', message: success }] : []);
  });

  it('the server is still at it when the list is read first: the second look finds the draft', async () => {
    answers = ['late'];
    await open();
    press();
    await settle();
    expect(screen.queryByText(/there is no new draft in it/)).toBeNull();
    press();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(`${url}new-1`));
    expect(posts).toBe(1);
    expect(made).toBe(1);
    expect(messages()).toEqual(says ? [{ type: 'success', message: success }] : []);
  });

  it('the first read of the list is slow: what it did not have yet is looked for again', async () => {
    answers = ['late'];
    await open();
    const wired = fetchMock.getMockImplementation()!;
    let slowed = false;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const response = await wired(url, init);
      if (url.includes('status=draft') && !slowed) { slowed = true; await new Promise((r) => { setTimeout(r, 120); }); }
      return response;
    });
    press();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(`${url}new-1`));
    expect(posts).toBe(1);
  });

  it('lost before the server: says that no draft is there, keeps what was typed, and a second press makes the one', async () => {
    answers = ['lost before'];
    await open();
    press();
    await waitFor(() => expect(screen.getByTestId(notice)).toHaveTextContent('there is no new draft in it'));
    expect(navigateTo).not.toHaveBeenCalled();
    expect(messages()).toEqual([]);
    keeps();
    expect(button()).not.toHaveAttribute('aria-disabled');
    press();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(`${url}new-1`));
    expect(made).toBe(1);
  });

  it('holds the button while the list cannot be read, reads again when the browser is online, and finds it', async () => {
    answers = ['lost after'];
    await open();
    listWorks = false;
    press();
    await waitFor(() => expect(within(screen.getByTestId(notice)).getByRole('button', { name: 'Retry' })).not.toHaveAttribute('aria-disabled'));
    expect(screen.getByTestId(notice)).toHaveTextContent('it is not known whether the draft was created');
    expect(button()).toBeEnabled();
    expect(button()).toHaveAttribute('aria-disabled', 'true');
    expect(button()).toHaveAccessibleDescription(/not known whether the draft was created/);
    keeps();
    press();
    await settle();
    expect(posts).toBe(1);
    listWorks = true;
    act(() => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(`${url}new-1`));
    expect(made).toBe(1);
  });

  it('reads again when the person comes back to the window, and with Retry', async () => {
    answers = ['lost before'];
    await open();
    listWorks = false;
    press();
    await waitFor(() => expect(within(screen.getByTestId(notice)).getByRole('button', { name: 'Retry' })).not.toHaveAttribute('aria-disabled'));
    const reads = () => fetchMock.mock.calls.length;
    let before = reads();
    act(() => { window.dispatchEvent(new Event('focus')); });
    await settle();
    expect(reads()).toBe(before + 1);
    before = reads();
    listWorks = true;
    fireEvent.click(within(screen.getByTestId(notice)).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByTestId(notice)).toHaveTextContent('there is no new draft in it'));
    expect(reads()).toBeGreaterThan(before);
  });

  it('refused: says why at once, looks for nothing, and a second press asks again', async () => {
    answers = ['refused', 'refused'];
    await open();
    press();
    await waitFor(() => expect(messages()).toEqual([{ type: 'error', message: 'Not for this organization' }]));
    expect(screen.queryByTestId(notice)).toBeNull();
    keeps();
    await waitFor(() => expect(button()).not.toHaveAttribute('aria-disabled'));
    await settle();
    press();
    await waitFor(() => expect(posts).toBe(2));
    expect(made).toBe(0);
  });

  it('a slow answer: a second press is no second request', async () => {
    answers = ['slow'];
    await open();
    press();
    await waitFor(() => expect(finish).not.toBeNull());
    press();
    expect(screen.queryByTestId(notice)).toBeNull();
    await act(async () => finish!());
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(`${url}new-1`));
    expect(posts).toBe(1);
  });

  it.each([
    ['of another person', { createdBy: 'user-2' }],
    ['of another organization', { orgId: 'org-2' }],
    ['from before the press', { createdAt: new Date(Date.now() - 600_000).toISOString() }],
  ])('a draft %s is not taken for it', async (_what, over) => {
    answers = ['lost after'];
    await open();
    made2 = { ...made2, ...over };
    press();
    await waitFor(() => expect(screen.getByTestId(notice)).toHaveTextContent('there is no new draft in it'));
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it.each([[-900_000], [900_000]])('goes by the clock of the server when it is %i ms off', async (skew) => {
    serverSkew = skew;
    answers = ['lost after'];
    await open();
    press();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(`${url}new-1`));
  });
});

it('New quote: a draft found after another title was typed is said, and the dialog stays with the new text', async () => {
  answers = ['lost after'];
  await surfaces[0]!.open();
  listWorks = false;
  fireEvent.click(screen.getByTestId('quotes-create-submit'));
  await waitFor(() => expect(within(screen.getByTestId('quotes-create-lost')).getByRole('button', { name: 'Retry' })).not.toHaveAttribute('aria-disabled'));
  fireEvent.change(screen.getByTestId('quotes-create-title'), { target: { value: 'Another one' } });
  listWorks = true;
  act(() => { window.dispatchEvent(new Event('online')); });
  await waitFor(() => expect(messages()).toEqual([{ type: 'success', message: 'Draft quote created' }]));
  expect(navigateTo).not.toHaveBeenCalled();
  expect(screen.getByTestId('quotes-create-title')).toHaveValue('Another one');
});

it('Duplicate: the page is left before the lost answer, and a message says that it is not known', async () => {
  let lose!: () => void;
  const wired = fetchMock.getMockImplementation()!;
  await surfaces[1]!.open();
  fetchMock.mockImplementation((input, init) => (init?.method === 'POST'
    ? new Promise((_resolve, reject) => { lose = () => reject(new TypeError('Failed to fetch')); })
    : wired(input, init)));
  fireEvent.click(within(screen.getByTestId('quotes-table')).getByTestId('quotes-duplicate-old-1'));
  listWorks = false;
  document.body.innerHTML = '';
  const { cleanup } = await import('@testing-library/react');
  cleanup();
  await act(async () => lose());
  await waitFor(() => expect(messages()).toEqual([expect.objectContaining({ type: 'warning', message: expect.stringContaining('not known') })]));
});

describe('a draft that is found when its window or its page is gone', () => {
  it.each([['New quote', 0], ['Blank invoice', 2]] as const)('%s: left while the answer was on its way, a draft that is found opens over nothing', async (_n, index) => {
    const surface = surfaces[index]!;
    await surface.open();
    answers = ['lost after'];
    let list!: () => void;
    const before = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const answer = await before(url, init);
      if (url.includes('status=draft')) await new Promise<void>((r) => { list = r; });
      return answer;
    });
    fireEvent.click(screen.getByTestId(surface.submit));
    await waitFor(() => expect(list).toBeTypeOf('function'));
    cleanup();
    list();
    await settle();
    expect(navigateTo).not.toHaveBeenCalled();
    expect(messages().map((m) => m.message)).toEqual([surface.success]);
  });

  it('Blank invoice: the window closed before the answer, so a message says what is known, each thing once', async () => {
    const surface = surfaces[2]!;
    await surface.open();
    let lose!: () => void;
    const before = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => (init?.method === 'POST'
      ? new Promise<Response>((_, reject) => { lose = () => reject(new TypeError('Failed to fetch')); })
      : before(url, init)));
    fireEvent.click(screen.getByTestId(surface.submit));
    await settle();
    fireEvent.keyDown(screen.getByTestId(surface.submit).closest('[role="dialog"]')!, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId(surface.submit)).toBeNull());
    listWorks = false;
    lose();
    await settle();
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await settle();
    expect(messages().map((m) => m.message)).toEqual([expect.stringContaining('not known')]);
    listWorks = true;
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await settle();
    expect(messages()).toHaveLength(2);
    expect(navigateTo).not.toHaveBeenCalled();
  });
});

it('waits three seconds before it looks again', async () => {
  const { SECOND_LOOK_MS } = await vi.importActual<typeof import('./secondLook')>('./secondLook');
  expect(SECOND_LOOK_MS).toBe(3_000);
});

describe('Duplicate, while "New quote" is open', () => {
  type Linked = { message: string; action?: { label: string; onClick: () => void } };
  const typeInNew = async () => {
    fireEvent.click(screen.getByTestId('quotes-create-open'));
    fireEvent.change(await screen.findByTestId('quotes-create-title'), { target: { value: 'Something else' } });
  };
  const staysAndSaysSo = async () => {
    await waitFor(() => expect(messages()).toHaveLength(1));
    const [said] = messages() as Linked[];
    expect(said).toMatchObject({ type: 'success', message: 'Draft quote created', action: { label: 'Open the draft' } });
    expect(navigateTo).not.toHaveBeenCalled();
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
    expect(screen.getByTestId('quotes-create-title')).toHaveValue('Something else');
    said!.action!.onClick();
    expect(navigateTo).toHaveBeenCalledWith('/billing/quotes/new-1');
  };

  it('a copy found when the browser is online again: a message with a link, and the list is read again', async () => {
    answers = ['lost after'];
    await surfaces[1]!.open();
    listWorks = false;
    fireEvent.click(within(screen.getByTestId('quotes-table')).getByTestId('quotes-duplicate-old-1'));
    await waitFor(() => expect(within(screen.getByTestId('quotes-duplicate-lost')).getByRole('button', { name: 'Retry' })).not.toHaveAttribute('aria-disabled'));
    await typeInNew();
    listWorks = true;
    const reads = () => fetchMock.mock.calls.filter(([u]) => u.startsWith('/quotes?') && !u.includes('status=draft')).length;
    const before = reads();
    act(() => { window.dispatchEvent(new Event('online')); });
    await staysAndSaysSo();
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    expect(posts).toBe(1);
  });

  it('a slow answer that arrives then does the same', async () => {
    answers = ['slow'];
    await surfaces[1]!.open();
    fireEvent.click(within(screen.getByTestId('quotes-table')).getByTestId('quotes-duplicate-old-1'));
    await waitFor(() => expect(finish).not.toBeNull());
    await typeInNew();
    await act(async () => finish!());
    await staysAndSaysSo();
  });
});
