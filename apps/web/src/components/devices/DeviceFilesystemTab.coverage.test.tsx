// What a scan will read, what is being read, and what the picture on the tab is of.
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceFilesystemTab from './DeviceFilesystemTab';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
const perms = vi.hoisted(() => ({ execute: true }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (_r: string, a: string) => a !== 'execute' || perms.execute }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(body) }) as unknown as Response;
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

let nextScan: unknown;
let hasCheckpoint: boolean | null;
let snapshot: Record<string, unknown> | null;
let scanAnswer: Record<string, unknown>;
let commandStatus: string;

beforeEach(() => {
  vi.clearAllMocks();
  perms.execute = true;
  commandStatus = 'pending';
  hasCheckpoint = false;
  nextScan = { mode: 'incremental', resumes: false, directories: 12 };
  snapshot = { scanMode: 'baseline', partial: false };
  scanAnswer = { commandId: 'cmd-1', scanMode: 'incremental', scanPath: 'C:\\' };
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (init?.method === 'POST') return json({ success: true, data: scanAnswer }, 202);
    if (url.includes('/filesystem/volumes')) {
      return json({ data: [{
        mountPoint: 'C:\\', scanPath: 'C:\\', fsType: 'NTFS', totalGb: 500, usedGb: 400, freeGb: 100, usedPercent: 80, isOsRoot: true,
        scanState: hasCheckpoint === null ? null : { lastRunMode: 'incremental', lastBaselineCompletedAt: hoursAgo(72), hasCheckpoint },
        latestSnapshot: null, ...(nextScan ? { nextScan } : {}),
      }] });
    }
    if (url.includes('/commands/cmd-1')) return json({ data: { id: 'cmd-1', status: commandStatus, result: { status: 'completed' } } });
    if (url.includes('/filesystem?path=')) {
      return json({ data: snapshot && { id: 's', capturedAt: hoursAgo(3), trigger: 'on_demand', scanPath: 'C:\\', summary: {}, ...snapshot } });
    }
    return json({ data: [] });
  });
});

const open = async () => {
  render(<DeviceFilesystemTab deviceId="dev-1" osType="windows" />);
  await screen.findByTestId('volume-picker');
};
const sent = () => JSON.parse(String(fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')![1]!.body));

describe('before the start', () => {
  it('says that Analyze Now reads only some folders, and offers a full scan', async () => {
    await open();
    const line = screen.getByTestId('filesystem-next-scan');
    expect(line).toHaveTextContent('Analyze Now reads only the 12 largest folders found earlier on C:\\');
    expect(screen.getByTestId('filesystem-analyze-button')).toHaveAttribute('aria-describedby', line.id);
    fireEvent.click(screen.getByRole('button', { name: 'Full scan' }));
    await waitFor(() => expect(sent()).toMatchObject({ path: 'C:\\', strategy: 'baseline' }));
  });

  it('leaves the choice to the API when it said that it reads only some folders', async () => {
    await open();
    fireEvent.click(screen.getByTestId('filesystem-analyze-button'));
    await waitFor(() => expect(sent()).not.toHaveProperty('strategy'));
  });

  it('says that everything is read, asks for exactly that, and offers no second button for it', async () => {
    nextScan = { mode: 'baseline', resumes: false, directories: null };
    await open();
    expect(screen.getByTestId('filesystem-next-scan')).toHaveTextContent('Analyze Now reads the whole of C:\\.');
    expect(screen.queryByRole('button', { name: 'Full scan' })).toBeNull();
    fireEvent.click(screen.getByTestId('filesystem-analyze-button'));
    // The disk can have changed since the tab was read; what was said still holds.
    await waitFor(() => expect(sent()).toMatchObject({ strategy: 'baseline' }));
  });

  it('says that a full scan that was read in part goes on', async () => {
    hasCheckpoint = true;
    nextScan = { mode: 'baseline', resumes: true, directories: null };
    await open();
    expect(screen.getByTestId('filesystem-next-scan')).toHaveTextContent('C:\\ was read in part so far. Analyze Now continues the full scan.');
  });

  it('claims nothing when the server does not say it, and still offers the full scan', async () => {
    nextScan = null;
    await open();
    expect(screen.queryByTestId('filesystem-next-scan')).toBeNull();
    expect(screen.getByRole('button', { name: 'Full scan' })).toBeInTheDocument();
  });

  it('offers neither to a person who may not scan', async () => {
    perms.execute = false;
    snapshot = null;
    await open();
    expect(screen.getByTestId('filesystem-needs-permission')).not.toHaveTextContent(/below/);
    expect(screen.queryByTestId('filesystem-next-scan')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Full scan' })).toBeNull();
  });
});

describe('while it runs', () => {
  it.each([
    ['pending', 'Scan is waiting for the device.'],
    ['sent', 'Scan is running on the device.'],
    ['a_later_state', 'Scan is running on the device.'],
  ])('says in words what the state %s means', async (status, text) => {
    commandStatus = status;
    await open();
    fireEvent.click(screen.getByTestId('filesystem-analyze-button'));
    const banner = await screen.findByTestId('filesystem-scan-banner');
    expect(banner).toHaveTextContent(text);
    expect(banner).not.toHaveTextContent(status);
  });

  it.each([
    [{ scanMode: 'incremental' }, 'Only the largest folders of C:\\ are read.'],
    [{ scanMode: 'baseline' }, 'The whole of C:\\ is read.'],
    [{ scanMode: undefined, scanPath: 'D:\\', requestedScanPath: 'C:\\', inFlight: true }, 'A scan of D:\\ was running already, so no new one was started.'],
  ])('says what is read: %o', async (answer, text) => {
    scanAnswer = { ...scanAnswer, ...answer };
    await open();
    fireEvent.click(screen.getByTestId('filesystem-analyze-button'));
    expect(await screen.findByTestId('filesystem-scan-banner')).toHaveTextContent(text);
  });
});

describe('after it', () => {
  it.each([
    ['another disk', { inFlight: true, scanPath: 'D:\\', requestedScanPath: 'C:\\' }, { type: 'warning', message: 'The scan of D:\\ that was running already has finished. C:\\ was not scanned.' }],
    ['the chosen disk', { inFlight: true, scanPath: 'C:\\', requestedScanPath: 'C:\\' }, { type: 'success', message: 'Filesystem scan finished' }],
    ['the chosen disk, started now', {}, { type: 'success', message: 'Filesystem scan finished' }],
  ])('names what was scanned when the scan was of %s', async (_name, answer, toast) => {
    commandStatus = 'completed';
    scanAnswer = { ...scanAnswer, ...answer };
    await open();
    fireEvent.click(screen.getByTestId('filesystem-analyze-button'));
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1), { timeout: 8000 });
    expect(showToast).toHaveBeenCalledWith(toast);
  }, 10_000);

  it('a picture of some folders is never shown as the whole volume', async () => {
    snapshot = { scanMode: 'incremental', partial: false };
    await open();
    const line = await screen.findByTestId('filesystem-picture');
    expect(line).toHaveTextContent(/Scanned 3 hours ago: only the largest folders of C:\\, not the whole volume\./);
    expect(line).toHaveTextContent('Cleanup Preview covers only these folders.');
    expect(line).toHaveTextContent('Last full scan: 3 days ago.');
  });

  it.each([true, false])('says that a full scan is not finished while there is a checkpoint (may scan: %s)', async (execute) => {
    perms.execute = execute;
    hasCheckpoint = true;
    nextScan = { mode: 'baseline', resumes: true, directories: null };
    snapshot = { scanMode: 'baseline', partial: true, reason: 'checkpoint pending 7 directories', summary: { permissionDeniedCount: 2 } };
    await open();
    expect((await screen.findByTestId('filesystem-picture')).textContent).toBe('Scanned 3 hours ago: C:\\ was read in part so far.');
  });

  it('the notice about a partial result goes when the last step is done', async () => {
    snapshot = { scanMode: 'baseline', partial: true, reason: 'timeout reached' };
    await open();
    await screen.findByTestId('filesystem-picture');
    expect(screen.queryByText(/Partial scan result/)).toBeNull();
  });

  it.each([
    ['the state is not known', null, 'timeout reached'],
    ['the picture is newer than the state', false, 'checkpoint pending 7 directories'],
  ])('never claims the whole volume when %s', async (_name, checkpoint, reason) => {
    hasCheckpoint = checkpoint;
    snapshot = { scanMode: 'baseline', partial: true, reason };
    await open();
    expect((await screen.findByTestId('filesystem-picture')).textContent).toBe('Scanned 3 hours ago: C:\\, but not everything could be read.');
    expect(screen.getByText(/Partial scan result/)).toBeInTheDocument();
  });

  it.each([
    [{ scanMode: 'baseline', partial: false }, 'Scanned 3 hours ago: the whole of C:\\.'],
    // The mark of an earlier step stays on the picture after the last one: nothing says what it missed.
    [{ scanMode: 'baseline', partial: true, reason: 'timeout reached' }, 'Scanned 3 hours ago: C:\\.'],
    // Too deep is no matter of steps: what lies below was not read.
    [{ scanMode: 'baseline', partial: true, reason: 'max depth reached' }, 'Scanned 3 hours ago: C:\\, but not everything could be read.'],
    // Folders that refused the agent do not make a scan `partial`.
    [{ scanMode: 'baseline', partial: false, summary: { permissionDeniedCount: 2 } }, 'Scanned 3 hours ago: C:\\, but not everything could be read.'],
    [{ scanMode: 'baseline', partial: false, errors: [{ path: 'C:\\x', error: 'denied' }] }, 'Scanned 3 hours ago: C:\\, but not everything could be read.'],
    [{ scanMode: null, partial: false }, 'Scanned 3 hours ago: C:\\.'],
  ])('says how old the picture is and of what: %o', async (of, text) => {
    snapshot = of;
    await open();
    expect((await screen.findByTestId('filesystem-picture')).textContent).toBe(text);
  });
});
