import '@/lib/i18n';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListQuery } from '@breeze/shared';

import RemoteDeviceLauncherPage from './RemoteDeviceLauncherPage';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { json, serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));
vi.mock('../devices/DeviceFilterToolbar', () => ({
  DeviceFilterToolbar: () => <div data-testid="toolbar-stub" />,
}));
vi.mock('../devices/deviceAttentionCounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../devices/deviceAttentionCounts')>()),
  useDeviceAttentionCounts: vi.fn(() => () => ({ state: 'loading' })),
}));
vi.mock('../devices/list/useDeviceListPreview', () => ({
  useDeviceListPreview: () => ({ available: true, settled: true }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const ORG_A = 'org-a';
const ORG_B = 'org-b';
const TOTAL = 300;
const LIST = 'remote-launcher-list';

type TargetsBody = { query: DeviceListQuery; excluded: string[]; countOnly?: true; actions?: string[]; action?: string };

function serve() {
  const rows = Array.from({ length: 10 }, (_, i) => summary(i + 1, { orgId: ORG_A, orgName: 'Alpha Org' }));
  return serveDeviceList(fetchMock, () => ({ rows, total: TOTAL }), (url, body) => {
    if (url === '/devices/query/targets') {
      const b = body as TargetsBody;
      if (b.countOnly) {
        return json({ counts: Object.fromEntries((b.actions ?? []).map((id) => [id, { eligible: 2, overCap: false, blockReason: null }])) });
      }
      return json({ eligibleIds: [uuid(1), uuid(2)], eligibleCount: 2, maxTargets: 500, overCap: false, blockReason: null, skipped: {}, deviceReportedFields: [] });
    }
    return json({ data: [] });
  });
}

const targetsCalls = (server: ReturnType<typeof serve>) =>
  server.calls.filter((c) => c.url === '/devices/query/targets').map((c) => c.body as TargetsBody);

const organizations = [
  { id: ORG_A, name: 'Alpha Org' },
  { id: ORG_B, name: 'Beta Org' },
];

function selectOrg(orgId: string | null) {
  useOrgStore.setState({ currentOrgId: orgId, allOrgs: orgId === null, error: null, organizationsLoaded: true, organizations } as never);
}

/** The Organization column's header, sortable or not. */
const organizationHeader = () => screen.queryAllByTestId(new RegExp(`^${LIST}-table-sort(-disabled)?-organization$`));

/** A bulk action's button, inline or under More. */
async function action(id: string): Promise<HTMLElement> {
  const bar = await screen.findByTestId(`${LIST}-bulk`);
  const inline = within(bar).queryByTestId(`${LIST}-bulk-action-${id}`);
  if (inline) return inline;
  fireEvent.click(within(bar).getByTestId(`${LIST}-bulk-more`));
  return screen.findByTestId(`${LIST}-bulk-action-${id}`);
}

describe.each(['terminal', 'files'] as const)('RemoteDeviceLauncherPage (%s) follows the organization switcher', (mode) => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    useAuthStore.setState({
      user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
    } as never);
  });

  it('with an organization selected, the list and the "all matching" preflight carry only it', async () => {
    selectOrg(ORG_A);
    const server = serve();
    render(<RemoteDeviceLauncherPage mode={mode} />);

    await screen.findByTestId(`${LIST}-table`);
    expect(server.queries.length).toBeGreaterThan(0);
    for (const q of server.queries) expect(q.scope).toEqual({ orgIds: [ORG_A] });
    // The online preset still applies.
    expect(server.queries[0]!.filter?.conditions).toContainEqual({ field: 'status', operator: 'in', value: ['online', 'maintenance'] });

    fireEvent.click(await screen.findByTestId(`${LIST}-table-select-page`));
    fireEvent.click(await screen.findByTestId(`${LIST}-select-all-matching`));
    await waitFor(() => expect(targetsCalls(server).some((b) => b.countOnly)).toBe(true));
    // Running an action resolves the same set: the organization's online devices.
    const runScript = await action('run-script');
    await waitFor(() => expect(runScript).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(runScript);
    await screen.findByTestId(`${LIST}-matching-confirm`);
    expect(targetsCalls(server).some((b) => b.action === 'run-script')).toBe(true);
    for (const body of targetsCalls(server)) {
      expect(body.query.scope).toEqual({ orgIds: [ORG_A] });
      expect(body.query.filter?.conditions).toContainEqual({ field: 'status', operator: 'in', value: ['online', 'maintenance'] });
    }
    // One organization's devices: no Organization column.
    expect(organizationHeader()).toHaveLength(0);
  });

  it('switching to another organization clears the selection and lists that organization', async () => {
    selectOrg(ORG_A);
    const server = serve();
    render(<RemoteDeviceLauncherPage mode={mode} />);

    fireEvent.click((await screen.findAllByTestId(`${LIST}-table-select-agent:${uuid(1)}`))[0]!);
    await screen.findByTestId(`${LIST}-bulk`);

    act(() => selectOrg(ORG_B));

    await waitFor(() => expect(server.queries[server.queries.length - 1]!.scope).toEqual({ orgIds: [ORG_B] }));
    await screen.findByTestId(`${LIST}-table`);
    await waitFor(() => expect(screen.queryByTestId(`${LIST}-bulk`)).toBeNull());
    for (const box of screen.getAllByTestId(`${LIST}-table-select-agent:${uuid(1)}`)) {
      expect(box).not.toBeChecked();
    }
  });

  it('while the switcher has not resolved, nothing is listed and no row can be ticked', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: false, error: null, organizationsLoaded: false, organizations: [] } as never);
    const server = serve();
    render(<RemoteDeviceLauncherPage mode={mode} />);

    expect(await screen.findByTestId('remote-launcher-scope-loading')).toBeInTheDocument();
    expect(screen.queryByTestId(`${LIST}-table`)).toBeNull();
    expect(screen.queryByTestId(`${LIST}-table-select-page`)).toBeNull();
    expect(screen.queryByTestId(`${LIST}-bulk`)).toBeNull();
    expect(server.queries).toHaveLength(0);
    expect(targetsCalls(server)).toHaveLength(0);

    act(() => selectOrg(ORG_A));
    await screen.findByTestId(`${LIST}-table`);
    for (const q of server.queries) expect(q.scope).toEqual({ orgIds: [ORG_A] });
  });

  it("when the switcher's organizations fail to load, it says so instead of listing every organization", async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: false, error: 'boom', organizationsLoaded: true, organizations: [] } as never);
    const server = serve();
    render(<RemoteDeviceLauncherPage mode={mode} />);

    expect(await screen.findByTestId('org-load-failed-state')).toBeInTheDocument();
    expect(screen.queryByTestId(`${LIST}-table`)).toBeNull();
    expect(server.queries).toHaveLength(0);
  });

  it('a partner with no organizations sees the empty state and nothing is read', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: false, error: null, organizationsLoaded: true, organizations: [] } as never);
    const server = serve();
    render(<RemoteDeviceLauncherPage mode={mode} />);

    expect(await screen.findByTestId('remote-launcher-empty')).toBeInTheDocument();
    expect(server.queries).toHaveLength(0);
  });

  it('moving from all organizations to one clears the selection, narrows the list and hides the Organization column', async () => {
    selectOrg(null);
    const server = serve();
    render(<RemoteDeviceLauncherPage mode={mode} />);

    fireEvent.click((await screen.findAllByTestId(`${LIST}-table-select-agent:${uuid(1)}`))[0]!);
    await screen.findByTestId(`${LIST}-bulk`);
    await waitFor(() => expect(organizationHeader().length).toBeGreaterThan(0));

    act(() => selectOrg(ORG_A));

    await waitFor(() => expect(server.queries[server.queries.length - 1]!.scope).toEqual({ orgIds: [ORG_A] }));
    await screen.findByTestId(`${LIST}-table`);
    await waitFor(() => expect(screen.queryByTestId(`${LIST}-bulk`)).toBeNull());
    expect(organizationHeader()).toHaveLength(0);
  });

  it('on all organizations, it lists every authorized organization and shows whose devices they are', async () => {
    selectOrg(null);
    const server = serve();
    render(<RemoteDeviceLauncherPage mode={mode} />);

    await screen.findByTestId(`${LIST}-table`);
    for (const q of server.queries) expect(q.scope).toEqual({});
    await waitFor(() => expect(organizationHeader().length).toBeGreaterThan(0));
    expect(within(screen.getByTestId(`${LIST}-table`)).getAllByText('Alpha Org').length).toBeGreaterThan(0);
  });
});
