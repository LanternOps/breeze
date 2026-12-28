import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../../lib/i18n';

let canApprove = true;
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: (r: string) => (r === '*' ? canApprove : true) }) }));
const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => {
  const state = { user: { id: 'u-me' }, tokens: null };
  return {
    registerOrgIdProvider: vi.fn(),
    fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
    useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel(state), { getState: () => state, subscribe: () => () => {} }),
  };
});
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (...a: unknown[]) => showToast(...a) }));

import { useOrgStore } from '../../stores/orgStore';
import TimesheetPage from './TimesheetPage';

const entry = (n: number, over: object = {}) => ({
  id: `te-${n}`, startedAt: '2026-06-10T09:00:00Z', endedAt: '2026-06-10T10:30:00Z', durationMinutes: 90, description: `work ${n}`,
  isBillable: true, hourlyRate: '100.00', currencyCode: 'EUR', isApproved: false, billingStatus: 'not_billed', userId: 'u-1', userName: 'Sam',
  ticketId: 'tk-1', ticketNumber: 'T-42', ticketSubject: 'Printer', orgId: 'org-1', orgName: 'Contoso', ...over,
});
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const page = (data: unknown[], total = data.length) => json({ data, total, limit: 50, offset: 0 });
let list: (url: URL) => Response | Promise<Response>;
const listUrls = () => fetchWithAuth.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('/time-entries?'));
const lastQuery = () => Object.fromEntries(new URL(listUrls().at(-1)!, 'http://x').searchParams);
const approvals = () => fetchWithAuth.mock.calls.filter(([u]) => u === '/time-entries/bulk-approve').map(([, init]) => JSON.parse(init.body));

beforeEach(() => {
  canApprove = true;
  showToast.mockReset();
  window.history.replaceState(null, '', '/timesheet#view=unapproved');
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizationsLoaded: true, error: null } as never);
  list = () => page([entry(1), entry(2, { userId: 'u-me', userName: 'Me' })]);
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string) => {
    if (url.startsWith('/time-entries?')) return list(new URL(url, 'http://x'));
    if (url === '/time-entries/bulk-approve') return json({ data: { updated: 1, skipped: 0, skippedReasons: {}, total: 1 } });
    if (url === '/users') return json({ data: [{ id: 'u-1', name: 'Sam', email: 's@example.com' }, { id: 'u-me', name: 'Me', email: 'm@example.com' }] });
    return json({ data: null });
  });
});

describe('the entries that are not approved yet', () => {
  it('lists those of every technician, with who, when, what and how long', async () => {
    render(<TimesheetPage />);
    const row = await screen.findByTestId('unapproved-entry-te-1');
    for (const text of ['Sam', '10', '2026', 'T-42 Printer', 'Contoso', 'work 1', '1h 30m']) expect(row).toHaveTextContent(text);
    expect(lastQuery()).toEqual({ approved: 'false', running: 'false', limit: '50', offset: '0' });
    expect(screen.getByTestId('unapproved-count')).toHaveTextContent('2');
  });

  it('is a tab of the timesheet, and the week comes back as it was', async () => {
    window.history.replaceState(null, '', '/timesheet#week=2026-06-08');
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-view-unapproved'));
    await screen.findByTestId('unapproved-entry-te-1');
    expect(window.location.hash).toBe('#week=2026-06-08&view=unapproved');
    fireEvent.click(screen.getByTestId('timesheet-view-week'));
    expect(await screen.findByTestId('timesheet-week-label')).toHaveTextContent('June 8, 2026');
    expect(screen.queryByTestId('unapproved-entries')).toBeNull();
  });

  it('narrows to one technician, on the server and in the address', async () => {
    render(<TimesheetPage />);
    await screen.findByRole('option', { name: 'Sam' });
    expect(screen.getByTestId('unapproved-technician')).toHaveDisplayValue('All technicians');
    fireEvent.change(screen.getByTestId('unapproved-technician'), { target: { value: 'u-1' } });
    await waitFor(() => expect(lastQuery().userId).toBe('u-1'));
    expect(window.location.hash).toBe('#view=unapproved&tech=u-1');
  });

  it('a person who may not approve sees their own, without boxes or a choice of technician', async () => {
    canApprove = false;
    window.history.replaceState(null, '', '/timesheet#view=unapproved&tech=u-1');
    render(<TimesheetPage />);
    await screen.findByTestId('unapproved-entry-te-1');
    expect(lastQuery()).not.toHaveProperty('userId');
    expect(screen.queryByTestId('unapproved-technician')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByTestId('unapproved-note')).toHaveTextContent('your own');
  });

  it('approves the ticked entries and reads the list again', async () => {
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('unapproved-select-te-1'));
    list = () => page([entry(2)]);
    fireEvent.click(screen.getByTestId('unapproved-bulk-action-approve'));
    await waitFor(() => expect(screen.queryByTestId('unapproved-entry-te-1')).toBeNull());
    expect(approvals()).toEqual([{ ids: ['te-1'], approve: true }]);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: '1 approved' }));
    expect(screen.queryByTestId('unapproved-bulk')).toBeNull();
  });

  it('two quick presses send one request, and a refusal keeps the ticks', async () => {
    const answer = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string, init: unknown) => (url === '/time-entries/bulk-approve' ? json({ error: 'no', code: 'ADMIN_REQUIRED' }, 403) : answer(url, init)));
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('unapproved-select-all'));
    act(() => { const b = screen.getByTestId('unapproved-bulk-action-approve'); b.click(); b.click(); });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Approving timesheets requires an admin role.' })));
    expect(approvals()).toEqual([{ ids: ['te-1', 'te-2'], approve: true }]);
    expect(screen.getByTestId('unapproved-select-te-1')).toBeChecked();
  });

  it('a ticked entry of another page is not approved unseen', async () => {
    list = (url) => page([entry(url.searchParams.get('offset') === '50' ? 51 : 1)], 51);
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('unapproved-select-te-1'));
    fireEvent.click(screen.getByTestId('unapproved-pager-next'));
    await screen.findByTestId('unapproved-entry-te-51');
    expect(window.location.hash).toBe('#view=unapproved&page=2');
    expect(screen.queryByTestId('unapproved-bulk')).toBeNull();
  });

  it('goes to the last page when approving emptied the one shown', async () => {
    window.history.replaceState(null, '', '/timesheet#view=unapproved&page=2');
    list = (url) => page(url.searchParams.get('offset') === '50' ? [] : [entry(1)], 50);
    render(<TimesheetPage />);
    await screen.findByTestId('unapproved-entry-te-1');
    expect(window.location.hash).toBe('#view=unapproved');
  });

  it('an entry opens in its own week, on its technician\'s sheet, marked', async () => {
    list = () => page([entry(1, { startedAt: '2026-06-14T23:30:00Z' })]);
    render(<TimesheetPage />);
    const link = within(await screen.findByTestId('unapproved-entry-te-1')).getByTestId('unapproved-open-te-1');
    expect(link).toHaveAttribute('href', '#week=2026-06-08&tech=u-1&entry=te-1');
    fireEvent.click(link);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/time-entries/timesheet?weekStart=2026-06-08&userId=u-1'));
  });

  it('after a switch of the organization nothing of the former stays, and its late answer is dropped', async () => {
    let release!: () => void;
    useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false } as never);
    list = () => page([entry(1)]);
    render(<TimesheetPage />);
    await screen.findByTestId('unapproved-entry-te-1');
    list = () => new Promise((resolve) => { release = () => resolve(page([entry(7)])); });
    act(() => useOrgStore.setState({ currentOrgId: 'org-2' } as never));
    expect(screen.queryByTestId('unapproved-entry-te-1')).toBeNull();
    const late = release;
    list = () => page([entry(9)]);
    act(() => useOrgStore.setState({ currentOrgId: 'org-3' } as never));
    await screen.findByTestId('unapproved-entry-te-9');
    await act(async () => { late(); });
    expect(screen.queryByTestId('unapproved-entry-te-7')).toBeNull();
  });

  it('says when nothing waits, when it could not be read, and when it is refused', async () => {
    list = () => page([]);
    const first = render(<TimesheetPage />);
    expect(await screen.findByTestId('unapproved-empty')).toBeInTheDocument();
    first.unmount();
    list = () => json({}, 500);
    const second = render(<TimesheetPage />);
    expect(await screen.findByTestId('unapproved-error')).toBeInTheDocument();
    list = () => page([entry(1)]);
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    await screen.findByTestId('unapproved-entry-te-1');
    second.unmount();
    list = () => json({}, 403);
    render(<TimesheetPage />);
    expect(await screen.findByTestId('unapproved-error')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
  });
});
