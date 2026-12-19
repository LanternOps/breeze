import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { json, serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { navigateTo } from '@/lib/navigation';
import { HANDOFF_STORAGE_PREFIX } from '@/lib/selectionHandoff';
import { decodeListFilter } from '../shared/list/useListHashState';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));

const listFetch = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: listFetch,
}));

import ApplicationDevicesDrawer from './ApplicationDevicesDrawer';

const withSoftware = (n: number, versions: string[]) =>
  summary(n, { projections: { software: { installed: true, versions, lastSeen: '2026-12-01T10:00:00.000Z' } } });

describe('ApplicationDevicesDrawer', () => {
  beforeEach(() => {
    listFetch.mockReset();
    window.localStorage.clear();
    window.history.replaceState(null, '', '/software#inventory');
    useAuthStore.setState({
      user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
    } as never);
  });

  it('asks for the software projection and the installed preset, and draws a Version column', async () => {
    const server = serveDeviceList(listFetch, () => ({
      rows: [withSoftware(1, ['124.0.1', '123.0.9'])],
      total: 1,
    }));
    render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
    expect((await screen.findAllByText('host-1')).length).toBeGreaterThan(0);
    const query = server.queries[0];
    expect(query.include).toEqual([{ name: 'software', args: { name: 'Chrome', vendor: 'Google LLC' } }]);
    expect(query.filter).toEqual({
      operator: 'AND',
      conditions: [{ field: 'software.app.installed', operator: 'equals', value: true }],
    });
    expect(screen.getByRole('columnheader', { name: /version/i })).toBeInTheDocument();
    expect(screen.getAllByText('124.0.1, 123.0.9').length).toBeGreaterThan(0);
    expect(screen.getByTestId('software-app-devices-list')).toBeInTheDocument();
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
    expect(server.queries[0].include).toEqual([{ name: 'software', args: { name: 'Tool', vendor: '' } }]);
  });

  it('shows the error state with Retry, not the empty state, when the request fails', async () => {
    let fail = true;
    serveDeviceList(listFetch, () => (fail ? json({ error: 'boom' }, 500) : { rows: [withSoftware(2, ['1.0'])], total: 1 }));
    render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
    const retry = await screen.findByRole('button', { name: /retry|try again/i });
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
    expect(selection.query.include).toEqual([{ name: 'software', args: { name: 'Chrome', vendor: 'Google LLC' } }]);
    expect(selection.query.filter.conditions[0].field).toBe('software.app.installed');
  });

  it('sorting by Version sends the projection sort key', async () => {
    const server = serveDeviceList(listFetch, () => ({ rows: [withSoftware(1, ['1.0'])], total: 1 }));
    render(<ApplicationDevicesDrawer softwareName="Chrome" vendor="Google LLC" onClose={() => {}} />);
    await screen.findAllByText('host-1');
    fireEvent.click(within(screen.getByRole('columnheader', { name: /version/i })).getByRole('button'));
    await waitFor(() => expect(server.queries.at(-1)?.sort).toEqual({ key: 'software.app.version', dir: 'asc' }));
    expect(server.queries.at(-1)?.include).toEqual([{ name: 'software', args: { name: 'Chrome', vendor: 'Google LLC' } }]);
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
});
