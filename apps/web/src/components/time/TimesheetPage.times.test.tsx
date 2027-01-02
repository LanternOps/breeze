import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

// Correcting the start and end of a time entry on the timesheet.
let canWriteTime = true;
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ can: (_r: string, action: string) => (action === 'write' ? canWriteTime : true) }),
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

import TimesheetPage from './TimesheetPage';
import { stopTimerAction } from '../../lib/timerActions';

const base = {
  id: 'te-1', startedAt: '2026-06-08T09:00:41.250Z', endedAt: '2026-06-08T17:30:12.900Z', durationMinutes: 509, description: 'patching',
  isBillable: true, hourlyRate: '100.00', currencyCode: 'EUR', isApproved: false, ticketId: null, ticketNumber: null, ticketSubject: null,
  userName: 'Me', billingStatus: 'not_billed',
};
type Entry = Omit<typeof base, 'endedAt'> & { endedAt: string | null };
let entries: Entry[];
let answer: (body: Record<string, unknown>) => Promise<Response> | Response;
const res = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;

const sheetFor = (weekStart: string) => {
  const days = Array.from({ length: 7 }, (_, i) => {
    const date = new Date(Date.parse(`${weekStart}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10);
    return { date, totalMinutes: 0, billableMinutes: 0, entries: entries.filter((e) => new Date(e.startedAt).toISOString().slice(0, 10) === date) };
  });
  return { weekStart, days, totals: { totalMinutes: 0, billableMinutes: 0, billableAmounts: [] } };
};
const patches = () => fetchWithAuth.mock.calls.filter(([, i]) => i?.method === 'PATCH').map(([, i]) => JSON.parse(i.body));
const reads = () => fetchWithAuth.mock.calls.filter(([u]) => (u as string).startsWith('/time-entries/timesheet')).length;
const field = (name: string, id = 'te-1') => screen.getByTestId(`timesheet-edit-${name}-${id}`);
const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
const save = () => fireEvent.click(field('save'));
const open = async (id = 'te-1') => {
  const page = render(<TimesheetPage />);
  fireEvent.click(await screen.findByTestId(`timesheet-edit-${id}`));
  return page;
};

const zoneBefore = process.env.TZ;
beforeEach(() => {
  process.env.TZ = 'UTC';
  canWriteTime = true;
  entries = [base, { ...base, id: 'te-2', startedAt: '2026-06-09T09:00:00.000Z', endedAt: '2026-06-09T10:00:00.000Z' }];
  answer = (body) => {
    entries = entries.map((e) => (e.id === 'te-1' ? { ...e, ...body } as Entry : e));
    return res({ data: entries[0] });
  };
  window.location.hash = '#week=2026-06-08';
  showToast.mockReset();
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') return answer(JSON.parse(init.body as string));
    if (url === '/billing-profiles/work-types') return res({ workTypes: [] });
    if (url.startsWith('/time-entries/timesheet')) return res({ data: sheetFor(new URLSearchParams(url.split('?')[1]).get('weekStart')!) });
    if (url.startsWith('/users')) return res({ data: [{ id: 'u-1', name: 'Other', email: 'o@x' }] });
    return res({ data: {} });
  });
});
afterEach(() => { if (zoneBefore === undefined) delete process.env.TZ; else process.env.TZ = zoneBefore; });

describe('which entries offer start and end', () => {
  it('the person\'s own finished entry, with its day and time', async () => {
    await open();
    expect(field('start-day')).toHaveValue('2026-06-08');
    expect(field('start-time')).toHaveValue('09:00');
    expect(field('end-day')).toHaveValue('2026-06-08');
    expect(field('end-time')).toHaveValue('17:30');
    expect(field('start-day')).toHaveAccessibleName('Start day');
    expect(field('end-time')).toHaveAccessibleName('End time');
  });

  it.each([
    ['approved', { isApproved: true }], ['billed', { billingStatus: 'billed' }], ['running', { endedAt: null }],
  ])('not one that is %s', async (_name, change) => {
    entries = [{ ...base, ...change }];
    await open();
    expect(field('description')).toBeInTheDocument();
    expect(screen.queryByTestId('timesheet-edit-start-day-te-1')).toBeNull();
    save();
    await waitFor(() => expect(patches()).toEqual([{ description: 'patching' }]));
  });

  it('also when a link names the person themselves', async () => {
    window.location.hash = '#week=2026-06-08&tech=u-me';
    await open();
    expect(field('start-day')).toBeInTheDocument();
  });

  it('not one of somebody else', async () => {
    window.location.hash = '#week=2026-06-08&tech=u-1';
    await open();
    expect(screen.queryByTestId('timesheet-edit-start-day-te-1')).toBeNull();
  });

  it('not without the right to write time', async () => {
    canWriteTime = false;
    await open();
    expect(screen.queryByTestId('timesheet-edit-start-day-te-1')).toBeNull();
  });
});

describe('what is sent', () => {
  it('no time when none was changed, also when one was changed and put back', async () => {
    await open();
    type('end-time', '10:00');
    type('end-time', '17:30');
    save();
    await waitFor(() => expect(patches()).toEqual([{ description: 'patching' }]));
  });

  it('a changed end, and the start without its hidden seconds: the duration is the one between the two times shown (#15546)', async () => {
    await open();
    expect(field('duration')).toHaveTextContent('8h 29m');
    type('end-time', '10:31');
    expect(field('duration')).toHaveTextContent('1h 31m');
    save();
    await waitFor(() => expect(patches()).toEqual([{ description: 'patching', startedAt: '2026-06-08T09:00:00.000Z', endedAt: '2026-06-08T10:31:00.000Z' }]));
  });

  it('nothing while a field is empty: the form says so beside it', async () => {
    await open();
    type('start-time', '');
    save();
    expect(field('start-problem')).toHaveTextContent('Enter a day and a time.');
    expect(field('start-time')).toHaveAttribute('aria-invalid', 'true');
    expect(field('start-time')).toHaveAttribute('aria-describedby', field('start-problem').id);
    expect(field('start-time')).toHaveFocus();
    expect(patches()).toEqual([]);
  });

  it('times are on the person\'s own clock: 18:00 in Denver is typed as 18:00', async () => {
    process.env.TZ = 'America/Denver';
    entries = [{ ...base, startedAt: '2026-06-08T15:00:00.000Z', endedAt: '2026-06-09T03:00:00.000Z' }];
    await open();
    expect(field('start-time')).toHaveValue('09:00');
    expect(field('end-day')).toHaveValue('2026-06-08');
    expect(field('end-time')).toHaveValue('21:00');
    expect(screen.queryByText(/UTC/)).toBeNull();
    type('end-time', '18:00');
    expect(field('duration')).toHaveTextContent('9h');
    save();
    await waitFor(() => expect(patches()).toEqual([{ description: 'patching', endedAt: '2026-06-09T00:00:00.000Z' }]));
  });

  it('only the description of an entry in the hour that comes twice: no time is sent', async () => {
    process.env.TZ = 'America/Denver';
    window.location.hash = '#week=2026-10-26';
    entries = [{ ...base, startedAt: '2026-11-01T08:15:20.500Z', endedAt: '2026-11-01T08:45:10.000Z' }];
    await open();
    type('description', 'other');
    save();
    await waitFor(() => expect(patches()).toEqual([{ description: 'other' }]));
  });
});

describe('the day the timesheet lists the entry under', () => {
  it('west of UTC in the evening: said beside the start, and in the message after the save', async () => {
    process.env.TZ = 'America/Denver';
    await open();
    // 03:00 in Denver is the same day in UTC.
    expect(screen.queryByTestId('timesheet-edit-listed-day-te-1')).toBeNull();
    type('start-day', '2026-06-09');
    type('start-time', '20:00');
    type('end-day', '2026-06-09');
    type('end-time', '21:00');
    expect(field('listed-day')).toHaveTextContent('The timesheet lists this entry under Jun 10, 2026.');
    expect(field('start-day')).toHaveAttribute('aria-describedby', field('listed-day').id);
    save();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Entry updated. The timesheet lists it under Wed, Jun 10.' }));
    expect(patches()).toEqual([{ description: 'patching', startedAt: '2026-06-10T02:00:00.000Z', endedAt: '2026-06-10T03:00:00.000Z' }]);
  });

  it('east of UTC in the morning: the day before; in another week the message names both', async () => {
    process.env.TZ = 'Pacific/Auckland';
    await open();
    // Monday morning in Auckland is Sunday in UTC, the last day of the week before.
    type('start-day', '2026-06-08');
    type('start-time', '08:00');
    type('end-day', '2026-06-08');
    type('end-time', '09:00');
    expect(field('listed-day')).toHaveTextContent('The timesheet lists this entry under Jun 7, 2026.');
    save();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Entry updated. It is now under Sun, Jun 7, in the week of June 1, 2026.' }));
  });
});

describe('refusals', () => {
  it.each([
    ['end', { 'end-time': '09:00' }, 'The end must be after the start.'],
    ['start', { 'start-day': '2126-06-08' }, 'The start cannot be in the future.'],
    ['end', { 'end-day': '2026-06-10' }, 'A time entry can be 24 hours at most.'],
    ['start', { 'start-day': '1999-06-08' }, "The start cannot be before 2000. Check the year."],
  ])('of the form stand beside the %s, once the field is left, and nothing is sent', async (side, changes, words) => {
    await open();
    for (const [name, value] of Object.entries(changes)) type(name, value);
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.blur(field(Object.keys(changes)[0]!));
    expect(field(`${side}-problem`)).toHaveTextContent(words);
    save();
    expect(patches()).toEqual([]);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('of the form for an entry longer than 24 hours that would grow stands beside the end', async () => {
    entries = [{ ...base, startedAt: '2026-06-08T09:00:00.000Z', endedAt: '2026-06-10T09:00:00.000Z' }];
    await open();
    type('end-day', '2026-06-11');
    fireEvent.blur(field('end-day'));
    expect(field('end-problem')).toHaveTextContent("This entry is longer than 24 hours. Its times can only be changed to make it shorter.");
    save();
    expect(patches()).toEqual([]);
  });

  it('an end in the future is refused in the words of Log time; one that was not changed never is', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-08T12:00:00Z') });
    try {
      await open();
      // The entry ends at 17:30, later than now.
      type('start-time', '10:00');
      fireEvent.blur(field('start-time'));
      fireEvent.blur(field('end-time'));
      expect(screen.queryByRole('alert')).toBeNull();
      type('end-time', '12:01');
      fireEvent.blur(field('end-time'));
      expect(field('end-problem')).toHaveTextContent('The entry would end in the future.');
      save();
      expect(patches()).toEqual([]);
      type('end-time', '12:00');
      save();
      await waitFor(() => expect(patches()).toEqual([{ description: 'patching', startedAt: '2026-06-08T10:00:00.000Z', endedAt: '2026-06-08T12:00:00.000Z' }]));
    } finally {
      vi.useRealTimers();
    }
  });

  it('an entry that was approved while its form was open: new times are not sent, and the form says why', async () => {
    await open();
    type('end-time', '10:31');
    entries = [{ ...base, isApproved: true }];
    const before = reads();
    act(() => { window.dispatchEvent(new CustomEvent('breeze:timer-changed')); });
    await waitFor(() => expect(reads()).toBe(before + 1));
    await act(async () => { await new Promise((r) => { setTimeout(r, 0); }); });
    save();
    expect(await screen.findByTestId('timesheet-edit-times-problem-te-1')).toHaveTextContent('Approved entries can only be changed by an admin.');
    expect(field('end-time')).toHaveValue('10:31');
    expect(patches()).toEqual([]);
    // With the time put back, no time is sent, and the rest is saved as before.
    type('end-time', '17:30');
    expect(screen.queryByTestId('timesheet-edit-times-problem-te-1')).toBeNull();
    save();
    await waitFor(() => expect(patches()).toEqual([{ description: 'patching' }]));
  });

  it('a time that the clock change skips is refused beside its field, not moved', async () => {
    process.env.TZ = 'America/Denver';
    window.location.hash = '#week=2026-03-02';
    entries = [{ ...base, startedAt: '2026-03-08T08:30:00.000Z', endedAt: '2026-03-08T10:00:00.000Z' }];
    await open();
    type('end-time', '02:30');
    fireEvent.blur(field('end-time'));
    expect(field('end-problem')).toHaveTextContent('This time does not exist on that day, because the clocks go forward. Enter another time.');
    save();
    expect(field('end-time')).toHaveValue('02:30');
    expect(field('end-time')).toHaveFocus();
    expect(patches()).toEqual([]);
  });

  it('moving both days: nothing is said about the end before the person gets to it', async () => {
    await open();
    type('start-day', '2026-06-10');
    fireEvent.blur(field('start-day'));
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.blur(field('end-day'));
    expect(field('end-problem')).toHaveTextContent('The end must be after the start.');
  });

  it('pressing Save or Cancel does not leave the field first, which would move the buttons', async () => {
    await open();
    expect(fireEvent.mouseDown(field('save'))).toBe(false);
    expect(fireEvent.mouseDown(field('cancel'))).toBe(false);
  });

  it('an entry that was invoiced while its form was open: the times are not dropped in silence', async () => {
    await open();
    type('end-time', '10:31');
    entries = [{ ...base, billingStatus: 'billed' }];
    answer = () => res({ error: 'x', code: 'ENTRY_BILLED' }, 409);
    const before = reads();
    act(() => { window.dispatchEvent(new CustomEvent('breeze:timer-changed')); });
    await waitFor(() => expect(reads()).toBe(before + 1));
    await waitFor(() => expect(field('rate')).toBeDisabled());
    expect(field('end-time')).toHaveValue('10:31');
    save();
    expect(await screen.findByTestId('timesheet-edit-times-problem-te-1')).toHaveTextContent('has been invoiced');
    expect(patches()).toEqual([{ description: 'patching', startedAt: '2026-06-08T09:00:00.000Z', endedAt: '2026-06-08T10:31:00.000Z' }]);
    expect(showToast).not.toHaveBeenCalled();
  });

  it.each([
    [{ error: 'startedAt cannot be in the future', code: 'TIME_ENTRY_START_IN_FUTURE' }, 'start-problem', 'The start cannot be in the future.'],
    [{ error: 'endedAt must be after startedAt', code: 'INVALID_RANGE' }, 'end-problem', 'The end must be after the start.'],
    [{ error: 'x', code: 'TIME_ENTRY_START_TOO_EARLY' }, 'start-problem', "The start cannot be before 2000. Check the year."],
    [{ error: 'x', code: 'TIME_ENTRY_TOO_LONG' }, 'end-problem', 'A time entry can be 24 hours at most.'],
    [{ error: 'x', code: 'TIME_ENTRY_ONLY_SHORTER' }, 'end-problem', "This entry is longer than 24 hours. Its times can only be changed to make it shorter."],
    [{ error: 'x', code: 'APPROVED_IMMUTABLE' }, 'times-problem', 'Approved entries can only be changed by an admin.'],
    [{ error: 'x', code: 'ENTRY_BILLED' }, 'times-problem', 'This entry has been invoiced. Only its description can still be changed.'],
    [{ error: 'x', code: 'ENTRY_DRAWN_BY_BLOCK' }, 'times-problem', 'This entry was taken from a block of prepaid hours. Only its description can still be changed.'],
  ])('of the server stand in the same place, and what was typed stays (%o)', async (body, place, words) => {
    answer = () => res(body, 400);
    await open();
    type('end-time', '10:31');
    type('description', 'typed');
    save();
    expect(await screen.findByTestId(`timesheet-edit-${place}-te-1`)).toHaveTextContent(words);
    expect(field('end-time')).toHaveValue('10:31');
    expect(field('description')).toHaveValue('typed');
    expect(showToast).not.toHaveBeenCalled();
    type('end-time', '10:32');
    expect(screen.queryByTestId(`timesheet-edit-${place}-te-1`)).toBeNull();
  });

  it('a refusal that comes after the form was closed is still said', async () => {
    let settle!: (r: Response) => void;
    answer = () => new Promise((r) => { settle = r; });
    await open();
    type('end-time', '10:31');
    save();
    await waitFor(() => expect(patches()).toHaveLength(1));
    fireEvent.click(field('cancel'));
    await act(async () => { settle(res({ error: 'x', code: 'INVALID_RANGE' }, 400)); });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'The end must be after the start.' }));
  });

  it('a refusal that comes after the page was left is still said', async () => {
    let settle!: (r: Response) => void;
    answer = () => new Promise((r) => { settle = r; });
    const page = await open();
    type('end-time', '10:31');
    save();
    await waitFor(() => expect(patches()).toHaveLength(1));
    page.unmount();
    await act(async () => { settle(res({ error: 'x', code: 'INVALID_RANGE' }, 400)); });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'The end must be after the start.' }));
  });

  it('a refusal of an earlier press does not land in a form that was opened anew', async () => {
    let settle!: (r: Response) => void;
    answer = () => new Promise((r) => { settle = r; });
    await open();
    type('end-time', '10:31');
    save();
    await waitFor(() => expect(patches()).toHaveLength(1));
    // Nothing can be typed that the answer would throw away.
    expect(field('end-time')).toBeDisabled();
    expect(field('description')).toBeDisabled();
    fireEvent.click(field('cancel'));
    fireEvent.click(screen.getByTestId('timesheet-edit-te-1'));
    await act(async () => { settle(res({ error: 'x', code: 'INVALID_RANGE' }, 400)); });
    expect(screen.queryByTestId('timesheet-edit-end-problem-te-1')).toBeNull();
    expect(field('end-time')).toBeEnabled();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('no answer: a time that was sent is sent again, also when it is put back', async () => {
    answer = (body) => {
      entries = entries.map((e) => (e.id === 'te-1' ? { ...e, ...body } as Entry : e));
      throw new TypeError('Failed to fetch');
    };
    await open();
    type('end-time', '10:31');
    save();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' })));
    await waitFor(() => expect(field('save')).toBeEnabled());
    type('end-time', '17:30');
    save();
    await waitFor(() => expect(patches()).toHaveLength(2));
    expect(patches()[1]).toEqual({ description: 'patching', startedAt: base.startedAt, endedAt: base.endedAt });
  });

  it('no answer after a move to another week: the message says where to look, in place of the row that is gone', async () => {
    answer = (body) => {
      entries = entries.map((e) => (e.id === 'te-1' ? { ...e, ...body } as Entry : e));
      throw new TypeError('Failed to fetch');
    };
    await open();
    type('start-day', '2026-06-03');
    type('end-day', '2026-06-03');
    save();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      type: 'warning',
      message: 'No answer came back, so it is not known whether this was saved. If it was, the entry is now under Wed, Jun 3, in the week of June 1, 2026. Look there before you try again.',
    }));
    await waitFor(() => expect(screen.queryByTestId('timesheet-entry-te-1')).toBeNull());
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it('no answer while the person is on the entry\'s new week: that week is read again', async () => {
    let settle!: () => void;
    answer = (body) => new Promise((_r, reject) => {
      settle = () => {
        entries = entries.map((e) => (e.id === 'te-1' ? { ...e, ...body } as Entry : e));
        reject(new TypeError('Failed to fetch'));
      };
    });
    await open();
    type('start-day', '2026-06-03');
    type('end-day', '2026-06-03');
    save();
    await waitFor(() => expect(patches()).toHaveLength(1));
    // By the address: the arrows wait for the answer.
    await goToNewWeek();
    await act(async () => { settle(); });
    expect(await screen.findByTestId('timesheet-entry-te-1')).toBeInTheDocument();
  });

  it('a refusal while no time was changed is said as before', async () => {
    answer = () => res({ error: 'x', code: 'APPROVED_IMMUTABLE' }, 403);
    await open();
    save();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
  });
});

describe('after the save of an entry that was approved meanwhile, by a person who may change it', () => {
  // The page has not read the approval; the server took the change and says that it removed it.
  beforeEach(() => {
    const plain = answer;
    answer = async (body) => {
      const { data } = await (await plain(body)).json();
      return res({ data: { ...data, isApproved: false, approvalReset: true } });
    };
  });
  const REMOVED = 'Its approval was removed, so it has to be approved again.';

  it('says that the approval was removed', async () => {
    await open();
    type('end-time', '10:31');
    save();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: `Entry updated. ${REMOVED}` }));
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it('also when only the description was changed', async () => {
    await open();
    type('description', 'other');
    save();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: `Entry updated. ${REMOVED}` }));
  });

  it('also when the entry went to another week, after the place it went to', async () => {
    await open();
    type('start-day', '2026-06-03');
    type('end-day', '2026-06-03');
    save();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      type: 'success', message: `Entry updated. It is now under Wed, Jun 3, in the week of June 1, 2026. ${REMOVED}`,
    }));
  });
});

describe('after a save that leaves the time waiting for the customer', () => {
  const HELD = "It waits for the customer's approval before it can be invoiced.";
  let approvalReset: true | undefined;
  beforeEach(() => {
    approvalReset = undefined;
    const plain = answer;
    answer = async (body) => {
      const { data } = await (await plain(body)).json();
      return res({ data: { ...data, approvalReset, approvalHold: { requestId: 'rq-1', trigger: 'hours' } } });
    };
  });

  it('says so', async () => {
    await open();
    type('end-time', '19:30');
    save();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: `Entry updated. ${HELD}` }));
  });

  it('after the week that the entry went to and an approval that was removed', async () => {
    approvalReset = true;
    await open();
    type('start-day', '2026-06-03');
    type('end-day', '2026-06-03');
    save();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({
      type: 'success',
      message: `Entry updated. It is now under Wed, Jun 3, in the week of June 1, 2026. Its approval was removed, so it has to be approved again. ${HELD}`,
    }));
  });
});

const goToNewWeek = async () => {
  await act(async () => { window.location.hash = '#week=2026-06-01'; });
  fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
  await screen.findByTestId('timesheet-day-2026-06-03');
};

describe('after the save', () => {
  it('a new day of the same week: the entry stands there, with the usual message', async () => {
    await open();
    type('start-day', '2026-06-10');
    type('end-day', '2026-06-10');
    save();
    await waitFor(() => expect(screen.getByTestId('timesheet-day-2026-06-10')).toContainElement(screen.getByTestId('timesheet-entry-te-1')));
    expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Entry updated' });
  });

  it('another week: the message says where the entry went, and the week on screen stays', async () => {
    await open();
    type('start-day', '2026-06-03');
    type('end-day', '2026-06-03');
    save();
    await waitFor(() => expect(screen.queryByTestId('timesheet-entry-te-1')).toBeNull());
    expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Entry updated. It is now under Wed, Jun 3, in the week of June 1, 2026.' });
    expect(window.location.hash).toBe('#week=2026-06-08');
  });

  it('the person is on the entry\'s new week when the answer comes: that week is read again', async () => {
    let settle!: () => void;
    answer = (body) => new Promise((r) => {
      settle = () => {
        entries = entries.map((e) => (e.id === 'te-1' ? { ...e, ...body } as Entry : e));
        r(res({ data: entries[0] }));
      };
    });
    await open();
    type('start-day', '2026-06-03');
    type('end-day', '2026-06-03');
    save();
    await waitFor(() => expect(patches()).toHaveLength(1));
    // By the address: the arrows wait for the answer.
    await goToNewWeek();
    await act(async () => { settle(); });
    expect(await screen.findByTestId('timesheet-entry-te-1')).toBeInTheDocument();
    expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Entry updated' });
  });

  it('Edit pressed before the sheet is read again opens with the saved times', async () => {
    await open();
    type('end-time', '10:31');
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') return answer(JSON.parse(init.body as string));
      if (url.startsWith('/time-entries/timesheet')) return res({}, 503);
      return res({ data: {} });
    });
    save();
    fireEvent.click(await screen.findByTestId('timesheet-edit-te-1'));
    expect(field('end-time')).toHaveValue('10:31');
  });

  it('ticks on other rows stay; the changed row is not ticked', async () => {
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-select-te-1'));
    fireEvent.click(screen.getByTestId('timesheet-select-te-2'));
    fireEvent.click(screen.getByTestId('timesheet-edit-te-1'));
    type('end-time', '10:31');
    const before = reads();
    save();
    expect(await screen.findByTestId('timesheet-select-te-1')).not.toBeChecked();
    await waitFor(() => expect(reads()).toBe(before + 1));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('timesheet-select-te-2')).toBeChecked();
    expect(screen.getByTestId('timesheet-select-te-1')).not.toBeChecked();
  });

  it('a tick on an entry that has gone meanwhile goes with it', async () => {
    render(<TimesheetPage />);
    fireEvent.click(await screen.findByTestId('timesheet-select-te-2'));
    fireEvent.click(screen.getByTestId('timesheet-edit-te-1'));
    entries = [base];
    save();
    await waitFor(() => expect(screen.queryByTestId('timesheet-entry-te-2')).toBeNull());
    expect(screen.queryByTestId('timesheet-bulk-bar')).toBeNull();
  });
});

describe('a link to one entry', () => {
  it('shows its week, marks the entry and puts the focus there, once', async () => {
    window.location.hash = '#week=2026-06-08&entry=te-1';
    render(<TimesheetPage />);
    const row = await screen.findByTestId('timesheet-entry-te-1');
    await waitFor(() => expect(row).toHaveFocus());
    expect(row).toHaveAttribute('data-linked', 'true');
    // A later read of the sheet does not take the focus again.
    screen.getByTestId('timesheet-edit-te-2').focus();
    const before = reads();
    act(() => { window.dispatchEvent(new CustomEvent('breeze:timer-changed')); });
    await waitFor(() => expect(reads()).toBe(before + 1));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('timesheet-edit-te-2')).toHaveFocus();
    fireEvent.click(screen.getByTestId('timesheet-next-week'));
    fireEvent.click(await screen.findByTestId('timesheet-prev-week'));
    expect(await screen.findByTestId('timesheet-entry-te-1')).not.toHaveAttribute('data-linked');
  });

  it('of the message for a long timer, from another person\'s sheet and another week: the person\'s own entry', async () => {
    // The real navigateTo: on this page it changes the hash only.
    window.history.replaceState(null, '', '/timesheet#week=2026-05-25&tech=u-1');
    const through = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => (url === '/time-entries/stop' ? res({ data: base }) : through(url, init)));
    render(<TimesheetPage />);
    await screen.findByTestId('timesheet-day-2026-05-25');
    await act(async () => { await stopTimerAction(); });
    const toast = showToast.mock.calls.map(([x]) => x).find((x) => x.action);
    await act(async () => { toast.action.onClick(); });
    const row = await screen.findByTestId('timesheet-entry-te-1');
    await waitFor(() => expect(row).toHaveFocus());
    expect(row).toHaveAttribute('data-linked', 'true');
    expect(window.location.hash).toBe('#week=2026-06-08&entry=te-1');
    // Their own sheet: the last read names nobody else, and the entry can be corrected.
    const last = fetchWithAuth.mock.calls.map(([u]) => u as string).filter((u) => u.startsWith('/time-entries/timesheet')).at(-1);
    expect(last).toBe('/time-entries/timesheet?weekStart=2026-06-08');
    fireEvent.click(screen.getByTestId('timesheet-edit-te-1'));
    expect(field('end-time')).toHaveValue('17:30');
  });

  it('says so when the entry is not in that week', async () => {
    window.location.hash = '#week=2026-06-08&entry=te-gone';
    render(<TimesheetPage />);
    expect(await screen.findByTestId('timesheet-link-missing')).toHaveTextContent('The entry of this link is not in this week.');
    expect(screen.getByTestId('timesheet-entry-te-1')).toBeInTheDocument();
  });

  it('says nothing when the entry was there and the person moved it', async () => {
    window.location.hash = '#week=2026-06-08&entry=te-1';
    await open();
    type('start-day', '2026-06-03');
    type('end-day', '2026-06-03');
    save();
    await waitFor(() => expect(screen.queryByTestId('timesheet-entry-te-1')).toBeNull());
    expect(screen.queryByTestId('timesheet-link-missing')).toBeNull();
  });
});
