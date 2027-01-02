import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { chooseBulk } from './ticketBulkTestHelpers';
import userEvent from '@testing-library/user-event';
import { flushSync } from 'react-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useTicketSessionStore } from '../../stores/ticketSessionStore';
import TicketsPage from './TicketsPage';
import { fetchWithAuth } from '../../stores/auth';
import { fetchTicketConfig, type TicketConfig } from '../../lib/ticketConfigApi';
import type { TicketSummary } from './ticketConfig';
import { claimSamePageHashClick } from '../../lib/samePageHashClick';
import { installAstroClientRouterStandIn } from '../../__tests__/astroClientRouterStandIn';
import { resetTypingCadence } from '@/lib/keyboard/bareKeyGuard';
import { useUiStore } from '../../stores/uiStore';
import { addFilter, chip, chooseInChip, clearFilterBar, filterBy, filtersParam, quick, removeChip } from './ticketFilterBarTestHelpers';
import { announceTicketRepliesArrived } from '@/lib/notificationsChanged';

vi.mock('../../stores/ticketSessionStore', async () => {
  const { create } = await import('zustand');
  return { useTicketSessionStore: create(() => ({ repliesRead: null })) };
});

// Mutable grant set the mocked auth store reads from. usePermissions() reads
// `user.permissions` via the selector form; assignMe reads `getState().user.id`.
type Perm = { resource: string; action: string };
const authState = vi.hoisted(() => ({ permissions: [] as Perm[] | undefined, canManagePartnerWide: undefined as boolean | undefined }));
/** Reads the account again; a read that changes nothing is one that failed. */
const readAccount = vi.fn(async () => {});
const userState = () => ({ id: 'user-1', permissions: authState.permissions, canManagePartnerWide: authState.canManagePartnerWide });
vi.mock('../../stores/auth', () => ({
  fetchAndApplyPreferences: (...args: []) => readAccount(...args),
  fetchWithAuth: vi.fn(),
  // The site-in-hash hook reads the org store, which registers with auth.
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign(
    (selector?: (s: { user: ReturnType<typeof userState> }) => unknown) => {
      const s = { user: userState() };
      return selector ? selector(s) : s;
    },
    { getState: () => ({ user: userState() }) }
  )
}));

// Stub fetchTicketConfig; real display helpers (statusLabel/priorityLabel) run unchanged.
vi.mock('../../lib/ticketConfigApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/ticketConfigApi')>();
  return { ...actual, fetchTicketConfig: vi.fn().mockResolvedValue(null) };
});
const fetchConfigMock = vi.mocked(fetchTicketConfig);

const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));

// Mock authScope so each test can control getJwtClaims behaviour.
import type { JwtClaims } from '../../lib/authScope';
const mockGetJwtClaims = vi.fn((): JwtClaims => ({ scope: 'partner', orgId: null, partnerId: 'p-1' }));
vi.mock('../../lib/authScope', () => ({
  getJwtClaims: () => mockGetJwtClaims(),
  useJwtClaims: () => ({ status: 'resolved', claims: mockGetJwtClaims() }),
  loginPathWithNext: () => '/login?next=%2F'
}));

// Keep the page test focused on the queue: the workbench fetch/load cycle has its own suite.
// Extended to accept refreshToken so the pane-refresh assertion can inspect props.
type WorkbenchProps = {
  ticketId: string;
  focusCommentId?: string | null;
  refreshToken?: number;
  onTicketPatched?: (id: string, patch: Partial<TicketSummary>) => void;
  onChanged?: () => void;
  onDeleted?: (id: string) => void;
};
const capturedWorkbenchProps: WorkbenchProps[] = [];
const lastWorkbenchProps = () => capturedWorkbenchProps[capturedWorkbenchProps.length - 1];
vi.mock('./TicketWorkbench', () => ({
  default: (props: WorkbenchProps) => {
    capturedWorkbenchProps.push(props);
    return <div data-testid="ticket-workbench-mock" data-refresh={props.refreshToken}>{props.ticketId}</div>;
  }
}));

// The review-queue surface has its own suite (InboundReviewQueue.test.tsx); here
// we only verify the tab gating/badge and that selecting it swaps in the pane.
const capturedReviewProps: Array<{ onTotalChange?: (n: number) => void }> = [];
vi.mock('./InboundReviewQueue', () => ({
  default: (props: { onTotalChange?: (n: number) => void }) => {
    capturedReviewProps.push(props);
    return <div data-testid="inbound-review-queue-mock" />;
  }
}));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

const NOW = Date.now();
const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();

const makeTicket = (overrides: Partial<TicketSummary> & { id: string }): TicketSummary => ({
  internalNumber: null,
  subject: 'A ticket',
  status: 'open',
  priority: 'normal',
  source: 'portal',
  orgId: 'org-1',
  orgName: 'Acme Corp',
  deviceId: null,
  deviceHostname: null,
  assignedTo: null,
  assigneeName: null,
  categoryId: null,
  dueDate: null,
  slaBreachedAt: null,
  firstResponseAt: null,
  createdAt: minutesAgo(60),
  updatedAt: minutesAgo(5),
  ...overrides
});

// Healthy: no SLA configured. At-risk: ~85% of the 100-minute SLA elapsed. Breached: slaBreachedAt set.
const healthy = makeTicket({ id: 'tk-healthy', internalNumber: 'T-2026-0001', subject: 'Healthy ticket' });
const atRisk = makeTicket({
  id: 'tk-risk',
  internalNumber: 'T-2026-0002',
  subject: 'At-risk ticket',
  resolutionSlaMinutes: 100,
  createdAt: minutesAgo(85)
});
const breached = makeTicket({
  id: 'tk-breach',
  internalNumber: 'T-2026-0003',
  subject: 'Breached ticket',
  slaBreachedAt: minutesAgo(30)
});

const STATS = { data: { open: 3, unassigned: 1, mine: 0, breached: 1 } };
const ORGS = { data: [{ id: 'org-1', name: 'Acme Corp' }, { id: 'org-2', name: 'Globex' }] };
const CATEGORIES = { data: [{ id: 'cat-1', name: 'Hardware', isActive: true }, { id: 'cat-2', name: 'Retired', isActive: false }] };
const USERS = { data: [{ id: 'user-1', name: 'Todd', email: 'todd@example.com', status: 'active' }] };

const BULK_RESULT = { data: { updated: 2, skipped: 0, failed: 0, total: 2 } };

function mockListApi(
  tickets: TicketSummary[] | ((url: string) => TicketSummary[]),
  opts: { usersFail?: boolean; bulkResult?: typeof BULK_RESULT; stats?: unknown; reviewTotal?: number } = {}
) {
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url === '/tickets/stats') return makeJsonResponse(opts.stats ?? STATS);
    if (url === '/tickets/bulk') return makeJsonResponse(opts.bulkResult ?? BULK_RESULT);
    if (url.startsWith('/tickets/') && url.endsWith('/restore')) return makeJsonResponse({ data: { id: url.split('/')[2] } });
    if (url.startsWith('/tickets?')) return makeJsonResponse({ data: typeof tickets === 'function' ? tickets(url) : tickets });
    if (url.startsWith('/orgs/organizations')) return makeJsonResponse(ORGS);
    if (url === '/ticket-categories') return makeJsonResponse(CATEGORIES);
    // The inbound review-queue probe. Default: 403 (non-admin) so the tab stays
    // hidden, matching the bulk of these tests. opts.reviewTotal opts it in.
    if (url.startsWith('/ticket-config/email-inbound')) {
      return opts.reviewTotal === undefined
        ? makeJsonResponse({ error: 'admin' }, false, 403)
        : makeJsonResponse({ data: [], pagination: { page: 1, limit: 1, total: opts.reviewTotal } });
    }
    if (url === '/users') {
      return opts.usersFail ? makeJsonResponse({ error: 'forbidden' }, false, 403) : makeJsonResponse(USERS);
    }
    return makeJsonResponse({ error: 'unexpected' }, false, 404);
  });
}

const ticketFetchUrls = () =>
  fetchMock.mock.calls.map((call) => String(call[0])).filter((url) => url.startsWith('/tickets?'));

function clearHash() {
  history.replaceState(null, '', window.location.pathname);
}

// #7148: the tab row is now the shared OverflowTabs component, which
// measures button widths via `offsetWidth` — jsdom always reports 0, against
// a `clientWidth` of 0 that collapses to "fits 1 tab" (see computeVisible in
// OverflowTabs.tsx) — so every tab but the first ('mine') ends up behind
// "More" in tests. `openMore` opens it idempotently (won't re-toggle closed
// on a retried `waitFor`), and `selectTicketsTab` opens it if needed before
// clicking a tab that isn't already visible.
function openMore() {
  const more = screen.queryByTestId('tickets-tab-more');
  if (more && more.getAttribute('aria-expanded') !== 'true') fireEvent.click(more);
}

async function selectTicketsTab(id: string) {
  let el = screen.queryByTestId(`tickets-tab-${id}`);
  if (!el || el.getAttribute('role') !== 'tab') {
    openMore();
    el = await screen.findByTestId(`tickets-tab-${id}`);
  }
  fireEvent.click(el);
}

describe('TicketsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearHash();
    capturedWorkbenchProps.length = 0;
    // Default: no manage grant → delete/archived controls hidden. Manage tests opt in.
    authState.permissions = [{ resource: 'tickets', action: 'read' }, { resource: 'tickets', action: 'write' }];
    // Default to partner scope so existing tests behave as before.
    mockGetJwtClaims.mockReturnValue({ scope: 'partner', orgId: null, partnerId: 'p-1' });
    fetchConfigMock.mockResolvedValue(null);
    // Focus is in place at every width; a wide window keeps the old fixtures honest.
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
  });

  it('keeps a reply marked while the queue request was in flight', async () => {
    mockListApi([]);
    const fallback = fetchMock.getMockImplementation()!;
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    fetchMock.mockImplementation((url, init) => String(url).startsWith('/tickets?') ? pending : fallback(url, init));
    render(<TicketsPage />);
    await waitFor(() => expect(ticketFetchUrls().length).toBeGreaterThan(0));
    act(() => useTicketSessionStore.setState({ repliesRead: { ticketId: healthy.id, at: Date.now() } }));
    finish(makeJsonResponse({ data: [{ ...healthy, unreadReplies: 2 }] }));
    await screen.findByTestId('ticket-row-tk-healthy');
    expect(screen.queryByTestId('ticket-row-unread-tk-healthy')).toBeNull();
  });

  it('clears only the marked ticket’s unread reply count', async () => {
    mockListApi([{ ...healthy, unreadReplies: 2 }, { ...atRisk, unreadReplies: 1 }]);
    render(<TicketsPage />);
    expect(await screen.findByTestId('ticket-row-unread-tk-healthy')).toHaveTextContent('2');
    act(() => useTicketSessionStore.setState({ repliesRead: { ticketId: healthy.id, at: Date.now() } }));
    expect(screen.queryByTestId('ticket-row-unread-tk-healthy')).toBeNull();
    expect(screen.getByTestId('ticket-row-unread-tk-risk')).toHaveTextContent('1');
  });

  describe('unread-reply badge when a reply arrives (#14032)', () => {
    afterEach(() => { act(() => useTicketSessionStore.setState({ pageTicketId: null, carried: null } as never)); });

    it('shows the badge on the open list at once, takes the server count, and clears it when read', async () => {
      let listed: TicketSummary[] = [healthy, { ...atRisk, unreadReplies: 2 }];
      mockListApi(() => listed);
      render(<TicketsPage />);
      await screen.findByTestId('ticket-row-tk-healthy');
      expect(screen.queryByTestId('ticket-row-unread-tk-healthy')).toBeNull();
      const fetches = ticketFetchUrls().length;

      listed = [{ ...healthy, unreadReplies: 1 }, { ...atRisk, unreadReplies: 3 }];
      act(() => announceTicketRepliesArrived({ 'tk-healthy': 1, 'tk-risk': 1, 'tk-elsewhere': 3 }));
      expect(screen.getByTestId('ticket-row-unread-tk-healthy')).toHaveTextContent('1');
      expect(screen.getByTestId('ticket-row-unread-tk-risk')).toHaveTextContent('3');
      expect(ticketFetchUrls()).toHaveLength(fetches);
      await waitFor(() => expect(ticketFetchUrls()).toHaveLength(fetches + 1));
      expect(screen.getByTestId('ticket-row-unread-tk-healthy')).toHaveTextContent('1');

      act(() => useTicketSessionStore.setState({ repliesRead: { ticketId: healthy.id, at: Date.now() } }));
      expect(screen.queryByTestId('ticket-row-unread-tk-healthy')).toBeNull();
    });

    it('settles on the server count when the list already included the reply', async () => {
      mockListApi([{ ...healthy, unreadReplies: 1 }]);
      render(<TicketsPage />);
      expect(await screen.findByTestId('ticket-row-unread-tk-healthy')).toHaveTextContent('1');
      act(() => announceTicketRepliesArrived({ 'tk-healthy': 1 }));
      expect(screen.getByTestId('ticket-row-unread-tk-healthy')).toHaveTextContent('2');
      await waitFor(() => expect(screen.getByTestId('ticket-row-unread-tk-healthy')).toHaveTextContent('1'));
    });

    it.each(['page', 'dock'])('leaves the ticket open in the %s to mark its own replies read', async (surface) => {
      mockListApi([healthy, atRisk]);
      render(<TicketsPage />);
      await screen.findByTestId('ticket-row-tk-healthy');
      act(() => useTicketSessionStore.setState(
        (surface === 'page' ? { pageTicketId: healthy.id } : { carried: { ticketId: healthy.id } }) as never,
      ));
      const fetches = ticketFetchUrls().length;
      act(() => announceTicketRepliesArrived({ 'tk-healthy': 1 }));
      expect(screen.queryByTestId('ticket-row-unread-tk-healthy')).toBeNull();
      act(() => announceTicketRepliesArrived({ 'tk-healthy': 1, 'tk-risk': 1 }));
      expect(screen.queryByTestId('ticket-row-unread-tk-healthy')).toBeNull();
      expect(screen.getByTestId('ticket-row-unread-tk-risk')).toHaveTextContent('1');
      // Only the arrival for another ticket reconciles.
      await waitFor(() => expect(ticketFetchUrls()).toHaveLength(fetches + 1));
    });

    it('brings a newly replied ticket into the Unread replies view', async () => {
      window.location.hash = '#unreadReplies=1';
      let listed: TicketSummary[] = [{ ...atRisk, unreadReplies: 1 }];
      mockListApi(() => listed);
      render(<TicketsPage />);
      await screen.findByTestId('ticket-row-tk-risk');
      const fetches = ticketFetchUrls().length;
      listed = [{ ...atRisk, unreadReplies: 2 }, { ...healthy, unreadReplies: 1 }];
      act(() => announceTicketRepliesArrived({ 'tk-healthy': 1, 'tk-risk': 1 }));
      expect(screen.getByTestId('ticket-row-unread-tk-risk')).toHaveTextContent('2');
      expect(await screen.findByTestId('ticket-row-unread-tk-healthy')).toHaveTextContent('1');
      expect(ticketFetchUrls()).toHaveLength(fetches + 1);
      expect(ticketFetchUrls().at(-1)).toContain('unreadReplies=true');
    });
  });

  it('lists a resolved ticket with an unread reply in the open tab, by its status, and keeps it over a live update', async () => {
    window.location.hash = '#queue=open&unreadReplies=1';
    const resolved: TicketSummary = { ...healthy, status: 'resolved', unreadReplies: 1 };
    mockListApi([resolved, { ...atRisk, unreadReplies: 1 }]);
    render(<TicketsPage />);
    expect(await screen.findByTestId('ticket-status-chip-tk-healthy')).toHaveTextContent('Resolved');
    expect(screen.getByTestId('ticket-row-unread-tk-healthy')).toHaveTextContent('1');
    expect(ticketFetchUrls().at(-1)).toContain('statusGroup=open&unreadReplies=true');

    act(() => announceTicketRepliesArrived({ 'tk-healthy': 1 }));
    expect(screen.getByTestId('ticket-row-unread-tk-healthy')).toHaveTextContent('2');
    // The reconcile brings the server's count, and the row stays.
    await waitFor(() => expect(screen.getByTestId('ticket-row-unread-tk-healthy')).toHaveTextContent('1'));
    expect(screen.getByTestId('ticket-status-chip-tk-healthy')).toHaveTextContent('Resolved');
    act(() => useTicketSessionStore.setState({ repliesRead: { ticketId: healthy.id, at: Date.now() } }));
    expect(screen.getByTestId('ticket-status-chip-tk-healthy')).toHaveTextContent('Resolved');
    expect(screen.queryByTestId('ticket-row-unread-tk-healthy')).toBeNull();
  });

  it('asks for the counts only for a person who may read tickets, once that is known', async () => {
    mockListApi([healthy]);
    const counts = () => fetchMock.mock.calls.filter(([url]) => url === '/tickets/stats').length;
    authState.permissions = undefined;
    const view = render(<TicketsPage />);
    await screen.findByTestId('ticket-row-tk-healthy');
    expect(counts()).toBe(0);
    authState.permissions = [{ resource: 'devices', action: 'read' }];
    view.rerender(<TicketsPage />);
    await act(async () => {});
    expect(counts()).toBe(0);
    authState.permissions = [{ resource: 'tickets', action: 'read' }];
    view.rerender(<TicketsPage />);
    await waitFor(() => expect(counts()).toBe(1));
  });

  describe('without the right to read tickets', () => {
    const DEVICES = { resource: 'devices', action: 'read' };
    const ASKED = ['/tickets', '/ticket-categories', '/users'];
    const asked = () => [
      ...ASKED.filter((path) => fetchMock.mock.calls.some(([url]) => String(url).split('?')[0] === path)),
      ...(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/ticket-config/email-inbound')) ? ['mail'] : []),
      ...(fetchConfigMock.mock.calls.length > 0 ? ['config'] : []),
    ];
    const ALL = [...ASKED, 'mail', 'config'];
    afterEach(() => { readAccount.mockReset(); readAccount.mockImplementation(async () => {}); });
    /** What the account holds now. The stored list may be older. */
    const accountHolds = (...permissions: Perm[]) => readAccount.mockImplementation(async () => { authState.permissions = permissions; });

    it('asks for nothing that would be refused, and says that there is no access', async () => {
      mockListApi([healthy]);
      authState.permissions = [DEVICES];
      accountHolds(DEVICES);
      render(<TicketsPage />);
      expect(await screen.findByTestId('tickets-error')).toHaveTextContent('Access denied');
      expect(asked()).toEqual([]);
      expect(readAccount).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('tickets-empty')).toBeNull();
    });

    it('a link to the mail queue ends there too, not in a page that loads for ever', async () => {
      window.location.hash = '#queue=review';
      mockListApi([healthy]);
      authState.permissions = [DEVICES];
      accountHolds(DEVICES);
      render(<TicketsPage />);
      expect(await screen.findByTestId('tickets-error')).toHaveTextContent('Access denied');
      expect(asked()).toEqual([]);
    });

    it('a link to one ticket by its number looks for nothing either', async () => {
      window.location.hash = '#T-1001';
      mockListApi([healthy]);
      authState.permissions = [DEVICES];
      accountHolds(DEVICES);
      render(<TicketsPage />);
      await waitFor(() => expect(readAccount).toHaveBeenCalled());
      await act(async () => {});
      expect(asked()).toEqual([]);
      expect(document.body).toHaveTextContent('Access denied');
    });

    it('the mail queue has a right of its own: who holds it is still asked for', async () => {
      mockListApi([healthy]);
      authState.permissions = [{ resource: 'tickets', action: 'email_review' }];
      accountHolds({ resource: 'tickets', action: 'email_review' });
      render(<TicketsPage />);
      await screen.findByTestId('tickets-error');
      expect(asked()).toEqual(['mail']);
    });

    it('a right given since the sign-in counts: everything waits for the account, and is then asked for', async () => {
      mockListApi([healthy]);
      let arrive!: () => void;
      readAccount.mockImplementation(() => new Promise<void>((resolve) => {
        arrive = () => { authState.permissions = [{ resource: 'tickets', action: 'read' }]; resolve(); };
      }));
      authState.permissions = [DEVICES];
      render(<TicketsPage />);
      await act(async () => {});
      expect(asked()).toEqual([]);
      expect(screen.queryByTestId('tickets-error')).toBeNull();
      await act(async () => arrive());
      await screen.findByTestId('ticket-row-tk-healthy');
      expect(asked()).toEqual(ALL);
    });

    it.each([['not known yet', undefined], ['of an account that cannot be read', [DEVICES]]])('with permissions %s the server decides', async (_name, permissions) => {
      mockListApi([healthy]);
      authState.permissions = permissions;
      render(<TicketsPage />);
      await screen.findByTestId('ticket-row-tk-healthy');
      expect(asked()).toEqual(ALL);
    });
  });

  it('shows "Import tickets" only to a partner-scope, partner-wide admin who may edit organizations (#8313)', async () => {
    mockListApi([healthy]);
    const permissionsBefore = authState.permissions;
    authState.permissions = [{ resource: 'organizations', action: 'read' }, { resource: 'organizations', action: 'write' }];
    authState.canManagePartnerWide = true;
    const { unmount } = render(<TicketsPage />);
    await screen.findByTestId('ticket-row-tk-healthy');
    expect(screen.getByTestId('tickets-import-button')).toHaveAttribute('href', '/tickets/import');
    unmount();

    // The import changes organizations: whoever only reads them has no button.
    authState.permissions = [{ resource: 'organizations', action: 'read' }];
    const reader = render(<TicketsPage />);
    await screen.findAllByTestId('ticket-row-tk-healthy');
    expect(screen.queryByTestId('tickets-import-button')).toBeNull();
    reader.unmount();
    authState.permissions = [{ resource: '*', action: '*' }];

    // A partner user with selected-org access: no button.
    authState.canManagePartnerWide = false;
    const second = render(<TicketsPage />);
    await screen.findAllByTestId('ticket-row-tk-healthy');
    expect(screen.queryByTestId('tickets-import-button')).toBeNull();
    second.unmount();

    // A system or organization session: no button, whatever the flag says.
    authState.canManagePartnerWide = true;
    for (const scope of ['system', 'organization'] as const) {
      mockGetJwtClaims.mockReturnValue({ scope, orgId: scope === 'organization' ? 'org-1' : null, partnerId: null });
      const view = render(<TicketsPage />);
      await screen.findAllByTestId('ticket-row-tk-healthy');
      expect(screen.queryByTestId('tickets-import-button')).toBeNull();
      view.unmount();
    }
    authState.canManagePartnerWide = undefined;
    authState.permissions = permissionsBefore;
  });

  it('breaching tab requests slaState=breaching from the API', async () => {
    // The server owns the breaching definition (breached ∪ at-risk, pause-aware).
    // Returning the healthy row from the slaState=breaching request proves the
    // client renders rows as-is, with no client-side slaState filtering.
    mockListApi((url) => (url.includes('slaState=breaching') ? [healthy, atRisk, breached] : [healthy]));
    render(<TicketsPage />);

    await screen.findByTestId('ticket-row-tk-healthy');

    await selectTicketsTab('breaching');

    await waitFor(() => {
      expect(ticketFetchUrls().at(-1)).toContain('slaState=breaching');
    });
    expect(ticketFetchUrls().at(-1)).toContain('statusGroup=open');

    await screen.findByTestId('ticket-row-tk-risk');
    expect(screen.getByTestId('ticket-row-tk-breach')).toBeInTheDocument();
    // Server-returned rows render unfiltered — the old client-side slaState() filter is gone.
    expect(screen.getByTestId('ticket-row-tk-healthy')).toBeInTheDocument();
  });

  it('breaching tab badge shows breached + atRisk from /tickets/stats', async () => {
    mockListApi([healthy], { stats: { data: { open: 3, unassigned: 1, mine: 0, breached: 2, atRisk: 3 } } });
    render(<TicketsPage />);

    await screen.findByTestId('ticket-row-tk-healthy');

    await waitFor(() => {
      openMore();
      expect(screen.getByTestId('tickets-tab-breaching')).toHaveTextContent('5');
    });
  });

  it('renders the error state (not the onboarding empty state) when the list fetch fails', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/tickets/stats') return makeJsonResponse(STATS);
      throw new Error('network down');
    });
    render(<TicketsPage />);

    await screen.findByTestId('tickets-error');
    expect(screen.queryByTestId('tickets-empty')).toBeNull();
    expect(screen.getByTestId('tickets-error-retry')).toBeInTheDocument();
  });

  it('an empty result with a search term shows the queue empty state, not onboarding', async () => {
    mockListApi([]);
    render(<TicketsPage />);

    // No tickets, open tab, no search: onboarding empty state.
    await screen.findByTestId('tickets-empty');

    fireEvent.change(screen.getByTestId('tickets-search-input'), { target: { value: 'printer' } });

    await screen.findByTestId('tickets-queue-empty');
    expect(screen.queryByTestId('tickets-empty')).toBeNull();
  });

  it('selects the ticket matching the location hash', async () => {
    window.location.hash = '#T-2026-0002';
    mockListApi([healthy, atRisk, breached]);
    render(<TicketsPage />);

    await screen.findByTestId('ticket-row-tk-risk');

    await waitFor(() => {
      expect(screen.getByTestId('ticket-row-tk-risk')).toHaveAttribute('aria-selected', 'true');
    });
    expect(screen.getByTestId('ticket-row-tk-healthy')).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent('tk-risk');
  });

  it('does not auto-select another ticket when the hash names a ticket absent from the list, and says so', async () => {
    window.location.hash = '#T-2026-0099';
    mockListApi((url) => (url.includes('search=') ? [] : [healthy, atRisk, breached]));
    render(<TicketsPage />);

    await screen.findByTestId('ticket-row-tk-healthy');

    expect(await screen.findByTestId('tickets-deeplink-not-found')).toHaveTextContent('T-2026-0099');
    expect(screen.getByTestId('ticket-row-tk-healthy')).toHaveAttribute('aria-selected', 'false');
    expect(screen.queryByTestId('ticket-workbench-mock')).toBeNull();
    expect(window.location.hash).toBe('#T-2026-0099');
  });

  it('opens an absent-from-list ticket directly when the lookup by number finds it', async () => {
    window.location.hash = '#T-2026-0099';
    const closedOne = makeTicket({ id: 'tk-closed', internalNumber: 'T-2026-0099', status: 'closed', subject: 'Old one' });
    mockListApi((url) => (url.includes('search=') ? [closedOne] : [healthy, atRisk, breached]));
    render(<TicketsPage />);

    await waitFor(() => {
      expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent('tk-closed');
    });
    expect(screen.queryByTestId('tickets-deeplink-not-found')).toBeNull();
    expect(screen.getByTestId('ticket-row-tk-healthy')).toHaveAttribute('aria-selected', 'false');
  });

  it.each([
    ['not in the list', 't-2026-0044', (url: string) => url.includes('search=')],
    ['in the list', 't-2026-0044', () => true],
  ])('a number in lower case opens the ticket when it is %s', async (_name, key, answers) => {
    window.location.hash = `#${key}`;
    const wanted = makeTicket({ id: 'tk-44', internalNumber: 'T-2026-0044', subject: 'Lower case' });
    mockListApi((url) => (answers(url) ? [wanted] : [healthy]));
    render(<TicketsPage />);
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent('tk-44'));
    // It stays: the held ticket is not let go again because the address spells it differently.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent('tk-44');
    expect(screen.queryByTestId('tickets-focus-loading')).toBeNull();
  });

  it('picking a priority adds priority= to the fetch and re-renders from the result', async () => {
    mockListApi((url) => (url.includes('priority=high') ? [atRisk] : [healthy, atRisk, breached]));
    render(<TicketsPage />);

    await screen.findByTestId('ticket-row-tk-healthy');

    filterBy('priority', 'high');

    await waitFor(() => {
      expect(ticketFetchUrls().at(-1)).toContain('priority=high');
    });
    await waitFor(() => {
      expect(screen.queryByTestId('ticket-row-tk-healthy')).toBeNull();
    });
    expect(screen.getByTestId('ticket-row-tk-risk')).toBeInTheDocument();
  });

  it('renders no page-local org filter — org scoping belongs to the header switcher', async () => {
    mockListApi([healthy]);
    render(<TicketsPage />);

    await screen.findByTestId('ticket-row-tk-healthy');
    // Wait for the filter-options effect to settle (categories rendered).
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => u === '/users')).toBe(true));

    expect(screen.queryByTestId('tickets-filter-org')).toBeNull();
    // No list requests carry a page-chosen orgId (the header's context is
    // injected by fetchWithAuth, not by this page).
    expect(ticketFetchUrls().every((u) => !u.includes('orgId='))).toBe(true);
  });

  it('assignee is absent when the user list is refused', async () => {
    mockListApi([healthy], { usersFail: true });
    render(<TicketsPage />);
    await screen.findByTestId('ticket-row-tk-healthy');
    fireEvent.click(screen.getByTestId('tickets-filter-bar-add'));
    // The category has loaded, so the user list has been answered too.
    await screen.findByTestId('tickets-filter-bar-field-category');
    expect(screen.queryByTestId('tickets-filter-bar-field-assignee')).toBeNull();
  });

  it('offers the assignee when the users load, and not on a tab that sets it', async () => {
    mockListApi([healthy]);
    render(<TicketsPage />);
    await screen.findByTestId('ticket-row-tk-healthy');
    fireEvent.click(screen.getByTestId('tickets-filter-bar-add'));
    await screen.findByTestId('tickets-filter-bar-field-assignee');
    fireEvent.click(screen.getByTestId('tickets-tab-mine'));
    await waitFor(() => expect(screen.queryByTestId('tickets-filter-bar-field-assignee')).toBeNull());
  });

  describe('queue sort control', () => {
    it('passes the comment anchor to the focused workbench and clears it on sort', async () => {
      window.location.hash = '#T-2026-0001&comment=c1';
      mockListApi([healthy]);
      render(<TicketsPage />);

      await waitFor(() => expect(lastWorkbenchProps()).toMatchObject({
        ticketId: healthy.id, focusCommentId: 'c1'
      }));
      fireEvent.change(screen.getByTestId('ticket-sort'), { target: { value: 'newest' } });
      await waitFor(() => expect(window.location.hash).toBe('#T-2026-0001&sort=newest'));
      expect(lastWorkbenchProps().focusCommentId).toBeNull();
    });

    it('sort select passes sort=newest to the API and persists in the location hash', async () => {
      mockListApi([healthy, atRisk, breached]);
      render(<TicketsPage />);

      await screen.findByTestId('ticket-row-tk-healthy');
      // The board opens nothing on its own: the hash carries only the sort.
      expect(window.location.hash).toBe('');

      fireEvent.change(screen.getByTestId('ticket-sort'), { target: { value: 'newest' } });

      await waitFor(() => {
        expect(ticketFetchUrls().at(-1)).toContain('sort=newest');
      });
      expect(window.location.hash).toBe('#sort=newest');

      // With a ticket in focus, the sort coexists with the focus key.
      fireEvent.click(screen.getByTestId('ticket-row-tk-healthy'));
      await waitFor(() => expect(window.location.hash).toBe('#T-2026-0001&sort=newest'));
    });

    it('Recently updated sort passes sort=updated to the API and persists in the hash (#12064)', async () => {
      mockListApi([healthy, atRisk, breached]);
      render(<TicketsPage />);
      await screen.findByTestId('ticket-row-tk-healthy');
      fireEvent.change(screen.getByTestId('ticket-sort'), { target: { value: 'updated' } });
      await waitFor(() => expect(ticketFetchUrls().at(-1)).toContain('sort=updated'));
      expect(window.location.hash).toBe('#sort=updated');
    });

    it('restores sort and selection from a combined hash on load', async () => {
      window.location.hash = '#T-2026-0002&sort=oldest';
      mockListApi([healthy, atRisk, breached]);
      render(<TicketsPage />);

      await screen.findByTestId('ticket-row-tk-risk');

      // SSR-safe hash adoption (#2421): the first render uses the 'triage'
      // default, then useHashState adopts the hash pre-paint and the list
      // effect refetches with sort=oldest (fetchSeq drops the stale response).
      // Assert on the fetch that wins, not the seed fetch.
      await waitFor(() => {
        expect(ticketFetchUrls().at(-1)).toContain('sort=oldest');
      });
      expect(screen.getByTestId('ticket-sort')).toHaveValue('oldest');
      await waitFor(() => {
        expect(screen.getByTestId('ticket-row-tk-risk')).toHaveAttribute('aria-selected', 'true');
      });
    });

    it('defaults to triage and omits the sort param (server default order)', async () => {
      mockListApi([healthy]);
      render(<TicketsPage />);

      await screen.findByTestId('ticket-row-tk-healthy');

      expect(screen.getByTestId('ticket-sort')).toHaveValue('triage');
      expect(ticketFetchUrls().at(0)).not.toContain('sort=');
    });
  });

  describe('ticket type filter (hash state, #7900)', () => {
    it('#type=problem preselects the filter, sends ticketType=problem, and is not read as a selection', async () => {
      window.location.hash = '#type=problem';
      mockListApi([healthy, atRisk]);
      render(<TicketsPage />);

      await screen.findByTestId('ticket-row-tk-healthy');
      await waitFor(() => {
        expect(ticketFetchUrls().at(-1)).toContain('ticketType=problem');
      });
      expect(chip('type')).toHaveTextContent('Problem');
      // The `type=` segment is never read as a ticket to focus.
      expect(screen.queryByTestId('tickets-focus')).toBeNull();
      expect(screen.getByTestId('ticket-row-tk-healthy')).toHaveAttribute('aria-selected', 'false');
      expect(window.location.hash).toBe(`#${filtersParam({ type: 'problem' })}`);
    });

    it('keeps selection, sort and type from a combined hash', async () => {
      window.location.hash = '#T-2026-0002&sort=oldest&type=change';
      mockListApi([healthy, atRisk]);
      render(<TicketsPage />);

      await screen.findByTestId('ticket-row-tk-risk');
      await waitFor(() => {
        expect(screen.getByTestId('ticket-row-tk-risk')).toHaveAttribute('aria-selected', 'true');
      });
      expect(ticketFetchUrls().at(-1)).toContain('ticketType=change');
      expect(ticketFetchUrls().at(-1)).toContain('sort=oldest');
      expect(chip('type')).toHaveTextContent('Change');
    });

    it('resolves a repeated type= segment the way the sidebar does (the last one)', async () => {
      window.location.hash = '#type=change&type=problem';
      mockListApi([healthy]);
      render(<TicketsPage />);
      await screen.findByTestId('ticket-row-tk-healthy');
      expect(chip('type')).toHaveTextContent('Problem');
    });

    it('a type nobody can read holds the list and says so; the linked ticket still opens', async () => {
      window.location.hash = '#T-2026-0001&type=banana';
      mockListApi([healthy]);
      render(<TicketsPage />);
      await waitFor(() => expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent('tk-healthy'));
      expect(screen.getByTestId('tickets-filter-held')).toBeInTheDocument();
      // The only read is the look-up of the ticket by its number.
      expect(ticketFetchUrls()).toEqual(['/tickets?search=T-2026-0001&showMerged=true&limit=100']);
      fireEvent.click(screen.getByTestId('tickets-filter-held-clear'));
      await screen.findByTestId('ticket-row-tk-healthy');
      expect(window.location.hash).toBe('#T-2026-0001');
    });

    it('the filter rewrites the hash (keeping selection and sort), refetches, and notifies the sidebar', async () => {
      window.location.hash = '#T-2026-0001&sort=newest';
      mockListApi([healthy, atRisk]);
      const urlChange = vi.fn();
      window.addEventListener('breeze:urlchange', urlChange);
      try {
        render(<TicketsPage />);
        await screen.findByTestId('ticket-row-tk-healthy');
        urlChange.mockClear();

        filterBy('type', 'service_request');

        await waitFor(() => {
          expect(ticketFetchUrls().at(-1)).toContain('ticketType=service_request');
        });
        expect(window.location.hash).toBe(`#T-2026-0001&sort=newest&${filtersParam({ type: 'service_request' })}`);
        expect(urlChange).toHaveBeenCalled();

        // "All" must OMIT the param (a blank ticketType= is a 400).
        removeChip('type');
        await waitFor(() => {
          expect(ticketFetchUrls().at(-1)).not.toContain('ticketType');
        });
        expect(window.location.hash).toBe('#T-2026-0001&sort=newest');
      } finally {
        window.removeEventListener('breeze:urlchange', urlChange);
      }
    });

    it('keeps the type when the sort changes, and drops it when the hash is cleared', async () => {
      window.location.hash = '#type=problem';
      mockListApi([healthy]);
      render(<TicketsPage />);
      await screen.findByTestId('ticket-row-tk-healthy');

      fireEvent.change(screen.getByTestId('ticket-sort'), { target: { value: 'newest' } });
      await waitFor(() => expect(window.location.hash).toBe(`#sort=newest&${filtersParam({ type: 'problem' })}`));
      expect(ticketFetchUrls().at(-1)).toContain('ticketType=problem');

      // Back to "all tickets": a hash with no type segment resets the filter.
      window.location.hash = '#T-2026-0001';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
      await waitFor(() => expect(chip('type')).toBeNull());
      await waitFor(() => expect(ticketFetchUrls().at(-1)).not.toContain('ticketType'));
    });

    it('a hashchange (sidebar nav click while on the page) updates the filter without remount', async () => {
      mockListApi([healthy]);
      render(<TicketsPage />);
      await screen.findByTestId('ticket-row-tk-healthy');
      expect(chip('type')).toBeNull();
      // No auto-select writes the hash on mount any more (#8880's gap is gone).
      expect(window.location.hash).toBe('');

      window.location.hash = '#type=incident';
      window.dispatchEvent(new HashChangeEvent('hashchange'));

      await waitFor(() => {
        expect(chip('type')).toHaveTextContent('Incident');
      });
      await waitFor(() => {
        expect(ticketFetchUrls().at(-1)).toContain('ticketType=incident');
      });
      // The short form becomes the bar's own, and stays; the sidebar reads both.
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
      expect(window.location.hash).toBe(`#${filtersParam({ type: 'incident' })}`);
      expect(chip('type')).toHaveTextContent('Incident');
      expect(ticketFetchUrls().at(-1)).toContain('ticketType=incident');
    });

    it('counts as an active filter and clear-filters removes it from the hash', async () => {
      window.location.hash = '#type=problem';
      mockListApi((url) => (url.includes('ticketType=') ? [] : [healthy]));
      render(<TicketsPage />);

      await screen.findByTestId('tickets-queue-empty');
      // Filtered-empty (not onboarding) proves filtersActive counts the type filter.
      expect(screen.queryByTestId('tickets-empty')).toBeNull();

      fireEvent.click(screen.getByTestId('tickets-filters-clear'));

      await screen.findByTestId('ticket-row-tk-healthy');
      expect(ticketFetchUrls().at(-1)).not.toContain('ticketType');
      expect(window.location.hash).toBe('');
    });
  });

  // #8682 sweep: the page also WRITES the hash from React state (auto-select,
  // select, sort, type). An external hash change (sidebar click, bookmark,
  // back/forward, typed URL) must win; the page must not rewrite it back from
  // state that has not caught up with the URL yet.
  describe('external hash changes win over the queue\'s own hash writer (#8682 sweep)', () => {
    // problem → [healthy], change → [atRisk], untyped → all three.
    const byType = (url: string) =>
      url.includes('ticketType=problem') ? [healthy]
        : url.includes('ticketType=change') ? [atRisk]
          : [healthy, atRisk, breached];

    /**
     * Browser fidelity shim. React gives `hashchange` DiscreteEventPriority
     * (SyncLane, flushed in a microtask), and a browser runs a microtask
     * checkpoint after EACH listener of a natively dispatched event. So with
     * one listener per `useHashState` hook, a real browser renders + commits
     * (and runs sync-lane passive effects) after every listener, i.e. the page
     * sees selection, sort and type update one at a time. jsdom invokes all
     * listeners from one JS stack, so they batch and hide that. Wrapping each
     * hashchange listener in flushSync restores the per-listener commit.
     */
    function emulateBrowserPerListenerCommit(): () => void {
      const originalAdd = window.addEventListener;
      const originalRemove = window.removeEventListener;
      const wrapped = new Map<EventListenerOrEventListenerObject, EventListener>();
      window.addEventListener = function (this: Window, type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) {
        if (type === 'hashchange' && typeof listener === 'function') {
          const w: EventListener = (e) => flushSync(() => listener(e));
          wrapped.set(listener, w);
          return originalAdd.call(this, type, w, options);
        }
        return originalAdd.call(this, type, listener, options);
      } as typeof window.addEventListener;
      window.removeEventListener = function (this: Window, type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) {
        const w = wrapped.get(listener);
        return originalRemove.call(this, type, w ?? listener, options);
      } as typeof window.removeEventListener;
      return () => {
        window.addEventListener = originalAdd;
        window.removeEventListener = originalRemove;
      };
    }

    let restoreListeners: (() => void) | null = null;
    afterEach(() => {
      restoreListeners?.();
      restoreListeners = null;
    });

    async function mountOnProblemQueue() {
      history.replaceState({ index: 0, scrollX: 0, scrollY: 0 }, '', '/tickets#T-2026-0001&type=problem');
      mockListApi(byType);
      restoreListeners = emulateBrowserPerListenerCommit();
    }

    it('a native hash navigation to another ticket + sort is adopted, not rewritten back', async () => {
      await mountOnProblemQueue();
      render(<TicketsPage />);
      await waitFor(() => expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent('tk-healthy'));
      expect(chip('type')).toHaveTextContent('Problem');

      // Browser-native: jsdom fires a real (async) hashchange, no synthetic event.
      window.location.hash = '#T-2026-0003&sort=newest';

      await waitFor(() => expect(chip('type')).toBeNull());
      await waitFor(() => expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent('tk-breach'));
      expect(screen.getByTestId('ticket-sort')).toHaveValue('newest');
      expect(ticketFetchUrls().at(-1)).not.toContain('ticketType');
      expect(ticketFetchUrls().at(-1)).toContain('sort=newest');
      expect(window.location.hash).toBe('#T-2026-0003&sort=newest');
    });

    it('a sidebar-style typed link (Astro router installed) switches the queue to that type', async () => {
      await mountOnProblemQueue();
      const router = installAstroClientRouterStandIn();
      try {
        const user = userEvent.setup();
        render(
          <>
            <a href="/tickets#type=change" onClick={(e) => claimSamePageHashClick(e, '/tickets#type=change')}>
              Changes
            </a>
            <TicketsPage />
          </>
        );
        await waitFor(() => expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent('tk-healthy'));

        await user.click(screen.getByRole('link', { name: 'Changes' }));

        await waitFor(() => expect(chip('type')).toHaveTextContent('Change'));
        await waitFor(() => expect(ticketFetchUrls().at(-1)).toContain('ticketType=change'));
        // The typed link names no ticket, so the queue shows that board.
        await waitFor(() => expect(screen.queryByTestId('tickets-focus')).toBeNull());
        expect(screen.queryByTestId('ticket-workbench-mock')).toBeNull();
        expect(window.location.hash).toBe(`#${filtersParam({ type: 'change' })}`);
        expect(router.intercepted).toHaveLength(0);
      } finally {
        router.uninstall();
      }
    });
  });

  describe('queue keyboard and screen-reader feedback', () => {
    // The board loads with no active row; j makes the first one active.
    const settleOnFirstRow = async () => {
      await screen.findByTestId('ticket-row-tk-healthy');
      resetTypingCadence();
      fireEvent.keyDown(document.body, { key: 'j' });
      await waitFor(() => expect(screen.getByTestId('ticket-row-tk-healthy')).toHaveAttribute('aria-selected', 'true'));
    };

    it('j/k move DOM focus with the selection and announce the ticket politely', async () => {
      mockListApi([healthy, atRisk, breached]);
      render(<TicketsPage />);
      await screen.findByTestId('ticket-row-tk-healthy');
      const announcer = screen.getByTestId('tickets-queue-announcer');
      expect(announcer).toHaveAttribute('role', 'status');
      // Loading the board is not a user move: no active row, no announcement, no focus theft.
      expect(announcer).toBeEmptyDOMElement();
      expect(document.body).toHaveFocus();

      fireEvent.keyDown(document.body, { key: 'j' });
      await waitFor(() => expect(screen.getByTestId('ticket-row-tk-healthy')).toHaveFocus());
      expect(announcer).toHaveTextContent('T-2026-0001 Healthy ticket, Normal priority');

      resetTypingCadence();
      fireEvent.keyDown(document.activeElement!, { key: 'j' });
      await waitFor(() => expect(screen.getByTestId('ticket-row-tk-risk')).toHaveAttribute('aria-selected', 'true'));
      await waitFor(() => expect(screen.getByTestId('ticket-row-tk-risk')).toHaveFocus());
      expect(announcer).toHaveTextContent('T-2026-0002 At-risk ticket, Normal priority');

      resetTypingCadence();
      fireEvent.keyDown(document.activeElement!, { key: 'j' });
      await waitFor(() => expect(screen.getByTestId('ticket-row-tk-breach')).toHaveFocus());
      expect(announcer).toHaveTextContent('T-2026-0003 Breached ticket, Normal priority, SLA breached');

      resetTypingCadence();
      fireEvent.keyDown(document.activeElement!, { key: 'k' });
      await waitFor(() => expect(screen.getByTestId('ticket-row-tk-risk')).toHaveFocus());
      // Moving the active row never opens a ticket.
      expect(screen.queryByTestId('ticket-workbench-mock')).toBeNull();
      // Roving tab stop follows the active row.
      expect(screen.getByTestId('ticket-row-tk-risk')).toHaveAttribute('tabindex', '0');
      expect(screen.getByTestId('ticket-row-tk-breach')).toHaveAttribute('tabindex', '-1');
    });

    it('x adds and removes the active ticket from the bulk selection and says so', async () => {
      mockListApi([healthy, atRisk, breached]);
      render(<TicketsPage />);
      await settleOnFirstRow();

      resetTypingCadence();
      fireEvent.keyDown(document.body, { key: 'x' });
      await waitFor(() => expect(screen.getByTestId('tickets-bulk-bar')).toHaveTextContent('1 selected'));
      expect(screen.getByTestId('ticket-row-tk-healthy')).toHaveAttribute('aria-checked', 'true');
      expect(screen.getByTestId('tickets-queue-announcer')).toHaveTextContent('1 selected');

      resetTypingCadence();
      fireEvent.keyDown(document.body, { key: 'x' });
      await waitFor(() => expect(screen.queryByTestId('tickets-bulk-bar')).toBeNull());
      expect(screen.getByTestId('ticket-row-tk-healthy')).toHaveAttribute('aria-checked', 'false');
    });

    it('Enter on a focused button belongs to the button, not to "open the ticket"', async () => {
      mockListApi([healthy, atRisk, breached]);
      render(<TicketsPage />);
      await settleOnFirstRow();
      const selectAll = screen.getByTestId('tickets-select-all-header');
      selectAll.focus();
      // fireEvent returns false when a handler called preventDefault — which
      // cancels the button's own Enter activation.
      expect(fireEvent.keyDown(selectAll, { key: 'Enter' })).toBe(true);
      expect(navigateTo).not.toHaveBeenCalled();
      expect(screen.queryByTestId('tickets-focus')).toBeNull();
    });

    it('offers the keyboard shortcuts card from the queue header', async () => {
      useUiStore.setState({ isShortcutsHelpOpen: false });
      mockListApi([healthy]);
      render(<TicketsPage />);
      const button = await screen.findByTestId('tickets-shortcuts-hint');
      expect(button).toHaveAccessibleName('Keyboard shortcuts');
      expect(button).toHaveAttribute('aria-keyshortcuts', '?');
      fireEvent.click(button);
      expect(useUiStore.getState().isShortcutsHelpOpen).toBe(true);
      useUiStore.setState({ isShortcutsHelpOpen: false });
    });
  });

  describe('bulk selection', () => {
    it('selecting two rows shows the bulk bar with "2 selected" without changing the workbench selection', async () => {
      mockListApi([healthy, atRisk, breached]);
      render(<TicketsPage />);

      await screen.findByTestId('ticket-row-tk-healthy');

      fireEvent.click(screen.getByTestId('ticket-select-tk-healthy'));
      fireEvent.click(screen.getByTestId('ticket-select-tk-risk'));

      expect(screen.getByTestId('tickets-bulk-bar')).toHaveTextContent('2 selected');
      // Checkbox clicks must NOT open a ticket (stopPropagation / sibling layout).
      expect(screen.queryByTestId('tickets-focus')).toBeNull();
      expect(window.location.hash).toBe('');
      expect(screen.getByTestId('ticket-row-tk-risk')).toHaveAttribute('aria-selected', 'false');
    });

    it('applying a status POSTs /tickets/bulk with both ids, toasts the aggregate, and clears the bar', async () => {
      mockListApi([healthy, atRisk, breached]);
      render(<TicketsPage />);

      await screen.findByTestId('ticket-row-tk-healthy');
      fireEvent.click(screen.getByTestId('ticket-select-tk-healthy'));
      fireEvent.click(screen.getByTestId('ticket-select-tk-risk'));

      chooseBulk('status', 'closed');
      fireEvent.click(screen.getByTestId('tickets-bulk-apply'));
      fireEvent.click(screen.getByTestId('tickets-bulk-question-confirm'));

      await waitFor(() => {
        const bulkCall = fetchMock.mock.calls.find((call) => String(call[0]) === '/tickets/bulk');
        expect(bulkCall).toBeTruthy();
        const body = JSON.parse(String((bulkCall![1] as RequestInit).body));
        expect(body).toEqual({
          ticketIds: expect.arrayContaining(['tk-healthy', 'tk-risk']),
          action: 'status',
          status: 'closed'
        });
        expect(body.ticketIds).toHaveLength(2);
      });

      await waitFor(() => {
        expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Status: 2 updated' });
      });
      await waitFor(() => {
        expect(screen.queryByTestId('tickets-bulk-bar')).toBeNull();
      });
    });

    it('applying an assignee POSTs action=assign; "Unassign" maps to assigneeId null', async () => {
      mockListApi([{ ...healthy, assignedTo: 'u-9', assigneeName: 'Kim' }, atRisk, breached]);
      render(<TicketsPage />);

      await screen.findByTestId('ticket-row-tk-healthy');
      fireEvent.click(screen.getByTestId('ticket-select-tk-healthy'));

      chooseBulk('assignee', 'unassign');
      fireEvent.click(screen.getByTestId('tickets-bulk-apply'));
      fireEvent.click(screen.getByTestId('tickets-bulk-question-confirm'));

      await waitFor(() => {
        const bulkCall = fetchMock.mock.calls.find((call) => String(call[0]) === '/tickets/bulk');
        expect(bulkCall).toBeTruthy();
        const body = JSON.parse(String((bulkCall![1] as RequestInit).body));
        expect(body).toEqual({ ticketIds: ['tk-healthy'], action: 'assign', assigneeId: null });
      });
    });

    it('keeps selections when switching tabs (count includes off-view rows)', async () => {
      // The unassigned tab returns a list that excludes both selected rows —
      // the selection (and its count) must survive anyway: POST /tickets/bulk
      // takes raw ids and doesn't care about tabs.
      mockListApi((url) => (url.includes('assignee=unassigned') ? [breached] : [healthy, atRisk, breached]));
      render(<TicketsPage />);

      await screen.findByTestId('ticket-row-tk-healthy');
      fireEvent.click(screen.getByTestId('ticket-select-tk-healthy'));
      fireEvent.click(screen.getByTestId('ticket-select-tk-risk'));
      expect(screen.getByTestId('tickets-bulk-bar')).toHaveTextContent('2 selected');

      await selectTicketsTab('unassigned');

      await waitFor(() => {
        expect(screen.queryByTestId('ticket-row-tk-healthy')).toBeNull();
      });
      // Both selected rows are off-view now; the bar still reports them.
      expect(screen.getByTestId('tickets-bulk-bar')).toHaveTextContent('2 selected');
    });

    it('clears selections when filters change', async () => {
      mockListApi([healthy, atRisk, breached]);
      render(<TicketsPage />);

      await screen.findByTestId('ticket-row-tk-healthy');
      fireEvent.click(screen.getByTestId('ticket-select-tk-healthy'));
      expect(screen.getByTestId('tickets-bulk-bar')).toBeInTheDocument();

      filterBy('priority', 'high');

      await waitFor(() => {
        expect(screen.queryByTestId('tickets-bulk-bar')).toBeNull();
      });
    });

    it('Clear empties a cross-tab selection spanning hidden rows', async () => {
      mockListApi((url) => (url.includes('assignee=unassigned') ? [breached] : [healthy, atRisk, breached]));
      render(<TicketsPage />);

      await screen.findByTestId('ticket-row-tk-healthy');
      fireEvent.click(screen.getByTestId('ticket-select-tk-healthy'));
      fireEvent.click(screen.getByTestId('ticket-select-tk-risk'));

      await selectTicketsTab('unassigned');
      await waitFor(() => {
        expect(screen.queryByTestId('ticket-row-tk-healthy')).toBeNull();
      });
      expect(screen.getByTestId('tickets-bulk-bar')).toHaveTextContent('2 selected');

      fireEvent.click(screen.getByTestId('tickets-bulk-clear'));
      await waitFor(() => {
        expect(screen.queryByTestId('tickets-bulk-bar')).toBeNull();
      });
    });

    it('Select all adds the visible rows without dropping off-view selections', async () => {
      mockListApi((url) => (url.includes('assignee=unassigned') ? [breached] : [healthy, atRisk]));
      render(<TicketsPage />);

      await screen.findByTestId('ticket-row-tk-healthy');
      fireEvent.click(screen.getByTestId('ticket-select-tk-healthy'));
      fireEvent.click(screen.getByTestId('ticket-select-tk-risk'));

      await selectTicketsTab('unassigned');
      await screen.findByTestId('ticket-row-tk-breach');

      fireEvent.click(screen.getByTestId('tickets-bulk-select-all'));
      // 2 off-view (open tab) + 1 visible = 3, not a replace-with-visible.
      expect(screen.getByTestId('tickets-bulk-bar')).toHaveTextContent('3 selected');
    });

    it('Clear empties the selection; Select all selects every visible row', async () => {
      mockListApi([healthy, atRisk, breached]);
      render(<TicketsPage />);

      await screen.findByTestId('ticket-row-tk-healthy');
      fireEvent.click(screen.getByTestId('ticket-select-tk-healthy'));

      fireEvent.click(screen.getByTestId('tickets-bulk-select-all'));
      expect(screen.getByTestId('tickets-bulk-bar')).toHaveTextContent('3 selected');

      fireEvent.click(screen.getByTestId('tickets-bulk-clear'));
      await waitFor(() => {
        expect(screen.queryByTestId('tickets-bulk-bar')).toBeNull();
      });
    });

    it('header select-all is reachable with zero selections and selects all visible rows', async () => {
      mockListApi([healthy, atRisk, breached]);
      render(<TicketsPage />);

      await screen.findByTestId('ticket-row-tk-healthy');
      // Confirm no bulk bar at zero selections.
      expect(screen.queryByTestId('tickets-bulk-bar')).toBeNull();

      // The header affordance must be present without any prior selection.
      const headerSelectAll = screen.getByTestId('tickets-select-all-header');
      expect(headerSelectAll).toBeInTheDocument();

      fireEvent.click(headerSelectAll);

      // All 3 visible rows should be selected and the bulk bar shows the count.
      expect(screen.getByTestId('tickets-bulk-bar')).toHaveTextContent('3 selected');
    });
  });

  it('active filter with empty results shows clear-filters; clicking resets and refetches', async () => {
    mockListApi((url) => (url.includes('priority=') ? [] : [healthy]));
    render(<TicketsPage />);

    await screen.findByTestId('ticket-row-tk-healthy');

    filterBy('priority', 'urgent');

    await screen.findByTestId('tickets-queue-empty');
    // Filtered-empty is the queue empty state, never the onboarding state.
    expect(screen.queryByTestId('tickets-empty')).toBeNull();

    fireEvent.click(screen.getByTestId('tickets-filters-clear'));

    await screen.findByTestId('ticket-row-tk-healthy');
    const lastUrl = ticketFetchUrls().at(-1) ?? '';
    expect(lastUrl).not.toContain('priority=');
    expect(lastUrl).not.toContain('orgId=');
    expect(lastUrl).not.toContain('categoryId=');
  });

  describe('search debounce', () => {
    it('coalesces rapid keystrokes — the intermediate value never hits the network', async () => {
      mockListApi([healthy]);
      render(<TicketsPage />);

      await screen.findByTestId('ticket-row-tk-healthy');
      const before = ticketFetchUrls().length;

      // Two changes within one tick (far inside the debounce window).
      fireEvent.change(screen.getByTestId('tickets-search-input'), { target: { value: 'p' } });
      fireEvent.change(screen.getByTestId('tickets-search-input'), { target: { value: 'pr' } });

      // The final value fetches once the debounce settles…
      await waitFor(() => {
        expect(ticketFetchUrls().some((u) => u.includes('search=pr'))).toBe(true);
      });
      // …and the intermediate "p" was coalesced away (would fire per-keystroke without debounce).
      expect(ticketFetchUrls().filter((u) => /[?&]search=p(&|$)/.test(u))).toHaveLength(0);
      // Exactly one extra list fetch resulted from the burst (not two).
      expect(ticketFetchUrls().length - before).toBe(1);
    });
  });

  describe('org-scope hygiene', () => {
    it('org-scoped session: does not fetch /orgs/organizations and hides the org filter select', async () => {
      mockGetJwtClaims.mockReturnValue({ scope: 'organization', orgId: 'org-1', partnerId: null });
      mockListApi([healthy]);
      render(<TicketsPage />);

      await screen.findByTestId('ticket-row-tk-healthy');
      // Give options effect time to settle.
      await waitFor(() => {
        expect(screen.queryByTestId('tickets-queue-loading')).toBeNull();
      });

      const allFetchUrls = fetchMock.mock.calls.map((call) => String(call[0]));
      expect(allFetchUrls.every((u) => !u.includes('/orgs/organizations'))).toBe(true);
      expect(screen.queryByTestId('tickets-filter-org')).toBeNull();
    });

    it('cold load: claims are null-scope at mount (memory-only token), org user still never fetches /orgs/organizations', async () => {
      // Simulate the token bootstrapping during the first authenticated fetches:
      // claims read null until any fetch has happened, organization afterwards.
      let tokenBootstrapped = false;
      mockGetJwtClaims.mockImplementation(() =>
        tokenBootstrapped
          ? { scope: 'organization', orgId: 'org-1', partnerId: null }
          : { scope: null, orgId: null, partnerId: null }
      );
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        tokenBootstrapped = true; // fetchWithAuth refreshes the access token
        if (url === '/tickets/stats') return makeJsonResponse(STATS);
        if (url.startsWith('/tickets?')) return makeJsonResponse({ data: [healthy] });
        if (url.startsWith('/orgs/organizations')) return makeJsonResponse(ORGS);
        if (url === '/ticket-categories') return makeJsonResponse(CATEGORIES);
        if (url === '/users') return makeJsonResponse(USERS);
        return makeJsonResponse({ error: 'unexpected' }, false, 404);
      });

      render(<TicketsPage />);
      await screen.findByTestId('ticket-row-tk-healthy');
      // Wait for the options effect to settle (categories rendered).
      await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => u === '/users')).toBe(true));

      const allFetchUrls = fetchMock.mock.calls.map((call) => String(call[0]));
      expect(allFetchUrls.every((u) => !u.includes('/orgs/organizations'))).toBe(true);
      expect(screen.queryByTestId('tickets-filter-org')).toBeNull();
    });

    it('partner scope: no /orgs/organizations fetch and no org filter (header owns org scoping)', async () => {
      mockListApi([healthy]);
      render(<TicketsPage />);

      await screen.findByTestId('ticket-row-tk-healthy');
      await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => u === '/users')).toBe(true));

      const allFetchUrls = fetchMock.mock.calls.map((call) => String(call[0]));
      expect(allFetchUrls.every((u) => !u.includes('/orgs/organizations'))).toBe(true);
      expect(screen.queryByTestId('tickets-filter-org')).toBeNull();
    });
  });

  it('offers for bulk assignment only people who can sign in', async () => {
    mockListApi([healthy]);
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (String(input) === '/users'
      ? makeJsonResponse({ data: [
        { id: 'u-on', name: 'Active Ann', email: 'a@test.com', status: 'active' },
        { id: 'u-off', name: 'Disabled Dan', email: 'd@test.com', status: 'disabled' },
        { id: 'u-inv', name: 'Invited Ivy', email: 'i@test.com', status: 'invited' },
      ] })
      : answer(input, init)));
    render(<TicketsPage />);
    fireEvent.click(await screen.findByTestId('ticket-select-tk-healthy'));
    fireEvent.change(screen.getByTestId('tickets-bulk-field'), { target: { value: 'assignee' } });
    const select = screen.getByTestId('tickets-bulk-value');
    await waitFor(() => expect(select).toHaveTextContent('Active Ann'));
    expect(select).not.toHaveTextContent('Disabled Dan');
    expect(select).not.toHaveTextContent('Invited Ivy');
  });

  describe('bulk outcome toasts', () => {
    it('partial result with skippedReasons shows a warning toast with counts and labels', async () => {
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/tickets/stats') return makeJsonResponse(STATS);
        if (url.startsWith('/tickets?')) return makeJsonResponse({ data: [healthy, atRisk] });
        if (url.startsWith('/orgs/organizations')) return makeJsonResponse(ORGS);
        if (url === '/ticket-categories') return makeJsonResponse(CATEGORIES);
        if (url === '/users') return makeJsonResponse(USERS);
        if (url === '/tickets/bulk') {
          return makeJsonResponse({ data: { updated: 0, skipped: 2, failed: 0, total: 2, skippedReasons: { OUT_OF_SCOPE: 1, INVALID_TRANSITION: 1 } } });
        }
        return makeJsonResponse({ error: 'unexpected' }, false, 404);
      });

      render(<TicketsPage />);
      await screen.findByTestId('ticket-row-tk-healthy');

      fireEvent.click(screen.getByTestId('ticket-select-tk-healthy'));
      fireEvent.click(screen.getByTestId('ticket-select-tk-risk'));
      chooseBulk('status', 'closed');
      fireEvent.click(screen.getByTestId('tickets-bulk-apply'));
      fireEvent.click(screen.getByTestId('tickets-bulk-question-confirm'));

      await waitFor(() => {
        expect(showToast).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'warning',
            message: expect.stringContaining('0 updated')
          })
        );
      });
      const call = showToast.mock.calls[0]?.[0] as { type: string; message: string };
      expect(call.message).toContain('0 updated, 2 skipped');
      expect(call.message).toContain('out of your scope');
      expect(call.message).toContain('invalid status change');
      // No failures → the failed segment is omitted entirely.
      expect(call.message).not.toContain('failed');
    });

    it('failed writes are reported distinctly from skips in the warning toast', async () => {
      mockListApi([healthy, atRisk, breached], {
        bulkResult: { data: { updated: 1, skipped: 1, failed: 1, total: 3, skippedReasons: { OUT_OF_SCOPE: 1 } } } as typeof BULK_RESULT
      });

      render(<TicketsPage />);
      await screen.findByTestId('ticket-row-tk-healthy');

      fireEvent.click(screen.getByTestId('ticket-select-tk-healthy'));
      fireEvent.click(screen.getByTestId('ticket-select-tk-risk'));
      fireEvent.click(screen.getByTestId('ticket-select-tk-breach'));
      chooseBulk('status', 'closed');
      fireEvent.click(screen.getByTestId('tickets-bulk-apply'));
      fireEvent.click(screen.getByTestId('tickets-bulk-question-confirm'));

      await waitFor(() => {
        expect(showToast).toHaveBeenCalledWith(
          expect.objectContaining({ type: 'warning', message: expect.stringContaining(', 1 failed') })
        );
      });
      const call = showToast.mock.calls[0]?.[0] as { type: string; message: string };
      expect(call.message).toContain('1 updated, 1 skipped, 1 failed');
      expect(call.message).toContain('out of your scope');
    });

    it('fully-successful bulk shows a success toast with updated count', async () => {
      // 3 selected, 3 updated — the toast count must come from the server response.
      mockListApi([healthy, atRisk, breached], { bulkResult: { data: { updated: 3, skipped: 0, failed: 0, total: 3 } } });
      render(<TicketsPage />);

      await screen.findByTestId('ticket-row-tk-healthy');
      fireEvent.click(screen.getByTestId('ticket-select-tk-healthy'));
      fireEvent.click(screen.getByTestId('ticket-select-tk-risk'));
      fireEvent.click(screen.getByTestId('ticket-select-tk-breach'));

      chooseBulk('status', 'closed');
      fireEvent.click(screen.getByTestId('tickets-bulk-apply'));
      fireEvent.click(screen.getByTestId('tickets-bulk-question-confirm'));

      await waitFor(() => {
        expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Status: 3 updated' });
      });
    });
  });

  describe('custom-status queue chips', () => {
    const CONFIG: TicketConfig = {
      statuses: [
        { id: 'st-open', name: 'Open', coreStatus: 'open', color: null, sortOrder: 0, isSystem: true, isActive: true },
        { id: 'st-waiting', name: 'Waiting on customer', coreStatus: 'pending', color: '#ffaa00', sortOrder: 1, isSystem: false, isActive: true }
      ],
      priorities: {
        urgent: { label: 'Urgent', responseSlaMinutes: null, resolutionSlaMinutes: null },
        high: { label: 'High', responseSlaMinutes: null, resolutionSlaMinutes: null },
        normal: { label: 'Normal', responseSlaMinutes: null, resolutionSlaMinutes: null },
        low: { label: 'Low', responseSlaMinutes: null, resolutionSlaMinutes: null }
      }
    };

    it('row chip prefers statusName over the core label and shows the color dot', async () => {
      fetchConfigMock.mockResolvedValue(CONFIG);
      const custom = makeTicket({
        id: 'tk-custom',
        internalNumber: 'T-2026-0009',
        subject: 'Custom status ticket',
        status: 'pending',
        statusName: 'Waiting on customer',
        statusColor: '#ffaa00'
      });
      mockListApi([custom]);
      render(<TicketsPage />);

      const row = await screen.findByTestId('ticket-row-tk-custom');
      await waitFor(() => {
        expect(row).toHaveTextContent('Waiting on customer');
      });
      // Core label is replaced, not appended.
      expect(row).not.toHaveTextContent('Pending');
      // The color dot renders an inline style accent.
      const dot = row.querySelector('span[style*="background"]');
      expect(dot).not.toBeNull();
    });

    it('falls back to the core label when statusName is null', async () => {
      fetchConfigMock.mockResolvedValue(CONFIG);
      const legacy = makeTicket({ id: 'tk-legacy', internalNumber: 'T-2026-0010', status: 'pending', statusName: null });
      mockListApi([legacy]);
      render(<TicketsPage />);

      await screen.findByTestId('ticket-row-tk-legacy');
      await waitFor(() => {
        expect(screen.getByTestId('ticket-status-chip-tk-legacy')).toHaveTextContent('Pending');
      });
    });

    it('shows no status chip for Open, the default', async () => {
      fetchConfigMock.mockResolvedValue(CONFIG);
      mockListApi([makeTicket({ id: 'tk-plain', internalNumber: 'T-2026-0011', status: 'open', statusName: null })]);
      render(<TicketsPage />);
      await screen.findByTestId('ticket-row-tk-plain');
      expect(screen.queryByTestId('ticket-status-chip-tk-plain')).toBeNull();
    });
  });

  // #9564: resolving from an open-only view used to drop the row on the
  // reconcile, and the auto-select effect then swapped the workbench to the
  // next ticket — the resolution note the user just wrote vanished.
  describe('keeps the resolved ticket in the workbench (#9564)', () => {
    async function resolveSelectedFromOpenView() {
      window.location.hash = '#T-2026-0001';
      let resolved = false;
      mockListApi((url) => (url.includes('statusGroup=closed') ? [{ ...healthy, status: 'resolved' }] : resolved ? [atRisk, breached] : [healthy, atRisk, breached]));
      render(<TicketsPage />);
      await waitFor(() => {
        expect(screen.getByTestId('ticket-row-tk-healthy')).toHaveAttribute('aria-selected', 'true');
      });
      const listCallsBefore = ticketFetchUrls().length;
      resolved = true;
      act(() => {
        lastWorkbenchProps().onTicketPatched?.('tk-healthy', { status: 'resolved' });
        lastWorkbenchProps().onChanged?.();
      });
      // The debounced reconcile refetches the list without the resolved row.
      await waitFor(() => expect(ticketFetchUrls().length).toBeGreaterThan(listCallsBefore));
      await waitFor(() => expect(screen.queryByTestId('ticket-row-tk-healthy')).toBeNull());
    }

    it('does not auto-select the next row when the resolved ticket drops out of the list', async () => {
      await resolveSelectedFromOpenView();
      // Give the auto-select effect every chance to run.
      await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
      expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent('tk-healthy');
      expect(window.location.hash).toBe('#T-2026-0001');
      expect(screen.getByTestId('ticket-row-tk-risk')).toHaveAttribute('aria-selected', 'false');
    });

    it('shows an inline "now under Closed" note whose link opens the Closed tab on that ticket', async () => {
      await resolveSelectedFromOpenView();
      const note = await screen.findByTestId('tickets-moved-to-closed');
      expect(note).toHaveTextContent(/Resolved/);
      expect(note).toHaveTextContent(/Closed/);
      fireEvent.click(screen.getByTestId('tickets-moved-to-closed-view'));
      await waitFor(() => expect(ticketFetchUrls().some((u) => u.includes('statusGroup=closed'))).toBe(true));
      await waitFor(() => {
        expect(screen.getByTestId('ticket-row-tk-healthy')).toHaveAttribute('aria-selected', 'true');
      });
      expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent('tk-healthy');
      expect(screen.queryByTestId('tickets-moved-to-closed')).toBeNull();
    });

    it('releases the hold when the held ticket is deleted from the workbench', async () => {
      await resolveSelectedFromOpenView();
      act(() => {
        lastWorkbenchProps().onDeleted?.('tk-healthy');
        lastWorkbenchProps().onChanged?.();
      });
      // The deleted ticket must not linger: the page goes back to the board.
      await waitFor(() => expect(screen.queryByTestId('tickets-focus')).toBeNull());
      expect(screen.queryByTestId('ticket-workbench-mock')).toBeNull();
      expect(window.location.hash).toBe('');
      expect(screen.queryByTestId('tickets-moved-to-closed')).toBeNull();
    });

    it('releases the hold after a bulk action', async () => {
      await resolveSelectedFromOpenView();
      // Bulk lives on the board.
      fireEvent.click(screen.getByTestId('ticket-focus-back'));
      await waitFor(() => expect(screen.queryByTestId('tickets-focus')).toBeNull());
      fireEvent.click(screen.getByTestId('ticket-select-tk-risk'));
      chooseBulk('status', 'closed');
      fireEvent.click(screen.getByTestId('tickets-bulk-apply'));
      fireEvent.click(screen.getByTestId('tickets-bulk-question-confirm'));
      await waitFor(() => expect(showToast).toHaveBeenCalled());
      // Re-opening the resolved ticket's key no longer finds the stale snapshot:
      // the page looks it up and, outside this view, says so.
      window.location.hash = '#T-2026-0001';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
      expect(await screen.findByTestId('tickets-deeplink-not-found')).toHaveTextContent('T-2026-0001');
      expect(screen.queryByTestId('ticket-workbench-mock')).toBeNull();
    });

    it('releases the held ticket once the user selects another row', async () => {
      await resolveSelectedFromOpenView();
      fireEvent.click(screen.getByTestId('ticket-row-tk-risk'));
      await waitFor(() => expect(screen.getByTestId('ticket-workbench-mock')).toHaveTextContent('tk-risk'));
      expect(screen.queryByTestId('tickets-moved-to-closed')).toBeNull();
    });
  });

  describe('pane refresh after bulk', () => {
    it('increments refreshToken on TicketWorkbench after a successful bulk apply', async () => {
      window.location.hash = '#T-2026-0001';
      mockListApi([healthy, atRisk, breached]);
      render(<TicketsPage />);

      await screen.findByTestId('ticket-row-tk-healthy');
      await waitFor(() => {
        expect(screen.getByTestId('ticket-workbench-mock')).toBeInTheDocument();
      });

      const tokenBefore = Number(screen.getByTestId('ticket-workbench-mock').getAttribute('data-refresh') ?? '0');

      fireEvent.click(screen.getByTestId('ticket-select-tk-healthy'));
      chooseBulk('status', 'closed');
      fireEvent.click(screen.getByTestId('tickets-bulk-apply'));
      fireEvent.click(screen.getByTestId('tickets-bulk-question-confirm'));

      await waitFor(() => {
        expect(showToast).toHaveBeenCalled();
      });

      await waitFor(() => {
        const tokenAfter = Number(screen.getByTestId('ticket-workbench-mock').getAttribute('data-refresh') ?? '0');
        expect(tokenAfter).toBeGreaterThan(tokenBefore);
      });
    });
  });

  // #7148: at 390px the tab row overflowed by 23px, and at 1024px the fixed
  // w-56 search box (sharing the tabs' flex row) was cut off by 94px. Tabs
  // moved onto the shared OverflowTabs component; the search box moved to
  // its own row below the tabs (full-width on mobile, right-aligned at lg+).
  describe('tab row overflow (#7148)', () => {
    it('renders the tabs as an OverflowTabs tablist and the search box on the filter row', async () => {
      mockListApi([healthy]);
      render(<TicketsPage />);
      await screen.findByTestId('ticket-row-tk-healthy');

      expect(screen.getByRole('tablist')).toBeInTheDocument();
      expect(screen.getByTestId('tickets-tab-mine')).toHaveAttribute('role', 'tab');

      const search = screen.getByTestId('tickets-search-input');
      expect(search.className).toContain('w-full');
      // The search box's row is not the tablist's row: it leads the filter row.
      expect(search.closest('[role="tablist"]')).toBeNull();
      expect(search.closest('[data-testid="tickets-filter-bar"]')).not.toBeNull();
    });

    // Code review (#7233): OverflowTabs' `count` prop renders via CountBadge,
    // which (a) hides on a falsy count and (b) always uses the amber
    // "needs attention" token — right for the Review queue's pending count,
    // wrong for these five plain informational counts (which used to render
    // as muted text, including "0", before this fix). Confirm the plain
    // counts still show via the label text, not the alert-styled badge.
    it('writes the count on a tab with its groups', async () => {
      mockListApi([healthy], { stats: { data: { open: 1200, unassigned: 1, mine: 0, breached: 1 } } });
      render(<TicketsPage />);
      await screen.findByTestId('ticket-row-tk-healthy');
      openMore();
      await waitFor(() => expect(screen.getByTestId('tickets-tab-open')).toHaveTextContent('1,200'));
    });

    it('shows plain informational tab counts (including zero) as label text, not an alert badge', async () => {
      mockListApi([healthy], { stats: { data: { open: 3, unassigned: 1, mine: 0, breached: 1 } } });
      render(<TicketsPage />);
      await screen.findByTestId('ticket-row-tk-healthy');

      await waitFor(() => {
        expect(screen.getByTestId('tickets-tab-mine')).toHaveTextContent('0');
      });
      expect(screen.getByTestId('tickets-tab-mine').querySelector('[class*="warning"]')).toBeNull();

      openMore();
      expect(screen.getByTestId('tickets-tab-open')).toHaveTextContent('3');
      expect(screen.getByTestId('tickets-tab-open').querySelector('[class*="warning"]')).toBeNull();
    });

    // #7233 review: with the active tab collapsed behind "More" (jsdom always
    // measures 0-width, so only the first tab — 'mine' — stays visible), the
    // trigger must relabel to the active tab, matching the pattern already
    // asserted for billing settings (PartnerBillingSettingsPage.test.tsx).
    it('relabels the "More" trigger to the active tab when it is collapsed', async () => {
      mockListApi([healthy]);
      render(<TicketsPage />);
      await screen.findByTestId('ticket-row-tk-healthy');

      // Default active tab is 'open', which starts collapsed behind "More".
      expect(screen.getByTestId('tickets-tab-more')).toHaveTextContent('All open');

      await selectTicketsTab('unassigned');
      expect(screen.getByTestId('tickets-tab-more')).toHaveTextContent('Unassigned');
    });
  });

  describe('inbound review queue tab', () => {
    it('hides the Review queue tab when the queue probe is forbidden (non-admin)', async () => {
      mockListApi([healthy]); // default: probe 403s
      render(<TicketsPage />);
      await screen.findByTestId('ticket-row-tk-healthy');
      // Give the probe a tick to resolve before asserting absence.
      await waitFor(() => { openMore(); expect(screen.getByTestId('tickets-tab-open')).toBeInTheDocument(); });
      expect(screen.queryByTestId('tickets-tab-review')).toBeNull();
    });

    it('shows the Review queue tab with a pending-count badge when the probe succeeds', async () => {
      mockListApi([healthy], { reviewTotal: 3 });
      render(<TicketsPage />);
      await screen.findByTestId('ticket-row-tk-healthy');
      openMore();
      await screen.findByTestId('tickets-tab-review');
      expect(screen.getByTestId('tickets-tab-review-count')).toHaveTextContent('3');
    });

    it('organization scope never probes the review queue and shows no Review tab (#13578)', async () => {
      mockGetJwtClaims.mockReturnValue({ scope: 'organization', orgId: 'o-1', partnerId: null });
      mockListApi([healthy], { reviewTotal: 3 });
      render(<TicketsPage />);
      await screen.findByTestId('ticket-row-tk-healthy');
      await waitFor(() => { openMore(); expect(screen.getByTestId('tickets-tab-open')).toBeInTheDocument(); });
      expect(fetchMock.mock.calls.some(([u]) => String(u).startsWith('/ticket-config/email-inbound'))).toBe(false);
      expect(screen.queryByTestId('tickets-tab-review')).toBeNull();
      expect(fetchConfigMock).not.toHaveBeenCalled();
    });

    it('omits the badge when there is nothing pending', async () => {
      mockListApi([healthy], { reviewTotal: 0 });
      render(<TicketsPage />);
      await screen.findByTestId('ticket-row-tk-healthy');
      openMore();
      await screen.findByTestId('tickets-tab-review');
      expect(screen.queryByTestId('tickets-tab-review-count')).toBeNull();
    });

    it('selecting the Review queue tab swaps in the review pane and hides the ticket filters', async () => {
      mockListApi([healthy], { reviewTotal: 2 });
      render(<TicketsPage />);
      await screen.findByTestId('ticket-row-tk-healthy');

      await selectTicketsTab('review');

      await screen.findByTestId('tickets-review-pane');
      expect(screen.getByTestId('inbound-review-queue-mock')).toBeInTheDocument();
      // The ticket filter bar and queue list are not rendered on the review tab.
      expect(screen.queryByTestId('tickets-filter-bar')).toBeNull();
      expect(screen.queryByTestId('ticket-row-tk-healthy')).toBeNull();
    });
  });

  describe('soft-delete + archived (tickets:manage)', () => {
    const grantManage = () => { authState.permissions = [{ resource: 'tickets', action: 'read' }, { resource: 'tickets', action: 'write' }, { resource: 'tickets', action: 'manage' }]; };

    it('hides the Archived tab and the bulk Delete button without tickets:manage', async () => {
      mockListApi([healthy, atRisk]);
      render(<TicketsPage />);

      await screen.findByTestId('ticket-row-tk-healthy');
      expect(screen.queryByTestId('tickets-tab-archived')).toBeNull();

      fireEvent.click(screen.getByTestId('ticket-select-tk-healthy'));
      // Bulk bar is present, but the Delete affordance is manage-gated.
      expect(screen.getByTestId('tickets-bulk-bar')).toBeInTheDocument();
      expect(screen.queryByTestId('tickets-bulk-delete')).toBeNull();
    });

    it('shows the Archived tab and bulk Delete for a manager', async () => {
      grantManage();
      mockListApi([healthy, atRisk]);
      render(<TicketsPage />);

      await screen.findByTestId('ticket-row-tk-healthy');
      openMore();
      expect(screen.getByTestId('tickets-tab-archived')).toBeInTheDocument();

      fireEvent.click(screen.getByTestId('ticket-select-tk-healthy'));
      expect(screen.getByTestId('tickets-bulk-delete')).toBeInTheDocument();
    });

    it('bulk delete confirms first, then POSTs action=delete and clears the bar', async () => {
      grantManage();
      mockListApi([healthy, atRisk, breached]);
      render(<TicketsPage />);

      await screen.findByTestId('ticket-row-tk-healthy');
      fireEvent.click(screen.getByTestId('ticket-select-tk-healthy'));
      fireEvent.click(screen.getByTestId('ticket-select-tk-risk'));

      // Clicking Delete opens the confirm dialog — no request yet.
      fireEvent.click(screen.getByTestId('tickets-bulk-delete'));
      expect(fetchMock.mock.calls.some((c) => String(c[0]) === '/tickets/bulk')).toBe(false);

      fireEvent.click(await screen.findByTestId('tickets-bulk-delete-confirm'));

      await waitFor(() => {
        const bulkCall = fetchMock.mock.calls.find((call) => String(call[0]) === '/tickets/bulk');
        expect(bulkCall).toBeTruthy();
        const body = JSON.parse(String((bulkCall![1] as RequestInit).body));
        expect(body).toEqual({ ticketIds: expect.arrayContaining(['tk-healthy', 'tk-risk']), action: 'delete' });
        expect(body.ticketIds).toHaveLength(2);
      });

      await waitFor(() => {
        expect(showToast).toHaveBeenCalledWith({ type: 'success', message: '2 deleted' });
      });
      await waitFor(() => {
        expect(screen.queryByTestId('tickets-bulk-bar')).toBeNull();
      });
    });

    it('Archived tab fetches ?deleted=only and restores a row', async () => {
      grantManage();
      const archived = makeTicket({ id: 'tk-arch', internalNumber: 'T-2026-0100', subject: 'Deleted ticket', deletedAt: minutesAgo(60 * 24 * 3) });
      mockListApi((url) => (url.includes('deleted=only') ? [archived] : [healthy]));
      render(<TicketsPage />);

      await screen.findByTestId('ticket-row-tk-healthy');
      await selectTicketsTab('archived');

      await waitFor(() => {
        expect(ticketFetchUrls().at(-1)).toContain('deleted=only');
      });
      const row = await screen.findByTestId('ticket-archived-row-tk-arch');
      expect(row).toHaveTextContent('deleted 3 days ago');
      // No workbench on the archived tab.
      expect(screen.queryByTestId('ticket-workbench-mock')).toBeNull();

      fireEvent.click(screen.getByTestId('ticket-restore-tk-arch'));

      await waitFor(() => {
        const restoreCall = fetchMock.mock.calls.find((call) => String(call[0]) === '/tickets/tk-arch/restore');
        expect(restoreCall).toBeTruthy();
        expect((restoreCall![1] as RequestInit).method).toBe('POST');
      });
      await waitFor(() => {
        expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Ticket restored' });
      });
    });
  });
});

describe('TicketsPage — merged tickets (#8972)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearHash();
    capturedWorkbenchProps.length = 0;
    authState.permissions = [{ resource: 'tickets', action: 'read' }, { resource: 'tickets', action: 'write' }];
    mockGetJwtClaims.mockReturnValue({ scope: 'partner', orgId: null, partnerId: 'p-1' });
    fetchConfigMock.mockResolvedValue(null);
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
  });

  it('"Show merged" sends showMerged=true and carries merged=1 in the hash; off removes both', async () => {
    mockListApi([healthy, atRisk]);
    render(<TicketsPage />);
    await screen.findByTestId('ticket-row-tk-healthy');
    fireEvent.click(screen.getByTestId('ticket-row-tk-healthy'));
    await waitFor(() => expect(window.location.hash).toBe('#T-2026-0001'));

    const toggle = screen.getByTestId('ticket-list-show-merged');
    expect(toggle).not.toBeChecked();
    expect(ticketFetchUrls().every((u) => !u.includes('showMerged'))).toBe(true);

    fireEvent.click(toggle);
    await waitFor(() => expect(ticketFetchUrls().at(-1)).toContain('showMerged=true'));
    expect(window.location.hash).toBe('#T-2026-0001&merged=1');
    expect(screen.getByTestId('ticket-list-show-merged')).toBeChecked();

    fireEvent.click(screen.getByTestId('ticket-list-show-merged'));
    await waitFor(() => expect(ticketFetchUrls().at(-1)).not.toContain('showMerged'));
    expect(window.location.hash).toBe('#T-2026-0001');
  });

  it('"Imported only" sends imported=true and carries imported=1 in the hash; off removes both (#8313)', async () => {
    mockListApi([healthy, atRisk]);
    render(<TicketsPage />);
    await screen.findByTestId('ticket-row-tk-healthy');
    const toggle = quick('imported');
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(ticketFetchUrls().every((u) => !u.includes('imported'))).toBe(true);

    fireEvent.click(toggle);
    await waitFor(() => expect(ticketFetchUrls().at(-1)).toContain('imported=true'));
    expect(window.location.hash).toBe(`#${filtersParam({ imported: true })}`);

    // Other hash writers keep the segment, and it composes with merged=1.
    fireEvent.click(screen.getByTestId('ticket-list-show-merged'));
    await waitFor(() => expect(window.location.hash).toBe(`#${filtersParam({ imported: true })}&merged=1`));
    fireEvent.click(screen.getByTestId('ticket-row-tk-healthy'));
    await waitFor(() => expect(window.location.hash).toBe(`#T-2026-0001&${filtersParam({ imported: true })}&merged=1`));

    fireEvent.click(quick('imported'));
    await waitFor(() => expect(ticketFetchUrls().at(-1)).not.toContain('imported'));
    expect(window.location.hash).toBe('#T-2026-0001&merged=1');
  });

  it('"Imported only" counts as a filter, and clearing the filters turns it off (#8313)', async () => {
    window.location.hash = '#imported=1';
    mockListApi((url) => (url.includes('imported=true') ? [] : [healthy]));
    render(<TicketsPage />);
    await screen.findByTestId('tickets-queue-empty');
    // Filtered-empty, not onboarding: filtersActive counts it.
    expect(screen.queryByTestId('tickets-empty')).toBeNull();
    fireEvent.click(screen.getByTestId('tickets-filters-clear'));
    await screen.findByTestId('ticket-row-tk-healthy');
    expect(ticketFetchUrls().at(-1)).not.toContain('imported');
    expect(window.location.hash).toBe('');
    expect(quick('imported')).toHaveAttribute('aria-pressed', 'false');
  });

  it.each([
    'unreadReplies', 'waitingForTechnician',
  ] as const)('writes %s to the hash and request and resets it with Clear filters', async (flag) => {
    mockListApi((url) => url.includes(`${flag}=true`) ? [] : [healthy]);
    render(<TicketsPage />);
    await screen.findByTestId('ticket-row-tk-healthy');
    expect(ticketFetchUrls().at(-1)).not.toContain(flag);
    fireEvent.click(quick(flag));
    await screen.findByTestId('tickets-queue-empty');
    expect(screen.queryByTestId('tickets-empty')).toBeNull();
    expect(quick(flag)).toHaveAttribute('aria-pressed', 'true');
    expect(window.location.hash).toBe(`#${filtersParam({ [flag]: true })}`);
    expect(ticketFetchUrls().at(-1)).toContain(`${flag}=true`);

    fireEvent.click(screen.getByTestId('tickets-filters-clear'));
    await screen.findByTestId('ticket-row-tk-healthy');
    expect(quick(flag)).toHaveAttribute('aria-pressed', 'false');
    expect(window.location.hash).toBe('');
    expect(ticketFetchUrls().at(-1)).not.toContain(flag);
  });

  it('offers to clear only unread replies and drops the one-time comment anchor', async () => {
    window.location.hash = '#sort=due&unreadReplies=1&waitingForTechnician=1&comment=c1';
    mockListApi((url) => url.includes('unreadReplies=true') ? [] : [healthy]);
    render(<TicketsPage />);
    const empty = await screen.findByTestId('tickets-queue-empty');
    expect(empty).toHaveTextContent('No tickets have unread replies.');
    const clear = screen.getByTestId('ticket-empty-clear-unread-replies');
    expect(clear).toHaveAccessibleName('Show all tickets');
    fireEvent.click(clear);
    await screen.findByTestId('ticket-row-tk-healthy');
    expect(window.location.hash).toBe(`#sort=due&${filtersParam({ waitingForTechnician: true })}`);
    expect(ticketFetchUrls().at(-1)).toContain('waitingForTechnician=true');
    expect(ticketFetchUrls().at(-1)).not.toContain('unreadReplies');
    expect(quick('waitingForTechnician')).toHaveAttribute('aria-pressed', 'true');
    expect(quick('unreadReplies')).toHaveAttribute('aria-pressed', 'false');
  });

  it('the filter adds wantsPerson=true to the query and wantsPerson=1 to the hash; off removes both (#13240 W07)', async () => {
    mockListApi([healthy, atRisk]);
    render(<TicketsPage />);
    await screen.findByTestId('ticket-row-tk-healthy');
    const toggle = quick('wantsPerson');
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(ticketFetchUrls().every((u) => !u.includes('wantsPerson'))).toBe(true);

    fireEvent.click(toggle);
    await waitFor(() => expect(ticketFetchUrls().at(-1)).toContain('wantsPerson=true'));
    expect(window.location.hash).toBe(`#${filtersParam({ wantsPerson: true })}`);

    // Other hash writers keep the segment, and it composes with the other filters.
    fireEvent.click(quick('imported'));
    await waitFor(() => expect(window.location.hash).toBe(`#${filtersParam({ wantsPerson: true, imported: true })}`));
    expect(ticketFetchUrls().at(-1)).toContain('wantsPerson=true');
    fireEvent.click(quick('imported'));
    await waitFor(() => expect(window.location.hash).toBe(`#${filtersParam({ wantsPerson: true })}`));
    fireEvent.click(screen.getByTestId('ticket-row-tk-healthy'));
    await waitFor(() => expect(window.location.hash).toBe(`#T-2026-0001&${filtersParam({ wantsPerson: true })}`));

    fireEvent.click(quick('wantsPerson'));
    await waitFor(() => expect(ticketFetchUrls().at(-1)).not.toContain('wantsPerson'));
    expect(window.location.hash).toBe('#T-2026-0001');
  });

  it('the sort, type and Show merged writers keep wantsPerson=1 (#13240 W07)', async () => {
    window.location.hash = '#wantsPerson=1';
    mockListApi([healthy]);
    render(<TicketsPage />);
    await screen.findByTestId('ticket-row-tk-healthy');

    fireEvent.change(screen.getByTestId('ticket-sort'), { target: { value: 'newest' } });
    await waitFor(() => expect(window.location.hash).toBe(`#sort=newest&${filtersParam({ wantsPerson: true })}`));
    filterBy('type', 'problem');
    await waitFor(() => expect(window.location.hash).toBe(`#sort=newest&${filtersParam({ wantsPerson: true, type: 'problem' })}`));
    fireEvent.click(screen.getByTestId('ticket-list-show-merged'));
    await waitFor(() => expect(window.location.hash).toBe(`#sort=newest&${filtersParam({ wantsPerson: true, type: 'problem' })}&merged=1`));
    await waitFor(() => expect(ticketFetchUrls().at(-1)).toContain('wantsPerson=true'));
    expect(ticketFetchUrls().at(-1)).toContain('showMerged=true');
    expect(quick('wantsPerson')).toHaveAttribute('aria-pressed', 'true');
  });

  it('Wants a person counts as a filter, and clearing the filters turns it off (#13240 W07)', async () => {
    window.location.hash = '#wantsPerson=1';
    mockListApi((url) => (url.includes('wantsPerson=true') ? [] : [healthy]));
    render(<TicketsPage />);
    await screen.findByTestId('tickets-queue-empty');
    expect(screen.queryByTestId('tickets-empty')).toBeNull();
    fireEvent.click(screen.getByTestId('tickets-filters-clear'));
    await screen.findByTestId('ticket-row-tk-healthy');
    expect(ticketFetchUrls().at(-1)).not.toContain('wantsPerson');
    expect(window.location.hash).toBe('');
    expect(quick('wantsPerson')).toHaveAttribute('aria-pressed', 'false');
  });

  it('a reload with #wantsPerson=1 restores the filter and is not read as a selection (#13240 W07)', async () => {
    window.location.hash = '#wantsPerson=1';
    mockListApi([healthy]);
    render(<TicketsPage />);
    await screen.findByTestId('ticket-row-tk-healthy');
    await waitFor(() => expect(ticketFetchUrls().at(-1)).toContain('wantsPerson=true'));
    expect(quick('wantsPerson')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByTestId('tickets-focus')).toBeNull();
  });

  it('a reload with #imported=1 restores the filter and is not read as a selection (#8313)', async () => {
    window.location.hash = '#imported=1';
    mockListApi([healthy]);
    render(<TicketsPage />);
    await screen.findByTestId('ticket-row-tk-healthy');
    await waitFor(() => expect(ticketFetchUrls().at(-1)).toContain('imported=true'));
    expect(quick('imported')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByTestId('tickets-focus')).toBeNull();
  });

  it('applies on every tab (closed included)', async () => {
    window.location.hash = '#merged=1';
    mockListApi([healthy]);
    render(<TicketsPage />);
    await screen.findByTestId('ticket-row-tk-healthy');
    await selectTicketsTab('closed');
    await waitFor(() => expect(ticketFetchUrls().at(-1)).toContain('statusGroup=closed'));
    expect(ticketFetchUrls().at(-1)).toContain('showMerged=true');
  });

  it('a reload with #…&merged=1 restores the toggle and is not read as a selection', async () => {
    window.location.hash = '#T-2026-0002&sort=oldest&merged=1';
    mockListApi([healthy, atRisk]);
    render(<TicketsPage />);
    await screen.findByTestId('ticket-row-tk-risk');
    await waitFor(() => expect(ticketFetchUrls().at(-1)).toContain('showMerged=true'));
    expect(screen.getByTestId('ticket-list-show-merged')).toBeChecked();
    expect(screen.getByTestId('ticket-sort')).toHaveValue('oldest');
    await waitFor(() => expect(screen.getByTestId('ticket-row-tk-risk')).toHaveAttribute('aria-selected', 'true'));
    // Other hash writers keep the segment.
    fireEvent.change(screen.getByTestId('ticket-sort'), { target: { value: 'newest' } });
    await waitFor(() => expect(window.location.hash).toBe('#T-2026-0002&sort=newest&merged=1'));
  });

  it('#merged=1 alone is not a selection: opening a ticket keeps the segment', async () => {
    window.location.hash = '#merged=1';
    mockListApi([healthy, atRisk]);
    render(<TicketsPage />);
    await screen.findByTestId('ticket-row-tk-healthy');
    expect(screen.queryByTestId('tickets-focus')).toBeNull();
    expect(screen.queryByTestId('tickets-deeplink-not-found')).toBeNull();
    fireEvent.click(screen.getByTestId('ticket-row-tk-healthy'));
    await waitFor(() => expect(window.location.hash).toBe('#T-2026-0001&merged=1'));
  });

  it('merged=0 or another value reads as off', async () => {
    window.location.hash = '#T-2026-0001&merged=true';
    mockListApi([healthy]);
    render(<TicketsPage />);
    await screen.findByTestId('ticket-row-tk-healthy');
    expect(screen.getByTestId('ticket-list-show-merged')).not.toBeChecked();
    expect(ticketFetchUrls().every((u) => !u.includes('showMerged'))).toBe(true);
  });

  it('the type filter and row selection keep merged=1', async () => {
    window.location.hash = '#T-2026-0001&merged=1';
    mockListApi([healthy, atRisk]);
    render(<TicketsPage />);
    await screen.findByTestId('ticket-row-tk-risk');
    filterBy('type', 'problem');
    await waitFor(() => expect(window.location.hash).toBe(`#T-2026-0001&${filtersParam({ type: 'problem' })}&merged=1`));
    await waitFor(() => expect(ticketFetchUrls().at(-1)).toContain('showMerged=true'));
    fireEvent.click(await screen.findByTestId('ticket-row-tk-risk'));
    await waitFor(() => expect(window.location.hash).toBe(`#T-2026-0002&${filtersParam({ type: 'problem' })}&merged=1`));
  });

  it('onMerged moves the selection to the survivor and reconciles the queue', async () => {
    window.location.hash = '#T-2026-0001';
    mockListApi([healthy, atRisk]);
    render(<TicketsPage />);
    await screen.findByTestId('ticket-row-tk-healthy');
    await waitFor(() => expect(lastWorkbenchProps()?.ticketId).toBe('tk-healthy'));
    const before = ticketFetchUrls().length;

    const onMerged = (lastWorkbenchProps() as WorkbenchProps & { onMerged?: (id: string, n: string | null, source: string) => void }).onMerged;
    expect(onMerged).toBeTypeOf('function');
    act(() => onMerged!('tk-risk', 'T-2026-0002', 'tk-healthy'));

    await waitFor(() => expect(window.location.hash).toBe('#T-2026-0002'));
    await waitFor(() => expect(lastWorkbenchProps()?.ticketId).toBe('tk-risk'));
    await waitFor(() => expect(ticketFetchUrls().length).toBeGreaterThan(before));
  });

  it('onMerged without a survivor number selects by id', async () => {
    window.location.hash = '#T-2026-0001';
    mockListApi([healthy, atRisk]);
    render(<TicketsPage />);
    await screen.findByTestId('ticket-row-tk-healthy');
    await waitFor(() => expect(lastWorkbenchProps()?.ticketId).toBe('tk-healthy'));
    const onMerged = (lastWorkbenchProps() as WorkbenchProps & { onMerged?: (id: string, n: string | null, source: string) => void }).onMerged;
    act(() => onMerged!('tk-risk', null, 'tk-healthy'));
    await waitFor(() => expect(window.location.hash).toBe('#tk-risk'));
  });
});
