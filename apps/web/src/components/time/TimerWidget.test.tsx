import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

let canManageBilling = true;
let canReadTime = true;
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({
    can: (resource: string, action: string) =>
      resource === 'time_entries' && action === 'read' ? canReadTime : canManageBilling,
  }),
}));
beforeEach(() => { canManageBilling = true; canReadTime = true; jwtScope = 'partner'; });
let jwtScope: 'partner' | 'organization' | null = 'partner';
vi.mock('../../lib/authScope', () => ({
  useJwtClaims: () =>
    jwtScope === null
      ? { status: 'unresolved' }
      : { status: 'resolved', claims: { scope: jwtScope, orgId: null, partnerId: null } },
}));
const fetchWithAuth = vi.fn();
// The part of the store that the kept text follows: who is signed in.
const session = vi.hoisted(() => {
  const watchers = new Set<() => void>();
  const state = { user: { id: 'u-1' } as { id: string } | null };
  return {
    state,
    watchers,
    is(id: string | null) { state.user = id ? { id } : null; [...watchers].forEach((watcher) => watcher()); },
  };
});
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: {
    getState: () => session.state,
    subscribe: (watcher: () => void) => { session.watchers.add(watcher); return () => { session.watchers.delete(watcher); }; },
  },
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import TimerWidget from './TimerWidget';
import { TIMER_CHANGED_EVENT } from '../../lib/timerActions';

// Built per-test: a module-load fixture drifts on slow CI runners and breaks
// the elapsed-time assertion (startedAt ages while earlier tests run).
const makeRunning = () => ({
  id: 'te-1', ticketId: 'tk-1', startedAt: new Date(Date.now() - 90_000).toISOString(),
  description: null, isBillable: false, ticketNumber: 'T-2026-0042', ticketSubject: 'Printer on fire'
});
const jsonRes = (data: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => ({ data }) }) as Response;

beforeEach(() => { fetchWithAuth.mockReset(); session.is(null); session.is('u-1'); });

describe('TimerWidget', () => {
  it('does not call the partner-only /time-entries/running for org-scoped users (#7498)', async () => {
    jwtScope = 'organization';
    render(<TimerWidget />);
    await act(async () => { await Promise.resolve(); });
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('does not call /time-entries/running for a partner role without time_entries:read (#10295)', async () => {
    canReadTime = false;
    const { container } = render(<TimerWidget />);
    await act(async () => { await Promise.resolve(); });
    expect(fetchWithAuth).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="timer-widget"]')).toBeNull();
  });

  it('starts polling when time_entries:read arrives and stops when it is revoked (#10295)', async () => {
    canReadTime = false;
    fetchWithAuth.mockResolvedValue(jsonRes(null));
    const { rerender } = render(<TimerWidget />);
    await act(async () => { await Promise.resolve(); });
    expect(fetchWithAuth).not.toHaveBeenCalled();

    canReadTime = true;
    rerender(<TimerWidget />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/time-entries/running'));
    const calls = fetchWithAuth.mock.calls.length;

    canReadTime = false;
    rerender(<TimerWidget />);
    // A timer-changed broadcast would refresh if the subscription were still live.
    await act(async () => { window.dispatchEvent(new CustomEvent(TIMER_CHANGED_EVENT)); await Promise.resolve(); });
    expect(fetchWithAuth.mock.calls.length).toBe(calls);
  });

  it('waits for the token (unresolved scope) before fetching the running timer (#7498)', async () => {
    jwtScope = null;
    render(<TimerWidget />);
    await act(async () => { await Promise.resolve(); });
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('renders nothing when no timer is running', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes(null));
    const { container } = render(<TimerWidget />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/time-entries/running'));
    expect(container.querySelector('[data-testid="timer-widget"]')).toBeNull();
  });

  it('shows elapsed time and the ticket number when running', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes(makeRunning()));
    render(<TimerWidget />);
    expect(await screen.findByTestId('timer-widget')).toBeTruthy();
    expect(screen.getByTestId('timer-widget-ticket').textContent).toContain('T-2026-0042');
    // The first tick lands in an effect after mount — wait for its re-render
    // (slow CI runners otherwise read the initial 00:00).
    await waitFor(() => expect(screen.getByTestId('timer-widget-elapsed').textContent).toMatch(/01:3\d/));
  });

  it('stop popover posts /time-entries/stop with description + billable', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes(makeRunning()));
    render(<TimerWidget />);
    fireEvent.click(await screen.findByTestId('timer-widget-stop'));
    // Work types are selected at start, never when stopping a running timer.
    expect(screen.queryByTestId('timer-work-type')).toBeNull();
    fireEvent.change(screen.getByTestId('timer-stop-description'), { target: { value: 'fixed it' } });
    fireEvent.click(screen.getByTestId('timer-stop-billable'));
    let stopped = false;
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url !== '/time-entries/stop') return jsonRes(stopped ? null : makeRunning());
      stopped = true;
      return jsonRes({ id: 'te-1' });
    });
    fireEvent.click(screen.getByTestId('timer-stop-submit'));
    await waitFor(() => {
      expect(fetchWithAuth).toHaveBeenCalledWith('/time-entries/stop', expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ description: 'fixed it', isBillable: true })
      }));
    });
    await waitFor(() => expect(screen.queryByTestId('timer-widget')).toBeNull());
  });

  it.each([
    ['emptied by the person: sent as empty', 'old note', '', { description: '' }],
    ['never there: not sent', null, null, {}],
    ['left as it was: sent as it stands', 'old note', null, { description: 'old note' }],
  ])('a note %s', async (_name, before, typed, body) => {
    fetchWithAuth.mockResolvedValue(jsonRes({ ...makeRunning(), description: before }));
    render(<TimerWidget />);
    fireEvent.click(await screen.findByTestId('timer-widget-stop'));
    if (typed !== null) fireEvent.change(screen.getByTestId('timer-stop-description'), { target: { value: typed } });
    fireEvent.click(screen.getByTestId('timer-stop-submit'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/time-entries/stop', expect.anything()));
    const [, init] = fetchWithAuth.mock.calls.find(([url]) => url === '/time-entries/stop')!;
    expect(JSON.parse(init.body)).toEqual(body);
  });

  it('a note written elsewhere after the window was opened empty is not erased', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes(makeRunning()));
    render(<TimerWidget />);
    fireEvent.click(await screen.findByTestId('timer-widget-stop'));
    fetchWithAuth.mockResolvedValue(jsonRes({ ...makeRunning(), description: 'from the phone' }));
    await act(async () => { window.dispatchEvent(new CustomEvent(TIMER_CHANGED_EVENT)); });
    fireEvent.click(screen.getByTestId('timer-stop-submit'));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/time-entries/stop', expect.objectContaining({ body: '{}' })));
  });

  it('two quick presses stop once', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes(makeRunning()));
    render(<TimerWidget />);
    fireEvent.click(await screen.findByTestId('timer-widget-stop'));
    const submit = screen.getByTestId('timer-stop-submit');
    await act(async () => { submit.click(); submit.click(); });
    expect(fetchWithAuth.mock.calls.filter(([url]) => url === '/time-entries/stop')).toHaveLength(1);
  });

  it('refetches when breeze:timer-changed fires', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes(null));
    render(<TimerWidget />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(1));
    fetchWithAuth.mockResolvedValue(jsonRes(makeRunning()));
    act(() => { window.dispatchEvent(new CustomEvent(TIMER_CHANGED_EVENT)); });
    expect(await screen.findByTestId('timer-widget')).toBeTruthy();
  });
});


it('shows the resolved outcome and omits billing override when stopping without permission', async () => {
  canManageBilling = false;
  fetchWithAuth.mockResolvedValue(jsonRes({ ...makeRunning(), coverage: 'included', isBillable: true }));
  render(<TimerWidget />);
  fireEvent.click(await screen.findByTestId('timer-widget-stop'));
  expect(screen.getByTestId('timer-stop-outcome')).toBeInTheDocument();
  expect(screen.getByTestId('timer-stop-billable')).toBeDisabled();
  fireEvent.click(screen.getByTestId('timer-stop-submit'));
  await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/time-entries/stop', expect.objectContaining({ body: '{}' })));
});


it('shows the manager billable draft in the stop outcome', async () => {
  fetchWithAuth.mockResolvedValue(jsonRes({ ...makeRunning(), isBillable: true, coverage: 'included' }));
  render(<TimerWidget />);
  fireEvent.click(await screen.findByTestId('timer-widget-stop'));
  fireEvent.click(screen.getByTestId('timer-stop-billable'));
  expect(screen.getByTestId('timer-stop-outcome')).toHaveTextContent('Non-billable');
});

describe('a hidden tab', () => {
  let hidden = false;
  const show = (visible: boolean) => act(async () => {
    hidden = !visible;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  beforeEach(() => {
    vi.useFakeTimers();
    hidden = false;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('does not ask for the timer; shown again, it asks once and the elapsed time is right', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes(makeRunning()));
    render(<TimerWidget />);
    await wait(0);
    await show(false);
    await wait(10 * 60_000);
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);

    await show(true);
    expect(fetchWithAuth).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('timer-widget-elapsed').textContent).toMatch(/11:3\d/);
  });

  it('still shows an answer that was on its way when the tab was hidden', async () => {
    let answer!: (res: Response) => void;
    fetchWithAuth.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
    render(<TimerWidget />);
    await show(false);
    await act(async () => { answer(jsonRes(makeRunning())); });
    expect(screen.getByTestId('timer-widget')).toBeTruthy();
  });

  it('shown while offline, it asks again on the next interval', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes(makeRunning()));
    render(<TimerWidget />);
    await wait(0);
    await show(false);
    await wait(5 * 60_000);
    fetchWithAuth.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await show(true);
    await wait(60_000);
    expect(fetchWithAuth).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId('timer-widget')).toBeTruthy();
  });
});

describe('the window "Stop timer" while the person types', () => {
  const GONE = /This timer has already been stopped/;
  const readAgain = () => act(async () => { window.dispatchEvent(new CustomEvent(TIMER_CHANGED_EVENT)); });
  const text = () => screen.getByTestId('timer-stop-description');

  async function type() {
    const user = userEvent.setup();
    fetchWithAuth.mockResolvedValue(jsonRes(makeRunning()));
    render(<main><h1>Devices</h1><TimerWidget /></main>);
    (await screen.findByTestId('timer-widget-stop')).focus();
    await user.keyboard('{Enter}fixed');
    return user;
  }

  it.each([
    ['no answer', () => fetchWithAuth.mockRejectedValueOnce(new TypeError('Failed to fetch'))],
    ['an error of the server', () => fetchWithAuth.mockResolvedValue(jsonRes(null, 503))],
    ['an answer that is not JSON', () => fetchWithAuth.mockResolvedValue({ ok: true, status: 200, json: async () => { throw new SyntaxError('x'); } })],
  ])('stays after %s', async (_name, fail) => {
    const user = await type();
    fail();
    await readAgain();
    await user.keyboard(' it');
    expect(text()).toHaveValue('fixed it');
    expect(text()).toHaveFocus();
    expect(screen.queryByText(GONE)).toBeNull();
  });

  it('stays with typed text when the person presses beside it or on the button; Escape still closes it', async () => {
    const user = await type();
    await user.click(screen.getByRole('heading', { name: 'Devices' }));
    expect(text()).toHaveValue('fixed');
    await user.click(screen.getByTestId('timer-widget-stop'));
    expect(text()).toHaveValue('fixed');
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('timer-stop-popover')).toBeNull();
  });

  it('typed text stays when Escape is meant for something else on the page', async () => {
    const user = await type();
    const menu = document.createElement('button');
    document.body.append(menu);
    menu.focus();
    await user.keyboard('{Escape}');
    expect(text()).toHaveValue('fixed');
    menu.remove();
    // The focus went nowhere: the key is for the window again.
    expect(document.body).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('timer-stop-popover')).toBeNull();
  });

  it('typed text stays when something above took the Escape', async () => {
    const user = await type();
    const take = (event: KeyboardEvent) => event.preventDefault();
    window.addEventListener('keydown', take, true);
    await user.keyboard('{Escape}');
    window.removeEventListener('keydown', take, true);
    expect(text()).toHaveValue('fixed');
  });

  it('stays with a changed "Billable" too, and closes once that is changed back', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes(makeRunning()));
    render(<main><h1>Devices</h1><TimerWidget /></main>);
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('timer-widget-stop'));
    await user.click(screen.getByTestId('timer-stop-billable'));
    await user.click(screen.getByRole('heading', { name: 'Devices' }));
    expect(screen.getByTestId('timer-stop-billable')).toBeChecked();
    await user.click(screen.getByTestId('timer-stop-billable'));
    await user.click(screen.getByRole('heading', { name: 'Devices' }));
    expect(screen.queryByTestId('timer-stop-popover')).toBeNull();
  });

  it('untouched, a second press on the button closes it and does not open it again', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({ ...makeRunning(), description: 'saved before' }));
    render(<TimerWidget />);
    const user = userEvent.setup();
    const button = await screen.findByTestId('timer-widget-stop');
    await user.click(button);
    expect(text()).toHaveValue('saved before');
    await user.click(button);
    expect(screen.queryByTestId('timer-stop-popover')).toBeNull();
    expect(button).toHaveFocus();
    expect(button).toHaveAttribute('aria-expanded', 'false');
  });

  it('untouched, a press into Help closes it; with something typed it stays', async () => {
    const pressIntoHelp = async () => {
      await act(async () => {
        screen.getByTitle('Help').focus();
        window.dispatchEvent(new Event('blur'));
        await new Promise((done) => { setTimeout(done, 5); });
      });
    };
    fetchWithAuth.mockResolvedValue(jsonRes(makeRunning()));
    render(<><TimerWidget /><iframe title="Help" /></>);
    const user = userEvent.setup();
    const button = await screen.findByTestId('timer-widget-stop');
    await user.click(button);
    await pressIntoHelp();
    expect(screen.queryByTestId('timer-stop-popover')).toBeNull();
    await user.click(button);
    await user.type(text(), 'changed');
    await pressIntoHelp();
    expect(screen.getByTestId('timer-stop-popover')).toBeInTheDocument();
  });

  it('untouched, a press beside it closes it also when its timer is gone', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes(makeRunning()));
    render(<main><h1>Devices</h1><TimerWidget /></main>);
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('timer-widget-stop'));
    fetchWithAuth.mockResolvedValue(jsonRes(null));
    await readAgain();
    expect(screen.getByRole('status')).toHaveTextContent(GONE);
    await user.click(screen.getByRole('heading', { name: 'Devices' }));
    expect(screen.queryByTestId('timer-widget')).toBeNull();
  });

  it('stays when the timer was stopped somewhere else, says so, and saves nothing', async () => {
    const user = await type();
    const said = screen.getByRole('status');
    expect(said).toBeEmptyDOMElement();
    fetchWithAuth.mockResolvedValue(jsonRes(null));
    await readAgain();
    await user.keyboard(' it');
    expect(text()).toHaveValue('fixed it');
    expect(said).toHaveTextContent(GONE);
    const save = screen.getByTestId('timer-stop-submit');
    expect(save).toHaveAttribute('aria-disabled', 'true');
    save.focus();
    await user.keyboard('{Enter}');
    expect(fetchWithAuth).not.toHaveBeenCalledWith('/time-entries/stop', expect.anything());

    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('timer-widget')).toBeNull();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Devices' })).toHaveFocus());
  });

  it('without text it says only that the timer has been stopped, and follows what is typed', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes(makeRunning()));
    render(<main><h1>Devices</h1><TimerWidget /></main>);
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('timer-widget-stop'));
    await user.keyboard('  ');
    fetchWithAuth.mockResolvedValue(jsonRes(null));
    await readAgain();
    expect(screen.getByRole('status').textContent).toBe('This timer has already been stopped.');
    await user.keyboard('fixed');
    expect(screen.getByRole('status')).toHaveTextContent(/this text was not saved/);
  });

  it('without text it does not speak of text either when the answer to the stop was lost', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes(makeRunning()));
    render(<main><h1>Devices</h1><TimerWidget /></main>);
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('timer-widget-stop'));
    let stopped = false;
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url !== '/time-entries/stop') return jsonRes(stopped ? null : makeRunning());
      stopped = true;
      return jsonRes(null, 502);
    });
    await user.click(screen.getByTestId('timer-stop-submit'));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('This timer has already been stopped.'));
  });

  it('a stop refused because no timer runs is enough to know it, also when the next read fails', async () => {
    const user = await type();
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url !== '/time-entries/stop') return fetchWithAuth.mock.calls.some(([u]) => u === '/time-entries/stop') ? jsonRes(null, 503) : jsonRes(makeRunning());
      return { ok: false, status: 409, json: async () => ({ error: 'x', code: 'NO_RUNNING_TIMER' }) } as Response;
    });
    await user.click(screen.getByTestId('timer-stop-submit'));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(GONE));
    expect(text()).toHaveValue('fixed');
  });

  it('the clock of the header stands still once the timer is known to be gone, with the window still open', async () => {
    await type();
    fetchWithAuth.mockResolvedValue(jsonRes(null));
    await readAgain();
    const now = Date.now();
    const shown = screen.getByTestId('timer-widget-elapsed').textContent;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 60_000);
    await act(async () => { await new Promise((done) => setTimeout(done, 1100)); });
    expect(screen.getByTestId('timer-widget-elapsed')).toHaveTextContent(shown!);
    clock.mockRestore();
  });

  it('never gives the text to another timer that was started meanwhile', async () => {
    const user = await type();
    fetchWithAuth.mockResolvedValue(jsonRes({ ...makeRunning(), id: 'te-2', ticketNumber: 'T-2' }));
    await readAgain();
    expect(text()).toHaveValue('fixed');
    expect(screen.getByRole('status')).toHaveTextContent(GONE);
    await user.click(screen.getByTestId('timer-stop-submit'));
    expect(fetchWithAuth).not.toHaveBeenCalledWith('/time-entries/stop', expect.anything());
    await user.click(screen.getByTestId('timer-stop-cancel'));
    expect(screen.getByTestId('timer-widget-ticket')).toHaveTextContent('T-2');
    expect(screen.getByTestId('timer-widget-stop')).toHaveFocus();
  });

  it('asks once more before it stops: the window may not know yet of another timer', async () => {
    const user = await type();
    fetchWithAuth.mockResolvedValue(jsonRes({ ...makeRunning(), id: 'te-2' }));
    await user.click(screen.getByTestId('timer-stop-submit'));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(GONE));
    expect(fetchWithAuth).not.toHaveBeenCalledWith('/time-entries/stop', expect.anything());
    expect(text()).toHaveValue('fixed');
  });

  it.each([
    ['the connection', () => { throw new TypeError('Failed to fetch'); }],
    ['a gateway', () => jsonRes(null, 502)],
  ])('does not say "not saved" when %s lost the answer to the stop', async (_name, lose) => {
    const user = await type();
    let stopped = false;
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url !== '/time-entries/stop') return jsonRes(stopped ? null : makeRunning());
      stopped = true;
      return lose();
    });
    await user.click(screen.getByTestId('timer-stop-submit'));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/may already be saved/));
    expect(screen.queryByText(GONE)).toBeNull();
    expect(text()).toHaveValue('fixed');
  });

  it('a refused stop keeps the window, the text and the focus', async () => {
    const user = await type();
    fetchWithAuth.mockImplementation(async (url: string) =>
      url === '/time-entries/stop' ? jsonRes(null, 500) : jsonRes(makeRunning()));
    screen.getByTestId('timer-stop-submit').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByTestId('timer-stop-submit')).not.toHaveAttribute('aria-disabled', 'true'));
    expect(screen.getByTestId('timer-stop-submit')).toHaveFocus();
    expect(text()).toHaveValue('fixed');
  });

  it('a second press while it saves sends nothing; afterwards the focus is on the heading', async () => {
    const user = await type();
    let answer: ((res: Response) => void) | undefined;
    fetchWithAuth.mockImplementation((url: string) =>
      url === '/time-entries/stop'
        ? new Promise<Response>((resolve) => { answer = resolve; })
        : Promise.resolve(jsonRes(answer ? null : makeRunning())));
    screen.getByTestId('timer-stop-submit').focus();
    await user.keyboard('{Enter}{Enter}');
    await waitFor(() => expect(answer).toBeDefined());
    // The poll may find no timer before the answer to the stop is here.
    await readAgain();
    expect(screen.queryByText(GONE)).toBeNull();
    expect(fetchWithAuth.mock.calls.filter(([url]) => url === '/time-entries/stop')).toHaveLength(1);
    await act(async () => { answer!(jsonRes({ id: 'te-1' })); });
    expect(screen.queryByTestId('timer-widget')).toBeNull();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Devices' })).toHaveFocus());
  });

  it('an older answer that arrives late does not count', async () => {
    await type();
    let late!: (res: Response) => void;
    fetchWithAuth.mockReturnValueOnce(new Promise<Response>((resolve) => { late = resolve; }));
    await readAgain();
    await readAgain();
    await act(async () => { late(jsonRes(null)); });
    expect(screen.queryByText(GONE)).toBeNull();
  });
});

describe('in a narrow window', () => {
  const original = window.matchMedia;
  beforeEach(() => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  });
  afterEach(() => { window.matchMedia = original; vi.useRealTimers(); });
  const started = (secondsAgo: number) => ({ ...makeRunning(), startedAt: new Date(Date.now() - secondsAgo * 1000).toISOString() });

  it('is one button with the clock, and the window it opens has the time and the ticket', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes(started(4320)));
    render(<TimerWidget />);
    const button = await screen.findByTestId('timer-widget-stop');
    expect(screen.getAllByRole('button')).toEqual([button]);
    expect(screen.queryByRole('link')).toBeNull();
    await waitFor(() => expect(button).toHaveTextContent(/1:12:0\d/));
    fireEvent.click(button);
    const stop = screen.getByRole('dialog', { name: 'Stop timer' });
    expect(stop).toHaveTextContent(/1:12:0\d/);
    expect(screen.getByRole('link', { name: 'T-2026-0042' })).toHaveAttribute('href', '/tickets/tk-1');
    expect(stop).toContainElement(screen.getByRole('link'));
    expect(screen.getByTestId('timer-stop-description')).toHaveFocus();
  });

  it('has a name that changes with the minute, not with the second', async () => {
    vi.useFakeTimers();
    fetchWithAuth.mockResolvedValue(jsonRes(started(4320)));
    render(<TimerWidget />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const button = screen.getByTestId('timer-widget-stop');
    expect(button).toHaveAccessibleName('Timer running, 1 hour 12 minutes');
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(button).toHaveTextContent('1:12:30');
    expect(button).toHaveAccessibleName('Timer running, 1 hour 12 minutes');
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(button).toHaveAccessibleName('Timer running, 1 hour 13 minutes');
  });

  it('names a timer that has just started, and a full hour', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes(started(5)));
    const { unmount } = render(<TimerWidget />);
    expect(await screen.findByRole('button', { name: 'Timer running, 0 minutes' })).toBeInTheDocument();
    unmount();
    fetchWithAuth.mockResolvedValue(jsonRes(started(3600)));
    render(<TimerWidget />);
    expect(await screen.findByRole('button', { name: 'Timer running, 1 hour' })).toBeInTheDocument();
  });

  it('the ticket in the window closes it, but never with text that is not saved', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes(started(90)));
    render(<div onClick={(e) => e.preventDefault()}><TimerWidget /></div>);
    fireEvent.click(await screen.findByTestId('timer-widget-stop'));
    fireEvent.change(screen.getByTestId('timer-stop-description'), { target: { value: 'fixed' } });
    fireEvent.click(screen.getByTestId('timer-widget-ticket'));
    expect(screen.getByTestId('timer-stop-description')).toHaveValue('fixed');
    fireEvent.change(screen.getByTestId('timer-stop-description'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('timer-widget-ticket'));
    expect(screen.queryByTestId('timer-stop-popover')).toBeNull();
  });

  it('shows no time of another timer in a window whose timer is gone', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes(started(4320)));
    render(<TimerWidget />);
    fireEvent.click(await screen.findByTestId('timer-widget-stop'));
    fetchWithAuth.mockResolvedValue(jsonRes({ ...started(60), id: 'te-2', ticketId: 'tk-2', ticketNumber: 'T-2' }));
    await act(async () => { window.dispatchEvent(new CustomEvent(TIMER_CHANGED_EVENT)); });
    await waitFor(() => expect(screen.getByTestId('timer-widget-stop')).toHaveTextContent(/01:0\d/));
    const stop = screen.getByRole('dialog');
    expect(stop).not.toHaveTextContent(/\d:\d\d/);
    expect(stop).toHaveTextContent('T-2026-0042');
  });
});

describe('the text of a timer that still runs', () => {
  const text = () => screen.getByTestId('timer-stop-description');
  const clock = () => screen.getByTestId('timer-widget-stop');
  const closing = () => {
    const event = new Event('beforeunload', { cancelable: true });
    act(() => { window.dispatchEvent(event); });
    return event.defaultPrevented;
  };

  async function typeAndCancel() {
    const user = userEvent.setup();
    fetchWithAuth.mockResolvedValue(jsonRes(makeRunning()));
    const view = render(<main><h1>Devices</h1><TimerWidget /></main>);
    await user.click(await screen.findByTestId('timer-widget-stop'));
    await user.type(text(), 'fixed it');
    await user.click(screen.getByTestId('timer-stop-billable'));
    await user.click(screen.getByTestId('timer-stop-cancel'));
    return { user, view };
  }

  it('is there again after Cancel, with "Billable"', async () => {
    const { user } = await typeAndCancel();
    await user.click(clock());
    expect(text()).toHaveValue('fixed it');
    expect(screen.getByTestId('timer-stop-billable')).toBeChecked();
  });

  it('is there again after Escape, and after a page that has no header', async () => {
    const { user, view } = await typeAndCancel();
    await user.click(clock());
    await user.type(text(), ' twice{Escape}');
    view.unmount();
    render(<TimerWidget />);
    await user.click(await screen.findByTestId('timer-widget-stop'));
    expect(text()).toHaveValue('fixed it twice');
  });

  it('changed back, it is not kept', async () => {
    const { user } = await typeAndCancel();
    await user.click(clock());
    await user.clear(text());
    await user.click(screen.getByTestId('timer-stop-billable'));
    await user.click(screen.getByTestId('timer-stop-cancel'));
    expect(closing()).toBe(false);
    await user.click(clock());
    expect(text()).toHaveValue('');
  });

  it('a note saved elsewhere meanwhile stands before it', async () => {
    const { user } = await typeAndCancel();
    fetchWithAuth.mockResolvedValue(jsonRes({ ...makeRunning(), description: 'called first' }));
    await act(async () => { window.dispatchEvent(new CustomEvent(TIMER_CHANGED_EVENT)); });
    await user.click(clock());
    expect(text()).toHaveValue('called first\nfixed it');
  });

  it('goes with its timer, also when that one is seen again', async () => {
    const { user } = await typeAndCancel();
    for (const answer of [{ ...makeRunning(), id: 'te-2' }, makeRunning()]) {
      fetchWithAuth.mockResolvedValue(jsonRes(answer));
      await act(async () => { window.dispatchEvent(new CustomEvent(TIMER_CHANGED_EVENT)); });
      await user.click(clock());
      expect(text()).toHaveValue('');
      await user.click(clock());
    }
  });

  it('goes at sign-out: the next person, and the same one signed in again, do not find it', async () => {
    const { user, view } = await typeAndCancel();
    session.is(null);
    // An ended session loads the sign-in page at once, before the header is drawn again.
    expect(closing()).toBe(false);
    view.unmount();
    act(() => session.is('u-1'));
    render(<TimerWidget />);
    await user.click(await screen.findByTestId('timer-widget-stop'));
    expect(text()).toHaveValue('');
  });

  it('asks only when the page goes for good, with the window open or closed', async () => {
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const { user } = await typeAndCancel();
    expect(closing()).toBe(true);
    await user.click(clock());
    expect(closing()).toBe(true);
    const link = document.createElement('a');
    link.href = '/alerts';
    const followed = vi.fn((event: Event) => event.preventDefault());
    link.addEventListener('click', followed);
    document.body.append(link);
    await user.click(link);
    link.remove();
    expect(followed).toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
    ask.mockRestore();
  });

  it('saved, nothing is kept and nothing is asked', async () => {
    const { user } = await typeAndCancel();
    await user.click(clock());
    fetchWithAuth.mockImplementation(async (url: string) => jsonRes(url.endsWith('/stop') ? { id: 'te-1' } : fetchWithAuth.mock.calls.some(([u]) => String(u).endsWith('/stop')) ? null : makeRunning()));
    await user.click(screen.getByTestId('timer-stop-submit'));
    await waitFor(() => expect(screen.queryByTestId('timer-widget')).toBeNull());
    expect(closing()).toBe(false);
  });
});
