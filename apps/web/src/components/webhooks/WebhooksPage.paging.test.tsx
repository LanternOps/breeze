import '../../lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
// The history draws each delivery also as a card for a phone: webhookDeliveries.shared.test.tsx.
vi.mock('../shared/list/ListCards', () => ({ ListCards: () => null }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import WebhooksPage from './WebhooksPage';

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

const hook = (n: number) => ({
  id: `wh-${n}`,
  orgId: 'org-1',
  name: `Relay ${n}`,
  url: `https://hooks.example.com/${n}`,
  events: ['device.online', '*', 'custom.event'],
  headers: [],
  status: 'active',
  hasSecret: true,
});
const delivery = (webhookId: string, n: number) => ({
  id: `${webhookId}-d-${n}`,
  webhookId,
  orgId: 'org-1',
  status: 'failed',
  event: 'device.online',
  responseStatus: null,
  errorMessage: `${webhookId} reason ${n}`,
  attempt: 7,
  createdAt: '2026-12-01T12:00:00.000Z',
});

/** Cuts a list as `getPagination` of the route does: 50 rows unless asked, 100 at most. */
function cut(url: string, rows: unknown[]) {
  const query = new URLSearchParams(url.split('?')[1] ?? '');
  const page = Number(query.get('page') ?? 1);
  const limit = Math.min(100, Number(query.get('limit') ?? 50));
  return json({ data: rows.slice((page - 1) * limit, page * limit), pagination: { page, limit, total: rows.length } });
}

let hooks: unknown[];
let deliveries: Record<string, unknown[]>;
beforeEach(() => {
  window.location.hash = '';
  hooks = [hook(1), hook(2)];
  deliveries = {};
  fetchWithAuth.mockReset().mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return json({}, 202);
    const history = /^\/webhooks\/([^/]+)\/deliveries/.exec(url);
    return history ? cut(url, deliveries[history[1]!] ?? []) : cut(url, hooks);
  });
});

const historyTable = async (text: string) => (await screen.findByText(text)).closest('table')!;

describe('WebhooksPage with more webhooks than one answer holds', () => {
  it('lists all of them, and the search finds the last one', async () => {
    hooks = Array.from({ length: 130 }, (_, i) => hook(i + 1));
    render(<WebhooksPage />);
    expect(await screen.findByText('130 of 130 webhooks')).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('Search by name or URL'), { target: { value: 'Relay 130' } });
    expect(screen.getByText('1 of 130 webhooks')).toBeInTheDocument();
    expect(screen.getByText('https://hooks.example.com/130')).toBeInTheDocument();
  });

  it('lists a webhook once when a new one moves it to the next page while they are read', async () => {
    hooks = Array.from({ length: 130 }, (_, i) => hook(i + 1));
    const base = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
      if (/^\/webhooks\?.*page=2/.test(url)) hooks = [hook(999), ...hooks];
      return base(url, init);
    });
    render(<WebhooksPage />);
    expect(await screen.findByText('130 of 130 webhooks')).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('Search by name or URL'), { target: { value: 'Relay 100' } });
    expect(screen.getAllByText('https://hooks.example.com/100')).toHaveLength(1);
  });
});

describe('WebhooksPage list that fails after its first page', () => {
  it('says so and shows no part of the list as if it were all, and Try again reads every page', async () => {
    hooks = Array.from({ length: 130 }, (_, i) => hook(i + 1));
    const base = fetchWithAuth.getMockImplementation()!;
    let fail = true;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) =>
      fail && /^\/webhooks\?.*page=2/.test(url) ? json({ error: 'boom' }, 500) : base(url, init));
    render(<WebhooksPage />);
    expect(await screen.findByText('Failed to fetch webhooks')).toBeInTheDocument();
    expect(screen.queryByText(/of 100 webhooks/)).toBeNull();
    expect(screen.queryByText('https://hooks.example.com/1')).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(await screen.findByText('130 of 130 webhooks')).toBeInTheDocument();
  });

  it('keeps the whole list when a later read fails on page 2', async () => {
    hooks = Array.from({ length: 130 }, (_, i) => hook(i + 1));
    render(<WebhooksPage />);
    await screen.findByText('130 of 130 webhooks');
    const testButton = await screen.findByRole('button', { name: /^test webhook$/i });
    const base = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) =>
      /^\/webhooks\?.*page=2/.test(url) ? json({ error: 'boom' }, 500) : base(url, init));
    fireEvent.click(testButton);
    expect(await screen.findByText('Failed to fetch webhooks')).toBeInTheDocument();
    expect(screen.getByText('130 of 130 webhooks')).toBeInTheDocument();
  });
});

describe('WebhooksPage form opened while the former one is still saved', () => {
  it('stays open with its text when the save finishes', async () => {
    render(<WebhooksPage />);
    await screen.findByText('Relay 2');
    const edit = (n: number) => fireEvent.click(within(screen.getByText(`https://hooks.example.com/${n}`, { selector: 'td *, td' }).closest('tr')!).getByRole('button', { name: /edit/i }));
    edit(1);
    const base = fetchWithAuth.getMockImplementation()!;
    const waiting: Array<() => void> = [];
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (/^\/webhooks\?/.test(url)) await new Promise<void>(resolve => { waiting.push(resolve); });
      return init?.method === 'PATCH' ? json({}) : base(url, init);
    });
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /save|update/i }));
    await waitFor(() => expect(waiting).toHaveLength(1));
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    edit(2);
    const name = await screen.findByDisplayValue('Relay 2');
    fireEvent.change(name, { target: { value: 'Typed' } });
    await act(async () => { waiting.forEach(answer => answer()); });
    expect(screen.getByDisplayValue('Typed')).toBeInTheDocument();
  });

  const row = (n: number) => within(screen.getByText(`https://hooks.example.com/${n}`, { selector: 'td *, td' }).closest('tr')!);
  /** Holds what matches until it is released, and answers it then. */
  const holdRequests = (match: (url: string, init?: RequestInit) => boolean, answer?: () => Promise<Response>) => {
    const base = fetchWithAuth.getMockImplementation()!;
    const waiting: Array<() => void> = [];
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (!match(url, init)) return base(url, init);
      await new Promise<void>(resolve => { waiting.push(resolve); });
      return answer ? answer() : base(url, init);
    });
    return { waiting, release: () => act(async () => { waiting.forEach(resolve => resolve()); }) };
  };
  const press = async (name: RegExp) => {
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name }));
    return dialog;
  };
  const leave = async (dialog: HTMLElement) => {
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  };

  it('opens the same webhook again with what was saved, not with the values from before', async () => {
    render(<WebhooksPage />);
    await screen.findByText('Relay 2');
    const patch = holdRequests((_url, init) => init?.method === 'PATCH', () => json({ ...hook(1), url: 'https://hooks.example.com/moved' }));
    fireEvent.click(row(1).getByRole('button', { name: /edit/i }));
    const dialog = await press(/save|update/i);
    await waitFor(() => expect(patch.waiting).toHaveLength(1));
    await leave(dialog);
    fireEvent.click(row(1).getByRole('button', { name: /edit/i }));
    // The list is read again after the save; that answer is not waited for.
    const list = holdRequests(url => /^\/webhooks\?/.test(url));
    await patch.release();
    expect(await screen.findByDisplayValue('https://hooks.example.com/moved')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('https://hooks.example.com/1')).toBeNull();
    await list.release();
    expect(screen.getByDisplayValue('https://hooks.example.com/moved')).toBeInTheDocument();
  });

  it('does not show a failure of the former one in the form', async () => {
    render(<WebhooksPage />);
    await screen.findByText('Relay 2');
    fireEvent.click(row(1).getByRole('button', { name: /edit/i }));
    const list = holdRequests(url => /^\/webhooks\?/.test(url), () => json({ error: 'boom' }, 500));
    const dialog = await press(/save|update/i);
    await waitFor(() => expect(list.waiting).toHaveLength(1));
    await leave(dialog);
    fireEvent.click(row(2).getByRole('button', { name: /edit/i }));
    await screen.findByDisplayValue('Relay 2');
    await list.release();
    expect(screen.queryByText('Failed to fetch webhooks')).toBeNull();
    await leave(screen.getByRole('dialog'));
    expect(screen.getByText('Failed to fetch webhooks')).toBeInTheDocument();
  });

  it('opens without the refusal of the former one', async () => {
    render(<WebhooksPage />);
    await screen.findByText('Relay 2');
    const base = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) =>
      init?.method === 'PATCH' ? json({ error: 'Name is taken' }, 400) : base(url, init));
    fireEvent.click(row(1).getByRole('button', { name: /edit/i }));
    const dialog = await press(/save|update/i);
    expect(await within(dialog).findByText('Name is taken')).toBeInTheDocument();
    await leave(dialog);
    expect(screen.queryByText('Name is taken')).toBeNull();
    fireEvent.click(row(2).getByRole('button', { name: /edit/i }));
    await screen.findByDisplayValue('Relay 2');
    expect(screen.queryByText('Name is taken')).toBeNull();
  });

  it('stays open when a deletion finishes', async () => {
    render(<WebhooksPage />);
    await screen.findByText('Relay 2');
    fireEvent.click(row(1).getByRole('button', { name: /delete/i }));
    const list = holdRequests(url => /^\/webhooks\?/.test(url));
    const dialog = await press(/delete/i);
    await waitFor(() => expect(list.waiting).toHaveLength(1));
    await leave(dialog);
    fireEvent.click(row(2).getByRole('button', { name: /edit/i }));
    await screen.findByDisplayValue('Relay 2');
    await list.release();
    expect(screen.getByDisplayValue('Relay 2')).toBeInTheDocument();
  });
});

describe('WebhooksPage delivery history with more than one page', () => {
  beforeEach(() => {
    deliveries['wh-1'] = Array.from({ length: 120 }, (_, i) => delivery('wh-1', i + 1));
  });

  it('counts all deliveries and leads to the older ones', async () => {
    render(<WebhooksPage />);
    await historyTable('wh-1 reason 1');
    expect(screen.getByText('120 delivery attempts')).toBeInTheDocument();
    expect(screen.getByTestId('webhook-deliveries-pager-range')).toHaveTextContent(/1.50.*120/);
    fireEvent.click(screen.getByTestId('webhook-deliveries-pager-last'));
    expect(await screen.findByText('wh-1 reason 120')).toBeInTheDocument();
    expect(screen.queryByText('wh-1 reason 1')).toBeNull();
  });

  it('starts at the newest deliveries of the webhook opened next', async () => {
    deliveries['wh-2'] = Array.from({ length: 60 }, (_, i) => delivery('wh-2', i + 1));
    render(<WebhooksPage />);
    await historyTable('wh-1 reason 1');
    fireEvent.click(screen.getByTestId('webhook-deliveries-pager-next'));
    await screen.findByText('wh-1 reason 51');
    fireEvent.click(screen.getByText('Relay 2'));
    expect(await screen.findByText('wh-2 reason 1')).toBeInTheDocument();
    expect(screen.queryByText(/^wh-1 reason/)).toBeNull();
    expect(fetchWithAuth.mock.calls.some(([url]) => /wh-2\/deliveries\?.*page=2/.test(String(url)))).toBe(false);
  });

  /** The route stores a retry as a new, newest delivery, and leaves the failed one as it was. */
  const storeRetries = () => {
    const base = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
      if (/\/retry\//.test(url)) deliveries['wh-1'] = [{ ...delivery('wh-1', 999), status: 'pending' }, ...deliveries['wh-1']!];
      return base(url, init);
    });
  };
  const retries = () => fetchWithAuth.mock.calls.filter(([url]) => /\/retry\//.test(String(url))).length;
  const retryIn = (text: string) =>
    within(screen.getByText(text).closest('tr')!).getByRole('button', { name: /^retry/i });
  /** Holds the answers of the reads that match, from now on. */
  const hold = (match: RegExp) => {
    const base = fetchWithAuth.getMockImplementation()!;
    const waiting: Array<() => void> = [];
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (match.test(url)) await new Promise<void>(resolve => { waiting.push(resolve); });
      return base(url, init);
    });
    return waiting;
  };

  it('shows the delivery that a retry on an older page made', async () => {
    storeRetries();
    render(<WebhooksPage />);
    await historyTable('wh-1 reason 1');
    fireEvent.click(screen.getByTestId('webhook-deliveries-pager-next'));
    await screen.findByText('wh-1 reason 51');
    fireEvent.click(retryIn('wh-1 reason 51'));
    expect(await screen.findByText('wh-1 reason 999')).toBeInTheDocument();
    expect(screen.getByTestId('webhook-deliveries-pager-page-1')).toHaveAttribute('aria-current', 'page');
  });

  it.each([1, 51])('sends a retry of delivery %i once, however often it is pressed before the history is read again', async n => {
    storeRetries();
    render(<WebhooksPage />);
    await historyTable('wh-1 reason 1');
    if (n > 50) fireEvent.click(screen.getByTestId('webhook-deliveries-pager-next'));
    await screen.findByText(`wh-1 reason ${n}`);
    const waiting = hold(/\/deliveries\?/);
    // Every state that is drawn between the click and the answer, not only the last one.
    const enabled: boolean[] = [];
    const seen = new MutationObserver(() => {
      if (screen.queryByText(`wh-1 reason ${n}`)) enabled.push(!(retryIn(`wh-1 reason ${n}`) as HTMLButtonElement).disabled);
    });
    fireEvent.click(retryIn(`wh-1 reason ${n}`));
    seen.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    await waitFor(() => expect(waiting).toHaveLength(1));
    fireEvent.click(retryIn(`wh-1 reason ${n}`));
    expect(retryIn(`wh-1 reason ${n}`)).toBeDisabled();
    seen.disconnect();
    expect(enabled).not.toContain(true);
    expect(retries()).toBe(1);
    await act(async () => { waiting.forEach(answer => answer()); });
    await screen.findByText('wh-1 reason 999');
    expect(retryIn('wh-1 reason 2')).toBeEnabled();
  });

  it('keeps Retry off for a webhook whose retry still runs, also after a retry on another one', async () => {
    deliveries['wh-2'] = [delivery('wh-2', 1)];
    render(<WebhooksPage />);
    await historyTable('wh-1 reason 1');
    const waiting = hold(/\/retry\//);
    fireEvent.click(retryIn('wh-1 reason 1'));
    fireEvent.click(screen.getByText('Relay 2'));
    await screen.findByText('wh-2 reason 1');
    fireEvent.click(retryIn('wh-2 reason 1'));
    await waitFor(() => expect(waiting).toHaveLength(2));
    fireEvent.click(screen.getByText('Relay 1'));
    await waitFor(() => expect(screen.getByText('wh-1 reason 1').closest('[aria-busy]')).toHaveAttribute('aria-busy', 'false'));
    expect(retryIn('wh-1 reason 1')).toBeDisabled();
    await act(async () => { waiting.forEach(answer => answer()); });
    await waitFor(() => expect(retryIn('wh-1 reason 1')).toBeEnabled());
  });

  it('keeps the page, and offers Retry again, when the server refuses the retry', async () => {
    const base = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) =>
      /\/retry\//.test(url) ? json({ error: 'No' }, 409) : base(url, init));
    render(<WebhooksPage />);
    await historyTable('wh-1 reason 1');
    fireEvent.click(screen.getByTestId('webhook-deliveries-pager-next'));
    await screen.findByText('wh-1 reason 51');
    fireEvent.click(retryIn('wh-1 reason 51'));
    expect(retryIn('wh-1 reason 51')).toBeDisabled();
    await waitFor(() => expect(retryIn('wh-1 reason 51')).toBeEnabled());
  });

  it('marks the former rows while another page is read', async () => {
    render(<WebhooksPage />);
    const table = (await historyTable('wh-1 reason 1')).closest('[aria-busy]')!;
    expect(table).toHaveAttribute('aria-busy', 'false');
    fireEvent.click(screen.getByTestId('webhook-deliveries-pager-next'));
    expect(screen.getByText('wh-1 reason 1')).toBeInTheDocument();
    expect(table).toHaveAttribute('aria-busy', 'true');
    await screen.findByText('wh-1 reason 51');
    expect(table).toHaveAttribute('aria-busy', 'false');
  });

  it.each([
    ['the total is smaller', () => json({ data: [], pagination: { total: 50 } })],
    ['the total still counts them', () => json({ data: [], pagination: { total: 51 } })],
  ])('never calls the history empty while it goes back from a page without rows (%s)', async (_case, gone) => {
    deliveries['wh-1'] = deliveries['wh-1']!.slice(0, 51);
    render(<WebhooksPage />);
    await historyTable('wh-1 reason 1');
    const base = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) =>
      /deliveries\?page=2/.test(url) ? gone() : base(url, init));
    const waiting = hold(/deliveries\?page=1&/);
    const emptyTexts: string[] = [];
    const seen = new MutationObserver(() => {
      const text = screen.queryByTestId('webhook-deliveries-empty')?.textContent;
      if (text) emptyTexts.push(text);
    });
    seen.observe(document.body, { subtree: true, childList: true, characterData: true });
    fireEvent.click(screen.getByTestId('webhook-deliveries-pager-next'));
    await waitFor(() => expect(waiting).toHaveLength(1));
    expect(screen.getByText('Loading delivery history...')).toBeInTheDocument();
    await act(async () => { waiting.forEach(answer => answer()); });
    expect(await screen.findByText('wh-1 reason 50')).toBeInTheDocument();
    seen.disconnect();
    expect(emptyTexts).toEqual([]);
  });

  it('shows the test just sent, also from an older page', async () => {
    render(<WebhooksPage />);
    await historyTable('wh-1 reason 1');
    fireEvent.click(screen.getByTestId('webhook-deliveries-pager-next'));
    await screen.findByText('wh-1 reason 51');
    deliveries['wh-1'] = [delivery('wh-1', 999), ...deliveries['wh-1']!];
    fireEvent.click(screen.getByRole('button', { name: /^test webhook$/i }));
    expect(await screen.findByText('wh-1 reason 999')).toBeInTheDocument();
  });

  it('leads back to the last page when the deliveries beyond it are gone', async () => {
    deliveries['wh-1'] = deliveries['wh-1']!.slice(0, 51);
    render(<WebhooksPage />);
    await historyTable('wh-1 reason 1');
    deliveries['wh-1'] = deliveries['wh-1']!.slice(0, 50);
    fireEvent.click(screen.getByTestId('webhook-deliveries-pager-next'));
    await waitFor(() => expect(fetchWithAuth.mock.calls.filter(([url]) => /deliveries\?page=1&/.test(String(url)))).toHaveLength(2));
    expect(await screen.findByText('wh-1 reason 50')).toBeInTheDocument();
    expect(screen.queryByText(/No delivery attempts/)).toBeNull();
  });

  it('shows no pager when all deliveries fit on one page', async () => {
    deliveries['wh-1'] = [delivery('wh-1', 1)];
    render(<WebhooksPage />);
    await historyTable('wh-1 reason 1');
    expect(screen.queryByTestId('webhook-deliveries-pager-range')).toBeNull();
  });

  it('says that the history could not be read, and reads it again on Try again', async () => {
    const base = fetchWithAuth.getMockImplementation()!;
    let fail = true;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) =>
      fail && url.includes('/deliveries') ? json({ error: 'boom' }, 500) : base(url, init));
    render(<WebhooksPage />);
    const again = await screen.findByTestId('webhook-deliveries-error-retry');
    expect(screen.queryByText(/No delivery attempts/)).toBeNull();
    fail = false;
    fireEvent.click(again);
    expect(await screen.findByText('wh-1 reason 1')).toBeInTheDocument();
  });
});

describe('WebhooksPage names of events', () => {
  it('uses the words of the form in the list, and in the history too', async () => {
    deliveries['wh-1'] = [delivery('wh-1', 1), { ...delivery('wh-1', 2), event: 'custom.event' }];
    render(<WebhooksPage />);
    const history = await historyTable('wh-1 reason 1');
    expect(within(history).getByText('Device Online')).toHaveAttribute('title', 'device.online');
    // An event the form does not know keeps the name the server sent.
    expect(within(history).getByText('custom.event')).toBeInTheDocument();
    const listRow = screen.getByText('Relay 2').closest('tr')!;
    expect(within(listRow).getByText('Device Online')).toHaveAttribute('title', 'device.online');
    expect(within(listRow).getByText('All events (*)')).toBeInTheDocument();
    expect(screen.queryByText('device.online')).toBeNull();
  });
});
