import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '../../stores/auth';
import { fetchTicketConfig } from '../../lib/ticketConfigApi';
import TicketsPage from './TicketsPage';
import { chooseBulk } from './ticketBulkTestHelpers';
import type { BulkField } from './ticketBulkChange';
import type { TicketSummary } from './ticketConfig';

vi.mock('../../stores/ticketSessionStore', async () => {
  const { create } = await import('zustand');
  return { useTicketSessionStore: create(() => ({ repliesRead: null })) };
});
const user = { id: 'user-1', permissions: [{ resource: 'tickets', action: 'read' }, { resource: 'tickets', action: 'write' }] };
vi.mock('../../stores/auth', () => ({
  fetchAndApplyPreferences: vi.fn(async () => {}),
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((sel?: (s: unknown) => unknown) => (sel ? sel({ user }) : { user }), { getState: () => ({ user }) }),
}));
vi.mock('../../lib/ticketConfigApi', async (orig) => ({ ...(await orig<object>()), fetchTicketConfig: vi.fn().mockResolvedValue(null) }));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../lib/authScope', () => {
  const claims = { scope: 'partner', orgId: null, partnerId: 'p-1' };
  return { getJwtClaims: () => claims, useJwtClaims: () => ({ status: 'resolved', claims }), loginPathWithNext: () => '/login' };
});
let refreshToken: number | undefined;
vi.mock('./TicketWorkbench', () => ({
  default: (props: { ticketId: string; refreshToken?: number }) => {
    refreshToken = props.refreshToken;
    return <div data-testid="ticket-workbench-mock">{props.ticketId}</div>;
  },
}));
vi.mock('./InboundReviewQueue', () => ({ default: () => null }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
const ticket = (n: number, over: Partial<TicketSummary> = {}): TicketSummary => ({
  id: `tk-${n}`, internalNumber: `T-${n}`, subject: `Ticket ${n}`, status: 'open', priority: 'normal', ticketType: 'incident', source: 'portal',
  orgId: 'org-1', orgName: 'Contoso', deviceId: null, deviceHostname: null, assignedTo: null, assigneeName: null, categoryId: null,
  dueDate: null, slaBreachedAt: null, firstResponseAt: null, createdAt: '2026-06-01T00:00:00Z', updatedAt: '2026-06-01T00:00:00Z', ...over,
});

let rows: TicketSummary[];
let categories: Array<{ id: string; name: string; isActive?: boolean }>;
let answer: () => Response | Promise<Response>;
const calls = (start: string) => fetchMock.mock.calls.filter(([u]) => String(u).startsWith(start));
const bulkBodies = () => calls('/tickets/bulk').map(([, o]) => JSON.parse(String(o!.body)));
const tick = async (...ns: number[]) => { for (const n of ns) fireEvent.click(await screen.findByTestId(`ticket-select-tk-${n}`)); };
const optionsOf = (testId: string) => within(screen.getByTestId(testId)).getAllByRole('option').map((o) => o.textContent);
const categoriesRead = () => within(screen.getByTestId('tickets-bulk-field')).findByRole('option', { name: 'Category' });
const apply = () => fireEvent.click(screen.getByTestId('tickets-bulk-apply'));
const confirm = () => fireEvent.click(screen.getByTestId('tickets-bulk-question-confirm'));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(fetchTicketConfig).mockResolvedValue(null);
  history.replaceState(null, '', '/tickets');
  rows = [ticket(1), ticket(2), ticket(3)];
  categories = [{ id: 'cat-z', name: 'Printers' }, { id: 'cat-old', name: 'Retired', isActive: false }, { id: 'cat-a', name: 'Access', isActive: true }];
  answer = () => json({ data: { updated: 2, skipped: 0, failed: 0, total: 2, skippedReasons: {} } });
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url === '/tickets/bulk') return answer();
    if (url === '/tickets/stats') return json({ data: { open: 3, unassigned: 1, mine: 0, breached: 1 } });
    if (url.startsWith('/tickets?')) return json({ data: rows, pagination: { page: 1, limit: 100, total: rows.length } });
    if (url === '/users') return json({ data: [{ id: 'u-2', name: 'Dana', email: 'dana@example.com' }] });
    if (url === '/ticket-categories') return json({ data: categories });
    return json({ error: 'x' }, 403);
  });
});

describe('the bulk bar changes one field at a time', () => {
  it('offers the five fields, and the values only once a field is chosen', async () => {
    render(<TicketsPage />);
    await tick(1);
    await categoriesRead();
    expect(optionsOf('tickets-bulk-field')).toEqual(['Change…', 'Assignee', 'Status', 'Priority', 'Category', 'Type']);
    expect(screen.queryByTestId('tickets-bulk-value')).toBeNull();
    expect(screen.getByTestId('tickets-bulk-apply')).toBeDisabled();
    expect(screen.getByTestId('tickets-bulk-apply')).toHaveAttribute('title', 'Choose a field and its new value first.');

    fireEvent.change(screen.getByTestId('tickets-bulk-field'), { target: { value: 'priority' } });
    expect(optionsOf('tickets-bulk-value')).toEqual(['Choose…', 'Urgent', 'High', 'Normal', 'Low']);
    expect(screen.getByRole('combobox', { name: 'New value: Priority' })).toBe(screen.getByTestId('tickets-bulk-value'));
    expect(screen.getByTestId('tickets-bulk-apply')).toBeDisabled();
    fireEvent.change(screen.getByTestId('tickets-bulk-field'), { target: { value: 'type' } });
    expect(optionsOf('tickets-bulk-value')).toEqual(['Choose…', 'Incident', 'Service request', 'Problem', 'Change request']);
  });

  it('lists the categories of the single ticket: the active ones in their order, after No category', async () => {
    render(<TicketsPage />);
    await tick(1);
    await categoriesRead();
    fireEvent.change(screen.getByTestId('tickets-bulk-field'), { target: { value: 'category' } });
    expect(optionsOf('tickets-bulk-value')).toEqual(['Choose…', 'No category', 'Printers', 'Access']);
  });

  it('offers no category when there is none, like the single ticket', async () => {
    categories = [{ id: 'cat-old', name: 'Retired', isActive: false }];
    render(<TicketsPage />);
    await tick(1);
    await waitFor(() => expect(calls('/ticket-categories')).toHaveLength(1));
    expect(optionsOf('tickets-bulk-field')).not.toContain('Category');
  });

  it('another field takes no value over from the one before', async () => {
    render(<TicketsPage />);
    await tick(1);
    chooseBulk('priority', 'high');
    expect(screen.getByTestId('tickets-bulk-apply')).toBeEnabled();
    fireEvent.change(screen.getByTestId('tickets-bulk-field'), { target: { value: 'status' } });
    expect(screen.getByTestId('tickets-bulk-value')).toHaveValue('');
    expect(screen.getByTestId('tickets-bulk-apply')).toBeDisabled();
  });

  it('is reached with the keyboard in order: field, value, Apply', async () => {
    const user = userEvent.setup();
    render(<TicketsPage />);
    await tick(1);
    screen.getByTestId('tickets-bulk-field').focus();
    await user.selectOptions(screen.getByTestId('tickets-bulk-field'), 'priority');
    expect(screen.getByTestId('tickets-bulk-field')).toHaveFocus();
    await user.tab();
    expect(screen.getByTestId('tickets-bulk-value')).toHaveFocus();
    await user.selectOptions(screen.getByTestId('tickets-bulk-value'), 'high');
    await user.tab();
    expect(screen.getByTestId('tickets-bulk-apply')).toHaveFocus();
  });
});

const AGAIN = 'On tickets that are still open and have no first response, the response and resolution targets are worked out again, unless they were set by hand.';
const STAY = 'The response and resolution targets do not change.';

describe('priority, category and type of several tickets', () => {
  it.each<[BulkField, string, string, string, object]>([
    ['priority', 'urgent', 'Set the priority of 2 tickets to Urgent?', AGAIN, { action: 'priority', priority: 'urgent' }],
    ['category', 'cat-a', 'Set the category of 2 tickets to Access?', AGAIN, { action: 'category', categoryId: 'cat-a' }],
    ['category', 'none', 'Remove the category from 2 tickets?', AGAIN, { action: 'category', categoryId: null }],
    ['type', 'problem', 'Set the type of 2 tickets to Problem?', STAY, { action: 'type', ticketType: 'problem' }],
  ])('%s %s: asks with the field, the value, the number and what the targets do, then sends the one field', async (field, value, question, targets, body) => {
    rows = [ticket(1, { categoryId: 'cat-z' }), ticket(2, { categoryId: 'cat-z' })];
    render(<TicketsPage />);
    await tick(1, 2);
    await categoriesRead();
    chooseBulk(field, value);
    apply();
    const dialog = await screen.findByTestId('tickets-bulk-question');
    expect(dialog).toHaveTextContent(question);
    expect(dialog).toHaveTextContent(targets);
    expect(bulkBodies()).toEqual([]);
    confirm();
    await waitFor(() => expect(bulkBodies()).toEqual([{ ticketIds: ['tk-1', 'tk-2'], ...body }]));
  });

  it('a change of the status or the person says nothing about targets', async () => {
    render(<TicketsPage />);
    await tick(1);
    chooseBulk('status', 'pending');
    apply();
    expect(await screen.findByTestId('tickets-bulk-question')).not.toHaveTextContent('targets');
  });

  it.each<[BulkField, string, Partial<TicketSummary>, string, string]>([
    ['priority', 'high', { priority: 'high' }, 'Set the priority of 1 ticket to High?', 'Priority'],
    ['category', 'cat-a', { categoryId: 'cat-a' }, 'Set the category of 1 ticket to Access?', 'Category'],
    ['category', 'none', { categoryId: null }, 'Remove the category from 1 ticket?', 'Category'],
    // An older answer has no type: the page shows it as an incident.
    ['type', 'incident', { ticketType: undefined }, 'Set the type of 1 ticket to Incident?', 'Type'],
  ])('%s %s: tickets that have the value already are left out, and the toast counts them', async (field, value, same, question, name) => {
    rows = [ticket(1, same), ticket(2, same), ticket(3, { priority: 'low', categoryId: 'cat-z', ticketType: 'problem' })];
    answer = () => json({ data: { updated: 1, skipped: 0, failed: 0, total: 1, skippedReasons: {} } });
    render(<TicketsPage />);
    await tick(1, 2, 3);
    await categoriesRead();
    chooseBulk(field, value);
    apply();
    const dialog = await screen.findByTestId('tickets-bulk-question');
    expect(dialog).toHaveTextContent(question);
    expect(dialog).toHaveTextContent('2 more tickets have this value already and stay as they are.');
    confirm();
    await waitFor(() => expect(bulkBodies().map((b) => b.ticketIds)).toEqual([['tk-3']]));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: `${name}: 1 updated, 2 skipped — 2 had this value already` }));
  });

  it('every ticket has the value already: says so and sends nothing', async () => {
    render(<TicketsPage />);
    await tick(1, 2);
    chooseBulk('priority', 'normal');
    apply();
    expect(showToast).toHaveBeenCalledWith({ type: 'info', message: 'The 2 tickets have this value already. Nothing was changed.' });
    expect(screen.queryByTestId('tickets-bulk-question')).toBeNull();
    expect(bulkBodies()).toEqual([]);
  });

  it('a priority the partner renamed is named so in the list and the question', async () => {
    vi.mocked(fetchTicketConfig).mockResolvedValue({ statuses: [], priorities: { urgent: { label: 'P1' } } } as never);
    render(<TicketsPage />);
    await tick(1);
    fireEvent.change(screen.getByTestId('tickets-bulk-field'), { target: { value: 'priority' } });
    await within(screen.getByTestId('tickets-bulk-value')).findByRole('option', { name: 'P1' });
    chooseBulk('priority', 'urgent');
    apply();
    expect(await screen.findByTestId('tickets-bulk-question')).toHaveTextContent('Set the priority of 1 ticket to P1?');
  });
});

describe('the outcome of a field change', () => {
  const change = async (field: BulkField, value: string) => {
    render(<TicketsPage />);
    await tick(1, 2);
    await categoriesRead();
    chooseBulk(field, value);
    apply();
    await screen.findByTestId('tickets-bulk-question');
    confirm();
    await waitFor(() => expect(showToast).toHaveBeenCalled());
  };

  it('names the field that was changed', async () => {
    await change('type', 'problem');
    expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Type: 2 updated' });
    expect(screen.queryByTestId('tickets-bulk-bar')).toBeNull();
  });

  it('says in words why the server skipped tickets', async () => {
    answer = () => json({ data: { updated: 0, skipped: 5, failed: 0, total: 5, skippedReasons: { CATEGORY_WRONG_PARTNER: 1, CATEGORY_NOT_FOUND: 1, UNCHANGED: 1, TICKET_MERGED: 1, TICKET_PARTNER_UNRESOLVABLE: 1 } } });
    await change('category', 'cat-a');
    expect(showToast).toHaveBeenCalledWith({
      type: 'warning',
      message: 'Category: 0 updated, 5 skipped — 1 category belongs to another partner, 1 category not found, 1 had this value already, 1 merged into another ticket, 1 ticket partner unresolvable',
    });
  });

  it.each(['CATEGORY_NOT_FOUND', 'CATEGORY_WRONG_PARTNER'])('a category refused for all (%s) says what to do, and the selection stays', async (code) => {
    answer = () => json({ error: 'Category not found', code }, 400);
    await change('category', 'cat-a');
    expect(showToast.mock.calls).toEqual([[{ type: 'error', message: 'This category can no longer be used. No ticket was changed. Reload the page and choose another category.' }]]);
    expect(screen.getByTestId('tickets-bulk-bar')).toHaveTextContent('2 selected');
  });

  it('reads the rows, the counts and the open ticket again', async () => {
    let release!: () => void;
    answer = () => new Promise((r) => { release = () => r(json({ data: { updated: 1, skipped: 0, failed: 0, total: 1 } })); });
    render(<TicketsPage />);
    await tick(1);
    chooseBulk('priority', 'high');
    apply();
    confirm();
    fireEvent.click(screen.getByTestId('ticket-row-tk-1'));
    await screen.findByTestId('ticket-workbench-mock');
    const before = { rows: calls('/tickets?').length, stats: calls('/tickets/stats').length, pane: refreshToken! };
    await act(async () => { release(); });
    await waitFor(() => expect(calls('/tickets?')).toHaveLength(before.rows + 1));
    expect(calls('/tickets/stats')).toHaveLength(before.stats + 1);
    expect(refreshToken).toBe(before.pane + 1);
  });
});
