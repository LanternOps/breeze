import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel({ tokens: null, user: { id: 'u-1' } }), { getState: () => ({ tokens: null }) }),
}));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (...a: unknown[]) => showToast(...a) }));

import TicketQuickTimeEntry from './TicketQuickTimeEntry';
import { UnsavedFormsContext } from '../settings/unsavedForms';
import { resetWorkTypeCache } from '../shared/WorkTypeSelect';
import { localDayOf, timesheetDayOf } from '../time/timeEntryDay';
import { BILLING_CHANGED_EVENT } from '../../lib/timerActions';
import { secondLook } from '../../lib/outcomeCheck';

// The second look comes at once here; its wait has its own test (lib/outcomeCheck.test.ts).
secondLook.afterMs = 0;

const P = 'ticket-billing-quick-add';
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const defaults = { isBillable: true, hourlyRate: '100.00', currencyCode: 'EUR' } as never;
let post: (init: RequestInit) => Promise<Response>;
const posts = () => fetchWithAuth.mock.calls.filter(([u, i]) => u === '/time-entries' && i?.method === 'POST');
const sent = (n = 0) => JSON.parse(posts()[n]![1].body as string) as { ticketId: string; startedAt: string; endedAt: string };
const type = (field: string, value: string) => fireEvent.change(screen.getByTestId(`${P}-${field}`), { target: { value } });
const value = (field: string) => (screen.getByTestId(`${P}-${field}`) as HTMLInputElement).value;
const save = () => fireEvent.click(screen.getByTestId(`${P}-submit`));
const daysAgo = (n: number) => { const d = new Date(); return localDayOf(new Date(d.getFullYear(), d.getMonth(), d.getDate() - n, 12)); };

let searchAnswer: (url: string) => Promise<Response>;
const hit = (n: number, over = {}) => ({ id: `tk-${n}`, internalNumber: `T-2026-000${n}`, subject: 'Printer', orgName: 'Contoso', status: 'open', ...over });
const problem = (part: string) => screen.queryByTestId(`${P}-${part}-problem`)?.textContent ?? null;

beforeEach(() => {
  searchAnswer = async () => json({ data: [
    { id: 'tk-7', internalNumber: 'T-2026-0007', subject: 'Printer down', orgName: 'Contoso' },
    { id: 'tk-8', internalNumber: 'T-2026-0008', subject: 'Printer jam', orgName: 'Fabrikam' },
  ] });
  resetWorkTypeCache();
  showToast.mockReset();
  fetchWithAuth.mockReset();
  post = async (init) => json({ data: { id: 'te-1', startedAt: JSON.parse(init.body as string).startedAt } }, 201);
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/billing-profiles/work-types') return json({ workTypes: [] });
    if (init?.method === 'POST') return post(init);
    if (url.startsWith('/tickets?')) return searchAnswer(url);
    if (url === '/tickets/tk-7/billing-summary') return json({ data: { defaults: { isBillable: true, hourlyRate: '70.00', currencyCode: 'USD' } } });
    return json({ data: {} });
  });
});

describe('Log time: the day (F1)', () => {
  it('offers today and nothing later', () => {
    render(<TicketQuickTimeEntry ticketId="tk-1" defaults={defaults} onLogged={vi.fn()} />);
    expect(value('day')).toBe(daysAgo(0));
    expect(screen.getByTestId(`${P}-day`)).toHaveAttribute('max', daysAgo(0));
  });

  it('puts an entry of an earlier day on that day, for the person and on the timesheet', async () => {
    const onLogged = vi.fn();
    render(<TicketQuickTimeEntry ticketId="tk-1" defaults={defaults} onLogged={onLogged} />);
    type('day', daysAgo(3));
    type('minutes', '45');
    save();
    await waitFor(() => expect(onLogged).toHaveBeenCalled());
    const body = sent();
    expect(localDayOf(new Date(body.startedAt))).toBe(daysAgo(3));
    expect(timesheetDayOf(body.startedAt)).toBe(daysAgo(3));
    expect(Date.parse(body.endedAt) - Date.parse(body.startedAt)).toBe(45 * 60_000);
    expect(onLogged.mock.calls[0]![0]).toMatchObject({ startedAt: body.startedAt });
  });

  it('refuses a day in the future and an empty day, and says so', () => {
    render(<TicketQuickTimeEntry ticketId="tk-1" defaults={defaults} onLogged={vi.fn()} />);
    type('minutes', '45');
    type('day', daysAgo(-1));
    save();
    expect(screen.getByTestId(`${P}-day-problem`)).toHaveTextContent('The day cannot be in the future.');
    type('day', '');
    save();
    expect(screen.getByTestId(`${P}-day-problem`)).toHaveTextContent('Choose the day the work was done.');
    expect(posts()).toHaveLength(0);
  });
});

describe('Log time: when the entry stands, in the zone of the person', () => {
  const zone = process.env.TZ;
  const at = (tz: string, iso: string) => {
    process.env.TZ = tz;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(iso));
  };
  afterEach(() => {
    vi.useRealTimers();
    if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
  });
  const form = () => render(<TicketQuickTimeEntry ticketId="tk-1" defaults={defaults} onLogged={vi.fn()} />);

  it('today is the day of the person, not the UTC day', async () => {
    // 20:30 on 10 June in Los Angeles; 11 June in UTC.
    at('America/Los_Angeles', '2026-06-11T03:30:00Z');
    form();
    expect(value('day')).toBe('2026-06-10');
    type('minutes', '30');
    expect(screen.getByTestId(`${P}-listed-day`)).toHaveTextContent('The timesheet lists this entry under Jun 11, 2026.');
    save();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(sent()).toMatchObject({ startedAt: '2026-06-11T03:00:00.000Z', endedAt: '2026-06-11T03:30:00.000Z' });
  });

  it('says for today too when only the end falls on another day of the invoices', () => {
    at('America/Los_Angeles', '2026-06-11T00:30:00Z');
    form();
    type('minutes', '60');
    expect(screen.queryByTestId(`${P}-listed-day`)).toBeNull();
    expect(screen.getByTestId(`${P}-invoice-day`)).toHaveTextContent('Invoices count it on Jun 11, 2026, the day it ends.');
  });

  it('open over midnight, today stays today and the entry ends when it is saved', async () => {
    at('Europe/Berlin', '2026-06-10T21:50:00Z');
    form();
    type('minutes', '15');
    vi.setSystemTime(new Date('2026-06-10T22:20:00Z'));
    save();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(sent()).toMatchObject({ startedAt: '2026-06-10T22:05:00.000Z', endedAt: '2026-06-10T22:20:00.000Z' });
  });

  it('shows the new day after midnight without a key pressed', () => {
    vi.useFakeTimers();
    process.env.TZ = 'Europe/Berlin';
    vi.setSystemTime(new Date('2026-06-10T21:59:30Z'));
    form();
    expect(value('day')).toBe('2026-06-10');
    act(() => { vi.advanceTimersByTime(61_000); });
    expect(value('day')).toBe('2026-06-11');
  });

  it('a day the person picked stays that day over midnight', async () => {
    at('Europe/Berlin', '2026-06-10T21:50:00Z');
    form();
    type('day', '2026-06-09');
    type('minutes', '15');
    vi.setSystemTime(new Date('2026-06-10T22:20:00Z'));
    save();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(sent().startedAt).toBe('2026-06-09T10:00:00.000Z');
  });

  it('an entry longer than the day holds is refused before saving, with the longest length', () => {
    // On 5 January, Auckland and the timesheet share 13:00 to 24:00.
    at('Pacific/Auckland', '2026-01-10T00:00:00Z');
    form();
    type('day', '2026-01-05');
    type('minutes', '720');
    expect(problem('minutes')).toBe('At most 10h 59m fit on this day. Enter less, or change the start.');
    save();
    expect(posts()).toHaveLength(0);
    type('minutes', '659');
    expect(problem('minutes')).toBeNull();
  });

  it('more than 24 hours are refused, for today too', () => {
    at('UTC', '2026-06-10T12:00:00Z');
    form();
    type('minutes', '1441');
    expect(problem('minutes')).toBe('An entry can be 24 hours at most.');
    save();
    expect(posts()).toHaveLength(0);
    type('minutes', '1440');
    expect(problem('minutes')).toBeNull();
    type('day', '2026-06-08');
    type('start', '08:00');
    type('minutes', '1441');
    save();
    expect(problem('minutes')).toBe('An entry can be 24 hours at most.');
    expect(posts()).toHaveLength(0);
  });

  it.each([
    ['0026-12-20', 'Choose a day from Jun 10, 2025 up to today.'],
    ['2025-06-09', 'Choose a day from Jun 10, 2025 up to today.'],
    // As text this lies between 2025 and today.
    ['20260-01-01', 'Choose a day from Jun 10, 2025 up to today.'],
    ['', 'Choose the day the work was done.'],
    ['2026-06-11', 'The day cannot be in the future.'],
  ])('refuses %s beside the field, before Save as well', (day, message) => {
    at('UTC', '2026-06-10T12:00:00Z');
    form();
    type('minutes', '30');
    type('day', day);
    fireEvent.blur(screen.getByTestId(`${P}-day`));
    expect(problem('day')).toBe(message);
    expect(screen.queryByTestId(`${P}-day-words`)).toBeNull();
    save();
    expect(posts()).toHaveLength(0);
  });

  it('takes the day one year ago, and says the chosen day in words', async () => {
    at('UTC', '2026-06-10T12:00:00Z');
    form();
    expect(screen.getByTestId(`${P}-day-words`)).toHaveTextContent('Wednesday, June 10, 2026');
    expect(screen.getByTestId(`${P}-day`)).toHaveAttribute('min', '2025-06-10');
    type('day', '2025-06-10');
    expect(screen.getByTestId(`${P}-day-words`)).toHaveTextContent('Tuesday, June 10, 2025');
    type('minutes', '30');
    save();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(sent().startedAt).toBe('2025-06-10T12:00:00.000Z');
  });

  it('shows the time of an earlier day, and saves exactly that', async () => {
    at('America/Los_Angeles', '2026-06-20T18:00:00Z');
    form();
    expect(screen.queryByTestId(`${P}-start`)).toBeNull();
    type('day', '2026-06-08');
    type('minutes', '480');
    expect(value('start')).toBe('08:45');
    expect(screen.getByTestId(`${P}-span`)).toHaveTextContent(/8:45\sAM to 4:45\sPM/);
    type('start', '08:00');
    expect(screen.getByTestId(`${P}-span`)).toHaveTextContent(/8:00\sAM to 4:00\sPM/);
    save();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(sent()).toMatchObject({ startedAt: '2026-06-08T15:00:00.000Z', endedAt: '2026-06-08T23:00:00.000Z' });
  });

  it('a chosen start on another day of the timesheet, or an end on another day, is said', () => {
    at('America/Los_Angeles', '2026-06-20T18:00:00Z');
    form();
    type('day', '2026-06-08');
    type('minutes', '60');
    expect(screen.queryByTestId(`${P}-listed-day`)).toBeNull();
    type('start', '16:30');
    expect(screen.queryByTestId(`${P}-listed-day`)).toBeNull();
    expect(screen.getByTestId(`${P}-invoice-day`)).toHaveTextContent('Jun 9, 2026');
    type('start', '23:30');
    expect(screen.getByTestId(`${P}-listed-day`)).toHaveTextContent('Jun 9, 2026');
    expect(screen.getByTestId(`${P}-end-day`)).toHaveTextContent('The entry ends on Jun 9, 2026.');
  });

  it('emptying part of the start keeps the field as it is; leaving it empty goes back to the proposed start', () => {
    at('UTC', '2026-06-20T18:00:00Z');
    form();
    type('day', '2026-06-08');
    type('minutes', '30');
    type('start', '15:45');
    // A browser reports a half-typed time as empty.
    type('start', '');
    expect(value('start')).toBe('');
    type('start', '15:30');
    expect(screen.getByTestId(`${P}-span`)).toHaveTextContent(/3:30\sPM to 4:00\sPM/);
    type('start', '');
    fireEvent.blur(screen.getByTestId(`${P}-start`));
    expect(value('start')).toBe('12:00');
  });

  it('a start that the clock change skips is shown as the time that is saved', () => {
    at('Europe/Berlin', '2026-04-10T10:00:00Z');
    form();
    type('day', '2026-03-29');
    type('minutes', '30');
    type('start', '02:30');
    fireEvent.blur(screen.getByTestId(`${P}-start`));
    expect(value('start')).toBe('03:30');
    expect(screen.getByTestId(`${P}-span`)).toHaveTextContent(/3:30\sAM to 4:00\sAM/);
  });

  it('today picked by hand, saved after midnight: shows the time first, then saves it', async () => {
    at('UTC', '2026-06-10T23:50:00Z');
    form();
    type('day', '2026-06-09');
    type('start', '08:00');
    type('day', '2026-06-10');
    type('minutes', '15');
    vi.setSystemTime(new Date('2026-06-11T00:00:10Z'));
    save();
    expect(posts()).toHaveLength(0);
    expect(value('start')).toBe('12:00');
    expect(screen.getByTestId(`${P}-span`)).toHaveTextContent(/12:00\sPM to 12:15\sPM/);
    save();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(sent().startedAt).toBe('2026-06-10T12:00:00.000Z');
  });

  it('a Save refused because the day became too old says so at once', () => {
    at('UTC', '2026-06-10T23:59:50Z');
    form();
    save();
    type('minutes', '15');
    type('day', '2025-06-10');
    expect(problem('day')).toBeNull();
    vi.setSystemTime(new Date('2026-06-11T00:00:05Z'));
    save();
    expect(posts()).toHaveLength(0);
    expect(problem('day')).toBe('Choose a day from Jun 11, 2025 up to today.');
  });

  it('the notes on the time are read out, and a day being typed again is not judged', () => {
    at('America/Los_Angeles', '2026-06-20T18:00:00Z');
    form();
    type('day', '2026-06-08');
    type('minutes', '60');
    type('start', '23:30');
    for (const note of ['span', 'listed-day', 'invoice-day', 'end-day']) {
      expect(screen.getByTestId(`${P}-${note}`).closest('[role="status"]')).not.toBeNull();
    }
    const day = screen.getByTestId(`${P}-day`);
    fireEvent.blur(day);
    fireEvent.focus(day);
    type('day', '0002-06-08');
    expect(problem('day')).toBeNull();
    expect(day).not.toHaveAttribute('aria-describedby');
    fireEvent.blur(day);
    expect(problem('day')).not.toBeNull();
  });

  it('a chosen start must not make the entry end in the future', () => {
    at('Europe/Berlin', '2026-06-10T22:30:00Z');
    form();
    type('day', '2026-06-10');
    type('start', '23:00');
    type('minutes', '180');
    expect(problem('start')).toBe('The entry would end in the future.');
    save();
    expect(posts()).toHaveLength(0);
  });
});

describe('Log time: saving', () => {
  it('says that the minutes are missing (F6)', () => {
    render(<TicketQuickTimeEntry ticketId="tk-1" defaults={defaults} onLogged={vi.fn()} />);
    expect(screen.queryByTestId(`${P}-minutes-problem`)).toBeNull();
    save();
    expect(screen.getByTestId(`${P}-minutes-problem`)).toHaveTextContent('Enter the minutes worked, 1 or more.');
    expect(screen.getByTestId(`${P}-minutes`)).toHaveAttribute('aria-invalid', 'true');
    expect(posts()).toHaveLength(0);
    type('minutes', '5');
    expect(screen.queryByTestId(`${P}-minutes-problem`)).toBeNull();
  });

  it('two quick presses make one entry', async () => {
    const onLogged = vi.fn();
    render(<TicketQuickTimeEntry ticketId="tk-1" defaults={defaults} onLogged={onLogged} />);
    type('minutes', '30');
    act(() => {
      const button = screen.getByTestId(`${P}-submit`);
      button.click();
      button.click();
    });
    await waitFor(() => expect(onLogged).toHaveBeenCalled());
    expect(posts()).toHaveLength(1);
  });

  it('a refusal shows the server message and keeps what was typed', async () => {
    post = async () => json({ error: 'This ticket was merged' }, 409);
    const onLogged = vi.fn();
    render(<TicketQuickTimeEntry ticketId="tk-1" defaults={defaults} onLogged={onLogged} />);
    type('minutes', '30');
    type('description', 'patched');
    type('day', daysAgo(2));
    save();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'This ticket was merged' })));
    expect(onLogged).not.toHaveBeenCalled();
    expect([value('minutes'), value('description'), value('day')]).toEqual(['30', 'patched', daysAgo(2)]);
  });

  describe('no answer', () => {
    const LIST = '/tickets/tk-1/time-entries?limit=200';
    const row = (over = {}) => ({ id: 'te-5', userId: 'u-1', startedAt: sent().startedAt, endedAt: sent().endedAt, description: 'patched', billingStatus: 'not_billed', createdAt: new Date().toISOString(), ...over });
    let read: () => Promise<Response>;
    const reads = () => fetchWithAuth.mock.calls.filter(([u]) => u === LIST).length;
    const reread = vi.fn();
    const hosts = () => ({ onLogged: vi.fn(), onNotKnown: vi.fn() });
    beforeEach(() => {
      post = async () => { throw new TypeError('Failed to fetch'); };
      read = async () => json({ data: [] });
      const rest = fetchWithAuth.getMockImplementation()!;
      fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => (url === LIST ? read() : rest(url, init)));
      reread.mockReset();
      window.addEventListener(BILLING_CHANGED_EVENT, reread);
    });
    afterEach(() => window.removeEventListener(BILLING_CHANGED_EVENT, reread));
    const log = (host: ReturnType<typeof hosts>) => {
      const view = render(<TicketQuickTimeEntry ticketId="tk-1" defaults={defaults} {...host} />);
      type('minutes', '30');
      type('description', 'patched');
      save();
      return view;
    };

    it('the entry is on the ticket: logged, and the form is empty', async () => {
      read = async () => json({ data: [row({ id: 'te-4', userId: 'u-2' }), row()] });
      const host = hosts();
      log(host);
      await waitFor(() => expect(host.onLogged).toHaveBeenCalledWith({ startedAt: sent().startedAt }, true));
      expect(showToast.mock.calls).toEqual([[{ type: 'success', message: 'Time logged' }]]);
      expect(value('minutes')).toBe('');
      expect(posts()).toHaveLength(1);
    });

    it('an entry that this form logged just before is not the lost one', async () => {
      const host = hosts();
      const lose = post;
      post = async () => json({ data: { id: 'te-9' } }, 201);
      render(<TicketQuickTimeEntry ticketId="tk-1" defaults={defaults} {...host} />);
      const fill = () => { type('minutes', '30'); type('description', 'patched'); type('day', daysAgo(2)); };
      fill();
      save();
      await waitFor(() => expect(host.onLogged).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(value('minutes')).toBe(''));
      post = lose;
      read = async () => json({ data: [row({ id: 'te-9' })] });
      fill();
      save();
      await waitFor(() => expect(posts()).toHaveLength(2));
      await waitFor(() => expect(showToast.mock.calls.at(-1)?.[0]).toMatchObject({ type: 'error', message: expect.stringContaining('not in it yet') }));
      expect(host.onLogged).toHaveBeenCalledTimes(1);
    });

    it('an entry that waits for the customer is said so', async () => {
      read = async () => json({ data: [row({ billingStatus: 'awaiting_approval' })] });
      log(hosts());
      await waitFor(() => expect(showToast.mock.calls.at(-1)?.[0]).toMatchObject({ message: expect.stringContaining('waits for the customer') }));
    });

    it.each([
      ['nothing', () => []],
      ['the entry of another person', () => [row({ userId: 'u-2' })]],
      ['an earlier entry of this person with the same times', () => [row({ createdAt: '2026-01-01T10:00:00.000Z' })]],
      ['another entry of this person', () => [row({ startedAt: '2026-01-01T10:00:00.000Z' })]],
    ])('the ticket has %s: it was not saved, said once, and the form stays', async (_name, rows) => {
      read = async () => json({ data: rows() });
      const host = hosts();
      log(host);
      await waitFor(() => expect(showToast).toHaveBeenCalled());
      expect(showToast.mock.calls).toEqual([[{ type: 'error', message: 'No answer came back. The list was read again, and this is not in it yet.' }]]);
      expect(host.onNotKnown).toHaveBeenCalledWith({ startedAt: sent().startedAt });
      expect(reread).toHaveBeenCalledTimes(1);
      expect(host.onLogged).not.toHaveBeenCalled();
      expect([value('minutes'), value('description')]).toEqual(['30', 'patched']);
      await waitFor(() => expect(screen.getByTestId(`${P}-submit`)).not.toHaveAttribute('aria-disabled', 'true'));
      expect(posts()).toHaveLength(1);
    });

    it('a list that does not reach back to the day says nothing about the entry', async () => {
      read = async () => json({ data: Array.from({ length: 200 }, (_, n) => row({ id: `x-${n}`, startedAt: new Date(Date.now() + 60_000).toISOString() })) });
      log(hosts());
      await waitFor(() => expect(screen.getByTestId(`${P}-submit`)).not.toHaveAttribute('aria-disabled', 'true'));
      expect(screen.getByTestId(`${P}-not-known`)).toHaveTextContent('not known whether this was saved');
      expect(showToast).not.toHaveBeenCalled();
    });

    it('while the entries cannot be read Save waits with the reason; online reads again', async () => {
      read = async () => { throw new TypeError('Failed to fetch'); };
      const host = hosts();
      log(host);
      expect(await screen.findByTestId(`${P}-not-known`)).toHaveTextContent('not known whether this was saved');
      const button = screen.getByTestId(`${P}-submit`);
      expect(button).toBeEnabled();
      expect(button).toHaveAttribute('aria-disabled', 'true');
      expect(button).toHaveAccessibleDescription(/not known whether this was saved/);
      save();
      expect(posts()).toHaveLength(1);
      expect(showToast).not.toHaveBeenCalled();
      expect(value('minutes')).toBe('30');
      expect(screen.getByTestId(`${P}-check-again`)).toBeEnabled();
      read = async () => json({ data: [row()] });
      await act(async () => { window.dispatchEvent(new Event('online')); });
      await waitFor(() => expect(host.onLogged).toHaveBeenCalled());
      expect(reads()).toBe(2);
    });

    it('a person who may not read the entries is told once, in the form, and can save again', async () => {
      read = async () => json({ error: 'Forbidden' }, 403);
      log(hosts());
      await waitFor(() => expect(reads()).toBe(1));
      await waitFor(() => expect(screen.getByTestId(`${P}-submit`)).not.toHaveAttribute('aria-disabled', 'true'));
      expect(screen.getByTestId(`${P}-not-known`)).toHaveTextContent('not known whether this was saved');
      expect(screen.queryByTestId(`${P}-check-again`)).toBeNull();
      expect(showToast).not.toHaveBeenCalled();
      expect(value('minutes')).toBe('30');
    });

    it('a form that is closed meanwhile says that it is not known', async () => {
      read = async () => { throw new TypeError('Failed to fetch'); };
      const view = log(hosts());
      await screen.findByTestId(`${P}-not-known`);
      view.unmount();
      await waitFor(() => expect(showToast.mock.calls).toEqual([[{ type: 'warning', message: expect.stringContaining('not known whether this was saved') }]]));
    });
  });

  it('tells the host when the form is gone by the time the answer comes', async () => {
    let answer!: (r: Response) => void;
    post = () => new Promise((resolve) => { answer = resolve; });
    const onLogged = vi.fn();
    const { unmount } = render(<TicketQuickTimeEntry ticketId="tk-1" defaults={defaults} onLogged={onLogged} />);
    type('minutes', '30');
    save();
    unmount();
    await act(async () => { answer(json({ data: { id: 'te-1', startedAt: '2026-06-08T10:00:00.000Z' } }, 201)); });
    expect(onLogged).toHaveBeenCalledWith({ startedAt: '2026-06-08T10:00:00.000Z' }, false);
  });
});

describe('Log time with a choice of ticket (/timesheet F2)', () => {
  const pick = async (id: string) => {
    fireEvent.change(screen.getByTestId(`${P}-ticket-search`), { target: { value: 'printer' } });
    fireEvent.click(await screen.findByTestId(`${P}-ticket-result-${id}`));
  };

  it('says that the ticket is missing and sends nothing', () => {
    render(<TicketQuickTimeEntry chooseTicket onLogged={vi.fn()} />);
    type('minutes', '30');
    save();
    expect(screen.getByTestId(`${P}-ticket-problem`)).toHaveTextContent('Choose the ticket the time belongs to.');
    expect(posts()).toHaveLength(0);
  });

  it('finds a ticket by its number or subject, uses its rate and logs on it', async () => {
    const onLogged = vi.fn();
    render(<TicketQuickTimeEntry chooseTicket onLogged={onLogged} />);
    await pick('tk-7');
    expect(screen.getByTestId(`${P}-ticket-picked`)).toHaveTextContent('T-2026-0007');
    expect(screen.getByTestId(`${P}-ticket-picked`)).toHaveTextContent('Contoso');
    await waitFor(() => expect(value('rate')).toBe('70.00'));
    type('minutes', '30');
    save();
    await waitFor(() => expect(onLogged).toHaveBeenCalled());
    expect(sent().ticketId).toBe('tk-7');
  });

  it('searches every organization of the person, not only the one in the header', async () => {
    render(<TicketQuickTimeEntry chooseTicket onLogged={vi.fn()} />);
    fireEvent.change(screen.getByTestId(`${P}-ticket-search`), { target: { value: 'printer' } });
    await waitFor(() => expect(fetchWithAuth.mock.calls.find(([u]) => String(u).startsWith('/tickets?'))?.[1]).toMatchObject({ skipOrgIdInjection: true }));
  });

  it('says when a ticket is closed, also after it was picked', async () => {
    searchAnswer = async () => json({ data: [hit(1), hit(2, { status: 'closed' })] });
    render(<TicketQuickTimeEntry chooseTicket onLogged={vi.fn()} />);
    fireEvent.change(screen.getByTestId(`${P}-ticket-search`), { target: { value: 'printer' } });
    expect(await screen.findByTestId(`${P}-ticket-result-tk-2`)).toHaveTextContent('Closed');
    expect(screen.getByTestId(`${P}-ticket-result-tk-1`)).not.toHaveTextContent('Open');
    fireEvent.click(screen.getByTestId(`${P}-ticket-result-tk-2`));
    expect(screen.getByTestId(`${P}-ticket-picked`)).toHaveTextContent('Closed');
  });

  it.each([[37, true], [10, false]])('of %i matches it shows ten, and says so when there are more', async (total, said) => {
    searchAnswer = async () => json({ data: Array.from({ length: 10 }, (_, i) => hit(i)), pagination: { total } });
    render(<TicketQuickTimeEntry chooseTicket onLogged={vi.fn()} />);
    fireEvent.change(screen.getByTestId(`${P}-ticket-search`), { target: { value: 'printer' } });
    await screen.findByTestId(`${P}-ticket-result-tk-1`);
    expect(screen.queryByTestId(`${P}-ticket-first-matches`)?.textContent ?? null).toBe(said ? 'Only the first 10 matches are shown.' : null);
  });

  it('a late answer for an earlier search is never shown', async () => {
    let late!: () => void;
    searchAnswer = (url) => (url.includes('search=old')
      ? new Promise((r) => { late = () => r(json({ data: [hit(1)] })); })
      : Promise.resolve(json({ data: [hit(2)] })));
    render(<TicketQuickTimeEntry chooseTicket onLogged={vi.fn()} />);
    const box = screen.getByTestId(`${P}-ticket-search`);
    fireEvent.change(box, { target: { value: 'old' } });
    await waitFor(() => expect(late).toBeDefined());
    fireEvent.change(box, { target: { value: 'new' } });
    await screen.findByTestId(`${P}-ticket-result-tk-2`);
    await act(async () => { late(); });
    expect(screen.queryByTestId(`${P}-ticket-result-tk-1`)).toBeNull();
    expect(screen.getByTestId(`${P}-ticket-result-tk-2`)).toBeInTheDocument();
  });

  it('a rate typed for one ticket does not go to another', async () => {
    render(<TicketQuickTimeEntry chooseTicket onLogged={vi.fn()} />);
    await pick('tk-7');
    await waitFor(() => expect(value('rate')).toBe('70.00'));
    type('rate', '85');
    type('minutes', '30');
    fireEvent.click(screen.getByTestId(`${P}-ticket-change`));
    await pick('tk-8');
    expect(value('rate')).toBe('');
    expect(value('minutes')).toBe('30');
    save();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(sent()).toMatchObject({ ticketId: 'tk-8' });
    expect(sent()).not.toHaveProperty('hourlyRate');
  });
});

describe('Log time: what was typed', () => {
  const told: boolean[] = [];
  const register = (_id: string, dirty: boolean) => { told.push(dirty); };
  const typed = () => told.at(-1);
  const show = (props: Partial<Parameters<typeof TicketQuickTimeEntry>[0]> = {}) => render(
    <UnsavedFormsContext.Provider value={register}>
      <TicketQuickTimeEntry ticketId="tk-1" defaults={defaults} onLogged={vi.fn()} {...props} />
    </UnsavedFormsContext.Provider>,
  );
  beforeEach(() => { told.length = 0; });

  it('is nothing in a form as it opens, with the day, ticket, rate and billable filled in', () => {
    show();
    expect(value('rate')).toBe('100.00');
    expect(typed()).toBe(false);
  });

  it.each([
    ['the minutes', 'minutes', '45', ''],
    ['the description', 'description', 'patched', ''],
    ['another day', 'day', daysAgo(2), daysAgo(0)],
    ['another rate', 'rate', '120', '100.00'],
  ])('is %s, and no longer once it is as it was', (_what, field, next, before) => {
    show();
    type(field, next);
    expect(typed()).toBe(true);
    type(field, before);
    expect(typed()).toBe(false);
  });

  it('is a chosen start on an earlier day', () => {
    show();
    type('day', daysAgo(2));
    type('start', '07:15');
    expect(typed()).toBe(true);
    // Today has no start to choose, so it goes with the day.
    type('day', daysAgo(0));
    expect(typed()).toBe(false);
  });

  it('is a changed billable flag', () => {
    show();
    fireEvent.click(screen.getByTestId(`${P}-billable`));
    expect(typed()).toBe(true);
    fireEvent.click(screen.getByTestId(`${P}-billable`));
    expect(typed()).toBe(false);
  });

  it('is a search for a ticket, until it is emptied or the chosen ticket is taken back', async () => {
    show({ ticketId: undefined, chooseTicket: true });
    const search = (text: string) => fireEvent.change(screen.getByTestId(`${P}-ticket-search`), { target: { value: text } });
    search('printer');
    expect(typed()).toBe(true);
    search('');
    expect(typed()).toBe(false);
    search('printer');
    fireEvent.click(await screen.findByTestId(`${P}-ticket-result-tk-7`));
    fireEvent.click(screen.getByTestId(`${P}-ticket-change`));
    expect(value('ticket-search')).toBe('');
    expect(typed()).toBe(false);
  });

  it('is a ticket the person chose', async () => {
    show({ ticketId: undefined, chooseTicket: true });
    fireEvent.change(screen.getByTestId(`${P}-ticket-search`), { target: { value: 'printer' } });
    fireEvent.click(await screen.findByTestId(`${P}-ticket-result-tk-7`));
    expect(typed()).toBe(true);
  });

  it('is nothing any more once the entry is saved', async () => {
    const onLogged = vi.fn();
    show({ onLogged });
    type('minutes', '45');
    save();
    await waitFor(() => expect(onLogged).toHaveBeenCalled());
    await waitFor(() => expect(typed()).toBe(false));
  });
});

describe('Log time that waits for the approval of the customer', () => {
  const HELD = "It waits for the customer's approval before it can be invoiced.";
  const log = async (hold: unknown, savedMessage?: () => string) => {
    post = async (init) => json({ data: { id: 'te-1', startedAt: JSON.parse(init.body as string).startedAt, ...(hold === undefined ? {} : { approvalHold: hold }) } }, 201);
    render(<TicketQuickTimeEntry ticketId="tk-1" defaults={defaults} onLogged={vi.fn()} savedMessage={savedMessage} />);
    type('minutes', '45');
    save();
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    return (showToast.mock.calls.at(-1)![0] as { message: string }).message;
  };

  it('says so', async () => {
    expect(await log({ requestId: 'r-1', trigger: 'budget' })).toBe(`Time logged. ${HELD}`);
  });
  it('says so behind the message of the host, too', async () => {
    expect(await log({ requestId: 'r-1', trigger: 'budget' }, () => 'It is under Monday.')).toBe(`It is under Monday. ${HELD}`);
  });
  it.each([['not held', null], ['an older API', undefined]])('says what it said before: %s', async (_name, hold) => {
    expect(await log(hold)).toBe('Time logged');
  });
});
