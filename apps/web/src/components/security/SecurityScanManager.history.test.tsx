import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.fn();

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
}));

import { useAuthStore } from '@/stores/auth';
import SecurityScanManager from './SecurityScanManager';

function ok(body: unknown): Response {
  return { ok: true, status: 200, statusText: 'OK', json: async () => body } as Response;
}

const scan = (id: string, status: string, threatsFound: number) => ({
  id,
  deviceId: 'dev-1',
  deviceName: 'Workstation 1',
  scanType: 'quick',
  status,
  startedAt: '2026-06-20T00:00:00Z',
  finishedAt: '2026-06-20T00:05:00Z',
  threatsFound,
  durationSeconds: 300,
});

const isActive = (row: { status: string }) => ['queued', 'running'].includes(row.status);
/** The table; the cards of a narrow screen show the same rows. */
const table = async () => within(await screen.findByTestId('scan-history-table'));

function mockScans(scans: Array<{ status: string; [key: string]: unknown }>) {
  fetchWithAuth.mockImplementation(async (input: unknown) => {
    const url = String(input);
    if (url.startsWith('/security/scans?state=active')) return ok({ data: scans.filter(isActive) });
    if (url.startsWith('/security/scans?state=ended')) return ok({ data: scans.filter((row) => !isActive(row)) });
    return ok({ data: [] });
  });
}

beforeEach(() => {
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'execute' }] } } as never);
  fetchWithAuth.mockReset();
});

// #9659
describe('SecurityScanManager history outcome', () => {
  it('labels a completed scan with threats as threats found, never Clean', async () => {
    mockScans([scan('s1', 'completed', 2)]);
    render(<SecurityScanManager />);

    const pill = (await table()).getByTestId('scan-history-outcome');
    expect(pill.getAttribute('data-outcome')).toBe('threats_found');
    expect(pill.textContent).toContain('2 threats found');
    expect(pill.textContent).not.toMatch(/clean/i);
  });

  it('labels a completed scan with zero threats Clean', async () => {
    mockScans([scan('s1', 'completed', 0)]);
    render(<SecurityScanManager />);

    const pill = (await table()).getByTestId('scan-history-outcome');
    expect(pill.getAttribute('data-outcome')).toBe('clean');
    expect(pill.textContent).toBe('Clean');
  });

  it('shows timed-out scans in history with their threat count', async () => {
    mockScans([scan('s1', 'timed_out', 3)]);
    render(<SecurityScanManager />);

    const pill = (await table()).getByTestId('scan-history-outcome');
    expect(pill.getAttribute('data-outcome')).toBe('timed_out');
    expect(pill.textContent).toContain('Timed out (3 found)');
  });

  it('keeps failed scans as Failed', async () => {
    mockScans([scan('s1', 'failed', 0)]);
    render(<SecurityScanManager />);

    const pill = (await table()).getByTestId('scan-history-outcome');
    expect(pill.getAttribute('data-outcome')).toBe('failed');
  });

  it('says why a scan failed where its device said so, and nothing where it did not', async () => {
    const reason = 'custom scan requires one or more paths';
    mockScans([{ ...scan('s1', 'failed', 0), failureReason: reason }, { ...scan('s2', 'failed', 0), failureReason: null }]);
    render(<SecurityScanManager />);

    const rows = (await table()).getAllByTestId('scan-history-status-failed');
    expect(rows.map((row) => row.textContent)).toEqual([`Failed${reason}`, 'Failed']);
  });

  it('says that a scan of a sweep failed because the rules changed', async () => {
    mockScans([{ ...scan('s1', 'failed', 0), ruleSetErrors: [{ id: 'r', code: 'rule_set_changed' }] }]);
    render(<SecurityScanManager />);
    expect((await table()).getByTestId('scan-history-status-failed')).toHaveTextContent('FailedRules changed since this sweep started');
  });

  it('renders cancelled and expired scans (sweep outcomes) with their own labels', async () => {
    mockScans([scan('s1', 'cancelled', 0), scan('s2', 'expired', 0)]);
    render(<SecurityScanManager />);

    const rows = await table();
    const cancelled = rows.getByTestId('scan-history-status-cancelled');
    expect(cancelled.textContent).toBe('Cancelled');
    const expired = rows.getByTestId('scan-history-status-expired');
    expect(expired.textContent).toBe('Expired');
    const kinds = rows.getAllByTestId('scan-history-outcome').map((el) => el.getAttribute('data-outcome'));
    expect(kinds.sort()).toEqual(['cancelled', 'expired']);
  });
});

describe('SecurityScanManager history device cell', () => {
  it('links the device of each scan', async () => {
    mockScans([scan('s1', 'completed', 0)]);
    render(<SecurityScanManager />);

    const link = (await table()).getByRole('link', { name: 'Workstation 1' });
    expect(link).toHaveAttribute('href', '/devices/dev-1');
  });
});

describe('SecurityScanManager device display name (#14589)', () => {
  it('names the device by its display name in the pick list and the history', async () => {
    fetchWithAuth.mockImplementation(async (input: unknown) => {
      const url = String(input);
      if (url.startsWith('/devices/options')) {
        return ok({
          data: [{ id: 'dev-1', hostname: 'Workstation 1', displayName: 'Front desk', osType: 'windows', status: 'online', siteId: 's', orgId: 'o' }],
          page: { hasMore: false, nextCursor: null, total: 1, limit: 50 },
        });
      }
      if (url.startsWith('/security/scans?state=ended')) {
        return ok({ data: [{ ...scan('s1', 'completed', 0), deviceDisplayName: 'Front desk' }] });
      }
      return ok({ data: [] });
    });
    render(<SecurityScanManager />);

    const rows = await table();
    await screen.findByRole('checkbox', { name: /Front desk/ });
    expect(rows.getByRole('link', { name: 'Front desk' })).toBeInTheDocument();
    // The hostname is the second line of the history row and of the pick list.
    expect(screen.queryByRole('link', { name: 'Workstation 1' })).toBeNull();
    expect(rows.getByText('Workstation 1')).toBeInTheDocument();
    expect(within(screen.getByLabelText('Device choices')).getByText('Workstation 1')).toBeInTheDocument();
  });
});

describe('SecurityScanManager active scans', () => {
  it('says that a scan waits for its device, not that it runs', async () => {
    mockScans([
      { ...scan('s1', 'running', 0), finishedAt: null, waitingForDevice: true },
      { ...scan('s2', 'running', 0), finishedAt: null, waitingForDevice: false },
      { ...scan('s3', 'queued', 0), finishedAt: null, startedAt: null },
    ]);
    render(<SecurityScanManager />);

    const waiting = await screen.findByTestId('scan-active-status-s1');
    expect(waiting).toHaveTextContent('Waiting for the device');
    expect(waiting).not.toHaveTextContent(/running/i);
    expect(waiting.parentElement).not.toHaveTextContent('Started');
    const running = screen.getByTestId('scan-active-status-s2');
    expect(running).toHaveTextContent('Running');
    expect(running.parentElement).toHaveTextContent('Started');
    expect(screen.getByTestId('scan-active-status-s3')).toHaveTextContent('Queued');
  });
});
