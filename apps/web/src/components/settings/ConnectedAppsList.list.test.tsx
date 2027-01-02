/** The connected apps as the shared list draws them, and the links that lead to the page. */
import '@/lib/i18n';
import userEvent from '@testing-library/user-event';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ConnectedAppsList from './ConnectedAppsList';
import { shownIds } from './settingsListTestKit';
import { useAuthStore } from '@/stores/auth';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (orig) => ({ ...(await orig<typeof import('@/stores/auth')>()), fetchWithAuth: fetchMock }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const day = (n: number) => new Date(Date.UTC(2026, 0, n, 12)).toISOString();
const app = (n: number, over: object = {}) => ({
  client_id: `c-${String(n).padStart(2, '0')}`, client_name: `App ${String(n).padStart(2, '0')}`, created_at: day(n), last_used_at: n === 1 ? null : day(n),
  authorized_by: [{ id: `u-${n}`, name: `Person ${n}`, email: `p${n}@example.test` }], authorized_by_count: 1, ...over,
});
let clients: unknown[] = [];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/settings/connected-apps');
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never, preferencesUnread: false });
  clients = Array.from({ length: 60 }, (_, i) => app(i + 1));
  fetchMock.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method !== 'DELETE') return json({ clients });
    clients = clients.filter((client) => !url.endsWith((client as { client_id: string }).client_id));
    return json({});
  });
});
const open = async () => {
  const page = render(<ConnectedAppsList />);
  await screen.findByTestId('connected-apps-table');
  return page;
};

describe('connected apps: the shared list', () => {
  it('a link of before, with a minus for the order, opens the same apps', async () => {
    window.history.replaceState(null, '', '/settings/connected-apps#sort=-app&page=2');
    await open();
    expect(shownIds('connected-apps')).toEqual(['c-10', 'c-09', 'c-08', 'c-07', 'c-06', 'c-05', 'c-04', 'c-03', 'c-02', 'c-01']);
    expect(window.location.hash).toContain('sort=app.desc');
  });

  it('the address of the page alone, as in the mails about a connection, shows every app', async () => {
    await open();
    expect(screen.getByTestId('connected-apps-pager-range')).toHaveTextContent('1–50 of 60');
  });

  it('finds an app by its name or by a person who uses it', async () => {
    await open();
    const search = screen.getByTestId('connected-apps-search');
    fireEvent.change(search, { target: { value: 'app 07' } });
    expect(shownIds('connected-apps')).toEqual(['c-07']);
    fireEvent.change(search, { target: { value: 'p33@' } });
    expect(shownIds('connected-apps')).toEqual(['c-33']);
    fireEvent.change(search, { target: { value: 'nothing' } });
    fireEvent.click(screen.getByTestId('connected-apps-state-clear-filters'));
    expect(shownIds('connected-apps')).toHaveLength(50);
  });

  it('a revoke on the second page keeps the page, the order and the search of the rows', async () => {
    window.history.replaceState(null, '', '/settings/connected-apps#sort=-app&page=2');
    await open();
    fireEvent.click(screen.getAllByTestId('connected-apps-inline-revoke-c-05')[0]!);
    await act(async () => {});
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText(/App 05/)).toBeInTheDocument();
    fireEvent.click(dialog.getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(shownIds('connected-apps')).toEqual(['c-10', 'c-09', 'c-08', 'c-07', 'c-06', 'c-04', 'c-03', 'c-02', 'c-01']));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(window.location.hash).toContain('page=2');
  });

  it('shows on a phone the app, its people, when it was used, and Revoke', async () => {
    clients = [app(3)];
    await open();
    const card = within(screen.getByTestId('connected-apps-cards-card-c-03'));
    expect(card.getByText('App 03')).toBeInTheDocument();
    expect(card.getByRole('link', { name: 'Person 3' })).toHaveAttribute('href', '/settings/users#u-3');
    expect(card.getByText('Last used')).toBeInTheDocument();
    expect(card.getByRole('button', { name: 'Revoke: App 03' })).toBeInTheDocument();
  });

  it('names the app in Revoke, and after it the focus is in the next row', async () => {
    clients = [app(1), app(2), app(3)];
    await open();
    const user = userEvent.setup();
    const revoke = within(screen.getByTestId('connected-apps-table')).getByRole('button', { name: 'Revoke: App 02' });
    revoke.focus();
    await user.keyboard('{Enter}');
    within(await screen.findByRole('dialog')).getByRole('button', { name: 'Revoke' }).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(shownIds('connected-apps')).toEqual(['c-01', 'c-03']));
    await waitFor(() => expect(document.activeElement?.closest('[data-focus-row]')).toHaveAttribute('data-focus-row', 'c-03'));
  });
});
