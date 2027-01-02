import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import TicketsPage from './TicketsPage';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore, type Organization } from '../../stores/orgStore';
import { applyOrgSwitch, orgSwitchKeptHash } from '../../lib/orgSwitch';
import { announceTicketRepliesArrived } from '@/lib/notificationsChanged';
import type { TicketSummary } from './ticketConfig';

// #14528: `/tickets#site=<id>` lists the tickets on one site's devices. The
// site resolves (and the header switches to its organization) before the queue
// reads anything; an unreadable site shows the chip's state and no rows.

vi.mock('../../stores/ticketSessionStore', async () => {
  const { create } = await import('zustand');
  return { useTicketSessionStore: create(() => ({ repliesRead: null })) };
});

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (selector?: (s: { user: { id: string; permissions: unknown[] } }) => unknown) => {
      const s = { user: { id: 'user-1', permissions: [{ resource: 'tickets', action: 'read' }, { resource: 'tickets', action: 'write' }] } };
      return selector ? selector(s) : s;
    },
    { getState: () => ({ user: { id: 'user-1', permissions: [{ resource: 'tickets', action: 'read' }, { resource: 'tickets', action: 'write' }] } }) },
  ),
}));

vi.mock('../../lib/ticketConfigApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/ticketConfigApi')>()),
  fetchTicketConfig: vi.fn().mockResolvedValue(null),
}));

vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

// The hook's "remove" pushes the hash without the site; stand in for the router.
const navigateTo = vi.fn(async (url: string) => {
  window.history.pushState({}, '', url);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
  return 'soft' as const;
});
vi.mock('@/lib/navigation', () => ({ navigateTo: (url: string) => navigateTo(url) }));

vi.mock('../../lib/authScope', () => ({
  getJwtClaims: () => ({ scope: 'partner', orgId: null, partnerId: 'p-1' }),
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: 'p-1' } }),
  loginPathWithNext: () => '/login?next=%2F',
}));

// The real switch navigates; here it only moves the selection, its first synchronous step.
vi.mock('../../lib/orgSwitch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/orgSwitch')>()),
  applyOrgSwitch: vi.fn(async (orgId: string | null) => {
    useOrgStore.setState({ currentOrgId: orgId, allOrgs: orgId === null });
  }),
}));

vi.mock('./TicketWorkbench', () => ({ default: () => <div data-testid="ticket-workbench-mock" /> }));
vi.mock('./InboundReviewQueue', () => ({ default: () => <div data-testid="inbound-review-queue-mock" /> }));

const SITE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const org = (id: string, name: string): Organization => ({ id, partnerId: 'p-1', name, status: 'active', createdAt: '2026-01-01T00:00:00Z' });

const fetchMock = vi.mocked(fetchWithAuth);
const switchMock = vi.mocked(applyOrgSwitch);

function json(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, statusText: '', json: async () => body } as unknown as Response;
}

const ticket = (id: string, subject: string): TicketSummary => ({
  id,
  internalNumber: `T-${id}`,
  subject,
  status: 'open',
  priority: 'normal',
  source: 'portal',
  orgId: ORG_A,
  orgName: 'Org Alpha',
  deviceId: 'dev-1',
  deviceHostname: 'host-1',
  assignedTo: null,
  assigneeName: null,
  categoryId: null,
  dueDate: null,
  slaBreachedAt: null,
  firstResponseAt: null,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
});
const ON_SITE = ticket('1', 'On the site');
const ELSEWHERE = ticket('2', 'Anywhere in the organization');

type Routes = {
  site?: () => Promise<Response>;
  list?: (url: string) => Response;
  stats?: () => Promise<Response>;
  review?: () => Response;
};

function route(routes: Routes = {}) {
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url.startsWith('/orgs/sites/')) return routes.site ? routes.site() : json(200, { id: SITE, name: 'North Office', orgId: ORG_A });
    if (url === '/tickets/stats') return routes.stats ? routes.stats() : json(200, { data: { open: 42, unassigned: 7, mine: 3, breached: 1 } });
    if (url.startsWith('/ticket-config/email-inbound')) {
      return routes.review ? routes.review() : json(403, { error: 'admin' });
    }
    if (url.startsWith('/tickets?')) {
      if (routes.list) return routes.list(url);
      return json(200, { data: url.includes('siteId=') ? [ON_SITE] : [ON_SITE, ELSEWHERE] });
    }
    if (url === '/ticket-categories') return json(200, { data: [] });
    if (url === '/users') return json(200, { data: [] });
    return json(403, { error: 'no' });
  });
}

const urls = () => fetchMock.mock.calls.map((call) => String(call[0]));
const listUrls = () => urls().filter((u) => u.startsWith('/tickets?'));
/** Every request that reads the header organization's data. */
const orgReads = () => urls().filter((u) => u.startsWith('/tickets') || u === '/users' || u === '/ticket-categories');

function setUrl(url: string) {
  window.history.replaceState(window.history.state, '', url);
}

describe('TicketsPage — tickets on this site\'s devices (#14528)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useOrgStore.setState({
      currentOrgId: ORG_B,
      allOrgs: false,
      organizations: [org(ORG_A, 'Org Alpha'), org(ORG_B, 'Org Bravo')],
      organizationsLoaded: true,
      error: null,
      sites: [],
    });
  });
  afterEach(() => setUrl('/'));

  it('switches to the site\'s organization, then sends siteId; nothing is read before', async () => {
    setUrl(`/tickets#site=${SITE}`);
    let readsAtSwitch: string[] | null = null;
    switchMock.mockImplementationOnce(async (orgId) => {
      readsAtSwitch = orgReads();
      useOrgStore.setState({ currentOrgId: orgId, allOrgs: false });
    });
    route();
    render(<TicketsPage />);

    expect(await screen.findByText('On the site')).toBeInTheDocument();
    expect(switchMock).toHaveBeenCalledWith(ORG_A, expect.any(String), `/tickets#site=${SITE}`);
    expect(readsAtSwitch).toEqual([]);
    expect(listUrls().length).toBeGreaterThan(0);
    for (const u of listUrls()) expect(new URLSearchParams(u.split('?')[1]).get('siteId')).toBe(SITE);
    expect(screen.queryByText('Anywhere in the organization')).toBeNull();
    expect(screen.getByTestId('site-scope-chip')).toHaveTextContent('Site: North Office');
  });

  it('reads nothing while the site is resolving', async () => {
    setUrl(`/tickets#site=${SITE}`);
    let answer!: (r: Response) => void;
    route({ site: () => new Promise<Response>((resolve) => { answer = resolve; }) });
    render(<TicketsPage />);
    await waitFor(() => expect(urls()).toContain(`/orgs/sites/${SITE}`));
    expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'pending');
    expect(orgReads()).toEqual([]);
    expect(screen.queryByTestId('tickets-empty')).toBeNull();

    useOrgStore.setState({ currentOrgId: ORG_A });
    await act(async () => answer(json(200, { id: SITE, name: 'North Office', orgId: ORG_A })));
    await waitFor(() => expect(listUrls()).toHaveLength(1));
    expect(listUrls()[0]).toContain(`siteId=${SITE}`);
  });

  it('heads the queue "Tickets on this site\'s devices" with a site, and "Tickets" without', async () => {
    setUrl(`/tickets#site=${SITE}`);
    route();
    const { unmount } = render(<TicketsPage />);
    expect(screen.getByTestId('tickets-heading')).toHaveTextContent("Tickets on this site's devices");
    await screen.findByText('On the site');
    expect(screen.getByTestId('tickets-heading')).toHaveTextContent("Tickets on this site's devices");
    unmount();

    setUrl('/tickets');
    render(<TicketsPage />);
    await screen.findByText('Anywhere in the organization');
    expect(screen.getByTestId('tickets-heading')).toHaveTextContent(/^Tickets$/);
    expect(screen.queryByTestId('site-scope-chip')).toBeNull();
    // Control for the counts test below: without a site the badges are read and drawn.
    expect(urls()).toContain('/tickets/stats');
    await waitFor(() => expect(screen.getByTestId('tickets-tab-mine')).toHaveTextContent('3'));
  });

  it('hides the organization-wide tab counts under a site and never asks for them', async () => {
    setUrl(`/tickets#site=${SITE}`);
    route();
    render(<TicketsPage />);
    await screen.findByText('On the site');
    expect(urls()).not.toContain('/tickets/stats');
    expect(screen.getByTestId('tickets-tab-mine').textContent).not.toMatch(/\d/);
  });

  it('a counts response from before the site arrived is dropped', async () => {
    setUrl('/tickets');
    let answerStats!: (r: Response) => void;
    let answerSite!: (r: Response) => void;
    route({
      stats: () => new Promise<Response>((resolve) => { answerStats = resolve; }),
      site: () => new Promise<Response>((resolve) => { answerSite = resolve; }),
    });
    render(<TicketsPage />);
    await waitFor(() => expect(urls()).toContain('/tickets/stats'));
    act(() => { window.location.hash = `#site=${SITE}`; });
    await waitFor(() => expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'pending'));
    await act(async () => answerStats(json(200, { data: { open: 42, unassigned: 7, mine: 3, breached: 1 } })));
    expect(screen.getByTestId('tickets-tab-mine').textContent).not.toMatch(/\d/);
    useOrgStore.setState({ currentOrgId: ORG_A });
    await act(async () => answerSite(json(200, { id: SITE, name: 'North Office', orgId: ORG_A })));
    await screen.findByText('On the site');
    expect(screen.getByTestId('tickets-tab-mine').textContent).not.toMatch(/\d/);
  });

  it('a reconcile scheduled before the site arrived never reads the unfiltered list', async () => {
    setUrl('/tickets');
    let answerSite!: (r: Response) => void;
    route({ site: () => new Promise<Response>((resolve) => { answerSite = resolve; }) });
    render(<TicketsPage />);
    await screen.findByText('Anywhere in the organization');
    // A reply arriving schedules the debounced list refresh (300 ms).
    act(() => announceTicketRepliesArrived({ '2': 1 }));
    const before = listUrls().length;
    act(() => { window.location.hash = `#site=${SITE}`; });
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
    expect(listUrls().slice(before)).toEqual([]);
    expect(screen.queryByText('Anywhere in the organization')).toBeNull();

    useOrgStore.setState({ currentOrgId: ORG_A });
    await act(async () => answerSite(json(200, { id: SITE, name: 'North Office', orgId: ORG_A })));
    await screen.findByText('On the site');
    for (const u of listUrls().slice(before)) expect(u).toContain(`siteId=${SITE}`);
  });

  it('under a site the inbound review queue is neither probed nor offered', async () => {
    setUrl(`/tickets#site=${SITE}`);
    route({ review: () => json(200, { data: [], pagination: { page: 1, limit: 1, total: 4 } }) });
    render(<TicketsPage />);
    await screen.findByText('On the site');
    expect(urls().filter((u) => u.startsWith('/ticket-config/email-inbound'))).toEqual([]);
    fireEvent.click(screen.getByTestId('tickets-tab-more'));
    expect(screen.queryByTestId('tickets-tab-review')).toBeNull();
  });

  it('control: without a site the review queue is probed and offered', async () => {
    setUrl('/tickets');
    route({ review: () => json(200, { data: [], pagination: { page: 1, limit: 1, total: 4 } }) });
    render(<TicketsPage />);
    await screen.findByText('Anywhere in the organization');
    fireEvent.click(screen.getByTestId('tickets-tab-more'));
    expect(await screen.findByTestId('tickets-tab-review')).toBeInTheDocument();
  });

  it('moving from the review queue to a site view leaves the review queue', async () => {
    setUrl('/tickets');
    route({ review: () => json(200, { data: [], pagination: { page: 1, limit: 1, total: 4 } }) });
    render(<TicketsPage />);
    await screen.findByText('Anywhere in the organization');
    fireEvent.click(screen.getByTestId('tickets-tab-more'));
    fireEvent.click(await screen.findByTestId('tickets-tab-review'));
    expect(await screen.findByTestId('inbound-review-queue-mock')).toBeInTheDocument();

    act(() => { window.location.hash = `#site=${SITE}`; });
    expect(await screen.findByText('On the site')).toBeInTheDocument();
    expect(screen.queryByTestId('inbound-review-queue-mock')).toBeNull();
    fireEvent.click(screen.getByTestId('tickets-tab-more'));
    expect(screen.queryByTestId('tickets-tab-review')).toBeNull();
  });

  it('a header switch keeps the view and lets go of the site and the focused ticket', async () => {
    setUrl(`/tickets#T-1&site=${SITE}&sort=newest&comment=c1`);
    route();
    const { unmount } = render(<TicketsPage />);
    await waitFor(() => expect(urls()).toContain(`/orgs/sites/${SITE}`));
    expect(orgSwitchKeptHash()).toBe('sort=newest');
    unmount();
    // A later link to the site switches to its organization, as any link does.
    switchMock.mockClear();
    useOrgStore.setState({ currentOrgId: ORG_B });
    render(<TicketsPage />);
    expect(await screen.findByText('On the site')).toBeInTheDocument();
    expect(switchMock).toHaveBeenCalledTimes(1);
  });

  it('a header switch keeps the view also without a site', async () => {
    setUrl('/tickets#queue=mine&q=vpn');
    route();
    render(<TicketsPage />);
    await waitFor(() => expect(listUrls().length).toBeGreaterThan(0));
    expect(orgSwitchKeptHash()).toBe('queue=mine&q=vpn');
  });

  it('a change of the site clears the selection', async () => {
    setUrl('/tickets');
    route();
    render(<TicketsPage />);
    await screen.findByText('Anywhere in the organization');
    fireEvent.click(screen.getByTestId('ticket-select-1'));
    expect(screen.getByTestId('tickets-bulk-bar')).toBeInTheDocument();
    act(() => { window.location.hash = `#site=${SITE}`; });
    await waitFor(() => expect(listUrls().at(-1)).toContain(`siteId=${SITE}`));
    await screen.findByText('On the site');
    await waitFor(() => expect(screen.queryByText('Anywhere in the organization')).toBeNull());
    expect(screen.queryByTestId('tickets-bulk-bar')).toBeNull();
  });

  it('a ticket link over a site board: going back keeps the filter, without the site', async () => {
    setUrl(`/tickets#site=${SITE}&sort=due&q=vpn&merged=1`);
    route();
    render(<TicketsPage />);
    await screen.findByText('On the site');
    act(() => { window.location.hash = '#T-1'; });
    fireEvent.click(await screen.findByTestId('ticket-focus-back'));
    await waitFor(() => expect(window.location.hash).toBe('#sort=due&q=vpn&merged=1'));
  });

  it('changing the sort keeps the site in the hash and the request', async () => {
    setUrl(`/tickets#site=${SITE}`);
    route();
    render(<TicketsPage />);
    await screen.findByText('On the site');
    fireEvent.change(screen.getByTestId('ticket-sort'), { target: { value: 'newest' } });
    await waitFor(() => expect(window.location.hash).toBe(`#site=${SITE}&sort=newest`));
    await waitFor(() => expect(listUrls()[listUrls().length - 1]).toContain('sort=newest'));
    expect(listUrls()[listUrls().length - 1]).toContain(`siteId=${SITE}`);
  });

  it('a ticket number opened under a site is looked up on the site', async () => {
    setUrl(`/tickets#T-9&site=${SITE}`);
    route({
      list: (url) => json(200, { data: url.includes('search=') ? [] : [ON_SITE] }),
    });
    render(<TicketsPage />);
    await waitFor(() => expect(listUrls().some((u) => u.includes('search=T-9'))).toBe(true));
    const lookup = listUrls().find((u) => u.includes('search=T-9'))!;
    expect(lookup).toContain(`siteId=${SITE}`);
    // It can be a ticket of another site: that is all that is said, with the way back.
    const state = await screen.findByTestId('tickets-deeplink-not-found');
    expect(state).toHaveTextContent('Ticket T-9 is not in this view.');
    expect(state).not.toHaveTextContent('deleted');
    expect(screen.getByTestId('tickets-deeplink-not-found-home')).toHaveAttribute('href', '/tickets');
  });

  it.each([
    ['forbidden', 403],
    ['notFound', 404],
  ] as const)('a site the caller cannot read (%s) shows the chip state, no rows and no list request', async (status, code) => {
    setUrl(`/tickets#site=${SITE}`);
    route({ site: async () => json(code, { error: 'no' }) });
    render(<TicketsPage />);
    await waitFor(() => expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', status));
    expect(screen.getByTestId('site-scope-chip-no-rows')).toBeInTheDocument();
    // Settle any effect that would have read.
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(orgReads()).toEqual([]);
    expect(switchMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('tickets-empty')).toBeNull();
    expect(screen.queryByText('Anywhere in the organization')).toBeNull();
    // No list surface at all: the chip carries the state.
    expect(screen.queryByTestId('tickets-queue-scroll')).toBeNull();
    expect(screen.queryByTestId('tickets-error')).toBeNull();
  });

  it('a site with no tickets on its devices shows the empty queue, not the first-run empty state', async () => {
    setUrl(`/tickets#site=${SITE}`);
    route({ list: () => json(200, { data: [] }) });
    render(<TicketsPage />);
    expect(await screen.findByTestId('tickets-queue-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('tickets-empty')).toBeNull();
  });

  it.each(['not-a-uuid', ''])('a malformed site key (%j) is not found: no lookup, no list request', async (key) => {
    setUrl(`/tickets#site=${key}`);
    route();
    render(<TicketsPage />);
    expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'notFound');
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(urls().filter((u) => u.startsWith('/orgs/sites/'))).toEqual([]);
    expect(orgReads()).toEqual([]);
  });

  it('a manual switch to another organization after arrival shows the mismatch and no rows', async () => {
    setUrl(`/tickets#site=${SITE}`);
    route();
    render(<TicketsPage />);
    await screen.findByText('On the site');
    const readsBefore = orgReads().length;
    expect(listUrls().length).toBeGreaterThan(0);
    act(() => useOrgStore.setState({ currentOrgId: ORG_B }));
    await waitFor(() => expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'mismatch'));
    expect(screen.queryByText('On the site')).toBeNull();
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(orgReads()).toHaveLength(readsBefore);
    for (const u of listUrls()) expect(u).toContain(`siteId=${SITE}`);
  });

  it.each([403, 404])('a %s from the site-filtered list shows no rows and never retries without the site', async (code) => {
    setUrl(`/tickets#site=${SITE}`);
    route({ list: () => json(code, { error: 'no' }) });
    render(<TicketsPage />);
    await screen.findByTestId('tickets-error');
    expect(screen.getByTestId('tickets-error')).toHaveTextContent(
      code === 403 ? 'You do not have access to this site' : 'This site was not found',
    );
    // The same request would be refused again: removing the site is the way on.
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(listUrls().length).toBeGreaterThan(0);
    for (const u of listUrls()) expect(u).toContain(`siteId=${SITE}`);
    expect(screen.queryByTestId('ticket-row-1')).toBeNull();
  });

  it('removing the chip pushes the hash without the site; Back restores the site view', async () => {
    setUrl('/tickets#sort=newest');
    window.history.pushState({}, '', `/tickets#site=${SITE}&sort=newest`);
    route();
    render(<TicketsPage />);
    await screen.findByText('On the site');

    fireEvent.click(screen.getByTestId('site-scope-chip-remove'));
    expect(navigateTo).toHaveBeenCalledWith('/tickets#sort=newest');
    await screen.findByText('Anywhere in the organization');
    expect(screen.getByTestId('tickets-heading')).toHaveTextContent(/^Tickets$/);
    const last = listUrls()[listUrls().length - 1];
    expect(last).not.toContain('siteId=');

    await act(async () => {
      window.history.back();
      await new Promise((r) => setTimeout(r, 50));
    });
    await waitFor(() => expect(screen.queryByText('Anywhere in the organization')).toBeNull());
    expect(await screen.findByText('On the site')).toBeInTheDocument();
    expect(window.location.hash).toBe(`#site=${SITE}&sort=newest`);
    expect(listUrls()[listUrls().length - 1]).toContain(`siteId=${SITE}`);
  });

  it('opening a ticket keeps the site in the hash', async () => {
    setUrl(`/tickets#site=${SITE}`);
    route();
    render(<TicketsPage />);
    fireEvent.click(await screen.findByText('On the site'));
    await waitFor(() => expect(window.location.hash).toBe(`#T-1&site=${SITE}`));
  });
});
