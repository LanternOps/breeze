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
  outstandingFiles: 3, lastAdvanceAt: '2026-01-01T12:00:00Z', nextEligibleAt: null, liveRoots: null, restartedFromBytes: null,
};
function row(changes: Partial<SeedSeries> = {}, canExecute = true) {
  return <SeedSeriesRow series={{ ...series, ...changes }} canExecute={canExecute} onRefresh={refresh} />;
}
beforeEach(() => vi.resetAllMocks());

describe('large backups in parts', () => {
  it('shows the active phase, restore time and saved totals without a percentage or file list', () => {
    const view = render(row({laterSeries: true, jobPhase: 'checking', restorePointAt: '2026-12-20T12:34:00Z'}));
    expect(screen.getByRole('heading')).toHaveTextContent(/Large backup in parts.*Checking files/);
    expect(screen.getByTestId('parts-restore')).toHaveTextContent(/complete backup from .*2026.*:34/);
    expect(screen.getByTestId('seed-coverage')).toHaveTextContent(/1.00 KB.*including unchanged files/);
    expect(screen.getByTestId('seed-files')).toHaveTextContent('12');
    expect(screen.queryByTestId('seed-outstanding')).toBeNull();
    expect(view.container.textContent).not.toMatch(/%|checkpoint|seeding/i);
    view.rerender(row());
    expect(screen.getByRole('heading')).toHaveTextContent('Seeding');
    expect(screen.getByTestId('seed-outstanding')).toBeVisible();
    expect(screen.getByTestId('seed-coverage')).toHaveTextContent('50%');
  });

  it('omits the restore claim when there is no usable restore point', () => {
    render(row({laterSeries: true, restorePointAt: null}));
    expect(screen.queryByTestId('parts-restore')).toBeNull();
    expect(screen.getByTestId('seed-series')).not.toHaveTextContent('previous complete backup for restores');
  });

  it('does not turn unreported coverage into zero or show a blank restore date', () => {
    render(row({laterSeries: true, restorePointAt: '', bytesCovered: null, filesCovered: null, lastAdvanceAt: null}));
    expect(screen.queryByTestId('seed-coverage')).toBeNull();
    expect(screen.queryByTestId('seed-files')).toBeNull();
    expect(screen.getByTestId('parts-restore')).toHaveTextContent('previous complete backup for restores');
  });

  it('distinguishes verification from a scheduled wait and labels provisional coverage', () => {
    render(row({laterSeries: true, bytesRecalculating: true, pendingSince: '2026-12-18T12:00:00Z'}));
    expect(screen.getByTestId('seed-phase')).toHaveTextContent('Breeze is verifying the backup');
    expect(screen.getByTestId('seed-coverage')).toHaveTextContent('recalculating');
  });

  it.each([['not_converging', 'some files could not be read'], ['no_promotion_72h', '72 hours']])(
    'keeps the reason for a later stall (%s)', (holdReason, reason) => {
      render(row({laterSeries: true, hold: 'stalled', holdReason}));
      expect(screen.getByTestId('seed-hold')).toHaveTextContent(reason);
    });

  it('shows when the next part can start without inventing a restore date', () => {
    render(row({laterSeries: true, nextEligibleAt: '2099-01-03T12:00:00Z'}));
    expect(screen.getByTestId('seed-phase')).toHaveTextContent('Waiting for the next run');
    expect(screen.getByTestId('parts-restore')).toHaveTextContent('previous complete backup for restores');
    expect(screen.getByTestId('seed-next')).toHaveTextContent('Jan 3');
  });

  it('reports only the wait when the backup window is closed', () => {
    render(row({laterSeries: true, hold: 'waiting_for_window'}));
    expect(screen.getByTestId('seed-hold')).toHaveTextContent(/^Waiting for the backup window\.$/);
  });

  it.each(['paused', 'stalled', 'unsupported_destination', 'helper_downgraded'] as const)(
    'explains ordinary backups during %s', hold => {
      render(row({laterSeries: true, hold}));
      expect(screen.getByTestId('seed-hold')).toHaveTextContent('Ordinary backups continue.');
      if (hold === 'stalled') expect(screen.getByTestId('seed-hold')).toHaveTextContent('This backup stopped making progress in parts.');
      expect(screen.getByTestId('seed-series')).not.toHaveTextContent(/seeding|checkpoint/i);
    });

  it.each(['pause', 'resume'])('can %s just the parts', async action => {
    request.mockResolvedValue(Response.json({}));
    render(row({laterSeries: true, hold: action === 'pause' ? null : 'paused'}));
    const button = screen.getByTestId('seed-' + action);
    expect(button).toHaveAccessibleName(/backup in parts/i);
    fireEvent.click(button);
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(request).toHaveBeenCalledWith('/backup/seed-series/s1/' + action, {method: 'POST'});
    expect(showToast).toHaveBeenCalledWith({type: 'success', message: expect.stringMatching(/backup in parts/i)});
  });
});

describe('checkpoint coverage', () => {
  it.each([
    [0, 24, '0 / 24'],
    [9, 24, '9 / 24'],
    [10, 10, '10 / 10'],
    [undefined, 24, '12 / 24'],
    [undefined, 10, '10 / 10'],
  ] as const)('uses file coverage %s with inventory %s', (filesCoveredOnly, filesInventoried, expected) => {
    render(row({ filesCoveredOnly, filesInventoried, phase: 'reconciling' }));
    expect(screen.getByText('Files covered: ' + expected)).toBeVisible();
  });

  it('shows the running phase and time left during a wait', () => {
    const view = render(row());
    expect(screen.getByTestId('seed-phase')).toHaveTextContent('Backing up files');
    view.rerender(row({ jobPhase: 'checking' }));
    expect(screen.getByTestId('seed-phase')).toHaveTextContent('Checking files');
    view.rerender(row({ jobPhase: 'checking', phaseFiles: 1234 }));
    expect(screen.getByTestId('seed-phase')).toHaveTextContent('Files checked: 1,234');
    view.rerender(row({ jobPhase: 'waiting_for_previous_writer', writerWaitUntil: new Date(Date.now() + 300000).toISOString() }));
    expect(screen.getByTestId('seed-phase')).toHaveTextContent(/session to end.*up to 5 min left/);
    view.rerender(row({ jobPhase: 'publishing' }));
    expect(screen.getByTestId('seed-phase')).toHaveTextContent('Publishing backup');
  });

  it('marks previous coverage as provisional until a lower current figure arrives', () => {
    const view = render(row({ bytesRecalculating: true }));
    expect(screen.getByTestId('seed-coverage')).toHaveTextContent('1.00 KB backed up (recalculating)');
    view.rerender(row({ bytesCovered: 512 }));
    expect(screen.getByTestId('seed-coverage')).toHaveTextContent('25% of 2.00 KB backed up');
  });

  it('shows the reported writer wait without an estimated time', () => {
    render(row({writerPhase: 'waiting_for_previous_writer'}));
    expect(screen.getByText("Waiting for the previous backup run's session to end")).toBeVisible();
  });

  it('shows promoted coverage, checkpoint times and notices', () => {
    render(row({ lastAdvanceAt: '2026-01-02T12:00:00Z', nextEligibleAt: '2099-01-03T12:00:00Z',
      liveRoots: 1, restartedFromBytes: 4096 }));
    expect(screen.getByText(/50% of 2.00 KB backed up/)).toBeVisible();
    expect(screen.getByText('Files covered: 12 / 24')).toBeVisible();
    expect(screen.getByTestId('seed-last')).toHaveTextContent(/Jan 2/);
    expect(screen.getByTestId('seed-next')).toHaveTextContent(/Jan 3/);
    expect(screen.getByTestId('seed-live')).toHaveTextContent(/read live/);
    expect(screen.getByTestId('seed-restarted')).toHaveTextContent(/4.00 KB/);
  });
  it('rounds 99.9% down and hides past eligibility', () => {
    render(row({ bytesCovered: 999, bytesInventoried: 1000, nextEligibleAt: '2020-01-03T12:00:00Z' }));
    expect(screen.getByTestId('seed-coverage')).toHaveTextContent('99%');
    expect(screen.queryByTestId('seed-next')).toBeNull();
  });
  it('names each backup mode, including the implicit file mode', () => {
    render(<>{row()}{row({ id: 's2', backupMode: 'system_image' })}</>);
    expect(screen.getByRole('heading', { name: /File backup/ })).toBeVisible();
    expect(screen.getByRole('heading', { name: /System image backup/ })).toBeVisible();
  });
  it('omits unknown totals and absent notices', () => {
    const view = render(row({ inventoryComplete: false, phase: 'inventorying', lastAdvanceAt: null }));
    expect(screen.getByText(/Counting files/)).toBeVisible();
    expect(view.container.textContent).not.toContain('%');
    for (const id of ['last', 'next', 'live', 'restarted']) expect(screen.queryByTestId('seed-' + id)).toBeNull();
    expect(screen.queryByTestId('seed-outstanding')).toBeNull();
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
    expect(screen.getByTestId('seed-truncated')).toHaveTextContent('This list may be incomplete.');
    expect(screen.getByText('<b>0').closest('[aria-live], [role="status"]')).toBeNull();
    expect(screen.getByTestId('seed-truncated').closest('[aria-live="polite"]')).not.toBeNull();
    view.rerender(row({ lastAdvanceAt: '2026-01-02T12:00:00Z' }));
    expect(screen.queryByText('<b>0')).toBeNull();
  });
  it('skips the manifest when the count is zero', () => {
    render(row({ outstandingFiles: 0 }));
    toggle();
    expect(request).not.toHaveBeenCalled();
    expect(screen.getByTestId('seed-empty')).toHaveTextContent('No files were left out');
  });
  it('does not claim an empty or capped list when the manifest is inconclusive', async () => {
    request.mockResolvedValue(Response.json({ data: [], truncated: true }));
    render(row({ outstandingFiles: null }));
    toggle();
    expect(await screen.findByTestId('seed-truncated')).toHaveTextContent('This list may be incomplete.');
    expect(screen.queryByTestId('seed-empty')).toBeNull();
  });
  it('does not deny left-out files when the list is empty but the count is not', async () => {
    request.mockResolvedValue(Response.json({ data: [], truncated: false }));
    render(row({ outstandingFiles: 3 }));
    toggle();
    expect(await screen.findByTestId('seed-truncated')).toHaveTextContent('This list may be incomplete.');
    expect(screen.queryByTestId('seed-empty')).toBeNull();
  });
  it('reports the limit when the truncated response contains 100 files', async () => {
    const data = Array.from({ length: 100 }, (_, i) => ({ path: String(i), reason: 'unreadable' }));
    request.mockResolvedValue(Response.json({ data, truncated: true }));
    render(row({ outstandingFiles: 101 }));
    toggle();
    expect(await screen.findByTestId('seed-truncated')).toHaveTextContent('first 100');
  });
  it('announces successful loading without reading paths', async () => {
    request.mockResolvedValue(Response.json({ data: [{ path: 'example', reason: 'unreadable' }], truncated: false }));
    render(row({ outstandingFiles: 1 }));
    toggle();
    expect(await screen.findByText('File list loaded.')).toHaveAttribute('data-testid', 'seed-loaded');
    expect(screen.getByText('example').closest('[aria-live], [role="status"]')).toBeNull();
  });
  it.each([[200, /No files were left out/], [422, /multiple parts/], [502, /Could not load/], [429, /Try again/]] as const)(
    'handles %s', async (status, message) => {
      request.mockResolvedValue(Response.json({ data: [], truncated: false }, { status }));
      render(row({ outstandingFiles: null }));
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
    ['paused', 'seeding_disabled', 'Seeding is turned off.'],
    ['paused', 'operator', 'Seeding paused'],
    ['unsupported_destination', null, 'This destination does not support seeding.'],
  ] as const)('describes %s (%s)', (hold, holdReason, message) => {
    render(row({ hold, holdReason }));
    expect(screen.getByTestId('seed-hold')).toHaveTextContent(message);
  });

  it('offers no hold changes while seeding is turned off', () => {
    render(row({ hold: 'paused', holdReason: 'seeding_disabled' }));
    expect(screen.queryByTestId('seed-resume')).toBeNull();
    expect(screen.queryByTestId('seed-pause')).toBeNull();
  });

  it('keeps the action disabled until the refreshed state arrives', async () => {
    request.mockResolvedValue(Response.json({}));
    let finish!: () => void;
    refresh.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    render(row());
    const button = screen.getByTestId('seed-pause');
    fireEvent.click(button);
    await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    expect(button).toBeDisabled();
    finish();
    await waitFor(() => expect(button).toBeEnabled());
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
