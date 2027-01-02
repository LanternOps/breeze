import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import FleetOrchestrationPage from './FleetOrchestrationPage';
import { fetchWithAuth } from '../../stores/auth';

const setPageContext = vi.hoisted(() => vi.fn());
const scope = vi.hoisted(() => ({ current: { scope: 'org', orgId: 'org-1' } as { scope: string; orgId?: string } }));
const ALL = [{ resource: '*', action: '*' }];
const person = vi.hoisted(() => ({ permissions: undefined as Array<{ resource: string; action: string }> | undefined }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { permissions: person.permissions } }),
}));
vi.mock('@/hooks/useOrgScope', () => ({
  getOrgScope: () => scope.current,
  useOrgScope: () => ({ ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null }),
  orgScopeKey: () => 'org:org-1',
}));
vi.mock('@/stores/aiStore', () => ({ useAiStore: { getState: () => ({ setPageContext }) } }));
vi.mock('./FindingsFeed', () => ({ default: () => <div>Findings</div> }));
vi.mock('./FixPickerModal', () => ({ default: () => null }));
vi.mock('./RunProgressPanel', () => ({ default: () => null }));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const FIGURES = ['policies', 'deployments', 'patches', 'alerts', 'groups', 'automations', 'maintenance', 'reports'];
const figure = (id: string) => screen.getByTestId(`fleet-stat-${id}`).querySelector('span')!.textContent;

/** Each list sends a page of rows and its real total. */
function serve(url: string): Response {
  const { pathname, searchParams: q } = new URL(url, 'http://local');
  const rows = (n: number, row: object = {}) => Array.from({ length: Math.min(n, Number(q.get('limit') ?? 25)) }, () => row);
  switch (pathname) {
    case '/configuration-policies': {
      const total = q.get('status') === 'active' ? 61 : 80;
      return json({ data: rows(total, { status: 'active' }), pagination: { page: 1, limit: 25, total } });
    }
    case '/policies/compliance/stats': return json({ data: { complianceOverview: { non_compliant: 4 } } });
    case '/deployments': return json({
      data: rows(120, { status: 'completed' }), total: 120,
      ...(q.get('counts') === 'status' ? { byStatus: { running: 50, installing: 2, completed: 60, pending: 8 } } : {}),
    });
    case '/patches/compliance': return json({ data: { summary: { total: 9, pending: 6, installed: 3, failed: 0, missing: 0 } } });
    case '/alerts/summary': return json({ total: 3, bySeverity: { critical: 1 } });
    case '/automations': return json({ data: rows(70), pagination: { page: 1, limit: 50, total: 70 } });
    // A stored window is 'scheduled' or 'cancelled'; what is open now is in the answer about its dates.
    case '/maintenance/windows': return json({ data: [{ id: 'w1', status: 'scheduled' }, { id: 'w2', status: 'scheduled' }, { id: 'w3', status: 'cancelled' }] });
    case '/maintenance/active': return json({ data: [
      { id: 'o1', windowId: 'w1', status: 'scheduled' }, { id: 'o2', windowId: 'w1', status: 'active' }, { id: 'o3', windowId: 'w2', status: 'scheduled' },
    ] });
    case '/groups': return json({ data: [{}, {}], total: 2 });
    case '/reports': return json({ data: rows(55), pagination: { page: 1, limit: 50, total: 55 } });
    default: return json({}, 404);
  }
}
async function show() {
  render(<FleetOrchestrationPage />);
  await waitFor(() => expect(screen.queryByTestId('fleet-stats-loading')).not.toBeInTheDocument());
}

describe('fleet figures', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    person.permissions = ALL;
    scope.current = { scope: 'org', orgId: 'org-1' };
  });

  it.each([
    ['a refused read', async () => json({ error: 'x' }, 500)],
    ['a dropped connection', async () => { throw new Error('offline'); }],
  ])('after %s every figure is "—", none is 0', async (_name, answer) => {
    vi.mocked(fetchWithAuth).mockImplementation(answer);
    await show();
    for (const id of FIGURES) expect(figure(id), id).toBe('—');
    expect(screen.queryByText('0')).not.toBeInTheDocument();
    // The assistant is not told "none" either.
    const { data } = setPageContext.mock.calls[0]![0];
    for (const key of ['policyCount', 'activeDeployments', 'pendingPatches', 'groupCount']) expect(data).not.toHaveProperty(key);
  });

  it('names the parts that failed by their titles on the page, not by the names of the reads', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async (url) => (
      /compliance|status=active/.test(String(url)) ? json({ error: 'x' }, 500) : serve(String(url))
    ));
    await show();
    expect(screen.getByText('Some data may be incomplete. Failed to load: Policies, Policy Compliance, Patch Posture')).toBeInTheDocument();
  });

  it('counts whole lists, not the first page', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async (url) => serve(String(url)));
    await show();
    expect(Object.fromEntries(FIGURES.map((id) => [id, figure(id)]))).toEqual({
      policies: '80', deployments: '52', patches: '6', alerts: '3', groups: '2', automations: '70', maintenance: '2', reports: '55',
    });
    expect(setPageContext.mock.calls[0]![0].data).toMatchObject({ policyCount: 80, activePolicies: 61, activeDeployments: 52 });
  });

  it('the policy figures count what the policies list shows for the organization in view', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async (url) => serve(String(url)));
    const policyReads = () => vi.mocked(fetchWithAuth).mock.calls
      .filter(([url]) => String(url).startsWith('/configuration-policies'))
      .map(([url, options]) => [Object.fromEntries(new URL(String(url), 'http://local').searchParams), options]);
    await show();
    expect(policyReads()).toEqual([
      [{ limit: '1', appliesToOrgId: 'org-1' }, { skipOrgIdInjection: true }],
      [{ status: 'active', limit: '1', appliesToOrgId: 'org-1' }, { skipOrgIdInjection: true }],
    ]);

    cleanup();
    vi.mocked(fetchWithAuth).mockClear();
    scope.current = { scope: 'all' };
    await show();
    expect(policyReads()).toEqual([
      [{ limit: '1' }, { skipOrgIdInjection: true }],
      [{ status: 'active', limit: '1' }, { skipOrgIdInjection: true }],
    ]);
  });

  it('no window that is open now is 0, and all organizations at once have no such number', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async (url) => (
      String(url).startsWith('/maintenance/active') ? json({ data: [] }) : serve(String(url))
    ));
    await show();
    expect(figure('maintenance')).toBe('0');

    cleanup();
    vi.mocked(fetchWithAuth).mockClear();
    scope.current = { scope: 'all' };
    await show();
    expect(figure('maintenance')).toBe('—');
    expect(vi.mocked(fetchWithAuth).mock.calls.filter(([url]) => String(url).includes('maintenance'))).toEqual([]);
  });

  it('an alert summary without a total is "—", not 0', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async (url) =>
      String(url).startsWith('/alerts/summary') ? json({ bySeverity: {} }) : serve(String(url)));
    await show();
    expect(figure('alerts')).toBe('—');
  });
});

describe('a person who may not read everything', () => {
  const DEVICES = [{ resource: 'devices', action: 'read' }];
  const asked = () => vi.mocked(fetchWithAuth).mock.calls.map(([url]) => new URL(String(url), 'http://local').pathname);
  /** As the server: automations, alerts and reports have a permission of their own. */
  const serveWhatIsAllowed = (...failing: string[]) => vi.mocked(fetchWithAuth).mockImplementation(async (url) => {
    const { pathname } = new URL(String(url), 'http://local');
    const area = /^\/(alerts|automations|reports)/.exec(pathname)?.[1];
    const allowed = !area || person.permissions?.some((p) => p.resource === '*' || p.resource === area);
    if (!allowed) return json({ error: 'Permission denied' }, 403);
    return failing.includes(pathname) ? json({ error: 'x' }, 500) : serve(String(url));
  });

  beforeEach(() => {
    vi.clearAllMocks();
    scope.current = { scope: 'org', orgId: 'org-1' };
  });

  it('is asked nothing of what they may not read, and is not warned of it', async () => {
    person.permissions = [...DEVICES, { resource: 'alerts', action: 'read' }, { resource: 'reports', action: 'read' }];
    serveWhatIsAllowed();
    await show();
    expect(figure('automations')).toBe('—');
    expect(figure('alerts')).toBe('3');
    expect(figure('reports')).toBe('55');
    expect(asked()).not.toContain('/automations');
    expect(screen.queryByText(/Some data may be incomplete/)).toBeNull();
  });

  it('is still warned of a read that failed, by that name alone', async () => {
    person.permissions = DEVICES;
    serveWhatIsAllowed('/groups');
    await show();
    expect(screen.getByText(/Some data may be incomplete/)).toHaveTextContent(/Failed to load: Groups$/);
    for (const path of ['/automations', '/alerts/summary', '/reports']) expect(asked()).not.toContain(path);
  });

  it('who may read none of it is asked nothing and told of no failure', async () => {
    person.permissions = [{ resource: 'ai_agents', action: 'read' }];
    vi.mocked(fetchWithAuth).mockImplementation(async () => json({ error: 'Permission denied' }, 403));
    await show();
    expect(asked()).toEqual([]);
    for (const id of FIGURES) expect(figure(id), id).toBe('—');
    expect(screen.queryByText(/Some data may be incomplete/)).toBeNull();
  });

  it('whose permissions arrive after the page: what was refused before is no failure then', async () => {
    person.permissions = undefined;
    serveWhatIsAllowed();
    const { rerender } = render(<FleetOrchestrationPage />);
    await waitFor(() => expect(screen.queryByTestId('fleet-stats-loading')).not.toBeInTheDocument());
    person.permissions = DEVICES;
    rerender(<FleetOrchestrationPage />);
    await waitFor(() => expect(screen.queryByText(/Some data may be incomplete/)).toBeNull());
    expect(figure('policies')).toBe('80');
  });

  it('the permissions of a person who may read everything ask for nothing twice', async () => {
    person.permissions = undefined;
    vi.mocked(fetchWithAuth).mockImplementation(async (url) => serve(String(url)));
    const { rerender } = render(<FleetOrchestrationPage />);
    await waitFor(() => expect(screen.queryByTestId('fleet-stats-loading')).not.toBeInTheDocument());
    const before = asked().length;
    person.permissions = ALL;
    rerender(<FleetOrchestrationPage />);
    expect(asked()).toHaveLength(before);
  });
});
