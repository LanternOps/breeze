import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ElevationRequest } from './types';

type Perm = { resource: string; action: string };
const { fetchWithAuth, grants } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), grants: { list: [] as Perm[] } }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth,
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: Perm[] } }) => unknown) => selector({ user: { permissions: grants.list } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import PamOverviewTab from './PamOverviewTab';
import { useOrgStore } from '../../stores/orgStore';
import { showToast } from '../shared/Toast';
import { answer, deferred, settle, type Handler } from '../security/readStatesTestKit';

const elevation: ElevationRequest = {
  id: 'act-1', orgId: 'org-1', deviceId: 'dev-1', deviceHostname: 'SRV-BRAVO', deviceDisplayName: 'Front desk',
  flowType: 'uac_intercept', subjectUsername: 'jdoe', reason: 'Patch', targetExecutablePath: 'C:\\setup.exe',
  status: 'approved', requestedAt: '2026-06-10T12:00:00.000Z', approvedAt: '2026-06-10T12:01:00.000Z',
  expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
};
const revoked: ElevationRequest = { ...elevation, status: 'revoked', revokedAt: '2026-06-10T12:05:00.000Z', cleanupState: 'trying' };

/** What the server holds; a test changes it between two reads. */
let server: { active: ElevationRequest[]; revoked: ElevationRequest[] };
let revokeAnswer: Handler;
let readsFail: boolean;

beforeEach(() => {
  vi.clearAllMocks();
  grants.list = [{ resource: 'pam', action: 'approve' }];
  server = { active: [elevation], revoked: [] };
  readsFail = false;
  revokeAnswer = () => {
    server = { active: [], revoked: [revoked] };
    return answer({ success: true, id: 'act-1', status: 'revoked', enforcementStatus: 'cleanup_pending' });
  };
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return revokeAnswer(url, init);
    if (readsFail) return answer({}, 500);
    if (url === '/pam/active') return answer({ active: server.active });
    const requests = url.includes('status=revoked') ? server.revoked : [];
    return answer({ requests, pagination: { page: 1, limit: 10, total: requests.length } });
  });
});

const writes = () => fetchWithAuth.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');

async function revoke(reason = 'No longer needed') {
  fireEvent.click(await screen.findByTestId('pam-active-revoke-act-1'));
  expect(writes()).toHaveLength(0);
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toHaveTextContent('Front desk (SRV-BRAVO)');
  fireEvent.change(within(dialog).getByTestId('pam-revoke-reason'), { target: { value: reason } });
  fireEvent.click(within(dialog).getByTestId('pam-revoke-submit'));
}

describe('Overview: revoking an active elevation', () => {
  it('asks for a reason, sends the request of the Requests tab, and the decision says that the device has not confirmed', async () => {
    render(<PamOverviewTab liveTick={0} />);
    await revoke();
    const row = await screen.findByTestId('pam-decision-act-1');
    expect(writes().map(([url, init]) => [url, JSON.parse((init as RequestInit).body as string)])).toEqual([
      ['/pam/elevation-requests/act-1/revoke', { reason: 'No longer needed' }],
    ]);
    expect(row).toHaveTextContent('Revoked');
    expect(within(row).getByTestId('pam-open-cleanup-act-1')).toHaveTextContent('Not confirmed by the device yet');
    expect(screen.queryByTestId('pam-active-row-act-1')).toBeNull();
    expect(screen.getByTestId('pam-stat-active')).toHaveTextContent('0');
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('keeps what the server answered when the page cannot be read again', async () => {
    const answered = revokeAnswer;
    revokeAnswer = (url, init) => { readsFail = true; return answered(url, init); };
    render(<PamOverviewTab liveTick={0} />);
    await revoke();
    const row = await screen.findByTestId('pam-decision-act-1');
    await settle();
    expect(row).toHaveTextContent('Not confirmed by the device yet');
    expect(screen.queryByTestId('pam-active-row-act-1')).toBeNull();
  });

  describe('of an older request, behind ten newer revocations', () => {
    const newer = Array.from({ length: 10 }, (_, i) => ({ ...revoked, id: `new-${i}`, requestedAt: '2026-06-11T12:00:00.000Z', revokedAt: '2026-06-11T12:05:00.000Z', cleanupState: null }));
    /** What the server says of the one request, asked for by its own time. */
    let own: ElevationRequest[];
    beforeEach(() => {
      own = [];
      revokeAnswer = () => {
        server = { active: [], revoked: newer };
        return answer({ success: true, id: 'act-1', status: 'revoked', enforcementStatus: 'cleanup_pending' });
      };
      const normal = fetchWithAuth.getMockImplementation()!;
      fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => (url.includes('from=')
        ? answer({ requests: own, pagination: { page: 1, limit: 10, total: own.length } }) : normal(url, init)));
    });

    it('stays after each refresh, and does not say that Breeze keeps trying', async () => {
      const { rerender } = render(<PamOverviewTab liveTick={0} />);
      await revoke();
      await settle();
      rerender(<PamOverviewTab liveTick={1} />);
      await settle();
      const row = screen.getByTestId('pam-decision-act-1');
      expect(row).toHaveTextContent('Not confirmed by the device yet.');
      expect(row).not.toHaveTextContent('keeps trying');
    });

    it('says what the server says of it as soon as that is known', async () => {
      const { rerender } = render(<PamOverviewTab liveTick={0} />);
      own = [{ ...revoked, revokedAt: new Date().toISOString() }];
      await revoke();
      await waitFor(() => expect(screen.getByTestId('pam-decision-act-1')).toHaveTextContent('Breeze keeps trying'));
      own = [{ ...revoked, revokedAt: new Date().toISOString(), cleanupState: null }];
      rerender(<PamOverviewTab liveTick={1} />);
      await waitFor(() => expect(screen.queryByTestId('pam-open-cleanup-act-1')).toBeNull());
      expect(screen.getByTestId('pam-decision-act-1')).toHaveTextContent('Revoked');
    });

    it('a failed look at it is said, and what was known of it stays', async () => {
      const normal = fetchWithAuth.getMockImplementation()!;
      fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => (url.includes('from=') ? answer({}, 500) : normal(url, init)));
      render(<PamOverviewTab liveTick={0} />);
      await revoke();
      expect(await screen.findByTestId('pam-recent-failed')).toHaveTextContent('Revoked: as read');
      expect(screen.getByTestId('pam-decision-act-1')).toHaveTextContent('Not confirmed by the device yet.');
    });
  });

  it('a read that began before the answer does not bring the elevation back', async () => {
    const { rerender } = render(<PamOverviewTab liveTick={0} />);
    await screen.findByTestId('pam-active-row-act-1');
    const late = deferred<Response>();
    const normal = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => (url === '/pam/active' ? late.promise : normal(url, init)));
    rerender(<PamOverviewTab liveTick={1} />);
    fetchWithAuth.mockImplementation(normal);
    await revoke();
    await screen.findByTestId('pam-decision-act-1');
    late.resolve(answer({ active: [elevation] }));
    await settle();
    expect(screen.queryByTestId('pam-active-row-act-1')).toBeNull();
  });

  it('is not outdone by the older approval, also when the clock of the computer is slow', async () => {
    const approved = { ...elevation, updatedAt: new Date(Date.now() + 5 * 60_000).toISOString() };
    const normal = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => (!init?.method && !readsFail && url.includes('status=approved')
      ? answer({ requests: [approved], pagination: { page: 1, limit: 10, total: 1 } }) : normal(url, init)));
    const answered = revokeAnswer;
    revokeAnswer = (url, init) => { readsFail = true; return answered(url, init); };
    render(<PamOverviewTab liveTick={0} />);
    await revoke();
    await settle();
    expect(screen.getByTestId('pam-decision-act-1')).toHaveTextContent('Not confirmed by the device yet');
  });

  it('a late answer does not close the question about another elevation', async () => {
    server.active = [elevation, { ...elevation, id: 'act-2' }];
    const late = deferred<Response>();
    revokeAnswer = () => late.promise;
    render(<PamOverviewTab liveTick={0} />);
    await revoke();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByTestId('pam-active-revoke-act-2'));
    fireEvent.change(await screen.findByTestId('pam-revoke-reason'), { target: { value: 'Second' } });
    late.resolve(answer({ success: true, id: 'act-1', status: 'revoked', enforcementStatus: 'cleanup_pending' }));
    await settle();
    expect(screen.getByTestId('pam-revoke-reason')).toHaveValue('Second');
  });

  it('nothing stays once the page is refused', async () => {
    const { rerender } = render(<PamOverviewTab liveTick={0} />);
    await screen.findByTestId('pam-active-row-act-1');
    fetchWithAuth.mockImplementation(async () => answer({}, 403));
    rerender(<PamOverviewTab liveTick={1} />);
    await waitFor(() => expect(screen.queryByTestId('pam-active-row-act-1')).toBeNull());
  });

  it('a refusal stays in the question, with the reason that was typed', async () => {
    revokeAnswer = () => answer({ error: 'Site access denied' }, 403);
    render(<PamOverviewTab liveTick={0} />);
    await revoke('Typed text');
    expect(await screen.findByRole('alert')).toHaveTextContent('Site access denied');
    expect(screen.getByTestId('pam-revoke-reason')).toHaveValue('Typed text');
    expect(screen.getByTestId('pam-active-row-act-1')).toBeInTheDocument();
  });

  it('an elevation that had ended already is read again, and is not called revoked', async () => {
    revokeAnswer = () => {
      server = { active: [], revoked: [] };
      return answer({ success: false, error: 'Request is not active (current status: expired)' }, 409);
    };
    render(<PamOverviewTab liveTick={0} />);
    await revoke();
    await waitFor(() => expect(screen.queryByTestId('pam-active-row-act-1')).toBeNull());
    expect(screen.queryByTestId('pam-decision-act-1')).toBeNull();
  });

  it('is not offered without the permission to decide', async () => {
    grants.list = [{ resource: 'devices', action: 'read' }, { resource: 'pam', action: 'manage_policy' }];
    render(<PamOverviewTab liveTick={0} />);
    await screen.findByTestId('pam-active-row-act-1');
    expect(screen.queryByTestId('pam-active-revoke-act-1')).toBeNull();
  });
});

describe('Overview: a part that cannot be read', () => {
  it('says which decisions are old, and since when, and does not report a full read', async () => {
    const onRead = vi.fn();
    const normal = fetchWithAuth.getMockImplementation()!;
    let approvedFails = false;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (!url.includes('status=approved')) return normal(url, init);
      return approvedFails ? answer({}, 500) : answer({ requests: [elevation], pagination: { page: 1, limit: 10, total: 1 } });
    });
    const { rerender } = render(<PamOverviewTab liveTick={0} onRead={onRead} />);
    await screen.findByTestId('pam-decision-act-1');
    expect(onRead).toHaveBeenLastCalledWith(expect.any(Date));
    approvedFails = true;
    rerender(<PamOverviewTab liveTick={1} onRead={onRead} />);
    const notice = await screen.findByTestId('pam-recent-failed');
    expect(notice).toHaveTextContent('Approved: as read');
    expect(notice).not.toHaveTextContent('Denied');
    expect(onRead).toHaveBeenLastCalledWith('partial');
  });

  it('says of decisions that were never read that they are missing', async () => {
    const normal = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => (url.includes('status=denied') ? answer({}, 500) : normal(url, init)));
    render(<PamOverviewTab liveTick={0} />);
    expect(await screen.findByTestId('pam-recent-failed')).toHaveTextContent('Denied: not read');
  });
});

it('nothing of the former organization stays after a switch, also when its answer comes late', async () => {
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false } as never);
  const { rerender } = render(<PamOverviewTab liveTick={0} />);
  await screen.findByTestId('pam-active-row-act-1');
  const former = deferred<Response>();
  const normal = fetchWithAuth.getMockImplementation()!;
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => (url === '/pam/active' ? former.promise : normal(url, init)));
  rerender(<PamOverviewTab liveTick={1} />);
  const next = deferred<Response>();
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => (url === '/pam/active' ? next.promise : normal(url, init)));
  act(() => useOrgStore.setState({ currentOrgId: 'org-2' } as never));
  expect(screen.queryByTestId('pam-active-row-act-1')).toBeNull();
  former.resolve(answer({ active: [elevation] }));
  await settle();
  expect(screen.queryByTestId('pam-active-row-act-1')).toBeNull();
  next.resolve(answer({ active: [{ ...elevation, id: 'act-9' }] }));
  expect(await screen.findByTestId('pam-active-row-act-9')).toBeInTheDocument();
});

it('the answer to a revocation in the former organization does not reach the list of the next one', async () => {
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false } as never);
  const late = deferred<Response>();
  revokeAnswer = () => late.promise;
  render(<PamOverviewTab liveTick={0} />);
  await revoke();
  server = { active: [], revoked: [] };
  act(() => useOrgStore.setState({ currentOrgId: 'org-2' } as never));
  await settle();
  expect(screen.queryByRole('dialog')).toBeNull();
  late.resolve(answer({ success: true, id: 'act-1', status: 'revoked', enforcementStatus: 'cleanup_pending' }));
  await settle();
  expect(screen.queryByTestId('pam-decision-act-1')).toBeNull();
});

it('the device of a recent decision opens its record', async () => {
  server = { active: [], revoked: [revoked] };
  render(<PamOverviewTab liveTick={0} />);
  const row = await screen.findByTestId('pam-decision-act-1');
  expect(within(row).getByRole('link', { name: 'Front desk' })).toHaveAttribute('href', '/devices/dev-1');
});
