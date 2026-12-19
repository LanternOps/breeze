import '@/lib/i18n';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PinnedDeviceListProps } from '@/components/devices/DevicesPage';
import SiteDevicesTab from './SiteDevicesTab';

const SITE_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ORG_ID = '11111111-2222-4333-8444-555566667777';
const site = { id: SITE_ID, orgId: ORG_ID, name: 'Main Office', timezone: 'UTC' };

const pinned = vi.hoisted(() => ({ props: null as null | PinnedDeviceListProps }));
vi.mock('@/components/devices/DevicesPage', () => ({
  PinnedDeviceList: (props: PinnedDeviceListProps) => {
    pinned.props = props;
    return <div data-testid="pinned-list-stub">{props.list.emptyState}</div>;
  },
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
});
