import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListSecurityStatusProjection, DeviceSummary } from '@breeze/shared';

import '@/lib/i18n';
import { json, serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';

// The Firewall page on the shared device list (#13868, W6b item 3).

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));

import FirewallPage from './FirewallPage';
import { securityStatusFixture } from './securityTestFixtures';

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'firewall-list';
const ORG_A = 'org-a';
const SUMMARY = { total: 9, enabled: 6, disabled: 2, unknown: 1, coveragePercent: 67 };

const device = (n: number, p: Partial<DeviceListSecurityStatusProjection>, over: Partial<DeviceSummary> = {}) =>
  summary(n, { orgId: ORG_A, orgName: 'Alpha Org', projections: { securityStatus: securityStatusFixture(p) }, ...over });

const ROWS = () => [
  device(1, { firewallEnabled: true }),
  device(2, { firewallEnabled: false }),
  device(3, { firewallEnabled: null }),
];

type Answer = (url: string, body: unknown) => Response | undefined;

function serve(opts: { rows?: DeviceSummary[]; list?: Response; other?: Answer } = {}) {
  const rows = opts.rows ?? ROWS();
  return serveDeviceList(fetchMock, () => opts.list ?? { rows, total: rows.length }, (url, body) => {
    const own = opts.other?.(url, body);
    if (own) return own;
    if (url.startsWith('/security/firewall')) return json({ data: [], summary: SUMMARY });
    return json({ data: [] });
  });
}

const table = () => screen.findByTestId(`${LIST}-table`);
const lastQuery = (server: ReturnType<typeof serve>) => server.queries[server.queries.length - 1];

beforeEach(() => {
  fetchMock.mockReset();
  window.history.replaceState(null, '', '/security/firewall');
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: ORG_A, name: 'Alpha Org' }] } as never);
});

describe('FirewallPage on the shared device list', () => {
  it('reads the securityStatus projection, one row per device', async () => {
    const server = serve();
    render(<FirewallPage />);
    await table();
    expect(server.queries[0]).toMatchObject({ scope: {}, class: 'agent', include: [{ name: 'securityStatus', args: {} }] });
    expect(server.queries[0].filter).toBeUndefined();
  });

  it('draws the firewall column, sorting on the server; a reading the device did not give stays blank', async () => {
    const server = serve();
    render(<FirewallPage />);
    const t = await table();
    const headers = within(t).getAllByRole('columnheader').map((h) => h.textContent?.trim()).join('|');
    expect(headers).toContain('Firewall');
    // The profiles and rule count are not on the list.
    expect(headers).not.toContain('Rules');
    expect(within(t).getByTestId(`firewall-enabled-${uuid(1)}`)).toHaveTextContent('Enabled');
    expect(within(t).getByTestId(`firewall-enabled-${uuid(2)}`)).toHaveTextContent('Disabled');
    expect(within(t).getByTestId(`firewall-enabled-${uuid(3)}`)).toHaveTextContent(/^-$/);

    const header = within(t).getByRole('columnheader', { name: /^Firewall/ });
    fireEvent.click(within(header).getByRole('button'));
    await waitFor(() => expect(lastQuery(server).sort?.key).toBe('securityStatus.firewallEnabled'));
  });

  it.each([
    ['Enabled', { field: 'securityStatus.firewallEnabled', operator: 'equals', value: true }],
    ['Disabled', { field: 'securityStatus.firewallEnabled', operator: 'equals', value: false }],
    ['Windows', { field: 'osType', operator: 'equals', value: 'windows' }],
    ['macOS', { field: 'osType', operator: 'equals', value: 'macos' }],
    ['Linux', { field: 'osType', operator: 'equals', value: 'linux' }],
  ])('the %s quick filter asks the server for the matching devices', async (label, condition) => {
    const server = serve();
    render(<FirewallPage />);
    await table();
    fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByRole('button', { name: label }));
    await waitFor(() => expect(lastQuery(server).filter).toEqual({ operator: 'AND', conditions: [condition] }));
  });

  it('keeps the summary tiles and the coverage bar from the firewall endpoint', async () => {
    const server = serve();
    const { container } = render(<FirewallPage />);
    await waitFor(() => expect(screen.getByTestId('firewall-stat-total')).toHaveTextContent('9'));
    expect(screen.getByTestId('firewall-stat-enabled')).toHaveTextContent('6');
    expect(screen.getByTestId('firewall-stat-disabled')).toHaveTextContent('2');
    expect(screen.getByTestId('firewall-stat-coverage')).toHaveTextContent('67%');
    expect(container.querySelector('.bg-sky-500')).not.toBeNull();
    expect(server.calls.filter((c) => c.url.startsWith('/security/firewall')).map((c) => c.url)).toEqual(['/security/firewall?limit=1']);
  });

  it('a failed summary shows dashes and no coverage bar; the list stays up', async () => {
    serve({ other: (url) => (url.startsWith('/security/firewall') ? json({ error: 'x' }, 500) : undefined) });
    const { container } = render(<FirewallPage />);
    await table();
    await waitFor(() => expect(screen.getByTestId('firewall-summary-error')).toBeInTheDocument());
    expect(screen.getByTestId('firewall-stat-coverage')).toHaveTextContent('—');
    expect(container.querySelector('.bg-sky-500')).toBeNull();
  });

  it('a list the user may not read is the access-denied state, with no tiles', async () => {
    serve({ list: json({ error: 'Forbidden' }, 403) });
    render(<FirewallPage />);
    expect(await screen.findByTestId('security-firewall-denied')).toBeInTheDocument();
    expect(screen.queryByTestId('firewall-stat-total')).toBeNull();
  });
  it('a denial is for one organization: switching to another reads the list again', async () => {
    const server = serveDeviceList(fetchMock, (q) => (q.scope.orgIds?.[0] === 'org-b'
      ? { rows: ROWS(), total: 3 }
      : json({ error: 'Forbidden' }, 403)), (url) => (url.startsWith('/security/firewall') ? json({ data: [], summary: SUMMARY }) : json({ data: [] })));
    useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false } as never);
    render(<FirewallPage />);
    expect(await screen.findByTestId('security-firewall-denied')).toBeInTheDocument();
    act(() => useOrgStore.setState({ currentOrgId: 'org-b' } as never));
    await table();
    expect(screen.queryByTestId('security-firewall-denied')).toBeNull();
    expect(lastQuery(server).scope).toEqual({ orgIds: ['org-b'] });
  });

  it('switching organization clears the last organization\'s tiles until the new ones load', async () => {
    let answer: (r: Response) => void = () => {};
    serveDeviceList(fetchMock, () => ({ rows: ROWS(), total: 3 }), (url) => {
      if (!url.startsWith('/security/firewall')) return json({ data: [] });
      if (useOrgStore.getState().currentOrgId === 'org-b') return new Promise<Response>((resolve) => { answer = resolve; });
      return json({ data: [], summary: SUMMARY });
    });
    useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false } as never);
    render(<FirewallPage />);
    await waitFor(() => expect(screen.getByTestId('firewall-stat-total')).toHaveTextContent('9'));
    act(() => useOrgStore.setState({ currentOrgId: 'org-b' } as never));
    await waitFor(() => expect(screen.getByTestId('firewall-stat-total')).toHaveTextContent('—'));
    await act(async () => answer(json({ data: [], summary: { ...SUMMARY, total: 4 } })));
    await waitFor(() => expect(screen.getByTestId('firewall-stat-total')).toHaveTextContent('4'));
  });
});
