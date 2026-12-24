import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PinnedDeviceListProps } from '@/components/devices/DevicesPage';
import {
  LINKED_PROFILE_COLLAPSE_STORAGE_KEY,
  readLinkedProfileCollapsePreference,
  writeLinkedProfileCollapsePreference,
} from '@/lib/appearance';
import { useAuthStore } from '@/stores/auth';
import SiteDevicesTab from './SiteDevicesTab';

const SITE_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ORG_ID = '11111111-2222-4333-8444-555566667777';
const site = { id: SITE_ID, orgId: ORG_ID, name: 'Main Office', timezone: 'UTC' };

// `real` mounts the actual pinned list instead of the stub (the linked-profiles menu tests).
const pinned = vi.hoisted(() => ({ props: null as null | PinnedDeviceListProps, real: false }));
vi.mock('@/components/devices/DevicesPage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/devices/DevicesPage')>();
  return {
    PinnedDeviceList: (props: PinnedDeviceListProps) => {
      pinned.props = props;
      if (pinned.real) return <actual.PinnedDeviceList {...props} />;
      return <div data-testid="pinned-list-stub">{props.list.emptyState}</div>;
    },
  };
});

const listFetch = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: listFetch,
}));

const granted = vi.hoisted(() => new Set<string>());
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => granted.has(`${r}:${a}`) }),
}));

const switchMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/orgSwitch', () => ({ applyOrgSwitch: switchMock }));
const navigateMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', () => ({ navigateTo: navigateMock }));

import { useOrgStore } from '@/stores/orgStore';

describe('SiteDevicesTab (#14516)', () => {
  beforeEach(() => {
    pinned.props = null;
    pinned.real = false;
    granted.clear();
    switchMock.mockReset();
    navigateMock.mockReset();
    useOrgStore.setState({
      currentOrgId: null,
      organizations: [{ id: ORG_ID, name: 'Acme' }],
    } as never);
  });

  it('mounts PinnedDeviceList with orgId = site.orgId and hashPrefix devices', () => {
    render(<SiteDevicesTab site={site} />);
    expect(screen.getByTestId('pinned-list-stub')).toBeInTheDocument();
    expect(pinned.props?.orgId).toBe(ORG_ID);
    expect(pinned.props?.orgName).toBe('Acme');
    expect(pinned.props?.list.hashPrefix).toBe('devices');
  });

  it('passes a siteId-equals preset labelled Site: <name>', () => {
    render(<SiteDevicesTab site={site} />);
    expect(pinned.props?.list.preset?.filter.conditions).toEqual([
      { field: 'siteId', operator: 'equals', value: SITE_ID },
    ]);
    expect(pinned.props?.list.preset?.label).toBe('Site: Main Office');
    // The fleet page works in the header's organization, so no "Open in Devices" link.
    expect(pinned.props?.list.preset?.openInDevicesFilter).toBeNull();
  });

  it('opens on all device classes, matching the Overview tile (#14565)', () => {
    render(<SiteDevicesTab site={site} />);
    expect(pinned.props?.list.defaultClass).toBe('all');
  });

  it('forces no class: the site filter applies to every device class', () => {
    render(<SiteDevicesTab site={site} />);
    const list = pinned.props?.list as Record<string, unknown>;
    expect(list.agentOnly).toBeUndefined();
    expect(list.include).toBeUndefined();
  });

  it('the empty state offers Add device only with organizations:write', () => {
    render(<SiteDevicesTab site={site} />);
    expect(screen.getByTestId('site-devices-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('site-devices-add')).toBeNull();
  });

  it('Add device switches to the site organization, then opens the dialog on this site', () => {
    granted.add('organizations:write');
    render(<SiteDevicesTab site={site} />);
    fireEvent.click(screen.getByTestId('site-devices-add'));
    expect(switchMock).toHaveBeenCalledWith(ORG_ID, expect.any(String), `/devices#add-device&site=${SITE_ID}`);
  });

  it('Add device goes straight to the dialog when the workspace is already on the site organization', () => {
    granted.add('organizations:write');
    useOrgStore.setState({ currentOrgId: ORG_ID } as never);
    render(<SiteDevicesTab site={site} />);
    fireEvent.click(screen.getByTestId('site-devices-add'));
    expect(switchMock).not.toHaveBeenCalled();
    expect(navigateMock).toHaveBeenCalledWith(`/devices#add-device&site=${SITE_ID}`);
  });

  it('offers no Add device for a site id that is not a uuid', () => {
    granted.add('organizations:write');
    render(<SiteDevicesTab site={{ ...site, id: 'not-a-uuid' }} />);
    expect(screen.queryByTestId('site-devices-add')).toBeNull();
  });

  // The site tab folds multi-boot profiles by "Collapse linked inactive profiles",
  // so it offers the setting in the same "More actions" menu as the Devices page (#14506).
  describe('"Collapse linked inactive profiles" (#14506)', () => {
    const ACTIVE = '00000000-0000-4000-8000-000000000001';
    const INACTIVE = '00000000-0000-4000-8000-000000000002';
    const profile = (id: string, hostname: string, status: string) => ({
      rowId: `agent:${id}`, id, class: 'agent', orgId: ORG_ID, orgName: 'Acme', siteId: SITE_ID, siteName: 'Main Office',
      hostname, displayName: null, status, os: 'windows', tags: [], linkGroupId: 'mb-group-1',
    });
    const json = (payload: unknown, ok = true) =>
      ({ ok, status: ok ? 200 : 404, statusText: ok ? 'OK' : 'Not Found', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;
    const inactiveRow = () => screen.queryByTestId(`site-devices-list-table-row-agent:${INACTIVE}`);

    beforeEach(() => {
      pinned.real = true;
      window.localStorage.clear();
      window.history.replaceState(null, '', '/');
      useAuthStore.setState({
        user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
      } as never);
      useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizationsLoaded: true } as never);
      listFetch.mockReset();
      listFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url !== '/devices/query') return json({ error: 'not found' }, false);
        const query = JSON.parse(String(init?.body));
        const rows = [profile(ACTIVE, 'mb-active', 'online'), profile(INACTIVE, 'mb-inactive', 'offline')];
        return json({
          data: rows,
          pagination: { page: 1, pageSize: query.pageSize, total: rows.length },
          appliedSort: null,
          evaluatedAt: new Date(0).toISOString(),
        });
      });
    });

    it('offers the setting in the tab\'s More actions menu; choosing it stores the setting and the list unfolds and folds again', async () => {
      writeLinkedProfileCollapsePreference('on');
      render(<SiteDevicesTab site={site} />);
      expect(await screen.findByTestId(`site-devices-list-table-row-agent:${ACTIVE}`)).toBeInTheDocument();
      expect(inactiveRow()).toBeNull();

      fireEvent.click(screen.getByTestId('devices-page-more'));
      const item = await screen.findByTestId('devices-page-collapse-linked');
      expect(item).toHaveAttribute('role', 'menuitemcheckbox');
      expect(item).toHaveTextContent('Collapse linked inactive profiles');
      expect(item).toHaveAttribute('aria-checked', 'true');
      fireEvent.click(item);
      expect(readLinkedProfileCollapsePreference()).toBe('off');
      expect(window.localStorage.getItem(LINKED_PROFILE_COLLAPSE_STORAGE_KEY)).toBe('off');
      expect(await screen.findByTestId(`site-devices-list-table-row-agent:${INACTIVE}`)).toBeInTheDocument();

      fireEvent.click(screen.getByTestId('devices-page-more'));
      const again = await screen.findByTestId('devices-page-collapse-linked');
      expect(again).toHaveAttribute('aria-checked', 'false');
      fireEvent.click(again);
      expect(readLinkedProfileCollapsePreference()).toBe('on');
      await waitFor(() => expect(inactiveRow()).toBeNull());
    });
  });
});
