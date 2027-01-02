import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import DnsSecurityIntegrationsTab from './DnsSecurityIntegrationsTab';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (pick: (state: unknown) => unknown) => pick({ user: { permissions: [{ resource: '*', action: '*' }] } }),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const LIST = '/dns-security/integrations';
const fetchMock = vi.mocked(fetchWithAuth);
const answer = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: async () => body }) as unknown as Response;
const row = (id: string, name: string, over: object = {}) => ({
  id, name, orgId: 'org-1', provider: 'umbrella', isActive: true, config: {}, lastSync: null, lastSyncStatus: null,
  lastSyncError: null, totalEventsProcessed: 0, createdAt: '2026-05-01T00:00:00.000Z', ...over,
});

let list: () => Response | Promise<Response>;
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => url);

beforeEach(() => {
  vi.clearAllMocks();
  list = () => answer({ data: [row('a', 'DNS A'), row('b', 'DNS B')] });
  fetchMock.mockImplementation(async (url, init) => (String(url) === LIST && !init?.method ? list() : answer({ success: true })));
});

afterEach(() => { vi.useRealTimers(); });

const held = () => {
  let settle!: (r: Response) => void;
  const promise = new Promise<Response>((resolve) => { settle = resolve; });
  return { promise, settle: (r: Response) => act(async () => settle(r)) };
};

async function tabTo(user: ReturnType<typeof userEvent.setup>, target: HTMLElement) {
  for (let i = 0; i < 30 && document.activeElement !== target; i += 1) await user.tab();
  expect(target).toHaveFocus();
}

it('Sync keeps the list and the focus while the list is read again, and is sent once', async () => {
  const user = userEvent.setup();
  render(<DnsSecurityIntegrationsTab />);
  const sync = await screen.findByRole('button', { name: 'Sync now: DNS B' });
  const again = held();
  list = () => again.promise;
  await tabTo(user, sync);
  await user.keyboard('{Enter}{Enter}');
  await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url === LIST)).toHaveLength(2));
  expect(screen.queryByTestId('dns-integrations-loading')).toBeNull();
  expect(sync).toHaveFocus();
  expect(sync).toHaveAttribute('aria-disabled', 'true');
  expect(posts()).toEqual([`${LIST}/b/sync`]);
  await again.settle(answer({ data: [row('a', 'DNS A'), row('b', 'DNS B', { totalEventsProcessed: 7 })] }));
  expect(screen.getByText('7 in total')).toBeInTheDocument();
  expect(sync).toHaveFocus();
  expect(sync).toHaveAttribute('aria-disabled', 'false');
});

it('the end of one sync does not free the row of another', async () => {
  const user = userEvent.setup();
  const first = held();
  const second = held();
  fetchMock.mockImplementation(async (url, init) => (init?.method ? (String(url).includes('/a/') ? first.promise : second.promise) : list()));
  render(<DnsSecurityIntegrationsTab />);
  await user.click(await screen.findByRole('button', { name: 'Sync now: DNS A' }));
  await user.click(screen.getByRole('button', { name: 'Sync now: DNS B' }));
  await first.settle(answer({ success: true }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Sync now: DNS A' })).toHaveAttribute('aria-disabled', 'false'));
  await user.click(screen.getByRole('button', { name: 'Sync now: DNS B' }));
  expect(posts()).toEqual([`${LIST}/a/sync`, `${LIST}/b/sync`]);
  await second.settle(answer({ success: true }));
});

it('after a delete the focus stays in the row, and goes to the next one when the row is gone', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  render(<DnsSecurityIntegrationsTab />);
  const remove = await screen.findByRole('button', { name: 'Delete integration: DNS A' });
  await tabTo(user, remove);
  await user.keyboard('{Enter}');
  list = () => answer({ data: [row('a', 'DNS A', { isActive: false, lastSyncStatus: 'deleting' }), row('b', 'DNS B')] });
  await tabTo(user, screen.getByTestId('dns-integration-delete-confirm'));
  await user.keyboard('{Enter}');
  expect(await screen.findByText('Deleting…')).toBeInTheDocument();
  expect(remove).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(screen.queryByRole('dialog')).toBeNull();

  // The background job removes it, and the poll brings the list without it.
  list = () => answer({ data: [row('b', 'DNS B')] });
  await act(async () => { await vi.advanceTimersByTimeAsync(5_100); });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Stored data: DNS B' })).toHaveFocus());
});

it('a row that goes under the focus gives it to the next row, and the last one to the heading', async () => {
  const user = userEvent.setup();
  render(<DnsSecurityIntegrationsTab />);
  await tabTo(user, await screen.findByRole('button', { name: 'Sync now: DNS A' }));
  list = () => answer({ data: [row('b', 'DNS B')] });
  await user.keyboard('{Enter}');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Stored data: DNS B' })).toHaveFocus());
  list = () => answer({ data: [] });
  await tabTo(user, screen.getByRole('button', { name: 'Sync now: DNS B' }));
  await user.keyboard('{Enter}');
  await waitFor(() => expect(screen.getByRole('heading', { name: 'Configured integrations' })).toHaveFocus());
});

it('Retry above kept rows keeps them, and does not call an unread list empty', async () => {
  const user = userEvent.setup();
  render(<DnsSecurityIntegrationsTab />);
  list = () => answer({}, 500);
  await user.click(await screen.findByRole('button', { name: 'Sync now: DNS A' }));
  const retry = await screen.findByTestId('dns-integrations-stale-retry');
  const again = held();
  list = () => again.promise;
  await tabTo(user, retry);
  await user.keyboard('{Enter}');
  expect(screen.getByText('DNS A')).toBeInTheDocument();
  expect(retry).toHaveFocus();
  expect(screen.queryByText('No DNS integrations configured')).toBeNull();
  await again.settle(answer({ data: [row('a', 'DNS A')] }));
  await waitFor(() => expect(screen.queryByTestId('dns-integrations-stale')).toBeNull());
  expect(document.activeElement).not.toBe(document.body);
});

it('Retry after a failed read of an empty list shows that it reads, not that there is nothing', async () => {
  const user = userEvent.setup();
  list = () => answer({ data: [] });
  render(<DnsSecurityIntegrationsTab />);
  await screen.findByText('No DNS integrations configured');
  list = () => answer({}, 500);
  // The selection of organization reads the list again.
  const { useOrgStore } = await import('../../stores/orgStore');
  act(() => useOrgStore.setState({ currentOrgId: 'org-9', allOrgs: false }));
  await user.click(await screen.findByRole('button', { name: /retry|try again/i }));
  const again = held();
  list = () => again.promise;
  await user.click(await screen.findByRole('button', { name: /retry|try again/i }));
  expect(screen.queryByText('No DNS integrations configured')).toBeNull();
  expect(screen.getByTestId('dns-integrations-loading')).toBeInTheDocument();
  await again.settle(answer({ data: [] }));
});

it('an error of the former organization is not shown under the new one', async () => {
  const user = userEvent.setup();
  const { useOrgStore } = await import('../../stores/orgStore');
  act(() => useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false }));
  list = () => answer({}, 500);
  render(<DnsSecurityIntegrationsTab />);
  const retry = await screen.findByRole('button', { name: /retry|try again/i });
  const late = held();
  list = () => late.promise;
  await user.click(retry);
  const next = held();
  list = () => next.promise;
  act(() => useOrgStore.setState({ currentOrgId: 'org-2' }));
  await late.settle(answer({}, 500));
  expect(screen.queryByTestId('dns-integrations-error')).toBeNull();
  expect(screen.getByTestId('dns-integrations-loading')).toBeInTheDocument();
  await next.settle(answer({ data: [row('c', 'DNS C')] }));
  expect(screen.getByText('DNS C')).toBeInTheDocument();
});
