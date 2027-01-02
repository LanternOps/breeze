import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

// The timer of the header and the one of the ticket are one timer: both are drawn here, over one small server.

let denied: string[] = [];
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: (resource: string, action: string) => !denied.includes(`${resource}:${action}`) }) }));
const fetchWithAuth = vi.fn();
const auth = vi.hoisted(() => ({ tokens: { accessToken: `h.${btoa(JSON.stringify({ scope: 'partner' }))}.s` }, user: { id: 'me' } }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel(auth), { getState: () => auth, subscribe: () => () => {} }),
}));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (...a: unknown[]) => showToast(...a) }));

import TicketTimeBilling from './TicketTimeBilling';
import TimerWidget from '../time/TimerWidget';
import { resetWorkTypeCache } from '../shared/WorkTypeSelect';
import { TIMER_CHANGED_EVENT, refreshRunningTimer } from '../../lib/timerActions';

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const timerOn = (ticketId: string | null, id = 'te-1') => ({
  id, ticketId, startedAt: new Date(Date.now() - 90_000).toISOString(), endedAt: null,
  description: 'diag', isBillable: true, ticketNumber: 'T-2026-0042', ticketSubject: 'Printer', userId: 'me', userName: 'Tech',
});
let running: ReturnType<typeof timerOn> | null;
let runningStatus: number;
const sent = (url: string) => fetchWithAuth.mock.calls.filter(([u]) => u === url);

beforeEach(() => {
  denied = [];
  running = null;
  runningStatus = 200;
  resetWorkTypeCache();
  showToast.mockReset();
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/billing-profiles/work-types') return json({ workTypes: [] });
    if (url === '/time-entries/running') return runningStatus === 200 ? json({ data: running }) : json({ error: 'x' }, runningStatus);
    if (url === '/time-entries/start') {
      running = timerOn(JSON.parse(init!.body as string).ticketId, `te-${sent(url).length}`);
      return json({ data: running }, 201);
    }
    if (url === '/time-entries/stop') {
      if (!running) return json({ error: 'none', code: 'NO_RUNNING_TIMER' }, 409);
      const stopped = { ...running, endedAt: new Date().toISOString(), durationMinutes: 2 };
      running = null;
      return json({ data: stopped });
    }
    if (url.includes('/billing-summary')) return json({ data: { time: { totalMinutes: 0, billableMinutes: 0, billableAmounts: [] }, parts: { partsCount: 0, billableTotals: [] } } });
    if (url.includes('/time-entries?')) return json({ data: running && url.startsWith(`/tickets/${running.ticketId}/`) ? [running] : [], total: running ? 1 : 0 });
    return json({ data: {} });
  });
});

const page = (ticketId = 'tk-1', readOnly = false) => <main><h1>Ticket</h1><TimerWidget /><TicketTimeBilling ticketId={ticketId} readOnly={readOnly} /></main>;
const start = () => screen.findByRole('button', { name: 'Start timer' });
/** The ticket's own button; the header's has the same name. */
const stop = () => screen.findByTestId('ticket-billing-stop-timer');

describe('the timer of this person on the ticket', () => {
  it('shows Stop in place of Start while it runs here, and no work type that a start would take', async () => {
    running = timerOn('tk-1');
    render(page());
    expect(await stop()).toHaveTextContent('Stop timer');
    expect(screen.queryByTestId('ticket-billing-start-timer')).toBeNull();
    expect(screen.queryByTestId('timer-work-type')).toBeNull();
  });

  it.each([['on another ticket', 'tk-9'], ['without a ticket', null]])('keeps Start when it runs %s', async (_where, ticketId) => {
    running = timerOn(ticketId);
    render(page());
    await screen.findByTestId('timer-widget');
    expect(await start()).toBeEnabled();
    expect(screen.queryByTestId('ticket-billing-stop-timer')).toBeNull();
  });

  it('keeps Start when the timer could not be read', async () => {
    running = timerOn('tk-1');
    runningStatus = 503;
    render(page());
    expect(await start()).toBeEnabled();
    expect(screen.queryByTestId('ticket-billing-stop-timer')).toBeNull();
  });

  it('header and ticket read it once, together', async () => {
    running = timerOn('tk-1');
    render(page());
    await stop();
    expect(screen.getByTestId('timer-widget')).toBeInTheDocument();
    expect(sent('/time-entries/running')).toHaveLength(1);
  });

  it('a start here turns into Stop at once, also when the timer cannot be read afterwards', async () => {
    render(page());
    const button = await start();
    const before = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/time-entries/start') runningStatus = 503;
      return before(url, init);
    });
    act(() => { button.click(); button.click(); });
    expect(await stop()).toBeEnabled();
    expect(screen.getByTestId('timer-widget')).toBeInTheDocument();
    expect(sent('/time-entries/start')).toHaveLength(1);
  });

  it('started on the phone since the last read: Start sends nothing, says so and becomes Stop', async () => {
    render(page());
    const button = await start();
    await act(async () => { await Promise.resolve(); });
    running = timerOn('tk-1');
    fireEvent.click(button);
    expect(await stop()).toBeEnabled();
    expect(sent('/time-entries/start')).toHaveLength(0);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: 'A timer is already running — stop it first.' }));
    expect(await screen.findByText('running')).toBeInTheDocument();
  });

  it('a ticket opened later asks anew: the header may have read the timer a while ago', async () => {
    const { rerender } = render(<main><TimerWidget /></main>);
    await waitFor(() => expect(sent('/time-entries/running')).toHaveLength(1));
    await act(async () => { await Promise.resolve(); });
    running = timerOn('tk-1');
    rerender(<main><TimerWidget /><TicketTimeBilling ticketId="tk-1" /></main>);
    expect(await stop()).toBeEnabled();
  });

  it('a read sent before the stop was noticed does not bring the timer back', async () => {
    running = timerOn('tk-1');
    render(page());
    fireEvent.click(await stop());
    const before = fetchWithAuth.getMockImplementation()!;
    let late!: (r: Response) => void;
    fetchWithAuth.mockImplementationOnce(() => new Promise<Response>((resolve) => { late = resolve; }));
    const old = running;
    act(() => { refreshRunningTimer(); });
    fetchWithAuth.mockImplementation(before);
    running = null;
    fireEvent.click(screen.getByTestId('timer-stop-submit'));
    expect(await screen.findByText(/This timer has already been stopped/)).toBeInTheDocument();
    await act(async () => { late(json({ data: old })); });
    expect(screen.getByTestId('timer-stop-gone')).toHaveTextContent(/already been stopped/);
    expect(screen.queryByTestId('ticket-billing-stop-timer')).toBeNull();
  });

  it('a key that is held down does not press the button again and again', async () => {
    render(page());
    const button = await start();
    expect(fireEvent.keyDown(button, { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(button, { key: ' ', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(button, { key: 'Enter' })).toBe(true);
    // Any other key is not for the button: Tab goes on through the page.
    expect(fireEvent.keyDown(button, { key: 'Tab', repeat: true })).toBe(true);
  });

  it('Stop opens the window of the header with the note; two quick presses on its button send once', async () => {
    running = timerOn('tk-1');
    render(page());
    fireEvent.click(await stop());
    expect(screen.getByTestId('timer-stop-description')).toHaveValue('diag');
    expect(screen.getByTestId('timer-stop-description')).toHaveFocus();
    expect(sent('/time-entries/stop')).toHaveLength(0);
    const submit = screen.getByTestId('timer-stop-submit');
    act(() => { submit.click(); submit.click(); });
    expect(await start()).toBeEnabled();
    expect(sent('/time-entries/stop')).toHaveLength(1);
    expect(screen.queryByTestId('timer-widget')).toBeNull();
    // The focus goes back to where the person pressed, which is Start now.
    expect(screen.getByTestId('ticket-billing-start-timer')).toHaveFocus();
  });

  it('Escape closes that window and gives the focus back to the ticket', async () => {
    running = timerOn('tk-1');
    render(page());
    const user = userEvent.setup();
    await user.click(await stop());
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('timer-stop-popover')).toBeNull();
    expect(screen.getByTestId('ticket-billing-stop-timer')).toHaveFocus();
  });

  it('pressed while text is typed in that window, it keeps the text', async () => {
    running = timerOn('tk-1');
    render(page());
    const user = userEvent.setup();
    await user.click(await stop());
    await user.keyboard(' more');
    const typed = (screen.getByTestId('timer-stop-description') as HTMLTextAreaElement).value;
    expect(typed).toContain(' more');
    await user.click(await stop());
    expect(screen.getByTestId('timer-stop-description')).toHaveValue(typed);
    expect(screen.getByTestId('timer-stop-description')).toHaveFocus();
  });

  it('stopped on the phone meanwhile: says so, stops nothing, and the ticket reads its rows again', async () => {
    running = timerOn('tk-1');
    render(page());
    expect(await screen.findByText('running')).toBeInTheDocument();
    fireEvent.click(await stop());
    running = null;
    fireEvent.click(screen.getByTestId('timer-stop-submit'));
    expect(await screen.findByText(/This timer has already been stopped/)).toBeInTheDocument();
    expect(await start()).toBeEnabled();
    await waitFor(() => expect(screen.queryByText('running')).toBeNull());
    expect(sent('/time-entries/stop')).toHaveLength(0);
  });

  it('follows the ticket on screen', async () => {
    running = timerOn('tk-1');
    const { rerender } = render(page());
    await stop();
    rerender(page('tk-2'));
    expect(await start()).toBeEnabled();
    rerender(page('tk-1'));
    expect(await stop()).toBeInTheDocument();
  });

  it('an older answer that arrives late does not bring a stopped timer back', async () => {
    running = timerOn('tk-1');
    render(page());
    await stop();
    const late: Array<(r: Response) => void> = [];
    const before = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string) => (url === '/time-entries/running' ? new Promise<Response>((resolve) => { late.push(resolve); }) : before(url)));
    const again = () => act(async () => { window.dispatchEvent(new CustomEvent(TIMER_CHANGED_EVENT)); });
    await again();
    await again();
    await act(async () => { late[1]!(json({ data: null })); });
    expect(await start()).toBeInTheDocument();
    await act(async () => { late[0]!(json({ data: timerOn('tk-1') })); });
    expect(screen.queryByTestId('ticket-billing-stop-timer')).toBeNull();
  });

  it('a person who may not write time gets neither; a merged ticket offers nothing to press', async () => {
    running = timerOn('tk-1');
    denied = ['time_entries:write'];
    const { unmount } = render(page());
    await screen.findByTestId('ticket-billing-time-total');
    await screen.findByTestId('timer-widget');
    expect(screen.queryByTestId('ticket-billing-stop-timer')).toBeNull();
    expect(screen.queryByTestId('ticket-billing-start-timer')).toBeNull();
    unmount();
    denied = [];
    render(page('tk-1', true));
    expect(await stop()).toBeDisabled();
  });
});
