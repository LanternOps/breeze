import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// A correction that is being typed is not thrown away by the page's own buttons.
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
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
vi.mock('../tickets/TicketQuickTimeEntry', () => ({
  default: ({ onLogged }: { onLogged: (logged: { startedAt: string }, stillOpen: boolean) => void }) => (
    <button type="button" data-testid="log-in-may" onClick={() => onLogged({ startedAt: '2026-05-20T09:00:00Z' }, true)}>log</button>
  ),
}));

import TimesheetPage from './TimesheetPage';

const base = {
  startedAt: '2026-06-08T09:00:00.000Z', endedAt: '2026-06-08T10:00:00.000Z', durationMinutes: 60, description: 'patching',
  isBillable: true, hourlyRate: '100.00', currencyCode: 'EUR', isApproved: false, ticketId: null, ticketNumber: null, ticketSubject: null,
  userName: 'Me', billingStatus: 'not_billed',
};
const res = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const sheetFor = (weekStart: string) => ({
  weekStart,
  days: Array.from({ length: 7 }, (_, i) => {
    const date = new Date(Date.parse(`${weekStart}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10);
    return { date, totalMinutes: 0, billableMinutes: 0, entries: date === '2026-06-08' ? [{ ...base, id: 'te-1' }, { ...base, id: 'te-2', description: 'backup' }] : [] };
  }),
  totals: { totalMinutes: 0, billableMinutes: 0, billableAmounts: [] },
});
let answer: () => Promise<Response> | Response;
const patches = () => fetchWithAuth.mock.calls.filter(([, i]) => i?.method === 'PATCH');

beforeEach(() => {
  window.location.hash = '#week=2026-06-08';
  showToast.mockReset();
  answer = () => res({ data: { id: 'te-1' } });
  fetchWithAuth.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') return answer();
    if (url === '/billing-profiles/work-types') return res({ workTypes: [] });
    if (url.startsWith('/time-entries/timesheet')) return res({ data: sheetFor(new URLSearchParams(url.split('?')[1]).get('weekStart')!) });
    if (url.startsWith('/users')) return res({ data: [{ id: 'u-1', name: 'Other', email: 'o@x' }] });
    return res({ data: {} });
  });
});

const note = (id = 'te-1') => screen.queryByTestId(`timesheet-edit-description-${id}`);
const correct = async (text = 'patched the server') => {
  render(<TimesheetPage />);
  fireEvent.click(await screen.findByTestId('timesheet-edit-te-1'));
  fireEvent.change(note()!, { target: { value: text } });
  await screen.findByTestId('timesheet-tech-select');
};
const question = () => screen.queryByTestId('settings-discard-dialog');
const press = (id: string) => () => fireEvent.click(screen.getByTestId(id));
const shownWeek = () => screen.getByTestId('timesheet-week-label').textContent;

describe('a correction that is not saved', () => {
  it.each([
    ['the arrow to the week before', press('timesheet-prev-week'), '#week=2026-06-01'],
    ['the arrow to the week after', press('timesheet-next-week'), '#week=2026-06-15'],
    ['This week', press('timesheet-this-week'), null],
    ['another technician', () => fireEvent.change(screen.getByTestId('timesheet-tech-select'), { target: { value: 'u-1' } }), '#week=2026-06-08&tech=u-1'],
  ])('%s asks first: Cancel keeps the text, Discard goes there', async (_name, leave, address) => {
    await correct();
    leave();
    expect(question()).toBeInTheDocument();
    expect(window.location.hash).toBe('#week=2026-06-08');
    fireEvent.click(screen.getAllByRole('button', { name: 'Cancel' }).at(-1)!);
    await waitFor(() => expect(question()).toBeNull());
    expect(note()).toHaveValue('patched the server');
    expect(screen.getByTestId('timesheet-tech-select')).toHaveValue('');

    leave();
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await waitFor(() => expect(note()).toBeNull());
    if (address) expect(window.location.hash).toBe(address);
    else expect(window.location.hash).not.toBe('#week=2026-06-08');
    expect(question()).toBeNull();
    expect(patches()).toHaveLength(0);
  });

  it('Edit on another entry asks first', async () => {
    await correct();
    press('timesheet-edit-te-2')();
    expect(question()).toBeInTheDocument();
    expect(note()).toHaveValue('patched the server');
    press('settings-discard-confirm')();
    expect(await screen.findByTestId('timesheet-edit-description-te-2')).toHaveValue('backup');
    expect(note()).toBeNull();
  });

  it('time logged in another week asks before the page goes there', async () => {
    await correct();
    press('timesheet-log-time')();
    press('log-in-may')();
    expect(question()).toBeInTheDocument();
    expect(note()).toHaveValue('patched the server');
    press('settings-discard-confirm')();
    expect(await screen.findByTestId('timesheet-day-2026-05-20')).toHaveAttribute('data-just-logged', 'true');
  });

  it('nothing typed, or put back: no question', async () => {
    await correct();
    fireEvent.change(note()!, { target: { value: 'patching' } });
    press('timesheet-prev-week')();
    expect(question()).toBeNull();
    expect(window.location.hash).toBe('#week=2026-06-01');
  });

  it('This week on this week changes nothing, so it does not ask', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-10T12:00:00Z') });
    try {
      await correct();
      press('timesheet-this-week')();
      expect(question()).toBeNull();
      expect(note()).toHaveValue('patched the server');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a correction that is being sent', () => {
  let settle!: (r: Response) => void;
  const send = async () => {
    answer = () => new Promise<Response>((r) => { settle = r; });
    await correct();
    press('timesheet-edit-save-te-1')();
    await waitFor(() => expect(patches()).toHaveLength(1));
  };

  it('the week changes once it is saved; it is sent once and nothing is asked', async () => {
    await send();
    press('timesheet-prev-week')();
    expect(question()).toBeNull();
    expect(note()).toHaveValue('patched the server');
    expect(screen.getByTestId('timesheet-move-waiting')).toHaveTextContent('Saving');
    await act(async () => { settle(res({ data: { id: 'te-1' } })); });
    expect(await screen.findByTestId('timesheet-day-2026-06-01')).toBeInTheDocument();
    expect(window.location.hash).toBe('#week=2026-06-01');
    expect(question()).toBeNull();
    expect(screen.getByTestId('timesheet-move-waiting')).toBeEmptyDOMElement();
    expect(patches()).toHaveLength(1);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('refused: the page stays on the week, with the text in its form', async () => {
    await send();
    const before = shownWeek();
    press('timesheet-next-week')();
    await act(async () => { settle(res({ error: 'no' }, 500)); });
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    expect(note()).toHaveValue('patched the server');
    expect(shownWeek()).toBe(before);
    expect(window.location.hash).toBe('#week=2026-06-08');
    expect(screen.getByTestId('timesheet-move-waiting')).toBeEmptyDOMElement();
    // And the next press asks, as for any text that is not saved.
    press('timesheet-next-week')();
    expect(question()).toBeInTheDocument();
  });

  it.each([
    ['Edit on another entry', () => press('timesheet-edit-te-2')(), () => expect(note('te-2')).toBeInTheDocument()],
    ['another technician', () => fireEvent.change(screen.getByTestId('timesheet-tech-select'), { target: { value: 'u-1' } }), () => expect(window.location.hash).toContain('u-1')],
  ])('%s waits for the answer too', async (_name, leave, arrived) => {
    await send();
    await act(async () => { leave(); });
    expect(question()).toBeNull();
    expect(note()).toHaveValue('patched the server');
    await act(async () => { settle(res({ data: { id: 'te-1' } })); });
    await waitFor(arrived);
    expect(question()).toBeNull();
    expect(patches()).toHaveLength(1);
  });

  it('text that was typed in another form meanwhile is asked about before the week changes', async () => {
    await send();
    press('timesheet-prev-week')();
    press('timesheet-edit-cancel-te-1')();
    press('timesheet-edit-te-2')();
    fireEvent.change(note('te-2')!, { target: { value: 'something new' } });
    await act(async () => { settle(res({ data: { id: 'te-1' } })); });
    expect(question()).toBeInTheDocument();
    expect(note('te-2')).toHaveValue('something new');
    expect(window.location.hash).toBe('#week=2026-06-08');
  });

  it('the answer comes after the person went to the other view: the address there stays', async () => {
    await send();
    press('timesheet-prev-week')();
    press('timesheet-view-unapproved')();
    await waitFor(() => expect(window.location.hash).toContain('view=unapproved'));
    const address = window.location.hash;
    await act(async () => { settle(res({ data: { id: 'te-1' } })); });
    expect(window.location.hash).toBe(address);
  });

  it.each([
    ['the other view', async () => {
      press('timesheet-view-unapproved')();
      await waitFor(() => expect(screen.getByTestId('timesheet-week')).toHaveClass('hidden'));
      press('timesheet-view-week')();
      await waitFor(() => expect(screen.getByTestId('timesheet-week')).not.toHaveClass('hidden'));
    }],
    ['another week, by the address', async () => {
      // The form goes first, so that the address is free to change.
      press('timesheet-edit-cancel-te-1')();
      await act(async () => { window.location.hash = '#week=2026-06-15'; });
      await screen.findByTestId('timesheet-day-2026-06-15');
      await act(async () => { window.location.hash = '#week=2026-06-08'; });
      await screen.findByTestId('timesheet-day-2026-06-08');
    }],
  ])('a move that waits is dropped once the person went to %s, also when they come back', async (_name, thereAndBack) => {
    await send();
    press('timesheet-prev-week')();
    await thereAndBack();
    expect(screen.getByTestId('timesheet-move-waiting')).toBeEmptyDOMElement();
    if (note()) press('timesheet-edit-cancel-te-1')();
    fireEvent.click(await screen.findByTestId('timesheet-edit-te-2'));
    await act(async () => { settle(res({ data: { id: 'te-1' } })); });
    await act(async () => {});
    expect(window.location.hash).toContain('week=2026-06-08');
    expect(screen.getByTestId('timesheet-day-2026-06-08')).toBeInTheDocument();
    expect(note('te-2')).toBeInTheDocument();
    expect(question()).toBeNull();
  });
});
