import '../../lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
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
    expect(screen.getAllByText('https://hooks.example.com/100')).toHaveLength(1);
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

  it('keeps the page and its rows on screen while they are read again after a retry', async () => {
    render(<WebhooksPage />);
    await historyTable('wh-1 reason 1');
    fireEvent.click(screen.getByTestId('webhook-deliveries-pager-next'));
    const row = (await screen.findByText('wh-1 reason 51')).closest('tr')!;
    const reads = () => fetchWithAuth.mock.calls.filter(([url]) => /wh-1\/deliveries\?.*page=2/.test(String(url))).length;
    expect(reads()).toBe(1);
    fireEvent.click(within(row).getByRole('button', { name: /^retry$/i }));
    await waitFor(() => expect(reads()).toBe(2));
    expect(screen.getByText('wh-1 reason 51')).toBeInTheDocument();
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
