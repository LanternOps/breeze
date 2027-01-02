import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListPatchProjection, DeviceSummary } from '@breeze/shared';

import '@/lib/i18n';
import { json, serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';
import { decodeListFilter } from '../shared/list/useListHashState';
import { listPreferencesStorageKey } from '../shared/list/useListPreferences';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { navigateTo } from '@/lib/navigation';
import { showToast } from '../shared/Toast';

// The compliance tab on the shared device list (#13868).

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import { PatchComplianceDeviceList } from './PatchComplianceDeviceList';
import { PATCH_COMPLIANCE_DEFAULT_COLUMNS, PATCH_COMPLIANCE_LIST_ID } from './patchDeviceList';

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'patch-compliance-list';
const ORG_A = 'org-a';
const ORG_B = 'org-b';
const JOB_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const JOB_B = 'bbbbbbbb-0000-4000-8000-000000000001';

const patch = (over: Partial<DeviceListPatchProjection> = {}): DeviceListPatchProjection => ({
  pending: 0, approved: 0, awaitingApproval: 0, failed: 0, critical: 0, important: 0, os: 0, thirdParty: 0,
  staleImages: 0, compliant: true, installable: false, lastInstalledAt: null, lastScannedAt: null, lastActivity: null, ...over,
});
const device = (n: number, p: Partial<DeviceListPatchProjection>, over: Partial<DeviceSummary> = {}) =>
  summary(n, { orgId: ORG_A, orgName: 'Alpha Org', projections: { patch: patch(p) }, ...over });

const ROWS = () => [
  device(1, { pending: 5, approved: 2, awaitingApproval: 2, failed: 1, critical: 3, os: 4, thirdParty: 1, compliant: false, installable: true }),
  device(2, { pending: 1, awaitingApproval: 1, os: 1, compliant: false }, { orgId: ORG_B, orgName: 'Beta Org' }),
  device(3, { lastScannedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() }, { orgId: ORG_B, orgName: 'Beta Org' }),
];

const COMPLIANCE = {
  data: {
    totalDevices: 9, compliantDevices: 4, devicePercent: 44,
    deviceCounts: { all: 9, compliant: 4, needsPatches: 5, failed: 2, critical: 3, reboot: 1, thirdParty: 2 },
    outstandingTotals: { critical: 3, approved: 2, unapproved: 3, failed: 1 }, devices: [],
  },
};

type Answer = (url: string, body: unknown) => Response | undefined;

function serve(opts: { rows?: DeviceSummary[]; total?: number; other?: Answer } = {}) {
  const rows = opts.rows ?? ROWS();
  return serveDeviceList(fetchMock, () => ({ rows, total: opts.total ?? rows.length }), (url, body) => {
    const own = opts.other?.(url, body);
    if (own) return own;
    if (url.startsWith('/patches/compliance?') || url === '/patches/compliance') return json(COMPLIANCE);
    return json({ data: [] });
  });
}

const installAnswer = (over: Record<string, unknown> = {}) => ({
  success: true,
  jobs: [{ jobId: JOB_A, orgId: ORG_A, deviceCount: 1, patchCount: 2, enqueued: true }],
  results: [{ deviceId: uuid(1), outcome: 'queued', jobId: JOB_A, patchCount: 2, enqueued: true }],
  ...over,
});

const callsTo = (server: ReturnType<typeof serve>, url: string) => server.calls.filter((c) => c.url === url);
const table = () => screen.findByTestId(`${LIST}-table`);
const tick = (n: number) => fireEvent.click(screen.getByTestId(`${LIST}-table-select-agent:${uuid(n)}`));
const lastQuery = (server: ReturnType<typeof serve>) => server.queries[server.queries.length - 1];
const hashFilter = () => {
  const raw = new URLSearchParams(window.location.hash.slice(1)).get('devices.filters');
  return raw ? decodeListFilter(raw) : null;
};

beforeEach(() => {
  fetchMock.mockReset();
  vi.mocked(showToast).mockReset();
  vi.mocked(navigateTo).mockReset();
  window.history.replaceState(null, '', '/patches');
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({
    currentOrgId: null, allOrgs: true,
    organizations: [{ id: ORG_A, name: 'Alpha Org' }, { id: ORG_B, name: 'Beta Org' }],
  } as never);
});

describe('PatchComplianceDeviceList on the shared device list', () => {
  it('reads the patch projection of every organization, worst first', async () => {
    const server = serve();
    render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    expect(server.queries[0]).toMatchObject({
      scope: {},
      class: 'agent',
      include: [{ name: 'patch', args: {} }],
      sort: { key: 'patch.attention', dir: 'desc' },
    });
    expect(server.queries[0].filter).toBeUndefined();
  });

  it('pins the list to the organization in the switcher', async () => {
    useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false } as never);
    const server = serve();
    render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    expect(server.queries[0].scope).toEqual({ orgIds: [ORG_A] });
  });

  it('counts against the selected update ring, and drops the selection when the ring changes', async () => {
    const server = serve({ total: 300 });
    const { rerender } = render(<PatchComplianceDeviceList ringId="ring-1" />);
    await table();
    expect(server.queries[0].include).toEqual([{ name: 'patch', args: { ringId: 'ring-1' } }]);
    expect(server.calls.some((c) => c.url.startsWith('/patches/compliance?') && c.url.includes('ringId=ring-1'))).toBe(true);
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-page`));
    fireEvent.click(await screen.findByTestId(`${LIST}-select-all-matching`));
    await screen.findByTestId(`${LIST}-bulk`);
    rerender(<PatchComplianceDeviceList ringId="ring-2" />);
    await waitFor(() => expect(screen.queryByTestId(`${LIST}-bulk`)).toBeNull());
    await waitFor(() => expect(lastQuery(server).include).toEqual([{ name: 'patch', args: { ringId: 'ring-2' } }]));
  });

  it('draws the columns the old table had, each sorting on the server', async () => {
    const server = serve();
    render(<PatchComplianceDeviceList ringId={null} />);
    const t = await table();
    const headers = within(t).getAllByRole('columnheader').map((h) => h.textContent?.trim()).join('|');
    for (const name of ['Device', 'Status', 'Approved', 'Pending Approval', 'Failed', 'OS Patches', '3rd-Party', 'Critical', 'Last Activity', 'Reboot']) {
      expect(headers).toContain(name);
    }
    const cells = within(within(t).getByText('host-1').closest('tr')!);
    expect(cells.getByTestId(`compliance-${uuid(1)}-status`)).toHaveTextContent('5 outstanding');
    expect(cells.getByTestId(`compliance-${uuid(1)}-failed`)).toHaveTextContent('1');
    expect(cells.getByTestId(`compliance-${uuid(1)}-critical`)).toHaveTextContent('3');
    // A compliant device now shows when it was last scanned.
    expect(within(t).getByTestId(`compliance-${uuid(3)}-status`)).toHaveTextContent('OK');
    expect(within(t).getByTestId(`compliance-${uuid(3)}-activity`)).toHaveTextContent('Scanned 2h ago');

    for (const [name, key] of [
      ['Approved', 'patch.approved'], ['Pending Approval', 'patch.awaitingApproval'], ['Failed', 'patch.failed'],
      ['OS Patches', 'patch.os'], ['3rd-Party', 'patch.thirdParty'], ['Critical', 'patch.critical'],
      ['Last Activity', 'patch.lastActivity'], ['Reboot', 'pendingReboot'],
    ]) {
      const header = within(await table()).getByRole('columnheader', { name: new RegExp(`^${name}`) });
      fireEvent.click(within(header).getByRole('button'));
      await waitFor(() => expect(lastQuery(server).sort?.key).toBe(key));
    }
  });

  describe('Last patch installed (#15498)', () => {
    const INSTALLED = new Date(Date.now() - 3 * 24 * 3_600_000).toISOString();
    const SCANNED = new Date(Date.now() - 2 * 3_600_000).toISOString();
    // The default columns before this one was added, as a saved choice holds them.
    const SAVED_BEFORE = [
      'hostname', 'os', 'patchStatus', 'patchApproved', 'patchAwaitingApproval', 'patchFailed', 'patchOs',
      'patchThirdParty', 'patchCritical', 'patchLastActivity', 'pendingReboot', 'lastSeen',
    ];
    const cellOf = (n: number) => within(screen.getByTestId(`${LIST}-table`)).getByTestId(`compliance-${uuid(n)}-last-installed`);
    const show = () => window.localStorage.setItem(listPreferencesStorageKey('u1', PATCH_COMPLIANCE_LIST_ID), JSON.stringify({
      v: 1, pageSize: 50, columns: ['hostname', 'patchLastActivity', 'patchLastInstalled'].map((id) => ({ id, visible: true })),
    }));

    it('shows the relative time with the exact one on hover, and Never without an install', async () => {
      show();
      serve({ rows: [
        device(1, { lastInstalledAt: INSTALLED, lastScannedAt: SCANNED, lastActivity: SCANNED }),
        device(2, { lastScannedAt: SCANNED, lastActivity: SCANNED }),
      ] });
      render(<PatchComplianceDeviceList ringId={null} />);
      await table();
      expect(cellOf(1)).toHaveTextContent(/^3d ago$/);
      expect(cellOf(1)).toHaveAttribute('title', formatDateTime(INSTALLED));
      expect(cellOf(2)).toHaveTextContent(/^Never$/);
      expect(cellOf(2)).toHaveAttribute('title', 'No patch installation with a date on record');
      // Last Activity keeps its own text.
      expect(screen.getAllByTestId(`compliance-${uuid(1)}-activity`)[0]).toHaveTextContent('Scanned 2h ago');
    });

    it('sorts on the server in both directions', async () => {
      show();
      const server = serve();
      render(<PatchComplianceDeviceList ringId={null} />);
      const dirs = new Set<string | undefined>();
      for (let i = 0; i < 2; i += 1) {
        const header = within(await table()).getByRole('columnheader', { name: /^Last patch installed/ });
        const before = server.queries.length;
        fireEvent.click(within(header).getByRole('button'));
        await waitFor(() => expect(server.queries.length).toBeGreaterThan(before));
        expect(lastQuery(server).sort?.key).toBe('patch.lastInstalledAt');
        dirs.add(lastQuery(server).sort?.dir);
      }
      expect([...dirs].sort()).toEqual(['asc', 'desc']);
    });

    it('is offered in the column picker and not drawn by default', async () => {
      serve();
      render(<PatchComplianceDeviceList ringId={null} />);
      expect(within(await table()).queryByRole('columnheader', { name: /^Last patch installed/ })).toBeNull();
      expect(PATCH_COMPLIANCE_DEFAULT_COLUMNS).toEqual(SAVED_BEFORE);
      fireEvent.click(screen.getByTestId(`${LIST}-columns-trigger`));
      fireEvent.click(await screen.findByRole('checkbox', { name: /Last patch installed/ }));
      expect(await within(await table()).findByRole('columnheader', { name: /^Last patch installed/ })).toBeInTheDocument();
    });

    it('does not change a column choice saved before the column existed', async () => {
      window.localStorage.setItem(listPreferencesStorageKey('u1', PATCH_COMPLIANCE_LIST_ID), JSON.stringify({
        v: 1, pageSize: 50, columns: SAVED_BEFORE.map((id) => ({ id, visible: true })),
      }));
      serve();
      render(<PatchComplianceDeviceList ringId={null} />);
      expect(within(await table()).queryByRole('columnheader', { name: /^Last patch installed/ })).toBeNull();
    });
  });

  it('keeps an offline device’s pending reboot visible, marked as of its last check-in (#2219)', async () => {
    const lastSeenAt = new Date(Date.now() - 3 * 24 * 3_600_000).toISOString();
    serve({ rows: [
      device(1, {}, { pendingReboot: true, status: 'offline', lastSeenAt }),
      device(2, {}, { pendingReboot: true, status: 'online' }),
    ] });
    render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    expect(screen.getAllByTestId(`compliance-${uuid(1)}-pending-reboot-stale`)[0]).toHaveTextContent('as of 3d ago');
    expect(screen.getAllByTestId(`compliance-${uuid(2)}-pending-reboot`)[0]).toHaveTextContent('Yes');
  });

  it('shows no patch counts for a row that is not an agent device', async () => {
    serve({ rows: [summary(7, { class: 'network', projections: { patch: patch() } })] });
    render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    expect(screen.queryByText('OK')).toBeNull();
  });

  it('keeps the summary strip, and the list stays up when the summary fails', async () => {
    serve();
    const first = render(<PatchComplianceDeviceList ringId={null} />);
    expect(await screen.findByTestId('patch-compliance-device-percent')).toHaveTextContent('44% compliant');
    first.unmount();

    serve({ other: (url) => (url.startsWith('/patches/compliance') ? json({ error: 'x' }, 500) : undefined) });
    render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    expect(await screen.findByRole('alert')).toHaveTextContent('The totals of all devices could not be loaded.');
  });

  it('a summary answer without a device total is a failure, not an empty fleet', async () => {
    serve({ other: (url) => (url.startsWith('/patches/compliance') ? json({ data: {} }) : undefined) });
    render(<PatchComplianceDeviceList ringId={null} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('The totals of all devices could not be loaded.');
  });

  // /patches F16
  it.each([
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a 500', () => Promise.resolve(json({ error: 'x' }, 500))],
  ])('%s: the notice has a Retry that reads the totals only', async (_name, fault) => {
    let failing = true;
    const summaries = vi.fn();
    serve({ other: (url) => {
      if (!url.startsWith('/patches/compliance')) return undefined;
      summaries();
      return failing ? (fault() as never) : undefined;
    } });
    render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    const notice = await screen.findByTestId('patch-compliance-summary-failed');
    expect(screen.queryByTestId('patch-compliance-device-percent')).toBeNull();
    const listReads = vi.mocked(fetchWithAuth).mock.calls.length;
    failing = false;
    fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('patch-compliance-device-percent')).toHaveTextContent('44% compliant');
    expect(summaries).toHaveBeenCalledTimes(2);
    expect(vi.mocked(fetchWithAuth).mock.calls.length).toBe(listReads + 1);
    expect(screen.queryByTestId('patch-compliance-summary-failed')).toBeNull();
  });

  it('a refusal of the totals offers no Retry', async () => {
    serve({ other: (url) => (url.startsWith('/patches/compliance') ? json({ error: 'x' }, 403) : undefined) });
    render(<PatchComplianceDeviceList ringId={null} />);
    expect(await screen.findByTestId('patch-compliance-summary-denied')).toHaveTextContent("You don't have permission to view this.");
    expect(screen.queryByTestId('patch-compliance-summary-failed')).toBeNull();
  });

  it('View opens the device on its Patches tab', async () => {
    serve();
    render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    fireEvent.click(screen.getAllByTestId(`${LIST}-inline-view-patches-agent:${uuid(1)}`)[0]);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(`/devices/${uuid(1)}#patches`));
  });
});

describe('PatchComplianceDeviceList quick filters', () => {
  it.each([
    ['needs-patches', { field: 'patch.compliant', operator: 'equals', value: false }, 'Pending Patches (5)'],
    ['compliant', { field: 'patch.compliant', operator: 'equals', value: true }, 'Compliant (4)'],
    ['failed', { field: 'patch.failed', operator: 'greaterThan', value: 0 }, 'Failed Installs (2)'],
    ['critical', { field: 'patch.critical', operator: 'greaterThan', value: 0 }, 'Critical (3)'],
    ['reboot', { field: 'system.rebootRequired', operator: 'equals', value: true }, 'Pending Reboot (1)'],
    ['third-party', { field: 'patch.thirdParty', operator: 'greaterThan', value: 0 }, '3rd-Party Pending (2)'],
  ])('%s: the chip and the dashboard link ask the server for the same devices', async (status, condition, label) => {
    const server = serve();
    const { unmount } = render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    const chip = await screen.findByRole('button', { name: label });
    fireEvent.click(chip);
    await waitFor(() => expect(lastQuery(server).filter).toEqual({ operator: 'AND', conditions: [condition] }));
    unmount();

    window.history.replaceState(null, '', `/patches#compliance&status=${status}`);
    const linked = serve();
    render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    // The very first request is filtered: the link never flashes the whole fleet.
    expect(linked.queries[0].filter).toEqual({ operator: 'AND', conditions: [condition] });
    expect(window.location.hash).toMatch(/^#compliance&/);
    expect(window.location.hash).not.toContain('status=');
    expect(hashFilter()).toEqual({ operator: 'AND', conditions: [condition] });
  });

  it('a link with a status it does not know holds the list: no request for the whole fleet', async () => {
    window.history.replaceState(null, '', '/patches#compliance&status=bogus');
    const server = serve();
    render(<PatchComplianceDeviceList ringId={null} />);
    expect(await screen.findByTestId(`${LIST}-state-unreadable`)).toBeInTheDocument();
    expect(server.queries).toHaveLength(0);
  });

  it('holds the same way when such a link is followed while the page is open', async () => {
    const server = serve();
    render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    const asked = server.queries.length;
    act(() => {
      window.history.replaceState(null, '', '/patches#compliance&status=bogus');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(await screen.findByTestId(`${LIST}-state-unreadable`)).toBeInTheDocument();
    expect(server.queries).toHaveLength(asked);
  });

  it('adopts a status link followed while the page is open', async () => {
    const server = serve();
    render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    act(() => {
      window.history.replaceState(null, '', '/patches#compliance&status=failed');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() =>
      expect(lastQuery(server).filter).toEqual({
        operator: 'AND', conditions: [{ field: 'patch.failed', operator: 'greaterThan', value: 0 }],
      }),
    );
  });
});

describe('PatchComplianceDeviceList: Scan and Install on ticked rows', () => {
  it('installs on the ticked devices that have something to install, after a confirmation naming the organization', async () => {
    const server = serve({ other: (url) => (url === '/patches/install' ? json(installAnswer()) : undefined) });
    const onOpenJob = vi.fn();
    render(<PatchComplianceDeviceList ringId={null} onOpenJob={onOpenJob} />);
    await table();
    tick(1);
    tick(2);
    tick(3);
    const install = await screen.findByTestId(`${LIST}-bulk-action-patch-install`);
    expect(install).toHaveAttribute('title', '2 of 3 selected will be skipped.');
    fireEvent.click(install);
    expect(callsTo(server, '/patches/install')).toHaveLength(0);
    expect(await screen.findByText('Install patches on 1 device in Alpha Org?')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('confirm-fleet-action'));
    await waitFor(() => expect(callsTo(server, '/patches/install')).toHaveLength(1));
    // Device ids, not list row ids, and nothing but ids: no reboot option.
    expect(callsTo(server, '/patches/install')[0].body).toEqual({ deviceIds: [uuid(1)] });

    const result = await screen.findByTestId('patch-install-result');
    expect(result).toHaveTextContent('Patch install queued on 1 device.');
    expect(result).toHaveTextContent(/update ring/);
    fireEvent.click(within(result).getByRole('button', { name: 'View results' }));
    expect(onOpenJob).toHaveBeenCalledWith(JOB_A);
    // The queued rows are no longer ticked.
    expect(screen.queryByTestId(`${LIST}-bulk`)).toBeNull();
  });

  it('the confirmation says why ticked devices are left out', async () => {
    serve();
    render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    [1, 2, 3].forEach(tick);
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-patch-install`));
    expect(await screen.findByTestId('patch-install-left-out'))
      .toHaveTextContent('2 of the 3 ticked devices are left out: No approved patches to install.');
  });

  it('the confirmation names up to five held versions and the number of the rest', async () => {
    const held = [1, 2, 3, 4, 5].map((n) => ({ patchId: `p${n}`, title: `App ${n}`, version: n === 1 ? null : `${n}.0`, deviceCount: n === 1 ? 2 : 1 }));
    const server = serve({ other: (url) => (url === '/patches/install/preview' ? json({ data: { heldTotal: 8, held } }) : undefined) });
    render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    tick(1);
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-patch-install`));
    const note = await screen.findByTestId('patch-install-held');
    expect(note).toHaveTextContent('Held versions are not installed:');
    expect(within(note).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'App 1 (on 2 devices)', 'App 2 2.0 (on 1 device)', 'App 3 3.0 (on 1 device)', 'App 4 4.0 (on 1 device)', 'App 5 5.0 (on 1 device)', 'and 3 more',
    ]);
    expect(callsTo(server, '/patches/install/preview')[0].body).toEqual({ deviceIds: [uuid(1)] });
    expect(callsTo(server, '/patches/install')).toHaveLength(0);
  });

  it.each([[0, false], [1, true]])('the confirmation names deferred patches as it names held versions (%s held)', async (heldTotal, heldShown) => {
    const held = heldTotal ? [{ patchId: 'h', title: 'Held App', version: '2.0', deviceCount: 1 }] : [];
    const deferred = [1, 2, 3, 4, 5].map((n) => ({ patchId: `d${n}`, title: `Update ${n}`, deviceCount: n === 1 ? 2 : 1 }));
    serve({ other: (url) => (url === '/patches/install/preview' ? json({ data: { heldTotal, held, deferredTotal: 7, deferred } }) : undefined) });
    render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    tick(1);
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-patch-install`));
    const note = await screen.findByTestId('patch-install-deferred');
    expect(note).toHaveTextContent('Deferred patches are not installed:');
    expect(within(note).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Update 1 (on 2 devices)', 'Update 2 (on 1 device)', 'Update 3 (on 1 device)', 'Update 4 (on 1 device)', 'Update 5 (on 1 device)', 'and 2 more',
    ]);
    expect(screen.queryByText('Held versions are not installed:') !== null).toBe(heldShown);
  });

  it('says that held versions could not be checked, and still lets the install go', async () => {
    serve({ other: (url) => (url === '/patches/install/preview' ? json({ error: 'x' }, 500) : undefined) });
    render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    tick(1);
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-patch-install`));
    expect(await screen.findByTestId('patch-install-held')).toHaveTextContent('Held versions and deferred patches could not be checked');
    expect(screen.getByTestId('confirm-fleet-action')).toBeEnabled();
  });

  it('a scan asks nothing about held versions', async () => {
    const server = serve();
    render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    tick(1);
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-patch-scan`));
    await screen.findByTestId('confirm-fleet-action');
    expect(screen.queryByTestId('patch-install-held')).toBeNull();
    expect(callsTo(server, '/patches/install/preview')).toHaveLength(0);
  });

  it('repeats the patches chosen with Deploy in the install confirmation, never in the scan one', async () => {
    serve();
    render(<PatchComplianceDeviceList ringId={null} chosenPatchTitles={['Alpha Update', 'Beta Update']} />);
    await table();
    tick(1);
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-patch-install`));
    const chosen = await screen.findByTestId('patch-install-chosen');
    expect(chosen).toHaveTextContent('Alpha Update, Beta Update');
    expect(chosen).toHaveTextContent('Each device gets all the approved patches it is due');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-patch-scan`));
    await screen.findByTestId('confirm-fleet-action');
    expect(screen.queryByTestId('patch-install-chosen')).toBeNull();
  });

  it('a device with nothing approved to install says why in its row menu', async () => {
    serve();
    render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    fireEvent.click(screen.getAllByTestId(`${LIST}-menu-agent:${uuid(2)}`)[0]);
    const item = await screen.findByTestId(`${LIST}-action-patch-install-agent:${uuid(2)}`);
    expect(item).toHaveTextContent('No approved patches to install');
  });

  // #14586: the ring view's counts are not the install's rule, which ignores rings.
  it('offers Install on the devices the install takes, whatever the counts of the ring shown', async () => {
    const server = serve({
      rows: [
        device(1, { pending: 2, approved: 1, failed: 1, compliant: false, installable: false }),
        device(2, { pending: 1, awaitingApproval: 1, compliant: false, installable: true }),
      ],
      total: 2,
      other: (url) => (url === '/patches/install' ? json(installAnswer()) : undefined),
    });
    render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    fireEvent.click(screen.getAllByTestId(`${LIST}-menu-agent:${uuid(1)}`)[0]);
    expect(await screen.findByTestId(`${LIST}-action-patch-install-agent:${uuid(1)}`)).toHaveTextContent('No approved patches to install');
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    tick(1);
    tick(2);
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-patch-install`));
    fireEvent.click(await screen.findByTestId('confirm-fleet-action'));
    await waitFor(() => expect(callsTo(server, '/patches/install')).toHaveLength(1));
    expect(callsTo(server, '/patches/install')[0].body).toEqual({ deviceIds: [uuid(2)] });
  });

  it('the question about ticked devices goes when the list’s filter changes', async () => {
    serve();
    render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    tick(1);
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-patch-scan`));
    await screen.findByTestId('confirm-fleet-action');
    act(() => {
      window.history.replaceState(null, '', '/patches#compliance&devices.q=other');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(screen.queryByTestId('confirm-fleet-action')).toBeNull();
  });

  it('scans the ticked devices after a confirmation, and reports how many were queued', async () => {
    const server = serve({ other: (url) => (url === '/patches/scan'
      ? json({ success: true, queuedCommandIds: ['c1', 'c2'], dispatchedCommandIds: [], failedDeviceIds: [], skipped: { missingDeviceIds: [], inaccessibleDeviceIds: [] } })
      : undefined) });
    render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    tick(1);
    tick(3);
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-patch-scan`));
    expect(await screen.findByText(/Scan for patches on 2 devices across 2 organizations \(Alpha Org, Beta Org\)/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('confirm-fleet-action'));
    await waitFor(() => expect(callsTo(server, '/patches/scan')[0]?.body).toEqual({ deviceIds: [uuid(1), uuid(3)] }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
  });

  it('a refused scan keeps the rows ticked and shows the reason', async () => {
    serve({ other: (url) => (url === '/patches/scan' ? json({ error: 'Scan refused' }, 400) : undefined) });
    render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    tick(1);
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-patch-scan`));
    fireEvent.click(await screen.findByTestId('confirm-fleet-action'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Scan refused' })));
    expect(screen.getByTestId(`${LIST}-bulk`)).toBeInTheDocument();
  });
});

describe('PatchComplianceDeviceList: the confirmation while it runs', () => {
  it('stays open and cannot be confirmed twice', async () => {
    let finish: (res: Response) => void = () => {};
    const sent = vi.fn();
    serveDeviceList(fetchMock, () => ({ rows: ROWS(), total: 3 }), (url) => {
      if (url !== '/patches/install') return url.startsWith('/patches/compliance') ? json(COMPLIANCE) : json({ data: [] });
      sent();
      return new Promise<Response>((resolve) => { finish = resolve; });
    });
    render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    tick(1);
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-patch-install`));
    const button = await screen.findByTestId('confirm-fleet-action');
    fireEvent.click(button);
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('confirm-fleet-action')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByTestId('confirm-fleet-action'));
    await act(async () => finish(json(installAnswer())));
    await waitFor(() => expect(screen.queryByTestId('confirm-fleet-action')).toBeNull());
    expect(sent).toHaveBeenCalledTimes(1);
  });
});

describe('PatchComplianceDeviceList: install results', () => {
  const install = async () => {
    await table();
    tick(1);
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-patch-install`));
    fireEvent.click(await screen.findByTestId('confirm-fleet-action'));
  };

  it('names each organization’s job and counts the skipped devices by reason', async () => {
    serve({ other: (url) => (url === '/patches/install' ? json(installAnswer({
      jobs: [
        { jobId: JOB_A, orgId: ORG_A, deviceCount: 1, patchCount: 2, enqueued: true },
        { jobId: JOB_B, orgId: ORG_B, deviceCount: 1, patchCount: 1, enqueued: true },
      ],
      results: [
        { deviceId: uuid(1), outcome: 'queued', jobId: JOB_A, patchCount: 2, enqueued: true },
        { deviceId: uuid(2), outcome: 'queued', jobId: JOB_B, patchCount: 1, enqueued: true },
        { deviceId: uuid(3), outcome: 'skipped', reason: 'noApprovedPatches' },
        { deviceId: uuid(4), outcome: 'skipped', reason: 'notFound' },
        { deviceId: uuid(5), outcome: 'skipped', reason: 'siteDenied' },
        { deviceId: uuid(6), outcome: 'skipped', reason: 'decommissioned' },
      ],
    })) : undefined) });
    const onOpenJob = vi.fn();
    render(<PatchComplianceDeviceList ringId={null} onOpenJob={onOpenJob} />);
    await install();
    const result = await screen.findByTestId('patch-install-result');
    expect(result).toHaveTextContent('Patch install queued on 2 devices.');
    expect(result).toHaveTextContent('1 skipped: no approved patches to install');
    expect(result).toHaveTextContent('2 skipped: not found or no access');
    expect(result).toHaveTextContent('1 skipped: removed from Breeze');
    fireEvent.click(within(result).getByRole('button', { name: 'View results for Beta Org' }));
    expect(onOpenJob).toHaveBeenCalledWith(JOB_B);
    fireEvent.click(within(result).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('patch-install-result')).toBeNull();
  });

  it('a job that was created but did not start is an error toast and still links to its results', async () => {
    serve({ other: (url) => (url === '/patches/install' ? json(installAnswer({
      success: false, error: '1 of 1 patch jobs were created but not started',
      jobs: [{ jobId: JOB_A, orgId: ORG_A, deviceCount: 1, patchCount: 2, enqueued: false }],
      results: [{ deviceId: uuid(1), outcome: 'queued', jobId: JOB_A, patchCount: 2, enqueued: false }],
    })) : undefined) });
    const onOpenJob = vi.fn();
    render(<PatchComplianceDeviceList ringId={null} onOpenJob={onOpenJob} />);
    await install();
    const result = await screen.findByTestId('patch-install-result');
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringMatching(/not started yet/) }));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    // The toast goes; what stays on the page says the same, and claims no queued device.
    expect(result).toHaveTextContent('1 of 1 patch jobs were created but not started yet');
    expect(result).not.toHaveTextContent('Patch install queued');
    fireEvent.click(within(result).getByRole('button', { name: 'View results' }));
    expect(onOpenJob).toHaveBeenCalledWith(JOB_A);
  });

  it('nothing to install is an error with the reason, no job link, and the rows stay ticked', async () => {
    serve({ other: (url) => (url === '/patches/install' ? json({
      success: false, error: 'No approved pending patches to install on the selected devices', jobs: [],
      results: [{ deviceId: uuid(1), outcome: 'skipped', reason: 'noApprovedPatches' }],
    }) : undefined) });
    render(<PatchComplianceDeviceList ringId={null} />);
    await install();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringMatching(/Nothing was queued/) })));
    expect(screen.queryByTestId('patch-install-result')).toBeNull();
    expect(screen.getByTestId(`${LIST}-bulk`)).toBeInTheDocument();
  });

  it('an answer without jobs and results is a failure, never a silent success', async () => {
    serve({ other: (url) => (url === '/patches/install' ? json({ ok: 1 }) : undefined) });
    render(<PatchComplianceDeviceList ringId={null} />);
    await install();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(screen.queryByTestId('patch-install-result')).toBeNull();
  });
});

describe('PatchComplianceDeviceList: "select all matching" with Install', () => {
  const resolution = (over: Record<string, unknown> = {}) => ({
    eligibleIds: [uuid(1), uuid(77)], eligibleCount: 2, maxTargets: 500, overCap: false, blockReason: null,
    skipped: { decommissioned: 1 }, deviceReportedFields: ['patch.critical', 'patch.compliant'], ...over,
  });
  const answer = (counts: Record<string, unknown>, res = resolution()): Answer => (url, body) => {
    if (url === '/devices/query/targets') return json((body as { countOnly?: boolean }).countOnly ? { counts } : res);
    if (url === '/patches/install') return json(installAnswer());
    return undefined;
  };
  const ok = { eligible: 2, overCap: false, blockReason: null };

  async function selectMatching() {
    await table();
    fireEvent.click(screen.getByTestId(`${LIST}-table-select-page`));
    fireEvent.click(await screen.findByTestId(`${LIST}-select-all-matching`));
    return screen.findByTestId(`${LIST}-bulk-action-patch-install`);
  }

  it('resolves the captured query (ring, filter) on the server, says the filter is device-reported, then installs on the returned ids', async () => {
    window.history.replaceState(null, '', '/patches#compliance&status=critical');
    const server = serve({ total: 300, other: answer({ 'patch-scan': ok, 'patch-install': ok }) });
    render(<PatchComplianceDeviceList ringId="ring-1" />);
    const install = await selectMatching();
    await waitFor(() => expect(install).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(install);
    const dialog = await screen.findByTestId(`${LIST}-matching-confirm`);
    expect(callsTo(server, '/patches/install')).toHaveLength(0);
    const resolve = callsTo(server, '/devices/query/targets').find((c) => (c.body as { action?: string }).action);
    expect(resolve?.body).toMatchObject({
      action: 'patch-install',
      excluded: [],
      query: {
        include: [{ name: 'patch', args: { ringId: 'ring-1' } }],
        filter: { operator: 'AND', conditions: [{ field: 'patch.critical', operator: 'greaterThan', value: 0 }] },
      },
    });
    const note = within(dialog).getByTestId(`${LIST}-matching-device-reported`);
    expect(note).toHaveTextContent('Critical patches');
    expect(note).toHaveTextContent('Patch compliant');
    expect(note.textContent).not.toContain('patch.');

    fireEvent.click(screen.getByTestId(`${LIST}-matching-confirm-button`));
    await waitFor(() => expect(callsTo(server, '/patches/install')).toHaveLength(1));
    expect(callsTo(server, '/patches/install')[0].body).toEqual({ deviceIds: [uuid(1), uuid(77)] });
    expect(await screen.findByTestId('patch-install-result')).toBeInTheDocument();
  });

  it('repeats the chosen patches in the confirmation for "all matching" with Install, not with Scan', async () => {
    serve({ total: 300, other: answer({ 'patch-scan': ok, 'patch-install': ok }) });
    render(<PatchComplianceDeviceList ringId={null} chosenPatchTitles={['Alpha Update', 'Beta Update']} />);
    const install = await selectMatching();
    await waitFor(() => expect(install).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(screen.getByTestId(`${LIST}-bulk-action-patch-scan`));
    const scanDialog = await screen.findByTestId(`${LIST}-matching-confirm`);
    expect(within(scanDialog).queryByTestId('patch-install-chosen')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-patch-install`));
    const dialog = await screen.findByTestId(`${LIST}-matching-confirm`);
    expect(within(dialog).getByTestId('patch-install-chosen')).toHaveTextContent('Alpha Update, Beta Update');
  });

  it('Scan on "all matching" goes to the scan endpoint, never to install', async () => {
    const server = serve({ total: 300, other: (url, body) =>
      url === '/patches/scan'
        ? json({ success: true, queuedCommandIds: ['c1', 'c2'], dispatchedCommandIds: [], failedDeviceIds: [] })
        : answer({ 'patch-scan': ok, 'patch-install': ok })(url, body) });
    render(<PatchComplianceDeviceList ringId={null} />);
    await selectMatching();
    const scan = await screen.findByTestId(`${LIST}-bulk-action-patch-scan`);
    await waitFor(() => expect(scan).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(scan);
    await screen.findByTestId(`${LIST}-matching-confirm`);
    fireEvent.click(screen.getByTestId(`${LIST}-matching-confirm-button`));
    await waitFor(() => expect(callsTo(server, '/patches/scan').map((c) => c.body)).toEqual([{ deviceIds: [uuid(1), uuid(77)] }]));
    expect(callsTo(server, '/patches/install')).toHaveLength(0);
  });

  it.each(['scan', 'install'])('keeps the new ring’s summary when a previous ring’s %s completes', async (action) => {
    let finish: (res: Response) => void = () => {};
    const endpoint = `/patches/${action}`;
    const server = serveDeviceList(fetchMock, () => ({ rows: ROWS(), total: 300 }), (url, body) => {
      if (url === endpoint) return new Promise<Response>((resolve) => { finish = resolve; });
      return answer({ 'patch-scan': ok, 'patch-install': ok })(url, body)
        ?? (url.startsWith('/patches/compliance') ? json(COMPLIANCE) : json({ data: [] }));
    });
    const { rerender } = render(<PatchComplianceDeviceList ringId="ring-1" />);
    await selectMatching();
    const button = await screen.findByTestId(`${LIST}-bulk-action-patch-${action}`);
    await waitFor(() => expect(button).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(button);
    fireEvent.click(await screen.findByTestId(`${LIST}-matching-confirm-button`));
    await waitFor(() => expect(callsTo(server, endpoint)).toHaveLength(1));

    rerender(<PatchComplianceDeviceList ringId="ring-2" />);
    const lastSummary = () => server.calls.filter((c) => c.url.startsWith('/patches/compliance?')).at(-1)?.url;
    await waitFor(() => expect(lastSummary()).toContain('ringId=ring-2'));
    await act(async () => finish(json(action === 'install' ? installAnswer()
      : { success: true, queuedCommandIds: ['c1', 'c2'], dispatchedCommandIds: [], failedDeviceIds: [] })));
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(lastSummary()).toContain('ringId=ring-2');
    expect(screen.queryByTestId('patch-install-result')).toBeNull();
  });

  it('does not start a second install while one is being sent', async () => {
    let finish: (res: Response) => void = () => {};
    const sent = vi.fn();
    const server = serveDeviceList(fetchMock, () => ({ rows: ROWS(), total: 300 }), (url, body) => {
      if (url === '/patches/install') {
        sent(body);
        return new Promise<Response>((resolve) => { finish = resolve; });
      }
      return answer({ 'patch-scan': ok, 'patch-install': ok })(url, body)
        ?? (url.startsWith('/patches/compliance') ? json(COMPLIANCE) : json({ data: [] }));
    });
    render(<PatchComplianceDeviceList ringId={null} />);
    const install = await selectMatching();
    const confirm = async () => {
      await waitFor(() => expect(install).not.toHaveAttribute('aria-disabled'));
      fireEvent.click(install);
      fireEvent.click(await screen.findByTestId(`${LIST}-matching-confirm-button`));
    };
    await confirm();
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
    await confirm();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' })));
    expect(sent).toHaveBeenCalledTimes(1);
    await act(async () => finish(json(installAnswer())));
    expect(await screen.findByTestId('patch-install-result')).toBeInTheDocument();
    expect(server.queries.length).toBeGreaterThan(1);
  });

  it('over the cap, Install is disabled with the reason', async () => {
    const server = serve({ total: 5000, other: answer({ 'patch-scan': ok, 'patch-install': { eligible: 5000, overCap: true, blockReason: null } }) });
    render(<PatchComplianceDeviceList ringId={null} />);
    const install = await selectMatching();
    await waitFor(() => expect(install.getAttribute('title')).toMatch(/5,000/));
    fireEvent.click(install);
    expect(callsTo(server, '/devices/query/targets').some((c) => (c.body as { action?: string }).action)).toBe(false);
    expect(callsTo(server, '/patches/install')).toHaveLength(0);
  });

  it('a set that grew over the cap by confirm time installs nothing', async () => {
    const server = serve({ total: 300, other: answer({ 'patch-scan': ok, 'patch-install': ok }, resolution({ eligibleIds: [], eligibleCount: 900, overCap: true })) });
    render(<PatchComplianceDeviceList ringId={null} />);
    const install = await selectMatching();
    await waitFor(() => expect(install).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(install);
    expect(await screen.findByTestId(`${LIST}-matching-blocked`)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId(`${LIST}-matching-confirm-button`));
    expect(callsTo(server, '/patches/install')).toHaveLength(0);
  });
});

describe('PatchComplianceDeviceList: a viewer without devices.execute', () => {
  it('sees the list but neither Scan nor Install', async () => {
    useAuthStore.setState({
      user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: 'devices', action: 'read' }] },
    } as never);
    serve();
    render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    tick(1);
    await screen.findByTestId(`${LIST}-bulk`);
    expect(screen.queryByTestId(`${LIST}-bulk-action-patch-install`)).toBeNull();
    expect(screen.queryByTestId(`${LIST}-bulk-action-patch-scan`)).toBeNull();
  });
});

describe('PatchComplianceDeviceList: changing organization or ring', () => {
  const summaryCalls = (server: ReturnType<typeof serve>) => server.calls.filter((c) => c.url.startsWith('/patches/compliance?')).length;

  it('drops a confirmation and the job links of the organization being left, and reads the new one', async () => {
    const server = serve({ other: (url) => (url === '/patches/install' ? json(installAnswer()) : undefined) });
    render(<PatchComplianceDeviceList ringId={null} onOpenJob={vi.fn()} />);
    await table();
    tick(1);
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-patch-install`));
    fireEvent.click(await screen.findByTestId('confirm-fleet-action'));
    await screen.findByTestId('patch-install-result');
    await table();
    tick(1);
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-patch-install`));
    await screen.findByTestId('confirm-fleet-action');
    const summaries = summaryCalls(server);

    act(() => useOrgStore.setState({ currentOrgId: ORG_B, allOrgs: false } as never));
    await waitFor(() => expect(screen.queryByTestId('confirm-fleet-action')).toBeNull());
    expect(screen.queryByTestId('patch-install-result')).toBeNull();
    await waitFor(() => expect(lastQuery(server).scope).toEqual({ orgIds: [ORG_B] }));
    await waitFor(() => expect(summaryCalls(server)).toBeGreaterThan(summaries));
    expect(screen.queryByTestId(`${LIST}-bulk`)).toBeNull();
    expect(callsTo(server, '/patches/install')).toHaveLength(1);
  });

  it('drops a confirmation when the ring changes: its devices were chosen by the other ring’s counts', async () => {
    serve();
    const { rerender } = render(<PatchComplianceDeviceList ringId="ring-1" />);
    await table();
    tick(1);
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-patch-install`));
    await screen.findByTestId('confirm-fleet-action');
    rerender(<PatchComplianceDeviceList ringId="ring-2" />);
    await waitFor(() => expect(screen.queryByTestId('confirm-fleet-action')).toBeNull());
  });

  it('reads the list and the summary again after a queued scan, not after a refused one', async () => {
    let refuse = true;
    const server = serve({ other: (url) => (url !== '/patches/scan' ? undefined
      : refuse ? json({ error: 'Scan refused' }, 400)
      : json({ success: true, queuedCommandIds: ['c1'], dispatchedCommandIds: [], failedDeviceIds: [] })) });
    render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    tick(1);
    const scan = async () => {
      fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-patch-scan`));
      fireEvent.click(await screen.findByTestId('confirm-fleet-action'));
    };
    await waitFor(() => expect(summaryCalls(server)).toBe(1));
    const queries = server.queries.length;
    await scan();
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    expect([server.queries.length, summaryCalls(server)]).toEqual([queries, 1]);
    refuse = false;
    await scan();
    await waitFor(() => expect(server.queries.length).toBeGreaterThan(queries));
    await waitFor(() => expect(summaryCalls(server)).toBe(2));
  });

  it('installs on rows ticked on two pages', async () => {
    const pages = [
      [device(1, { approved: 1, pending: 1, compliant: false, installable: true })],
      [device(2, { failed: 1, pending: 1, compliant: false, installable: true })],
    ];
    const server = serveDeviceList(fetchMock, (q) => ({ rows: pages[q.page - 1] ?? [], total: 100 }), (url) =>
      url === '/patches/install' ? json(installAnswer()) : url.startsWith('/patches/compliance') ? json(COMPLIANCE) : json({ data: [] }));
    render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    tick(1);
    fireEvent.click(screen.getByRole('button', { name: /next/i }));
    await screen.findAllByText('host-2');
    tick(2);
    fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-patch-install`));
    fireEvent.click(await screen.findByTestId('confirm-fleet-action'));
    // The second has only a failed install of a patch still approved: it can be tried again.
    await waitFor(() => expect(callsTo(server, '/patches/install')[0]?.body).toEqual({ deviceIds: [uuid(1), uuid(2)] }));
  });
});

describe('which approvals the list counts', () => {
  const counted = () => screen.getByTestId('patch-compliance-counted');

  it('says with a ring chosen that only approvals for that ring count', async () => {
    serve();
    render(<PatchComplianceDeviceList ringId="ring-1" />);
    const list = await table();
    expect(counted()).toHaveTextContent(
      'Only patches approved for this update ring itself count here. Patches approved for all rings, or only by the rules of the ring, do not count, so a device that shows “OK” can still be missing some.',
    );
    expect(counted().compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('says for all rings that every outstanding patch counts', async () => {
    serve();
    render(<PatchComplianceDeviceList ringId={null} />);
    await table();
    expect(counted()).toHaveTextContent(
      'Every outstanding patch counts here, approved or not. An approval for any update ring or for all rings counts as approved; one that only the rules of a ring give does not.',
    );
  });
});
