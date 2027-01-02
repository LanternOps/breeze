import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The number beside Alerts and Tickets opens what it counts (rule 5): the active
// alerts, and the signed-in person's own open tickets.

const h = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  counts: {} as unknown,
  user: { id: 'u1', isPlatformAdmin: false, permissions: [{ resource: '*', action: '*' }], preferences: undefined },
}));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: h.fetchWithAuth,
  useAuthStore: Object.assign(
    (selector: (state: { user: typeof h.user }) => unknown) => selector({ user: h.user }),
    { getState: () => ({ tokens: null, user: h.user }) },
  ),
}));
vi.mock('../../lib/userPreferences', () => ({ saveUserPreferences: vi.fn() }));
vi.mock('../extensions/useExtensionNavigation', () => ({ useExtensionNavigation: () => [] }));
vi.mock('../../lib/authScope', () => ({ getJwtClaims: () => ({ scope: 'partner' }) }));
vi.mock('./BrandHeader', () => ({ default: () => null }));

import { COUNTED_ALERTS_HREF } from './NavCountLink';
import Sidebar from './Sidebar';
import { useOrgStore } from '../../stores/orgStore';
import { useUiStore } from '../../stores/uiStore';
import { i18n } from '../../lib/i18n';
import { ALERTS_LEGACY_KEYS, parseAlertsHash } from '../alerts/alertsHash';
import { useListFilterHash } from '../shared/filter/useListFilterHash';
import { tabQuery } from '../tickets/ticketsPageHash';
import { useTicketQueueHash } from '../tickets/useTicketQueueHash';
import { installAstroClientRouterStandIn, type ClientRouterStandIn } from '../../__tests__/astroClientRouterStandIn';

const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
let viewport: 'wide' | 'tablet' | 'phone' = 'wide';
const show = async (currentPath = '/', mode: 'open' | 'collapsed' = 'open') => {
  localStorage.setItem('sidebar-mode', mode);
  const view = render(<Sidebar currentPath={currentPath} />);
  await act(async () => { await Promise.resolve(); });
  return view;
};
const MINE = '2 open tickets assigned to you';
const activeAlerts = { operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'active' }] };
const hashOf = (link: HTMLElement) => new URL((link as HTMLAnchorElement).href).hash;
const pathOf = (link: HTMLElement) => new URL((link as HTMLAnchorElement).href).pathname;

beforeEach(async () => {
  localStorage.clear();
  viewport = 'wide';
  window.history.replaceState(null, '', '/');
  h.counts = { alerts: 3, tickets: 2 };
  h.fetchWithAuth.mockReset().mockImplementation(async (url: string) =>
    (url === '/nav/counts' ? answer(h.counts) : answer({}, 404)));
  useOrgStore.setState({ currentOrgId: 'org-a', allOrgs: false, serviceManagementMode: 'native' });
  useUiStore.setState({ isMobileMenuOpen: false });
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: viewport === 'phone' ? query.startsWith('(max-width') : viewport === 'tablet' && query.includes('1023'),
    media: query, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  })) as unknown as typeof window.matchMedia;
  await i18n.changeLanguage('en');
});
afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
  useOrgStore.setState({ currentOrgId: null, allOrgs: false });
  useUiStore.setState({ isMobileMenuOpen: false });
});

describe('the number on Alerts', () => {
  it('opens the active alerts', async () => {
    await show();
    const link = await screen.findByRole('link', { name: /^Alerts.*3 active alerts$/ });
    expect(pathOf(link)).toBe('/alerts');
    expect(parseAlertsHash(hashOf(link))).toEqual({ filter: activeAlerts, search: '', unreadable: false, site: null });
  });

  it('opens them from the icon rail too, whose name says the count', async () => {
    await show('/', 'collapsed');
    const link = await screen.findByRole('link', { name: 'Alerts: 3 active alerts' });
    expect(parseAlertsHash(hashOf(link)).filter).toEqual(activeAlerts);
  });

  it('opens the page as before without a number', async () => {
    h.counts = { alerts: 0 };
    await show();
    expect(screen.getByRole('link', { name: 'Alerts' })).toHaveAttribute('href', '/alerts');
  });

  it('keeps Alerts marked as the current page', async () => {
    window.history.replaceState(null, '', COUNTED_ALERTS_HREF);
    await show('/alerts');
    expect(await screen.findByRole('link', { name: /^Alerts.*3 active alerts$/ })).toHaveAttribute('aria-current', 'page');
  });
});

describe('the number on Tickets', () => {
  it('is a link of its own to the own open tickets; the word opens the page', async () => {
    await show();
    const mine = await screen.findByRole('link', { name: MINE });
    expect(mine).toHaveTextContent('2');
    expect(mine.title).toBe(MINE);
    expect(mine).toHaveAttribute('href', '/tickets#queue=mine');
    expect(screen.getByRole('link', { name: 'Tickets' })).toHaveAttribute('href', '/tickets');
  });

  it('stands beside the word, never inside its link', async () => {
    const { container } = await show();
    await screen.findByRole('link', { name: MINE });
    expect(container.querySelector('a a')).toBeNull();
  });

  it('has an area of at least 24 by 24 pixels and a focus ring drawn inside it', async () => {
    await show();
    const mine = await screen.findByRole('link', { name: MINE });
    // Tailwind steps of 4px: 28px high, at least 32px wide.
    expect(mine).toHaveClass('h-7', 'min-w-8', 'focus-visible:-outline-offset-2');
  });

  it('keeps a ring that can be seen on the open page, and marks only the word as current', async () => {
    await show('/tickets');
    const mine = await screen.findByRole('link', { name: MINE });
    expect(mine).toHaveClass('focus-visible:outline-primary-foreground');
    expect(mine).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('link', { name: 'Tickets' })).toHaveAttribute('aria-current', 'page');
  });

  it('keeps the focus on the word when the number appears', async () => {
    h.counts = {};
    await show();
    const word = screen.getByRole('link', { name: 'Tickets' });
    word.focus();
    h.counts = { tickets: 2 };
    await act(async () => { useOrgStore.setState({ currentOrgId: 'org-b' }); });
    await screen.findByRole('link', { name: MINE });
    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Tickets' }));
  });

  it.each([
    ['there is no number', { tickets: 0 }],
    ['the server sends none', {}],
  ])('is not there when %s', async (_, counts) => {
    h.counts = counts;
    await show();
    expect(screen.getByRole('link', { name: 'Tickets' })).toHaveAttribute('href', '/tickets');
    expect(screen.queryByRole('link', { name: /assigned to you/ })).toBeNull();
  });

  it('has no second link in the icon rail: the entry opens the page, and its name says the count', async () => {
    await show('/', 'collapsed');
    const entry = await screen.findByRole('link', { name: `Tickets: ${MINE}` });
    expect(entry).toHaveAttribute('href', '/tickets');
    expect(entry.title).toBe(`Tickets: ${MINE}`);
    expect(screen.queryByRole('link', { name: MINE })).toBeNull();
  });

  it('has no second link in the phone menu', async () => {
    viewport = 'phone';
    await show();
    act(() => { useUiStore.setState({ isMobileMenuOpen: true }); });
    const menu = await screen.findByRole('dialog', { name: 'Menu' });
    const entry = await within(menu).findByRole('link', { name: new RegExp(`^Tickets.*${MINE}$`) });
    expect(entry).toHaveAttribute('href', '/tickets');
    expect(within(menu).queryByRole('link', { name: MINE })).toBeNull();
    const alerts = within(menu).getByRole('link', { name: /^Alerts.*3 active alerts$/ });
    expect(parseAlertsHash(hashOf(alerts)).filter).toEqual(activeAlerts);
  });
});

describe('a click while the page is already open', () => {
  // jsdom follows a link to a hash by itself; in the product the router takes the
  // click and moves the address without telling the page.
  let router: ClientRouterStandIn;
  beforeEach(() => { router = installAstroClientRouterStandIn(); });
  afterEach(() => { router.uninstall(); });

  /** The address as a filter changed by hand leaves it; the page then follows its hash. */
  const byHand = async (url: string) => act(async () => {
    window.history.replaceState(null, '', url);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });

  const supports = () => ({ ok: true }) as const;
  function AlertList() {
    const { filter, ready } = useListFilterHash({ legacyKeys: ALERTS_LEGACY_KEYS, supports });
    return <output>{ready ? JSON.stringify(filter) : ''}</output>;
  }

  it('shows the active alerts, also a second time after another filter', async () => {
    window.history.replaceState(null, '', '/alerts');
    render(<AlertList />);
    await show('/alerts');
    const link = await screen.findByRole('link', { name: /^Alerts.*3 active alerts$/ });
    fireEvent.click(link);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(JSON.stringify(activeAlerts)));
    await byHand('/alerts#status=resolved');
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('resolved'));
    fireEvent.click(link);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(JSON.stringify(activeAlerts)));
  });

  it('shows the own tickets, also a second time after another tab', async () => {
    window.history.replaceState(null, '', '/tickets');
    function Page() {
      const { tab, setTab } = useTicketQueueHash({ access: { review: true, archived: true } });
      return <><output>{tab}</output><button onClick={() => setTab('closed')}>Closed</button></>;
    }
    render(<Page />);
    await show('/tickets');
    const mine = await screen.findByRole('link', { name: MINE });
    expect(screen.getByRole('status')).toHaveTextContent('open');
    fireEvent.click(mine);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('mine'));
    // The rows that GET /nav/counts counts: open tickets assigned to the caller.
    expect(tabQuery('mine')).toBe('statusGroup=open&assignee=me');
    fireEvent.click(screen.getByRole('button', { name: 'Closed' }));
    expect(screen.getByRole('status')).toHaveTextContent('closed');
    fireEvent.click(mine);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('mine'));
  });

  it('closes the menu that a tablet lays over the page', async () => {
    viewport = 'tablet';
    window.history.replaceState(null, '', '/tickets');
    await show('/tickets', 'collapsed');
    fireEvent.click(screen.getByTestId('sidebar-mode-toggle'));
    const mine = await screen.findByRole('link', { name: MINE });
    fireEvent.click(mine);
    await waitFor(() => expect(screen.getByTestId('sidebar-mode-toggle')).toHaveAttribute('aria-expanded', 'false'));
    expect(window.location.hash).toBe('#queue=mine');
    // Again, with the list already on screen: nothing changes but the menu goes.
    fireEvent.click(screen.getByTestId('sidebar-mode-toggle'));
    fireEvent.click(await screen.findByRole('link', { name: /^Alerts/ }), { ctrlKey: true });
    expect(screen.getByTestId('sidebar-mode-toggle')).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(await screen.findByRole('link', { name: MINE }));
    await waitFor(() => expect(screen.getByTestId('sidebar-mode-toggle')).toHaveAttribute('aria-expanded', 'false'));
  });

  it('shows the active alerts from the phone menu, and closes it', async () => {
    viewport = 'phone';
    window.history.replaceState(null, '', '/alerts');
    render(<AlertList />);
    await show('/alerts');
    act(() => { useUiStore.setState({ isMobileMenuOpen: true }); });
    const menu = await screen.findByRole('dialog', { name: 'Menu' });
    fireEvent.click(await within(menu).findByRole('link', { name: /^Alerts.*3 active alerts$/ }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(JSON.stringify(activeAlerts)));
    expect(screen.queryByRole('dialog', { name: 'Menu' })).toBeNull();
  });

  it('leaves the way from another page to the router', async () => {
    await show('/');
    const mine = await screen.findByRole('link', { name: MINE });
    fireEvent.click(mine);
    expect(router.intercepted).toEqual([mine]);
  });
});
