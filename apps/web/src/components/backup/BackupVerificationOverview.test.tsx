import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import BackupVerificationOverview from './BackupVerificationOverview';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

/** The lists as tables; the phone's cards say the same once more. */
const failureTable = async () => within(await screen.findByRole('table', { name: 'Recent Failures' }));
const lowTable = async () => within(await screen.findByRole('table', { name: 'Low Readiness Devices' }));

describe('BackupVerificationOverview', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.location.hash = '#verification';
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/backup/health')) {
        return makeJsonResponse({
          data: {
            verification: {
              total: 8,
              failedLast24h: 1,
            },
            readiness: {
              averageScore: 82.5,
              lowReadinessCount: 1,
            },
            escalations: {
              verificationFailures: 1,
              criticalVerificationFailures: 0,
            },
          },
        });
      }
      if (url.includes('/backup/recovery-readiness')) {
        return makeJsonResponse({
          data: {
            summary: {
              devices: 2,
              averageScore: 82.5,
              lowReadiness: 1,
              highReadiness: 1,
            },
            devices: [
              {
                deviceId: 'device-low',
                deviceName: 'Low Device',
                readinessScore: 65,
                estimatedRtoMinutes: 30,
                estimatedRpoMinutes: 60,
                riskFactors: [{ code: 'stale_verification', severity: 'high', message: 'Old verification' }],
              },
              {
                deviceId: 'device-high',
                deviceName: 'High Device',
                readinessScore: 91,
                estimatedRtoMinutes: 10,
                estimatedRpoMinutes: 15,
                riskFactors: [],
              },
            ],
          },
        });
      }
      if (url.includes('/backup/verifications')) {
        return makeJsonResponse({
          data: [
            {
              id: 'verify-real',
              deviceId: 'device-low',
              deviceName: 'Low Device',
              verificationType: 'integrity',
              status: 'failed',
              startedAt: '2026-04-01T00:00:00Z',
              filesVerified: 10,
              filesFailed: 2,
              details: { simulated: false, reason: 'Snapshot manifest missing', errorDetail: 'Verification detail' },
            },
            {
              id: 'verify-simulated',
              deviceId: 'device-high',
              deviceName: 'High Device',
              verificationType: 'test_restore',
              status: 'failed',
              startedAt: '2026-04-01T01:00:00Z',
              filesVerified: 0,
              filesFailed: 1,
              details: { simulated: true },
            },
          ],
          total: 1,
        });
      }
      return makeJsonResponse({}, false, 404);
    });
  });

  it('renders the nested health and readiness payloads correctly', async () => {
    render(<BackupVerificationOverview />);

    await screen.findByText('82.5');
    expect(screen.getAllByText('Low Device').length).toBeGreaterThan(0);
    expect(screen.getByText('Devices scoring below the 70-point readiness threshold.')).toBeTruthy();
    expect(screen.queryByText('High Device')).toBeNull();
    expect(screen.getByText('Failed checks that no later passed check of the same backup, or of a newer backup of the same data, has replaced.')).toBeTruthy();
  });

  it('leads from a tile to the list with exactly its rows, and from no other tile (F44)', async () => {
    render(<BackupVerificationOverview />);
    fireEvent.click(within(await screen.findByTestId('verification-low-readiness')).getByRole('button', { name: '1: show the list below' }));
    const list = screen.getByTestId('low-readiness-devices');
    expect(list).toHaveFocus();
    expect(within(list).getAllByRole('row')).toHaveLength(1 + 1);
    expect(within(screen.getByTestId('verification-high-readiness')).queryByRole('button')).toBeNull();
  });

  it('sorts each list on its own, and brings both orders back after a reload', async () => {
    const low = (deviceId: string, readinessScore: number) => ({ deviceId, deviceName: deviceId, readinessScore, riskFactors: [] });
    const check = (deviceName: string, filesFailed: number) => ({
      id: deviceName, deviceId: deviceName, deviceName, verificationType: 'integrity', status: 'failed', startedAt: '2026-04-01T00:00:00Z', filesVerified: 1, filesFailed, details: {},
    });
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/backup/recovery-readiness')) return makeJsonResponse({ data: { devices: [low('B', 50), low('A', 60), low('C', 40)] } });
      return makeJsonResponse(url.includes('currentFailures') ? { data: [check('X', 9), check('Y', 2), check('Z', 5)], total: 3 } : { data: [] });
    });
    const names = async (list: typeof lowTable) => (await list()).getAllByRole('link').map((link) => link.textContent);
    const { unmount } = render(<BackupVerificationOverview />);
    expect(await names(lowTable)).toEqual(['C', 'B', 'A']);
    expect(await names(failureTable)).toEqual(['X', 'Y', 'Z']);
    fireEvent.click(screen.getByTestId('low-readiness-table-sort-device'));
    await waitFor(async () => expect(await names(lowTable)).toEqual(['A', 'B', 'C']));
    expect(await names(failureTable)).toEqual(['X', 'Y', 'Z']);
    fireEvent.click(screen.getByTestId('verification-failures-table-sort-filesFailed'));
    await waitFor(async () => expect(await names(failureTable)).toEqual(['Y', 'Z', 'X']));
    unmount();
    // The orders come from the address, not from the preferences of the person.
    window.localStorage.clear();
    render(<BackupVerificationOverview />);
    expect(await names(lowTable)).toEqual(['A', 'B', 'C']);
    expect(await names(failureTable)).toEqual(['Y', 'Z', 'X']);
  });

  it('keeps a tile as text when the list shows only a part of its rows (F44)', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (!String(input).includes('currentFailures')) return base(input, init);
      const answer = await (await base(input, init)).json();
      return makeJsonResponse({ ...answer, total: 60 });
    });
    render(<BackupVerificationOverview />);
    expect(within(await screen.findByTestId('verification-recent-failures')).queryByRole('button')).toBeNull();
    expect(screen.getByTestId('verification-recent-failures')).toHaveTextContent('60');
  });

  it('shows why a verification failed (#7213)', async () => {
    render(<BackupVerificationOverview />);
    expect((await failureTable()).getByText('Snapshot manifest missing')).toBeTruthy();
    expect((await failureTable()).getByText('Verification detail').closest('details')).toBeTruthy();
  });

  it('lists only devices under the API low-readiness threshold, matching the Low Readiness tile', async () => {
    // A device with no restore test tops out at 80 (#7328). The API counts it
    // as not-low (threshold 70), so the table must not list it either.
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).includes('/backup/recovery-readiness')) {
        return makeJsonResponse({
          data: {
            summary: { devices: 2, averageScore: 68, lowReadiness: 1, highReadiness: 0 },
            devices: [
              { deviceId: 'device-mac', deviceName: 'Mac Mini', readinessScore: 80, riskFactors: [{ code: 'restore_test_missing', severity: 'medium', message: 'No restore test has run in the last 30 days.' }] },
              { deviceId: 'device-win', deviceName: 'Win Server', readinessScore: 56, riskFactors: [] },
            ],
          },
        });
      }
      if (String(input).includes('/backup/health')) {
        return makeJsonResponse({ data: { verification: { total: 2, failedLast24h: 0 }, readiness: { averageScore: 68, lowReadinessCount: 1 } } });
      }
      if (String(input).includes('/backup/verifications')) {
        return makeJsonResponse({ data: [], total: 0 });
      }
      return base(input, init);
    });
    render(<BackupVerificationOverview />);

    const table = await lowTable();
    expect(table.getByText('Win Server')).toBeTruthy();
    expect(screen.queryByText('Mac Mini')).toBeNull();
    expect(table.getAllByRole('row')).toHaveLength(2); // header + one device
  });

  it('does not show "0 / 100" or "all devices meet the threshold" when no device has been scored (#7213)', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).includes('/backup/recovery-readiness')) {
        return makeJsonResponse({ data: { summary: { devices: 0, averageScore: 0, lowReadiness: 0, highReadiness: 0 }, devices: [] } });
      }
      if (String(input).includes('/backup/health')) {
        return makeJsonResponse({ data: { verification: { total: 0, failedLast24h: 0 }, readiness: { averageScore: 0, lowReadinessCount: 0 } } });
      }
      return base(input, init);
    });
    render(<BackupVerificationOverview />);
    expect(await screen.findByText('No devices have a readiness score yet.')).toBeTruthy();
    expect(screen.queryByText('All devices meet the readiness threshold.')).toBeNull();
    expect(screen.queryByText('/ 100')).toBeNull();
  });
});

describe('BackupVerificationOverview verification state (F5)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const failed = { id: 'v-1', deviceId: 'device-low', deviceName: 'Low Device', verificationType: 'integrity', status: 'failed', startedAt: '2026-04-01T00:00:00Z', filesVerified: 1, filesFailed: 1, details: {} };
  const passed = { ...failed, id: 'v-2', status: 'passed' };
  const serve = (health: { verification: { total: number } } & Record<string, unknown>, failures: unknown[] = [], total = failures.length) =>
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/backup/health')) return makeJsonResponse({ data: health });
      if (url.includes('/backup/recovery-readiness')) return makeJsonResponse({ data: { devices: [] } });
      // The API decides which failures are current, and counts them.
      if (url.includes('currentFailures=true')) return makeJsonResponse({ data: failures, total });
      return makeJsonResponse({ data: url.includes('status=passed') && health.verification.total > 0 ? [passed] : [] });
    });

  it('says never verified, not "All checks passing", when no verification ever ran', async () => {
    serve({ status: 'unknown', verification: { total: 0 }, escalations: { verificationFailures: 0 } });
    render(<BackupVerificationOverview />);
    expect(await screen.findByTestId('verification-never')).toHaveTextContent('No backup has been verified yet');
    expect(screen.queryByText(/All checks passing/)).toBeNull();
  });

  it('says passing only when verifications ran and none failed', async () => {
    serve({ status: 'healthy', verification: { total: 5 }, escalations: { verificationFailures: 0 } });
    render(<BackupVerificationOverview />);
    expect(await screen.findByTestId('verification-passing')).toHaveTextContent('All checks passing');
  });

  it('lists a partial check: files that could not be verified are not a pass', async () => {
    serve({ status: 'healthy', verification: { total: 2 }, escalations: { verificationFailures: 0 } }, [{ ...failed, status: 'partial' }]);
    render(<BackupVerificationOverview />);
    expect((await failureTable()).getByText('Low Device')).toBeTruthy();
    expect(screen.queryByText(/All checks passing/)).toBeNull();
  });

  it('asks the API for the failures, so that later passing checks do not push them out', async () => {
    serve({ status: 'degraded', verification: { total: 80 }, escalations: { verificationFailures: 1 } }, [failed]);
    render(<BackupVerificationOverview />);
    expect((await failureTable()).getByText('Low Device')).toBeTruthy();
    expect(screen.queryByText(/All checks passing/)).toBeNull();
  });

  it('says all passing, with 0 in the tile, when a later pass replaced yesterday\'s failure', async () => {
    // The 24-hour figure still counts it; the tile, the list and the sentence go by what is current.
    serve({ status: 'degraded', verification: { total: 80 }, escalations: { verificationFailures: 2 } });
    render(<BackupVerificationOverview />);
    expect(await screen.findByTestId('verification-passing')).toHaveTextContent('All checks passing');
    expect(screen.getByTestId('verification-recent-failures')).toHaveTextContent(/^0$/);
  });

  it('counts every current failure in the tile and says that the list is cut', async () => {
    serve({ status: 'healthy', verification: { total: 80 }, escalations: { verificationFailures: 0 } }, [failed], 130);
    render(<BackupVerificationOverview />);
    expect((await failureTable()).getByText('Low Device')).toBeTruthy();
    expect(screen.getByTestId('verification-recent-failures')).toHaveTextContent(/^130$/);
    expect(screen.getByTestId('verification-failures-shown')).toHaveTextContent('These are the newest 1 of 130 failed checks.');
    // An order over a part would put the wrong check first.
    expect(screen.queryByTestId('verification-failures-table-sort-started')).toBeNull();
    expect((await failureTable()).getByText('Started')).toBeTruthy();
  });

  it.each(['status=passed', 'currentFailures=true', '/backup/recovery-readiness'])('claims nothing about what could not be read: %s', async (part) => {
    serve({ status: 'healthy', verification: { total: 5 }, readiness: { averageScore: 0, lowReadinessCount: 0 }, escalations: { verificationFailures: 0 } });
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (!String(input).includes(part)) return base(input, init);
      return makeJsonResponse(!part.startsWith('/') ? { data: [], readFailed: true } : { data: { devices: [], readFailed: true } });
    });
    render(<BackupVerificationOverview />);
    expect(await screen.findByTestId('verification-unknown')).toBeTruthy();
    expect(screen.queryByText(/All checks passing/)).toBeNull();
    expect(screen.queryByTestId('verification-never')).toBeNull();
    expect(screen.queryByText(/No devices have a readiness score yet/)).toBeNull();
    expect(screen.queryByText(/All devices meet/)).toBeNull();
    expect(screen.getByTestId('verification-high-readiness')).toHaveTextContent('--');
  });

  it.each(['/backup/health', '/backup/recovery-readiness', '/backup/verifications'])('says in the words of the page that %s could not be read', async (path) => {
    serve({ status: 'healthy', verification: { total: 1 }, escalations: {} });
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (String(input).includes(path) ? makeJsonResponse({}, false, 503) : base(input, init)));
    render(<BackupVerificationOverview />);
    expect(await screen.findByText(/Server error/i)).toBeInTheDocument();
    expect(screen.queryByText(/^Failed to load/)).toBeNull();
  });

  it('does not take the rows of a read that failed in part for all of them', async () => {
    serve({ status: 'degraded', verification: { total: 80 }, escalations: { verificationFailures: 1 } });
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (String(input).includes('currentFailures=true')
      ? makeJsonResponse({ data: [failed], readFailed: true })
      : base(input, init)));
    render(<BackupVerificationOverview />);
    const tile = await screen.findByTestId('verification-recent-failures');
    expect(tile).toHaveTextContent(/^--$/);
    expect(within(tile).queryByRole('button')).toBeNull();
    expect((await failureTable()).getByText('Started')).toBeTruthy();
    expect(screen.queryByTestId('verification-failures-table-sort-started')).toBeNull();
    expect(screen.getByTestId('verification-failures-shown')).toHaveTextContent('Not all failed checks could be read, so the list cannot be sorted.');
    expect(screen.getByTestId('verification-unknown')).toBeTruthy();
  });

  it('claims no state when the API could not work it out', async () => {
    serve({ status: 'unknown', readFailed: true, verification: { total: 0 }, escalations: { verificationFailures: 0 } });
    render(<BackupVerificationOverview />);
    expect(await screen.findByTestId('verification-unknown')).toBeTruthy();
    expect(screen.queryByTestId('verification-never')).toBeNull();
    expect(screen.queryByText(/All checks passing/)).toBeNull();
    expect(screen.getByTestId('verification-recent-failures')).toHaveTextContent('--');
  });
});

describe('BackupVerificationOverview device cells', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const serve = (deviceName: string | null, deviceHostname: string | null = null) =>
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/backup/recovery-readiness')) {
        return makeJsonResponse({
          data: {
            summary: { devices: 1, averageScore: 40, lowReadiness: 1, highReadiness: 0 },
            devices: [{ deviceId: 'abcdef1234567890', deviceName, deviceHostname, readinessScore: 40, riskFactors: [] }],
          },
        });
      }
      if (url.includes('/backup/health')) {
        return makeJsonResponse({ data: { verification: { total: 1, failedLast24h: 1 }, readiness: { averageScore: 40, lowReadinessCount: 1 } } });
      }
      if (url.includes('/backup/verifications')) {
        return makeJsonResponse({
          data: [{ id: 'v-1', deviceId: 'abcdef1234567890', deviceName, deviceHostname, verificationType: 'integrity', status: 'failed', startedAt: '2026-04-01T00:00:00Z', filesVerified: 1, filesFailed: 1, details: {} }],
          total: 1,
        });
      }
      return makeJsonResponse({});
    });

  it.each([
    ['Lab Device', 'Lab Device'],
    [null, 'abcdef12'],
  ])('links the device in both tables (name %s)', async (deviceName, text) => {
    serve(deviceName);
    render(<BackupVerificationOverview />);
    for (const table of [await failureTable(), await lowTable()]) {
      expect(table.getByRole('link', { name: text })).toHaveAttribute('href', '/devices/abcdef1234567890');
    }
  });

  it('shows the hostname under the device name in both tables (#14760)', async () => {
    serve('Lab Device', 'lab-01');
    render(<BackupVerificationOverview />);
    for (const table of [await failureTable(), await lowTable()]) expect(table.getByText('lab-01')).toBeTruthy();
  });
});
