import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import BackupVerificationTab from './BackupVerificationTab';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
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

const deviceId = '11111111-1111-1111-1111-111111111111';

const mockVerifications = [
  {
    id: 'v-1',
    deviceId,
    verificationType: 'integrity',
    status: 'passed',
    startedAt: '2026-03-27T10:00:00Z',
    completedAt: '2026-03-27T10:00:05Z',
    filesVerified: 42,
    filesFailed: 0,
    sizeBytes: 1048576,
  },
];

const mockReadiness = {
  data: {
    devices: [
      {
        deviceId,
        readinessScore: 88,
        estimatedRtoMinutes: 15,
        estimatedRpoMinutes: 60,
        riskFactors: [],
      },
    ],
  },
};

describe('BackupVerificationTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/backup/verifications')) {
        return makeJsonResponse({ data: mockVerifications });
      }
      if (url.includes('/backup/recovery-readiness')) {
        return makeJsonResponse(mockReadiness);
      }
      if (url.includes('/backup/verify')) {
        return makeJsonResponse(
          { data: { verification: mockVerifications[0], readiness: null } },
          true,
          201
        );
      }
      return makeJsonResponse({});
    });
  });

  it('distinguishes running checks from verified files', async () => {
    fetchMock.mockResolvedValueOnce(makeJsonResponse({
      data: [
        { ...mockVerifications[0], id: 'live', status: 'running', filesChecked: 12345, filesVerified: 0, completedAt: null, sizeBytes: null },
        mockVerifications[0],
      ],
    }));
    render(<BackupVerificationTab deviceId={deviceId} />);
    await screen.findByText('12,345 checked');
    expect(screen.getByText('Files OK')).toBeTruthy();
    expect(screen.getByText('42')).toBeTruthy();
  });

  it.each([
    ['answered that the read failed', () => makeJsonResponse({ data: [], readFailed: true }), () => makeJsonResponse({ data: { devices: [], readFailed: true } })],
    ['answered with an error', () => makeJsonResponse({}, false), () => makeJsonResponse({}, false)],
  ])('says that the history could not be read when the API %s', async (_name, list, readiness) => {
    fetchMock.mockImplementation(async (input) => (String(input).includes('/verifications') ? list() : readiness()));
    render(<BackupVerificationTab deviceId={deviceId} />);
    expect(await screen.findByTestId('verification-history-error')).toHaveTextContent('verification history could not be read');
    expect(screen.getByTestId('verification-readiness-error')).toHaveTextContent('recovery readiness could not be read');
    expect(screen.queryByText(/No verification history/)).toBeNull();
    const before = fetchMock.mock.calls.length;
    fireEvent.click(screen.getByTestId('verification-history-error-retry'));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(before));
  });

  it('shows nothing of one device under another, also when its answer comes late', async () => {
    const other = '22222222-2222-2222-2222-222222222222';
    let late!: (r: Response) => void;
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes(other)) return makeJsonResponse({ data: [], readFailed: true });
      if (url.includes('/verifications')) return new Promise<Response>((resolve) => { late = resolve; });
      return makeJsonResponse(mockReadiness);
    });
    const { rerender } = render(<BackupVerificationTab deviceId={deviceId} />);
    rerender(<BackupVerificationTab deviceId={other} />);
    await screen.findByTestId('verification-history-error');
    await act(async () => late(makeJsonResponse({ data: mockVerifications })));
    expect(screen.queryByText('Passed')).toBeNull();
    expect(screen.queryByText('88')).toBeNull();
  });

  it('keeps the history on screen when a refresh could not read it', async () => {
    render(<BackupVerificationTab deviceId={deviceId} />);
    await screen.findByText('Passed');
    fetchMock.mockImplementation(async (input) => makeJsonResponse(String(input).includes('/verifications')
      ? { data: [], readFailed: true } : mockReadiness));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByTestId('verification-history-error')).toBeTruthy();
    expect(screen.getByText('Passed')).toBeTruthy();
  });

  it('renders readiness score and verification history', async () => {
    render(<BackupVerificationTab deviceId={deviceId} />);

    await screen.findByText('88');
    await screen.findByText('Passed');
    await screen.findByText('42');
  });

  it('labels the Test restore action Beta and leaves the Integrity check unlabeled', async () => {
    render(<BackupVerificationTab deviceId={deviceId} />);

    await screen.findByText('88');
    const testRestore = screen.getByRole('button', { name: /Test restore/i });
    expect(within(testRestore).getByTestId('maturity-badge-backup_test_restore')).toBeTruthy();
    const integrity = screen.getByRole('button', { name: /Integrity check/i });
    expect(within(integrity).queryByTestId('maturity-badge-backup_test_restore')).toBeNull();
  });

  it('shows the API risk sentence, not the humanized risk code', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/backup/verifications')) {
        return makeJsonResponse({ data: mockVerifications });
      }
      if (url.includes('/backup/recovery-readiness')) {
        return makeJsonResponse({
          data: {
            devices: [
              {
                deviceId,
                readinessScore: 80,
                riskFactors: [
                  { code: 'restore_test_missing', severity: 'medium', message: 'No restore test has run in the last 30 days.' },
                ],
              },
            ],
          },
        });
      }
      return makeJsonResponse({});
    });

    render(<BackupVerificationTab deviceId={deviceId} />);

    expect(await screen.findByText('No restore test has run in the last 30 days.')).toBeTruthy();
    expect(screen.queryByText('restore test missing')).toBeNull();
  });

  it('shows the failure reason in verification history', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/backup/verifications')) {
        return makeJsonResponse({
          data: [
            {
              ...mockVerifications[0],
              id: 'v-failed',
              status: 'failed',
              filesVerified: 0,
              filesFailed: 1,
              details: {
                reason: 'sessionbroker: command timed out', errorDetail: 'Verification detail',
              },
            },
          ],
        });
      }
      if (url.includes('/backup/recovery-readiness')) {
        return makeJsonResponse(mockReadiness);
      }
      return makeJsonResponse({});
    });

    render(<BackupVerificationTab deviceId={deviceId} />);

    await screen.findByText('Failed');
    expect(await screen.findByText('sessionbroker: command timed out')).toBeTruthy();
    expect(screen.getByText('Verification detail').closest('details')).toBeTruthy();
  });

  it('shows the reason on a partial verification (#6561)', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/backup/verifications')) {
        return makeJsonResponse({
          data: [
            {
              ...mockVerifications[0],
              id: 'v-partial',
              status: 'partial',
              filesVerified: 2,
              filesFailed: 1,
              details: {
                reason: 'manifest not found: snapshot snap-1',
              },
            },
          ],
        });
      }
      if (url.includes('/backup/recovery-readiness')) {
        return makeJsonResponse(mockReadiness);
      }
      return makeJsonResponse({});
    });

    render(<BackupVerificationTab deviceId={deviceId} />);

    expect(await screen.findByText('manifest not found: snapshot snap-1')).toBeTruthy();
  });

  it('formats sizes with the same auto units as the rest of the tab, not "5,120.0 MB" (#7213)', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/backup/verifications')) {
        return makeJsonResponse({ data: [{ ...mockVerifications[0], sizeBytes: 5 * 1024 ** 3 }] });
      }
      if (url.includes('/backup/recovery-readiness')) return makeJsonResponse(mockReadiness);
      return makeJsonResponse({});
    });
    render(<BackupVerificationTab deviceId={deviceId} />);
    expect(await screen.findByText('5.00 GB')).toBeTruthy();
    expect(screen.queryByText(/MB/)).toBeNull();
  });

  it('shows loading state initially', () => {
    render(<BackupVerificationTab deviceId={deviceId} />);
    expect(screen.getByText('Loading verification data...')).toBeTruthy();
  });

  it('triggers integrity check on button click', async () => {
    render(<BackupVerificationTab deviceId={deviceId} />);

    await screen.findByText('88');
    fireEvent.click(screen.getByRole('button', { name: /integrity check/i }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/backup/verify',
        expect.objectContaining({ method: 'POST' })
      );
    });
  });

  it('renders empty state when no verifications exist', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/backup/verifications')) {
        return makeJsonResponse({ data: [] });
      }
      if (url.includes('/backup/recovery-readiness')) {
        return makeJsonResponse({ data: { devices: [] } });
      }
      return makeJsonResponse({});
    });

    render(<BackupVerificationTab deviceId={deviceId} />);
    expect(
      await screen.findAllByText('No verification history. Run a verification to check backup integrity.')
    ).toHaveLength(2);
  });

  it('disables verification actions and shows an offline message when the device is offline', async () => {
    render(<BackupVerificationTab deviceId={deviceId} deviceStatus="offline" />);

    await screen.findByText('Device is offline. Verification requires a connected agent.');
    expect(screen.getByRole('button', { name: /integrity check/i }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: /test restore/i }).hasAttribute('disabled')).toBe(true);
  });

  it('does not call an updating device offline (#13805)', async () => {
    render(<BackupVerificationTab deviceId={deviceId} deviceStatus="updating" />);

    await screen.findByText("Verification starts only when the device's status is Online. Try again when it is.");
    expect(screen.queryByText(/Device is offline/)).toBeNull();
    // The API refuses verification for any status but online, so the actions stay disabled.
    expect(screen.getByRole('button', { name: /integrity check/i }).hasAttribute('disabled')).toBe(true);
  });

  it('shows an explicit dispatch failure message and keeps retry actions available', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/backup/verifications')) {
        return makeJsonResponse({ data: mockVerifications });
      }
      if (url.includes('/backup/recovery-readiness')) {
        return makeJsonResponse(mockReadiness);
      }
      if (url.includes('/backup/verify')) {
        return makeJsonResponse({ error: 'Queue unavailable' }, false, 502);
      }
      return makeJsonResponse({});
    });

    render(<BackupVerificationTab deviceId={deviceId} deviceStatus="online" />);

    await screen.findByText('88');
    fireEvent.click(screen.getByRole('button', { name: /integrity check/i }));

    await screen.findByText('Verification could not be started: Queue unavailable');
    expect(screen.getByRole('button', { name: /integrity check/i }).hasAttribute('disabled')).toBe(false);
  });
});
