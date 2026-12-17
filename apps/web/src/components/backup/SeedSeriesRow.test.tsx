import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { SeedSeriesRow, type SeedSeries } from './SeedSeriesRow';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
const request = vi.mocked(fetchWithAuth);
const refresh = vi.fn();
const series: SeedSeries = {
  id: 's1', deviceId: 'd1', backupMode: null, phase: 'seeding', hold: null, holdReason: null,
  inventoryComplete: true, bytesInventoried: 2048, bytesCovered: 1024, filesCovered: 12, filesInventoried: 24,
  outstandingFiles: 3, lastAdvanceAt: null, nextEligibleAt: null, liveRoots: null, restartedFromBytes: null,
};
function row(changes: Partial<SeedSeries> = {}, canExecute = true) {
  return <SeedSeriesRow series={{ ...series, ...changes }} canExecute={canExecute} onRefresh={refresh} />;
}
beforeEach(() => vi.resetAllMocks());

describe('checkpoint coverage', () => {
  it('shows promoted coverage, checkpoint times and notices', () => {
    render(row({ lastAdvanceAt: '2026-01-02T12:00:00Z', nextEligibleAt: '2026-01-03T12:00:00Z',
      liveRoots: 1, restartedFromBytes: 4096 }));
    expect(screen.getByText(/50% of 2.00 KB backed up/)).toBeVisible();
    expect(screen.getByText('Files covered: 12 / 24')).toBeVisible();
    expect(screen.getByTestId('seed-last')).toHaveTextContent(/Jan 2/);
    expect(screen.getByTestId('seed-next')).toHaveTextContent(/Jan 3/);
    expect(screen.getByTestId('seed-live')).toHaveTextContent(/read live/);
    expect(screen.getByTestId('seed-restarted')).toHaveTextContent(/4.00 KB/);
  });
  it('omits unknown totals and absent notices', () => {
    const view = render(row({ inventoryComplete: false, phase: 'inventorying' }));
    expect(screen.getByText(/Counting files/)).toBeVisible();
    expect(view.container.textContent).not.toContain('%');
    for (const id of ['last', 'next', 'live', 'restarted']) expect(screen.queryByTestId('seed-' + id)).toBeNull();
    view.rerender(row({ bytesInventoried: 0, phase: 'reconciling' }));
    expect(screen.getByText(/Checking for changes/)).toBeVisible();
    expect(view.container.textContent).not.toContain('%');
  });
  it.each([['not_converging', /remaining data/], ['no_promotion_72h', /72 hours/]] as const)(
    'explains stall %s', (holdReason, message) => {
      render(row({ hold: 'stalled', holdReason }));
      expect(screen.getByTestId('seed-hold')).toHaveTextContent(message);
    });
});

describe('outstanding files', () => {
  const toggle = () => fireEvent.click(screen.getByTestId('seed-outstanding'));
  it('reads on demand, renders paths as text and discards the list at the next checkpoint', async () => {
    request.mockResolvedValue(Response.json({ truncated: true, data:
      ['unreadable', 'too_large_for_session', 'set_aside_after_crashes'].map((reason, i) => ({ path: '<b>' + i, reason })) }));
    const view = render(row());
    expect(request).not.toHaveBeenCalled();
    toggle();
    expect(screen.getByTestId('seed-loading')).toBeVisible();
    expect(await screen.findByText('<b>0')).toBeVisible();
    expect(request).toHaveBeenCalledWith('/backup/seed-series/s1/outstanding', expect.anything());
    expect(screen.getByText(/Could not read/)).toBeVisible();
    expect(screen.getByText(/Too large/)).toBeVisible();
    expect(screen.getByText(/crashes/)).toBeVisible();
    expect(screen.getByText(/first 100/)).toBeVisible();
    view.rerender(row({ lastAdvanceAt: '2026-01-02T12:00:00Z' }));
    expect(screen.queryByText('<b>0')).toBeNull();
  });
  it.each([[200, /No outstanding/], [422, /multiple parts/], [502, /Could not load/], [429, /Try again/]] as const)(
    'handles %s', async (status, message) => {
      request.mockResolvedValue(Response.json({ data: [], truncated: false }, { status }));
      render(row());
      toggle();
      expect(await screen.findByText(message)).toBeVisible();
      toggle();
      expect(screen.queryByText(message)).toBeNull();
    });
});

describe('series controls', () => {
  it('hides mutations without execute permission', () => {
    render(row({}, false));
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });
  it.each([null, 'paused', 'stalled', 'unsupported_destination'] as const)('changes hold %s', async hold => {
    request.mockResolvedValue(Response.json(hold ? {} : { warning: 'stop failed' }));
    render(row({ hold }));
    const action = hold ? 'resume' : 'pause';
    const button = screen.getByTestId('seed-' + action);
    fireEvent.click(button);
    expect(button).toBeDisabled();
    await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    expect(request).toHaveBeenCalledWith('/backup/seed-series/s1/' + action, { method: 'POST' });
    if (!hold) expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/could not stop/) }));
  });
  it.each([
    ['waiting_for_window', null, 'Waiting for the backup window'],
    ['helper_downgraded', null, 'The installed backup helper no longer supports seeding.'],
    ['paused', 'seeding_disabled', 'Seeding is disabled.'],
    ['paused', 'operator', 'Seeding paused'],
    ['unsupported_destination', null, 'This destination does not support seeding.'],
  ] as const)('describes %s (%s)', (hold, holdReason, message) => {
    render(row({ hold, holdReason }));
    expect(screen.getByTestId('seed-hold')).toHaveTextContent(message);
  });

  it('handles a stale series without reporting success', async () => {
    request.mockResolvedValue(Response.json({ error: 'Series cannot be changed in its current state' }, { status: 409 }));
    render(row());
    fireEvent.click(screen.getByTestId('seed-pause'));
    await waitFor(() => expect(showToast).toHaveBeenCalledOnce());
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/Refresh/) }));
    expect(refresh).not.toHaveBeenCalled();
  });

  it('explains the MFA sign-in requirement once without changing state', async () => {
    request.mockResolvedValue(Response.json({ code: 'MFA_REQUIRED', error: 'MFA required' }, { status: 403 }));
    render(row());
    fireEvent.click(screen.getByTestId('seed-pause'));
    await waitFor(() => expect(showToast).toHaveBeenCalledOnce());
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/Sign in again/) }));
    expect(refresh).not.toHaveBeenCalled();
  });
});
