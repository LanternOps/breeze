import type { ReactElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceSummary } from '@breeze/shared';

import '@/lib/i18n';
import { json, serveDeviceList, summary, uuid } from './list/deviceListTestKit';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { exitMaintenanceMode } from '@/services/deviceActions';

// A device in a report, a check, a monitor or a finding has the same actions as
// in the Devices list: the real lists, each on the page part that draws it.

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('@/services/deviceActions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/deviceActions')>()),
  exitMaintenanceMode: vi.fn(),
}));

import CisCheckDevices from '../cisHardening/CisCheckDevices';
import { FindingMembersList } from '../fleet/FindingMembersList';
import MonitorActivityTab from '../monitoring/MonitorActivityTab';
import PartnerDevices from '../partner/PartnerDevices';
import { FleetPostureDrillDown } from './FleetPostureDrillDown';
import { FleetPostureScanList } from './FleetPostureScanList';

const fetchMock = vi.mocked(fetchWithAuth);
const ORG = 'aaaaaaaa-0000-4000-8000-000000000001';
const SITE = 'site-1';
const row = `agent:${uuid(1)}`;

/** What the server knows about the device; an action of a test changes it. */
let device: Pick<DeviceSummary, 'status'> & { maintenanceUntil: string | null; os: string };

const option = () => ({
  id: uuid(1), hostname: 'host-1', displayName: null, osType: device.os, status: device.status,
  maintenanceUntil: device.maintenanceUntil, siteId: SITE, siteName: 'Main',
});
const cisCheck = {
  id: '1.1', title: 'Password length', severity: 'high' as const,
  entries: [{
    result: { id: 'r1', orgId: ORG, score: 40, checkedAt: '2026-10-01T00:00:00.000Z', findings: [] },
    baseline: { id: 'b1', name: 'Servers L1' },
    device: { id: uuid(1), hostname: 'host-1', displayName: null, status: 'online', osType: 'windows' },
  }],
};
const cisBaseline = { id: 'b1', orgId: ORG, partnerId: null, name: 'Servers L1', osType: 'windows', level: 'l1' };
const monitorState = {
  deviceId: uuid(1), deviceName: 'host-1', orgId: ORG, siteId: SITE, enabled: true, sourcePolicyId: null, lastState: 'breach', openSince: null,
  episodesInWindow: 2, escalatedAt: null, escalationAlertId: null, responsesPaused: false,
};

interface ReportList {
  name: string;
  list: string;
  element: () => ReactElement;
  /** What the list says beside the name. */
  beside: string | RegExp;
}
const LISTS: ReportList[] = [
  {
    name: 'Posture, a product', list: 'posture-drilldown-list', beside: '12.4.1',
    element: () => <FleetPostureDrillDown category="rmm" product="Datto RMM" status="active" orgId={ORG} />,
  },
  {
    name: 'Posture, stale scans', list: 'posture-scan-list', beside: /2026/,
    element: () => <FleetPostureScanList set="stale" category="rmm" stalenessDays={7} orgId={null} />,
  },
  {
    name: 'a failed CIS check', list: 'cis-check-devices', beside: 'Pending approval',
    element: () => <CisCheckDevices baseline={cisBaseline as never} check={cisCheck as never} refreshKey={0} onRequest={vi.fn()} />,
  },
  { name: 'a monitor', list: 'monitor-devices-list', beside: 'Breach', element: () => <MonitorActivityTab monitorId="m1" /> },
  {
    name: 'Partner', list: 'partner-devices-list', beside: '71/100',
    element: () => <PartnerDevices organizations={[{ id: ORG, name: 'Alpha Org', deviceScores: [{ id: uuid(1), securityScore: 71 }] }] as never} />,
  },
  {
    name: 'a fleet finding', list: 'finding-members-list', beside: 'Device reliability',
    element: () => <FindingMembersList findingId="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" orgId={ORG} />,
  },
];

const serve = () => serveDeviceList(fetchMock, () => ({
  rows: [summary(1, {
    orgId: ORG, orgName: 'Alpha Org', status: device.status, os: device.os as never, maintenanceUntil: device.maintenanceUntil, agentVersion: '0.200.0',
    projections: {
      managementPosture: { detected: true, status: 'active', version: '12.4.1', scannedAt: '2026-12-01T09:30:00.000Z' },
      fleetFinding: { member: true, sourceKind: 'device_reliability', firstSeenAt: '2026-12-01T10:00:00.000Z', lastSeenAt: '2026-12-10T08:00:00.000Z' },
    },
  })],
  total: 1,
}), (url) => {
  if (url.startsWith('/devices/options')) return json({ data: [option()], page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '' } });
  if (url === '/monitor-definitions/m1/devices') return json({ data: [monitorState], hasMore: false });
  if (url.startsWith('/cis/remediations')) {
    return json({ data: [{ id: 'a1', deviceId: uuid(1), baselineId: 'b1', checkId: '1.1', status: 'pending_approval' }], pagination: { total: 1 } });
  }
  return json({ data: [] });
});

const grant = (...permissions: string[]) => useAuthStore.setState({
  user: {
    id: 'u1', email: 'u@example.test', name: 'U',
    permissions: permissions.map((p) => ({ resource: p.split(':')[0], action: p.split(':')[1] })),
  },
  preferencesUnread: false,
} as never);

/** The ids of the actions that the row offers, on it and in its menu. */
async function rowActions(list: string): Promise<string[]> {
  const table = within(await screen.findByTestId(`${list}-table`));
  const trigger = table.queryByTestId(`${list}-menu-${row}`);
  if (trigger && trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger);
  return ['action', 'inline'].flatMap((place) =>
    [...document.querySelectorAll<HTMLElement>(`[data-testid^="${list}-${place}-"][data-testid$="-${row}"]`)]
      .map((el) => el.dataset.testid!.slice(`${list}-${place}-`.length, -(row.length + 1))));
}

beforeEach(() => {
  cleanup();
  fetchMock.mockReset();
  vi.mocked(exitMaintenanceMode).mockReset();
  window.history.replaceState(null, '', '/devices/posture');
  window.localStorage.clear();
  device = { status: 'online', maintenanceUntil: null, os: 'windows' };
  grant('*:*');
  useOrgStore.setState({
    currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [{ id: ORG, name: 'Alpha Org' }],
  } as never);
});

describe.each(LISTS)('the devices of $name', ({ list, element, beside }) => {
  it('offer Connect, Reboot and Maintenance to a person with every permission, beside what the list shows', async () => {
    serve();
    render(element());
    await waitFor(async () => {
      expect(await rowActions(list)).toEqual(expect.arrayContaining(['connect', 'reboot', 'maintenance-on', 'run-script', 'lock']));
    });
    expect(screen.getByTestId(`${list}-action-lock-${row}`)).not.toHaveAttribute('aria-disabled', 'true');
    expect(within(screen.getByTestId(`${list}-table`)).getAllByText(beside).length).toBeGreaterThan(0);
  });

  it('offer none of them to a person who may only read', async () => {
    grant('devices:read', 'alerts:read', 'organizations:read', 'sites:read');
    serve();
    render(element());
    const offered = await rowActions(list);
    for (const id of ['connect', 'connect-with', 'reboot', 'shutdown', 'maintenance-on', 'run-script', 'deploy-software', 'lock']) {
      expect(offered, id).not.toContain(id);
    }
  });

  it('show the new state after an action in the row', async () => {
    device = { ...device, status: 'maintenance', maintenanceUntil: '2099-01-01T00:00:00.000Z' };
    vi.mocked(exitMaintenanceMode).mockImplementation(async () => {
      device = { ...device, status: 'online', maintenanceUntil: null };
      return {} as never;
    });
    serve();
    render(element());
    await waitFor(async () => expect(await rowActions(list)).toContain('maintenance-off'));
    fireEvent.click(screen.getByTestId(`${list}-action-maintenance-off-${row}`));
    fireEvent.click(await screen.findByTestId('confirm-device-action'));
    await waitFor(() => expect(exitMaintenanceMode).toHaveBeenCalledWith(uuid(1)));
    await waitFor(async () => expect(await rowActions(list)).toContain('maintenance-on'));
    expect(within(screen.getByTestId(`${list}-table`)).getAllByText(beside).length).toBeGreaterThan(0);
  });
});

describe('the request of a failed CIS check', () => {
  it('keeps its place beside the menu of the row, and is offered for the ticked rows', async () => {
    const { list, element } = LISTS.find((one) => one.list === 'cis-check-devices')!;
    serve();
    render(element());
    const table = within(await screen.findByTestId(`${list}-table`));
    expect(table.getByRole('button', { name: 'Request remediation' })).toBeInTheDocument();
    fireEvent.click(table.getByTestId(`${list}-table-select-${row}`));
    fireEvent.click(await screen.findByTestId(`${list}-bulk-more`));
    expect(await screen.findByTestId(`${list}-bulk-action-cis-remediation-request`)).toHaveTextContent('Request remediation');
  });

  it('a device that was removed from here no longer offers what a removed one cannot do', async () => {
    const { list, element } = LISTS.find((one) => one.list === 'cis-check-devices')!;
    device = { ...device, status: 'maintenance', maintenanceUntil: '2099-01-01T00:00:00.000Z' };
    let gone = false;
    vi.mocked(exitMaintenanceMode).mockImplementation(async () => { gone = true; return {} as never; });
    serve();
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => (gone && String(url).startsWith('/devices/options')
      ? json({ data: [], page: { nextCursor: null, returned: 0, total: 0, hasMore: false, observedAt: '' } })
      : answer(url, init)));
    render(element());
    await waitFor(async () => expect(await rowActions(list)).toContain('maintenance-off'));
    fireEvent.click(screen.getByTestId(`${list}-action-maintenance-off-${row}`));
    fireEvent.click(await screen.findByTestId('confirm-device-action'));
    await waitFor(() => expect(screen.getByTestId(`${list}-table`)).toHaveTextContent('Removed'));
    expect(await rowActions(list)).not.toContain('lock');
  });
});

describe('when the state of the devices cannot be read', () => {
  const withoutFacts = () => {
    serve();
    const answer = fetchMock.getMockImplementation()!;
    let failing = true;
    fetchMock.mockImplementation(async (url, init) => (failing && String(url).startsWith('/devices/options') ? json({}, 500) : answer(url, init)));
    return () => { failing = false; };
  };

  it('a failed CIS check says so, still offers Connect and Run script, and Retry brings the others', async () => {
    const { list, element } = LISTS.find((one) => one.list === 'cis-check-devices')!;
    const recover = withoutFacts();
    render(element());
    expect(await screen.findByTestId('cis-check-devices-facts-failed')).toBeInTheDocument();
    const offered = await rowActions(list);
    expect(offered).toEqual(expect.arrayContaining(['connect', 'run-script']));
    expect(offered).not.toContain('reboot');
    recover();
    fireEvent.click(screen.getByTestId('cis-check-devices-facts-retry'));
    await waitFor(async () => expect(await rowActions(list)).toContain('reboot'));
    expect(screen.queryByTestId('cis-check-devices-facts-failed')).toBeNull();
  });
});

describe.each(LISTS.filter(({ list }) => list === 'cis-check-devices' || list === 'monitor-devices-list'))(
  'when the devices of $name cannot be read again after an action',
  ({ list, element }) => {
    it('says so and keeps the list with every action', async () => {
      device = { ...device, status: 'maintenance', maintenanceUntil: '2099-01-01T00:00:00.000Z' };
      let failing = false;
      vi.mocked(exitMaintenanceMode).mockImplementation(async () => { failing = true; return {} as never; });
      serve();
      const answer = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url, init) => (failing && String(url).startsWith('/devices/options') ? json({}, 500) : answer(url, init)));
      render(element());
      await waitFor(async () => expect(await rowActions(list)).toContain('maintenance-off'));
      fireEvent.click(screen.getByTestId(`${list}-action-maintenance-off-${row}`));
      fireEvent.click(await screen.findByTestId('confirm-device-action'));
      expect(await screen.findByText(/This could not be refreshed/)).toBeInTheDocument();
      expect(await rowActions(list)).toContain('reboot');
    });
  },
);

describe('the devices of a monitor of one organization', () => {
  it.each([
    ['its own', ORG, true],
    ['another', 'bbbbbbbb-0000-4000-8000-000000000001', false],
  ])('with %s organization in the header: a deployment, which runs there, is offered only for its own', async (_name, currentOrgId, offered) => {
    useOrgStore.setState({ currentOrgId, allOrgs: false } as never);
    serve();
    render(<MonitorActivityTab monitorId="m1" orgId={ORG} />);
    await waitFor(async () => expect(await rowActions('monitor-devices-list')).toContain('reboot'));
    expect((await rowActions('monitor-devices-list')).includes('deploy-software')).toBe(offered);
  });
});
