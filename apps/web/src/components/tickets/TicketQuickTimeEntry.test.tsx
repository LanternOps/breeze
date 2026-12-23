import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel({ tokens: null }), { getState: () => ({ tokens: null }) }),
}));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (...a: unknown[]) => showToast(...a) }));

import TicketQuickTimeEntry from './TicketQuickTimeEntry';
import { resetWorkTypeCache } from '../shared/WorkTypeSelect';
import { localDayOf, timesheetDayOf } from '../time/timeEntryDay';
import { BILLING_CHANGED_EVENT } from '../../lib/timerActions';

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

beforeEach(() => {
  resetWorkTypeCache();
  showToast.mockReset();
  fetchWithAuth.mockReset();
  post = async (init) => json({ data: { id: 'te-1', startedAt: JSON.parse(init.body as string).startedAt } }, 201);
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/billing-profiles/work-types') return json({ workTypes: [] });
    if (init?.method === 'POST') return post(init);
    if (url.startsWith('/tickets?')) return json({ data: [
      { id: 'tk-7', internalNumber: 'T-2026-0007', subject: 'Printer down', orgName: 'Contoso' },
      { id: 'tk-8', internalNumber: 'T-2026-0008', subject: 'Printer jam', orgName: 'Fabrikam' },
    ] });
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

  it('no answer: says that it is not known, has the entries read again, and does not repeat', async () => {
    post = async () => { throw new TypeError('Failed to fetch'); };
    const reread = vi.fn();
    window.addEventListener(BILLING_CHANGED_EVENT, reread);
    const onLogged = vi.fn();
    const onNotKnown = vi.fn();
    render(<TicketQuickTimeEntry ticketId="tk-1" defaults={defaults} onLogged={onLogged} onNotKnown={onNotKnown} />);
    type('minutes', '30');
    save();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('not known whether this was saved') })));
    window.removeEventListener(BILLING_CHANGED_EVENT, reread);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(reread).toHaveBeenCalledTimes(1);
    expect(onNotKnown).toHaveBeenCalledWith({ startedAt: sent().startedAt });
    expect(onLogged).not.toHaveBeenCalled();
    expect(value('minutes')).toBe('30');
    expect(posts()).toHaveLength(1);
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
