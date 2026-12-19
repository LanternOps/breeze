import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import TicketsPage from './TicketsPage';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore, type Organization } from '../../stores/orgStore';
import { applyOrgSwitch } from '../../lib/orgSwitch';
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
      const s = { user: { id: 'user-1', permissions: [] } };
      return selector ? selector(s) : s;
    },
    { getState: () => ({ user: { id: 'user-1', permissions: [] } }) },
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

type Routes = { site?: () => Promise<Response>; list?: (url: string) => Response };

function route(routes: Routes = {}) {
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url.startsWith('/orgs/sites/')) return routes.site ? routes.site() : json(200, { id: SITE, name: 'North Office', orgId: ORG_A });
    if (url === '/tickets/stats') return json(200, { data: { open: 42, unassigned: 7, mine: 3, breached: 1 } });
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
  });

  it('hides the organization-wide tab counts under a site and never asks for them', async () => {
    setUrl(`/tickets#site=${SITE}`);
    route();
    render(<TicketsPage />);
    await screen.findByText('On the site');
    expect(urls()).not.toContain('/tickets/stats');
    expect(screen.queryByText(/\b42\b/)).toBeNull();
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
    await waitFor(() => expect(listUrls()).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId('tickets-queue-scroll')).toBeInTheDocument());
    expect(screen.queryByTestId('tickets-empty')).toBeNull();
  });

  it('a malformed site key is not found: no lookup, no list request', async () => {
    setUrl('/tickets#site=not-a-uuid');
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
    act(() => useOrgStore.setState({ currentOrgId: ORG_B }));
    await waitFor(() => expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'mismatch'));
    expect(screen.queryByText('On the site')).toBeNull();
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
    fireEvent.click(screen.getByTestId('tickets-error-retry'));
    await waitFor(() => expect(listUrls().length).toBeGreaterThanOrEqual(2));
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
