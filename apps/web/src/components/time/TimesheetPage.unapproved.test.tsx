import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../../lib/i18n';

let canApprove = true;
let canReadOrgs = true;
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: (r: string) => (r === '*' ? canApprove : r === 'organizations' ? canReadOrgs : true) }) }));
const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => {
  const state = { user: { id: 'u-me' }, tokens: { accessToken: `h.${btoa(JSON.stringify({ scope: 'partner', orgId: null, partnerId: 'p-1' }))}.s` } };
  return {
    registerOrgIdProvider: vi.fn(),
    fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
    useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel(state), { getState: () => state, subscribe: () => () => {} }),
  };
});
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (...a: unknown[]) => showToast(...a) }));

import TimesheetPage from './TimesheetPage';

const entry = (n: number, over: object = {}) => ({
  id: `te-${n}`, startedAt: '2026-06-10T09:00:00Z', endedAt: '2026-06-10T10:30:00Z', durationMinutes: 90, description: `work ${n}`,
  isBillable: true, hourlyRate: '100.00', currencyCode: 'EUR', isApproved: false, billingStatus: 'not_billed', userId: 'u-1', userName: 'Sam',
  ticketId: 'tk-1', ticketNumber: 'T-42', ticketSubject: 'Printer', orgId: 'org-1', orgName: 'Contoso', ...over,
});
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const page = (data: unknown[], total = data.length) => json({ data, total, limit: 50, offset: 0 });
let list: (url: URL) => Response | Promise<Response>;
/** The read of the chosen entries just before they are approved. */
let recheck: (url: URL) => Response | Promise<Response>;
const listUrls = () => fetchWithAuth.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('/time-entries?') && !u.includes('from='));
const lastQuery = () => Object.fromEntries(new URL(listUrls().at(-1)!, 'http://x').searchParams);
const approvals = () => fetchWithAuth.mock.calls.filter(([u]) => u === '/time-entries/bulk-approve').map(([, init]) => JSON.parse(init.body));

beforeEach(() => {
  canApprove = true;
  canReadOrgs = true;
  showToast.mockReset();
  window.history.replaceState(null, '', '/timesheet#view=unapproved');
  list = () => page([entry(1), entry(2, { userId: 'u-me', userName: 'Me' })]);
  recheck = () => page([entry(1), entry(2, { userId: 'u-me', userName: 'Me' })]);
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string) => {
    if (url.startsWith('/time-entries?') && url.includes('from=')) return recheck(new URL(url, 'http://x'));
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

  it.each([[true, '/organizations/org-1'], [false, null]])('the organization is a link only for a person who may read it: %s', async (may, href) => {
    canReadOrgs = may;
    render(<TimesheetPage />);
    const row = await screen.findByTestId('unapproved-entry-te-1');
    expect(row).toHaveTextContent('Contoso');
    expect(within(row).queryByRole('link', { name: 'Contoso' })?.getAttribute('href') ?? null).toBe(href);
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
    expect(screen.getByTestId('timesheet-week')).not.toHaveClass('hidden');
  });

  it('narrows to one technician, on the server and in the address', async () => {
    render(<TimesheetPage />);
    await within(await screen.findByTestId('unapproved-technician')).findByRole('option', { name: 'Sam' });
    expect(screen.getByTestId('unapproved-technician')).toHaveDisplayValue('All technicians');
    fireEvent.change(screen.getByTestId('unapproved-technician'), { target: { value: 'u-1' } });
    await waitFor(() => expect(lastQuery().userId).toBe('u-1'));
    expect(window.location.hash).toBe('#view=unapproved&unapproved.tech=u-1');
  });

  it('a person who may not approve sees their own, without boxes or a choice of technician', async () => {
    canApprove = false;
    window.history.replaceState(null, '', '/timesheet#view=unapproved&unapproved.tech=u-1');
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

  it('one tick for all shows the mixed state, and Shift ticks a range', async () => {
    list = recheck = () => page([1, 2, 3, 4].map((n) => entry(n)));
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('unapproved-select-te-1'));
    const all = screen.getByTestId('unapproved-select-all') as HTMLInputElement;
    expect(all.indeterminate).toBe(true);
    fireEvent.click(screen.getByTestId('unapproved-select-te-3'), { shiftKey: true });
    expect(screen.getByTestId('unapproved-bulk')).toHaveTextContent('3 selected');
    fireEvent.click(all);
    expect(all).toBeChecked();
    fireEvent.click(screen.getByTestId('unapproved-select-te-2'));
    fireEvent.click(screen.getByTestId('unapproved-bulk-action-approve'));
    await waitFor(() => expect(approvals()).toEqual([{ ids: ['te-1', 'te-3', 'te-4'], approve: true }]));
  });

  it('a tick is named as on the week', async () => {
    render(<TimesheetPage />);
    expect(await screen.findByTestId('unapproved-select-te-1')).toHaveAccessibleName('Select T-42, work 1, 1h 30m');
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

  it('approves only what is still as it was read, and names what was left out', async () => {
    list = () => page([entry(1), entry(2), entry(3)]);
    recheck = () => page([entry(1, { durationMinutes: 480 }), entry(3)]);
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('unapproved-select-all'));
    fireEvent.click(screen.getByTestId('unapproved-bulk-action-approve'));
    await waitFor(() => expect(approvals()).toEqual([{ ids: ['te-3'], approve: true }]));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'warning',
      message: '2 entries were left out, because they were changed, approved or deleted meanwhile: T-42, work 1, 1h 30m; T-42, work 2, 1h 30m',
    })));
    const asked = fetchWithAuth.mock.calls.find(([u]) => String(u).includes('from='))!;
    expect(Object.fromEntries(new URL(asked[0], 'http://x').searchParams)).toEqual({
      approved: 'false', from: '2026-06-10T09:00:00.000Z', to: '2026-06-10T09:00:00.001Z', userId: 'u-1', limit: '200', offset: '0',
    });
    expect(asked[1]).toMatchObject({ skipOrgIdInjection: true });
  });

  it('sends nothing when every chosen entry changed, or when they could not be read again', async () => {
    recheck = () => page([]);
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('unapproved-select-te-1'));
    fireEvent.click(screen.getByTestId('unapproved-bulk-action-approve'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('T-42, work 1, 1h 30m') })));
    await waitFor(() => expect(screen.getByTestId('unapproved-select-te-1')).not.toBeChecked());
    recheck = () => json({}, 500);
    fireEvent.click(screen.getByTestId('unapproved-select-te-1'));
    fireEvent.click(screen.getByTestId('unapproved-bulk-action-approve'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'The chosen entries could not be read again, so nothing was approved. Retry.' }));
    expect(screen.getByTestId('unapproved-select-te-1')).toBeChecked();
    expect(approvals()).toEqual([]);
  });

  it('reads on when more entries lie between the chosen ones than one answer holds', async () => {
    recheck = (url) => (url.searchParams.get('offset') === '0' ? page([entry(8), entry(1)], 3) : page([entry(2, { userId: 'u-me', userName: 'Me' })], 3));
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('unapproved-select-all'));
    fireEvent.click(screen.getByTestId('unapproved-bulk-action-approve'));
    await waitFor(() => expect(approvals()).toEqual([{ ids: ['te-1', 'te-2'], approve: true }]));
  });

  it('a tick goes when a new read shows another content for its entry', async () => {
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('unapproved-select-all'));
    list = () => page([entry(1, { durationMinutes: 480 }), entry(2, { userId: 'u-me', userName: 'Me' })]);
    act(() => { window.dispatchEvent(new CustomEvent('breeze:timer-changed')); });
    await waitFor(() => expect(screen.getByTestId('unapproved-entry-te-1')).toHaveTextContent('8h'));
    expect(screen.getByTestId('unapproved-select-te-1')).not.toBeChecked();
    expect(screen.getByTestId('unapproved-select-te-2')).toBeChecked();
  });

  it('while another page is read, no row of the former one is there to be approved', async () => {
    let release!: () => void;
    list = () => page([entry(1)], 51);
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('unapproved-select-te-1'));
    list = () => new Promise((resolve) => { release = () => resolve(page([entry(51)], 51)); });
    fireEvent.click(screen.getByTestId('unapproved-pager-next'));
    await waitFor(() => expect(release).toBeDefined());
    expect(screen.queryByTestId('unapproved-entry-te-1')).toBeNull();
    expect(screen.queryByTestId('unapproved-bulk')).toBeNull();
    expect(screen.queryByTestId('unapproved-select-all')).toBeNull();
    expect(await screen.findByTestId('unapproved-loading')).toBeInTheDocument();
    expect(screen.getByTestId('unapproved-pager-next')).toBeInTheDocument();
    await act(async () => { release(); });
    expect(screen.getByTestId('unapproved-entry-te-51')).toBeInTheDocument();
  });

  it('going back to a page or a technician brings no old tick back', async () => {
    list = (url) => page([entry(url.searchParams.get('offset') === '50' ? 51 : 1)], 51);
    render(<TimesheetPage />);
    await within(await screen.findByTestId('unapproved-technician')).findByRole('option', { name: 'Sam' });
    fireEvent.click(await screen.findByTestId('unapproved-select-te-1'));
    fireEvent.click(screen.getByTestId('unapproved-pager-next'));
    await screen.findByTestId('unapproved-entry-te-51');
    fireEvent.click(screen.getByTestId('unapproved-pager-prev'));
    expect(await screen.findByTestId('unapproved-select-te-1')).not.toBeChecked();
    fireEvent.click(screen.getByTestId('unapproved-select-te-1'));
    for (const value of ['u-1', '']) fireEvent.change(screen.getByTestId('unapproved-technician'), { target: { value } });
    expect(await screen.findByTestId('unapproved-select-te-1')).not.toBeChecked();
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

  it('covers every organization, as the week does, whichever is chosen in the header', async () => {
    render(<TimesheetPage />);
    await screen.findByTestId('unapproved-entry-te-1');
    const [, options] = fetchWithAuth.mock.calls.find(([u]) => String(u).startsWith('/time-entries?'))!;
    expect(options).toMatchObject({ skipOrgIdInjection: true });
  });

  it('the late answer for another technician is dropped, and the former rows leave at once', async () => {
    let release!: () => void;
    render(<TimesheetPage />);
    await within(await screen.findByTestId('unapproved-technician')).findByRole('option', { name: 'Sam' });
    await screen.findByTestId('unapproved-entry-te-1');
    list = () => new Promise((resolve) => { release = () => resolve(page([entry(7)])); });
    fireEvent.change(screen.getByTestId('unapproved-technician'), { target: { value: 'u-1' } });
    expect(screen.queryByTestId('unapproved-entry-te-1')).toBeNull();
    await waitFor(() => expect(release).toBeDefined());
    const late = release;
    list = () => page([entry(9)]);
    fireEvent.change(screen.getByTestId('unapproved-technician'), { target: { value: 'u-me' } });
    await screen.findByTestId('unapproved-entry-te-9');
    await act(async () => { late(); });
    expect(screen.queryByTestId('unapproved-entry-te-7')).toBeNull();
  });

  it('names the technician of the address also when the technicians cannot be read, and can be widened', async () => {
    const answer = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string, init: unknown) => (url === '/users' ? json({}, 500) : answer(url, init)));
    window.history.replaceState(null, '', '/timesheet#view=unapproved&unapproved.tech=u-1');
    render(<TimesheetPage />);
    await screen.findByTestId('unapproved-entry-te-1');
    expect(screen.getByTestId('unapproved-technician')).toHaveDisplayValue('Sam');
    fireEvent.change(screen.getByTestId('unapproved-technician'), { target: { value: '' } });
    await waitFor(() => expect(lastQuery()).not.toHaveProperty('userId'));
  });

  describe('with an entry of the week being edited', () => {
    const typeOnWeek = async (listedId = 'te-1') => {
      window.history.replaceState(null, '', '/timesheet#week=2026-06-08');
      const day = (d: number, entries: unknown[]) => ({ date: `2026-06-${String(d).padStart(2, '0')}`, totalMinutes: 0, billableMinutes: 0, entries });
      const answer = fetchWithAuth.getMockImplementation()!;
      fetchWithAuth.mockImplementation(async (url: string, init: unknown) => {
        if (!url.startsWith('/time-entries/timesheet')) return answer(url, init);
        const weekStart = new URL(url, 'http://x').searchParams.get('weekStart');
        return json({ data: { weekStart, days: weekStart === '2026-06-08' ? [day(8, []), day(9, []), day(10, [entry(1)])] : [], totals: { totalMinutes: 90, billableMinutes: 90, billableAmounts: [] } } });
      });
      render(<TimesheetPage />);
      fireEvent.click(await screen.findByTestId('timesheet-edit-te-1'));
      fireEvent.change(screen.getByTestId('timesheet-edit-description-te-1'), { target: { value: 'a long note' } });
      fireEvent.click(screen.getByTestId('timesheet-view-unapproved'));
      await screen.findByTestId(`unapproved-entry-${listedId}`);
    };
    const sheetReads = () => fetchWithAuth.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('/time-entries/timesheet'));

    it('a look at this list keeps what is being typed on the week', async () => {
      await typeOnWeek();
      expect(screen.getByTestId('timesheet-week')).toHaveClass('hidden');
      const before = sheetReads().length;
      fireEvent.click(screen.getByTestId('timesheet-view-week'));
      // Read again: an entry may have been approved meanwhile.
      await waitFor(() => expect(sheetReads()).toHaveLength(before + 1));
      expect(screen.getByTestId('timesheet-week')).not.toHaveClass('hidden');
      expect(screen.getByTestId('timesheet-edit-description-te-1')).toHaveValue('a long note');
    });

    it('a technician chosen here leaves the week, its technician and the draft as they were', async () => {
      await typeOnWeek();
      await within(screen.getByTestId('unapproved-technician')).findByRole('option', { name: 'Sam' });
      fireEvent.change(screen.getByTestId('unapproved-technician'), { target: { value: 'u-1' } });
      await waitFor(() => expect(lastQuery().userId).toBe('u-1'));
      fireEvent.click(screen.getByTestId('timesheet-view-week'));
      expect(await screen.findByTestId('timesheet-edit-description-te-1')).toHaveValue('a long note');
      expect(screen.getByTestId('timesheet-tech-select')).toHaveValue('');
      await waitFor(() => expect(sheetReads().at(-1)).toBe('/time-entries/timesheet?weekStart=2026-06-08'));
      // And the choice made here is there on the way back.
      fireEvent.click(screen.getByTestId('timesheet-view-unapproved'));
      expect(await screen.findByTestId('unapproved-technician')).toHaveValue('u-1');
    });

    it('Open in week asks before the draft goes, and Keep editing keeps it', async () => {
      list = () => page([entry(5, { startedAt: '2026-06-16T09:00:00Z' })]);
      await typeOnWeek('te-5');
      fireEvent.click(screen.getByTestId('unapproved-open-te-5'));
      const dialog = await screen.findByRole('dialog');
      expect(sheetReads().some((u) => u.includes('2026-06-15'))).toBe(false);
      fireEvent.click(within(dialog).getAllByRole('button')[0]!);
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      fireEvent.click(screen.getByTestId('timesheet-view-week'));
      expect(await screen.findByTestId('timesheet-edit-description-te-1')).toHaveValue('a long note');
    });
  });

  it('a refusal for the week that comes late leaves the address of this list alone', async () => {
    window.history.replaceState(null, '', '/timesheet#week=2026-06-08&tech=u-1');
    let refuse!: () => void;
    const answer = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string, init: unknown) => (url.includes('userId=u-1') && url.startsWith('/time-entries/timesheet')
      ? new Promise((resolve) => { refuse = () => resolve(json({}, 403)); }) : answer(url, init)));
    render(<TimesheetPage />);
    await waitFor(() => expect(refuse).toBeDefined());
    fireEvent.click(screen.getByTestId('timesheet-view-unapproved'));
    await screen.findByTestId('unapproved-entry-te-1');
    const address = window.location.hash;
    await act(async () => { refuse(); });
    expect(window.location.hash).toBe(address);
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
