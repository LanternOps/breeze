const setPageContext = vi.hoisted(() => vi.fn());
vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext }) }));
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import TicketWorkbench from './TicketWorkbench';
import { fetchWithAuth } from '../../stores/auth';
import { runLogoutHooks } from '@/stores/logoutHooks';
import type { TicketDetail } from './ticketConfig';

// Focus layout: header (Status / Priority / Assignee + More), the conversation
// with the description as message 1 and a pinned composer, and the situation
// column. Below 1024px the two become Conversation | Details tabs.

type Perm = { resource: string; action: string };
/** What a technician may do; a case with fewer or more sets its own. */
const TECHNICIAN: Perm[] = [{ resource: 'tickets', action: 'write' }, { resource: 'organizations', action: 'write' }, { resource: 'time_entries', action: 'write' }];
const authState = vi.hoisted(() => ({ permissions: [] as Perm[] }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((selector: (s: { user: { id: string; name: string; permissions: Perm[] } | null }) => unknown) =>
    selector({ user: { id: 'user-1', name: 'Test Agent', permissions: authState.permissions } }), { subscribe: vi.fn(), getState: () => ({ sessionGeneration: 1 }) }),
}));
vi.mock('./TicketPartsCard', () => ({ default: () => <div data-testid="ticket-parts-card-stub" /> }));
vi.mock('./TicketChecklistCard', () => ({ default: () => <div data-testid="ticket-checklist-card-stub" /> }));
vi.mock('./TicketLinksCard', () => ({ default: () => <div data-testid="ticket-links-card-stub" /> }));
vi.mock('./TicketEndpointPanel', () => ({ default: () => <div data-testid="ticket-endpoint-panel-stub" /> }));
// The live device state is read once by the workbench and shared by the
// Details panel and the narrow-width endpoint line.
type EndpointFixture = { state: { kind: string; device?: Record<string, unknown> }; session: { value: { username: string } | null; failed: boolean } | null; alerts: unknown };
const endpoint = vi.hoisted(() => ({ value: { state: { kind: 'loading' }, session: null, alerts: null } as EndpointFixture }));
vi.mock('./useTicketEndpoint', () => ({ useTicketEndpoint: () => endpoint.value }));
vi.mock('../remote/ConnectDesktopButton', () => ({ default: () => <button type="button" data-testid="connect-desktop-mock">Remote in</button> }));
vi.mock('@/components/wisp/WispTalkButton', () => ({
  default: () => <button type="button" data-testid="wisp-talk-button-mock">Ask AI</button>,
}));
vi.mock('../../lib/ticketConfigApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/ticketConfigApi')>();
  return { ...actual, fetchTicketConfig: vi.fn().mockResolvedValue(null) };
});
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown): Response =>
  ({ ok: true, status: 200, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const makeTicket = (o: Partial<TicketDetail> = {}): TicketDetail => ({
  id: 'tk-1',
  internalNumber: 'T-1001',
  subject: 'Printer is down',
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
  tags: [],
  slaBreachedAt: null,
  firstResponseAt: null,
  createdAt: '2026-06-01T10:00:00.000Z',
  updatedAt: '2026-06-01T10:00:00.000Z',
  description: 'The office printer shows error 49 since this morning.',
  submittedBy: null,
  submitterName: 'Pat Smith',
  submitterEmail: 'pat@example.com',
  pendingReason: null,
  resolutionNote: null,
  resolvedAt: null,
  comments: [],
  alertLinks: [],
  ...o,
});

function mockApi(ticket: TicketDetail) {
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url === `/tickets/${ticket.id}`) return json({ data: ticket });
    if (url === '/users') return json({ data: [] });
    return json({ success: true });
  });
}

function setViewport(wide: boolean) {
  window.matchMedia = vi.fn((query: string) => ({
    matches: query.includes('min-width: 1024px') ? wide : false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
}

const originalMatchMedia = window.matchMedia;
beforeEach(() => {
  vi.clearAllMocks();
  authState.permissions = [...TECHNICIAN];
  endpoint.value = { state: { kind: 'loading' }, session: null, alerts: null };
  // Unsent drafts are module state; start each test without the last one's.
  runLogoutHooks();
});

const inMinutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString();
const ONLINE_DEVICE = {
  id: 'dev-1', hostname: 'e2e-windows.local', displayName: null, status: 'online', osType: 'windows', osVersion: '11',
  lastSeenAt: new Date().toISOString(), lastUser: null, uptimeSeconds: 3600, pendingReboot: false,
  desktopAccess: { mode: 'available' }, isHeadless: false, remoteAccessPolicy: null, helperLifecycleMode: null,
};
afterEach(() => { window.matchMedia = originalMatchMedia; });

describe('TicketWorkbench reply notifications', () => {
  const withReply = () => makeTicket({
    comments: [{
      id: 'reply', userId: null, portalUserId: 'pu-1', authorName: 'Pat Smith',
      authorType: 'portal', authorRole: 'requester', commentType: 'comment', isPublic: true,
      content: 'Still broken', oldValue: null, newValue: null, createdAt: '2026-06-01T11:00:00Z',
    }],
  });
  const readPosts = () => fetchMock.mock.calls.filter(([url, init]) =>
    String(url) === '/tickets/tk-1/reply-notifications/read' && init?.method === 'POST');

  beforeEach(() => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('marks a visible reply read once across renders of the same ticket', async () => {
    setViewport(true);
    mockApi(withReply());
    const { rerender } = render(<TicketWorkbench ticketId="tk-1" />);
    expect(await screen.findByTestId('ticket-comment-reply')).toBeVisible();
    await waitFor(() => expect(readPosts()).toHaveLength(1));

    // Reload the same reply so the visibility effect runs again before we check for duplicates.
    mockApi({ ...withReply(), subject: 'Printer still down' });
    await act(async () => rerender(<TicketWorkbench ticketId="tk-1" refreshToken={1} />));
    expect(screen.getByTestId('ticket-workbench-subject')).toHaveTextContent('Printer still down');
    expect(readPosts()).toHaveLength(1);
  });

  it('waits for Conversation when a reply arrives behind Details', async () => {
    setViewport(false);
    mockApi(makeTicket());
    const { rerender } = render(<TicketWorkbench ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-workbench-tab-details'));
    mockApi(withReply());
    await act(async () => rerender(<TicketWorkbench ticketId="tk-1" refreshToken={1} />));
    const reply = screen.getByTestId('ticket-comment-reply');
    expect(reply).not.toBeVisible();
    expect(readPosts()).toHaveLength(0);
    fireEvent.click(screen.getByTestId('ticket-workbench-tab-conversation'));
    expect(reply).toBeVisible();
    await waitFor(() => expect(readPosts()).toHaveLength(1));
  });
});

describe('TicketWorkbench focus layout — below 1024px', () => {
  beforeEach(() => setViewport(false));

  it('splits into Conversation | Details tabs, Conversation first', async () => {
    mockApi(makeTicket());
    render(<TicketWorkbench ticketId="tk-1" />);
    const tablist = await screen.findByRole('tablist', { name: 'Ticket sections' });
    const conversationTab = within(tablist).getByTestId('ticket-workbench-tab-conversation');
    const detailsTab = within(tablist).getByTestId('ticket-workbench-tab-details');
    expect(conversationTab).toHaveAttribute('aria-selected', 'true');
    expect(detailsTab).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByTestId('ticket-workbench-conversation')).not.toHaveAttribute('hidden');
    expect(screen.getByTestId('ticket-workbench-rail')).toHaveAttribute('hidden');
  });

  it('the Details tab reaches the situation column (SLA, time, requester, device) and keeps the draft', async () => {
    mockApi(makeTicket());
    render(<TicketWorkbench ticketId="tk-1" />);
    const input = await screen.findByTestId('ticket-composer-input');
    fireEvent.change(input, { target: { value: 'Half-written reply' } });

    fireEvent.click(screen.getByTestId('ticket-workbench-tab-details'));
    const rail = screen.getByTestId('ticket-workbench-rail');
    expect(rail).not.toHaveAttribute('hidden');
    expect(screen.getByTestId('ticket-workbench-conversation')).toHaveAttribute('hidden');
    expect(within(rail).getByTestId('ticket-workbench-requester')).toHaveTextContent('Pat Smith');
    expect(within(rail).getByTestId('ticket-endpoint-panel-stub')).toBeInTheDocument();
    expect(within(rail).getByTestId('ticket-details-billing')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('ticket-workbench-tab-conversation'));
    expect(screen.getByTestId('ticket-composer-input')).toHaveValue('Half-written reply');
  });

  it('the header is no card: the pane has the frame', async () => {
    mockApi(makeTicket());
    render(<TicketWorkbench ticketId="tk-1" />);
    expect(await screen.findByTestId('ticket-focus-header')).not.toHaveClass('border');
  });

  it('keeps the worst live SLA in the header beside Status, at narrow width too', async () => {
    mockApi(makeTicket({ slaBreachedAt: inMinutes(-30) }));
    render(<TicketWorkbench ticketId="tk-1" />);
    const header = await screen.findByTestId('ticket-focus-header');
    expect(within(header).getByTestId('ticket-workbench-sla')).toHaveTextContent('Breached');
  });

  it('shows the endpoint as one line under the header; clicking it opens Details', async () => {
    authState.permissions = [{ resource: 'devices', action: 'read' }, { resource: 'remote', action: 'access' }];
    endpoint.value = {
      state: { kind: 'ready', device: ONLINE_DEVICE },
      session: { value: { username: 'jordan' }, failed: false },
      alerts: [{ id: 'a1', title: 'Disk', severity: 'critical' }, { id: 'a2', title: 'CPU', severity: 'high' }],
    };
    mockApi(makeTicket({ deviceId: 'dev-1', deviceHostname: 'e2e-windows.local' }));
    render(<TicketWorkbench ticketId="tk-1" />);
    const line = await screen.findByTestId('ticket-endpoint-line');
    expect(line).toHaveTextContent('e2e-windows.local');
    expect(line).toHaveTextContent('Online');
    expect(line).toHaveTextContent('jordan signed in');
    expect(line).toHaveTextContent('2 alerts');
    // The alert count follows the device and never truncates; the signed-in
    // user goes first when the line is short of room.
    const count = within(line).getByTestId('ticket-endpoint-line-alerts');
    expect(count).toHaveTextContent('2 alerts');
    expect(count.className).toContain('shrink-0');
    const state = within(line).getByTestId('ticket-endpoint-line-state');
    expect(count.compareDocumentPosition(state) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(state.textContent).toMatch(/Online.*jordan signed in/);
    expect(within(line).getByTestId('connect-desktop-mock')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('ticket-endpoint-line-open'));
    expect(screen.getByTestId('ticket-workbench-tab-details')).toHaveAttribute('aria-selected', 'true');
  });

  it('the endpoint line says Offline with the last-seen age and offers no Remote in', async () => {
    authState.permissions = [{ resource: 'devices', action: 'read' }, { resource: 'remote', action: 'access' }];
    endpoint.value = {
      state: { kind: 'ready', device: { ...ONLINE_DEVICE, status: 'offline', lastSeenAt: inMinutes(-26 * 60) } },
      session: { value: null, failed: false },
      alerts: [],
    };
    mockApi(makeTicket({ deviceId: 'dev-1', deviceHostname: 'e2e-windows.local' }));
    render(<TicketWorkbench ticketId="tk-1" />);
    const line = await screen.findByTestId('ticket-endpoint-line');
    expect(line).toHaveTextContent('Offline');
    expect(line).toHaveTextContent(/1 day ago/);
    expect(within(line).queryByTestId('connect-desktop-mock')).toBeNull();
  });

  it('phone width: the assignee is a compact initials control on the status row, driving the same select', async () => {
    mockApi(makeTicket({ assignedTo: 'u-1', assigneeName: 'Breeze Admin' }));
    render(<TicketWorkbench ticketId="tk-1" assignees={[{ id: 'u-1', name: 'Breeze Admin', email: 'a@example.com' }]} />);
    const avatar = await screen.findByTestId('ticket-workbench-assignee-avatar');
    expect(avatar).toHaveTextContent('BA');
    expect(avatar.className).toContain('sm:hidden');
    const select = screen.getByTestId('ticket-workbench-assignee');
    // Invisible over the avatar below 640px, a normal select from sm up.
    expect(select.className).toContain('opacity-0');
    expect(select.className).toContain('sm:opacity-100');
    expect(select).toHaveValue('u-1');
    expect(select).toHaveAccessibleName('Assignee');
    // Same row as Status: no full-width assignee row on a phone.
    expect(select.className).not.toContain('min-w-[9rem]');
  });

  it('phone width: the meta line wraps, so the org, requester, Wants a person and Imported fit 320px (#13240 W07)', async () => {
    mockApi(makeTicket({
      source: 'assist',
      orgName: 'Northwind Traders International Holdings Group',
      submitterName: 'Dana Lopez-Fitzgerald',
      migrationWindowId: '6f1c2b0a-5d4e-4f3a-8b2c-1d0e9f8a7b6c',
      assist: { entryPoint: 'form', wantsPerson: true, blocking: false, ownerDisplayName: 'dlopez', deviceHostname: null, contactHint: null, hasConversation: false },
    }));
    render(<TicketWorkbench ticketId="tk-1" />);
    const meta = await screen.findByTestId('ticket-workbench-meta');
    // A line that may not wrap overflows a 320px header once both chips sit beside the org.
    expect(meta.className).toContain('flex-wrap');
    const chip = screen.getByTestId('ticket-workbench-wants-person');
    const imported = screen.getByTestId('ticket-workbench-imported');
    expect(meta).toContainElement(chip);
    expect(meta).toContainElement(imported);
    // Each chip keeps its words together and is never wider than the line.
    for (const el of [chip, imported]) {
      expect(el.className).toContain('whitespace-nowrap');
      expect(el.className).toContain('max-w-full');
    }
  });

  it('phone width: the header scrolls away with the thread; the tab bar and composer stay pinned', async () => {
    mockApi(makeTicket());
    render(<TicketWorkbench ticketId="tk-1" />);
    const root = await screen.findByTestId('ticket-workbench');
    expect(root).toHaveClass('overflow-y-auto');
    expect(screen.getByTestId('ticket-workbench-tabs')).toHaveClass('sticky', 'top-0');
    const zone = screen.getByTestId('ticket-composer-zone');
    expect(zone).toHaveClass('print:hidden');
    expect(zone).toHaveClass('sticky', 'bottom-0');
  });

  it('phone width: a linked message lands clear of the pinned tab bar and composer (#14081)', async () => {
    // jsdom has no layout: give the two pinned bars a height.
    const heights: Record<string, number> = { 'ticket-workbench-tabs': 41, 'ticket-composer-zone': 118 };
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return heights[this.dataset.testid ?? ''] ?? 0;
    });
    mockApi(makeTicket());
    render(<TicketWorkbench ticketId="tk-1" />);
    const root = await screen.findByTestId('ticket-workbench');
    // scrollWithinNearest aims inside the scroller's scroll-padding.
    await waitFor(() => expect(root.style.scrollPaddingTop).toBe('41px'));
    expect(root.style.scrollPaddingBottom).toBe('118px');
  });

  it('phone width: with a panel open the composer is not pinned, so it takes nothing of the place to aim at', async () => {
    const heights: Record<string, number> = { 'ticket-workbench-tabs': 41, 'ticket-composer-zone': 118 };
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return heights[this.dataset.testid ?? ''] ?? 0;
    });
    mockApi(makeTicket());
    render(<TicketWorkbench ticketId="tk-1" />);
    const root = await screen.findByTestId('ticket-workbench');
    await waitFor(() => expect(root.style.scrollPaddingBottom).toBe('118px'));
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'pending' } });
    expect(root.style.scrollPaddingBottom).toBe('0px');
    expect(root.style.scrollPaddingTop).toBe('41px');
  });

  it('phone width: Status and Priority size to their value, so a label never truncates mid-word (#14081)', async () => {
    mockApi(makeTicket());
    render(<TicketWorkbench ticketId="tk-1" />);
    for (const id of ['ticket-workbench-status', 'ticket-workbench-priority']) {
      const select = await screen.findByTestId(id);
      expect(select.className).not.toMatch(/max-sm:w-\[/);
      expect(select.className).toContain('max-sm:[field-sizing:content]');
    }
  });

  it('phone width: the header is compact (at most two lines of subject, tighter padding) (#14081)', async () => {
    mockApi(makeTicket());
    render(<TicketWorkbench ticketId="tk-1" />);
    expect((await screen.findByTestId('ticket-focus-header')).closest('.border-b')!.className).toContain('max-sm:py-2');
    expect(screen.getByTestId('ticket-workbench-subject').className).toContain('line-clamp-2');
  });

  it('reveals the conversation from Details only for a matching message anchor', async () => {
    mockApi(makeTicket({
      source: 'assist', description: 'Can I help?',
      assist: {
        entryPoint: 'technician', startedBy: { name: 'Sam' }, wantsPerson: false, blocking: false,
        ownerDisplayName: 'Pat', deviceHostname: null, contactHint: null, hasConversation: true,
      },
      comments: [{
        id: 'first', authorName: 'Sam', authorRole: 'technician', authorType: 'assist', userId: 'u1',
        portalUserId: null, commentType: 'comment', content: 'Can I help?', isPublic: true,
        oldValue: null, newValue: null, createdAt: '2026-06-01T10:00:00Z',
      }],
    }));
    const { rerender } = render(<TicketWorkbench ticketId="tk-1" />);
    expect(await screen.findByTestId('ticket-started-by')).toHaveTextContent('Sam started this request');
    const first = screen.getByTestId('ticket-comment-first');
    expect(first).toHaveTextContent('Sam');
    expect(first).toContainElement(screen.getByText('Can I help?'));
    expect(screen.queryByTestId('ticket-comment-requester-first')).toBeNull();
    fireEvent.click(screen.getByTestId('ticket-workbench-tab-details'));
    rerender(<TicketWorkbench ticketId="tk-1" focusCommentId="missing" />);
    expect(first).not.toBeVisible();
    rerender(<TicketWorkbench ticketId="tk-1" focusCommentId="first" />);
    expect(first).toBeVisible();
    expect(first).toHaveAttribute('data-focused', 'true');
  });

  it('arrow keys move between the two tabs', async () => {
    mockApi(makeTicket());
    render(<TicketWorkbench ticketId="tk-1" />);
    const conversationTab = await screen.findByTestId('ticket-workbench-tab-conversation');
    conversationTab.focus();
    fireEvent.keyDown(conversationTab, { key: 'ArrowRight' });
    expect(screen.getByTestId('ticket-workbench-tab-details')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('ticket-workbench-tab-details')).toHaveFocus();
  });

  // r / n reach the composer through the workbench, so they work while the
  // Details tab hides the conversation.
  it('a compose request from the Details tab switches to Conversation, sets the mode and focuses the box', async () => {
    mockApi(makeTicket({ id: 'tk-compose' }));
    const { rerender } = render(<TicketWorkbench ticketId="tk-compose" />);
    await screen.findByTestId('ticket-composer-input');
    fireEvent.click(screen.getByTestId('ticket-workbench-tab-details'));
    expect(screen.getByTestId('ticket-workbench-conversation')).toHaveAttribute('hidden');

    rerender(<TicketWorkbench ticketId="tk-compose" composeRequest={{ mode: 'internal', token: 1 }} />);
    expect(screen.getByTestId('ticket-workbench-tab-conversation')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('ticket-workbench-conversation')).not.toHaveAttribute('hidden');
    expect(screen.getByTestId('ticket-composer-tab-internal')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('ticket-composer-input')).toHaveFocus();
  });

  it('while a resolve form holds the composer\'s place, a compose request changes nothing', async () => {
    mockApi(makeTicket({ id: 'tk-compose-form' }));
    const { rerender } = render(<TicketWorkbench ticketId="tk-compose-form" resolveRequestToken={0} />);
    await screen.findByTestId('ticket-composer-input');
    rerender(<TicketWorkbench ticketId="tk-compose-form" resolveRequestToken={1} />);
    await screen.findByTestId('ticket-workbench-resolve-form');

    rerender(<TicketWorkbench ticketId="tk-compose-form" resolveRequestToken={1} composeRequest={{ mode: 'internal', token: 1 }} />);
    // The form stays open, and the hidden composer did not flip to internal behind it.
    expect(screen.getByTestId('ticket-workbench-resolve-form')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-composer')).toHaveAttribute('hidden');
    fireEvent.click(screen.getByTestId('ticket-workbench-resolve-cancel'));
    expect(screen.getByTestId('ticket-composer')).not.toHaveAttribute('hidden');
    expect(screen.getByTestId('ticket-composer-tab-reply')).toHaveAttribute('aria-checked', 'true');

    // With the form gone, the next request is honoured.
    rerender(<TicketWorkbench ticketId="tk-compose-form" resolveRequestToken={1} composeRequest={{ mode: 'internal', token: 2 }} />);
    expect(screen.getByTestId('ticket-composer-tab-internal')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('ticket-composer-input')).toHaveFocus();
  });
});

describe('TicketWorkbench focus layout — 1024px and up', () => {
  beforeEach(() => setViewport(true));

  it('shows the conversation and the situation column side by side, with no tabs', async () => {
    mockApi(makeTicket());
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');
    expect(screen.queryByRole('tablist', { name: 'Ticket sections' })).toBeNull();
    expect(screen.getByTestId('ticket-workbench-conversation')).not.toHaveAttribute('hidden');
    expect(screen.getByTestId('ticket-workbench-rail')).not.toHaveAttribute('hidden');
  });

  it('renders the description as message 1, by the requester, at the created time, with its edit affordance', async () => {
    mockApi(makeTicket({ comments: [{ id: 'c-1', userId: 'u', portalUserId: null, authorName: 'Tech', authorType: 'internal', commentType: 'comment', content: 'On it', isPublic: true, oldValue: null, newValue: null, createdAt: '2026-06-01T11:00:00.000Z' }] }));
    render(<TicketWorkbench ticketId="tk-1" />);
    const first = await screen.findByTestId('ticket-description-message');
    expect(first).toHaveTextContent('Pat Smith');
    expect(first).toHaveTextContent('The office printer shows error 49');
    expect(first.querySelector('time')).toHaveAttribute('dateTime', '2026-06-01T10:00:00.000Z');
    expect(within(first).getByTestId('ticket-workbench-description-edit-btn')).toBeInTheDocument();
    // Message 1 comes before the first comment.
    const comment = screen.getByTestId('ticket-comment-c-1');
    expect(first.compareDocumentPosition(comment) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('the focus header shows Wants a person once in the whole view (#13240 W07)', async () => {
    mockApi(makeTicket({
      source: 'assist',
      assist: { entryPoint: 'form', wantsPerson: true, blocking: true, ownerDisplayName: 'dlopez', deviceHostname: null, contactHint: null, hasConversation: false },
    }));
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');
    const chip = await screen.findByTestId('ticket-workbench-wants-person');
    expect(chip).toHaveTextContent('Wants a person');
    expect(screen.getByTestId('ticket-workbench-meta')).toContainElement(chip);
    expect(screen.getAllByText('Wants a person')).toHaveLength(1);
    // The requester block keeps the rest of the request (blocking flag included).
    expect(screen.getByTestId('ticket-requester-assist-blocking')).toBeInTheDocument();
  });

  it('the focus header shows no Wants a person chip when the request does not ask for one (#13240 W07)', async () => {
    mockApi(makeTicket({
      source: 'assist',
      assist: { entryPoint: 'form', wantsPerson: false, blocking: false, ownerDisplayName: 'dlopez', deviceHostname: null, contactHint: null, hasConversation: false },
    }));
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-requester-assist');
    expect(screen.queryByTestId('ticket-workbench-wants-person')).toBeNull();
  });

  it('header carries Status, Priority and Assignee inline; Type, Category and billing live in Details', async () => {
    authState.permissions = [...TECHNICIAN, { resource: 'invoices', action: 'write' }];
    mockApi(makeTicket());
    render(<TicketWorkbench ticketId="tk-1" categories={[{ id: 'cat-1', name: 'Hardware' }]} />);
    const header = await screen.findByTestId('ticket-focus-header');
    expect(within(header).getByTestId('ticket-workbench-status')).toBeInTheDocument();
    expect(within(header).getByTestId('ticket-workbench-priority')).toBeInTheDocument();
    expect(within(header).queryByTestId('ticket-workbench-type')).toBeNull();
    expect(within(header).queryByTestId('ticket-workbench-category')).toBeNull();
    expect(within(header).queryByTestId('ticket-workbench-create-invoice')).toBeNull();
    expect(within(header).getByTestId('ticket-workbench-scope')).toHaveTextContent('Acme Corp');
    expect(within(header).getByTestId('ticket-workbench-identity')).toHaveTextContent('Requester: Pat Smith');

    const props = screen.getByTestId('ticket-details-properties');
    expect(within(props).getByTestId('ticket-workbench-type')).toBeInTheDocument();
    expect(within(props).getByTestId('ticket-workbench-category')).toBeInTheDocument();
    const billing = screen.getByTestId('ticket-details-billing');
    expect(within(billing).getByTestId('ticket-workbench-create-invoice')).toBeInTheDocument();
    // Closed by default, each summary carrying its key fact.
    expect(props).not.toHaveAttribute('open');
    expect(billing).not.toHaveAttribute('open');
    expect(within(props).getByTestId('ticket-details-properties-summary')).toHaveTextContent('Incident');
  });

  it('More holds Move to another org, Merge into and Delete (with its confirm)', async () => {
    mockApi(makeTicket());
    authState.permissions = [...TECHNICIAN, { resource: 'tickets', action: 'manage' }];
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-focus-header');
    expect(screen.queryByTestId('ticket-delete-button')).toBeNull();

    fireEvent.click(screen.getByTestId('ticket-workbench-more'));
    expect(screen.getByTestId('ticket-workbench-move-org')).toHaveAttribute('role', 'menuitem');
    expect(screen.getByTestId('ticket-merge-open')).toHaveAttribute('role', 'menuitem');
    fireEvent.click(screen.getByTestId('ticket-delete-button'));
    expect(await screen.findByTestId('ticket-delete-confirm')).toBeInTheDocument();
  });

  it('Ask AI sits in the composer toolbar', async () => {
    mockApi(makeTicket());
    render(<TicketWorkbench ticketId="tk-1" />);
    const toolbar = await screen.findByTestId('ticket-composer-toolbar');
    expect(within(toolbar).getByTestId('wisp-talk-button-mock')).toBeInTheDocument();
  });

  it('hands the composer the requester email for its recipient line', async () => {
    mockApi(makeTicket());
    render(<TicketWorkbench ticketId="tk-1" />);
    const line = await screen.findByTestId('ticket-composer-recipient');
    expect(line).toHaveTextContent('Pat Smith gets a notice by email. It does not contain your text.');
    expect(line).toHaveAttribute('title', 'pat@example.com');
  });

  it('a resolved ticket reads as resolved in the header once (the Status select), with its resolution line', async () => {
    mockApi(makeTicket({ status: 'resolved', resolutionNote: 'Replaced the fuser' }));
    render(<TicketWorkbench ticketId="tk-1" />);
    const header = await screen.findByTestId('ticket-focus-header');
    expect(within(header).getByTestId('ticket-workbench-status')).toHaveValue('resolved');
    expect(within(header).queryByTestId('ticket-workbench-state-chip')).toBeNull();
    expect(screen.getByTestId('ticket-workbench-resolution')).toHaveTextContent('Replaced the fuser');
  });

  it('the resolve form replaces the composer in the composer zone without dropping the draft', async () => {
    mockApi(makeTicket());
    render(<TicketWorkbench ticketId="tk-1" />);
    const input = await screen.findByTestId('ticket-composer-input');
    fireEvent.change(input, { target: { value: 'Draft before resolving' } });
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });

    const zone = screen.getByTestId('ticket-composer-zone');
    expect(within(zone).getByTestId('ticket-workbench-resolve-form')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-composer')).toHaveAttribute('hidden');

    fireEvent.click(within(zone).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.getByTestId('ticket-composer')).not.toHaveAttribute('hidden'));
    expect(screen.getByTestId('ticket-composer-input')).toHaveValue('Draft before resolving');
  });

  it('reads an at-risk SLA in the header as time left, in the at-risk style', async () => {
    mockApi(makeTicket({ resolutionDueAt: inMinutes(254), resolutionWarnAt: inMinutes(-5) }));
    render(<TicketWorkbench ticketId="tk-1" />);
    const sla = within(await screen.findByTestId('ticket-focus-header')).getByTestId('ticket-workbench-sla');
    expect(sla).toHaveTextContent(/4h 1[34]m left/);
    expect(sla.innerHTML).toContain('warning');
  });

  it('has no endpoint line when the Details column is already beside the thread', async () => {
    endpoint.value = { state: { kind: 'ready', device: ONLINE_DEVICE }, session: null, alerts: [] };
    mockApi(makeTicket({ deviceId: 'dev-1', deviceHostname: 'e2e-windows.local' }));
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-focus-header');
    expect(screen.queryByTestId('ticket-endpoint-line')).toBeNull();
  });

  it('Log time in the composer toolbar opens the time entry in the composer zone and saves it once', async () => {
    mockApi(makeTicket());
    // Flush the ticket load and the composer's ticket-change reset before the click.
    await act(async () => { render(<TicketWorkbench ticketId="tk-1" />); });
    const toggle = await screen.findByTestId('ticket-composer-log-time');
    expect(within(screen.getByTestId('ticket-composer-toolbar')).getByTestId('ticket-composer-log-time')).toBe(toggle);
    fireEvent.click(toggle);
    const panel = within(screen.getByTestId('ticket-composer-zone')).getByTestId('ticket-log-time-panel');
    fireEvent.change(within(panel).getByTestId('ticket-log-time-minutes'), { target: { value: '15' } });
    fireEvent.click(within(panel).getByTestId('ticket-log-time-submit'));
    await waitFor(() => {
      const posts = fetchMock.mock.calls.filter(([url, init]) => String(url) === '/time-entries' && init?.method === 'POST');
      expect(posts).toHaveLength(1);
      const body = JSON.parse(String(posts[0]![1]!.body));
      expect(body.ticketId).toBe('tk-1');
      expect(new Date(body.endedAt).getTime() - new Date(body.startedAt).getTime()).toBe(15 * 60_000);
    });
    await waitFor(() => expect(screen.queryByTestId('ticket-log-time-panel')).toBeNull());
  });

  it('the composer zone spans the column; only its contents keep the thread measure', async () => {
    mockApi(makeTicket());
    render(<TicketWorkbench ticketId="tk-1" />);
    const zone = await screen.findByTestId('ticket-composer-zone');
    // The rule and the internal wash run the full column width…
    expect(zone.className).not.toContain('max-w');
    expect(screen.getByTestId('ticket-composer').className).not.toContain('max-w');
    expect(screen.queryByTestId('ticket-composer-zone-measure')).toBeNull();
    // …while what is written keeps the feed's right edge.
    expect(screen.getByTestId('ticket-composer-content').className).toContain('max-w-[78ch]');
    expect(screen.getByTestId('ticket-workbench-rail').className).toContain('w-[360px]');
  });

  const resolveTicket = async () => {
    await screen.findByTestId('ticket-composer-input');
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });
    fireEvent.change(screen.getByTestId('ticket-workbench-resolve-note'), { target: { value: 'Fixed' } });
    fireEvent.click(screen.getByTestId('ticket-workbench-resolve-submit'));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => String(url) === '/tickets/tk-1/status' && init?.method === 'POST')).toBe(true));
    await waitFor(() => expect(screen.queryByTestId('ticket-workbench-resolve-form')).toBeNull());
  };
  const resolvedToasts = () => showToast.mock.calls.filter(([arg]) => (arg as { message?: string }).message === 'Ticket resolved');

  it('resolving without the success toast when the host shows its own next-ticket strip', async () => {
    mockApi(makeTicket());
    render(<TicketWorkbench ticketId="tk-1" resolveToast={false} />);
    await resolveTicket();
    expect(resolvedToasts()).toHaveLength(0);
  });

  // The queue host suppresses the toast only when its next-ticket offer will
  // actually say "resolved"; it is asked once the resolve has landed.
  it('asks the host, after the resolve lands, whether to toast: no next-ticket offer means a toast', async () => {
    mockApi(makeTicket());
    const wantsToast = vi.fn(() => true);
    render(<TicketWorkbench ticketId="tk-1" resolveToast={wantsToast} />);
    await resolveTicket();
    expect(wantsToast).toHaveBeenCalledWith('tk-1');
    expect(resolvedToasts()).toHaveLength(1);
  });

  it('skips the toast when the host says its next-ticket offer shows', async () => {
    mockApi(makeTicket());
    render(<TicketWorkbench ticketId="tk-1" resolveToast={() => false} />);
    await resolveTicket();
    expect(resolvedToasts()).toHaveLength(0);
  });

  // The server lets an author delete their own comment and a tickets:manage
  // holder delete anyone's (assertCommentEditable). A requester never authored
  // as this user, so their comments need tickets:manage.
  const COMMENT_BASE = { authorName: null, commentType: 'comment' as const, isPublic: true, oldValue: null, newValue: null, createdAt: '2026-06-01T11:00:00.000Z' };
  const withComments = () => makeTicket({
    comments: [
      { ...COMMENT_BASE, id: 'c-requester', userId: null, portalUserId: 'pu-1', authorType: 'portal', authorName: 'Pat Smith', content: 'Still broken' },
      { ...COMMENT_BASE, id: 'c-staff', userId: 'user-1', portalUserId: null, authorType: 'internal', authorName: 'Test Agent', content: 'Looking now' },
    ],
  });

  it('without tickets:manage, offers Delete on staff comments but not on the requester\'s', async () => {
    authState.permissions = [{ resource: 'tickets', action: 'write' }];
    mockApi(withComments());
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-comment-delete-c-staff');
    expect(screen.queryByTestId('ticket-comment-delete-c-requester')).toBeNull();
    expect(screen.getByTestId('ticket-comment-edit-c-staff')).toBeInTheDocument();
  });

  it('with tickets:manage, offers Delete (redaction) on the requester\'s comment, still never Edit', async () => {
    authState.permissions = [{ resource: 'tickets', action: 'write' }, { resource: 'tickets', action: 'manage' }];
    mockApi(withComments());
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-comment-delete-c-requester');
    expect(screen.queryByTestId('ticket-comment-edit-c-requester')).toBeNull();
    expect(screen.getByTestId('ticket-comment-delete-c-staff')).toBeInTheDocument();
  });

  it('moves Related tickets out of the conversation into Details', async () => {
    mockApi(makeTicket());
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');
    expect(within(screen.getByTestId('ticket-workbench-conversation')).queryByTestId('ticket-links-card-stub')).toBeNull();
    expect(within(screen.getByTestId('ticket-details-related')).getByTestId('ticket-links-card-stub')).toBeInTheDocument();
  });
});
