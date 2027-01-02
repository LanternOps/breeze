import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PamOverviewTab from './PamOverviewTab';
import { fetchWithAuth } from '../../stores/auth';
import { pamTabOf } from './pamTabs';
import { parseRequestsHash } from './requestsHash';
import type { ElevationRequest } from './types';
import { onDesktop } from './desktopTestKit';

onDesktop();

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

describe('PamOverviewTab recent decisions', () => {
  const DECIDED = ['approved', 'auto_approved', 'actuating', 'denied', 'expired', 'revoked', 'withdrawn'] as const;
  type Status = (typeof DECIDED)[number];
  let rows: Partial<Record<Status, Partial<ElevationRequest>[]>>;
  let failing: Partial<Record<Status, number>>;
  const at = (minute: number) => `2026-06-10T12:${String(minute).padStart(2, '0')}:00.000Z`;
  const statusOf = (url: string) => new URL(url, 'http://x').searchParams.get('status');

  beforeEach(() => {
    rows = {};
    failing = {};
    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/pam/active') return makeJsonResponse({ active: [] });
      const status = statusOf(url);
      if (status === 'pending') return makeJsonResponse({ requests: [], pagination: { page: 1, limit: 1, total: 0 } });
      const code = failing[status as Status];
      if (code) return makeJsonResponse({}, false, code);
      const list = (rows[status as Status] ?? []).map((row) => ({ ...activeElevation, status, ...row }));
      return makeJsonResponse({ requests: list, pagination: { page: 1, limit: 10, total: list.length } });
    });
  });
  const section = () => screen.findByTestId('pam-recent-decisions');
  const shown = () => screen.getAllByTestId(/^pam-decision-/).map((row) => row.dataset.testid!.replace('pam-decision-', ''));

  it('asks for each decided status, ten of each, and never for the newest of all', async () => {
    render(<PamOverviewTab liveTick={0} />);
    await section();
    const asked = fetchWithAuthMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('limit=10'));
    expect(asked.sort()).toEqual(DECIDED.map((status) => `/pam/elevation-requests?status=${status}&limit=10`).sort());
  });

  it('shows the ten newest by the time of the decision, not of the request', async () => {
    rows = {
      approved: [{ id: 'approved-late', requestedAt: at(1), approvedAt: at(50) }],
      denied: Array.from({ length: 10 }, (_, i) => ({ id: `denied-${i}`, requestedAt: at(40), updatedAt: at(20 + i) })),
      expired: [
        { id: 'never-answered', requestedAt: at(2), expiredAt: at(45) },
        { id: 'approved-first', requestedAt: at(2), approvedAt: at(3), expiredAt: at(55) },
      ],
      revoked: [{ id: 'revoked', requestedAt: at(3), approvedAt: at(4), revokedAt: at(48) }],
      withdrawn: [{ id: 'withdrawn', requestedAt: at(3), withdrawnAt: at(46) }],
    };
    render(<PamOverviewTab liveTick={0} />);
    await section();
    expect(shown()).toEqual([
      'approved-late', 'revoked', 'withdrawn', 'never-answered',
      ...[9, 8, 7, 6, 5, 4].map((i) => `denied-${i}`),
    ]);
    expect(screen.getByTestId('pam-stat-recent')).toHaveTextContent('10');
  });

  it('says "none yet" when every read answered with none', async () => {
    render(<PamOverviewTab liveTick={0} />);
    expect(await section()).toHaveTextContent('No decided requests yet.');
    expect(screen.queryByTestId('pam-recent-failed')).toBeNull();
  });

  it('says that one read failed, keeps the others, and Retry reads it', async () => {
    rows = { approved: [{ id: 'a', approvedAt: at(5) }], denied: [{ id: 'd', updatedAt: at(6) }] };
    failing = { denied: 500 };
    render(<PamOverviewTab liveTick={0} />);
    expect(await screen.findByTestId('pam-recent-failed')).toBeInTheDocument();
    expect(shown()).toEqual(['a']);
    failing = {};
    fireEvent.click(screen.getByTestId('pam-recent-failed-retry'));
    await waitFor(() => expect(shown()).toEqual(['d', 'a']));
    expect(screen.queryByTestId('pam-recent-failed')).toBeNull();
  });

  it('claims neither "none" nor a first run when a read failed and the others have none', async () => {
    failing = { denied: 500 };
    render(<PamOverviewTab liveTick={0} />);
    expect(await screen.findByTestId('pam-recent-failed')).toBeInTheDocument();
    expect(screen.queryByText('No decided requests yet.')).toBeNull();
    expect(screen.queryByTestId('pam-setup-steps')).toBeNull();
    expect(screen.getByTestId('pam-stat-recent')).not.toHaveTextContent('0');
  });

  it('keeps the decisions of a status whose next read fails', async () => {
    rows = { denied: [{ id: 'd', updatedAt: at(6) }] };
    const { rerender } = render(<PamOverviewTab liveTick={0} />);
    await screen.findByTestId('pam-decision-d');
    failing = { denied: 500 };
    rerender(<PamOverviewTab liveTick={1} />);
    await screen.findByTestId('pam-recent-failed');
    expect(shown()).toEqual(['d']);
  });

  it('goes to the login page when the session is over', async () => {
    const { navigateTo } = await import('@/lib/navigation');
    vi.mocked(navigateTo).mockClear();
    failing = { denied: 401 };
    render(<PamOverviewTab liveTick={0} />);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/login', { replace: true }));
  });

  it('claims nothing after a failed read of everything', async () => {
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

describe('PamOverviewTab: what waits, and who may not read it', () => {
  const answers = (code: number) => fetchWithAuthMock.mockImplementation(async (input) => (code === 200
    ? makeJsonResponse({ active: [], requests: [], pagination: { page: 1, limit: 1, total: String(input).includes('status=pending') ? 4 : 0 } })
    : makeJsonResponse({ error: 'Forbidden' }, false, code)));

  it('the number of waiting requests opens the waiting requests, of every organization and flow', async () => {
    answers(200);
    render(<PamOverviewTab liveTick={0} />);
    const link = await screen.findByRole('link', { name: /Pending requests\s*4/ });
    expect(parseRequestsHash(link.getAttribute('href')!)).toEqual({ status: 'pending', flowType: '', deviceId: '', orgId: '', search: '', page: 1 });
    expect(pamTabOf(link.getAttribute('href')!)).toBe('requests');
    expect(fetchWithAuthMock).toHaveBeenCalledWith('/pam/elevation-requests?status=pending&limit=1', expect.anything());
  });

  it('a number that could not be read opens nothing', async () => {
    answers(500);
    render(<PamOverviewTab liveTick={0} />);
    await screen.findByRole('alert');
    expect(screen.queryByRole('link', { name: /Pending requests/ })).toBeNull();
  });

  it('says that access is missing, without a failure, numbers or a Retry', async () => {
    answers(403);
    render(<PamOverviewTab liveTick={0} />);
    expect(await screen.findByTestId('pam-overview-denied')).toHaveTextContent(/permission/);
    expect(screen.queryByText(/Failed to load/)).toBeNull();
    expect(screen.queryByTestId('pam-stat-pending')).toBeNull();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
  });

  it('keeps that sentence while it is read again, and shows the overview once access is there', async () => {
    answers(403);
    const { rerender } = render(<PamOverviewTab liveTick={0} />);
    const denied = await screen.findByTestId('pam-overview-denied');
    let bring!: () => void;
    const arrival = new Promise<void>((resolve) => { bring = resolve; });
    fetchWithAuthMock.mockImplementation(async () => {
      await arrival;
      return makeJsonResponse({ active: [], requests: [], pagination: { page: 1, limit: 1, total: 0 } });
    });
    rerender(<PamOverviewTab liveTick={1} />);
    expect(screen.getByTestId('pam-overview-denied')).toBe(denied);
    bring();
    expect(await screen.findByTestId('pam-stat-pending')).toHaveTextContent('0');
    expect(screen.queryByTestId('pam-overview-denied')).toBeNull();
  });
});
