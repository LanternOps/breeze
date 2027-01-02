import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';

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
vi.mock('../../stores/auth', () => ({ fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));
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

beforeEach(() => fetchWithAuth.mockReset());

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
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ id: 'te-1' }))
      .mockResolvedValueOnce(jsonRes(null));
    fireEvent.click(screen.getByTestId('timer-stop-submit'));
    await waitFor(() => {
      expect(fetchWithAuth).toHaveBeenCalledWith('/time-entries/stop', expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ description: 'fixed it', isBillable: true })
      }));
    });
    await waitFor(() => expect(screen.queryByTestId('timer-widget')).toBeNull());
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
