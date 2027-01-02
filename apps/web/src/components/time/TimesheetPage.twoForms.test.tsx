import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The change of an entry and the Log time form on one page: who is asked about
// what, and what a save of either one moves.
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

import TimesheetPage from './TimesheetPage';

const entry = {
  id: 'te-1', startedAt: '2026-06-08T09:00:00.000Z', endedAt: '2026-06-08T10:00:00.000Z', durationMinutes: 60, description: 'patching',
  isBillable: true, hourlyRate: '100.00', currencyCode: 'EUR', isApproved: false, ticketId: null, ticketNumber: null, ticketSubject: null,
  userId: 'u-me', userName: 'Me', billingStatus: 'not_billed', orgId: null, orgName: null,
};
const res = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const sheetFor = (weekStart: string) => ({
  weekStart,
  days: Array.from({ length: 7 }, (_, i) => {
    const date = new Date(Date.parse(`${weekStart}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10);
    return { date, totalMinutes: 0, billableMinutes: 0, entries: date === '2026-06-08' ? [entry, { ...entry, id: 'te-2', description: 'backup' }] : [] };
  }),
  totals: { totalMinutes: 0, billableMinutes: 0, billableAmounts: [] },
});
let answer: () => Promise<Response> | Response;
let logAnswer: () => Promise<Response> | Response;
const patches = () => fetchWithAuth.mock.calls.filter(([, i]) => i?.method === 'PATCH');

beforeEach(() => {
  window.history.replaceState(null, '', '/timesheet#week=2026-06-08');
  showToast.mockReset();
  answer = () => res({ data: { id: 'te-1' } });
  logAnswer = () => res({ data: { id: 'te-new', startedAt: '2026-05-20T10:00:00.000Z' } }, 201);
  fetchWithAuth.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') return answer();
    if (url === '/time-entries' && init?.method === 'POST') return logAnswer();
    if (url === '/billing-profiles/work-types') return res({ workTypes: [] });
    if (url.startsWith('/time-entries/timesheet')) return res({ data: sheetFor(new URLSearchParams(url.split('?')[1]).get('weekStart')!) });
    if (url.startsWith('/time-entries?')) return res({ data: [{ ...entry, id: 'te-9', startedAt: '2026-06-02T09:00:00.000Z', endedAt: '2026-06-02T10:00:00.000Z' }], total: 1, limit: 50, offset: 0 });
    if (url.startsWith('/users')) return res({ data: [{ id: 'u-1', name: 'Other', email: 'o@x' }] });
    if (url.startsWith('/tickets?')) return res({ data: [{ id: 'tk-7', internalNumber: 'T-2026-0007', subject: 'Printer down', orgName: 'Contoso' }] });
    return res({ data: {} });
  });
});

const press = (id: string): void => { fireEvent.click(screen.getByTestId(id)); };
const type = (id: string, value: string): void => { fireEvent.change(screen.getByTestId(id), { target: { value } }); };
const question = () => screen.queryByTestId('settings-discard-dialog');
const note = (id = 'te-1') => screen.queryByTestId(`timesheet-edit-description-${id}`);
const logNote = () => screen.queryByTestId('timesheet-log-description');
const toasts = () => showToast.mock.calls.map(([toast]) => toast.message as string);
const START = '#week=2026-06-08';

const open = async () => {
  render(<TimesheetPage />);
  await screen.findByTestId('timesheet-edit-te-1');
  await within(screen.getByTestId('timesheet-tech-select')).findByRole('option', { name: 'Other' });
};
const changeEntry = () => { press('timesheet-edit-te-1'); type('timesheet-edit-description-te-1', 'other words'); };
const typeLog = () => { press('timesheet-log-time'); type('timesheet-log-description', 'typed in Log time'); };
const saveLog = async () => {
  press('timesheet-log-time');
  type('timesheet-log-ticket-search', 'printer');
  fireEvent.click(await screen.findByTestId('timesheet-log-ticket-result-tk-7'));
  type('timesheet-log-minutes', '30');
  await act(async () => { press('timesheet-log-submit'); });
  await waitFor(() => expect(showToast.mock.calls.length > 0 || screen.queryByTestId('timesheet-log-not-known') !== null).toBe(true));
  await act(async () => {});
};
let settle!: (r: Response) => void;
const sendEntry = async () => {
  answer = () => new Promise<Response>((r) => { settle = r; });
  press('timesheet-edit-save-te-1');
  await waitFor(() => expect(patches()).toHaveLength(1));
};
const saved = () => act(async () => { settle(res({ data: { id: 'te-1' } })); });
const refused = () => act(async () => { settle(res({ error: 'no' }, 500)); });

const WAYS: [string, () => void | Promise<unknown>, string][] = [
  ['the week before', () => press('timesheet-prev-week'), 'week=2026-06-01'],
  ['the week after', () => press('timesheet-next-week'), 'week=2026-06-15'],
  ['another technician', () => type('timesheet-tech-select', 'u-1'), 'tech=u-1'],
  ['the address', () => act(async () => { window.location.hash = '#week=2026-06-01'; }), 'week=2026-06-01'],
  ['Open in week', async () => {
    press('timesheet-view-unapproved');
    fireEvent.click(await screen.findByTestId('unapproved-open-te-9'));
  }, 'week=2026-06-01'],
];
const FORMS: [string, () => void][] = [
  ['a changed entry', changeEntry],
  ['text in Log time', typeLog],
  ['both', () => { changeEntry(); typeLog(); }],
];

describe.each(FORMS)('%s, nothing being sent', (_form, fill) => {
  it.each(WAYS)('%s asks once, and Discard goes there without the text', async (_way, leave, address) => {
    await open();
    fill();
    await leave();
    await waitFor(() => expect(question()).toBeInTheDocument());
    expect(screen.getAllByTestId('settings-discard-dialog')).toHaveLength(1);
    press('settings-discard-confirm');
    await waitFor(() => expect(window.location.hash).toContain(address));
    await waitFor(() => expect(note()).toBeNull());
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(question()).toBeNull();
    expect(logNote()).toBeNull();
    expect(patches()).toHaveLength(0);
  });
});

describe('closing one of two forms', () => {
  it('Log time asks for its own text only, and the changed entry stays', async () => {
    await open();
    changeEntry();
    press('timesheet-log-time');
    press('timesheet-log-time');
    expect(question()).toBeNull();
    expect(logNote()).toBeNull();
    typeLog();
    press('timesheet-log-time');
    expect(question()).toBeInTheDocument();
    press('settings-discard-confirm');
    await waitFor(() => expect(logNote()).toBeNull());
    expect(note()).toHaveValue('other words');
  });

  it('Edit on an entry asks nothing about Log time, which stays', async () => {
    await open();
    typeLog();
    press('timesheet-edit-te-1');
    expect(question()).toBeNull();
    expect(note()).toHaveValue('patching');
    expect(logNote()).toHaveValue('typed in Log time');
  });
});

describe('the change of an entry is being sent, with text in Log time', () => {
  it('the text in Log time is asked about once; the move waits for the answer and is made after it', async () => {
    await open();
    changeEntry();
    typeLog();
    await sendEntry();
    press('timesheet-prev-week');
    expect(question()).toBeInTheDocument();
    press('settings-discard-confirm');
    expect(window.location.hash).toBe(START);
    expect(screen.getByTestId('timesheet-move-waiting')).toHaveTextContent('Saving');
    await saved();
    await screen.findByTestId('timesheet-day-2026-06-01');
    expect(question()).toBeNull();
    expect(logNote()).toBeNull();
  });

  it('refused: both forms stay with their text', async () => {
    await open();
    changeEntry();
    typeLog();
    await sendEntry();
    press('timesheet-prev-week');
    press('settings-discard-confirm');
    await refused();
    expect(window.location.hash).toBe(START);
    expect(note()).toHaveValue('other words');
    expect(logNote()).toHaveValue('typed in Log time');
  });

  it('the answer comes while the question stands: saved, Discard goes there', async () => {
    await open();
    changeEntry();
    typeLog();
    await sendEntry();
    press('timesheet-prev-week');
    await saved();
    press('settings-discard-confirm');
    await screen.findByTestId('timesheet-day-2026-06-01');
    expect(screen.getByTestId('timesheet-move-waiting')).toBeEmptyDOMElement();
  });

  it('the answer comes while the question stands: refused, the form stays with its text', async () => {
    await open();
    changeEntry();
    typeLog();
    await sendEntry();
    press('timesheet-prev-week');
    await refused();
    press('settings-discard-confirm');
    await act(async () => {});
    expect(window.location.hash).toBe(START);
    expect(note()).toHaveValue('other words');
    expect(screen.getByTestId('timesheet-move-waiting')).toBeEmptyDOMElement();
  });

  it('text typed in Log time while a move waits is asked about before the move', async () => {
    await open();
    changeEntry();
    await sendEntry();
    press('timesheet-prev-week');
    expect(question()).toBeNull();
    typeLog();
    await saved();
    expect(question()).toBeInTheDocument();
    expect(window.location.hash).toBe(START);
    expect(logNote()).toHaveValue('typed in Log time');
    press('settings-discard-confirm');
    await screen.findByTestId('timesheet-day-2026-06-01');
  });

  it('Edit on another entry waits too and leaves Log time alone', async () => {
    await open();
    changeEntry();
    typeLog();
    await sendEntry();
    press('timesheet-edit-te-2');
    expect(question()).toBeNull();
    await saved();
    await waitFor(() => expect(note('te-2')).toBeInTheDocument());
    expect(question()).toBeNull();
    expect(logNote()).toHaveValue('typed in Log time');
  });
});

describe('Log time is saved', () => {
  it('while another entry is being changed than the one being sent: nothing moves and nothing is asked', async () => {
    await open();
    changeEntry();
    await sendEntry();
    press('timesheet-edit-cancel-te-1');
    press('timesheet-edit-te-2');
    type('timesheet-edit-description-te-2', 'something new');
    await saveLog();
    await saved();
    expect(question()).toBeNull();
    expect(window.location.hash).toBe(START);
    expect(note('te-2')).toHaveValue('something new');
  });

  it('while an entry is being changed: its week stays, and the message says where the new one is', async () => {
    await open();
    changeEntry();
    await saveLog();
    expect(question()).toBeNull();
    expect(window.location.hash).toBe(START);
    expect(note()).toHaveValue('other words');
    expect(toasts()).toEqual([expect.stringMatching(/^Time logged\. It is under .*20.*, in the week of .*18/)]);
  });

  it('while the change of an entry is being sent: its week is shown after the answer', async () => {
    await open();
    changeEntry();
    await sendEntry();
    await saveLog();
    expect(question()).toBeNull();
    expect(window.location.hash).toBe(START);
    await saved();
    expect(await screen.findByTestId('timesheet-day-2026-05-20')).toHaveAttribute('data-just-logged', 'true');
    expect(question()).toBeNull();
  });

  it('while the change of an entry is being sent, which is then refused: the form stays', async () => {
    await open();
    changeEntry();
    await sendEntry();
    await saveLog();
    await refused();
    expect(window.location.hash).toBe(START);
    expect(note()).toHaveValue('other words');
    expect(question()).toBeNull();
  });

  it('with nothing else open: the sheet shows its week and day, with the usual message', async () => {
    await open();
    await saveLog();
    expect(await screen.findByTestId('timesheet-day-2026-05-20')).toHaveAttribute('data-just-logged', 'true');
    expect(window.location.hash).toBe('#week=2026-05-18');
    expect(question()).toBeNull();
    expect(toasts()).toEqual(['Time logged']);
  });

  it('no answer, nothing else open: the sheet goes there, and the form keeps its text', async () => {
    logAnswer = () => { throw new TypeError('Failed to fetch'); };
    await open();
    await saveLog();
    expect(question()).toBeNull();
    expect(screen.getByTestId('timesheet-log-minutes')).toHaveValue(30);
    expect(window.location.hash).not.toBe(START);
  });
});
