import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PamOverviewTab from './PamOverviewTab';
import { fetchWithAuth } from '../../stores/auth';
import type { ElevationRequest } from './types';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

vi.mock('@/lib/navigation', () => ({
  navigateTo: vi.fn(),
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

function makeJsonResponse(payload: unknown, ok = true, status = ok ? 200 : 500): Response {
  return {
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  } as unknown as Response;
}

const activeElevation: ElevationRequest = {
  id: 'act-1',
  orgId: 'org-1',
  deviceId: 'dev-1',
  deviceHostname: 'SRV-BRAVO',
  flowType: 'tech_jit_admin',
  subjectUsername: 'tech1',
  reason: 'Patch window',
  status: 'approved',
  requestedAt: '2026-06-10T12:00:00.000Z',
  expiresAt: new Date(Date.now() + 30 * 60000).toISOString(),
};

describe('PamOverviewTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders stat cards and active elevations from the three queries', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (url === '/pam/active') {
        return makeJsonResponse({ success: true, active: [activeElevation] });
      }
      if (url.includes('status=pending')) {
        return makeJsonResponse({
          success: true,
          requests: [],
          pagination: { page: 1, limit: 1, total: 4 },
        });
      }
      return makeJsonResponse({
        success: true,
        requests: [{ ...activeElevation, id: 'dec-1', status: 'denied' }],
        pagination: { page: 1, limit: 10, total: 1 },
      });
    });

    render(<PamOverviewTab liveTick={0} />);
    await waitFor(() => {
      expect(screen.getByTestId('pam-stat-active')).toHaveTextContent('1');
    });
    expect(screen.getByTestId('pam-stat-pending')).toHaveTextContent('4');
    expect(screen.getByTestId('pam-active-row-act-1')).toHaveTextContent('SRV-BRAVO');
  });

  it('shows empty states when nothing is active', async () => {
    fetchWithAuthMock.mockImplementation(async () =>
      makeJsonResponse({
        success: true,
        active: [],
        requests: [],
        pagination: { page: 1, limit: 10, total: 0 },
      }),
    );
    render(<PamOverviewTab liveTick={0} />);
    await waitFor(() => {
      expect(screen.getByText('No active elevations')).toBeInTheDocument();
    });
    expect(screen.getByText('No decided requests yet.')).toBeInTheDocument();
  });

  it('renders the first-run setup block with a Configuration Policies link when all-zero', async () => {
    fetchWithAuthMock.mockImplementation(async () =>
      makeJsonResponse({
        success: true,
        active: [],
        requests: [],
        pagination: { page: 1, limit: 10, total: 0 },
      }),
    );
    render(<PamOverviewTab liveTick={0} />);
    await waitFor(() => {
      expect(screen.getByTestId('pam-setup-steps')).toBeInTheDocument();
    });
    expect(screen.getByTestId('pam-setup-steps')).toHaveTextContent('Configuration Policy');
  });

  it('hides the first-run setup block once there is activity', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (url === '/pam/active') {
        return makeJsonResponse({ success: true, active: [activeElevation] });
      }
      if (url.includes('status=pending')) {
        return makeJsonResponse({
          success: true,
          requests: [],
          pagination: { page: 1, limit: 1, total: 0 },
        });
      }
      return makeJsonResponse({
        success: true,
        requests: [],
        pagination: { page: 1, limit: 10, total: 0 },
      });
    });
    render(<PamOverviewTab liveTick={0} />);
    await waitFor(() => screen.getByTestId('pam-active-row-act-1'));
    expect(screen.queryByTestId('pam-setup-steps')).toBeNull();
  });

  it('shows the decider display name on recent decisions when joined by the API', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (url === '/pam/active') {
        return makeJsonResponse({ success: true, active: [] });
      }
      if (url.includes('status=pending')) {
        return makeJsonResponse({
          success: true,
          requests: [],
          pagination: { page: 1, limit: 1, total: 0 },
        });
      }
      return makeJsonResponse({
        success: true,
        requests: [
          {
            ...activeElevation,
            id: 'dec-1',
            status: 'denied',
            deniedByUserId: 'deadbeef-0000-4000-8000-000000000001',
            deniedByName: 'Jane Admin',
          },
        ],
        pagination: { page: 1, limit: 10, total: 1 },
      });
    });

    render(<PamOverviewTab liveTick={0} />);
    await waitFor(() => {
      expect(screen.getByTestId('pam-decided-by-dec-1')).toHaveTextContent('by Jane Admin');
    });
    expect(screen.getByTestId('pam-decided-by-dec-1')).not.toHaveTextContent('deadbeef');
  });

  it('falls back to a truncated user id when no name is joined', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (url === '/pam/active') {
        return makeJsonResponse({ success: true, active: [] });
      }
      if (url.includes('status=pending')) {
        return makeJsonResponse({
          success: true,
          requests: [],
          pagination: { page: 1, limit: 1, total: 0 },
        });
      }
      return makeJsonResponse({
        success: true,
        requests: [
          {
            ...activeElevation,
            id: 'dec-2',
            status: 'approved',
            approvedByUserId: 'deadbeef-0000-4000-8000-000000000001',
          },
        ],
        pagination: { page: 1, limit: 10, total: 1 },
      });
    });

    render(<PamOverviewTab liveTick={0} />);
    await waitFor(() => {
      expect(screen.getByTestId('pam-decided-by-dec-2')).toHaveTextContent('by deadbeef…');
    });
  });

  it('surfaces an error banner when a query fails', async () => {
    fetchWithAuthMock.mockImplementation(async () => makeJsonResponse({}, false, 500));
    render(<PamOverviewTab liveTick={0} />);
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('HTTP 500');
    });
  });
});

describe('PamOverviewTab device cell', () => {
  it('links the device of each active elevation, by id when the row has no hostname', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string) =>
      makeJsonResponse({
        success: true,
        active: url === '/pam/active'
          ? [activeElevation, { ...activeElevation, id: 'act-2', deviceId: 'dev-2', deviceHostname: null }]
          : [],
        requests: [],
        pagination: { page: 1, limit: 10, total: 0 },
      }),
    );
    render(<PamOverviewTab liveTick={0} />);

    expect(await screen.findByRole('link', { name: 'SRV-BRAVO' })).toHaveAttribute('href', '/devices/dev-1');
    expect(screen.getByRole('link', { name: 'dev-2' })).toHaveAttribute('href', '/devices/dev-2');
  });
});

describe('PamOverviewTab display name (#14589)', () => {
  it('names the device by its display name, keeping the hostname when there is none', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string) =>
      makeJsonResponse({
        success: true,
        active: url === '/pam/active'
          ? [
              { ...activeElevation, deviceDisplayName: 'Front Desk PC' },
              { ...activeElevation, id: 'act-2', deviceId: 'dev-2', deviceHostname: 'SNAPSHOT-HOST', deviceDisplayName: null },
            ]
          : [],
        requests: [],
        pagination: { page: 1, limit: 10, total: 0 },
      }),
    );
    render(<PamOverviewTab liveTick={0} />);

    expect(await screen.findByRole('link', { name: 'Front Desk PC' })).toHaveAttribute('href', '/devices/dev-1');
    expect(screen.getByRole('link', { name: 'SNAPSHOT-HOST' })).toHaveAttribute('href', '/devices/dev-2');
    expect(screen.getByText('SRV-BRAVO')).toHaveAttribute('title', 'SRV-BRAVO');
    expect(screen.getAllByText('SNAPSHOT-HOST')).toHaveLength(1);
    expect(screen.queryByRole('link', { name: 'SRV-BRAVO' })).toBeNull();
  });
});

describe('PamOverviewTab recent decisions say what they looked at (F4)', () => {
  const pending = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ ...activeElevation, id: `p-${i}`, status: 'pending' as const }));
  const deniedRow = { ...activeElevation, id: 'dec-1', status: 'denied' as const };
  function serve(requests: unknown[], total?: number) {
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (url === '/pam/active') return makeJsonResponse({ active: [] });
      if (url.includes('status=pending')) return makeJsonResponse({ requests: [], pagination: { page: 1, limit: 1, total: 5 } });
      return makeJsonResponse({ requests, ...(total === undefined ? {} : { pagination: { page: 1, limit: 10, total } }) });
    });
  }
  const section = () => screen.findByTestId('pam-recent-decisions');

  it('names the requests the count is taken from, at the tile and at the list', async () => {
    serve([...pending(9), deniedRow], 40);
    render(<PamOverviewTab liveTick={0} />);
    expect(await section()).toHaveTextContent('Among the 10 newest requests');
    expect(screen.getByTestId('pam-stat-recent')).toHaveTextContent('Among the 10 newest requests');
    expect(screen.getByTestId('pam-stat-recent')).toHaveTextContent('1');
  });

  it('does not say "none yet" when only the newest requests were looked at', async () => {
    serve(pending(10), 40);
    render(<PamOverviewTab liveTick={0} />);
    expect(await section()).toHaveTextContent('None of the 10 newest requests is decided yet.');
    expect(screen.queryByText('No decided requests yet.')).toBeNull();
  });

  it('says "none yet" when every request was looked at', async () => {
    serve(pending(3), 3);
    render(<PamOverviewTab liveTick={0} />);
    expect(await section()).toHaveTextContent('No decided requests yet.');
  });

  it('claims nothing after a failed read', async () => {
    fetchWithAuthMock.mockImplementation(async () => makeJsonResponse({}, false, 500));
    render(<PamOverviewTab liveTick={0} />);
    await screen.findByRole('alert');
    expect(screen.queryByText('No decided requests yet.')).toBeNull();
    expect(screen.queryByText('No active elevations')).toBeNull();
    for (const id of ['pam-stat-active', 'pam-stat-pending', 'pam-stat-recent']) {
      expect(screen.getByTestId(id)).not.toHaveTextContent('0');
    }
  });
});
