import type React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListQuery, DeviceSummary, FilterCondition } from '@breeze/shared';

import '@/lib/i18n';
import { json, serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { exitMaintenanceMode, sendBulkCommand } from '@/services/deviceActions';

// #13852: the security and OneDrive list pages offer the Devices list's bulk
// actions, through the Devices page's own handlers (HostedDeviceList).

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('./RecoveryKeysPanel', () => ({ default: () => null }));
// The Devices page's command client: the handler the bulk bar must reach.
vi.mock('@/services/deviceActions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/deviceActions')>()),
  sendBulkCommand: vi.fn(),
  exitMaintenanceMode: vi.fn(),
}));

import EncryptionPage from './EncryptionPage';
import FirewallPage from './FirewallPage';
import PasswordPolicyPage from './PasswordPolicyPage';
import AntivirusPage from './AntivirusPage';
import AdminAuditPage from './AdminAuditPage';
import { OneDriveFleetPage } from '../onedrive/OneDriveFleetPage';
import { securityStatusFixture } from './securityTestFixtures';

const fetchMock = vi.mocked(fetchWithAuth);
const ORG_A = 'org-a';
const TOTAL = 300;
const NOT_REPORTED: FilterCondition = { field: 'securityStatus.reported', operator: 'equals', value: false };
const ONEDRIVE_PRESET: FilterCondition = { field: 'onedrive.reported', operator: 'equals', value: true };

interface Page {
  name: string;
  Component: React.ComponentType;
  list: string;
  include: DeviceListQuery['include'];
  /** The locked preset every query carries, if the page has one. */
  preset?: FilterCondition;
  row(n: number): DeviceSummary;
}

const securityRow = (n: number) =>
  summary(n, { orgId: ORG_A, orgName: 'Alpha Org', projections: { securityStatus: securityStatusFixture() } });

const SECURITY_INCLUDE = [{ name: 'securityStatus', args: {} }];

const PAGES: Page[] = [
  { name: 'Encryption', Component: EncryptionPage, list: 'encryption-list', include: SECURITY_INCLUDE, row: securityRow },
  { name: 'Firewall', Component: FirewallPage, list: 'firewall-list', include: SECURITY_INCLUDE, row: securityRow },
  { name: 'Password policy', Component: PasswordPolicyPage, list: 'password-policy-list', include: SECURITY_INCLUDE, row: securityRow },
  { name: 'Antivirus', Component: AntivirusPage, list: 'antivirus-list', include: SECURITY_INCLUDE, row: securityRow },
  { name: 'Admin audit', Component: AdminAuditPage, list: 'admin-audit-list', include: SECURITY_INCLUDE, row: securityRow },
  {
    name: 'OneDrive',
    Component: OneDriveFleetPage,
    list: 'onedrive-list',
    include: [{ name: 'onedrive', args: {} }],
    preset: ONEDRIVE_PRESET,
    row: (n) =>
      summary(n, {
        orgId: ORG_A,
        orgName: 'Alpha Org',
        projections: {
          onedrive: {
            reported: true, signedIn: true, filesOnDemandOn: true, oneDriveVersion: null, kfmFolders: 3, kfmRedirected: 3,
            kfmProtected: true, mountedCount: 1, entitledCount: 1, driftCount: 0, lastReportedAt: null,
          },
        },
      }),
  },
];

type TargetsBody = { query: DeviceListQuery; excluded: string[]; countOnly?: true; actions?: string[]; action?: string };

function serve(page: Page, status: DeviceSummary['status'] = 'online') {
  const rows = Array.from({ length: 10 }, (_, i) => ({ ...page.row(i + 1), status }));
  return serveDeviceList(fetchMock, () => ({ rows, total: TOTAL }), (url, body) => {
    if (url === '/devices/query/counts') {
      const keys = (body as { counts: Array<{ key: string }> }).counts.map((c) => c.key);
      return json({ counts: Object.fromEntries(keys.map((k) => [k, 1])), evaluatedAt: new Date(0).toISOString() });
    }
    if (url === '/devices/query/targets') {
      const b = body as TargetsBody;
      if (b.countOnly) {
        return json({ counts: Object.fromEntries((b.actions ?? []).map((id) => [id, { eligible: TOTAL, overCap: false, blockReason: null }])) });
      }
      return json({ eligibleIds: [uuid(1), uuid(2)], eligibleCount: 2, maxTargets: 500, overCap: false, blockReason: null, skipped: {}, deviceReportedFields: [] });
    }
    return json({ data: [] });
  });
}

const targetsCalls = (server: ReturnType<typeof serve>) =>
  server.calls.filter((c) => c.url === '/devices/query/targets').map((c) => c.body as TargetsBody);

const grant = (permissions: Array<{ resource: string; action: string }>) =>
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.test', name: 'U', permissions } } as never);

/** The bulk action ids the bar offers, inline and under More. */
async function offeredActions(list: string): Promise<{ inline: string[]; more: string[] }> {
  const bar = await screen.findByTestId(`${list}-bulk`);
  const idsIn = (root: HTMLElement) =>
    within(root)
      .queryAllByTestId(new RegExp(`^${list}-bulk-action-`))
      .map((el) => el.getAttribute('data-testid')!.slice(`${list}-bulk-action-`.length));
  const inline = idsIn(bar);
  const trigger = within(bar).queryByTestId(`${list}-bulk-more`);
  if (!trigger) return { inline, more: [] };
  fireEvent.click(trigger);
  const more = (await screen.findAllByRole('menuitem'))
    .map((el) => el.getAttribute('data-testid') ?? '')
    .filter((id) => id.startsWith(`${list}-bulk-action-`))
    .map((id) => id.slice(`${list}-bulk-action-`.length));
  return { inline, more };
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.mocked(sendBulkCommand).mockReset();
  vi.mocked(exitMaintenanceMode).mockReset();
  window.history.replaceState(null, '', '/security');
  window.localStorage.clear();
  grant([{ resource: '*', action: '*' }]);
  useOrgStore.setState({
    currentOrgId: null,
    allOrgs: true,
    error: null,
    organizationsLoaded: true,
    organizations: [{ id: ORG_A, name: 'Alpha Org' }],
  } as never);
});

describe.each(PAGES)('$name page: the Devices list bulk actions (#13852)', (page) => {
  const { list, Component } = page;
  const tick = async () => {
    await screen.findByTestId(`${list}-table`);
    fireEvent.click(await screen.findByTestId(`${list}-table-select-agent:${uuid(1)}`));
  };

  it('a ticked row offers the Devices list bulk actions, with power actions under More', async () => {
    serve(page);
    render(<Component />);
    await tick();
    const { inline, more } = await offeredActions(list);
    const offered = [...inline, ...more];
    for (const id of ['run-script', 'maintenance-on', 'move-site', 'add-to-group', 'remove-from-group', 'decommission']) {
      expect(offered, id).toContain(id);
    }
    for (const id of ['reboot', 'reboot-safe-mode', 'shutdown']) {
      expect(more, id).toContain(id);
      expect(inline, id).not.toContain(id);
    }
  });

  it('a user without the permissions is offered none of them', async () => {
    grant([{ resource: 'devices', action: 'read' }]);
    serve(page);
    render(<Component />);
    await tick();
    const bar = await screen.findByTestId(`${list}-bulk`);
    expect(within(bar).queryAllByTestId(/-bulk-action-/)).toEqual([]);
    expect(within(bar).queryByTestId(`${list}-bulk-more`)).toBeNull();
  });

  it('"select all matching" sends the page projection and preset in the targets request', async () => {
    const server = serve(page);
    render(<Component />);
    await screen.findByTestId(`${list}-table`);
    fireEvent.click(await screen.findByTestId(`${list}-table-select-page`));
    fireEvent.click(await screen.findByTestId(`${list}-select-all-matching`));
    const runScript = await screen.findByTestId(`${list}-bulk-action-run-script`);
    await waitFor(() => expect(targetsCalls(server).some((b) => b.countOnly)).toBe(true));
    await waitFor(() => expect(runScript).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(runScript);
    await screen.findByTestId(`${list}-matching-confirm`);
    const preflight = targetsCalls(server).find((b) => b.countOnly)!;
    const resolve = targetsCalls(server).find((b) => b.action === 'run-script')!;
    for (const body of [preflight, resolve]) {
      expect(body.query.include).toEqual(page.include);
      if (page.preset) expect(body.query.filter?.conditions).toContainEqual(page.preset);
    }
  });

  it('Reboot runs through the Devices page handler: its confirmation, then the bulk command', async () => {
    vi.mocked(sendBulkCommand).mockResolvedValue({ commands: [{}], failed: [], skipped: [] } as never);
    serve(page);
    render(<Component />);
    await tick();
    fireEvent.click(await screen.findByTestId(`${list}-bulk-more`));
    fireEvent.click(await screen.findByTestId(`${list}-bulk-action-reboot`));
    expect(sendBulkCommand).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByTestId('confirm-bulk-command'));
    await waitFor(() => expect(sendBulkCommand).toHaveBeenCalledWith([uuid(1)], 'reboot'));
  });

  it('after an action that changes devices, the list and the tiles read again', async () => {
    vi.mocked(exitMaintenanceMode).mockResolvedValue({} as never);
    const server = serve(page, 'maintenance');
    render(<Component />);
    await tick();
    const countsCalls = () => server.calls.filter((c) => c.url === '/devices/query/counts').length;
    await waitFor(() => expect(countsCalls()).toBeGreaterThan(0));
    const counts = countsCalls();
    const queries = server.queries.length;
    const { inline } = await offeredActions(list);
    if (inline.includes('maintenance-off')) {
      fireEvent.click(screen.getByTestId(`${list}-bulk-action-maintenance-off`));
    } else {
      fireEvent.click(await screen.findByTestId(`${list}-bulk-action-maintenance-off`));
    }
    // The Devices page's own confirmation, as on the Devices list.
    fireEvent.click(await screen.findByTestId('confirm-bulk-command'));
    await waitFor(() => expect(exitMaintenanceMode).toHaveBeenCalledWith(uuid(1)));
    await waitFor(() => expect(server.queries.length).toBeGreaterThan(queries));
    await waitFor(() => expect(countsCalls()).toBeGreaterThan(counts));
  });
});

describe.each(PAGES)('$name page: hosting the Devices list (#13852)', (page) => {
  it('the row menu offers the Devices list row actions once each', async () => {
    serve(page);
    render(<page.Component />);
    await screen.findByTestId(`${page.list}-table`);
    fireEvent.click(screen.getAllByTestId(`${page.list}-menu-agent:${uuid(1)}`)[0]!);
    const items = (await screen.findAllByRole('menuitem')).map((m) => m.getAttribute('data-testid'));
    expect(items).toContain(`${page.list}-action-edit-details-agent:${uuid(1)}`);
    expect(new Set(items).size).toBe(items.length);
  });
});

describe.each(PAGES.filter((p) => p.include === SECURITY_INCLUDE))('$name page: "select all matching" under Not reported', (page) => {
  it('targets exactly the devices with no security report', async () => {
    const server = serve(page);
    render(<page.Component />);
    await screen.findByTestId(`${page.list}-table`);
    fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByRole('button', { name: 'Not reported' }));
    await waitFor(() => expect(server.queries[server.queries.length - 1].filter?.conditions).toContainEqual(NOT_REPORTED));
    fireEvent.click(await screen.findByTestId(`${page.list}-table-select-page`));
    fireEvent.click(await screen.findByTestId(`${page.list}-select-all-matching`));
    const runScript = await screen.findByTestId(`${page.list}-bulk-action-run-script`);
    await waitFor(() => expect(runScript).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(runScript);
    await screen.findByTestId(`${page.list}-matching-confirm`);
    const resolve = targetsCalls(server).find((b) => b.action === 'run-script')!;
    expect(resolve.query.include).toEqual(SECURITY_INCLUDE);
    expect(resolve.query.filter).toEqual({ operator: 'AND', conditions: [NOT_REPORTED] });
    expect(resolve.excluded).toEqual([]);
  });
});

// With an organization chosen in the switcher (#13852 review): "all matching"
// carries the organization and the typed search, and a one-organization action
// runs on the resolved devices through the Devices page's own dialog.
const GROUP = { id: 'g-laptops', name: 'Laptops', orgId: ORG_A, siteId: null, type: 'static', ownerScope: 'organization' };

describe.each(PAGES.filter((p) => p.name === 'Encryption' || p.name === 'OneDrive'))('$name page with an organization selected', (page) => {
  const { list, Component } = page;

  beforeEach(() => {
    useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false } as never);
  });

  function serveWithGroups() {
    const rows = Array.from({ length: 10 }, (_, i) => page.row(i + 1));
    return serveDeviceList(fetchMock, () => ({ rows, total: TOTAL }), (url, body) => {
      if (url === '/devices/query/counts') {
        const keys = (body as { counts: Array<{ key: string }> }).counts.map((c) => c.key);
        return json({ counts: Object.fromEntries(keys.map((k) => [k, 1])), evaluatedAt: new Date(0).toISOString() });
      }
      if (url === '/devices/query/targets') {
        const b = body as TargetsBody;
        if (b.countOnly) {
          return json({ counts: Object.fromEntries((b.actions ?? []).map((id) => [id, { eligible: 2, overCap: false, blockReason: null }])) });
        }
        return json({ eligibleIds: [uuid(1), uuid(2)], eligibleCount: 2, maxTargets: 500, overCap: false, blockReason: null, skipped: {}, deviceReportedFields: [] });
      }
      if (url.startsWith('/device-groups?')) return json({ data: [GROUP] });
      if (url === `/device-groups/${GROUP.id}/devices`) return json({ data: { added: 2, skipped: 0, total: 2 } });
      return json({ data: [] });
    });
  }

  async function selectAllMatchingWithSearch(server: ReturnType<typeof serveWithGroups>) {
    await screen.findByTestId(`${list}-table`);
    fireEvent.change(screen.getByTestId('device-filter-search'), { target: { value: 'host' } });
    await waitFor(() => expect(server.queries[server.queries.length - 1].search).toBe('host'));
    await screen.findByTestId(`${list}-table`);
    fireEvent.click(await screen.findByTestId(`${list}-table-select-page`));
    fireEvent.click(await screen.findByTestId(`${list}-select-all-matching`));
  }

  /** The action's button, inline or under More. */
  async function action(id: string): Promise<HTMLElement> {
    const bar = await screen.findByTestId(`${list}-bulk`);
    const inline = within(bar).queryByTestId(`${list}-bulk-action-${id}`);
    if (inline) return inline;
    fireEvent.click(within(bar).getByTestId(`${list}-bulk-more`));
    return screen.findByTestId(`${list}-bulk-action-${id}`);
  }

  it('the targets request carries the organization and the search', async () => {
    const server = serveWithGroups();
    render(<Component />);
    await selectAllMatchingWithSearch(server);
    await waitFor(() => expect(targetsCalls(server).some((b) => b.countOnly)).toBe(true));
    const preflight = targetsCalls(server).find((b) => b.countOnly)!;
    expect(preflight.query.scope).toEqual({ orgIds: [ORG_A] });
    expect(preflight.query.search).toBe('host');
    expect(preflight.query.include).toEqual(page.include);
    if (page.preset) expect(preflight.query.filter?.conditions).toContainEqual(page.preset);
  });

  it('Add to group runs over "select all matching" on the resolved devices', async () => {
    const server = serveWithGroups();
    render(<Component />);
    await selectAllMatchingWithSearch(server);
    const add = await action('add-to-group');
    await waitFor(() => expect(add).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(add);
    fireEvent.click(await screen.findByTestId(`${list}-matching-confirm-button`));
    const resolve = targetsCalls(server).find((b) => b.action === 'add-to-group')!;
    expect(resolve.query).toMatchObject({ scope: { orgIds: [ORG_A] }, search: 'host', include: page.include });
    // The Devices page's own group dialog, for the list's organization.
    const select = await screen.findByTestId('bulk-group-select');
    await waitFor(() => expect(within(select).getByRole('option', { name: GROUP.name })).toBeInTheDocument());
    expect(server.calls.some((c) => c.url.startsWith('/device-groups?') && c.url.includes(`orgId=${ORG_A}`))).toBe(true);
    fireEvent.change(select, { target: { value: GROUP.id } });
    fireEvent.click(screen.getByTestId('bulk-group-submit'));
    await waitFor(() => {
      const post = server.calls.find((c) => c.url === `/device-groups/${GROUP.id}/devices`);
      expect(post?.body).toEqual({ deviceIds: [uuid(1), uuid(2)] });
    });
  });
});

describe('Antivirus page: after an action that changes devices', () => {
  it('reloads its provider counts with its tiles', async () => {
    vi.mocked(exitMaintenanceMode).mockResolvedValue({} as never);
    const page = PAGES.find((p) => p.name === 'Antivirus')!;
    const server = serve(page, 'maintenance');
    render(<AntivirusPage />);
    await screen.findByTestId(`${page.list}-table`);
    const providerCalls = () =>
      server.calls.filter(
        (c) =>
          c.url === '/devices/query/counts' &&
          (c.body as { counts: Array<{ filter?: { conditions: FilterCondition[] } }> }).counts.some(
            (count) => count.filter?.conditions.some((cond) => cond.field === 'securityStatus.provider'),
          ),
      ).length;
    await waitFor(() => expect(providerCalls()).toBeGreaterThan(0));
    const before = providerCalls();
    fireEvent.click(await screen.findByTestId(`${page.list}-table-select-agent:${uuid(1)}`));
    const bar = await screen.findByTestId(`${page.list}-bulk`);
    const off = within(bar).queryByTestId(`${page.list}-bulk-action-maintenance-off`);
    if (off) fireEvent.click(off);
    else {
      fireEvent.click(within(bar).getByTestId(`${page.list}-bulk-more`));
      fireEvent.click(await screen.findByTestId(`${page.list}-bulk-action-maintenance-off`));
    }
    fireEvent.click(await screen.findByTestId('confirm-bulk-command'));
    await waitFor(() => expect(exitMaintenanceMode).toHaveBeenCalledWith(uuid(1)));
    await waitFor(() => expect(providerCalls()).toBeGreaterThan(before));
  });
});

describe.each(PAGES)('$name page waits for a resolved organization scope', (page) => {
  it('lists nothing and sends no list request while the switcher has not resolved', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: false, error: null, organizationsLoaded: false, organizations: [] } as never);
    const server = serve(page);
    const { Component } = page;
    render(<Component />);
    expect(await screen.findByTestId('device-list-scope-loading')).toBeInTheDocument();
    expect(screen.queryByTestId(`${page.list}-table`)).toBeNull();
    expect(screen.queryByTestId(`${page.list}-table-select-page`)).toBeNull();
    expect(server.queries).toHaveLength(0);
    expect(targetsCalls(server)).toHaveLength(0);

    act(() => useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false, organizationsLoaded: true, organizations: [{ id: ORG_A, name: 'Alpha Org' }] } as never));
    await screen.findByTestId(`${page.list}-table`);
    for (const q of server.queries) expect(q.scope).toEqual({ orgIds: [ORG_A] });
  });

  it('switching organization clears the selection and lists the other organization', async () => {
    const orgs = [{ id: ORG_A, name: 'Alpha Org' }, { id: 'org-b', name: 'Beta Org' }];
    useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false, error: null, organizationsLoaded: true, organizations: orgs } as never);
    const server = serve(page);
    const { Component } = page;
    render(<Component />);
    fireEvent.click((await screen.findAllByTestId(`${page.list}-table-select-agent:${uuid(1)}`))[0]!);
    await screen.findByTestId(`${page.list}-bulk`);
    act(() => useOrgStore.setState({ currentOrgId: 'org-b' } as never));
    await waitFor(() => expect(server.queries[server.queries.length - 1]!.scope).toEqual({ orgIds: ['org-b'] }));
    await waitFor(() => expect(screen.queryByTestId(`${page.list}-bulk`)).toBeNull());
  });

  it('shows the failure state, not every organization, when the organizations fail to load', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: false, error: 'boom', organizationsLoaded: true, organizations: [] } as never);
    const server = serve(page);
    const { Component } = page;
    render(<Component />);
    expect(await screen.findByTestId('org-load-failed-state')).toBeInTheDocument();
    expect(screen.queryByTestId(`${page.list}-table`)).toBeNull();
    expect(server.queries).toHaveLength(0);
  });
});
