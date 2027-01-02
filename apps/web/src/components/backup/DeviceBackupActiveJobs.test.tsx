import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActiveBackupJob } from '@breeze/shared';

import DeviceBackupActiveJobs from './DeviceBackupActiveJobs';

const NOW = new Date('2026-11-05T12:00:00.000Z');

type Job = ActiveBackupJob & { seedSeriesId?: string | null };
const job = (overrides: Partial<Job> = {}): Job => ({
  id: 'job-running',
  status: 'running',
  backupMode: 'file',
  backupType: 'file',
  createdAt: '2026-11-05T11:00:00.000Z',
  startedAt: '2026-11-05T11:50:00.000Z',
  totalSize: 4_000_000,
  transferredSize: 1_000_000,
  fileCount: 10,
  totalFiles: 40,
  lastProgressAt: '2026-11-05T11:59:50.000Z',
  lastKeepaliveAt: '2026-11-05T11:59:50.000Z',
  resumedAt: null,
  ...overrides,
});

describe('DeviceBackupActiveJobs', () => {
  it('shows logical progress when all completed files were reused', () => {
    render(<DeviceBackupActiveJobs jobs={[job({ phase: 'uploading', transferredSize: 0, bytesProcessed: 3000000, verifiedSize: 100 })]} />);
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '75');
    // Speed is measured from bytes worked through, so a run that only reuses
    // files still gets a time estimate.
    expect(screen.getByTestId('device-backup-active-job-eta')).toBeVisible();
  });

  it('says why a run began again, and what helps', () => {
    render(<DeviceBackupActiveJobs jobs={[job({ startedOver: true }), job({ id: 'job-2' })]} />);
    const [first, second] = screen.getAllByTestId('device-backup-active-job');
    expect(within(first!).getByTestId('unfinished-backup-notice')).toHaveTextContent(/more than 4\.5 days old.*started again from the beginning.*What helps/);
    expect(within(second!).queryByTestId('unfinished-backup-notice')).toBeNull();
  });

  it.each([
    ['scanning', 'Files scanned: 1,234'],
    ['checking', 'Files checked: 1,234'],
  ] as const)('labels the independent %s count', (phase, label) => {
    render(<DeviceBackupActiveJobs jobs={[job({ phase, phaseFiles: 1234, verifiedSize: phase === 'checking' ? 1024 : null, fileCount: null, transferredSize: 0 })]} />);
    expect(screen.getByText(label)).toBeVisible();
    expect(screen.getByRole('progressbar')).not.toHaveAttribute('aria-valuenow');
  });

  it.each([
    ['preparing', 'Downloading the previous backup’s file list'],
    ['inventorying', 'Counting files'],
    ['scanning', 'Scanning files'],
    ['checking', 'Checking files'],
    ['recovering', 'Checking data already uploaded'],
    ['uploading', 'Uploading'],
    ['publishing', 'Publishing backup'],
  ] as const)('prefers %s over inferred resume progress', (phase, label) => {
    render(<DeviceBackupActiveJobs jobs={[job({ phase, seedSeriesId: 's', transferredSize: 0, totalSize: null, resumedAt: NOW.toISOString() })]} />);
    expect(screen.getByTestId('device-backup-active-job-phase')).toHaveTextContent(label);
  });

  it.each([
    ['scanning', null],
    ['checking', 5000],
  ] as const)('shows a file count without an upload percentage while %s', (phase, totalFiles) => {
    render(<DeviceBackupActiveJobs jobs={[job({ phase, transferredSize: 0, fileCount: 1234, totalFiles })]} />);
    expect(screen.getByText('Files: 1,234')).toBeVisible();
    expect(screen.getByRole('progressbar')).not.toHaveAttribute('aria-valuenow');
    expect(screen.queryByText(/0 B of/)).toBeNull();
  });

  it('shows the reported wait and minutes left', () => {
    render(<DeviceBackupActiveJobs jobs={[job({
      phase: 'waiting_for_previous_writer', writerWaitUntil: '2026-11-05T12:05:00.000Z',
    })]} />);
    expect(screen.getByTestId('device-backup-active-job-phase')).toHaveTextContent(/session to end/);
    expect(screen.getByTestId('device-backup-active-job-wait')).toHaveTextContent('up to 5 min left');
  });

  it('shows the reported writer wait without an estimated time', () => {
    render(<DeviceBackupActiveJobs jobs={[job({writerPhase:'waiting_for_previous_writer'})]} />);
    expect(screen.getByText("Waiting for the previous backup run's session to end")).toBeVisible();
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows uploads separately without a percentage or ETA for only the job linked to a series', () => {
    render(<DeviceBackupActiveJobs jobs={[
      job({ seedSeriesId: 'series' }),
      job({ id: 'ordinary', seedSeriesId: null }),
      job({ id: 'image', backupMode: 'system_image' }),
    ]} />);
    const [seed, ordinary, image] = screen.getAllByTestId('device-backup-active-job');
    expect(within(seed!).getByText('Uploading')).toBeTruthy();
    expect(seed!.textContent).not.toContain('%');
    expect(within(seed!).queryByTestId('device-backup-active-job-eta')).toBeNull();
    expect(ordinary!.textContent).toContain('25%');
    expect(within(ordinary!).getByTestId('device-backup-active-job-eta')).toBeTruthy();
    expect(within(image!).getByTestId('device-backup-active-job-eta')).toBeTruthy();
  });

  it('distinguishes a seed upload from a scan before the total is known', () => {
    render(<DeviceBackupActiveJobs jobs={[job({ seedSeriesId: 'series', totalSize: null })]} />);
    expect(screen.getByText('Uploading')).toBeTruthy();
    expect(screen.getByRole('progressbar').hasAttribute('aria-valuenow')).toBe(false);
  });

  it('renders nothing without jobs', () => {
    const { container } = render(<DeviceBackupActiveJobs jobs={[]} />);
    expect(container.innerHTML).toBe('');
  });

  it('renders two cards running-first with phases', () => {
    // The API already orders running first; the component must keep that order.
    render(
      <DeviceBackupActiveJobs
        jobs={[
          job(),
          job({
            id: 'job-pending',
            status: 'pending',
            backupMode: 'system_image',
            startedAt: null,
            totalSize: null,
            transferredSize: null,
            fileCount: null,
            totalFiles: null,
            lastProgressAt: null,
            lastKeepaliveAt: '2026-11-05T11:59:40.000Z',
          }),
        ]}
      />,
    );

    const cards = screen.getAllByTestId('device-backup-active-job');
    expect(cards.map((c) => c.getAttribute('data-phase'))).toEqual(['backing_up', 'queued_on_device']);
    expect(within(cards[0]!).getByText('Backing up')).toBeTruthy();
    expect(within(cards[0]!).getByTestId('device-backup-active-job-progress').getAttribute('data-indeterminate')).toBe('false');
    expect(within(cards[0]!).getByText('10 / 40 files')).toBeTruthy();
    // 1 MB in 10 min ≈ 1.67 KB/s → 3 MB left ≈ 30 min.
    expect(within(cards[0]!).getByTestId('device-backup-active-job-eta').textContent).toBe('about 30m left');
    expect(within(cards[0]!).getByTestId('device-backup-active-job-heard').textContent).toContain('Last heard from the device');

    expect(within(cards[1]!).getByText('Waiting for another backup on this device to finish')).toBeTruthy();
    expect(within(cards[1]!).getByTestId('device-backup-active-job-progress').getAttribute('data-indeterminate')).toBe('true');
    expect(within(cards[1]!).queryByTestId('device-backup-active-job-eta')).toBeNull();
  });

  it('says why a run sits at 0 bytes while an interrupted run is released, with the time left (#12693)', () => {
    render(
      <DeviceBackupActiveJobs
        jobs={[job({ totalSize: null, totalFiles: null, transferredSize: 0, writerWaitUntil: '2026-11-05T12:03:10.000Z' })]}
      />,
    );
    const card = screen.getByTestId('device-backup-active-job');
    expect(card.getAttribute('data-phase')).toBe('waiting_for_previous_run');
    expect(within(card).getByText('Waiting for an interrupted run to be released')).toBeTruthy();
    expect(within(card).getByTestId('device-backup-active-job-wait').textContent).toBe('starts in about 3m');
    expect(within(card).queryByTestId('device-backup-active-job-eta')).toBeNull();
  });

  it('shows no wait message once the wait time has passed', () => {
    render(<DeviceBackupActiveJobs jobs={[job({ writerWaitUntil: '2026-11-05T11:59:00.000Z' })]} />);
    const card = screen.getByTestId('device-backup-active-job');
    expect(card.getAttribute('data-phase')).toBe('backing_up');
    expect(within(card).queryByTestId('device-backup-active-job-wait')).toBeNull();
  });

  it.each([
    [{ waitingForDevice: true }, 'waiting_for_device', 'Waiting for the device to connect'],
    [{ waitingForDevice: false }, 'waiting_for_turn', 'Waiting for its turn'],
    [{ status: 'running', totalSize: null, transferredSize: null, fileCount: null }, 'sent', 'Sent to the device, waiting for it to start'],
  ] as const)('names what a job that has not started waits for (%o)', (state, phase, label) => {
    render(<DeviceBackupActiveJobs jobs={[job({ status: 'pending', startedAt: null, lastKeepaliveAt: null, lastProgressAt: null, ...state })]} />);
    const card = screen.getByTestId('device-backup-active-job');
    expect(card.getAttribute('data-phase')).toBe(phase);
    expect(within(card).getByText(label)).toBeTruthy();
    expect(within(card).queryByTestId('device-backup-active-job-heard')).toBeNull();
  });

  it('shows Scanning files with an indeterminate bar while the total is unknown', () => {
    render(<DeviceBackupActiveJobs jobs={[job({ totalSize: null, totalFiles: null, transferredSize: 5000 })]} />);
    const card = screen.getByTestId('device-backup-active-job');
    expect(card.getAttribute('data-phase')).toBe('scanning');
    expect(within(card).getByText('Scanning files')).toBeTruthy();
    expect(within(card).getByTestId('device-backup-active-job-progress').getAttribute('data-indeterminate')).toBe('true');
  });

  it('resuming phase shows no ETA and no stalled chip while keepalive is fresh', () => {
    // #11014's shape: a resumed run sits at transferredSize 0 for a long time.
    render(
      <DeviceBackupActiveJobs
        jobs={[
          job({
            startedAt: '2026-11-05T08:00:00.000Z',
            resumedAt: '2026-11-05T08:01:00.000Z',
            transferredSize: 0,
            lastProgressAt: '2026-11-05T08:01:00.000Z',
            lastKeepaliveAt: '2026-11-05T11:59:30.000Z',
          }),
        ]}
      />,
    );
    const card = screen.getByTestId('device-backup-active-job');
    expect(card.getAttribute('data-phase')).toBe('resuming');
    expect(within(card).getByText('Resuming an interrupted backup')).toBeTruthy();
    expect(within(card).queryByTestId('device-backup-active-job-eta')).toBeNull();
    expect(within(card).queryByTestId('device-backup-active-job-stalled')).toBeNull();
  });

  it('stalled chip appears after keepalive older than 2 minutes', () => {
    render(<DeviceBackupActiveJobs jobs={[job({ lastKeepaliveAt: '2026-11-05T11:55:00.000Z' })]} />);
    const card = screen.getByTestId('device-backup-active-job');
    const chip = within(card).getByTestId('device-backup-active-job-stalled');
    expect(chip.getAttribute('title')).toContain('5');
    // A stalled run has no believable ETA.
    expect(within(card).queryByTestId('device-backup-active-job-eta')).toBeNull();
  });

  it('offers Stop only when onStop is given, and passes the job id', () => {
    const onStop = vi.fn();
    const { rerender } = render(<DeviceBackupActiveJobs jobs={[job()]} />);
    expect(screen.queryByTestId('device-backup-active-job-stop')).toBeNull();

    rerender(<DeviceBackupActiveJobs jobs={[job()]} onStop={onStop} />);
    fireEvent.click(screen.getByTestId('device-backup-active-job-stop'));
    expect(onStop).toHaveBeenCalledWith('job-running');
  });

  it('disables every Stop button while one stop is in flight', () => {
    // The tab handles one stop at a time, so a live button on the other card
    // would swallow the click with no feedback.
    const onStop = vi.fn();
    render(
      <DeviceBackupActiveJobs
        jobs={[job(), job({ id: 'job-other', status: 'pending', startedAt: null })]}
        onStop={onStop}
        stoppingId="job-running"
      />,
    );
    const buttons = screen.getAllByTestId('device-backup-active-job-stop') as HTMLButtonElement[];
    // Not `disabled`: that drops the focus of the button that was pressed.
    expect(buttons.map((b) => b.getAttribute('aria-disabled'))).toEqual(['true', 'true']);
    buttons.forEach((b) => fireEvent.click(b));
    expect(onStop).not.toHaveBeenCalled();
  });

  it('derives speed and ETA from the delta between polls, and drops them when bytes stop moving', () => {
    const { rerender } = render(<DeviceBackupActiveJobs jobs={[job()]} />);
    // First sample: the running average, 1 MB over 10 min → 3 MB left ≈ 30 min.
    expect(screen.getByTestId('device-backup-active-job-eta').textContent).toBe('about 30m left');

    // 10 s later, 100 KB more: 10 KB/s → 2.9 MB left ≈ 4 min 50 s. A running
    // average would say about 26 min, so this proves the sample was kept.
    vi.setSystemTime(new Date(NOW.getTime() + 10_000));
    rerender(<DeviceBackupActiveJobs jobs={[job({ transferredSize: 1_100_000 })]} />);
    expect(screen.getByTestId('device-backup-active-job-eta').textContent).toBe('about 4m left');

    // Same bytes on the next poll: no speed, so no ETA, not a misleading average.
    vi.setSystemTime(new Date(NOW.getTime() + 15_000));
    rerender(<DeviceBackupActiveJobs jobs={[job({ transferredSize: 1_100_000 })]} />);
    expect(screen.queryByTestId('device-backup-active-job-eta')).toBeNull();
  });
  describe('check pass (#13805)', () => {
    const GIB = 1024 ** 3;
    const checking = (overrides: Partial<ActiveBackupJob> = {}) =>
      job({
        startedAt: '2026-11-04T19:00:00.000Z',
        totalSize: 1.78 * 1024 * 1024 * GIB,
        transferredSize: 0,
        verifiedSize: 120 * GIB,
        verifiedFiles: 48_210,
        fileCount: 0,
        totalFiles: 900_000,
        resumedAt: '2026-11-04T19:00:10.000Z',
        ...overrides,
      });

    it.each([
      ['uploading', 'checking', 'Checking files'],
      ['publishing', 'publishing', 'Publishing backup'],
    ])('shows the check pass unless %s is more specific', (phase, displayed, label) => {
      render(<DeviceBackupActiveJobs jobs={[checking({ phase })]} />);
      expect(screen.getByTestId('device-backup-active-job')).toHaveAttribute('data-phase', displayed);
      expect(screen.getByTestId('device-backup-active-job-phase')).toHaveTextContent(label);
    });

    it('says the run is checking uploaded data and shows the checked amount, with no 0% or 0 B processed', () => {
      render(<DeviceBackupActiveJobs jobs={[checking()]} />);

      const card = screen.getByTestId('device-backup-active-job');
      expect(card.getAttribute('data-phase')).toBe('checking');
      expect(within(card).getByText('Checking data already uploaded')).toBeTruthy();
      expect(within(card).getByTestId('device-backup-active-job-checked').textContent).toBe('120 GB checked · 48,210 files');
      expect(card.textContent).not.toContain('0%');
      expect(card.textContent).not.toContain('0 B');
      expect(card.textContent).not.toContain('processed');
      expect(card.textContent).not.toMatch(/0 of 900,000 files/);
      // No total for the check pass exists, so the bar must not claim one.
      const bar = within(card).getByTestId('device-backup-active-job-progress');
      expect(bar.getAttribute('data-indeterminate')).toBe('true');
      expect(bar.hasAttribute('aria-valuenow')).toBe(false);
    });

    it('omits the file count when the agent sent none', () => {
      render(<DeviceBackupActiveJobs jobs={[checking({ verifiedFiles: null })]} />);
      expect(screen.getByTestId('device-backup-active-job-checked').textContent).toBe('120 GB checked');
    });

    it('goes back to bytes processed once the upload starts', () => {
      render(<DeviceBackupActiveJobs jobs={[checking({ transferredSize: 2 * GIB })]} />);
      expect(screen.queryByTestId('device-backup-active-job-checked')).toBeNull();
      expect(screen.getByTestId('device-backup-active-job').textContent).toContain('2.00 GB of');
    });
  });
});
