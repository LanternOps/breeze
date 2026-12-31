import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import PatchInstallHistory from './PatchInstallHistory';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);

function entry(result: Record<string, unknown>) {
  return {
    id: 'cmd-1',
    type: 'install_patches',
    status: 'completed',
    createdAt: '2026-09-02T14:00:00Z',
    completedAt: '2026-09-02T14:05:00Z',
    result,
  };
}

async function renderHistory(result: Record<string, unknown>) {
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ history: [entry(result)], total: 1 }),
  } as unknown as Response);
  render(<PatchInstallHistory deviceId="device-1" />);
  const rows = await screen.findAllByRole('row');
  // rows[0] is the header; open the first data row to reveal HistoryDetail.
  fireEvent.click(rows[1]!);
}

describe('PatchInstallHistory restore-point badge (#4759)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders the restore-point badge when the stored result carries an outcome', async () => {
    await renderHistory({
      installedCount: 2,
      failedCount: 0,
      restorePoint: {
        status: 'created',
        requestId: 'r-1',
        attemptedAt: '2026-09-02T14:03:00Z',
        durationMs: 900,
      },
    });
    const badge = await screen.findByTestId('restore-point-badge');
    expect(badge.textContent).toMatch(/restore point creation confirmed/i);
  });

  it('renders nothing for a result without an outcome (agent that predates #4609)', async () => {
    await renderHistory({ installedCount: 2, failedCount: 0 });
    await waitFor(() => expect(screen.getByText('2', { selector: 'p.text-success-ink' })).toBeTruthy());
    expect(screen.queryByTestId('restore-point-badge')).toBeNull();
  });
});

describe('PatchInstallHistory cancelled operations', () => {
  const showCancelled = async (result?: Record<string, unknown>) => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ history: [{ ...entry({}), status: 'cancelled', result }], total: 1 }),
    } as unknown as Response);
    render(<PatchInstallHistory deviceId="device-1" />);
    const rows = await screen.findAllByRole('row');
    fireEvent.click(rows[1]!);
    return rows[1]!;
  };
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reads Cancelled, not Pending, and says why when every patch was left out', async () => {
    const row = await showCancelled({ status: 'cancelled', reason: 'all_patches_left_out_by_decision' });
    expect(row.textContent).toContain('Cancelled');
    expect(row.textContent).not.toContain('Pending');
    expect(await screen.findByText(/every update for this device was declined or deferred/)).toBeTruthy();
    expect(screen.queryByText('No detailed patch results available.')).toBeNull();
  });

  it.each([[undefined], [{ reason: 'a_reason_of_a_newer_server' }]])('has no sentence for the result %o', async (result) => {
    const row = await showCancelled(result);
    expect(row.textContent).toContain('Cancelled');
    expect(await screen.findByText('No detailed patch results available.')).toBeTruthy();
    expect(screen.queryByText(/a_reason_of_a_newer_server|skipReasons/)).toBeNull();
  });
});

describe('PatchInstallHistory pagination (#14189)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('gives the previous and next page buttons accessible names', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ history: [entry({ installedCount: 1, failedCount: 0 })], total: 30 }),
    } as unknown as Response);
    render(<PatchInstallHistory deviceId="device-1" />);

    expect(await screen.findByRole('button', { name: 'Previous page' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Next page' })).toBeTruthy();
  });
});

describe('PatchInstallHistory reads that fail', () => {
  const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
  const good = () => Promise.resolve(answer({ data: { history: [entry({ installedCount: 1 })], total: 1 } }));
  const FAULTS: [string, () => Promise<Response>][] = [
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a 500', () => Promise.resolve(answer({}, 500))],
    ['an answer without a list', () => Promise.resolve(answer({ data: {} }))],
  ];
  beforeEach(() => {
    fetchMock.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it.each(FAULTS)('%s is not "no operations", and Retry reads again', async (_name, fault) => {
    fetchMock.mockImplementation(fault);
    render(<PatchInstallHistory deviceId="device-1" />);
    expect(await screen.findByTestId('patch-history-error')).toBeTruthy();
    expect(screen.queryByTestId('patch-history-empty')).toBeNull();
    expect(screen.queryByText('0 operations')).toBeNull();
    fetchMock.mockImplementation(good);
    fireEvent.click(screen.getByTestId('patch-history-error-retry'));
    expect(await screen.findByText('Install', { selector: 'span' })).toBeTruthy();
  });

  it.each(FAULTS)('%s at a refresh keeps the rows under a notice', async (_name, fault) => {
    fetchMock.mockImplementation(good);
    render(<PatchInstallHistory deviceId="device-1" />);
    await screen.findByText('Install', { selector: 'span' });
    fetchMock.mockImplementation(fault);
    fireEvent.click(screen.getByTestId('patch-history-refresh'));
    expect(await screen.findByTestId('patch-history-stale')).toBeTruthy();
    expect(screen.getByText('Install', { selector: 'span' })).toBeTruthy();
  });

  it('a refusal takes the rows away and offers no Retry', async () => {
    fetchMock.mockImplementation(good);
    render(<PatchInstallHistory deviceId="device-1" />);
    await screen.findByText('Install', { selector: 'span' });
    fetchMock.mockResolvedValue(answer({}, 403));
    fireEvent.click(screen.getByTestId('patch-history-refresh'));
    expect(await screen.findByTestId('patch-history-denied')).toBeTruthy();
    expect(screen.queryByText('Install', { selector: 'span' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('a filter without a match is not "no operations", and can be cleared', async () => {
    fetchMock.mockImplementation((url) => (String(url).includes('status=')
      ? Promise.resolve(answer({ data: { history: [], total: 0 } })) : good()));
    render(<PatchInstallHistory deviceId="device-1" />);
    await screen.findByText('Install', { selector: 'span' });
    fireEvent.change(screen.getAllByRole('combobox')[1]!, { target: { value: 'failed' } });
    fireEvent.click(await screen.findByTestId('patch-history-no-match-clear-filters'));
    expect(await screen.findByText('Install', { selector: 'span' })).toBeTruthy();
    expect(screen.queryByTestId('patch-history-empty')).toBeNull();
  });

  it('no operations still says so', async () => {
    fetchMock.mockResolvedValue(answer({ data: { history: [], total: 0 } }));
    render(<PatchInstallHistory deviceId="device-1" />);
    expect(await screen.findByTestId('patch-history-empty')).toBeTruthy();
  });
});
