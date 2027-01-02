// Who may not read the list of users can still take a ticket, in its header and for the tickets ticked (#14905).
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { useAuthStore } from '@/stores/auth';
import { chooseBulk } from './ticketBulkTestHelpers';

const fetchMock = vi.hoisted(() => vi.fn());
const showToast = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
vi.mock('../shared/Toast', () => ({ showToast }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));
vi.mock('../callerVerification/CallerVerificationEntry', () => ({ CallerVerificationEntry: () => null }));
vi.mock('../callerVerification/TicketVerificationBadge', () => ({ TicketVerificationBadge: () => null }));
vi.mock('../aiOperator/OffboardPersonLauncher', () => ({ default: () => null }));
vi.mock('../aiOperator/OnboardPersonLauncher', () => ({ default: () => null }));
vi.mock('./TicketApprovalRail', () => ({ default: () => null }));
vi.mock('./InboundReviewQueue', () => ({ default: () => null }));

import TicketWorkbench from './TicketWorkbench';
import TicketsPage from './TicketsPage';

const ticket = (n: number, over: object = {}) => ({
  id: `tk-${n}`, internalNumber: `T-${n}`, subject: `Ticket ${n}`, status: 'new', priority: 'normal', ticketType: 'incident', source: 'portal',
  orgId: 'org-1', orgName: 'Org One', deviceId: null, deviceHostname: null, assignedTo: null as string | null, assigneeName: null as string | null, categoryId: null,
  dueDate: null, tags: [], slaBreachedAt: null, firstResponseAt: null, createdAt: '2026-06-01T10:00:00.000Z', updatedAt: '2026-06-01T10:00:00.000Z',
  description: null, submittedBy: null, submitterName: 'Pat', submitterEmail: 'pat@example.com', requesterContactId: null,
  pendingReason: null, resolutionNote: null, resolvedAt: null, alertLinks: [], comments: [], ...over,
});
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, statusText: '', json: async () => body }) as unknown as Response;
const signIn = (grants: string[] | undefined) => useAuthStore.setState({
  user: { id: 'u-1', name: 'Tech One', permissions: grants?.map((g) => ({ resource: g.split(':')[0], action: g.split(':')[1] })) } as never,
});
const DESK = ['tickets:read', 'tickets:write', 'time_entries:read', 'time_entries:write'];

let stored: Record<string, ReturnType<typeof ticket>>;
let assign: (id: string) => Response | Promise<Response>;
const posts = (end: string) => fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith(end) && init?.method === 'POST')
  .map(([url, init]) => ({ url: String(url), body: JSON.parse(String(init.body)) }));

beforeEach(() => {
  history.replaceState(null, '', '/tickets');
  showToast.mockReset();
  fetchMock.mockReset();
  stored = { 'tk-1': ticket(1), 'tk-2': ticket(2, { assignedTo: 'u-2', assigneeName: 'Tech Two', status: 'open' }) };
  assign = (id) => {
    stored[id] = { ...stored[id]!, assignedTo: 'u-1', assigneeName: 'Tech One', status: 'open' };
    return json({ data: { status: 'open' } });
  };
  fetchMock.mockImplementation(async (input: string) => {
    const path = String(input).split('?')[0]!;
    const [, , id, rest] = path.split('/');
    if (path === '/users') return json({ error: 'denied' }, 403);
    if (path === '/tickets') return json({ data: Object.values(stored), pagination: { page: 1, limit: 100, total: 2 } });
    if (path === '/tickets/stats') return json({ data: { open: 2, unassigned: 1, mine: 0, breached: 0 } });
    if (path === '/tickets/bulk') return json({ data: { updated: 1, skipped: 0, failed: 0, total: 1, skippedReasons: {} } });
    if (path.startsWith('/tickets/') && rest === 'assign') return assign(id!);
    if (path.startsWith('/tickets/') && !rest && stored[id!]) return json({ data: stored[id!] });
    return json({ data: rest ? null : [] });
  });
});

describe('the ticket header', () => {
  const button = () => screen.queryByTestId('ticket-workbench-assign-me');
  const open = async (props: object = {}) => {
    const view = render(<TicketWorkbench ticketId="tk-1" {...props} />);
    await screen.findByText('Ticket 1');
    return view;
  };

  it('takes the ticket with the request of the row menu, and then says who has it', async () => {
    signIn(DESK);
    const onTicketPatched = vi.fn();
    await open({ onTicketPatched });
    expect(screen.getByTestId('ticket-workbench-unassigned')).toHaveTextContent('Unassigned');
    expect(button()).toHaveTextContent('Assign to me');
    button()!.focus();
    fireEvent.click(button()!);
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-assignee-name')).toHaveTextContent('Tech One'));
    expect(posts('/assign')).toEqual([{ url: '/tickets/tk-1/assign', body: { assigneeId: 'u-1' } }]);
    expect(onTicketPatched).toHaveBeenCalledWith('tk-1', expect.objectContaining({ assignedTo: 'u-1', assigneeName: 'Tech One', status: 'open' }));
    expect(button()).toBeNull();
    // The button went away with the focus in it.
    expect(screen.getByTestId('ticket-workbench-assignee-name')).toHaveFocus();
  });

  it('takes it from somebody else, whose name stays readable until then', async () => {
    signIn(DESK);
    stored['tk-1'] = ticket(1, { assignedTo: 'u-2', assigneeName: 'Tech Two' });
    await open();
    expect(screen.getByTestId('ticket-workbench-assignee-name')).toHaveTextContent('Tech Two');
    fireEvent.click(button()!);
    await waitFor(() => expect(screen.getByTestId('ticket-workbench-assignee-name')).toHaveTextContent('Tech One'));
  });

  it('sends once for two clicks, and can be pressed again after a refusal', async () => {
    signIn(DESK);
    let refuse!: (r: Response) => void;
    assign = () => new Promise<Response>((resolve) => { refuse = resolve; });
    await open();
    fireEvent.click(button()!);
    fireEvent.click(button()!);
    expect(posts('/assign')).toHaveLength(1);
    await act(async () => refuse(json({ error: 'no' }, 409)));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(screen.getByTestId('ticket-workbench-unassigned')).toBeInTheDocument();
    fireEvent.click(button()!);
    expect(posts('/assign')).toHaveLength(2);
  });

  it('an answer that comes with the next ticket open changes the row, not that ticket', async () => {
    signIn(DESK);
    let accept!: (r: Response) => void;
    assign = () => new Promise<Response>((resolve) => { accept = resolve; });
    const onTicketPatched = vi.fn();
    const view = await open({ onTicketPatched });
    fireEvent.click(button()!);
    view.rerender(<TicketWorkbench ticketId="tk-2" onTicketPatched={onTicketPatched} />);
    await screen.findByText('Ticket 2');
    await act(async () => accept(json({ data: { status: 'open' } })));
    expect(onTicketPatched).toHaveBeenCalledWith('tk-1', expect.objectContaining({ assignedTo: 'u-1' }));
    expect(screen.getByTestId('ticket-workbench-assignee-name')).toHaveTextContent('Tech Two');
  });

  it.each<[string, string[] | undefined, object]>([
    ['may only read tickets', ['tickets:read'], {}],
    ['has permissions that are not known yet', undefined, {}],
    ['has the ticket already', DESK, { assignedTo: 'u-1', assigneeName: 'Tech One' }],
    ['looks at a merged ticket', DESK, { mergedIntoTicketId: 'tk-2' }],
  ])('offers nothing to a person who %s', async (_name, grants, over) => {
    signIn(grants);
    stored['tk-1'] = ticket(1, over);
    await open();
    expect(button()).toBeNull();
  });

  it('a person who may read the users keeps the list', async () => {
    signIn([...DESK, 'users:read']);
    await open({ assignees: [{ id: 'u-2', name: 'Tech Two' }] });
    expect(screen.getByTestId('ticket-workbench-assignee')).toBeInTheDocument();
    expect(button()).toBeNull();
  });
});

describe('the bulk bar', () => {
  const tick = async (n: number) => fireEvent.click(await screen.findByTestId(`ticket-select-tk-${n}`));
  const values = () => within(screen.getByTestId('tickets-bulk-value')).getAllByRole('option').map((o) => o.textContent);

  it('offers "Assign to me", and asks with the name', async () => {
    signIn(DESK);
    render(<TicketsPage />);
    await tick(1);
    chooseBulk('assignee', 'u-1');
    expect(values()).toEqual(['Choose…', 'Unassign', 'Assign to me']);
    fireEvent.click(screen.getByTestId('tickets-bulk-apply'));
    expect(await screen.findByRole('dialog')).toHaveTextContent('Tech One');
    fireEvent.click(screen.getByTestId('tickets-bulk-question-confirm'));
    await waitFor(() => expect(posts('/bulk')).toEqual([{ url: '/tickets/bulk', body: { ticketIds: ['tk-1'], action: 'assign', assigneeId: 'u-1' } }]));
  });

  it('a person who may read the users keeps the list, without a second entry', async () => {
    signIn([...DESK, 'users:read']);
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: object) => (url === '/users' ? json({ data: [{ id: 'u-1', name: 'Tech One' }, { id: 'u-2', name: 'Tech Two' }] }) : base(url, init)));
    render(<TicketsPage />);
    await tick(1);
    await waitFor(() => { chooseBulk('assignee', 'u-2'); expect(values()).toEqual(['Choose…', 'Unassign', 'Tech One', 'Tech Two']); });
  });
});
