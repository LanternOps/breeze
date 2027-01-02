import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import { json, serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { navigateTo } from '@/lib/navigation';
import { HANDOFF_STORAGE_PREFIX } from '@/lib/selectionHandoff';
import { decodeListFilter, encodeListFilter } from '../shared/list/useListHashState';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const canMock = vi.hoisted(() => vi.fn((_resource: string, _action: string) => true));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (resource: string, action: string) => canMock(resource, action) }),
}));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../shared/Toast')>()),
  showToast: (toast: unknown) => showToast(toast),
}));

const listFetch = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: listFetch,
}));

import ApplicationDevicesDrawer from './ApplicationDevicesDrawer';
import { versionDevicesHash } from './softwareDeviceList';

const withSoftware = (n: number, versions: string[]) =>
  summary(n, { projections: { software: { installed: true, versions, lastSeen: '2026-12-01T10:00:00.000Z' } } });

describe('ApplicationDevicesDrawer', () => {
  beforeEach(() => {
    listFetch.mockReset();
    canMock.mockReset();
    canMock.mockImplementation(() => true);
    showToast.mockReset();
    window.localStorage.clear();
    window.history.replaceState(null, '', '/software#inventory');
    useAuthStore.setState({
      user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
    } as never);
  });

  it('names its own columns in the language of the page, also when that is chosen after the list was drawn', async () => {
    await loadLocale('de-DE');
    serveDeviceList(listFetch, () => ({ rows: [withSoftware(1, ['124.0.1'])], total: 1 }));
    render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
    expect(await screen.findByRole('columnheader', { name: /^Removal/ })).toBeInTheDocument();
    await act(() => i18n.changeLanguage('de-DE'));
    try {
      expect(screen.getByRole('columnheader', { name: /^Deinstallation|^Entfern/ })).toBeInTheDocument();
      expect(screen.queryByRole('columnheader', { name: /^Removal/ })).toBeNull();
    } finally {
      await act(() => i18n.changeLanguage('en'));
    }
  });

  it('asks for the software projection and the installed preset, and draws a Version column', async () => {
    const server = serveDeviceList(listFetch, () => ({
      rows: [withSoftware(1, ['124.0.1', '123.0.9'])],
      total: 1,
    }));
    render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
    expect((await screen.findAllByText('host-1')).length).toBeGreaterThan(0);
    const query = server.queries[0];
    expect(query.include).toEqual([
      { name: 'software', args: { name: 'Chrome', vendor: 'Google LLC' } },
      { name: 'softwareRemoval', args: { name: 'Chrome', vendor: 'Google LLC' } },
    ]);
    expect(query.filter).toEqual({
      operator: 'AND',
      conditions: [{ field: 'software.app.installed', operator: 'equals', value: true }],
    });
    expect(screen.getByRole('columnheader', { name: /version/i })).toBeInTheDocument();
    expect(screen.getAllByText('124.0.1, 123.0.9').length).toBeGreaterThan(0);
    expect(screen.getByTestId('software-app-devices-list')).toBeInTheDocument();
  });

  it('opened on a version, asks for the devices with that version and names it in the filter (F12)', async () => {
    const server = serveDeviceList(listFetch, () => ({ rows: [withSoftware(1, ['124.0.1'])], total: 1 }));
    window.history.replaceState(null, '', `/software${versionDevicesHash('#inventory', { name: 'Chrome', vendor: 'Google LLC' }, '124.0.1')}`);
    render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
    await screen.findAllByText('host-1');
    expect(JSON.stringify(server.queries.at(-1)!.filter)).toContain('{"field":"software.app.version","operator":"equals","value":"124.0.1"}');
    expect(screen.getByText(/^Version.*124\.0\.1$/)).toBeInTheDocument();
  });

  it('lists the selected organization\'s devices only (#14312)', async () => {
    const orgId = uuid(77);
    useOrgStore.setState({ currentOrgId: orgId } as never);
    const server = serveDeviceList(listFetch, () => ({ rows: [withSoftware(1, ['1.0'])], total: 1 }));
    render(<ApplicationDevicesDrawer softwareName="7-Zip" vendor={null} onClose={() => {}} />);
    await screen.findAllByText('host-1');
    expect(server.queries[0].scope).toEqual({ orgIds: [orgId] });
  });

  it('lists every organization when none is selected', async () => {
    useOrgStore.setState({ currentOrgId: null } as never);
    const server = serveDeviceList(listFetch, () => ({ rows: [withSoftware(1, ['1.0'])], total: 1 }));
    render(<ApplicationDevicesDrawer softwareName="7-Zip" vendor={null} onClose={() => {}} />);
    await screen.findAllByText('host-1');
    expect(server.queries[0].scope).toEqual({});
  });

  it('leaves the vendor out of the args when the application reports none', async () => {
    const server = serveDeviceList(listFetch, () => ({ rows: [withSoftware(1, [])], total: 1 }));
    render(<ApplicationDevicesDrawer softwareName="Tool" vendor={null} onClose={() => {}} />);
    await screen.findAllByText('host-1');
    expect(server.queries[0].include).toEqual([
      { name: 'software', args: { name: 'Tool', vendor: '' } },
      { name: 'softwareRemoval', args: { name: 'Tool', vendor: '' } },
    ]);
  });

  it('shows the error state with Retry, not the empty state, when the request fails', async () => {
    let fail = true;
    serveDeviceList(listFetch, () => (fail ? json({ error: 'boom' }, 500) : { rows: [withSoftware(2, ['1.0'])], total: 1 }));
    render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
    // The removal summary fails too and offers its own Retry; this is the list's.
    const retry = await within(screen.getByTestId('software-app-devices-list')).findByRole('button', { name: /retry|try again/i });
    expect(screen.queryByText(/no devices/i)).not.toBeInTheDocument();
    fail = false;
    fireEvent.click(retry);
    expect((await screen.findAllByText('host-2')).length).toBeGreaterThan(0);
  });

  it('keeps its list keys out of the inventory hash', async () => {
    serveDeviceList(listFetch, () => ({ rows: Array.from({ length: 3 }, (_, i) => withSoftware(i + 1, ['1.0'])), total: 300 }));
    render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
    await screen.findAllByText('host-1');
    fireEvent.click(await screen.findByRole('button', { name: /next/i }));
    await waitFor(() => expect(window.location.hash).toContain('devices.page=2'));
    expect(window.location.hash).toContain('inventory');
  });

  it('offers selection, a bulk bar and the Open in Devices link', async () => {
    serveDeviceList(listFetch, () => ({ rows: [withSoftware(1, ['1.0']), withSoftware(2, ['2.0'])], total: 2 }));
    render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
    await screen.findAllByText('host-1');
    const box = within(screen.getByTestId('software-app-devices-list')).getAllByRole('checkbox')[1];
    fireEvent.click(box);
    expect(await screen.findByRole('button', { name: /deploy software/i })).toBeInTheDocument();
    const link = screen.getByTestId('software-app-devices-list-open-in-devices') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toMatch(/^\/devices#/);
    // The Devices page has no software projection: the link carries the catalog's software filter.
    const encoded = /filters=([^&]+)/.exec(link.getAttribute('href') ?? '')?.[1] ?? '';
    const filter = decodeListFilter(encoded);
    expect(filter?.conditions).toEqual([
      { field: 'software.installed', operator: 'equals', value: 'Chrome' },
      { field: 'software.vendor', operator: 'equals', value: 'Google LLC' },
    ]);
  });

  // Devices knows neither field, so the link would open a list that cannot be read.
  it.each([
    ['one version', { field: 'software.app.version', operator: 'equals', value: '1.0' }],
    ['a removal', { field: 'softwareRemoval.status', operator: 'in', value: ['failed'] }],
  ])('offers no Open in Devices while the list is narrowed to %s, and offers it again without', async (_name, condition) => {
    const filters = encodeListFilter({ operator: 'AND', conditions: [condition] } as never);
    window.history.replaceState(null, '', `/software#inventory&app=Chrome&devices.filters=${filters}`);
    serveDeviceList(listFetch, () => ({ rows: [withSoftware(1, ['1.0'])], total: 1 }));
    render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
    await screen.findAllByText('host-1');
    expect(screen.queryByTestId('software-app-devices-list-open-in-devices')).toBeNull();
    act(() => { window.location.hash = '#inventory&app=Chrome'; });
    expect(await screen.findByTestId('software-app-devices-list-open-in-devices')).toBeInTheDocument();
  });

  it('select all matching on the software filter hands the query, projection included, to the deploy wizard', async () => {
    serveDeviceList(
      listFetch,
      () => ({ rows: [withSoftware(1, ['1.0']), withSoftware(2, ['2.0'])], total: 300 }),
      (url, body) => {
        if (url !== '/devices/query/targets') return undefined;
        if ((body as { countOnly?: boolean }).countOnly) {
          return json({ counts: { 'deploy-software': { eligible: 300, overCap: false, blockReason: null } } });
        }
        return undefined;
      },
    );
    render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
    await screen.findAllByText('host-1');
    fireEvent.click(await screen.findByTestId('software-app-devices-list-table-select-page'));
    fireEvent.click(await screen.findByTestId('software-app-devices-list-select-all-matching'));
    const deploy = await screen.findByTestId('software-app-devices-list-bulk-action-deploy-software');
    await waitFor(() => expect(deploy).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(deploy);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(expect.stringMatching(/^\/software#deploy=@/)));
    const stored = Object.entries(window.sessionStorage).find(([key]) => key.startsWith(HANDOFF_STORAGE_PREFIX));
    const selection = JSON.parse(stored?.[1] ?? '{}').selection;
    expect(selection.mode).toBe('matching');
    expect(selection.query.include).toEqual([
      { name: 'software', args: { name: 'Chrome', vendor: 'Google LLC' } },
      { name: 'softwareRemoval', args: { name: 'Chrome', vendor: 'Google LLC' } },
    ]);
    expect(selection.query.filter.conditions[0].field).toBe('software.app.installed');
  });

  it('sorting by Version sends the projection sort key', async () => {
    const server = serveDeviceList(listFetch, () => ({ rows: [withSoftware(1, ['1.0'])], total: 1 }));
    render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
    await screen.findAllByText('host-1');
    fireEvent.click(within(screen.getByRole('columnheader', { name: /version/i })).getByRole('button'));
    await waitFor(() => expect(server.queries.at(-1)?.sort).toEqual({ key: 'software.app.version', dir: 'asc' }));
    expect(server.queries.at(-1)?.include?.[0]).toEqual({ name: 'software', args: { name: 'Chrome', vendor: 'Google LLC' } });
  });

  it('calls onClose from the drawer close button', async () => {
    serveDeviceList(listFetch, () => ({ rows: [], total: 0 }));
    const onClose = vi.fn();
    render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={onClose} />);
    fireEvent.click(await screen.findByRole('button', { name: /close/i }));
    expect(onClose).toHaveBeenCalled();
  });

  it('on one site, locks the site beside the software filter and carries it to Devices (#14521)', async () => {
    const site = uuid(55);
    const server = serveDeviceList(listFetch, () => ({ rows: [withSoftware(1, ['1.0'])], total: 1 }));
    render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" siteId={site} onClose={() => {}} />);
    await screen.findAllByText('host-1');
    expect(server.queries[0].filter).toEqual({
      operator: 'AND',
      conditions: [
        { field: 'software.app.installed', operator: 'equals', value: true },
        { field: 'siteId', operator: 'equals', value: site },
      ],
    });
    const link = screen.getByTestId('software-app-devices-list-open-in-devices') as HTMLAnchorElement;
    const encoded = /filters=([^&]+)/.exec(link.getAttribute('href') ?? '')?.[1] ?? '';
    expect(decodeListFilter(encoded)?.conditions).toContainEqual({ field: 'siteId', operator: 'equals', value: site });
  });

  it('names the application and its publisher in the title, and links each device to its page', async () => {
    serveDeviceList(listFetch, () => ({ rows: [withSoftware(1, ['15.0'])], total: 1 }));
    render(<ApplicationDevicesDrawer softwareName="TeamViewer" vendor="TeamViewer Germany GmbH" onClose={() => {}} />);
    await screen.findAllByText('host-1');
    const title = screen.getByRole('heading', { name: /Devices with TeamViewer/ });
    expect(within(title).getByText('Devices with TeamViewer')).toBeInTheDocument();
    expect(within(title).getByText('by TeamViewer Germany GmbH')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'host-1' })[0]).toHaveAttribute('href', `/devices/${uuid(1)}`);
  });

  it('says so when no device has the application', async () => {
    serveDeviceList(listFetch, () => ({ rows: [], total: 0 }));
    render(<ApplicationDevicesDrawer softwareName="Chrome" onClose={() => {}} />);
    expect(await screen.findByText('No devices found with this software.')).toBeInTheDocument();
  });

  it.each([
    [403, 'software-app-devices-list-state-forbidden'],
    [404, 'software-app-devices-list-state-error'],
  ])('a list answered with %i shows a refusal, not "no devices", and is never asked again without the site', async (status, state) => {
    const site = uuid(55);
    const server = serveDeviceList(listFetch, () => json({ error: 'refused' }, status));
    render(<ApplicationDevicesDrawer softwareName="Chrome" siteId={site} onClose={() => {}} />);
    expect(await screen.findByTestId(state)).toBeInTheDocument();
    expect(screen.queryByText(/no devices found/i)).toBeNull();
    expect(server.queries.length).toBeGreaterThan(0);
    for (const query of server.queries) {
      expect(query.filter?.conditions).toContainEqual({ field: 'siteId', operator: 'equals', value: site });
    }
  });

  it('drops a late answer for the site that was shown before', async () => {
    const answers = new Map<string, (r: Response) => void>();
    const page = (n: number) => json({
      data: [withSoftware(n, ['1.0'])],
      pagination: { page: 1, pageSize: 50, total: 1 },
      appliedSort: null,
      evaluatedAt: new Date(0).toISOString(),
    });
    listFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url !== '/devices/query') return Promise.resolve(json({ error: 'not found' }, 404));
      return new Promise<Response>((resolve) => {
        answers.set([uuid(55), uuid(56)].find((id) => String(init?.body).includes(id))!, resolve);
      });
    });
    const { rerender } = render(<ApplicationDevicesDrawer softwareName="Chrome" siteId={uuid(55)} onClose={() => {}} />);
    await waitFor(() => expect(answers.has(uuid(55))).toBe(true));
    rerender(<ApplicationDevicesDrawer softwareName="Chrome" siteId={uuid(56)} onClose={() => {}} />);
    await waitFor(() => expect(answers.has(uuid(56))).toBe(true));
    await act(async () => answers.get(uuid(56))!(page(2)));
    await act(async () => answers.get(uuid(55))!(page(1)));
    expect((await screen.findAllByText('host-2')).length).toBeGreaterThan(0);
    expect(screen.queryByText('host-1')).toBeNull();
  });

  describe('removal (#14640 W5)', () => {
    const LIST = 'software-app-devices-list';
    const withRemoval = (n: number, status: string | null, reason: string | null = null, deviceStatus = 'online') =>
      summary(n, {
        status: deviceStatus as never,
        projections: {
          software: { installed: true, versions: ['1.0'], lastSeen: '2026-12-01T10:00:00.000Z' },
          softwareRemoval: { status, runId: status ? 'run-1' : null, reason, completedAt: null },
        },
      });
    const removalPreview = (ids: string[]) => ({
      orgs: [{
        orgId: 'org-1', orgName: 'Org One', deviceIds: ids,
        versionsByDevice: Object.fromEntries(ids.map((id) => [id, ['1.0']])),
        totalDevices: ids.length, capped: false, offlineCount: 0,
        samples: ids.map((id, i) => ({ deviceId: id, hostname: `host-${i + 1}` })), skipped: {},
      }],
      totalDevices: ids.length,
      capped: false,
    });
    const runResult = (queued: number) => ({ runs: [{ runId: 'run-2', orgId: 'org-1', queued, skipped: 0, failed: 0 }], dropped: 0 });
    const tick = (n: number) =>
      fireEvent.click(within(screen.getByTestId(`${LIST}-table`)).getByTestId(`${LIST}-table-select-agent:${uuid(n)}`));

    it('draws the Removal column with the state of each device', async () => {
      serveDeviceList(listFetch, () => ({ rows: [withRemoval(1, 'failed', 'Access is denied.'), withRemoval(2, null)], total: 2 }));
      render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
      await screen.findAllByText('host-1');
      expect(screen.getByRole('columnheader', { name: /removal/i })).toBeInTheDocument();
      expect(screen.getAllByText('Access was denied on the device').length).toBeGreaterThan(0);
    });

    it('software-remove appears on row and bulk surfaces only with devices.execute', async () => {
      serveDeviceList(listFetch, () => ({ rows: [withRemoval(1, null), withRemoval(2, null)], total: 2 }));
      const { unmount } = render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
      await screen.findAllByText('host-1');
      fireEvent.click(screen.getAllByTestId(`${LIST}-menu-agent:${uuid(1)}`)[0]!);
      expect(await screen.findByTestId(`${LIST}-action-software-remove-agent:${uuid(1)}`)).toHaveTextContent('Remove from devices');
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
      tick(2);
      expect(await screen.findByTestId(`${LIST}-bulk-action-software-remove`)).toBeInTheDocument();
      unmount();

      canMock.mockImplementation((resource, action) => !(resource === 'devices' && action === 'execute'));
      // The list reads the grants from the signed-in user.
      useAuthStore.setState({
        user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'write' }] },
      } as never);
      render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
      await screen.findAllByText('host-1');
      // Deploy software needs devices.execute too, so a row offers no action and draws no menu.
      expect(screen.queryAllByTestId(`${LIST}-menu-agent:${uuid(1)}`)).toHaveLength(0);
      expect(screen.queryByTestId(`${LIST}-action-software-remove-agent:${uuid(1)}`)).toBeNull();
      tick(2);
      expect(screen.queryByTestId(`${LIST}-bulk-action-software-remove`)).toBeNull();
    });

    it('offers no Remove from devices for a protected application (#14796)', async () => {
      serveDeviceList(
        listFetch,
        () => ({ rows: [withRemoval(1, null), withRemoval(2, null)], total: 2 }),
        (url) => (url === '/software-inventory/removals/summary'
          ? json({ data: { 'breeze agent\u0001lanternops': { activeRunIds: [], counts: {}, stoppedCounts: {}, finishedCounts: {}, automatic: {}, keepRemoving: false, recentFailures: 0, refusal: 'protected' } } })
          : undefined),
      );
      render(<ApplicationDevicesDrawer softwareName="Breeze Agent" vendor="LanternOps" onClose={() => {}} />);
      await screen.findAllByText('host-1');
      tick(2);
      expect(await screen.findByTestId(`${LIST}-bulk-action-deploy-software`)).toBeInTheDocument();
      await waitFor(() => expect(screen.queryByTestId(`${LIST}-bulk-action-software-remove`)).toBeNull());
    });

    it('the body has the header\'s side gutter and scrolls inside the drawer (#14796)', async () => {
      serveDeviceList(listFetch, () => ({ rows: [withRemoval(1, null)], total: 1 }));
      render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
      const body = screen.getByTestId('software-app-devices-body');
      expect(body).toHaveClass('px-5', 'min-h-0', 'flex-1', 'overflow-y-auto');
      expect(within(body).getByTestId(LIST)).toBeInTheDocument();
    });

    it('all matching resolves through /devices/query/targets with action software-remove', async () => {
      const ids = [uuid(1), uuid(2), uuid(250)];
      const server = serveDeviceList(
        listFetch,
        () => ({ rows: [withRemoval(1, null), withRemoval(2, null)], total: 300 }),
        (url, body) => {
          const b = body as { countOnly?: boolean; actions?: string[] };
          if (url === '/devices/query/targets' && b.countOnly) {
            return json({ counts: Object.fromEntries((b.actions ?? []).map((a) => [a, { eligible: 300, overCap: false, blockReason: null }])) });
          }
          if (url === '/devices/query/targets') {
            return json({ eligibleIds: ids, eligibleCount: 3, maxTargets: 500, overCap: false, blockReason: null, skipped: {}, deviceReportedFields: [] });
          }
          if (url === '/software-inventory/remove/preview') return json(removalPreview([...ids, uuid(251)]));
          if (url === '/software-inventory/remove') return json(runResult(3));
          return undefined;
        },
      );
      render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
      await screen.findAllByText('host-1');
      fireEvent.click(await screen.findByTestId(`${LIST}-table-select-page`));
      fireEvent.click(await screen.findByTestId(`${LIST}-select-all-matching`));
      const remove = await screen.findByTestId(`${LIST}-bulk-action-software-remove`);
      await waitFor(() => expect(remove).not.toHaveAttribute('aria-disabled'));
      fireEvent.click(remove);
      fireEvent.click(await screen.findByTestId(`${LIST}-matching-confirm-button`));
      const resolve = server.calls.find((c) => c.url === '/devices/query/targets' && !(c.body as { countOnly?: boolean }).countOnly);
      expect((resolve?.body as { action: string }).action).toBe('software-remove');

      await screen.findByTestId('software-removal-preview');
      expect(screen.getByTestId('software-removal-dialog').textContent).toMatch(/from 3 devices/);
      fireEvent.click(screen.getByTestId('software-removal-confirm'));
      await waitFor(() => expect(server.calls.some((c) => c.url === '/software-inventory/remove')).toBe(true));
      expect((server.calls.find((c) => c.url === '/software-inventory/remove')!.body as { deviceIds: string[] }).deviceIds).toEqual(ids);
    });

    it('filtering on failed then Remove retries those devices', async () => {
      const failed = { operator: 'AND' as const, conditions: [{ field: 'softwareRemoval.status', operator: 'equals' as const, value: 'failed' }] };
      window.history.replaceState(null, '', `/software#inventory&app=Chrome&devices.filters=${encodeListFilter(failed)}`);
      const server = serveDeviceList(
        listFetch,
        () => ({ rows: [withRemoval(1, 'failed', 'exit status 1'), withRemoval(2, 'failed', 'exit status 1')], total: 2 }),
        (url) => {
          if (url === '/software-inventory/remove/preview') return json(removalPreview([uuid(1), uuid(2), uuid(3)]));
          if (url === '/software-inventory/remove') return json(runResult(2));
          return undefined;
        },
      );
      render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
      await screen.findAllByText('host-1');
      expect(JSON.stringify(server.queries[0]!.filter)).toContain('"softwareRemoval.status"');
      tick(1);
      tick(2);
      fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-software-remove`));
      await screen.findByTestId('software-removal-preview');
      fireEvent.click(screen.getByTestId('software-removal-confirm'));
      await waitFor(() => expect(server.calls.some((c) => c.url === '/software-inventory/remove')).toBe(true));
      const posted = server.calls.find((c) => c.url === '/software-inventory/remove')!.body as { name: string; vendor: string; deviceIds: string[] };
      expect(posted).toEqual({ name: 'Chrome', vendor: 'Google LLC', deviceIds: [uuid(1), uuid(2)] });
      // The list is read again so the Removal column shows the new run.
      await waitFor(() => expect(server.queries.length).toBeGreaterThan(1));
    });

    it('Stop removal shows while a run has queued targets and calls /removals/stop', async () => {
      const key = 'chrome\u0001google llc';
      let counts: Record<string, number> = { queued: 2, running: 1 };
      const server = serveDeviceList(
        listFetch,
        () => ({ rows: [withRemoval(1, 'queued')], total: 1 }),
        (url) => {
          if (url === '/software-inventory/removals/summary') {
            return json({ data: { [key]: { activeRunIds: ['run-1'], counts, keepRemoving: false, recentFailures: 0 } } });
          }
          if (url === '/software-inventory/removals/stop') return json({ runs: [{ runId: 'run-1', cancelled: 2, stopped: true }] });
          return undefined;
        },
      );
      render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
      fireEvent.click(await screen.findByTestId('software-removal-stop'));
      // What the summary says once the stop cancelled the queued uninstalls.
      counts = { running: 1 };
      fireEvent.click(await screen.findByTestId('software-removal-stop-confirm'));
      await waitFor(() => expect(server.calls.some((c) => c.url === '/software-inventory/removals/stop')).toBe(true));
      expect(server.calls.find((c) => c.url === '/software-inventory/removals/stop')!.body).toEqual({ runIds: ['run-1'] });
      const summaryCall = server.calls.find((c) => c.url === '/software-inventory/removals/summary')!;
      expect(summaryCall.body).toEqual({ titles: [{ name: 'Chrome', vendor: 'Google LLC' }] });
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Removal stopped: 2 uninstalls cancelled.' })));

      // Nothing waits to be delivered any more: no Stop.
      await waitFor(() => expect(screen.queryByTestId('software-removal-stop')).toBeNull());
    });

    it('offers Refresh when the removal progress moved, and reads the list again on it', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        let counts: Record<string, number> = { queued: 2 };
        const server = serveDeviceList(
          listFetch,
          () => ({ rows: [withRemoval(1, 'queued')], total: 1 }),
          (url) => (url === '/software-inventory/removals/summary'
            ? json({ data: { 'chrome\u0001google llc': { activeRunIds: ['run-1'], counts, keepRemoving: false, recentFailures: 0 } } })
            : undefined),
        );
        render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
        await screen.findByTestId('software-removal-stop');
        expect(screen.queryByTestId('software-removal-refresh')).toBeNull();
        const reads = server.queries.length;
        counts = { queued: 1, uninstalled: 1 };
        await vi.advanceTimersByTimeAsync(15_000);
        fireEvent.click(await screen.findByTestId('software-removal-refresh'));
        await waitFor(() => expect(server.queries.length).toBeGreaterThan(reads));
        await waitFor(() => expect(screen.queryByTestId('software-removal-refresh')).toBeNull());
      } finally {
        vi.useRealTimers();
      }
    });

    it('on one site, the progress, the preview and the removal name the site; the preview gets the ticked devices (#14786, #14757)', async () => {
      const site = '33333333-3333-4333-8333-333333333333';
      const server = serveDeviceList(
        listFetch,
        () => ({ rows: [withRemoval(1, null), withRemoval(2, null)], total: 2 }),
        (url) => {
          if (url === '/software-inventory/removals/summary') return json({ data: {} });
          if (url === '/software-inventory/remove/preview') return json(removalPreview([uuid(1), uuid(2)]));
          if (url === '/software-inventory/remove') return json(runResult(2));
          return undefined;
        },
      );
      render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" siteId={site} onClose={() => {}} />);
      await screen.findAllByText('host-1');
      await waitFor(() => expect(server.calls.some((c) => c.url === '/software-inventory/removals/summary')).toBe(true));
      expect(server.calls.find((c) => c.url === '/software-inventory/removals/summary')!.body)
        .toEqual({ siteId: site, titles: [{ name: 'Chrome', vendor: 'Google LLC' }] });
      tick(1);
      tick(2);
      fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-software-remove`));
      await screen.findByTestId('software-removal-preview');
      expect(server.calls.find((c) => c.url === '/software-inventory/remove/preview')!.body)
        .toEqual({ name: 'Chrome', vendor: 'Google LLC', siteId: site, deviceIds: [uuid(1), uuid(2)] });
      fireEvent.click(screen.getByTestId('software-removal-confirm'));
      await waitFor(() => expect(server.calls.some((c) => c.url === '/software-inventory/remove')).toBe(true));
      expect(server.calls.find((c) => c.url === '/software-inventory/remove')!.body)
        .toEqual({ name: 'Chrome', vendor: 'Google LLC', siteId: site, deviceIds: [uuid(1), uuid(2)] });
    });

    it('a refused read for another site never shows the last site\'s progress or Stop (#14786)', async () => {
      const siteA = '33333333-3333-4333-8333-333333333333';
      const siteB = '44444444-4444-4444-8444-444444444444';
      const key = 'chrome\u0001google llc';
      serveDeviceList(
        listFetch,
        () => ({ rows: [withRemoval(1, 'queued')], total: 1 }),
        (url, body) => {
          if (url !== '/software-inventory/removals/summary') return undefined;
          if ((body as { siteId?: string }).siteId === siteB) return json({ error: 'Access to this site denied', code: 'SOFTWARE_REMOVAL_SITE_DENIED' }, 403);
          return json({ data: { [key]: { activeRunIds: ['run-1'], counts: { queued: 2 }, keepRemoving: false, recentFailures: 0 } } });
        },
      );
      const { rerender } = render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" siteId={siteA} onClose={() => {}} />);
      await screen.findByTestId('software-removal-stop');
      rerender(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" siteId={siteB} onClose={() => {}} />);
      await screen.findByTestId('software-removal-summary-failed');
      expect(screen.queryByTestId('software-removal-stop')).toBeNull();
      expect(screen.queryByTestId('software-removal-refresh')).toBeNull();
    });

    it.each([
      ['a stopped removal\'s devices settle', { stoppedCounts: { uninstalled: 2 } }, { stoppedCounts: { uninstalled: 1 } }],
      ['a finished removal\'s devices settle', { finishedCounts: { uninstalled: 2 } }, { finishedCounts: { uninstalled: 1 } }],
      ['an automatic uninstall no longer waits for a window', { automatic: { waiting: 1 } }, { automatic: { running: 1 } }],
      ['an automatic uninstall moves', { automatic: { queued: 1 } }, { automatic: { failed: 1 } }],
    ])('offers Refresh when %s, with no removal running (#14796)', async (_what, before, after) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        let answer: Record<string, unknown> = before;
        serveDeviceList(
          listFetch,
          () => ({ rows: [withRemoval(1, null)], total: 1 }),
          (url) => (url === '/software-inventory/removals/summary'
            ? json({ data: { 'chrome\u0001google llc': { activeRunIds: [], counts: {}, stoppedCounts: {}, finishedCounts: {}, automatic: {}, keepRemoving: false, recentFailures: 0, refusal: null, ...answer } } })
            : undefined),
        );
        render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
        await screen.findAllByText('host-1');
        await vi.advanceTimersByTimeAsync(100);
        expect(screen.queryByTestId('software-removal-refresh')).toBeNull();
        answer = after;
        await vi.advanceTimersByTimeAsync(15_000);
        expect(await screen.findByTestId('software-removal-refresh')).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it('tells the removal dialog that keep removing is already on (#14796)', async () => {
      const orgId = uuid(77);
      useOrgStore.setState({ currentOrgId: orgId } as never);
      const preview = removalPreview([uuid(1)]);
      const withCoverage = { ...preview, orgs: [{ ...preview.orgs[0]!, orgId, keepRemovingCoverage: { governedByDefaultBlocklist: 1, otherPolicies: [], autoUninstallAlreadyOn: false } }] };
      serveDeviceList(
        listFetch,
        () => ({ rows: [withRemoval(1, null)], total: 1 }),
        (url) => {
          if (url === '/software-inventory/remove/preview') return json(withCoverage);
          if (url !== '/software-inventory/removals/summary') return undefined;
          return json({ data: { 'chrome\u0001google llc': { activeRunIds: [], counts: {}, stoppedCounts: {}, finishedCounts: {}, automatic: {}, keepRemoving: true, recentFailures: 0, refusal: null } } });
        },
      );
      try {
        render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
        await screen.findAllByText('host-1');
        tick(1);
        fireEvent.click(await screen.findByTestId(`${LIST}-bulk-action-software-remove`));
        expect(await screen.findByTestId('software-removal-keep-on')).toHaveTextContent('Keep removing: on');
      } finally {
        useOrgStore.setState({ currentOrgId: null } as never);
      }
    });

    it('the row action removes from that device only', async () => {
      const server = serveDeviceList(
        listFetch,
        () => ({ rows: [withRemoval(1, null), withRemoval(2, null)], total: 2 }),
        (url) => {
          if (url === '/software-inventory/remove/preview') return json(removalPreview([uuid(1), uuid(2)]));
          if (url === '/software-inventory/remove') return json(runResult(1));
          return undefined;
        },
      );
      render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
      await screen.findAllByText('host-1');
      tick(2);
      fireEvent.click(screen.getAllByTestId(`${LIST}-menu-agent:${uuid(1)}`)[0]!);
      fireEvent.click(await screen.findByTestId(`${LIST}-action-software-remove-agent:${uuid(1)}`));
      await screen.findByTestId('software-removal-preview');
      fireEvent.click(screen.getByTestId('software-removal-confirm'));
      await waitFor(() => expect(server.calls.some((c) => c.url === '/software-inventory/remove')).toBe(true));
      expect((server.calls.find((c) => c.url === '/software-inventory/remove')!.body as { deviceIds: string[] }).deviceIds).toEqual([uuid(1)]);
    });

    it('says when the removal progress could not be read, and reads it again on Retry', async () => {
      let ok = false;
      serveDeviceList(
        listFetch,
        () => ({ rows: [withRemoval(1, 'queued')], total: 1 }),
        (url) => {
          if (url !== '/software-inventory/removals/summary') return undefined;
          return ok
            ? json({ data: { 'chrome\u0001google llc': { activeRunIds: ['run-1'], counts: { queued: 1 }, keepRemoving: false, recentFailures: 0 } } })
            : json({ error: 'boom' }, 500);
        },
      );
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
        expect(await screen.findByTestId('software-removal-summary-failed')).toHaveTextContent('Could not read the removal progress');
        ok = true;
        fireEvent.click(screen.getByTestId('software-removal-summary-retry'));
        expect(await screen.findByTestId('software-removal-stop')).toBeInTheDocument();
        expect(screen.queryByTestId('software-removal-summary-failed')).toBeNull();
      } finally {
        warn.mockRestore();
      }
    });

    it('after Refresh, the next move of the progress offers Refresh again', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        let counts: Record<string, number> = { queued: 2 };
        serveDeviceList(
          listFetch,
          () => ({ rows: [withRemoval(1, 'queued')], total: 1 }),
          (url) => (url === '/software-inventory/removals/summary'
            ? json({ data: { 'chrome\u0001google llc': { activeRunIds: ['run-1'], counts, keepRemoving: false, recentFailures: 0 } } })
            : undefined),
        );
        render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
        await screen.findByTestId('software-removal-stop');
        counts = { queued: 1, uninstalled: 1 };
        await vi.advanceTimersByTimeAsync(15_000);
        fireEvent.click(await screen.findByTestId('software-removal-refresh'));
        await waitFor(() => expect(screen.queryByTestId('software-removal-refresh')).toBeNull());
        // The read after Refresh answers the same counts; the next change must still be offered.
        await vi.advanceTimersByTimeAsync(100);
        counts = { uninstalled: 2, running: 0, queued: 0 };
        await vi.advanceTimersByTimeAsync(15_000);
        expect(await screen.findByTestId('software-removal-refresh')).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it('offers no Stop without devices.execute', async () => {
      canMock.mockImplementation((resource, action) => !(resource === 'devices' && action === 'execute'));
      serveDeviceList(
        listFetch,
        () => ({ rows: [withRemoval(1, 'queued')], total: 1 }),
        (url) => (url === '/software-inventory/removals/summary'
          ? json({ data: { 'chrome\u0001google llc': { activeRunIds: ['run-1'], counts: { queued: 2 }, keepRemoving: false, recentFailures: 0 } } })
          : undefined),
      );
      render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
      await screen.findAllByText('host-1');
      await new Promise((r) => setTimeout(r, 20));
      expect(screen.queryByTestId('software-removal-stop')).toBeNull();
    });
  });
});
