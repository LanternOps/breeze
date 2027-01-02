import '@/lib/i18n';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (orig) => ({ ...(await orig<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn(), fetchAndApplyPreferences: vi.fn() }));

const navigation = vi.hoisted(() => ({ links: [] as Array<{ name: string; href: string }> }));
vi.mock('../extensions/useExtensionNavigation', () => ({ useExtensionNavigation: () => navigation.links }));

import DashboardPage from './DashboardPage';
import { fetchAndApplyPreferences, fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useFeaturesStore } from '../../stores/featuresStore';
import { useRecentsStore } from '../../stores/recentsStore';

const fetchMock = vi.mocked(fetchWithAuth);
const answer = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
/** The answers of the cards' routes; every other one is refused, as for a role without devices:read. */
const serve = (routes: Record<string, () => Response | Promise<Response>> = {}) =>
  fetchMock.mockImplementation(async (input) => {
    const route = Object.keys(routes).find((path) => String(input).startsWith(path));
    return route ? routes[route]!() : answer({ error: 'Permission denied' }, 403);
  });
const grant = (...permissions: string[]) =>
  permissions.map((p) => { const [resource, action] = p.split(':'); return { resource: resource!, action: action! }; });
const signIn = (permissions: ReturnType<typeof grant> | undefined) =>
  useAuthStore.setState({ user: { id: 'u1', email: 'billing@example.com', name: 'Test User', permissions } as never });
// The built-in role Partner Billing (apps/api/src/db/seed.ts).
const BILLING = grant(
  'catalog:read', 'catalog:write', 'quotes:read', 'quotes:write', 'invoices:read', 'invoices:write',
  'contracts:read', 'contracts:write', 'agreements:read', 'agreements:write',
);
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
const noCards = () => screen.queryByTestId('dashboard-no-cards');

beforeEach(() => {
  fetchMock.mockReset();
  // The account still holds what the sign-in stored.
  vi.mocked(fetchAndApplyPreferences).mockImplementation(async () => {
    const { user, updateUser } = useAuthStore.getState();
    if (user?.permissions) updateUser({ permissions: [...user.permissions] });
  });
  navigation.links = [];
  useAuthStore.setState({ tokens: null });
  localStorage.clear();
  useRecentsStore.getState().hydrate(null);
  useOrgStore.setState({ currentOrgId: null, serviceManagementMode: 'native' });
  useFeaturesStore.setState({ loaded: true, configOk: true });
  serve();
});

describe('the dashboard of a person whose role opens none of its cards (#14905)', () => {
  it('names the pages of the menu that the role can open, and only those', async () => {
    signIn(BILLING);
    render(<DashboardPage />);
    const state = within(await screen.findByTestId('dashboard-no-cards'));
    expect(state.getByRole('heading', { level: 2 })).toHaveTextContent('Nothing on the dashboard for your role');
    expect(state.getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Action approvals', '/approvals'],
      ['Quotes', '/billing/quotes'],
      ['Contracts', '/contracts'],
      ['Agreements', '/agreements/templates'],
      ['Invoices', '/billing/invoices'],
      ['Product Catalog', '/settings/catalog'],
      ['Settings', '/settings'],
    ]);
    expect(screen.getByTestId('dashboard-heading')).toBeInTheDocument();
  });

  it('leaves out the pages of a product that the partner has switched off', async () => {
    useOrgStore.setState({ serviceManagementMode: 'off' });
    signIn(BILLING);
    render(<DashboardPage />);
    const links = within(await screen.findByTestId('dashboard-no-cards')).getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual(['/approvals', '/settings']);
  });

  it('waits until every card has its answer', async () => {
    let refuse: (r: Response) => void = () => {};
    serve({ '/vulnerabilities/stats': () => new Promise<Response>((resolve) => { refuse = resolve; }) });
    signIn(BILLING);
    render(<DashboardPage />);
    await settle();
    expect(noCards()).toBeNull();
    await act(async () => refuse(answer({}, 403)));
    expect(noCards()).toBeInTheDocument();
  });

  it('does not appear while the permissions are not known', async () => {
    signIn(undefined);
    render(<DashboardPage />);
    await settle();
    expect(noCards()).toBeNull();
    act(() => signIn(BILLING));
    await waitFor(() => expect(noCards()).toBeInTheDocument());
  });

  it('does not appear while the audit log, asked last, has no answer', async () => {
    let send: (r: Response) => void = () => {};
    serve({ '/audit-logs/logs': () => new Promise<Response>((resolve) => { send = resolve; }) });
    signIn(undefined);
    render(<DashboardPage />);
    await settle();
    act(() => signIn(grant('audit:read')));
    await settle();
    expect(noCards()).toBeNull();
    await act(async () => send(answer({ logs: [] })));
    expect(noCards()).toBeNull();
    expect(screen.getByTestId('dashboard-recent-activity-heading')).toBeInTheDocument();
  });

  it('stays when a later read fails: no card was ever there for this role', async () => {
    signIn(BILLING);
    render(<DashboardPage />);
    await screen.findByTestId('dashboard-no-cards');
    fetchMock.mockImplementation(async () => answer({}, 500));
    await act(async () => screen.getByRole('button', { name: 'Refresh dashboard' }).click());
    await settle();
    expect(noCards()).toBeInTheDocument();
    expect(screen.queryByTestId('dashboard-patch-compliance-card')).toBeNull();
  });

  it.each(['devices:read', 'alerts:read', 'audit:read', '*:*'])(
    'does not blame the role when everything is refused to a person with %s',
    async (permission) => {
      signIn(grant(permission));
      render(<DashboardPage />);
      await settle();
      expect(noCards()).toBeNull();
    },
  );

  it('gives way to a card that the server sends after all', async () => {
    serve({ '/patches/compliance': () => answer({ data: { totalDevices: 0, summary: {} } }) });
    signIn(BILLING);
    render(<DashboardPage />);
    await screen.findByTestId('dashboard-patch-compliance-card');
    await settle();
    expect(noCards()).toBeNull();
  });

  it('has the entries of the menu that a switch of the partner or an extension adds', async () => {
    navigation.links = [{ name: 'Field notes', href: '/extensions/field-notes/list' }];
    serve({ '/orgs/partners/me': () => answer({ aiForOfficeEnabled: true }) });
    // The entry also asks for the right to read organizations.
    signIn([...BILLING, ...grant('organizations:read')]);
    useAuthStore.setState({ tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'partner' }))}.x` } as never });
    render(<DashboardPage />);
    const state = within(await screen.findByTestId('dashboard-no-cards'));
    expect(await state.findByRole('link', { name: 'Breeze AI for Office' })).toHaveAttribute('href', '/ai-for-office');
    expect(state.getByRole('link', { name: 'Field notes' })).toHaveAttribute('href', '/extensions/field-notes/list');
  });

  it('keeps its links under the recently viewed card, and says that there is nothing else', async () => {
    useRecentsStore.getState().hydrate('u1');
    useRecentsStore.getState().recordDevice({ id: 'd1', name: 'host-1' });
    signIn(BILLING);
    render(<DashboardPage />);
    const state = within(await screen.findByTestId('dashboard-no-cards'));
    const recent = screen.getByTestId('dashboard-recently-viewed');
    expect(recent).toHaveTextContent('host-1');
    expect(recent.compareDocumentPosition(noCards()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(state.getByRole('heading', { level: 2 })).toHaveTextContent('Nothing else on the dashboard for your role');
    expect(state.getByRole('link', { name: 'Quotes' })).toHaveAttribute('href', '/billing/quotes');
  });

  describe('the service desk, whose role reads tickets and time alone', () => {
    const DESK = grant('tickets:read', 'tickets:write', 'time_entries:read', 'time_entries:write');
    const STATS = { open: 7, unassigned: 2, mine: 3, breached: 0, atRisk: 0 };

    it('sees its tickets, that the rest needs a permission, and the pages it has', async () => {
      serve({ '/tickets/stats': () => answer({ data: STATS }) });
      signIn(DESK);
      render(<DashboardPage />);
      const state = within(await screen.findByTestId('dashboard-no-cards'));
      const tile = screen.getByTestId('dashboard-tickets-card');
      expect(tile).toHaveTextContent('7');
      expect(tile.compareDocumentPosition(screen.getByTestId('dashboard-no-cards')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(state.getByRole('heading', { level: 2 })).toHaveTextContent('Nothing else on the dashboard for your role');
      const links = state.getAllByRole('link').map((link) => link.getAttribute('href'));
      expect(links).toEqual(expect.arrayContaining(['/tickets', '/timesheet']));
      expect(links).not.toContain('/devices');
    });

    it('waits for the tickets, so that the sentence does not change under the reader', async () => {
      let send: (r: Response) => void = () => {};
      serve({ '/tickets/stats': () => new Promise<Response>((resolve) => { send = resolve; }) });
      signIn(DESK);
      render(<DashboardPage />);
      await settle();
      expect(noCards()).toBeNull();
      await act(async () => send(answer({ data: STATS })));
      expect(noCards()).toHaveTextContent('Nothing else on the dashboard');
    });

    it('a failed read of the tickets is a tile that says so, not "nothing"', async () => {
      serve({ '/tickets/stats': () => answer({}, 500) });
      signIn(DESK);
      render(<DashboardPage />);
      await screen.findByTestId('dashboard-no-cards');
      expect(screen.getByTestId('dashboard-tickets-card')).toHaveTextContent('—');
    });

    it('has the tickets beside what was viewed recently', async () => {
      useRecentsStore.getState().hydrate('u1');
      useRecentsStore.getState().recordDevice({ id: 'd1', name: 'host-1' });
      serve({ '/tickets/stats': () => answer({ data: STATS }) });
      signIn(DESK);
      render(<DashboardPage />);
      await screen.findByTestId('dashboard-recently-viewed');
      expect(await screen.findByTestId('dashboard-tickets-card')).toHaveTextContent('7');
    });
  });
});
