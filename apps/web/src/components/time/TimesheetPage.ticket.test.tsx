import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

// Moving the time of an entry to another ticket on the timesheet.
const denied = vi.hoisted(() => new Set<string>());
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ can: (r: string, a: string) => !denied.has(`${r}:${a}`) }),
}));
const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => {
  const state = { user: { id: 'u-me' }, tokens: null };
  return {
    fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
    registerOrgIdProvider: vi.fn(),
    useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel(state), { getState: () => state }),
  };
});
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (...a: unknown[]) => showToast(...a) }));
const refreshRunningTimer = vi.hoisted(() => vi.fn());
vi.mock('../../lib/timerActions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/timerActions')>()), refreshRunningTimer,
}));

import TimesheetPage from './TimesheetPage';
import { TIMER_CHANGED_EVENT } from '../../lib/timerActions';

const base = {
  id: 'te-1', startedAt: '2026-06-08T09:00:00.000Z', endedAt: '2026-06-08T10:00:00.000Z' as string | null, durationMinutes: 60, description: 'patching',
  isBillable: true, hourlyRate: '100.00', currencyCode: 'EUR', isApproved: false, billingStatus: 'not_billed', userName: 'Me',
  ticketId: 'tk-1' as string | null, ticketNumber: 'T-1' as string | null, ticketSubject: 'Wrong one' as string | null, orgName: 'Acme',
};
const HIT = { id: 'tk-2', internalNumber: 'T-2', subject: 'Right one', orgName: 'Globex', status: 'open' };
let entry: typeof base;
let answer: () => Response;
let holdSheet = false;
const sheetReads = () => fetchWithAuth.mock.calls.filter(([u]) => (u as string).startsWith('/time-entries/timesheet')).length;
/** A timer that was started or stopped elsewhere has the week read again. */
const readAgain = async () => {
  const before = sheetReads();
  act(() => { window.dispatchEvent(new CustomEvent(TIMER_CHANGED_EVENT)); });
  await waitFor(() => expect(sheetReads()).toBeGreaterThan(before));
  await act(async () => { await Promise.resolve(); });
};
const res = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const patches = () => fetchWithAuth.mock.calls.filter(([, i]) => i?.method === 'PATCH').map(([, i]) => JSON.parse(i.body));
const at = (name: string) => screen.getByTestId(`timesheet-edit-${name}`);
const save = () => fireEvent.click(at('save-te-1'));
const open = async () => {
  render(<TimesheetPage />);
  fireEvent.click(await screen.findByTestId('timesheet-edit-te-1'));
};
const choose = async () => {
  if (screen.queryByTestId('timesheet-edit-ticket-change')) fireEvent.click(at('ticket-change'));
  fireEvent.change(at('ticket-search'), { target: { value: 'right' } });
  fireEvent.click(await screen.findByTestId('timesheet-edit-ticket-result-tk-2'));
};

beforeEach(() => {
  denied.clear();
  holdSheet = false;
  entry = { ...base };
  answer = () => res({ data: { ...entry, ticketId: 'tk-2' } });
  window.location.hash = '#week=2026-06-08';
  showToast.mockReset();
  refreshRunningTimer.mockReset();
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') return answer();
    if (url === '/billing-profiles/work-types') return res({ workTypes: [] });
    if (url.startsWith('/tickets?')) return res({ data: [HIT], pagination: { total: 1 } });
    if (url.startsWith('/time-entries/timesheet')) {
      if (holdSheet) return new Promise<Response>(() => {});
      const days = Array.from({ length: 7 }, (_, i) => ({ date: `2026-06-${String(8 + i).padStart(2, '0')}`, totalMinutes: 0, billableMinutes: 0, entries: i === 0 ? [entry] : [] }));
      return res({ data: { weekStart: '2026-06-08', days, totals: { totalMinutes: 0, billableMinutes: 0, billableAmounts: [] } } });
    }
    return res({ data: [] });
  });
});

describe('the ticket of an entry', () => {
  it('is shown in the form, and sent only when another one is chosen', async () => {
    await open();
    expect(at('ticket-picked')).toHaveTextContent('T-1');
    expect(at('ticket-picked')).toHaveTextContent('Acme');
    save();
    await waitFor(() => expect(patches()).toEqual([{ description: 'patching' }]));
  });

  it('is changed for the chosen one; the price is then worked out again', async () => {
    await open();
    expect(at('outcome-te-1')).toBeInTheDocument();
    await choose();
    expect(at('ticket-picked')).toHaveTextContent('Globex');
    // The figures of the old ticket do not stand beside the new one.
    expect(at('ticket-recalculated')).toHaveTextContent('Billable and the rate are recalculated for this ticket when saved.');
    expect(screen.queryByTestId('timesheet-edit-outcome-te-1')).toBeNull();
    save();
    await waitFor(() => expect(patches()).toEqual([{ description: 'patching', ticketId: 'tk-2' }]));
    expect(refreshRunningTimer).not.toHaveBeenCalled();
  });

  it('an entry without a ticket can get one', async () => {
    entry = { ...base, ticketId: null, ticketNumber: null, ticketSubject: null };
    await open();
    await choose();
    save();
    await waitFor(() => expect(patches()).toEqual([{ description: 'patching', ticketId: 'tk-2' }]));
  });

  it('stays when none is chosen in its place, and the form says so', async () => {
    await open();
    fireEvent.click(at('ticket-change'));
    expect(at('ticket-stays')).toHaveTextContent('No other ticket is chosen: the time stays on T-1.');
    save();
    await waitFor(() => expect(patches()).toEqual([{ description: 'patching' }]));
  });

  it.each([['approved', { isApproved: true }], ['billed', { billingStatus: 'billed' }]])('cannot be changed on time that is %s', async (_name, change) => {
    entry = { ...base, ...change };
    await open();
    expect(screen.queryByTestId('timesheet-edit-ticket-picked')).toBeNull();
    expect(screen.queryByTestId('timesheet-edit-ticket-search')).toBeNull();
    save();
    await waitFor(() => expect(patches()).toEqual([{ description: 'patching' }]));
  });

  it.each(['tickets:read', 'time_entries:write'])('is not offered without %s', async (right) => {
    denied.add(right);
    await open();
    expect(screen.queryByTestId('timesheet-edit-ticket-picked')).toBeNull();
  });

  it('of a running timer: the header reads the timer again', async () => {
    entry = { ...base, endedAt: null };
    await open();
    await choose();
    save();
    await waitFor(() => expect(refreshRunningTimer).toHaveBeenCalledTimes(1));
  });

  it.each([
    ['CURRENCY_MISMATCH', 409, /billed in another currency/], ['TICKET_MERGED', 409, /merged into another one/],
    ['TICKET_WRONG_PARTNER', 400, /different partner/], ['TICKET_NOT_FOUND', 404, /no longer exists/],
    ['TICKET_ORG_DENIED', 404, /no longer exists/], ['WORK_TYPE_NOT_FOUND', 400, /work type is archived\. Choose another one/],
  ])('refused with %s: said in words, and the choice stays', async (code, status, words) => {
    answer = () => res({ error: 'raw words of the server', code }, status);
    await open();
    await choose();
    save();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringMatching(words) })));
    expect(at('ticket-picked')).toHaveTextContent('T-2');
  });

  it('the ticket another person moved the entry to meanwhile is not taken back', async () => {
    await open();
    fireEvent.change(at('description-te-1'), { target: { value: 'patched' } });
    entry = { ...entry, ticketId: 'tk-2', ticketNumber: 'T-2' };
    await readAgain();
    save();
    await waitFor(() => expect(patches()).toEqual([{ description: 'patched' }]));
  });

  it('once moved, Edit opens with the new ticket, also before the week is read again', async () => {
    await open();
    await choose();
    holdSheet = true;
    save();
    await waitFor(() => expect(screen.queryByTestId('timesheet-edit-save-te-1')).toBeNull());
    fireEvent.click(at('te-1'));
    expect(at('ticket-picked')).toHaveTextContent('T-2');
  });

  it('keeps the work type the form shows, which the new ticket would replace with its own', async () => {
    entry = { ...base, workTypeId: 'wt-1', workType: { id: 'wt-1', name: 'On-site' } } as typeof base;
    await open();
    await choose();
    save();
    await waitFor(() => expect(patches()).toEqual([{ description: 'patching', ticketId: 'tk-2', workTypeId: 'wt-1' }]));
  });

  it.each([
    ['invoiced', { billingStatus: 'billed' }, /has been invoiced/], ['approved', { isApproved: true }, /only be changed by an admin/],
  ])('%s while the form was open: nothing is sent, the choice stays and can be taken back', async (_name, change, words) => {
    await open();
    await choose();
    entry = { ...entry, ...change };
    await readAgain();
    save();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringMatching(words) })));
    expect(patches()).toEqual([]);
    fireEvent.click(at('ticket-change'));
    save();
    await waitFor(() => expect(patches()).toEqual([{ description: 'patching' }]));
  });

  it('a chosen ticket is asked about before it is lost', async () => {
    await open();
    await choose();
    fireEvent.click(screen.getByTestId('timesheet-next-week'));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });
});
