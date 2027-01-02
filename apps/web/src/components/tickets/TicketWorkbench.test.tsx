const setPageContext = vi.hoisted(() => vi.fn());
vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext }) }));
import { act, configure, fireEvent, getConfig, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import TicketWorkbench from './TicketWorkbench';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore, type Organization } from '../../stores/orgStore';
import { fetchTicketConfig, type TicketConfig } from '../../lib/ticketConfigApi';
import type { TicketDetail } from './ticketConfig';
import { clearTicketComposerDrafts } from '../../lib/ticketComposerDrafts';

// Mutable grant set read by usePermissions() (via the selector form). Delete is
// tickets:manage-gated; most tests run without it, delete tests opt in.
type Perm = { resource: string; action: string };
/** What a technician may do; a case with fewer or more sets its own. */
const TECHNICIAN: Perm[] = [{ resource: 'tickets', action: 'write' }, { resource: 'organizations', action: 'read' }, { resource: 'organizations', action: 'write' }, { resource: 'time_entries', action: 'write' }];
const authState = vi.hoisted(() => ({ permissions: [] as Perm[], accessToken: null as string | null }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  // Selector hook stub — the composer reads the signed-in agent's name for the
  // {{agent_name}} canned-response variable; usePermissions reads user.permissions;
  // useJwtClaims reads tokens.accessToken (null = unresolved, as on a cold load).
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((selector: (s: { user: { id: string; name: string; permissions: Perm[] } | null; tokens: { accessToken: string } | null }) => unknown) =>
    selector({
      user: { id: 'u-1', name: 'Test Agent', permissions: authState.permissions },
      tokens: authState.accessToken ? { accessToken: authState.accessToken } : null,
    }), { subscribe: vi.fn(), getState: () => ({ sessionGeneration: 1 }) }),
}));

// Stub only fetchTicketConfig; the real display/grouping helpers run unchanged.
// Capture the props the rail hands the parts card (#3775: the ticket org's currency).
const partsCardProps = vi.hoisted(() => ({ last: null as null | { ticketId: string; orgId?: string | null; currencyCode?: string; readOnly?: boolean } }));
vi.mock('./TicketPartsCard', () => ({
  default: (p: { ticketId: string; orgId?: string | null; currencyCode?: string; readOnly?: boolean }) => { partsCardProps.last = p; return <div data-testid="ticket-parts-card-stub" />; },
}));

// Stubbed for the same reason TicketPartsCard is: this suite is not testing the
// checklist. It matters more here, though — the real card self-fetches, and this
// file's catch-all fetch mock answers unknown URLs with `{success:true}`, which
// the checklist client correctly rejects as a failed load. That reports
// `known: false`, and the resolve/close gate then fails CLOSED (by design,
// #5808 W01), which would block the status changes these tests assert. The
// checklist's own behaviour is covered by TicketChecklistCard.test.tsx and
// TicketWorkbench.checklistConfirm.test.tsx.
const checklistCardProps = vi.hoisted(() => ({ last: null as null | { ticketId: string; readOnly?: boolean } }));
vi.mock('./TicketChecklistCard', () => ({
  default: (p: { ticketId: string; readOnly?: boolean }) => { checklistCardProps.last = p; return <div data-testid="ticket-checklist-card-stub" />; },
}));

// Same reason as the checklist: the links card self-fetches /tickets/:id/links.
// Its own behaviour lives in TicketLinksCard.test.tsx; here we only assert it is
// mounted beside the checklist and handed the ticket.
const linksCardProps = vi.hoisted(() => ({ last: null as null | { ticketId: string; orgId?: string; ticketType?: string; canWrite?: boolean } }));
vi.mock('./TicketLinksCard', () => ({
  default: (p: { ticketId: string; orgId?: string; ticketType?: string; canWrite?: boolean }) => { linksCardProps.last = p; return <div data-testid="ticket-links-card-stub" />; },
}));

// The real button self-gates on the Wisp flag + grant (its own suite covers
// that); here we only assert the header mounts it with the ticket's ref.
vi.mock('@/components/wisp/WispTalkButton', () => ({
  default: ({ kind, id, orgId, label }: { kind: string; id: string; orgId: string | null; label: string }) => (
    <div data-testid="wisp-talk-button-mock" data-kind={kind} data-id={id} data-org={orgId ?? ''} data-label={label} />
  ),
}));

vi.mock('../../lib/ticketConfigApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/ticketConfigApi')>();
  return { ...actual, fetchTicketConfig: vi.fn().mockResolvedValue(null) };
});
const fetchConfigMock = vi.mocked(fetchTicketConfig);

const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

const makeTicket = (overrides: Partial<TicketDetail> = {}): TicketDetail => ({
  id: 'tk-1',
  internalNumber: 'T-2026-0001',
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
  description: null,
  submittedBy: null,
  submitterName: 'Pat',
  submitterEmail: null,
  pendingReason: null,
  resolutionNote: null,
  resolvedAt: null,
  comments: [],
  alertLinks: [],
  ...overrides
});

/** Mock GET /tickets/:id for any ticket id; POST/PATCH mutations return {success:true}. */
function mockTicketApi(detailById: Record<string, TicketDetail>) {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (!init?.method || init.method === 'GET') {
      const match = url.match(/^\/tickets\/([^/]+)$/);
      if (match && detailById[match[1]]) {
        return makeJsonResponse({ data: detailById[match[1]] });
      }
    }
    return makeJsonResponse({ success: true });
  });
}

const mutationCalls = () =>
  fetchMock.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET');

// Move to another org, Merge into and Delete live in the header's More menu.
function openMoreMenu() {
  const more = screen.getByTestId('ticket-workbench-more');
  if (more.getAttribute('aria-expanded') !== 'true') fireEvent.click(more);
}

// Reset the grant set before every test (some opt into tickets:manage).
beforeEach(() => { authState.permissions = [...TECHNICIAN]; authState.accessToken = null; });

describe('TicketWorkbench — organization record link', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('links the ticket\'s org name to its organization record (#5075 W03)', async () => {
    authState.accessToken = `h.${btoa(JSON.stringify({ scope: 'partner' }))}.s`;
    mockTicketApi({ 'tk-1': makeTicket({ orgId: 'org-9', orgName: 'Globex Inc' }) });
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');
    await waitFor(() => expect(setPageContext).toHaveBeenCalledWith(expect.objectContaining({ type: 'record', kind: 'ticket', id: 'tk-1', orgId: 'org-9', label: 'T-2026-0001 Printer is down' })));

    const link = screen.getByTestId('ticket-workbench-org-link');
    expect(link.tagName).toBe('A');
    expect(link).toHaveAttribute('href', '/organizations/org-9');
    expect(link).toHaveTextContent('Globex Inc');
  });

  // #12865: customers see the same number the header shows (T-number, else the
  // 10-character code), so the header shows one number and no second chip. An
  // older ticket's code is still found by staff search.
  it.each([
    ['a ticket with a T-number', { ticketNumber: 'PYNN5Y1GLB' }, 'T-2026-0001'],
    ['a ticket without one', { internalNumber: null, ticketNumber: 'PYNN5Y1GLB' }, 'PYNN5Y1GLB'],
  ])('shows one number, the one the customer sees, for %s (#12865)', async (_label, over, shown) => {
    mockTicketApi({ 'tk-1': makeTicket(over) });
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');
    expect(screen.getByTestId('ticket-workbench-number')).toHaveTextContent(shown);
    expect(screen.queryByTestId('ticket-workbench-customer-number')).toBeNull();
    expect(screen.getByTestId('ticket-focus-header').textContent).not.toContain('#PYNN5Y1GLB');
  });

  it.each([
    ['a ticket with a T-number', {}, 'Ref T-2026-0001'],
    ['a ticket without one', { internalNumber: null, ticketNumber: 'PYNN5Y1GLB' }, 'Ref PYNN5Y1GLB'],
  ])('a canned response\'s {{ticket_number}} is the number the customer sees, for %s (#12865)', async (_label, over, expected) => {
    // The composer keeps a per-ticket draft in memory; start each case from an empty one.
    clearTicketComposerDrafts();
    const detail = makeTicket(over);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/ticket-response-templates') {
        return makeJsonResponse({ data: [{ id: 'cr-1', name: 'Ack', body: 'Ref {{ticket_number}}', category: null, sortOrder: 0, isActive: true }] });
      }
      if (url === '/tickets/tk-1') return makeJsonResponse({ data: detail });
      return makeJsonResponse({ success: true });
    });
    render(<TicketWorkbench ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('canned-picker-button'));
    fireEvent.click(screen.getByTestId('canned-picker-option-cr-1'));
    expect(screen.getByTestId('ticket-composer-input')).toHaveValue(expected);
  });

  it.each([
    ['organization', false],
    ['partner', true],
  ])('%s scope: canned-response templates and ticket config requested = %s (#13578)', async (scope, expected) => {
    authState.accessToken = `h.${btoa(JSON.stringify({ scope }))}.s`;
    mockTicketApi({ 'tk-1': makeTicket() });
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u) === '/tickets/tk-1')).toBe(true));
    expect(fetchMock.mock.calls.some(([u]) => String(u) === '/ticket-response-templates')).toBe(expected);
    expect(fetchConfigMock.mock.calls.length > 0).toBe(expected);
  });

  it('omits trailing whitespace from a ticket context with an empty subject', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ subject: '' }) });
    render(<TicketWorkbench ticketId="tk-1" />);
    await waitFor(() => expect(setPageContext).toHaveBeenCalledWith(expect.objectContaining({
      type: 'record', kind: 'ticket', id: 'tk-1', orgId: 'org-1', label: 'T-2026-0001',
    })));
  });

  // The device moved from the header meta line to the situation column's
  // endpoint panel (focus layout); the hostname still links to the device.
  it('links the endpoint panel hostname to /devices/:id (ui-flow W03)', async () => {
    authState.permissions = [...TECHNICIAN, { resource: 'devices', action: 'read' }];
    mockTicketApi({ 'tk-1': makeTicket({ deviceId: 'dev-1', deviceHostname: 'DESKTOP-123' }) });
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');

    expect(screen.getByTestId('ticket-workbench-device-link')).toHaveAttribute('href', '/devices/dev-1');
    expect(screen.queryByTestId('device-record-link')).toBeNull();
  });

  it('prints the hostname as text when the ticket has no deviceId', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ deviceId: null, deviceHostname: 'DESKTOP-123' }) });
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');

    expect(screen.queryByTestId('ticket-workbench-device-link')).toBeNull();
    expect(screen.getAllByText('DESKTOP-123').length).toBeGreaterThan(0);
  });
});

describe('TicketWorkbench — Link to Wisp (W08 Task 10)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('mounts the Talk-to-Wisp button in the header with the loaded ticket and its org', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ orgId: 'org-9' }) });
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');

    const button = screen.getByTestId('wisp-talk-button-mock');
    expect(button.getAttribute('data-label')?.trim()).toBeTruthy();
    expect(button).toHaveAttribute('data-kind', 'ticket');
    expect(button).toHaveAttribute('data-id', 'tk-1');
    expect(button).toHaveAttribute('data-org', 'org-9');
  });
});

describe('TicketWorkbench — page item name', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    document.title = 'Tickets | Breeze RMM';
  });

  it('names the tab in full-page mode', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ internalNumber: 'T-2026-0001', subject: 'Printer is down' }) });
    render(<TicketWorkbench ticketId="tk-1" expanded />);
    await screen.findByTestId('ticket-workbench');
    await waitFor(() => expect(document.title).toBe('T-2026-0001 Printer is down · Tickets | Breeze RMM'));
  });

  it('leaves the list page alone when embedded in the /tickets split pane', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ internalNumber: 'T-2026-0001', subject: 'Printer is down' }) });
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');
    expect(document.title).toBe('Tickets | Breeze RMM');
  });
});

describe('TicketWorkbench resolve-flow gating', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('selecting resolved opens the resolve form without firing any mutation', async () => {
    mockTicketApi({ 'tk-1': makeTicket() });
    render(<TicketWorkbench ticketId="tk-1" />);

    await screen.findByTestId('ticket-workbench');
    expect(screen.queryByTestId('ticket-workbench-resolve-form')).toBeNull();

    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });

    expect(screen.getByTestId('ticket-workbench-resolve-form')).toBeInTheDocument();
    expect(mutationCalls()).toHaveLength(0);
  });

  it('non-resolved, non-gated status change (e.g. open→closed) posts immediately without any form', async () => {
    mockTicketApi({ 'tk-1': makeTicket() });
    render(<TicketWorkbench ticketId="tk-1" />);

    await screen.findByTestId('ticket-workbench');
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'closed' } });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/status',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ status: 'closed' }) })
      );
    });
    expect(screen.queryByTestId('ticket-workbench-resolve-form')).toBeNull();
    expect(screen.queryByTestId('ticket-workbench-pending-form')).toBeNull();
  });

  it('resolve submit is disabled until a note is entered, then posts status+resolutionNote', async () => {
    mockTicketApi({ 'tk-1': makeTicket() });
    render(<TicketWorkbench ticketId="tk-1" />);

    await screen.findByTestId('ticket-workbench');
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });

    const submit = screen.getByTestId('ticket-workbench-resolve-submit');
    expect(submit).toBeDisabled();

    fireEvent.change(screen.getByTestId('ticket-workbench-resolve-note'), {
      target: { value: 'Replaced the toner cartridge.' }
    });
    expect(submit).not.toBeDisabled();

    fireEvent.click(submit);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/status',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ status: 'resolved', resolutionNote: 'Replaced the toner cartridge.' })
        })
      );
    });

    // Form closes after a successful resolve.
    await waitFor(() => {
      expect(screen.queryByTestId('ticket-workbench-resolve-form')).toBeNull();
    });
  });

  it('resolveRequestToken increment opens the resolve form', async () => {
    mockTicketApi({ 'tk-1': makeTicket() });
    const { rerender } = render(<TicketWorkbench ticketId="tk-1" resolveRequestToken={0} />);

    await screen.findByTestId('ticket-workbench');
    expect(screen.queryByTestId('ticket-workbench-resolve-form')).toBeNull();

    rerender(<TicketWorkbench ticketId="tk-1" resolveRequestToken={1} />);

    expect(screen.getByTestId('ticket-workbench-resolve-form')).toBeInTheDocument();
  });

  it('opening the resolve form moves focus to the note, from `e` and from the status select', async () => {
    mockTicketApi({ 'tk-1': makeTicket() });
    const { rerender } = render(<TicketWorkbench ticketId="tk-1" resolveRequestToken={0} />);
    await screen.findByTestId('ticket-workbench');

    rerender(<TicketWorkbench ticketId="tk-1" resolveRequestToken={1} />);
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-resolve-note')).toHaveFocus());

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-resolve-note')).toHaveFocus());
  });

  it('switching tickets closes the resolve form and clears the note', async () => {
    mockTicketApi({
      'tk-a': makeTicket({ id: 'tk-a', internalNumber: 'T-2026-0001', subject: 'Ticket A' }),
      'tk-b': makeTicket({ id: 'tk-b', internalNumber: 'T-2026-0002', subject: 'Ticket B' })
    });
    const { rerender } = render(<TicketWorkbench ticketId="tk-a" />);

    await screen.findByTestId('ticket-workbench');
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });
    fireEvent.change(screen.getByTestId('ticket-workbench-resolve-note'), {
      target: { value: 'Note meant for ticket A only' }
    });

    rerender(<TicketWorkbench ticketId="tk-b" />);

    await waitFor(() => {
      expect(screen.getByTestId('ticket-workbench-number')).toHaveTextContent('T-2026-0002');
    });
    expect(screen.queryByTestId('ticket-workbench-resolve-form')).toBeNull();

    // Re-open the form on ticket B: the note from ticket A must be gone.
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });
    expect(screen.getByTestId('ticket-workbench-resolve-note')).toHaveValue('');
    expect(mutationCalls()).toHaveLength(0);
  });
});

describe('TicketWorkbench keyboard and screen-reader affordances', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  // The "open full page" link is gone (focus is in place at every width);
  // the header's icon-only control is now the More menu trigger.
  it('names the icon-only More trigger with aria-label, not only a tooltip', async () => {
    mockTicketApi({ 'tk-1': makeTicket() });
    render(<TicketWorkbench ticketId="tk-1" />);
    const more = await screen.findByTestId('ticket-workbench-more');
    expect(screen.queryByTestId('ticket-workbench-expand')).toBeNull();
    expect(more).toHaveAttribute('aria-label', 'More actions');
    expect(more).toHaveAccessibleName('More actions');
    expect(more.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });

  it('shows the hover-only Edit buttons when they take keyboard focus', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ description: 'Toner is out' }) });
    render(<TicketWorkbench ticketId="tk-1" />);
    const description = await screen.findByTestId('ticket-workbench-description-edit-btn');
    const requester = screen.getByTestId('ticket-workbench-requester-edit');
    for (const button of [description, requester]) {
      expect(button.className).toContain('opacity-0');
      expect(button.className).toContain('group-hover:opacity-100');
      expect(button.className).toContain('focus-visible:opacity-100');
    }
  });
});

describe('TicketWorkbench load errors', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('404 says that the ticket was not found, with a back link and no Retry button', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ error: 'Not found' }, false, 404));
    render(<TicketWorkbench ticketId="tk-gone" />);

    await screen.findByTestId('ticket-workbench-not-found');
    expect(screen.getByText('This ticket was not found')).toBeInTheDocument();
    const back = screen.getByTestId('ticket-workbench-not-found-home');
    expect(back).toHaveAttribute('href', '/tickets');
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
  });

  it('500 shows the load error with a Retry button', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ error: 'boom' }, false, 500));
    render(<TicketWorkbench ticketId="tk-1" />);

    await screen.findByTestId('ticket-workbench-error');
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-workbench-not-found-home')).toBeNull();
  });

  it('404 shows the updated not-found copy including access hint', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ error: 'Not found' }, false, 404));
    render(<TicketWorkbench ticketId="tk-gone" />);

    await screen.findByTestId('ticket-workbench-not-found');
    expect(screen.getByText(/may not have access to it/i)).toBeInTheDocument();
  });
});

/** Helper: mock ticket + /users with a given list of users (or fail the /users call). */
function mockTicketApiWithUsers(
  detailById: Record<string, TicketDetail>,
  users: Array<{ id: string; name: string | null; email: string }> | 'fail' = []
) {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === '/users') {
      if (users === 'fail') return makeJsonResponse({ error: 'forbidden' }, false, 403);
      return makeJsonResponse({ data: users });
    }
    if (!init?.method || init.method === 'GET') {
      const match = url.match(/^\/tickets\/([^/]+)$/);
      if (match && detailById[match[1]]) {
        return makeJsonResponse({ data: detailById[match[1]] });
      }
    }
    return makeJsonResponse({ success: true });
  });
}

describe('TicketWorkbench assignee picker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('offers only people who can sign in, and keeps the name of an assignee who no longer can', async () => {
    const person = (id: string, name: string, status: string) => ({ id, name, email: `${id}@test.com`, status });
    mockTicketApiWithUsers(
      { 'tk-1': makeTicket({ assignedTo: 'u-off', assigneeName: null }) },
      [person('u-on', 'Active Ann', 'active'), person('u-off', 'Disabled Dan', 'disabled'), person('u-gone', 'Disabled Eve', 'disabled'), person('u-inv', 'Invited Ivy', 'invited')],
    );
    render(<TicketWorkbench ticketId="tk-1" />);
    const select = await screen.findByTestId('ticket-workbench-assignee') as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(['Unassigned', 'Disabled Dan', 'Active Ann']);
    expect(select.value).toBe('u-off');
  });

  it('shows an assignee select when /users succeeds; changing value POSTs /assign', async () => {
    const users = [{ id: 'u-9', name: 'Alice', email: 'alice@test.com' }];
    mockTicketApiWithUsers({ 'tk-1': makeTicket() }, users);
    render(<TicketWorkbench ticketId="tk-1" />);

    const select = await screen.findByTestId('ticket-workbench-assignee');
    expect(select).toBeInTheDocument();

    fireEvent.change(select, { target: { value: 'u-9' } });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/assign',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ assigneeId: 'u-9' }) })
      );
    });
  });

  it('no-op guard: changing select to empty on unassigned ticket does NOT POST', async () => {
    const users = [{ id: 'u-9', name: 'Alice', email: 'alice@test.com' }];
    mockTicketApiWithUsers({ 'tk-1': makeTicket({ assignedTo: null }) }, users);
    render(<TicketWorkbench ticketId="tk-1" />);

    const select = await screen.findByTestId('ticket-workbench-assignee');
    // Ticket is unassigned (value=''); changing to '' is a no-op
    fireEvent.change(select, { target: { value: '' } });

    await new Promise((r) => setTimeout(r, 50));
    expect(
      fetchMock.mock.calls.filter(([url, init]) => init?.method === 'POST' && String(url).includes('/assign'))
    ).toHaveLength(0);
  });

  it('changing select to empty on an assigned ticket POSTs assigneeId null', async () => {
    const users = [{ id: 'u-9', name: 'Alice', email: 'alice@test.com' }];
    mockTicketApiWithUsers({ 'tk-1': makeTicket({ assignedTo: 'u-9', assigneeName: 'Alice' }) }, users);
    render(<TicketWorkbench ticketId="tk-1" />);

    const select = await screen.findByTestId('ticket-workbench-assignee');
    fireEvent.change(select, { target: { value: '' } });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/assign',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ assigneeId: null }) })
      );
    });
  });

  it('RLS-invisible assignee shows a redacted "MSP staff" option', async () => {
    // Ticket has assignedTo='partner-u' but /users does not include that id
    const users = [{ id: 'u-9', name: 'Alice', email: 'alice@test.com' }];
    mockTicketApiWithUsers(
      { 'tk-1': makeTicket({ assignedTo: 'partner-u', assigneeName: null }) },
      users
    );
    render(<TicketWorkbench ticketId="tk-1" />);

    await screen.findByTestId('ticket-workbench-assignee');
    expect(screen.getByRole('option', { name: 'MSP staff' })).toBeInTheDocument();
  });

  it('/users failure on assigned ticket: the name is only a name, and More offers Unassign (F8)', async () => {
    mockTicketApiWithUsers({ 'tk-1': makeTicket({ assignedTo: 'u-9', assigneeName: 'Alice' }) }, 'fail');
    render(<TicketWorkbench ticketId="tk-1" />);

    const name = await screen.findByTestId('ticket-workbench-assignee-name');
    expect(name).toHaveTextContent('Alice');
    expect(screen.queryByTestId('ticket-workbench-assignee')).toBeNull();
    fireEvent.click(name);
    expect(name.closest('button')).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/assign'))).toBe(false);

    fireEvent.click(screen.getByTestId('ticket-workbench-more'));
    const unassign = await screen.findByTestId('ticket-workbench-unassign');
    expect(unassign).toHaveTextContent('Unassign Alice');
    fireEvent.click(unassign);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/assign',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ assigneeId: null }) })
      );
    });
  });

  it('/users failure on unassigned ticket: plain "Unassigned" span, no POST possible', async () => {
    mockTicketApiWithUsers({ 'tk-1': makeTicket({ assignedTo: null }) }, 'fail');
    render(<TicketWorkbench ticketId="tk-1" />);

    const span = await screen.findByTestId('ticket-workbench-unassigned');
    expect(span).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-workbench-assignee')).toBeNull();
    fireEvent.click(screen.getByTestId('ticket-workbench-more'));
    expect(await screen.findByTestId('ticket-workbench-move-org')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-workbench-unassign')).toBeNull();
  });
});

describe('TicketWorkbench ML triage suggestions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders suggested priority/category and applies it through runAction', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/tickets/tk-1' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ data: makeTicket({ id: 'tk-1', priority: 'normal', categoryId: null }) });
      }
      if (url === '/tickets/tk-1/triage-suggestion' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({
          enabled: true,
          flagSource: 'org_settings',
          suggestion: {
            modelVersion: 'ticket-triage-rules-v0',
            confidence: 0.72,
            priority: 'high',
            categoryId: 'cat-hardware',
            categoryName: 'Hardware',
            reasons: ['high-impact keywords', 'matched Hardware'],
          },
        });
      }
      return makeJsonResponse({ success: true });
    });

    render(
      <TicketWorkbench
        ticketId="tk-1"
        assignees={[]}
        categories={[{ id: 'cat-hardware', name: 'Hardware' }]}
      />,
    );

    await screen.findByTestId('ticket-triage-suggestion');
    expect(screen.getByText(/Priority: High/i)).toBeInTheDocument();
    expect(screen.getByText(/Category: Hardware/i)).toBeInTheDocument();
    expect(screen.getByTestId('ticket-triage-reasons')).toBeInTheDocument();
    expect(screen.getByText('high-impact keywords')).toBeInTheDocument();
    expect(screen.getByText('matched Hardware')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('ticket-triage-apply'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/triage-suggestion/apply',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ categoryId: 'cat-hardware', priority: 'high' }),
        }),
      );
    });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'success',
      message: 'Ticket triage suggestion applied',
    }));
  });

  it('lets a tech override the ticket category from the workbench', async () => {
    mockTicketApi({
      'tk-1': makeTicket({ id: 'tk-1', categoryId: 'cat-hardware' }),
    });

    render(
      <TicketWorkbench
        ticketId="tk-1"
        assignees={[]}
        categories={[
          { id: 'cat-hardware', name: 'Hardware' },
          { id: 'cat-network', name: 'Network' },
        ]}
      />,
    );

    const categorySelect = await screen.findByTestId('ticket-workbench-category');
    expect(categorySelect).toHaveValue('cat-hardware');

    fireEvent.change(categorySelect, { target: { value: 'cat-network' } });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({ categoryId: 'cat-network' }),
        }),
      );
    });
  });

  it('records explicit rejection feedback for a triage suggestion', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/tickets/tk-1' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ data: makeTicket({ id: 'tk-1', priority: 'normal', categoryId: null }) });
      }
      if (url === '/tickets/tk-1/triage-suggestion' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({
          enabled: true,
          flagSource: 'org_settings',
          suggestion: {
            modelVersion: 'ticket-triage-rules-v0',
            confidence: 0.72,
            priority: 'high',
            categoryId: 'cat-hardware',
            categoryName: 'Hardware',
            reasons: ['matched Hardware'],
          },
        });
      }
      return makeJsonResponse({ success: true });
    });

    render(
      <TicketWorkbench
        ticketId="tk-1"
        assignees={[]}
        categories={[{ id: 'cat-hardware', name: 'Hardware' }]}
      />,
    );

    await screen.findByTestId('ticket-triage-suggestion');
    fireEvent.click(screen.getByTestId('ticket-triage-reject'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/triage-suggestion/reject',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({}),
        }),
      );
    });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'success',
      message: 'Ticket triage feedback saved',
    }));
    await waitFor(() => {
      expect(screen.queryByTestId('ticket-triage-suggestion')).toBeNull();
    });
  });

  it('hides the suggestion strip when triage is disabled', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/tickets/tk-1' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ data: makeTicket({ id: 'tk-1' }) });
      }
      if (url === '/tickets/tk-1/triage-suggestion' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ enabled: false, flagSource: 'default', suggestion: null });
      }
      return makeJsonResponse({ success: true });
    });

    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench');
    await waitFor(() => {
      expect(screen.queryByTestId('ticket-triage-suggestion')).toBeNull();
    });
  });
});

describe('TicketWorkbench AI drafts (#4191, Task 11)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** Sets up fetchWithAuth: ticket GET, triage-suggestion GET (disabled), and
   *  a stubbed ai-drafts GET returning `drafts`. Mutations return {success:true}
   *  unless overridden by `extra`. As the real server, a draft that was sent or
   *  discarded is not in the next read: the page reads the drafts again after a
   *  send, and a server that still named it would bring its card back. */
  function mockDraftsApi(drafts: Array<{ id: string; replyClass?: string | null }>, extra?: (url: string, init?: RequestInit) => Response | null) {
    const gone = new Set<string>();
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const taken = init?.method === 'POST' && /^\/tickets\/tk-1\/ai-drafts\/([^/]+)\/(?:send|discard)$/.exec(url);
      if (taken) gone.add(taken[1]!);
      if (extra) {
        const res = extra(url, init);
        if (res) return res;
      }
      if (url === '/tickets/tk-1' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ data: makeTicket({ id: 'tk-1' }) });
      }
      if (url === '/tickets/tk-1/triage-suggestion' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ enabled: false, flagSource: 'default', suggestion: null });
      }
      if (url === '/tickets/tk-1/ai-drafts' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ data: drafts.filter((draft) => !gone.has(draft.id)) });
      }
      return makeJsonResponse({ success: true });
    });
  }

  const replyDraft = {
    id: 'draft-reply-1',
    kind: 'reply',
    content: 'Thanks for reaching out — please try rebooting the printer.',
    createdAt: '2026-08-01T12:00:00.000Z',
    runId: 'run-1',
  };

  const resolutionDraft = {
    id: 'draft-note-1',
    kind: 'resolution_note',
    content: 'Replaced the fuser assembly; printer now prints cleanly.',
    createdAt: '2026-08-01T12:00:00.000Z',
    runId: 'run-2',
  };

  it('renders an AI draft card with the kind label and editable content', async () => {
    mockDraftsApi([replyDraft]);
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    const card = await screen.findByTestId('ticket-ai-draft-reply');
    expect(card).toBeInTheDocument();
    const textarea = screen.getByTestId('ticket-ai-draft-reply-content') as HTMLTextAreaElement;
    expect(textarea.value).toBe(replyDraft.content);
    expect(screen.getByTestId('ticket-ai-draft-reply-send')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-ai-draft-reply-discard')).toBeInTheDocument();
  });

  it('labels a reply draft with its reply class (W01, #12384)', async () => {
    mockDraftsApi([{ ...replyDraft, replyClass: 'fix_confirmation' }, { ...resolutionDraft, replyClass: null }]);
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    const card = await screen.findByTestId('ticket-ai-draft-reply');
    expect(within(card).getByTestId('ticket-ai-draft-reply-class')).toHaveTextContent('Asks whether the fix worked');
    const note = await screen.findByTestId('ticket-ai-draft-resolution_note');
    expect(within(note).queryByTestId('ticket-ai-draft-reply-class')).toBeNull();
  });

  it('both AI draft card headers carry the ai_helpdesk Beta badge', async () => {
    mockDraftsApi([replyDraft, resolutionDraft]);
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    for (const kind of ['reply', 'resolution_note']) {
      const card = await screen.findByTestId(`ticket-ai-draft-${kind}`);
      expect(within(card).getByTestId('maturity-badge-ai_helpdesk')).toBeInTheDocument();
    }
  });

  it('renders a reply and a resolution_note draft simultaneously with per-kind testids', async () => {
    mockDraftsApi([replyDraft, resolutionDraft]);
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-ai-draft-reply');
    await screen.findByTestId('ticket-ai-draft-resolution_note');

    expect(screen.getByTestId('ticket-ai-draft-reply-content')).toHaveValue(replyDraft.content);
    expect(screen.getByTestId('ticket-ai-draft-resolution_note-content')).toHaveValue(resolutionDraft.content);
    expect(screen.getByTestId('ticket-ai-draft-reply-send')).toBeInTheDocument();
    // Send is reply-only — the API 409s a send on a resolution_note draft.
    expect(screen.queryByTestId('ticket-ai-draft-resolution_note-send')).toBeNull();
    expect(screen.getByTestId('ticket-ai-draft-reply-discard')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-ai-draft-resolution_note-discard')).toBeInTheDocument();
  });

  it('sends the (edited) draft content via runAction and removes the card', async () => {
    mockDraftsApi([replyDraft]);
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    const textarea = await screen.findByTestId('ticket-ai-draft-reply-content');
    fireEvent.change(textarea, { target: { value: 'Edited: please reboot the printer twice.' } });
    fireEvent.click(screen.getByTestId('ticket-ai-draft-reply-send'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/ai-drafts/draft-reply-1/send',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ content: 'Edited: please reboot the printer twice.' }),
        }),
      );
    });
    await waitFor(() => {
      expect(screen.queryByTestId('ticket-ai-draft-reply')).toBeNull();
    });
  });

  it('discards a draft via runAction without sending, and removes the card', async () => {
    mockDraftsApi([replyDraft]);
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-ai-draft-reply');
    fireEvent.click(screen.getByTestId('ticket-ai-draft-reply-discard'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/ai-drafts/draft-reply-1/discard',
        expect.objectContaining({ method: 'POST' }),
      );
    });
    expect(fetchMock).not.toHaveBeenCalledWith(
      '/tickets/tk-1/ai-drafts/draft-reply-1/send',
      expect.anything(),
    );
    await waitFor(() => {
      expect(screen.queryByTestId('ticket-ai-draft-reply')).toBeNull();
    });
  });

  it('on a 409 send conflict (already sent/discarded elsewhere), refetches and drops the stale card', async () => {
    // Keyed on an explicit "consumed" flag (flipped only by the conflicting
    // POST) rather than a raw GET call counter — the initial mount can
    // legitimately re-fetch ai-drafts more than once before the user ever
    // clicks Send, and a call-count-based fixture would flake on that.
    let consumed = false;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/tickets/tk-1' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ data: makeTicket({ id: 'tk-1' }) });
      }
      if (url === '/tickets/tk-1/triage-suggestion' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ enabled: false, flagSource: 'default', suggestion: null });
      }
      if (url === '/tickets/tk-1/ai-drafts' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ data: consumed ? [] : [replyDraft] });
      }
      if (url === '/tickets/tk-1/ai-drafts/draft-reply-1/send' && init?.method === 'POST') {
        consumed = true;
        return makeJsonResponse({ error: 'Draft is no longer active' }, false, 409);
      }
      return makeJsonResponse({ success: true });
    });

    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-ai-draft-reply');
    fireEvent.click(screen.getByTestId('ticket-ai-draft-reply-send'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/ai-drafts/draft-reply-1/send',
        expect.objectContaining({ method: 'POST' }),
      );
    });

    // The card can only disappear here via a refetch landing after `consumed`
    // flipped true (there is no successful-send optimistic-removal path on
    // this failing request) — so this proves the post-conflict refetch fired.
    await waitFor(() => {
      expect(screen.queryByTestId('ticket-ai-draft-reply')).toBeNull();
    });
  });

  it('prefills the resolve note from an active resolution_note draft and sends aiDraftId on resolve', async () => {
    mockDraftsApi([resolutionDraft]);
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench');
    // Wait for the resolution_note draft CARD to render — proof that aiDrafts
    // (and the aiDraftsRef it syncs to) has actually committed, not just that
    // the ai-drafts fetch was called. openResolveForm() reads the ref
    // synchronously inside the status-change handler below, so this is load-
    // bearing, not decorative.
    await screen.findByTestId('ticket-ai-draft-resolution_note');

    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });

    const note = screen.getByTestId('ticket-workbench-resolve-note') as HTMLTextAreaElement;
    expect(note.value).toBe(resolutionDraft.content);

    fireEvent.click(screen.getByTestId('ticket-workbench-resolve-submit'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/status',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ status: 'resolved', resolutionNote: resolutionDraft.content, aiDraftId: 'draft-note-1' }),
        }),
      );
    });
  });

  // C1 (#4191 final review): the technician editing the prefilled note before
  // submitting must NOT be silently replaced by the draft's original content.
  // Non-uniform fixture — the edited text is deliberately different from
  // resolutionDraft.content — so a regression that resends the draft's
  // content instead of the edited value fails loudly.
  it('C1: submits the technician-edited note (not the draft content) alongside aiDraftId', async () => {
    mockDraftsApi([resolutionDraft]);
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench');
    await screen.findByTestId('ticket-ai-draft-resolution_note');

    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });

    const note = screen.getByTestId('ticket-workbench-resolve-note') as HTMLTextAreaElement;
    expect(note.value).toBe(resolutionDraft.content);
    fireEvent.change(note, { target: { value: 'Technician-edited resolution note' } });

    fireEvent.click(screen.getByTestId('ticket-workbench-resolve-submit'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/status',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ status: 'resolved', resolutionNote: 'Technician-edited resolution note', aiDraftId: 'draft-note-1' }),
        }),
      );
    });
  });

  // I1 (#4191 final review): a 404 (stale draft id after a ticket switch,
  // e.g. resolveDraftId survived from a prior ticket's aiDrafts state) used
  // to fall through the `err.status === 409` check and loop forever. The
  // recovery must match the sibling send/discard handlers (any non-401).
  // Regression for a CI-only flake (I1 below, 2026-09-03 run 33724780964):
  // the resolve note came up '' although the draft badge was already on
  // screen. openResolveForm reads aiDraftsRef, which was synced in a PASSIVE
  // effect — flushed in a later macrotask than the commit that painted the
  // badge. RTL's findBy* normally hides the window with a setTimeout(0) drain
  // after the element appears, but under CI load the scheduler's flush can
  // lose to that drain. Bypassing the drain here reproduces the window
  // deterministically: red on the useEffect sync, green on useLayoutEffect.
  it('prefills the resolve note even when the status change lands in the same macrotask as the draft commit', async () => {
    let resolveAttempts = 0;
    let consumed = false;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/tickets/tk-1' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ data: makeTicket({ id: 'tk-1' }) });
      }
      if (url === '/tickets/tk-1/triage-suggestion' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ enabled: false, flagSource: 'default', suggestion: null });
      }
      if (url === '/tickets/tk-1/ai-drafts' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ data: consumed ? [] : [resolutionDraft] });
      }
      if (url === '/tickets/tk-1/status' && init?.method === 'POST') {
        resolveAttempts += 1;
        if (resolveAttempts === 1) {
          consumed = true;
          return makeJsonResponse({ error: 'Draft not found' }, false, 404);
        }
        return makeJsonResponse({ data: makeTicket({ id: 'tk-1', status: 'resolved' }) });
      }
      return makeJsonResponse({ success: true });
    });

    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    await screen.findByTestId('ticket-workbench');
    const previousWrapper = getConfig().asyncWrapper;
    configure({ asyncWrapper: (cb) => cb() });
    try {
      await screen.findByTestId('ticket-ai-draft-resolution_note');
      fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });
      const note = screen.getByTestId('ticket-workbench-resolve-note') as HTMLTextAreaElement;
      expect(note.value).toBe(resolutionDraft.content);
    } finally {
      configure({ asyncWrapper: previousWrapper });
    }
  });

  it('I1: on a 404 resolve conflict from a stale aiDraftId, drops it and retries without it (not just 409)', async () => {
    let resolveAttempts = 0;
    let consumed = false;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/tickets/tk-1' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ data: makeTicket({ id: 'tk-1' }) });
      }
      if (url === '/tickets/tk-1/triage-suggestion' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ enabled: false, flagSource: 'default', suggestion: null });
      }
      if (url === '/tickets/tk-1/ai-drafts' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ data: consumed ? [] : [resolutionDraft] });
      }
      if (url === '/tickets/tk-1/status' && init?.method === 'POST') {
        resolveAttempts += 1;
        if (resolveAttempts === 1) {
          consumed = true;
          return makeJsonResponse({ error: 'Draft not found' }, false, 404);
        }
        return makeJsonResponse({ data: makeTicket({ id: 'tk-1', status: 'resolved' }) });
      }
      return makeJsonResponse({ success: true });
    });

    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench');
    await screen.findByTestId('ticket-ai-draft-resolution_note');

    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });
    const note = screen.getByTestId('ticket-workbench-resolve-note') as HTMLTextAreaElement;
    expect(note.value).toBe(resolutionDraft.content);

    fireEvent.click(screen.getByTestId('ticket-workbench-resolve-submit'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/status',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ status: 'resolved', resolutionNote: resolutionDraft.content, aiDraftId: 'draft-note-1' }),
        }),
      );
    });

    expect(screen.getByTestId('ticket-workbench-resolve-form')).toBeInTheDocument();
    expect(note.value).toBe(resolutionDraft.content);

    fireEvent.click(screen.getByTestId('ticket-workbench-resolve-submit'));

    // The second submit must NOT loop the same 404 forever — it posts without
    // the now-dropped aiDraftId.
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/status',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ status: 'resolved', resolutionNote: resolutionDraft.content }),
        }),
      );
    });
  });

  it('on a 409 resolve conflict from a stale aiDraftId, keeps the typed note and retries without it', async () => {
    let resolveAttempts = 0;
    // Same rationale as the send-409 test above: an explicit "consumed" flag
    // (flipped by the first failing /status POST), not a raw GET call count.
    let consumed = false;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/tickets/tk-1' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ data: makeTicket({ id: 'tk-1' }) });
      }
      if (url === '/tickets/tk-1/triage-suggestion' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ enabled: false, flagSource: 'default', suggestion: null });
      }
      if (url === '/tickets/tk-1/ai-drafts' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ data: consumed ? [] : [resolutionDraft] });
      }
      if (url === '/tickets/tk-1/status' && init?.method === 'POST') {
        resolveAttempts += 1;
        if (resolveAttempts === 1) {
          // Someone else already consumed/discarded the draft between the
          // form opening and this submit.
          consumed = true;
          return makeJsonResponse({ error: 'Draft is no longer active' }, false, 409);
        }
        return makeJsonResponse({ data: makeTicket({ id: 'tk-1', status: 'resolved' }) });
      }
      return makeJsonResponse({ success: true });
    });

    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench');
    // Same rationale as the prefill test above: wait for the card, not just
    // the fetch call.
    await screen.findByTestId('ticket-ai-draft-resolution_note');

    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });
    const note = screen.getByTestId('ticket-workbench-resolve-note') as HTMLTextAreaElement;
    expect(note.value).toBe(resolutionDraft.content);

    fireEvent.click(screen.getByTestId('ticket-workbench-resolve-submit'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/status',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ status: 'resolved', resolutionNote: resolutionDraft.content, aiDraftId: 'draft-note-1' }),
        }),
      );
    });

    // The 409 keeps the form open with the typed note untouched, and drops
    // the now-dead aiDraftId.
    expect(screen.getByTestId('ticket-workbench-resolve-form')).toBeInTheDocument();
    expect(note.value).toBe(resolutionDraft.content);

    fireEvent.click(screen.getByTestId('ticket-workbench-resolve-submit'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/status',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ status: 'resolved', resolutionNote: resolutionDraft.content }),
        }),
      );
    });
  });

  it('never renders a card for a draft the ai-drafts endpoint does not return (consumed/discarded)', async () => {
    mockDraftsApi([]);
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/tickets/tk-1/ai-drafts'));
    expect(screen.queryByTestId('ticket-ai-draft-reply')).toBeNull();
    expect(screen.queryByTestId('ticket-ai-draft-resolution_note')).toBeNull();
  });

  // I2 (#4191 final review): ticket A's AI-draft card must clear as soon as
  // ticketId switches — not linger until ticket B's ai-drafts fetch resolves.
  // The new ticket's GET is held open (never resolved during the assertion)
  // so a regression that only clears on refetch-complete would still show
  // ticket A's stale card at the point we check.
  it('I2: clears stale AI-draft cards immediately on ticket switch, before the new fetch resolves', async () => {
    let resolveTk2Drafts!: (value: Response) => void;
    const tk2DraftsPromise = new Promise<Response>((resolve) => { resolveTk2Drafts = resolve; });

    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/tickets/tk-1' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ data: makeTicket({ id: 'tk-1', internalNumber: 'T-2026-0001' }) });
      }
      if (url === '/tickets/tk-2' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ data: makeTicket({ id: 'tk-2', internalNumber: 'T-2026-0002' }) });
      }
      if (url === '/tickets/tk-1/triage-suggestion' || url === '/tickets/tk-2/triage-suggestion') {
        return makeJsonResponse({ enabled: false, flagSource: 'default', suggestion: null });
      }
      if (url === '/tickets/tk-1/ai-drafts' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ data: [replyDraft] });
      }
      if (url === '/tickets/tk-2/ai-drafts' && (!init?.method || init.method === 'GET')) {
        return tk2DraftsPromise; // held open deliberately
      }
      return makeJsonResponse({ success: true });
    });

    const { rerender } = render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    await screen.findByTestId('ticket-ai-draft-reply');

    rerender(<TicketWorkbench ticketId="tk-2" assignees={[]} />);

    await waitFor(() => {
      expect(screen.getByTestId('ticket-workbench-number')).toHaveTextContent('T-2026-0002');
    });
    // Ticket A's card is gone even though ticket B's ai-drafts fetch is still
    // unresolved at this point.
    expect(screen.queryByTestId('ticket-ai-draft-reply')).toBeNull();

    resolveTk2Drafts(makeJsonResponse({ data: [resolutionDraft] }));
    await screen.findByTestId('ticket-ai-draft-resolution_note');
  });

  // #4469 — the two draft cards are independent operations (different draft
  // ids); acting on one must not block the other. Holds the reply's send
  // request open (never resolved during the assertion) so the resolution_note
  // card's discard click happens while sendingDraftId is still set to the
  // OTHER draft's id — a regression that guards on "any in-flight action"
  // rather than "this draft's own in-flight action" would silently swallow
  // the discard click here (the button isn't visually disabled, but the
  // handler's guard clause no-ops before the fetch fires).
  it('#4469: discarding one draft while the other is mid-send still fires the discard request', async () => {
    let resolveSend!: (value: Response) => void;
    const sendPromise = new Promise<Response>((resolve) => { resolveSend = resolve; });

    mockDraftsApi([replyDraft, resolutionDraft], (url, init) => {
      if (url === '/tickets/tk-1/ai-drafts/draft-reply-1/send' && init?.method === 'POST') {
        return sendPromise as unknown as Response;
      }
      return null;
    });

    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    await screen.findByTestId('ticket-ai-draft-reply');
    await screen.findByTestId('ticket-ai-draft-resolution_note');

    fireEvent.click(screen.getByTestId('ticket-ai-draft-reply-send'));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/ai-drafts/draft-reply-1/send',
        expect.objectContaining({ method: 'POST' }),
      );
    });

    // Reply's send is still in flight (sendPromise unresolved) when the
    // resolution_note card is discarded.
    fireEvent.click(screen.getByTestId('ticket-ai-draft-resolution_note-discard'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/ai-drafts/draft-note-1/discard',
        expect.objectContaining({ method: 'POST' }),
      );
    });

    resolveSend(makeJsonResponse({ success: true }));
    await waitFor(() => {
      expect(screen.queryByTestId('ticket-ai-draft-reply')).toBeNull(); // send completed, card removed
    });
  });
});

describe('TicketWorkbench AI proposal card (#4211)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** Same idiom as mockDraftsApi above: ticket GET, triage-suggestion GET
   *  (disabled), ai-drafts GET (empty), and a stubbed ai-proposal GET. */
  function mockProposalApi(
    proposalData: unknown,
    extra?: (url: string, init?: RequestInit) => Response | null,
  ) {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (extra) {
        const res = extra(url, init);
        if (res) return res;
      }
      if (url === '/tickets/tk-1' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ data: makeTicket({ id: 'tk-1' }) });
      }
      if (url === '/tickets/tk-1/triage-suggestion' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ enabled: false, flagSource: 'default', suggestion: null });
      }
      if (url === '/tickets/tk-1/ai-drafts' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ data: [] });
      }
      if (url === '/tickets/tk-1/ai-proposal' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ data: proposalData });
      }
      return makeJsonResponse({ success: true });
    });
  }

  it('renders the proposal fetched for the ticket', async () => {
    mockProposalApi({ runId: 'run-1', finishedAt: null, proposal: { version: 1, summary: 'Spooler wedged.' } });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    expect(await screen.findByTestId('ai-agent-run-triage-summary')).toHaveTextContent('Spooler wedged.');
    // #4211 review: this file's `t` is bound to the 'tickets' namespace
    // (useTranslation('tickets')), but the card's heading key
    // (aiAgentsPage.runs.triage.title) lives in 'settings' — against the
    // REAL i18next instance (this file mocks neither react-i18next nor
    // TicketProposalCard), an un-namespaced `t()` call would silently
    // render the raw key string here instead of real text. Asserting the
    // actual translated heading is what would have caught that.
    expect(screen.getByText('Ticket triage')).toBeInTheDocument();
    expect(screen.getByTestId('ai-agent-run-triage-post-note')).toHaveTextContent('Post as private note');
  });

  it('posts the summary as a private note through runAction and refetches', async () => {
    mockProposalApi({ runId: 'run-1', finishedAt: null, proposal: { version: 1, summary: 'Spooler wedged.' } });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ai-agent-run-triage-post-note');
    fireEvent.click(screen.getByTestId('ai-agent-run-triage-post-note'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/ai-proposal/post-note',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ runId: 'run-1', content: 'Spooler wedged.' }),
        }),
      );
    });
  });

  it('renders no card when the endpoint returns null data', async () => {
    mockProposalApi(null);
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench');
    expect(screen.queryByTestId('ai-agent-run-triage')).toBeNull();
  });

  // #4211 review: a failed post must leave the card mounted (so the
  // technician can retry) and must reset the disabled state via runAction's
  // `finally` — a missing reset would wedge the button after the first
  // failure. Mirrors the sibling ai-drafts 409-retry regression test above.
  it('a failed post leaves the card visible and re-enables the button', async () => {
    let postCalls = 0;
    mockProposalApi(
      { runId: 'run-1', finishedAt: null, proposal: { version: 1, summary: 'Spooler wedged.' } },
      (url, init) => {
        if (url === '/tickets/tk-1/ai-proposal/post-note' && init?.method === 'POST') {
          postCalls += 1;
          return makeJsonResponse({ error: 'boom' }, false, 500);
        }
        return null;
      },
    );
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    const button = await screen.findByTestId('ai-agent-run-triage-post-note');
    fireEvent.click(button);

    await waitFor(() => expect(postCalls).toBe(1));
    // Card survives the failure — the technician can retry.
    await waitFor(() => {
      expect(screen.getByTestId('ai-agent-run-triage-post-note')).toHaveAttribute('aria-disabled', 'false');
    });
    expect(screen.getByTestId('ai-agent-run-triage-summary')).toHaveTextContent('Spooler wedged.');

    // Retry actually re-fires the request (button wasn't permanently wedged).
    fireEvent.click(screen.getByTestId('ai-agent-run-triage-post-note'));
    await waitFor(() => expect(postCalls).toBe(2));
  });

  it('disables the post-note button while the request is in flight', async () => {
    let resolvePost!: (value: Response) => void;
    const postPromise = new Promise<Response>((resolve) => { resolvePost = resolve; });
    mockProposalApi(
      { runId: 'run-1', finishedAt: null, proposal: { version: 1, summary: 'Spooler wedged.' } },
      (url, init) => {
        if (url === '/tickets/tk-1/ai-proposal/post-note' && init?.method === 'POST') {
          return postPromise as unknown as Response;
        }
        return null;
      },
    );
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    const button = await screen.findByTestId('ai-agent-run-triage-post-note');
    fireEvent.click(button);

    await waitFor(() => {
      expect(screen.getByTestId('ai-agent-run-triage-post-note')).toHaveAttribute('aria-disabled', 'true');
    });

    resolvePost(makeJsonResponse({ success: true }));
  });

  // #4211 review: refetchAiProposal must not clear a CORRECTLY-loaded ticket
  // B card with a stale failure response for ticket A that lands after the
  // switch. The earlier version applied its staleness guard only to the
  // success path, so a slow-failing A response unconditionally nulled
  // whatever B had already rendered.
  it('a stale failing fetch for the previous ticket does not clear the new ticket\'s card', async () => {
    let rejectTk1Proposal!: () => void;
    const tk1ProposalPromise = new Promise<Response>((_resolve, reject) => { rejectTk1Proposal = () => reject(new Error('network blip')); });

    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/tickets/tk-1' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ data: makeTicket({ id: 'tk-1', internalNumber: 'T-2026-0001' }) });
      }
      if (url === '/tickets/tk-2' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ data: makeTicket({ id: 'tk-2', internalNumber: 'T-2026-0002' }) });
      }
      if (url === '/tickets/tk-1/triage-suggestion' || url === '/tickets/tk-2/triage-suggestion') {
        return makeJsonResponse({ enabled: false, flagSource: 'default', suggestion: null });
      }
      if (url === '/tickets/tk-1/ai-drafts' || url === '/tickets/tk-2/ai-drafts') {
        return makeJsonResponse({ data: [] });
      }
      if (url === '/tickets/tk-1/ai-proposal' && (!init?.method || init.method === 'GET')) {
        return tk1ProposalPromise; // held open deliberately, rejected after the switch
      }
      if (url === '/tickets/tk-2/ai-proposal' && (!init?.method || init.method === 'GET')) {
        return makeJsonResponse({ data: { runId: 'run-2', finishedAt: null, proposal: { version: 1, summary: 'Ticket B proposal.' } } });
      }
      return makeJsonResponse({ success: true });
    });

    const { rerender } = render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    await screen.findByTestId('ticket-workbench');

    rerender(<TicketWorkbench ticketId="tk-2" assignees={[]} />);
    await waitFor(() => {
      expect(screen.getByTestId('ticket-workbench-number')).toHaveTextContent('T-2026-0002');
    });
    expect(await screen.findByTestId('ai-agent-run-triage-summary')).toHaveTextContent('Ticket B proposal.');

    // Ticket A's held-open request now fails.
    rejectTk1Proposal();
    await Promise.resolve().then(() => Promise.resolve()); // let the rejection's microtasks settle

    // Ticket B's card must still be there.
    expect(screen.getByTestId('ai-agent-run-triage-summary')).toHaveTextContent('Ticket B proposal.');
  });
});

describe('TicketWorkbench pending/on_hold prompt', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('choosing pending does not POST immediately; pending form appears', async () => {
    mockTicketApiWithUsers({ 'tk-1': makeTicket() });
    render(<TicketWorkbench ticketId="tk-1" />);

    await screen.findByTestId('ticket-workbench');
    expect(screen.queryByTestId('ticket-workbench-pending-form')).toBeNull();

    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'pending' } });

    expect(screen.getByTestId('ticket-workbench-pending-form')).toBeInTheDocument();
    expect(mutationCalls()).toHaveLength(0);
  });

  it('pending submit with reason POSTs {status:pending, pendingReason}', async () => {
    mockTicketApiWithUsers({ 'tk-1': makeTicket() });
    render(<TicketWorkbench ticketId="tk-1" />);

    await screen.findByTestId('ticket-workbench');
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'pending' } });

    fireEvent.change(screen.getByTestId('ticket-workbench-pending-reason'), {
      target: { value: 'Waiting on vendor' },
    });
    fireEvent.click(screen.getByTestId('ticket-workbench-pending-submit'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/status',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ status: 'pending', pendingReason: 'Waiting on vendor' }),
        })
      );
    });
    await waitFor(() => {
      expect(screen.queryByTestId('ticket-workbench-pending-form')).toBeNull();
    });
  });

  it('pending submit with empty reason POSTs {status:pending} only (no pendingReason key)', async () => {
    mockTicketApiWithUsers({ 'tk-1': makeTicket() });
    render(<TicketWorkbench ticketId="tk-1" />);

    await screen.findByTestId('ticket-workbench');
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'pending' } });
    fireEvent.click(screen.getByTestId('ticket-workbench-pending-submit'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/status',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ status: 'pending' }),
        })
      );
    });
  });

  it('on_hold opens the same pending form with "Put on hold" button label', async () => {
    mockTicketApiWithUsers({ 'tk-1': makeTicket() });
    render(<TicketWorkbench ticketId="tk-1" />);

    await screen.findByTestId('ticket-workbench');
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'on_hold' } });

    expect(screen.getByTestId('ticket-workbench-pending-form')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-workbench-pending-submit')).toHaveTextContent('Put on hold');
  });

  it('the status select keeps showing the chosen target status while the pending form is open (does not snap back)', async () => {
    mockTicketApiWithUsers({ 'tk-1': makeTicket({ status: 'open' }) });
    render(<TicketWorkbench ticketId="tk-1" />);

    await screen.findByTestId('ticket-workbench');
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'pending' } });

    expect(screen.getByTestId('ticket-workbench-pending-form')).toBeInTheDocument();
    // Discriminating assertion: an orphan <select> value with no matching option
    // reads as '' in jsdom, so assert the actual chosen status, not just non-empty.
    expect(screen.getByTestId('ticket-workbench-status')).toHaveValue('pending');
  });

  it('says the status change was not saved when the ticket is closed with the form open', async () => {
    mockTicketApiWithUsers({ 'tk-1': makeTicket({ status: 'open' }) });
    const { unmount } = render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'pending' } });
    showToast.mockClear();
    unmount();
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));
  });

  it('says nothing when the ticket is closed without a form open', async () => {
    mockTicketApiWithUsers({ 'tk-1': makeTicket({ status: 'open' }) });
    const { unmount } = render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');
    showToast.mockClear();
    unmount();
    expect(showToast).not.toHaveBeenCalled();
  });

  it('says the status change was not saved when the resolve form is left by switching tickets', async () => {
    mockTicketApiWithUsers({ 'tk-1': makeTicket({ status: 'open' }), 'tk-2': makeTicket({ id: 'tk-2', status: 'open' }) });
    const { rerender } = render(<TicketWorkbench ticketId="tk-1" />);

    await screen.findByTestId('ticket-workbench');
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });
    expect(screen.getByTestId('ticket-workbench-resolve-form')).toBeInTheDocument();
    showToast.mockClear();

    rerender(<TicketWorkbench ticketId="tk-2" />);

    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'warning',
      message: 'Status change not saved. Add the note and resolve to save it.',
    }));
  });

  it('stays quiet when a ticket is left with no form open', async () => {
    mockTicketApiWithUsers({ 'tk-1': makeTicket({ status: 'open' }), 'tk-2': makeTicket({ id: 'tk-2', status: 'open' }) });
    const { rerender } = render(<TicketWorkbench ticketId="tk-1" />);

    await screen.findByTestId('ticket-workbench');
    showToast.mockClear();
    rerender(<TicketWorkbench ticketId="tk-2" />);

    expect(showToast).not.toHaveBeenCalled();
  });

  it('cancelling the pending form reverts the select back to the ticket\'s real status', async () => {
    mockTicketApiWithUsers({ 'tk-1': makeTicket({ status: 'open' }) });
    render(<TicketWorkbench ticketId="tk-1" />);

    await screen.findByTestId('ticket-workbench');
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'on_hold' } });
    expect(screen.getByTestId('ticket-workbench-status')).toHaveValue('on_hold');

    fireEvent.click(screen.getByText('Cancel'));

    expect(screen.queryByTestId('ticket-workbench-pending-form')).toBeNull();
    expect(screen.getByTestId('ticket-workbench-status')).toHaveValue('open');
  });
});

describe('TicketWorkbench rail and resolution note visibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('resolutionNote is NOT shown when status is open', async () => {
    mockTicketApiWithUsers({
      'tk-1': makeTicket({ status: 'open', resolutionNote: 'Fixed the thing' }),
    });
    render(<TicketWorkbench ticketId="tk-1" />);

    await screen.findByTestId('ticket-workbench-rail');
    expect(screen.queryByText('Fixed the thing')).toBeNull();
  });

  it('resolutionNote IS shown when status is resolved', async () => {
    mockTicketApiWithUsers({
      'tk-1': makeTicket({ status: 'resolved', resolutionNote: 'Fixed the thing' }),
    });
    render(<TicketWorkbench ticketId="tk-1" />);

    await screen.findByTestId('ticket-workbench-rail');
    expect(screen.getByText('Fixed the thing')).toBeInTheDocument();
  });
});

describe('TicketWorkbench refreshToken prop', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('bumping refreshToken refetches the ticket detail', async () => {
    mockTicketApiWithUsers({ 'tk-1': makeTicket() });
    const { rerender } = render(<TicketWorkbench ticketId="tk-1" refreshToken={0} />);

    await screen.findByTestId('ticket-workbench');
    const initialFetchCount = fetchMock.mock.calls.filter(([url]) => String(url) === '/tickets/tk-1').length;

    rerender(<TicketWorkbench ticketId="tk-1" refreshToken={1} />);

    await waitFor(() => {
      const newCount = fetchMock.mock.calls.filter(([url]) => String(url) === '/tickets/tk-1').length;
      expect(newCount).toBeGreaterThan(initialFetchCount);
    });
  });

  it('switching tickets with a non-zero refreshToken fetches the new ticket exactly once', async () => {
    mockTicketApiWithUsers({
      'tk-a': makeTicket({ id: 'tk-a', internalNumber: 'T-2026-0001' }),
      'tk-b': makeTicket({ id: 'tk-b', internalNumber: 'T-2026-0002' })
    });
    const { rerender } = render(<TicketWorkbench ticketId="tk-a" refreshToken={1} />);

    await screen.findByTestId('ticket-workbench');

    // j/k switch: only the ticketId changes; the token stays at its bumped value.
    rerender(<TicketWorkbench ticketId="tk-b" refreshToken={1} />);

    await waitFor(() => {
      expect(screen.getByTestId('ticket-workbench-number')).toHaveTextContent('T-2026-0002');
    });
    // Without the ref guard, the stale refreshToken effect re-fires on the new
    // load identity and double-fetches the ticket on every switch.
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === '/tickets/tk-b')).toHaveLength(1);
  });
});

/** Helper: ticket GETs succeed, but POST /tickets/:id/status fails with a 500. */
function mockTicketApiWithFailingStatus(detailById: Record<string, TicketDetail>) {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === '/users') return makeJsonResponse({ data: [] });
    if (init?.method === 'POST' && /\/status$/.test(url)) {
      return makeJsonResponse({ error: 'boom' }, false, 500);
    }
    if (!init?.method || init.method === 'GET') {
      const match = url.match(/^\/tickets\/([^/]+)$/);
      if (match && detailById[match[1]]) {
        return makeJsonResponse({ data: detailById[match[1]] });
      }
    }
    return makeJsonResponse({ success: true });
  });
}

describe('TicketWorkbench forms keep input when the status POST fails', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('pending form stays open and retains the typed reason on a failed POST', async () => {
    mockTicketApiWithFailingStatus({ 'tk-1': makeTicket() });
    render(<TicketWorkbench ticketId="tk-1" />);

    await screen.findByTestId('ticket-workbench');
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'pending' } });
    fireEvent.change(screen.getByTestId('ticket-workbench-pending-reason'), {
      target: { value: 'Waiting on vendor' }
    });
    fireEvent.click(screen.getByTestId('ticket-workbench-pending-submit'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/tickets/tk-1/status', expect.objectContaining({ method: 'POST' }));
    });
    // Failure must NOT close the form or clear what the tech typed.
    expect(screen.getByTestId('ticket-workbench-pending-form')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-workbench-pending-reason')).toHaveValue('Waiting on vendor');
  });

  it('resolve form stays open and retains the typed note on a failed POST', async () => {
    mockTicketApiWithFailingStatus({ 'tk-1': makeTicket() });
    render(<TicketWorkbench ticketId="tk-1" />);

    await screen.findByTestId('ticket-workbench');
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });
    fireEvent.change(screen.getByTestId('ticket-workbench-resolve-note'), {
      target: { value: 'Replaced the toner cartridge.' }
    });
    fireEvent.click(screen.getByTestId('ticket-workbench-resolve-submit'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/tickets/tk-1/status', expect.objectContaining({ method: 'POST' }));
    });
    expect(screen.getByTestId('ticket-workbench-resolve-form')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-workbench-resolve-note')).toHaveValue('Replaced the toner cartridge.');
  });
});

describe('TicketWorkbench sticky composer across refreshes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps the composer mounted (and its internal-note tab selected) across a refresh after send', async () => {
    // The first GET resolves immediately; the reload GET after send stays
    // pending until we release it, so the in-flight refresh state commits
    // (instant mocks never let the loading=true render reach the DOM).
    let releaseReload: (() => void) | null = null;
    let ticketGets = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/users') return makeJsonResponse({ data: [] });
      if ((!init?.method || init.method === 'GET') && url === '/tickets/tk-1') {
        ticketGets += 1;
        if (ticketGets === 1) return makeJsonResponse({ data: makeTicket() });
        return new Promise<Response>((resolve) => {
          releaseReload = () => resolve(makeJsonResponse({ data: makeTicket() }));
        });
      }
      return makeJsonResponse({ success: true });
    });

    render(<TicketWorkbench ticketId="tk-1" />);

    await screen.findByTestId('ticket-workbench');
    fireEvent.click(screen.getByTestId('ticket-composer-tab-internal'));
    expect(screen.getByTestId('ticket-composer-tab-internal')).toHaveAttribute('aria-checked', 'true');

    fireEvent.change(screen.getByTestId('ticket-composer-input'), { target: { value: 'internal note body' } });
    fireEvent.click(screen.getByTestId('ticket-composer-send'));

    // Send landed and the reload GET is now in flight (held open by the mock).
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/comments',
        expect.objectContaining({ method: 'POST' })
      );
    });
    await waitFor(() => {
      expect(releaseReload).not.toBeNull();
    });

    // Mid-refresh: the skeleton must NOT replace the mounted tree.
    expect(screen.queryByTestId('ticket-workbench-loading')).toBeNull();
    expect(screen.getByTestId('ticket-composer-tab-internal')).toHaveAttribute('aria-checked', 'true');

    releaseReload!();

    // After the refresh settles the composer is still on the internal tab.
    await waitFor(() => {
      expect(screen.getByTestId('ticket-workbench')).not.toHaveAttribute('aria-busy');
    });
    expect(screen.getByTestId('ticket-composer-tab-internal')).toHaveAttribute('aria-checked', 'true');
  });

  it('switching tickets still shows the skeleton and resets the composer (no draft/mode leak)', async () => {
    mockTicketApiWithUsers({
      'tk-a': makeTicket({ id: 'tk-a', internalNumber: 'T-2026-0001' }),
      'tk-b': makeTicket({ id: 'tk-b', internalNumber: 'T-2026-0002' })
    });
    const { rerender } = render(<TicketWorkbench ticketId="tk-a" />);

    await screen.findByTestId('ticket-workbench');
    fireEvent.click(screen.getByTestId('ticket-composer-tab-internal'));
    fireEvent.change(screen.getByTestId('ticket-composer-input'), { target: { value: 'draft for ticket A' } });

    rerender(<TicketWorkbench ticketId="tk-b" />);

    await waitFor(() => {
      expect(screen.getByTestId('ticket-workbench-number')).toHaveTextContent('T-2026-0002');
    });
    // Ticket B must not inherit ticket A's draft or internal mode.
    expect(screen.getByTestId('ticket-composer-input')).toHaveValue('');
    expect(screen.getByTestId('ticket-composer-tab-reply')).toHaveAttribute('aria-checked', 'true');
  });
});

describe('TicketWorkbench host-supplied assignees prop', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('uses the provided list and never self-fetches /users', async () => {
    mockTicketApi({ 'tk-1': makeTicket() });
    const provided = [{ id: 'u-7', name: 'Hosted Hank', email: 'hank@test.com' }];
    render(<TicketWorkbench ticketId="tk-1" assignees={provided} />);

    const select = await screen.findByTestId('ticket-workbench-assignee');
    expect(select).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Hosted Hank' })).toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === '/users')).toHaveLength(0);
  });

  it('assignees={null} hides the picker (degraded mode) without fetching /users', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ assignedTo: 'u-9', assigneeName: 'Alice' }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={null} />);

    await screen.findByTestId('ticket-workbench-assignee-name');
    expect(screen.queryByTestId('ticket-workbench-assignee')).toBeNull();
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === '/users')).toHaveLength(0);
  });
});

describe('TicketWorkbench optimistic updates & background reconcile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchConfigMock.mockResolvedValue(null);
  });

  /**
   * First detail GET resolves immediately; mutations succeed; the post-mutation
   * reconcile GET stays pending until released. Lets us assert the optimistic
   * value renders BEFORE the reconcile lands, and that no skeleton/aria-busy
   * appears during a background reconcile.
   */
  function mockWithHeldReconcile(initial: TicketDetail) {
    let releaseReload: (() => void) | null = null;
    let ticketGets = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/users') return makeJsonResponse({ data: [] });
      if ((!init?.method || init.method === 'GET') && url === `/tickets/${initial.id}`) {
        ticketGets += 1;
        if (ticketGets === 1) return makeJsonResponse({ data: initial });
        // Reconcile returns the UNCHANGED ticket — if the UI were reconcile-driven
        // (not optimistic) the select would revert once this resolves.
        return new Promise<Response>((resolve) => {
          releaseReload = () => resolve(makeJsonResponse({ data: initial }));
        });
      }
      return makeJsonResponse({ success: true });
    });
    return { release: () => releaseReload?.() };
  }

  it('reflects a status change immediately and reconciles in the background (no skeleton, not aria-busy)', async () => {
    mockWithHeldReconcile(makeTicket({ status: 'open' }));
    render(<TicketWorkbench ticketId="tk-1" />);

    await screen.findByTestId('ticket-workbench');
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'closed' } });

    // Optimistic: the controlled select shows the new value before the reconcile GET resolves.
    await waitFor(() => {
      expect(screen.getByTestId('ticket-workbench-status')).toHaveValue('closed');
    });
    // Background reconcile must not blank the pane with the skeleton or mark it busy.
    expect(screen.queryByTestId('ticket-workbench-loading')).toBeNull();
    expect(screen.getByTestId('ticket-workbench')).not.toHaveAttribute('aria-busy');
  });

  it('reflects a priority change immediately (optimistic, before reconcile)', async () => {
    const { release } = mockWithHeldReconcile(makeTicket({ priority: 'normal' }));
    render(<TicketWorkbench ticketId="tk-1" />);

    await screen.findByTestId('ticket-workbench');
    fireEvent.change(screen.getByTestId('ticket-workbench-priority'), { target: { value: 'high' } });

    await waitFor(() => {
      expect(screen.getByTestId('ticket-workbench-priority')).toHaveValue('high');
    });
    expect(screen.getByTestId('ticket-workbench')).not.toHaveAttribute('aria-busy');
    release(); // the held reconcile (unchanged ticket) must NOT revert the optimistic value
    await waitFor(() => {
      expect(screen.getByTestId('ticket-workbench-priority')).toHaveValue('high');
    });
  });

  it('notifies the host of the optimistic row patch via onTicketPatched', async () => {
    mockWithHeldReconcile(makeTicket({ status: 'open' }));
    const onTicketPatched = vi.fn();
    render(<TicketWorkbench ticketId="tk-1" onTicketPatched={onTicketPatched} />);

    await screen.findByTestId('ticket-workbench');
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'closed' } });

    await waitFor(() => {
      expect(onTicketPatched).toHaveBeenCalledWith('tk-1', expect.objectContaining({ status: 'closed' }));
    });
  });
});

// ─── Custom statuses (config path) ───────────────────────────────────────────

const makeConfig = (overrides: Partial<TicketConfig> = {}): TicketConfig => ({
  statuses: [
    { id: 'st-new', name: 'New', coreStatus: 'new', color: null, sortOrder: 0, isSystem: true, isActive: true },
    { id: 'st-open', name: 'Open', coreStatus: 'open', color: null, sortOrder: 0, isSystem: true, isActive: true },
    { id: 'st-waiting', name: 'Waiting on customer', coreStatus: 'pending', color: '#ffaa00', sortOrder: 1, isSystem: false, isActive: true },
    { id: 'st-pending', name: 'Pending', coreStatus: 'pending', color: null, sortOrder: 0, isSystem: true, isActive: true },
    { id: 'st-hold', name: 'On hold', coreStatus: 'on_hold', color: null, sortOrder: 0, isSystem: true, isActive: true },
    { id: 'st-done', name: 'Done & verified', coreStatus: 'resolved', color: '#00aa55', sortOrder: 1, isSystem: false, isActive: true },
    { id: 'st-resolved', name: 'Resolved', coreStatus: 'resolved', color: null, sortOrder: 0, isSystem: true, isActive: true },
    { id: 'st-closed', name: 'Closed', coreStatus: 'closed', color: null, sortOrder: 0, isSystem: true, isActive: true }
  ],
  priorities: {
    urgent: { label: 'Urgent', responseSlaMinutes: null, resolutionSlaMinutes: null },
    high: { label: 'High', responseSlaMinutes: null, resolutionSlaMinutes: null },
    normal: { label: 'Normal', responseSlaMinutes: null, resolutionSlaMinutes: null },
    low: { label: 'Low', responseSlaMinutes: null, resolutionSlaMinutes: null }
  },
  ...overrides
});

describe('TicketWorkbench status select offers only allowed transitions (#14316)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchConfigMock.mockResolvedValue(null);
  });

  const optionValues = (select: HTMLElement) =>
    Array.from(select.querySelectorAll('option')).map((o) => (o as HTMLOptionElement).value);

  it('an open ticket does not offer New', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ status: 'open' }) });
    render(<TicketWorkbench ticketId="tk-1" />);
    const select = await screen.findByTestId('ticket-workbench-status');
    expect(optionValues(select)).toEqual(['open', 'pending', 'on_hold', 'resolved', 'closed']);
  });

  it('a resolved ticket offers only itself, open and closed', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ status: 'resolved' }) });
    render(<TicketWorkbench ticketId="tk-1" />);
    const select = await screen.findByTestId('ticket-workbench-status');
    expect(optionValues(select)).toEqual(['open', 'resolved', 'closed']);
  });

  it('a closed ticket offers itself and open, and its current status is present', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ status: 'closed' }) });
    render(<TicketWorkbench ticketId="tk-1" />);
    const select = await screen.findByTestId('ticket-workbench-status');
    expect(optionValues(select)).toEqual(['open', 'closed']);
  });

  it('config path keeps same-core custom statuses and omits unreachable core groups', async () => {
    fetchConfigMock.mockResolvedValue(makeConfig({
      statuses: [
        ...makeConfig().statuses,
        { id: 'st-triage', name: 'Triage', coreStatus: 'open', color: null, sortOrder: 1, isSystem: false, isActive: true },
      ],
    }));
    mockTicketApi({ 'tk-1': makeTicket({ status: 'open' }) });
    render(<TicketWorkbench ticketId="tk-1" />);
    const select = await screen.findByTestId('ticket-workbench-status');
    await waitFor(() => expect(select.querySelectorAll('optgroup').length).toBeGreaterThan(0));
    expect(screen.getByRole('option', { name: 'Triage' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Open' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'New' })).toBeNull();
    expect(screen.getByRole('option', { name: 'Waiting on customer' })).toBeInTheDocument();
  });
});

describe('TicketWorkbench custom-status select (config path)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchConfigMock.mockResolvedValue(null);
  });

  it('renders optgroups from config and selecting a non-gated custom status posts {statusId}', async () => {
    fetchConfigMock.mockResolvedValue(makeConfig());
    mockTicketApi({ 'tk-1': makeTicket({ status: 'open' }) });
    render(<TicketWorkbench ticketId="tk-1" />);

    const select = await screen.findByTestId('ticket-workbench-status');
    // optgroups render once config resolves.
    await waitFor(() => {
      expect(select.querySelectorAll('optgroup').length).toBeGreaterThan(0);
    });
    expect(screen.getByRole('option', { name: 'Waiting on customer' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Done & verified' })).toBeInTheDocument();
    // The core status behind a custom name, for the browser tests.
    expect(screen.getByRole('option', { name: 'Waiting on customer' })).toHaveAttribute('data-core-status', 'pending');
    expect(screen.getByRole('option', { name: 'Done & verified' })).toHaveAttribute('data-core-status', 'resolved');

    // Pick the built-in Closed row → posts statusId, never status.
    fireEvent.change(select, { target: { value: 'st-closed' } });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/status',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ statusId: 'st-closed' }) })
      );
    });
  });

  it('picking a custom RESOLVED-core status opens the resolve form and submits {statusId, resolutionNote}', async () => {
    fetchConfigMock.mockResolvedValue(makeConfig());
    mockTicketApi({ 'tk-1': makeTicket({ status: 'open' }) });
    render(<TicketWorkbench ticketId="tk-1" />);

    const select = await screen.findByTestId('ticket-workbench-status');
    await waitFor(() => expect(select.querySelectorAll('optgroup').length).toBeGreaterThan(0));

    fireEvent.change(select, { target: { value: 'st-done' } });

    // Same resolve form as the core path; no mutation until the note submits.
    expect(screen.getByTestId('ticket-workbench-resolve-form')).toBeInTheDocument();
    expect(mutationCalls()).toHaveLength(0);

    fireEvent.change(screen.getByTestId('ticket-workbench-resolve-note'), {
      target: { value: 'Verified the fix.' }
    });
    fireEvent.click(screen.getByTestId('ticket-workbench-resolve-submit'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/status',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ statusId: 'st-done', resolutionNote: 'Verified the fix.' })
        })
      );
    });
  });

  it('resolve patch carries the custom status name/colour so the host banner never shows the stale name', async () => {
    fetchConfigMock.mockResolvedValue(makeConfig());
    mockTicketApi({ 'tk-1': makeTicket({ status: 'open', statusName: 'Open' }) });
    const onTicketPatched = vi.fn();
    render(<TicketWorkbench ticketId="tk-1" onTicketPatched={onTicketPatched} />);

    const select = await screen.findByTestId('ticket-workbench-status');
    await waitFor(() => expect(select.querySelectorAll('optgroup').length).toBeGreaterThan(0));
    fireEvent.change(select, { target: { value: 'st-done' } });
    fireEvent.change(screen.getByTestId('ticket-workbench-resolve-note'), { target: { value: 'Verified the fix.' } });
    fireEvent.click(screen.getByTestId('ticket-workbench-resolve-submit'));

    await waitFor(() => {
      expect(onTicketPatched).toHaveBeenCalledWith('tk-1', expect.objectContaining({
        status: 'resolved', statusName: 'Done & verified', statusColor: '#00aa55',
      }));
    });
  });

  it('a plain resolve clears the stale custom status name in the patch', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ status: 'open', statusName: 'Open' }) });
    const onTicketPatched = vi.fn();
    render(<TicketWorkbench ticketId="tk-1" onTicketPatched={onTicketPatched} />);

    await screen.findByTestId('ticket-workbench');
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });
    fireEvent.change(screen.getByTestId('ticket-workbench-resolve-note'), { target: { value: 'Replaced the toner.' } });
    fireEvent.click(screen.getByTestId('ticket-workbench-resolve-submit'));

    await waitFor(() => {
      expect(onTicketPatched).toHaveBeenCalledWith('tk-1', expect.objectContaining({
        status: 'resolved', statusName: null, statusColor: null,
      }));
    });
  });

  it('picking a custom PENDING-core status opens the pending form and submits {statusId, pendingReason}', async () => {
    fetchConfigMock.mockResolvedValue(makeConfig());
    mockTicketApi({ 'tk-1': makeTicket({ status: 'open' }) });
    render(<TicketWorkbench ticketId="tk-1" />);

    const select = await screen.findByTestId('ticket-workbench-status');
    await waitFor(() => expect(select.querySelectorAll('optgroup').length).toBeGreaterThan(0));

    fireEvent.change(select, { target: { value: 'st-waiting' } });

    expect(screen.getByTestId('ticket-workbench-pending-form')).toBeInTheDocument();
    expect(mutationCalls()).toHaveLength(0);

    fireEvent.change(screen.getByTestId('ticket-workbench-pending-reason'), {
      target: { value: 'Awaiting reply' }
    });
    fireEvent.click(screen.getByTestId('ticket-workbench-pending-submit'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/status',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ statusId: 'st-waiting', pendingReason: 'Awaiting reply' })
        })
      );
    });
  });

  it('fallback path: with config null the select posts {status} (core enum), never statusId', async () => {
    fetchConfigMock.mockResolvedValue(null);
    mockTicketApi({ 'tk-1': makeTicket({ status: 'open' }) });
    render(<TicketWorkbench ticketId="tk-1" />);

    const select = await screen.findByTestId('ticket-workbench-status');
    // No optgroups in the fallback select.
    expect(select.querySelectorAll('optgroup')).toHaveLength(0);

    fireEvent.change(select, { target: { value: 'closed' } });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/status',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ status: 'closed' }) })
      );
    });
  });

  it('current status display prefers statusName over the core label', async () => {
    fetchConfigMock.mockResolvedValue(makeConfig());
    mockTicketApi({ 'tk-1': makeTicket({ status: 'pending', statusName: 'Waiting on customer' }) });
    render(<TicketWorkbench ticketId="tk-1" />);

    const select = await screen.findByTestId('ticket-workbench-status') as HTMLSelectElement;
    await waitFor(() => expect(select.querySelectorAll('optgroup').length).toBeGreaterThan(0));
    // Selected option is the matching custom row.
    await waitFor(() => expect(select.value).toBe('st-waiting'));
  });

  // The `e` route opens the form without a pendingStatusId; the select used
  // to keep showing the old status while the Resolve form was open.
  it('`e` shows the Resolved row in the status select while the form is open, and Cancel restores it', async () => {
    fetchConfigMock.mockResolvedValue(makeConfig());
    mockTicketApi({ 'tk-1': makeTicket({ status: 'open' }) });
    const { rerender } = render(<TicketWorkbench ticketId="tk-1" resolveRequestToken={0} />);
    const select = await screen.findByTestId('ticket-workbench-status') as HTMLSelectElement;
    await waitFor(() => expect(select.querySelectorAll('optgroup').length).toBeGreaterThan(0));
    expect(select.value).toBe('st-open');

    rerender(<TicketWorkbench ticketId="tk-1" resolveRequestToken={1} />);
    expect(screen.getByTestId('ticket-workbench-resolve-form')).toBeInTheDocument();
    expect(select.value).toBe('st-resolved');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(select.value).toBe('st-open');
  });

  it('cancelling the resolve form clears pendingStatusId so a subsequent `e` shortcut posts {status:resolved}', async () => {
    fetchConfigMock.mockResolvedValue(makeConfig());
    mockTicketApi({ 'tk-1': makeTicket({ status: 'open' }) });
    const { rerender } = render(<TicketWorkbench ticketId="tk-1" resolveRequestToken={0} />);

    const select = await screen.findByTestId('ticket-workbench-status');
    await waitFor(() => expect(select.querySelectorAll('optgroup').length).toBeGreaterThan(0));

    // Step 1: pick the custom resolved-core status → sets pendingStatusId='st-done', opens resolve form.
    fireEvent.change(select, { target: { value: 'st-done' } });
    expect(screen.getByTestId('ticket-workbench-resolve-form')).toBeInTheDocument();

    // Step 2: click Cancel → form closes, pendingStatusId must be cleared.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('ticket-workbench-resolve-form')).toBeNull();

    // Step 3: press `e` (resolveRequestToken increment) → reopens the resolve form.
    rerender(<TicketWorkbench ticketId="tk-1" resolveRequestToken={1} />);
    expect(screen.getByTestId('ticket-workbench-resolve-form')).toBeInTheDocument();

    // Step 4: submit with a note → must POST {status:'resolved'}, NOT {statusId:'st-done'}.
    fireEvent.change(screen.getByTestId('ticket-workbench-resolve-note'), {
      target: { value: 'Fixed it.' }
    });
    fireEvent.click(screen.getByTestId('ticket-workbench-resolve-submit'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/status',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ status: 'resolved', resolutionNote: 'Fixed it.' })
        })
      );
    });
    // Sanity: must NOT have posted statusId at all.
    const statusCalls = fetchMock.mock.calls.filter(
      ([url, init]) => init?.method === 'POST' && String(url).endsWith('/status')
    );
    expect(statusCalls).toHaveLength(1);
    expect(statusCalls[0][1]?.body).not.toContain('statusId');
  });
});

// ─── Subject inline edit ──────────────────────────────────────────────────────

const makeComment = (overrides: Partial<import('./ticketConfig').TicketComment> = {}): import('./ticketConfig').TicketComment => ({
  id: 'c-1',
  userId: 'u-1',
  portalUserId: null,
  authorName: 'Alice',
  authorType: 'staff',
  commentType: 'comment',
  content: 'Hello world',
  isPublic: true,
  oldValue: null,
  newValue: null,
  createdAt: '2026-06-01T10:00:00.000Z',
  editedAt: null,
  deleted: false,
  ...overrides,
});

describe('TicketWorkbench subject inline edit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Stub ResizeObserver in case any chart mounts in jsdom
    if (!window.ResizeObserver) {
      window.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
  });

  const grantWrite = () => { authState.permissions = [{ resource: 'tickets', action: 'write' }]; };
  const subjectPatches = () =>
    fetchMock.mock.calls.filter(([url, init]) => init?.method === 'PATCH' && String(url) === '/tickets/tk-1' && (init?.body as string | undefined)?.includes('subject'));
  // A save applies the patch optimistically and then reloads in the background;
  // the static mock would hand the stale subject back, so this one applies PATCH
  // bodies to the stored detail the way the server does.
  const mockPatchableTicket = (ticket: TicketDetail) => {
    const detail = { ...ticket };
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if ((!init?.method || init.method === 'GET') && url === '/tickets/tk-1') return makeJsonResponse({ data: detail });
      if (init?.method === 'PATCH' && url === '/tickets/tk-1') Object.assign(detail, JSON.parse(String(init.body)));
      return makeJsonResponse({ success: true });
    });
  };

  it('renders the subject as a heading, not a form field, until an edit is requested', async () => {
    grantWrite();
    mockTicketApi({ 'tk-1': makeTicket({ subject: 'Printer is down' }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    const heading = await screen.findByTestId('ticket-workbench-subject');
    expect(heading.tagName).toBe('H1');
    expect(heading).toHaveTextContent('Printer is down');
    // Truncated titles stay readable on hover.
    expect(heading).toHaveAttribute('title', 'Printer is down');
    expect(screen.queryByTestId('ticket-workbench-subject-edit')).not.toBeInTheDocument();
    expect(screen.getByTestId('ticket-workbench-subject-edit-btn')).toHaveAttribute('aria-label', 'Edit subject');
  });

  it('hides the edit affordance without tickets:write', async () => {
    authState.permissions = [{ resource: 'tickets', action: 'read' }];
    mockTicketApi({ 'tk-1': makeTicket({ subject: 'Printer is down' }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench-subject');
    expect(screen.queryByTestId('ticket-workbench-subject-edit-btn')).not.toBeInTheDocument();
  });

  it('opens a focused input holding the current subject when the edit button is pressed', async () => {
    grantWrite();
    mockTicketApi({ 'tk-1': makeTicket({ subject: 'Printer is down' }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    fireEvent.click(await screen.findByTestId('ticket-workbench-subject-edit-btn'));
    const input = screen.getByTestId('ticket-workbench-subject-edit') as HTMLInputElement;
    expect(input.value).toBe('Printer is down');
    expect(input).toHaveFocus();
    expect(screen.queryByTestId('ticket-workbench-subject')).not.toBeInTheDocument();
  });

  it('saves an edited subject via PATCH /tickets/:id on blur and returns to the heading', async () => {
    grantWrite();
    mockPatchableTicket(makeTicket({ subject: 'Printer is down' }));
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    fireEvent.click(await screen.findByTestId('ticket-workbench-subject-edit-btn'));
    const input = screen.getByTestId('ticket-workbench-subject-edit');
    fireEvent.change(input, { target: { value: 'Printer is broken' } });
    fireEvent.blur(input);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ subject: 'Printer is broken' }) })
      );
    });
    // The heading is back immediately; the new text lands once the PATCH resolves.
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-subject')).toHaveTextContent('Printer is broken'));
    expect(screen.queryByTestId('ticket-workbench-subject-edit')).not.toBeInTheDocument();
  });

  it('saves exactly once on Enter even though the input then loses focus', async () => {
    grantWrite();
    mockPatchableTicket(makeTicket({ subject: 'Printer is down' }));
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    fireEvent.click(await screen.findByTestId('ticket-workbench-subject-edit-btn'));
    const input = screen.getByTestId('ticket-workbench-subject-edit');
    input.focus();
    fireEvent.change(input, { target: { value: 'Network outage' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ subject: 'Network outage' }) })
      );
    });
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-subject')).toHaveTextContent('Network outage'));
    // Leaving edit mode blurs the input; that must not re-send the same patch.
    await new Promise((r) => setTimeout(r, 50));
    expect(subjectPatches()).toHaveLength(1);
  });

  it('Escape discards the draft and returns to the heading without a PATCH', async () => {
    grantWrite();
    mockTicketApi({ 'tk-1': makeTicket({ subject: 'Printer is down' }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    fireEvent.click(await screen.findByTestId('ticket-workbench-subject-edit-btn'));
    const input = screen.getByTestId('ticket-workbench-subject-edit');
    input.focus();
    fireEvent.change(input, { target: { value: 'Something else' } });
    fireEvent.keyDown(input, { key: 'Escape' });

    expect(await screen.findByTestId('ticket-workbench-subject')).toHaveTextContent('Printer is down');
    expect(screen.queryByTestId('ticket-workbench-subject-edit')).not.toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 50));
    expect(subjectPatches()).toHaveLength(0);
  });

  it('does NOT PATCH when subject is unchanged on blur', async () => {
    grantWrite();
    mockTicketApi({ 'tk-1': makeTicket({ subject: 'Printer is down' }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    fireEvent.click(await screen.findByTestId('ticket-workbench-subject-edit-btn'));
    fireEvent.blur(screen.getByTestId('ticket-workbench-subject-edit')); // blur without changing value

    expect(await screen.findByTestId('ticket-workbench-subject')).toHaveTextContent('Printer is down');
    await new Promise((r) => setTimeout(r, 50));
    expect(subjectPatches()).toHaveLength(0);
  });

  it('does NOT PATCH when subject is cleared (empty) on blur', async () => {
    grantWrite();
    mockTicketApi({ 'tk-1': makeTicket({ subject: 'Printer is down' }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    fireEvent.click(await screen.findByTestId('ticket-workbench-subject-edit-btn'));
    const input = screen.getByTestId('ticket-workbench-subject-edit');
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);

    expect(await screen.findByTestId('ticket-workbench-subject')).toHaveTextContent('Printer is down');
    await new Promise((r) => setTimeout(r, 50));
    expect(subjectPatches()).toHaveLength(0);
  });
});

// ─── Description inline edit ─────────────────────────────────────────────────

describe('TicketWorkbench description inline edit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows an "Edit description" button when description is present', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ description: 'Existing description text' }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench');
    expect(screen.getByTestId('ticket-workbench-description-edit-btn')).toBeInTheDocument();
  });

  it('shows an "Add description" button when description is null', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ description: null }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench');
    expect(screen.getByTestId('ticket-workbench-description-edit-btn')).toBeInTheDocument();
  });

  it('clicking edit button shows a textarea; saving PATCHes description', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ description: 'Old description' }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench');
    fireEvent.click(screen.getByTestId('ticket-workbench-description-edit-btn'));

    const textarea = screen.getByTestId('ticket-workbench-description-textarea');
    expect(textarea).toBeInTheDocument();

    fireEvent.change(textarea, { target: { value: 'Updated description' } });
    fireEvent.click(screen.getByTestId('ticket-workbench-description-save-btn'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ description: 'Updated description' }) })
      );
    });
  });

  it('cancel button closes the description editor without saving', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ description: 'Old description' }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench');
    fireEvent.click(screen.getByTestId('ticket-workbench-description-edit-btn'));
    expect(screen.getByTestId('ticket-workbench-description-textarea')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('ticket-workbench-description-cancel-btn'));
    expect(screen.queryByTestId('ticket-workbench-description-textarea')).toBeNull();

    await new Promise((r) => setTimeout(r, 50));
    expect(
      fetchMock.mock.calls.filter(([url, init]) => init?.method === 'PATCH' && String(url) === '/tickets/tk-1' && (init?.body as string | undefined)?.includes('description'))
    ).toHaveLength(0);
  });
});

// ─── Comment edit/delete handlers ────────────────────────────────────────────

describe('TicketWorkbench comment edit/delete', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Stub ResizeObserver for jsdom
    if (!window.ResizeObserver) {
      window.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
  });

  it('calls PATCH /tickets/:id/comments/:cid via inline editor: open → type → save', async () => {
    const comment = makeComment({ id: 'c-42', content: 'Original text', portalUserId: null });
    mockTicketApi({ 'tk-1': makeTicket({ comments: [comment] }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    // Click the edit button to open the inline editor
    await screen.findByTestId('ticket-comment-edit-c-42');
    fireEvent.click(screen.getByTestId('ticket-comment-edit-c-42'));

    // Textarea should appear pre-filled
    const textarea = screen.getByTestId('ticket-comment-edit-textarea-c-42');
    expect(textarea).toBeInTheDocument();
    expect(textarea).toHaveValue('Original text');

    // Type new content and save
    fireEvent.change(textarea, { target: { value: 'Updated comment text' } });
    fireEvent.click(screen.getByTestId('ticket-comment-edit-save-c-42'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/comments/c-42',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ content: 'Updated comment text' }) })
      );
    });
  });

  it('does NOT PATCH when cancel is clicked in the inline editor', async () => {
    const comment = makeComment({ id: 'c-42', content: 'Original text', portalUserId: null });
    mockTicketApi({ 'tk-1': makeTicket({ comments: [comment] }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-comment-edit-c-42');
    fireEvent.click(screen.getByTestId('ticket-comment-edit-c-42'));

    const textarea = screen.getByTestId('ticket-comment-edit-textarea-c-42');
    fireEvent.change(textarea, { target: { value: 'Changed but cancelled' } });
    fireEvent.click(screen.getByTestId('ticket-comment-edit-cancel-c-42'));

    await new Promise((r) => setTimeout(r, 50));
    expect(
      fetchMock.mock.calls.filter(([url, init]) => init?.method === 'PATCH' && String(url).includes('/comments/'))
    ).toHaveLength(0);
  });

  it('calls DELETE /tickets/:id/comments/:cid via ConfirmDialog: open → confirm', async () => {
    const comment = makeComment({ id: 'c-99', content: 'Delete me', portalUserId: null });
    mockTicketApi({ 'tk-1': makeTicket({ comments: [comment] }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-comment-delete-c-99');
    fireEvent.click(screen.getByTestId('ticket-comment-delete-c-99'));

    // ConfirmDialog should be open; confirm it
    const confirmBtn = screen.getByTestId('ticket-comment-delete-confirm');
    expect(confirmBtn).toBeInTheDocument();
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/comments/c-99',
        expect.objectContaining({ method: 'DELETE' })
      );
    });
  });

  it('does NOT DELETE when cancel is clicked in the ConfirmDialog', async () => {
    const comment = makeComment({ id: 'c-99', content: 'Delete me', portalUserId: null });
    mockTicketApi({ 'tk-1': makeTicket({ comments: [comment] }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-comment-delete-c-99');
    fireEvent.click(screen.getByTestId('ticket-comment-delete-c-99'));

    // Cancel the dialog
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() => {
      expect(screen.queryByTestId('ticket-comment-delete-confirm')).toBeNull();
    });
    expect(
      fetchMock.mock.calls.filter(([url, init]) => init?.method === 'DELETE' && String(url).includes('/comments/'))
    ).toHaveLength(0);
  });

  // A requester's words are never rewritten (no Edit), but a tickets:manage
  // holder can still remove them, e.g. to redact a pasted password (Delete).
  // Without tickets:manage the server refuses (assertCommentEditable): see
  // TicketWorkbench.layout.test.tsx for that side.
  it('requester-authored comments offer Delete for redaction but never Edit', async () => {
    authState.permissions = [{ resource: 'tickets', action: 'write' }, { resource: 'tickets', action: 'manage' }];
    const portal = makeComment({ id: 'c-portal', content: 'Portal user comment', portalUserId: 'pu-1' });
    const seeded = makeComment({ id: 'c-portal-type', content: 'Seeded portal reply', portalUserId: null, authorType: 'portal' });
    mockTicketApi({ 'tk-1': makeTicket({ comments: [portal, seeded] }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-comment-c-portal');
    for (const id of ['c-portal', 'c-portal-type']) {
      expect(screen.queryByTestId(`ticket-comment-edit-${id}`)).toBeNull();
      expect(screen.getByTestId(`ticket-comment-delete-${id}`)).toBeInTheDocument();
      expect(screen.getByTestId(`ticket-comment-requester-${id}`)).toHaveTextContent('Requester');
    }
  });

  it('staff-authored comments DO show edit/delete controls', async () => {
    const comment = makeComment({ id: 'c-staff', content: 'Staff comment', portalUserId: null });
    mockTicketApi({ 'tk-1': makeTicket({ comments: [comment] }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-comment-edit-c-staff');
    await screen.findByTestId('ticket-comment-delete-c-staff');
    expect(screen.getByTestId('ticket-comment-edit-c-staff')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-comment-delete-c-staff')).toBeInTheDocument();
  });
});

// ─── Due date, tags, device editors ──────────────────────────────────────────

describe('TicketWorkbench due-date editor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    if (!window.ResizeObserver) {
      window.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
  });

  it('renders a date input with testid ticket-workbench-due', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ dueDate: null }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench');
    expect(screen.getByTestId('ticket-workbench-due')).toBeInTheDocument();
  });

  it('PATCHes dueDate when the date input is left', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ dueDate: null }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench-due');
    fireEvent.change(screen.getByTestId('ticket-workbench-due'), {
      target: { value: '2026-07-15' },
    });
    fireEvent.blur(screen.getByTestId('ticket-workbench-due'));

    await waitFor(() => {
      const patchCalls = fetchMock.mock.calls.filter(
        ([url, init]) => init?.method === 'PATCH' && String(url) === '/tickets/tk-1'
      );
      expect(patchCalls.length).toBeGreaterThan(0);
      const body = JSON.parse(patchCalls[patchCalls.length - 1][1]?.body as string);
      expect(body.dueDate).toBeTruthy();
      expect(body.dueDate).toContain('2026-07-15');
    });
  });

  it('PATCHes dueDate as null when the date input is cleared', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ dueDate: '2026-07-15T00:00:00.000Z' }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench-due');
    fireEvent.change(screen.getByTestId('ticket-workbench-due'), {
      target: { value: '' },
    });
    fireEvent.blur(screen.getByTestId('ticket-workbench-due'));

    await waitFor(() => {
      const patchCalls = fetchMock.mock.calls.filter(
        ([url, init]) => init?.method === 'PATCH' && String(url) === '/tickets/tk-1'
      );
      expect(patchCalls.length).toBeGreaterThan(0);
      const body = JSON.parse(patchCalls[patchCalls.length - 1][1]?.body as string);
      expect(body.dueDate).toBeNull();
    });
  });
});

describe('TicketWorkbench tags editor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    if (!window.ResizeObserver) {
      window.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
  });

  it('renders the tag editor container with testid ticket-workbench-tags', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ tags: [] }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench');
    expect(screen.getByTestId('ticket-workbench-tags')).toBeInTheDocument();
  });

  it('PATCHes tags when a tag is added', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ tags: ['existing'] }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench-tags');
    const tagInput = screen.getByTestId('ticket-workbench-tag-input');
    fireEvent.change(tagInput, { target: { value: 'urgent' } });
    fireEvent.keyDown(tagInput, { key: 'Enter' });

    await waitFor(() => {
      const patchCalls = fetchMock.mock.calls.filter(
        ([url, init]) => init?.method === 'PATCH' && String(url) === '/tickets/tk-1'
      );
      expect(patchCalls.length).toBeGreaterThan(0);
      const body = JSON.parse(patchCalls[patchCalls.length - 1][1]?.body as string);
      expect(body.tags).toEqual(['existing', 'urgent']);
    });
  });

  it('does NOT add a duplicate tag', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ tags: ['existing'] }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench-tags');
    const tagInput = screen.getByTestId('ticket-workbench-tag-input');
    fireEvent.change(tagInput, { target: { value: 'existing' } });
    fireEvent.keyDown(tagInput, { key: 'Enter' });

    await new Promise((r) => setTimeout(r, 50));
    expect(
      fetchMock.mock.calls.filter(
        ([url, init]) => init?.method === 'PATCH' && String(url) === '/tickets/tk-1' && (init?.body as string | undefined)?.includes('tags')
      )
    ).toHaveLength(0);
  });

  it('PATCHes tags when a chip is removed', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ tags: ['alpha', 'beta'] }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench-tags');
    fireEvent.click(screen.getByTestId('ticket-workbench-tag-remove-alpha'));

    await waitFor(() => {
      const patchCalls = fetchMock.mock.calls.filter(
        ([url, init]) => init?.method === 'PATCH' && String(url) === '/tickets/tk-1'
      );
      expect(patchCalls.length).toBeGreaterThan(0);
      const body = JSON.parse(patchCalls[patchCalls.length - 1][1]?.body as string);
      expect(body.tags).toEqual(['beta']);
    });
  });
});

describe('TicketWorkbench device link/unlink', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    if (!window.ResizeObserver) {
      window.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
  });

  it('renders the device container with testid ticket-workbench-device', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ deviceId: null, deviceHostname: null }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench');
    expect(screen.getByTestId('ticket-workbench-device')).toBeInTheDocument();
  });

  it('shows "No device" when deviceId is null', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ deviceId: null, deviceHostname: null }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench-device');
    expect(screen.getByTestId('ticket-workbench-device')).toHaveTextContent('No device');
  });

  it('shows the device hostname when linked', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ deviceId: 'dev-1', deviceHostname: 'DESKTOP-123' }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench-device');
    expect(screen.getByTestId('ticket-workbench-device')).toHaveTextContent('DESKTOP-123');
  });

  it('clears the device link when Unlink is clicked (PATCHes {deviceId: null})', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ deviceId: 'dev-1', deviceHostname: 'DESKTOP-123' }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench-device');
    fireEvent.click(screen.getByTestId('ticket-workbench-device-unlink'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ deviceId: null }) })
      );
    });
  });

  it('does NOT show an Unlink button when deviceId is null', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ deviceId: null, deviceHostname: null }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench-device');
    expect(screen.queryByTestId('ticket-workbench-device-unlink')).toBeNull();
  });
});

describe('TicketWorkbench device link/change (#8962)', () => {
  beforeEach(() => { vi.clearAllMocks(); authState.permissions = [...TECHNICIAN, { resource: 'devices', action: 'read' }]; });

  const DEVICES = [
    { id: 'dev-7', hostname: 'DESK-7', displayName: null, osType: 'windows', status: 'online' },
    { id: 'dev-8', hostname: 'DESK-8', displayName: 'Front desk', osType: 'macos', status: 'offline' },
  ];

  function mockWithDevices(ticket: TicketDetail) {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith('/devices/options')) {
        return makeJsonResponse({ data: DEVICES, page: { hasMore: false, total: 2, nextCursor: null } });
      }
      if (!init?.method || init.method === 'GET') {
        if (url === '/tickets/tk-1') return makeJsonResponse({ data: ticket });
      }
      return makeJsonResponse({ success: true });
    });
  }

  it('offers Link device on a ticket with no device and PATCHes the chosen deviceId scoped to the ticket org', async () => {
    mockWithDevices(makeTicket({ orgId: 'org-1', deviceId: null, deviceHostname: null }));
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench-device');
    fireEvent.click(screen.getByTestId('ticket-workbench-device-edit'));
    expect(screen.getByTestId('ticket-workbench-device-edit')).toHaveTextContent('Link device');

    const choice = await screen.findByLabelText(/DESK-7/);
    fireEvent.click(choice);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ deviceId: 'dev-7' }) })
      );
    });
    const optionCalls = fetchMock.mock.calls.filter(([u]) => String(u).startsWith('/devices/options'));
    expect(optionCalls.length).toBeGreaterThan(0);
    expect(String(optionCalls[0][0])).toContain('orgId=org-1');
  });

  it('offers Change device on a linked ticket, keeps Unlink, and replaces the device', async () => {
    mockWithDevices(makeTicket({ orgId: 'org-1', deviceId: 'dev-1', deviceHostname: 'DESKTOP-123' }));
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench-device');
    expect(screen.getByTestId('ticket-workbench-device-unlink')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-workbench-device-edit')).toHaveTextContent('Change device');
    fireEvent.click(screen.getByTestId('ticket-workbench-device-edit'));

    fireEvent.click(await screen.findByLabelText(/Front desk/));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ deviceId: 'dev-8' }) })
      );
    });
  });

  it('warns that changing the device on an assigned ticket can unassign the technician', async () => {
    mockWithDevices(makeTicket({ orgId: 'org-1', deviceId: 'dev-1', deviceHostname: 'DESKTOP-123', assignedTo: 'u-1' } as Partial<TicketDetail>));
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench-device');
    fireEvent.click(screen.getByTestId('ticket-workbench-device-edit'));
    expect(await screen.findByTestId('ticket-workbench-device-assignee-warning')).toBeInTheDocument();
  });
});

// ─── Requester editing + clickable device link ────────────────────────────────

describe('TicketWorkbench requester editing + device link', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  function mockApiWithRequesters(
    ticket: TicketDetail,
    requesters: Array<{ id: string; name: string | null; email: string }>,
    options: {
      contacts?: Array<{ id: string; name: string; email: string }>;
      saved?: Partial<TicketDetail>;
      linked?: boolean;
    } = {},
  ) {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (init?.method === 'PATCH' && options.saved) {
        ticket = { ...ticket, ...options.saved };
        return makeJsonResponse({ data: ticket, requesterContactLinked: options.linked });
      }
      if (!init?.method || init.method === 'GET') {
        if (url.startsWith('/tickets/requesters?orgId=')) {
          return makeJsonResponse({ data: requesters });
        }
        if (/^\/orgs\/organizations\/[^/]+\/contacts\?/.test(url)) {
          return makeJsonResponse({ data: options.contacts ?? [], pagination: { total: options.contacts?.length ?? 0 } });
        }
        const m = url.match(/^\/tickets\/([^/?]+)$/);
        if (m && m[1] === ticket.id) return makeJsonResponse({ data: ticket });
      }
      return makeJsonResponse({ success: true });
    });
  }

  it('renders the device hostname as a link to the device page', async () => {
    authState.permissions = [...TECHNICIAN, { resource: 'devices', action: 'read' }];
    mockTicketApi({ 'tk-1': makeTicket({ deviceId: 'dev-1', deviceHostname: 'DESKTOP-123' }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    const link = await screen.findByTestId('ticket-workbench-device-link');
    expect(link).toHaveAttribute('href', '/devices/dev-1');
    expect(link).toHaveTextContent('DESKTOP-123');
  });

  it('renders no device link when the ticket has no device', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ deviceId: null, deviceHostname: null }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench-device');
    expect(screen.queryByTestId('ticket-workbench-device-link')).toBeNull();
  });

  it('edits the requester to a picked portal user (PATCHes submittedBy + backfilled name/email)', async () => {
    mockApiWithRequesters(
      makeTicket({ submittedBy: null, submitterName: 'Pat', submitterEmail: null }),
      [{ id: 'pu-1', name: 'Jane Doe', email: 'jane@example.com' }]
    );
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench');
    fireEvent.click(screen.getByTestId('ticket-workbench-requester-edit'));
    await screen.findByRole('option', { name: 'Jane Doe (jane@example.com)' });
    fireEvent.change(screen.getByTestId('ticket-workbench-requester-select'), { target: { value: 'pu-1' } });
    fireEvent.click(screen.getByTestId('ticket-workbench-requester-save'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/tickets/tk-1', expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ submittedBy: 'pu-1', submitterName: 'Jane Doe', submitterEmail: 'jane@example.com' })
      }));
    });
  });

  it('uses the server contact snapshots after selecting a contact, and preserves the resulting identity on a no-op save', async () => {
    mockApiWithRequesters(makeTicket(), [], {
      contacts: [{ id: 'contact-1', name: 'Customer Contact', email: 'contact@example.com' }],
      saved: { submittedBy: null, requesterContactId: 'contact-1', submitterName: 'Customer Contact', submitterEmail: 'contact@example.com' },
    });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    await screen.findByTestId('ticket-workbench');
    fireEvent.click(screen.getByTestId('ticket-workbench-requester-edit'));
    await screen.findByRole('option', { name: 'Customer Contact (contact@example.com)' });
    fireEvent.change(screen.getByTestId('ticket-workbench-requester-select'), { target: { value: 'contact:contact-1' } });
    fireEvent.click(screen.getByTestId('ticket-workbench-requester-save'));
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-requester')).toHaveTextContent('Customer Contact'));
    fireEvent.click(screen.getByTestId('ticket-workbench-requester-edit'));
    fireEvent.click(screen.getByTestId('ticket-workbench-requester-save'));
    expect(mutationCalls()).toHaveLength(1);
  });

  it('warns when the ticket saved without a unique accessible contact', async () => {
    mockApiWithRequesters(makeTicket(), [], {
      saved: { requesterContactId: null, submitterEmail: 'shared@example.com' }, linked: false,
    });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    await screen.findByTestId('ticket-workbench');
    fireEvent.click(screen.getByTestId('ticket-workbench-requester-edit'));
    fireEvent.change(screen.getByTestId('ticket-workbench-requester-email'), { target: { value: 'shared@example.com' } });
    fireEvent.click(screen.getByTestId('ticket-workbench-save-requester-contact'));
    fireEvent.click(screen.getByTestId('ticket-workbench-requester-save'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      type: 'warning', message: expect.stringContaining('unique accessible contact'),
    }));
  });

  it('edits the requester to free text (PATCHes submittedBy:null + name)', async () => {
    mockTicketApi({ 'tk-1': makeTicket({ submittedBy: null, submitterName: 'Pat', submitterEmail: null }) });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench');
    fireEvent.click(screen.getByTestId('ticket-workbench-requester-edit'));
    fireEvent.change(screen.getByTestId('ticket-workbench-requester-select'), { target: { value: '__manual__' } });
    fireEvent.change(screen.getByTestId('ticket-workbench-requester-name'), { target: { value: 'Walk-in User' } });
    fireEvent.click(screen.getByTestId('ticket-workbench-requester-save'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/tickets/tk-1', expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ submittedBy: null, submitterName: 'Walk-in User', submitterEmail: null, requesterContactId: null })
      }));
    });
  });

  it('does NOT PATCH when the requester editor is opened and saved unchanged', async () => {
    // #3258 W03: an emailed ticket has no portal login, so the editor opens on
    // "someone else" with the snapshot pre-filled. Saving it untouched used to
    // POST {submittedBy: null, submitterName, submitterEmail} — which the API
    // read as a requester change and used to clear requester_contact_id,
    // removing the customer's own ticket from their portal with no way back.
    mockTicketApi({
      'tk-1': makeTicket({ submittedBy: null, submitterName: 'Jane Doe', submitterEmail: 'jane@acme.test' })
    });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench');
    fireEvent.click(screen.getByTestId('ticket-workbench-requester-edit'));
    fireEvent.click(screen.getByTestId('ticket-workbench-requester-save'));

    const patches = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH');
    expect(patches).toHaveLength(0);
    // The editor still closes — an unchanged save is a successful no-op, not a
    // stuck form.
    await waitFor(() => expect(screen.queryByTestId('ticket-workbench-requester-save')).toBeNull());
  });

  it('still PATCHes when only the requester EMAIL is edited', async () => {
    // The dirty check must compare all three fields, not just the picker.
    mockTicketApi({
      'tk-1': makeTicket({ submittedBy: null, submitterName: 'Jane Doe', submitterEmail: 'jane@acme.test' })
    });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench');
    fireEvent.click(screen.getByTestId('ticket-workbench-requester-edit'));
    fireEvent.change(screen.getByTestId('ticket-workbench-requester-email'), { target: { value: 'bob@acme.test' } });
    fireEvent.click(screen.getByTestId('ticket-workbench-requester-save'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/tickets/tk-1', expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ submittedBy: null, submitterName: 'Jane Doe', submitterEmail: 'bob@acme.test' })
      }));
    });
  });
});

// ─── Move to another org ──────────────────────────────────────────────────────

describe('TicketWorkbench move-org action', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    if (!window.ResizeObserver) {
      window.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
  });

  /** Sets up fetchWithAuth to handle ticket GET, /orgs/organizations, triage, and mutations. */
  function mockTicketApiWithOrgs(
    ticket: TicketDetail,
    orgs: Array<{ id: string; name: string }> = [
      { id: 'org-1', name: 'Acme Corp' },
      { id: 'org-2', name: 'Globex Inc' },
    ]
  ) {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith('/orgs/organizations')) {
        return makeJsonResponse({ data: orgs });
      }
      if (!init?.method || init.method === 'GET') {
        const match = url.match(/^\/tickets\/([^/]+)$/);
        if (match && match[1] === ticket.id) {
          return makeJsonResponse({ data: ticket });
        }
      }
      return makeJsonResponse({ success: true });
    });
  }

  it('POSTs move-org with the selected org', async () => {
    const ticket = makeTicket({ id: 'tk-1', orgId: 'org-1', orgName: 'Acme Corp' });
    mockTicketApiWithOrgs(ticket);
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench');

    // Open the move-org UI
    openMoreMenu();
    fireEvent.click(screen.getByTestId('ticket-workbench-move-org'));

    // The picker should appear; select org-2 (Globex Inc)
    const picker = await screen.findByTestId('ticket-workbench-move-org-select');
    fireEvent.change(picker, { target: { value: 'org-2' } });

    // Confirm the move
    fireEvent.click(screen.getByTestId('ticket-workbench-move-org-confirm'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1/move-org',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ orgId: 'org-2' }),
        })
      );
    });
  });

  it('current org is excluded from the picker options', async () => {
    const ticket = makeTicket({ id: 'tk-1', orgId: 'org-1', orgName: 'Acme Corp' });
    mockTicketApiWithOrgs(ticket);
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench');
    openMoreMenu();
    fireEvent.click(screen.getByTestId('ticket-workbench-move-org'));

    const picker = await screen.findByTestId('ticket-workbench-move-org-select');
    const options = Array.from(picker.querySelectorAll('option')).map((o) => (o as HTMLOptionElement).value);
    expect(options).not.toContain('org-1');
    expect(options).toContain('org-2');
  });

  // Multi-currency wave 4 (#3776): a cross-currency move with unbilled monetary
  // rows answers 409 TICKET_MOVE_CURRENCY_BLOCKED. The dialog must stay mounted
  // so the guidance has somewhere to render, and "move anyway" is a deliberate
  // two-step (checkbox + button) that re-POSTs acceptCurrencyMismatch: true.
  const BLOCKED_409 = {
    error: 'Ticket has unbilled EUR work; Globex Inc bills in USD',
    code: 'TICKET_MOVE_CURRENCY_BLOCKED',
    details: { sourceCurrency: 'EUR', targetCurrency: 'USD', unbilledTimeEntries: 2, unbilledParts: 1, accepted: false },
  };
  const moveCalls = () =>
    fetchMock.mock.calls.filter(([url, init]) => init?.method === 'POST' && String(url).includes('/move-org'));
  const ticketGets = () =>
    fetchMock.mock.calls.filter(([url, init]) => (!init?.method || init.method === 'GET') && String(url) === '/tickets/tk-1');

  /** Like mockTicketApiWithOrgs, but the FIRST move-org POST answers 409 blocked. */
  function mockBlockedMove(ticket: TicketDetail) {
    let moves = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith('/orgs/organizations')) {
        return makeJsonResponse({ data: [{ id: 'org-1', name: 'Acme Corp' }, { id: 'org-2', name: 'Globex Inc' }] });
      }
      if (!init?.method || init.method === 'GET') {
        const match = url.match(/^\/tickets\/([^/]+)$/);
        if (match && match[1] === ticket.id) return makeJsonResponse({ data: ticket });
      }
      if (init?.method === 'POST' && url.includes('/move-org')) {
        moves += 1;
        if (moves === 1) return makeJsonResponse(BLOCKED_409, false, 409);
      }
      return makeJsonResponse({ success: true });
    });
  }

  it('on 409 APPROVAL_REQUEST_PENDING toasts localized copy, not the server text (#8196)', async () => {
    const ticket = makeTicket({ id: 'tk-1', orgId: 'org-1', orgName: 'Acme Corp' });
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith('/orgs/organizations')) {
        return makeJsonResponse({ data: [{ id: 'org-1', name: 'Acme Corp' }, { id: 'org-2', name: 'Globex Inc' }] });
      }
      if (init?.method === 'POST' && url.includes('/move-org')) {
        return makeJsonResponse({ error: 'raw server text', code: 'APPROVAL_REQUEST_PENDING' }, false, 409);
      }
      if (!init?.method || init.method === 'GET') {
        if (url === '/tickets/tk-1') return makeJsonResponse({ data: ticket });
      }
      return makeJsonResponse({ success: true });
    });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    await screen.findByTestId('ticket-workbench');
    openMoreMenu();
    fireEvent.click(screen.getByTestId('ticket-workbench-move-org'));
    fireEvent.change(await screen.findByTestId('ticket-workbench-move-org-select'), { target: { value: 'org-2' } });
    fireEvent.click(screen.getByTestId('ticket-workbench-move-org-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      message: expect.stringMatching(/approval request waiting on the customer/),
    })));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'raw server text' }));
  });

  it('a successful first move closes the form', async () => {
    const ticket = makeTicket({ id: 'tk-1', orgId: 'org-1', orgName: 'Acme Corp' });
    mockTicketApiWithOrgs(ticket);
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    await screen.findByTestId('ticket-workbench');
    openMoreMenu();
    fireEvent.click(screen.getByTestId('ticket-workbench-move-org'));
    fireEvent.change(await screen.findByTestId('ticket-workbench-move-org-select'), { target: { value: 'org-2' } });
    fireEvent.click(screen.getByTestId('ticket-workbench-move-org-confirm'));
    await waitFor(() => expect(screen.queryByTestId('ticket-workbench-move-org-form')).toBeNull());
    expect(moveCalls()).toHaveLength(1);
  });

  it('on 409 TICKET_MOVE_CURRENCY_BLOCKED the form stays open with guidance and a gated "move anyway"', async () => {
    const ticket = makeTicket({ id: 'tk-1', orgId: 'org-1', orgName: 'Acme Corp' });
    mockBlockedMove(ticket);
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    await screen.findByTestId('ticket-workbench');
    openMoreMenu();
    fireEvent.click(screen.getByTestId('ticket-workbench-move-org'));
    fireEvent.change(await screen.findByTestId('ticket-workbench-move-org-select'), { target: { value: 'org-2' } });
    fireEvent.click(screen.getByTestId('ticket-workbench-move-org-confirm'));

    const guidance = await screen.findByTestId('ticket-move-blocked-currency');
    expect(screen.getByTestId('ticket-workbench-move-org-confirm')).toBeInTheDocument();
    expect(guidance).toHaveTextContent('EUR');
    expect(guidance).toHaveTextContent('USD');
    expect(guidance).toHaveTextContent('Globex Inc');
    // The server message was toasted by runAction (bill first, or explicitly accept).
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: BLOCKED_409.error }));

    const accept = screen.getByTestId('ticket-workbench-move-org-accept');
    expect(accept).toBeDisabled();
    fireEvent.click(screen.getByTestId('ticket-move-accept-currency'));
    expect(accept).not.toBeDisabled();

    const getsBefore = ticketGets().length;
    fireEvent.click(accept);
    await waitFor(() => expect(moveCalls()).toHaveLength(2));
    expect(JSON.parse(String(moveCalls()[1][1]?.body))).toEqual({ orgId: 'org-2', acceptCurrencyMismatch: true });
    await waitFor(() => expect(screen.queryByTestId('ticket-workbench-move-org-form')).toBeNull());
    await waitFor(() => expect(ticketGets().length).toBeGreaterThan(getsBefore));
  });

  it('changing the target org after a block resets the acceptance checkbox', async () => {
    const ticket = makeTicket({ id: 'tk-1', orgId: 'org-1', orgName: 'Acme Corp' });
    mockBlockedMove(ticket);
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    await screen.findByTestId('ticket-workbench');
    openMoreMenu();
    fireEvent.click(screen.getByTestId('ticket-workbench-move-org'));
    const picker = await screen.findByTestId('ticket-workbench-move-org-select');
    fireEvent.change(picker, { target: { value: 'org-2' } });
    fireEvent.click(screen.getByTestId('ticket-workbench-move-org-confirm'));
    await screen.findByTestId('ticket-move-blocked-currency');
    fireEvent.click(screen.getByTestId('ticket-move-accept-currency'));
    expect(screen.getByTestId('ticket-workbench-move-org-accept')).not.toBeDisabled();

    fireEvent.change(picker, { target: { value: '' } });
    expect(screen.queryByTestId('ticket-move-blocked-currency')).toBeNull();
    expect(screen.queryByTestId('ticket-workbench-move-org-accept')).toBeNull();
  });

  it('cancel button closes the move-org form without POSTing', async () => {
    const ticket = makeTicket({ id: 'tk-1', orgId: 'org-1', orgName: 'Acme Corp' });
    mockTicketApiWithOrgs(ticket);
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);

    await screen.findByTestId('ticket-workbench');
    openMoreMenu();
    fireEvent.click(screen.getByTestId('ticket-workbench-move-org'));

    await screen.findByTestId('ticket-workbench-move-org-select');
    fireEvent.click(screen.getByTestId('ticket-workbench-move-org-cancel'));

    expect(screen.queryByTestId('ticket-workbench-move-org-select')).toBeNull();

    await new Promise((r) => setTimeout(r, 50));
    expect(
      fetchMock.mock.calls.filter(([url, init]) => init?.method === 'POST' && String(url).includes('/move-org'))
    ).toHaveLength(0);
  });
});

describe('TicketWorkbench create-invoice blocked by currency (#3776)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authState.permissions = [...TECHNICIAN, { resource: 'invoices', action: 'write' }];
  });

  // Create invoice is offered only once the billing totals were read (#14905).
  const otherwise = (url: string) => (url === '/tickets/tk-1/billing-summary'
    ? makeJsonResponse({ data: { time: { totalMinutes: 60, billableMinutes: 60, billableAmounts: [] }, parts: { partsCount: 0, billableTotals: [] } } })
    : makeJsonResponse({ success: true }));
  const clickCreateInvoice = async () => {
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-create-invoice')).toBeEnabled());
    fireEvent.click(screen.getByTestId('ticket-workbench-create-invoice'));
  };

  const invoiceCalls = () =>
    fetchMock.mock.calls.filter(([url, init]) => init?.method === 'POST' && String(url).includes('/invoice'));

  it('on 409 ALL_BLOCKED_BY_CURRENCY offers to assemble in the blocked currency via ?currencyCode=', async () => {
    const ticket = makeTicket({ id: 'tk-1' });
    let posts = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (!init?.method || init.method === 'GET') {
        if (url === '/tickets/tk-1') return makeJsonResponse({ data: ticket });
      }
      if (init?.method === 'POST' && url.startsWith('/tickets/tk-1/invoice')) {
        posts += 1;
        if (posts === 1) {
          return makeJsonResponse({
            error: 'All unbilled work is in EUR; this draft is in USD',
            code: 'ALL_BLOCKED_BY_CURRENCY',
            details: { blockedByCurrency: [{ currencyCode: 'EUR', count: 2, amount: '250.00' }] },
          }, false, 409);
        }
        return makeJsonResponse({ data: { invoice: { id: 'inv-eur' }, lines: [], blockedByCurrency: [] } });
      }
      return otherwise(url);
    });
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');

    await clickCreateInvoice();
    const btn = await screen.findByTestId('ticket-assemble-in-EUR');
    expect(navigateTo).not.toHaveBeenCalled();
    expect(invoiceCalls()[0][0]).toBe('/tickets/tk-1/invoice');

    fireEvent.click(btn);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/invoices/inv-eur'));
    expect(invoiceCalls()).toHaveLength(2);
    expect(invoiceCalls()[1][0]).toBe('/tickets/tk-1/invoice?currencyCode=EUR');
  });

  // Review #3 (#3776): a partial success carries BOTH the draft and the rows it
  // left out. Navigating straight to the draft would hide them — the draft
  // itself gives no hint that EUR work is still unbilled.
  it('on partial success keeps the user here, offers the per-currency shortcut and an "open draft" link', async () => {
    const ticket = makeTicket({ id: 'tk-1' });
    let posts = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (!init?.method || init.method === 'GET') {
        if (url === '/tickets/tk-1') return makeJsonResponse({ data: ticket });
      }
      if (init?.method === 'POST' && url.startsWith('/tickets/tk-1/invoice')) {
        posts += 1;
        if (posts === 1) {
          return makeJsonResponse({
            data: {
              invoice: { id: 'inv-usd' }, lines: [],
              blockedByCurrency: [{ currencyCode: 'EUR', count: 3, amount: '410.00' }],
              missingRate: [],
            },
          });
        }
        return makeJsonResponse({ data: { invoice: { id: 'inv-eur' }, lines: [], blockedByCurrency: [], missingRate: [] } });
      }
      return otherwise(url);
    });
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');

    await clickCreateInvoice();
    const panel = await screen.findByTestId('ticket-invoice-blocked');
    expect(navigateTo).not.toHaveBeenCalled();
    expect(panel.textContent).toContain('EUR');
    expect(screen.getByTestId('ticket-invoice-open-draft').getAttribute('href')).toBe('/billing/invoices/inv-usd');

    fireEvent.click(screen.getByTestId('ticket-assemble-in-EUR'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/invoices/inv-eur'));
    expect(invoiceCalls()[1][0]).toBe('/tickets/tk-1/invoice?currencyCode=EUR');
  });

  it('navigates straight to the draft when nothing was left out', async () => {
    const ticket = makeTicket({ id: 'tk-1' });
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if ((!init?.method || init.method === 'GET') && url === '/tickets/tk-1') return makeJsonResponse({ data: ticket });
      if (init?.method === 'POST' && url === '/tickets/tk-1/invoice') {
        return makeJsonResponse({ data: { invoice: { id: 'inv-1' }, lines: [], blockedByCurrency: [], missingRate: [] } });
      }
      return otherwise(url);
    });
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');
    await clickCreateInvoice();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/invoices/inv-1'));
    expect(screen.queryByTestId('ticket-invoice-blocked')).toBeNull();
  });

  it('warns about hours held for the organization block, then opens the draft', async () => {
    const ticket = makeTicket({ id: 'tk-1' });
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if ((!init?.method || init.method === 'GET') && url === '/tickets/tk-1') return makeJsonResponse({ data: ticket });
      if (init?.method === 'POST' && url === '/tickets/tk-1/invoice') {
        return makeJsonResponse({ data: { invoice: { id: 'inv-1' }, lines: [], blockedByCurrency: [], missingRate: [], heldForHourBlock: { count: 1, hours: 0.5 } } });
      }
      return otherwise(url);
    });
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');
    await clickCreateInvoice();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/invoices/inv-1'));
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'warning', message: expect.stringContaining('1 time entry (0.5 hours) is held'),
    }));
  });

  // Review #1 (#3776): rate-less entries are never billed at zero; the response
  // lists them under missingRate so the tech can set a rate and try again.
  it('lists missingRate entries from a partial success with a link to set a rate', async () => {
    authState.permissions = [{ resource: '*', action: '*' }];
    const ticket = makeTicket({ id: 'tk-1' });
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if ((!init?.method || init.method === 'GET') && url === '/tickets/tk-1') return makeJsonResponse({ data: ticket });
      if (init?.method === 'POST' && url === '/tickets/tk-1/invoice') {
        return makeJsonResponse({
          data: {
            invoice: { id: 'inv-1' }, lines: [], blockedByCurrency: [],
            missingRate: [{ timeEntryId: 'te-9', ticketId: 'tk-1', description: 'Unrated work', hours: '1.50' }],
          },
        });
      }
      return otherwise(url);
    });
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');
    await clickCreateInvoice();
    const row = await screen.findByTestId('ticket-invoice-missing-rate-te-9');
    expect(row.textContent).toContain('Unrated work');
    expect(row).toHaveTextContent('Hours: 1.5');
    expect(navigateTo).not.toHaveBeenCalled();
    expect(screen.getByTestId('ticket-invoice-set-rate-te-9').getAttribute('href')).toBe('/timesheet');
    expect(screen.getByTestId('ticket-invoice-open-draft').getAttribute('href')).toBe('/billing/invoices/inv-1');
    // The draft exists: creating the invoice again alone would put the same work on a second one.
    const dialog = screen.getByTestId('ticket-invoice-blocked');
    expect(dialog).toHaveTextContent(/delete the draft and create the invoice again, or issue the draft and create a second invoice/);
    expect(dialog).not.toHaveTextContent(/These entries were not invoiced/);
    // A press beside it keeps the list: reading it again would make a second draft.
    fireEvent.mouseDown(screen.getByRole('dialog').parentElement!);
    fireEvent.click(screen.getByRole('dialog').parentElement!);
    expect(screen.getByTestId('ticket-invoice-blocked')).toBeInTheDocument();
  });

  it('on 409 ALL_MISSING_RATE leads from each entry to the week and technician it stands on (F4)', async () => {
    authState.permissions = [{ resource: '*', action: '*' }];
    const ticket = makeTicket({ id: 'tk-1' });
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if ((!init?.method || init.method === 'GET') && url === '/tickets/tk-1') return makeJsonResponse({ data: ticket });
      if (init?.method === 'POST' && url === '/tickets/tk-1/invoice') {
        return makeJsonResponse({
          error: '1 billable time entry has no hourly rate in USD',
          code: 'ALL_MISSING_RATE',
          details: { missingRate: [{ timeEntryId: 'te-9', ticketId: 'tk-1', description: 'Unrated work', hours: '0.25', day: '2026-06-10', technicianId: 'u-4' }] },
        }, false, 409);
      }
      return otherwise(url);
    });
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');
    await clickCreateInvoice();
    await screen.findByTestId('ticket-invoice-missing-rate-te-9');
    expect(screen.getByTestId('ticket-invoice-set-rate-te-9').getAttribute('href')).toBe('/timesheet#week=2026-06-08&tech=u-4&entry=te-9');
    // Several entries need a rate, and the list stands only here.
    expect(screen.getByTestId('ticket-invoice-set-rate-te-9')).toHaveAttribute('target', '_blank');
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('on 409 ALL_MISSING_RATE says who can set the rate to a person who may not, and links to no draft', async () => {
    const ticket = makeTicket({ id: 'tk-1' });
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if ((!init?.method || init.method === 'GET') && url === '/tickets/tk-1') return makeJsonResponse({ data: ticket });
      if (init?.method === 'POST' && url === '/tickets/tk-1/invoice') {
        return makeJsonResponse({
          error: '1 billable time entry has no hourly rate in USD',
          code: 'ALL_MISSING_RATE',
          details: { missingRate: [{ timeEntryId: 'te-9', ticketId: 'tk-1', description: 'Unrated work', hours: '0.25' }] },
        }, false, 409);
      }
      return otherwise(url);
    });
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');
    await clickCreateInvoice();
    await screen.findByTestId('ticket-invoice-missing-rate-te-9');
    expect(screen.queryByTestId('ticket-invoice-set-rate-te-9')).toBeNull();
    expect(screen.getByTestId('ticket-invoice-rate-rights')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-invoice-blocked')).toHaveTextContent(/These entries were not invoiced\. Set a rate, then create the invoice again\./);
    expect(screen.getByTestId('ticket-invoice-blocked')).not.toHaveTextContent(/delete the draft/);
    expect(screen.queryByTestId('ticket-invoice-open-draft')).toBeNull();
    expect(screen.queryByTestId(/^ticket-assemble-in-/)).toBeNull();
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('on 409 ALL_BLOCKED_BY_CURRENCY also lists the missingRate entries carried in details', async () => {
    const ticket = makeTicket({ id: 'tk-1' });
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if ((!init?.method || init.method === 'GET') && url === '/tickets/tk-1') return makeJsonResponse({ data: ticket });
      if (init?.method === 'POST' && url === '/tickets/tk-1/invoice') {
        return makeJsonResponse({
          error: 'All unbilled work is in EUR',
          code: 'ALL_BLOCKED_BY_CURRENCY',
          details: {
            blockedByCurrency: [{ currencyCode: 'EUR', count: 1, amount: '100.00' }],
            missingRate: [{ timeEntryId: 'te-9', ticketId: 'tk-1', description: 'Unrated work', hours: '0.25' }],
          },
        }, false, 409);
      }
      return otherwise(url);
    });
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');
    await clickCreateInvoice();
    await screen.findByTestId('ticket-assemble-in-EUR');
    expect(screen.getByTestId('ticket-invoice-missing-rate-te-9')).toBeTruthy();
  });
});

describe('TicketWorkbench soft-delete (tickets:manage)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('hides the Delete button without tickets:manage', async () => {
    mockTicketApi({ 'tk-1': makeTicket() });
    render(<TicketWorkbench ticketId="tk-1" />);

    await screen.findByTestId('ticket-workbench');
    openMoreMenu();
    expect(screen.queryByTestId('ticket-delete-button')).toBeNull();
  });

  it('confirms first, then DELETEs the ticket and signals the host via onChanged', async () => {
    authState.permissions = [{ resource: 'tickets', action: 'manage' }];
    mockTicketApi({ 'tk-1': makeTicket() });
    const onChanged = vi.fn();
    const onDeleted = vi.fn();
    render(<TicketWorkbench ticketId="tk-1" onChanged={onChanged} onDeleted={onDeleted} />);

    await screen.findByTestId('ticket-workbench');
    openMoreMenu();
    fireEvent.click(screen.getByTestId('ticket-delete-button'));

    // Dialog is up; no DELETE fired yet.
    expect(
      fetchMock.mock.calls.some(([url, init]) => init?.method === 'DELETE' && String(url) === '/tickets/tk-1')
    ).toBe(false);

    fireEvent.click(await screen.findByTestId('ticket-delete-confirm'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/tickets/tk-1', expect.objectContaining({ method: 'DELETE' }));
    });
    await waitFor(() => {
      expect(onChanged).toHaveBeenCalled();
    });
    // #9564: tells the host which ticket is gone so it drops any hold on it.
    expect(onDeleted).toHaveBeenCalledWith('tk-1');
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Ticket deleted' }));
    // Hosted (the queue's focus view): the host goes back to its board, so no navigation here.
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('in full-page (expanded) mode, navigates back to the queue after delete', async () => {
    authState.permissions = [{ resource: 'tickets', action: 'manage' }];
    mockTicketApi({ 'tk-1': makeTicket() });
    render(<TicketWorkbench ticketId="tk-1" expanded />);

    await screen.findByTestId('ticket-workbench');
    openMoreMenu();
    fireEvent.click(screen.getByTestId('ticket-delete-button'));
    fireEvent.click(await screen.findByTestId('ticket-delete-confirm'));

    await waitFor(() => {
      expect(navigateTo).toHaveBeenCalledWith('/tickets');
    });
  });
});

describe('TicketWorkbench → TicketPartsCard currency (#3775)', () => {
  beforeEach(() => { vi.clearAllMocks(); partsCardProps.last = null; });

  const openTicket = async (organizations: unknown[]) => {
    const ticket = makeTicket({ id: 'tk-1', orgId: 'org-2', orgName: 'Globex Inc' });
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith('/orgs/organizations')) return makeJsonResponse({ data: organizations });
      if ((!init?.method || init.method === 'GET') && url === '/tickets/tk-1') return makeJsonResponse({ data: ticket });
      return makeJsonResponse({ success: true });
    });
    render(<TicketWorkbench ticketId="tk-1" assignees={[]} />);
    await screen.findByTestId('ticket-parts-card-stub');
  };
  const askedOrgs = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/orgs/organizations')).length;
  const USD = { id: 'org-1', name: 'Acme Corp', currencyCode: 'USD' };
  const EUR = { id: 'org-2', name: 'Globex Inc', currencyCode: 'EUR' };
  const before = useOrgStore.getState();
  afterEach(() => useOrgStore.setState(before, true));

  it('passes the ticket org\'s currencyCode from the list that the organization switcher has read', async () => {
    useOrgStore.setState({ organizations: [USD, EUR] as Organization[], organizationsLoaded: true });
    await openTicket([]);
    expect(partsCardProps.last).toMatchObject({ currencyCode: 'EUR', ticketId: 'tk-1', orgId: 'org-2' });
    expect(askedOrgs()).toBe(0);
    // The switcher reads again: the new answer counts.
    act(() => useOrgStore.setState({ organizations: [USD, { ...EUR, currencyCode: 'GBP' }] as Organization[] }));
    expect(partsCardProps.last?.currencyCode).toBe('GBP');
  });

  it('reads the list itself when the one of the switcher failed', async () => {
    useOrgStore.setState({ organizations: [], organizationsLoaded: false, organizationsFailure: 'failed' });
    await openTicket([USD, EUR]);
    await waitFor(() => expect(partsCardProps.last?.currencyCode).toBe('EUR'));
    expect(askedOrgs()).toBe(1);
  });
});

describe('TicketWorkbench — ticket type (#7900)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    linksCardProps.last = null;
  });

  it('shows an editable type select for users with tickets:write and PATCHes ticketType through the API', async () => {
    authState.permissions = [{ resource: 'tickets', action: 'write' }];
    // The reconcile GET is held and would return the OLD type: only the
    // optimistic patch can make the select read 'problem' in the meantime.
    const initial = makeTicket({ ticketType: 'incident' });
    let gets = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (init?.method === 'PATCH' && url === '/tickets/tk-1') return makeJsonResponse({ success: true });
      if (url === '/tickets/tk-1') {
        gets += 1;
        if (gets === 1) return makeJsonResponse({ data: initial });
        return new Promise<Response>(() => { /* reconcile never lands */ });
      }
      return makeJsonResponse({ success: true });
    });
    const onTicketPatched = vi.fn();
    render(<TicketWorkbench ticketId="tk-1" onTicketPatched={onTicketPatched} />);
    await screen.findByTestId('ticket-workbench');

    const select = screen.getByTestId('ticket-workbench-type') as HTMLSelectElement;
    expect(select.value).toBe('incident');
    expect(screen.queryByTestId('ticket-workbench-type-chip')).toBeNull();

    fireEvent.change(select, { target: { value: 'problem' } });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/tickets/tk-1',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ ticketType: 'problem' }) })
      );
    });
    // Optimistic: the select reflects the new value without waiting for the reconcile GET,
    // and the queue row is patched through onTicketPatched.
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-type')).toHaveValue('problem'));
    expect(onTicketPatched).toHaveBeenCalledWith('tk-1', { ticketType: 'problem' });
  });

  it('selecting the current type sends nothing', async () => {
    authState.permissions = [{ resource: 'tickets', action: 'write' }];
    mockTicketApi({ 'tk-1': makeTicket({ ticketType: 'change' }) });
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');
    fireEvent.change(screen.getByTestId('ticket-workbench-type'), { target: { value: 'change' } });
    expect(mutationCalls()).toHaveLength(0);
  });

  it('read-only users see a chip, not a select', async () => {
    authState.permissions = [{ resource: 'tickets', action: 'read' }];
    mockTicketApi({ 'tk-1': makeTicket({ ticketType: 'change' }) });
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');

    expect(screen.queryByTestId('ticket-workbench-type')).toBeNull();
    expect(screen.getByTestId('ticket-workbench-type-chip')).toHaveTextContent('Change');
  });

  it('toasts a failed type change and keeps the old value', async () => {
    authState.permissions = [{ resource: 'tickets', action: 'write' }];
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (init?.method === 'PATCH') return makeJsonResponse({ error: 'nope' }, false, 500);
      if (url === '/tickets/tk-1') return makeJsonResponse({ data: makeTicket({ ticketType: 'incident' }) });
      return makeJsonResponse({ success: true });
    });
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');

    fireEvent.change(screen.getByTestId('ticket-workbench-type'), { target: { value: 'change' } });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(screen.getByTestId('ticket-workbench-type')).toHaveValue('incident');
    // A failed save must not report the ticket as changed.
    expect(fetchMock.mock.calls.filter(([, i]) => i?.method === 'PATCH')).toHaveLength(1);
  });

  it('mounts the related-tickets card, passing write capability', async () => {
    authState.permissions = [{ resource: 'tickets', action: 'write' }];
    mockTicketApi({ 'tk-1': makeTicket({ orgId: 'org-77', ticketType: 'problem' }) });
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-links-card-stub');
    // orgId scopes the link search; ticketType drives the linked-incident count.
    expect(linksCardProps.last).toMatchObject({ ticketId: 'tk-1', orgId: 'org-77', ticketType: 'problem', canWrite: true });
  });

  it('tells the links card the user is read-only', async () => {
    authState.permissions = [{ resource: 'tickets', action: 'read' }];
    mockTicketApi({ 'tk-1': makeTicket() });
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-links-card-stub');
    expect(linksCardProps.last).toMatchObject({ canWrite: false });
  });
});

// ─── Merge (#8972 W2) ────────────────────────────────────────────────────────

// The dialog has its own suite (MergeTicketDialog.test.tsx); here a stub lets
// the workbench's open/onMerged wiring be driven directly. vi.mock is hoisted.
const mergeDialogProps = vi.hoisted(() => ({ last: null as null | { open: boolean; source: { id: string } } }));
vi.mock('./MergeTicketDialog', () => ({
  default: (p: { open: boolean; source: { id: string }; onClose: () => void; onMerged: (s: { id: string; internalNumber: string | null }) => void }) => {
    mergeDialogProps.last = p;
    if (!p.open) return null;
    return (
      <div data-testid="ticket-merge-dialog">
        <button type="button" data-testid="stub-merge-done" onClick={() => p.onMerged({ id: 'tk-surv', internalNumber: 'T-2026-0002' })} />
        <button type="button" data-testid="stub-merge-close" onClick={p.onClose} />
      </div>
    );
  },
}));

describe('TicketWorkbench — merge header action (#8972)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mergeDialogProps.last = null;
  });

  it('shows "Merge into…" for tickets:write and opens the dialog on the source', async () => {
    authState.permissions = [{ resource: 'tickets', action: 'write' }];
    mockTicketApi({ 'tk-1': makeTicket() });
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');

    openMoreMenu();
    const open = screen.getByTestId('ticket-merge-open');
    expect(open).toHaveTextContent('Merge into…');
    expect(screen.queryByTestId('ticket-merge-dialog')).toBeNull();
    fireEvent.click(open);
    expect(screen.getByTestId('ticket-merge-dialog')).toBeInTheDocument();
    expect(mergeDialogProps.last?.source.id).toBe('tk-1');
    fireEvent.click(screen.getByTestId('stub-merge-close'));
    expect(screen.queryByTestId('ticket-merge-dialog')).toBeNull();
  });

  it('hides "Merge into…" without tickets:write', async () => {
    authState.permissions = [{ resource: 'tickets', action: 'read' }];
    mockTicketApi({ 'tk-1': makeTicket() });
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');
    // Nothing else is left for this person either, so the menu goes with it.
    expect(screen.queryByTestId('ticket-workbench-more')).toBeNull();
    expect(screen.queryByTestId('ticket-merge-open')).toBeNull();
  });

  it('hands the survivor to onMerged when the host supplies it (split pane)', async () => {
    authState.permissions = [{ resource: 'tickets', action: 'write' }];
    mockTicketApi({ 'tk-1': makeTicket() });
    const onMerged = vi.fn();
    render(<TicketWorkbench ticketId="tk-1" onMerged={onMerged} />);
    await screen.findByTestId('ticket-workbench');
    openMoreMenu();
    fireEvent.click(screen.getByTestId('ticket-merge-open'));
    fireEvent.click(screen.getByTestId('stub-merge-done'));
    expect(onMerged).toHaveBeenCalledWith('tk-surv', 'T-2026-0002', 'tk-1');
    expect(navigateTo).not.toHaveBeenCalled();
    expect(screen.queryByTestId('ticket-merge-dialog')).toBeNull();
  });

  it('navigates to the survivor without an onMerged host (full-page view)', async () => {
    authState.permissions = [{ resource: 'tickets', action: 'write' }];
    mockTicketApi({ 'tk-1': makeTicket() });
    render(<TicketWorkbench ticketId="tk-1" expanded />);
    await screen.findByTestId('ticket-workbench');
    openMoreMenu();
    fireEvent.click(screen.getByTestId('ticket-merge-open'));
    fireEvent.click(screen.getByTestId('stub-merge-done'));
    expect(navigateTo).toHaveBeenCalledWith('/tickets/tk-surv');
  });
});

describe('TicketWorkbench — merged tombstone (#8972)', () => {
  const TOMBSTONE = makeTicket({
    id: 'tk-1',
    internalNumber: 'T-2026-0009',
    status: 'closed',
    resolutionNote: 'Merged into T-2026-0002',
    mergedIntoTicketId: 'tk-surv',
    mergedAt: '2026-10-20T12:00:00.000Z',
    assignedTo: 'u-1',
    assigneeName: 'Alex',
    comments: [{
      id: 'c-1', userId: 'u-1', portalUserId: null, authorName: 'Alex', authorType: 'user', commentType: 'comment',
      content: 'Old reply', isPublic: true, oldValue: null, newValue: null, createdAt: '2026-10-01T00:00:00.000Z',
    }],
  });
  const SURVIVOR = makeTicket({ id: 'tk-surv', internalNumber: 'T-2026-0002' });

  /** Tombstone + survivor detail, plus a triage suggestion and an AI draft —
   *  each of which would render write controls on a live ticket. */
  function mockTombstoneApi(opts: { survivorStatus?: number } = {}) {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const get = !init?.method || init.method === 'GET';
      if (get && url === '/tickets/tk-1') return makeJsonResponse({ data: TOMBSTONE });
      if (get && url === '/tickets/tk-surv') {
        return opts.survivorStatus
          ? makeJsonResponse({ error: 'Ticket not found' }, false, opts.survivorStatus)
          : makeJsonResponse({ data: SURVIVOR });
      }
      if (get && url === '/tickets/tk-1/triage-suggestion') {
        return makeJsonResponse({ enabled: true, suggestion: { modelVersion: 'v0', confidence: 0.8, priority: 'high', categoryId: null, categoryName: null, reasons: [] } });
      }
      if (get && url === '/tickets/tk-1/ai-drafts') {
        return makeJsonResponse({ data: [{ id: 'd-1', kind: 'reply', content: 'Draft', createdAt: '2026-10-01T00:00:00.000Z', runId: null }] });
      }
      return makeJsonResponse({ success: true });
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    linksCardProps.last = null;
    authState.permissions = [...TECHNICIAN, { resource: 'tickets', action: 'manage' }];
  });

  it('shows the banner with the survivor number (read from its detail) and a link', async () => {
    mockTombstoneApi();
    render(<TicketWorkbench ticketId="tk-1" />);
    const banner = await screen.findByTestId('ticket-merged-banner');
    await waitFor(() => expect(banner).toHaveTextContent('This ticket was merged into T-2026-0002'));
    expect(screen.getByTestId('ticket-merged-banner-link')).toHaveAttribute('href', '/tickets/tk-surv');
    expect(screen.getByTestId('ticket-merged-banner-link')).toHaveTextContent('Open T-2026-0002');
  });

  it('shows the deleted-survivor variant with no link when the survivor read 404s', async () => {
    mockTombstoneApi({ survivorStatus: 404 });
    render(<TicketWorkbench ticketId="tk-1" />);
    const banner = await screen.findByTestId('ticket-merged-banner');
    await waitFor(() => expect(banner).toHaveTextContent('into a ticket that was deleted or that you cannot see'));
    expect(screen.queryByTestId('ticket-merged-banner-link')).toBeNull();
  });

  it('disables or hides every write control', async () => {
    mockTombstoneApi();
    render(<TicketWorkbench ticketId="tk-1" assignees={[{ id: 'u-1', name: 'Alex', email: 'a@example.com' }]} categories={[{ id: 'cat-1', name: 'Hardware' }]} />);
    await screen.findByTestId('ticket-merged-banner');
    await waitFor(() => expect(screen.getByTestId('ticket-merged-banner')).toHaveTextContent('T-2026-0002'));

    // Hidden outright on a tombstone.
    const mustBeAbsent = [
      'ticket-workbench-subject-edit', 'ticket-workbench-subject-edit-btn', 'ticket-workbench-type', 'ticket-workbench-unassign', 'ticket-workbench-create-invoice', 'ticket-workbench-move-org',
      'ticket-delete-button', 'ticket-merge-open', 'ticket-workbench-description-edit-btn', 'ticket-workbench-requester-edit',
      'ticket-workbench-tag-input', 'ticket-workbench-device-edit', 'ticket-workbench-device-unlink',
      'ticket-triage-suggestion', 'ticket-triage-apply', 'ticket-triage-reject', 'ticket-ai-draft-reply',
      'ticket-ai-draft-reply-send', 'ticket-ai-draft-reply-discard', 'ticket-composer', 'ticket-composer-input',
      'ticket-comment-edit-c-1', 'ticket-comment-delete-c-1', 'ticket-workbench-resolve-form', 'ticket-workbench-pending-form',
    ];
    for (const id of mustBeAbsent) expect(screen.queryByTestId(id), id).toBeNull();
    // Still shown for reading, but inert.
    const mustBeDisabled = [
      'ticket-workbench-status', 'ticket-workbench-priority', 'ticket-workbench-category',
      'ticket-workbench-assignee', 'ticket-workbench-due',
    ];
    for (const id of mustBeDisabled) expect(screen.getByTestId(id), id).toBeDisabled();
    // The type is shown as a chip instead of a select.
    expect(screen.getByTestId('ticket-workbench-type-chip')).toBeInTheDocument();
    // A tombstone never asks for AI suggestions or drafts.
    const requested = fetchMock.mock.calls.map(([u]) => String(u));
    expect(requested).not.toContain('/tickets/tk-1/triage-suggestion');
    expect(requested).not.toContain('/tickets/tk-1/ai-drafts');
    expect(requested).not.toContain('/tickets/tk-1/ai-proposal');
    // The composer's place shows the read-only note instead.
    expect(screen.getByTestId('ticket-merged-readonly')).toHaveTextContent('Merged tickets are read-only.');
    expect(linksCardProps.last).toMatchObject({ canWrite: false });
    // #10073: the rail's time, billing and parts writes all 409 TICKET_MERGED,
    // so they are inert too, with the reason and the survivor link above them.
    for (const id of ['ticket-billing-start-timer', 'ticket-billing-quick-add-toggle', 'timer-work-type']) {
      expect(screen.getByTestId(id), id).toBeDisabled();
    }
    expect(partsCardProps.last).toMatchObject({ ticketId: 'tk-1', readOnly: true });
    expect(checklistCardProps.last).toMatchObject({ ticketId: 'tk-1', readOnly: true });
    expect(screen.getByTestId('ticket-rail-merged-readonly')).toHaveTextContent('Time, billing and parts are read-only');
    expect(screen.getByTestId('ticket-rail-merged-link')).toHaveAttribute('href', '/tickets/tk-surv');
    expect(screen.getByTestId('ticket-rail-merged-link')).toHaveTextContent('Open T-2026-0002');
    // Reading is fine: the feed still renders the tombstone's history.
    expect(screen.getByTestId('ticket-comment-c-1')).toHaveTextContent('Old reply');
  });

  it('a live ticket has no merged banner', async () => {
    mockTicketApi({ 'tk-1': makeTicket() });
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-workbench');
    expect(screen.queryByTestId('ticket-merged-banner')).toBeNull();
    expect(screen.getByTestId('ticket-composer')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-rail-merged-readonly')).toBeNull();
    expect(screen.getByTestId('ticket-billing-start-timer')).toBeEnabled();
    expect(partsCardProps.last).toMatchObject({ readOnly: false });
    expect(checklistCardProps.last).toMatchObject({ readOnly: false });
  });
});

describe('TicketWorkbench — survivor timeline (#8972)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('resolves each distinct source ticket once and marks moved comments "from <number>"', async () => {
    const comment = (id: string, mergedFromTicketId: string | null) => ({
      id, userId: 'u-1', portalUserId: null, authorName: 'Alex', authorType: 'user', commentType: 'comment' as const,
      content: `Body ${id}`, isPublic: true, oldValue: null, newValue: null, createdAt: '2026-10-01T00:00:00.000Z', mergedFromTicketId,
    });
    mockTicketApi({
      'tk-1': makeTicket({ comments: [comment('c-1', 'tk-src'), comment('c-2', 'tk-src'), comment('c-3', null)] }),
      'tk-src': makeTicket({ id: 'tk-src', internalNumber: 'T-2026-0007', mergedIntoTicketId: 'tk-1' }),
    });
    render(<TicketWorkbench ticketId="tk-1" />);
    await waitFor(() => expect(screen.getByTestId('ticket-comment-merged-from-c-1')).toHaveTextContent('from T-2026-0007'));
    expect(screen.getByTestId('ticket-comment-merged-from-c-2')).toHaveTextContent('from T-2026-0007');
    expect(screen.queryByTestId('ticket-comment-merged-from-c-3')).toBeNull();
    expect(fetchMock.mock.calls.filter(([u]) => String(u) === '/tickets/tk-src')).toHaveLength(1);
  });
});

// Operator Recipe Library W06 R1b (#6171) — MOUNT proof for the ticket launch
// point. The launcher only SUGGESTS the requester as the person leaving (#10075)
// and sends NO source citation: identity_offboarding refuses one and opens its
// own checklist ticket.
describe('TicketWorkbench — Offboard a person launcher', () => {
  const OP_ORG = '11111111-1111-4111-8111-111111111111';
  const REQUESTER = '33333333-3333-4333-8333-333333333333';
  const workflow = (readiness: string) => ({
    recipeKey: 'identity_offboarding', recipeVersion: 4, name: 'Offboard a person', summary: 's',
    gateClass: 'deterministic', targetKinds: ['contact'], readiness, missingCapabilities: [],
    alwaysManualCapabilities: [], manualStepCount: 0, degradedEffects: [], agentId: null, agentKind: 'helpdesk',
  });

  async function resetFeatures() {
    const { useFeaturesStore } = await import('../../stores/featuresStore');
    useFeaturesStore.setState({
      features: { billing: false, support: false, aiOperatorTasks: false, aiAgentsSweepAct: false, aiAgentsPolicyDecide: false, toolSources: false, flows: false, preAssignmentEnrollment: false, callerVerification: false, sendingDomains: false, vendorUpdates: false, browserDesktop: false },
      loaded: false,
    });
  }

  function mockWithOperator(ticket: TicketDetail, opts: { flag: boolean; readiness?: string }) {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/config') return makeJsonResponse({ features: { aiOperatorTasks: opts.flag } });
      if (url.startsWith('/ai/operator/workflows')) return makeJsonResponse({ data: [workflow(opts.readiness ?? 'ready')] });
      if (url === '/ai/operator/task-drafts') {
        return makeJsonResponse({ data: {
          recipeKey: 'identity_offboarding', recipeVersion: 4, input: {}, workflow: workflow('ready'),
          person: { resolved: { id: REQUESTER, name: 'Pat', email: 'pat@example.com' }, candidates: [] },
          plannedEffectTools: ['m365_disable_user'], degradedEffectTools: [], manualWork: [],
        } });
      }
      if (url.startsWith('/devices')) return makeJsonResponse({ data: [] });
      if ((!init?.method || init.method === 'GET') && url === `/tickets/${ticket.id}`) return makeJsonResponse({ data: ticket });
      return makeJsonResponse({ success: true });
    });
  }

  // What the route asks for; the technician of the other tests has no ai_agents:write.
  beforeEach(async () => { authState.permissions = [...TECHNICIAN, { resource: 'ai_agents', action: 'write' }]; await resetFeatures(); });

  it('renders on the real workbench and opens the form with the person empty and the requester only suggested', async () => {
    mockWithOperator(makeTicket({ orgId: OP_ORG, requesterContactId: REQUESTER, submitterName: 'Pat' }), { flag: true });
    render(<TicketWorkbench ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('offboard-launcher-ticket'));
    expect(await screen.findByTestId('start-recipe-form')).toBeInTheDocument();
    expect(screen.queryByTestId('start-recipe-person-contact')).toBeNull();
    expect((screen.getByTestId('start-recipe-person-hint') as HTMLInputElement).value).toBe('');
    expect(screen.getByTestId('start-recipe-person-requester')).toHaveTextContent('Pat');

    fireEvent.click(screen.getByTestId('start-recipe-person-use-requester'));
    expect(screen.getByTestId('start-recipe-person-contact')).toHaveTextContent('Pat');
    fireEvent.click(screen.getByTestId('start-recipe-preview-button'));
    expect(await screen.findByTestId('start-recipe-preview')).toHaveTextContent('the task opens its own checklist ticket');
    const draftCall = fetchMock.mock.calls.find(([u]) => String(u) === '/ai/operator/task-drafts');
    const body = JSON.parse(String((draftCall![1] as RequestInit).body)) as Record<string, any>;
    expect(body.orgId).toBe(OP_ORG);
    expect(body.inputs).toMatchObject({ contactId: REQUESTER, personHint: null });
    expect(body).not.toHaveProperty('sourceKind');
    expect(body).not.toHaveProperty('sourceId');
  });

  it('suggests, but does not pre-fill, the submitter email when the ticket has no requester contact', async () => {
    mockWithOperator(makeTicket({ orgId: OP_ORG, requesterContactId: null, submitterEmail: 'pat@example.com' }), { flag: true });
    render(<TicketWorkbench ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('offboard-launcher-ticket'));
    expect((await screen.findByTestId('start-recipe-person-hint') as HTMLInputElement).value).toBe('');
    expect(screen.getByTestId('start-recipe-person-requester')).toHaveTextContent('pat@example.com');
  });

  it.each([
    ['the server flag is off', { flag: false }],
    ['the recipe is unavailable', { flag: true, readiness: 'unavailable' }],
  ])('is absent when %s', async (_label, opts) => {
    mockWithOperator(makeTicket({ orgId: OP_ORG, requesterContactId: REQUESTER }), opts);
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-links-card-stub');
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u) === '/config')).toBe(true));
    if (opts.flag) {
      await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).startsWith('/ai/operator/workflows'))).toBe(true));
    }
    const { act } = await import('@testing-library/react');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.queryByTestId('offboard-launcher-ticket')).not.toBeInTheDocument();
  });
});

// Operator Recipe Library W07 R2b (#6172, Task 18) — MOUNT proof for the
// ticket "Onboard a person" launcher, through the real workbench. The ticket's
// requester pre-fills the MANAGER (never the new hire), and no source is sent.
describe('TicketWorkbench — Onboard a person launcher', () => {
  const OP_ORG = '11111111-1111-4111-8111-111111111111';
  const REQUESTER = '33333333-3333-4333-8333-333333333333';
  const wf = (recipeKey: string, readiness: string) => ({
    recipeKey, recipeVersion: 4, name: recipeKey, summary: 's',
    gateClass: 'deterministic', targetKinds: ['contact'], readiness, missingCapabilities: [],
    alwaysManualCapabilities: [], manualStepCount: 0, degradedEffects: [], agentId: null, agentKind: 'helpdesk',
  });

  async function resetFeatures() {
    const { useFeaturesStore } = await import('../../stores/featuresStore');
    useFeaturesStore.setState({
      features: { billing: false, support: false, aiOperatorTasks: false, aiAgentsSweepAct: false, aiAgentsPolicyDecide: false, toolSources: false, flows: false, preAssignmentEnrollment: false, callerVerification: false, sendingDomains: false, vendorUpdates: false, browserDesktop: false },
      loaded: false,
    });
  }

  function mockWithOperator(ticket: TicketDetail, opts: { flag: boolean; readiness?: string }) {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/config') return makeJsonResponse({ features: { aiOperatorTasks: opts.flag } });
      if (url.startsWith('/ai/operator/workflows')) {
        return makeJsonResponse({ data: [wf('identity_offboarding', 'ready'), wf('identity_onboarding', opts.readiness ?? 'ready')] });
      }
      if (url.startsWith(`/orgs/organizations/${OP_ORG}/contacts`)) {
        return makeJsonResponse({ data: [{ id: REQUESTER, name: 'Pat Requester', email: 'pat@customer.example', phone: null, siteId: null }], pagination: { total: 1 } });
      }
      if (url.startsWith('/orgs/sites')) return makeJsonResponse({ data: [] });
      if (url.startsWith('/devices')) return makeJsonResponse({ data: [] });
      if ((!init?.method || init.method === 'GET') && url === `/tickets/${ticket.id}`) return makeJsonResponse({ data: ticket });
      return makeJsonResponse({ success: true });
    });
  }

  // What the route asks for; the technician of the other tests has no ai_agents:write.
  beforeEach(async () => { authState.permissions = [...TECHNICIAN, { resource: 'ai_agents', action: 'write' }]; await resetFeatures(); });

  it('renders beside the offboard launcher and opens the onboarding form with the requester as manager', async () => {
    mockWithOperator(makeTicket({ orgId: OP_ORG, requesterContactId: REQUESTER, submitterName: 'Pat Requester' }), { flag: true });
    render(<TicketWorkbench ticketId="tk-1" />);
    expect(await screen.findByTestId('offboard-launcher-ticket')).toBeInTheDocument();
    fireEvent.click(await screen.findByTestId('launch-onboard-person-ticket'));
    expect(await screen.findByTestId('start-recipe-form')).toHaveAttribute('data-recipe-key', 'identity_onboarding');
    expect((screen.getByTestId('start-recipe-display-name') as HTMLInputElement).value).toBe('');
    expect(screen.getByTestId('start-recipe-manager-prefill-note')).toHaveTextContent('its requester is set as the manager, not as the new person');
    await waitFor(() => expect((screen.getByTestId('start-recipe-manager') as HTMLSelectElement).value).toBe(REQUESTER));
  });

  it.each([
    ['the server flag is off', { flag: false }],
    ['onboarding is unavailable', { flag: true, readiness: 'unavailable' }],
  ])('is absent when %s', async (_label, opts) => {
    mockWithOperator(makeTicket({ orgId: OP_ORG, requesterContactId: REQUESTER }), opts);
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-links-card-stub');
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u) === '/config')).toBe(true));
    if (opts.flag) {
      await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).startsWith('/ai/operator/workflows'))).toBe(true));
    }
    const { act } = await import('@testing-library/react');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.queryByTestId('launch-onboard-person-ticket')).not.toBeInTheDocument();
  });

  it('every page that hosts the workbench mounts it as a client:load island', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const pages = join(__dirname, '../../pages/tickets');
    // /tickets/[id] renders the same focus view as /tickets#<key>.
    const detail = readFileSync(join(pages, '[id].astro'), 'utf8');
    expect(detail).toMatch(/<TicketsPage[^>]*routeTicketId[^>]*client:load/);
    const queue = readFileSync(join(pages, 'index.astro'), 'utf8');
    expect(queue).toMatch(/<TicketsPage[^>]*client:load/);
    // The launcher sits with the requester, in the focus view's situation column.
    const requester = readFileSync(join(__dirname, 'TicketRequesterBlock.tsx'), 'utf8');
    expect(requester).toContain('<OnboardPersonLauncher');
  });
});

// The composer's reason toast and runAction's suppressErrorToast are unit-tested
// apart; this pins the wiring between them in the workbench upload path. Without
// the suppression a refused file shows two toasts (runAction's and the composer's).
describe('TicketWorkbench attachment upload refusals', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function mockUpload(status: number, payload: unknown) {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (init?.method === 'POST' && /^\/tickets\/tk-1\/attachments/.test(url)) {
        return makeJsonResponse(payload, status < 400, status);
      }
      if ((!init?.method || init.method === 'GET') && /^\/tickets\/tk-1$/.test(url)) {
        return makeJsonResponse({ data: makeTicket() });
      }
      return makeJsonResponse({ success: true });
    });
  }

  const pick = (name: string, type: string) =>
    fireEvent.change(screen.getByTestId('ticket-composer-file-input'), {
      target: { files: [new File(['x'], name, { type })] },
    });

  it('a 415 refusal drops the chip and shows exactly one toast, naming the file', async () => {
    mockUpload(415, { error: 'Only JPEG, PNG, WebP images and PDFs can be attached', code: 'UNSUPPORTED_ATTACHMENT_TYPE' });
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-composer-file-input');
    pick('notes.txt', 'text/plain');

    await waitFor(() => expect(screen.queryByTestId('ticket-composer-chip-notes.txt')).toBeNull());
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringContaining('notes.txt') }));
    expect(screen.queryByTestId('ticket-composer-chip-retry-notes.txt')).toBeNull();
  });

  it('a 503 keeps the runAction toast and a Retry chip', async () => {
    mockUpload(503, { error: 'Storage unavailable', code: 'STORAGE_UNAVAILABLE' });
    render(<TicketWorkbench ticketId="tk-1" />);
    await screen.findByTestId('ticket-composer-file-input');
    pick('a.png', 'image/png');

    await screen.findByTestId('ticket-composer-chip-retry-a.png');
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });
});
