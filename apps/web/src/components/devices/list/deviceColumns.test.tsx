import { render, renderHook, screen, waitFor, within } from '@testing-library/react';
import deDevices from '@/locales/de-DE/devices.json';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import {
  DEVICE_LIST_COLUMN_IDS,
  DEVICE_LIST_SORT,
  isDeviceListSortKey,
  type DeviceSummary,
  type VpnPresence,
} from '@breeze/shared';

import { i18n } from '../../../lib/i18n';
import { fetchWithAuth } from '../../../stores/auth';
import type { CustomFieldDefinition } from '../../../stores/customFieldDefinitions';
import { COLUMN_IDS, DEFAULT_VISIBLE_COLUMNS, ORG_TAB_COLUMN_PRESET } from '../columnVisibility';
import { useDeviceAttentionCounts, type AttentionLookup } from '../deviceAttentionCounts';
import {
  DEVICE_LIST_DEFAULT_COLUMNS,
  ORG_DEVICES_DEFAULT_COLUMNS,
  buildDeviceColumns,
  type DeviceColumnOptions,
} from './deviceColumns';

const session = vi.hoisted(() => ({ scope: 'partner', permissions: [{ resource: '*', action: '*' }] }));
vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (s: unknown) => unknown) =>
    select({ user: { permissions: session.permissions }, tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: session.scope }))}.x` } }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const t = i18n.getFixedT('en', 'devices');

const ID = '11111111-1111-4111-8111-111111111111';

function row(overrides: Partial<DeviceSummary> = {}): DeviceSummary {
  return {
    rowId: `agent:${ID}`,
    id: ID,
    class: 'agent',
    orgId: 'org-1',
    orgName: 'Acme',
    siteId: 'site-1',
    siteName: 'HQ',
    agentId: 'agent-1',
    hostname: 'box-1',
    displayName: null,
    status: 'online',
    os: 'linux',
    osVersion: '22.04',
    osBuild: null,
    architecture: null,
    deviceRole: 'workstation',
    isHeadless: null,
    pendingReboot: null,
    cpuPercent: 10,
    ramPercent: 20,
    batteryStatus: null,
    cpuModel: null,
    cpuCores: null,
    ramTotalMb: null,
    diskTotalGb: null,
    serialNumber: null,
    productSku: null,
    hardwareModel: null,
    lastSeenAt: null,
    enrolledAt: null,
    agentVersion: null,
    watchdogVersion: null,
    helperVersion: null,
    agentServerUrl: null,
    wanIp: null,
    lanIp: null,
    tags: [],
    lastUser: null,
    uptimeSeconds: null,
    desktopAccess: null,
    activeVpns: null,
    reliabilityScore: null,
    hardwareHealth: null,
    linkGroupId: null,
    linkGroupRole: null,
    ...overrides,
  };
}

function build(opts: Partial<DeviceColumnOptions> = {}) {
  return buildDeviceColumns({ t, timezone: 'UTC', ...opts });
}

function col(id: string, opts: Partial<DeviceColumnOptions> = {}) {
  const found = build(opts).find((c) => c.id === id);
  if (!found) throw new Error(`no column ${id}`);
  return found;
}

/** Mount one cell and return its container. */
function cell(id: string, r: DeviceSummary, opts: Partial<DeviceColumnOptions> = {}) {
  const node: ReactNode = col(id, opts).cell(r);
  return render(<div data-testid="cell">{node}</div>);
}

const cellText = () => screen.getByTestId('cell').textContent ?? '';
const isPlaceholder = () => within(screen.getByTestId('cell')).getByText('Not applicable');
const isNotReported = () => {
  within(screen.getByTestId('cell')).getByText('Not reported');
  expect(cellText()).toBe('—Not reported');
};
const isNone = () => expect(cellText()).toBe('None');

const field = (over: Partial<CustomFieldDefinition>): CustomFieldDefinition => ({
  id: 'f1',
  orgId: 'org-1',
  partnerId: null,
  name: 'Cost center',
  fieldKey: 'cost_center',
  type: 'text',
  options: null,
  required: false,
  defaultValue: null,
  deviceTypes: null,
  ...over,
});

afterEach(() => {
  vi.restoreAllMocks();
  fetchMock.mockReset();
});

describe('registry shape', () => {
  it('has one column per catalog id, in order, with ids equal', () => {
    expect(build().map((c) => c.id)).toEqual([...DEVICE_LIST_COLUMN_IDS]);
  });

  it('keeps the shared column catalog equal to the current list\'s column ids', () => {
    // Stored column choices are adopted by id (legacyStorage), so the two catalogs move together.
    expect([...DEVICE_LIST_COLUMN_IDS]).toEqual([...COLUMN_IDS]);
  });

  it('appends one custom.<fieldKey> column per definition, hidden by default', () => {
    const cols = build({ customFields: [field({}), field({ id: 'f2', fieldKey: 'seats', name: 'Seats', type: 'number' })] });
    const custom = cols.slice(DEVICE_LIST_COLUMN_IDS.length);
    expect(custom.map((c) => c.id)).toEqual(['custom.cost_center', 'custom.seats']);
    expect(custom.map((c) => c.label)).toEqual(['Cost center', 'Seats']);
    expect(custom.every((c) => !c.defaultVisible)).toBe(true);
  });

  it('every column has a label and a device-col-<id> testId', () => {
    for (const c of build({ customFields: [field({})] })) {
      expect(c.label.length).toBeGreaterThan(0);
      expect(c.testId).toBe(`device-col-${c.id}`);
    }
  });

  it('every column renders a cell and an export value for a sparse row without throwing', () => {
    const sparse = row();
    for (const c of build({ customFields: [field({})] })) {
      const { unmount } = render(<div>{c.cell(sparse)}</div>);
      unmount();
      expect(() => c.exportValue?.(sparse)).not.toThrow();
    }
  });
});

describe('sortKey', () => {
  it('is present exactly when the catalog sorts the column, and equals the key', () => {
    for (const c of build()) {
      const rule = DEVICE_LIST_SORT[c.id as keyof typeof DEVICE_LIST_SORT];
      if ('key' in rule) expect(c.sortKey).toBe(rule.key);
      else expect(c.sortKey).toBeUndefined();
    }
  });

  it('is absent for attention, diskUsage and vpn', () => {
    for (const id of ['attention', 'diskUsage', 'vpn']) expect(col(id).sortKey).toBeUndefined();
  });

  it('is custom.<key> for every definition type the server orders, absent for an unsortable key', () => {
    const types = ['text', 'number', 'boolean', 'dropdown', 'date'] as const;
    const defs = types.map((type) => field({ id: type, type, fieldKey: `f_${type}`, name: type }));
    const cols = build({ customFields: [...defs, field({ id: 'bad', fieldKey: 'Bad-Key' })] });
    for (const type of types) {
      expect(cols.find((c) => c.id === `custom.f_${type}`)?.sortKey).toBe(`custom.f_${type}`);
      expect(isDeviceListSortKey(`custom.f_${type}`)).toBe(true);
    }
    expect(cols.find((c) => c.id === 'custom.Bad-Key')?.sortKey).toBeUndefined();
  });
});

describe('default visibility', () => {
  it('matches the old list defaults and the org-tab preset', () => {
    const visible = build().filter((c) => c.defaultVisible).map((c) => c.id);
    expect(new Set(visible)).toEqual(new Set(DEFAULT_VISIBLE_COLUMNS));
    expect(new Set(DEVICE_LIST_DEFAULT_COLUMNS)).toEqual(new Set(DEFAULT_VISIBLE_COLUMNS));
    expect(DEVICE_LIST_DEFAULT_COLUMNS).toHaveLength(DEFAULT_VISIBLE_COLUMNS.length);
    // A long name of a customer pushed it under the fixed actions.
    expect(DEVICE_LIST_DEFAULT_COLUMNS.slice(0, 4)).toEqual(['hostname', 'class', 'status', 'organization']);
    expect([...ORG_DEVICES_DEFAULT_COLUMNS]).toEqual([...ORG_TAB_COLUMN_PRESET.defaultVisible]);
  });

  it('locks only the hostname column', () => {
    expect(build().filter((c) => c.locked).map((c) => c.id)).toEqual(['hostname']);
  });
});

describe('hostname', () => {
  it('is the phone-card title and links an agent row to its device page', () => {
    expect(col('hostname').card).toBe('title');
    cell('hostname', row({ hostname: 'box-1' }));
    const link = screen.getByTestId('device-record-link');
    expect(link).toHaveTextContent('box-1');
    expect(link).toHaveAttribute('href', `/devices/${ID}`);
  });

  it('shows the display name first and the hostname beneath it', () => {
    cell('hostname', row({ displayName: 'Front desk', hostname: 'box-1' }));
    expect(screen.getByTestId('device-record-link')).toHaveTextContent('Front desk');
    expect(screen.getByText('box-1')).toBeTruthy();
  });

  it('prints a network or manual row as plain text (no page to link)', () => {
    cell('hostname', row({ class: 'network', hostname: 'printer-1' }));
    expect(screen.queryByTestId('device-record-link')).toBeNull();
    expect(cellText()).toBe('printer-1');
  });

  it('exports the display name, else the hostname', () => {
    expect(col('hostname').exportValue?.(row({ displayName: 'Front desk' }))).toBe('Front desk');
    expect(col('hostname').exportValue?.(row())).toBe('box-1');
  });
});

describe('organization and site', () => {
  afterEach(() => { Object.assign(session, { scope: 'partner', permissions: [{ resource: '*', action: '*' }] }); });

  it('are text for a person who may open neither, and keep their names', () => {
    session.permissions = [{ resource: 'devices', action: 'read' }];
    cell('organization', row());
    expect(cellText()).toBe('Acme');
    expect(screen.queryByTestId('org-record-link')).toBeNull();
    cleanup();
    cell('site', row());
    expect(cellText()).toBe('HQ');
    expect(screen.queryByTestId('site-record-link')).toBeNull();
  });

  it('links the organization and is available only in the all-organizations scope', () => {
    cell('organization', row());
    expect(screen.getByTestId('org-record-link')).toHaveAttribute('href', '/organizations/org-1');
    const available = col('organization').available!;
    expect(available({ scope: 'all', orgId: null, permissions: new Set() })).toBe(true);
    const hidden = available({ scope: 'org', orgId: 'org-1', permissions: new Set() });
    expect(hidden).toEqual({ reason: expect.any(String) });
  });

  it('links the site, or shows the placeholder when the row has none', () => {
    cell('site', row());
    expect(screen.getByTestId('site-record-link')).toHaveTextContent('HQ');
    cleanup();
    cell('site', row({ siteId: null, siteName: null }));
    isNotReported();
  });
});

function cleanup() {
  document.body.innerHTML = '';
}

describe('status', () => {
  it.each([
    ['online', 'Responding'],
    ['offline', 'Not responding'],
    ['unknown', 'Unverified'],
  ])('says of a network asset whose status is %s what its own page and Discovery say: %s', (status, word) => {
    cell('status', row({ class: 'network', status }));
    expect(screen.getByText(word)).toHaveAttribute('title', word);
  });

  it('keeps the words of a device and of a manual asset', () => {
    cell('status', row({ status: 'offline' }));
    expect(cellText()).toBe('Offline');
    cleanup();
    cell('status', row({ class: 'manual', status: 'unknown' }));
    expect(cellText()).toBe('Unknown');
  });

  it('shows the full status word', () => {
    cell('status', row({ status: 'online' }));
    expect(cellText()).toContain('Online');
  });

  it('keeps the pending-reboot dot while reachable and drops it on an offline row', () => {
    cell('status', row({ pendingReboot: true }));
    expect(screen.getByTestId(`device-${ID}-pending-reboot-badge`)).toBeTruthy();
    cleanup();
    cell('status', row({ pendingReboot: true, status: 'offline' }));
    expect(screen.queryByTestId(`device-${ID}-pending-reboot-badge`)).toBeNull();
  });

  it('shows Maintenance while the lease runs, although the heartbeat says online, and exports what it shows', () => {
    const leased = row({ status: 'online', maintenanceUntil: new Date(Date.now() + 3_600_000).toISOString() });
    cell('status', leased);
    expect(cellText()).toContain('Maintenance');
    expect(cellText()).not.toContain('Online');
    expect(col('status').exportValue?.(leased)).toBe('maintenance');
    cleanup();
    const ended = row({ status: 'online', maintenanceUntil: new Date(Date.now() - 1000).toISOString() });
    cell('status', ended);
    expect(cellText()).toContain('Online');
    expect(col('status').exportValue?.(row({ status: 'offline' }))).toBe('offline');
  });
});

describe('metrics', () => {
  it('rounds a raw float percent to one decimal in CPU and RAM', () => {
    cell('cpu', row({ cpuPercent: 37.456789012 }));
    expect(screen.getByText('37.5%')).toBeTruthy();
    cleanup();
    cell('ram', row({ ramPercent: 61.04 }));
    expect(screen.getByText('61%')).toBeTruthy();
  });

  it('an online device with no sample shows a dash, not 0%, and an empty CSV cell (#14306)', () => {
    cell('cpu', row({ status: 'online', cpuPercent: null }));
    expect(screen.queryByText('0%')).toBeNull();
    isNotReported();
    cleanup();
    cell('ram', row({ status: 'online', ramPercent: null }));
    expect(screen.queryByText('0%')).toBeNull();
    isNotReported();
    expect(col('cpu').exportValue?.(row({ status: 'online', cpuPercent: null }))).toBeNull();
    expect(col('ram').exportValue?.(row({ status: 'online', ramPercent: null }))).toBeNull();
    expect(col('cpu').exportValue?.(row({ status: 'offline', cpuPercent: 12 }))).toBeNull();
  });

  it('a real 0 sample still shows 0% and writes 0', () => {
    cell('cpu', row({ status: 'online', cpuPercent: 0 }));
    expect(screen.getByText('0%')).toBeTruthy();
    expect(col('cpu').exportValue?.(row({ status: 'online', cpuPercent: 0 }))).toBe(0);
  });

  it('shows a dash instead of a bar for an offline device and the placeholder for a network row', () => {
    cell('cpu', row({ status: 'offline' }));
    isNotReported();
    cleanup();
    cell('cpu', row({ class: 'network' }));
    isPlaceholder();
  });

  it('right-aligns the numeric hardware columns', () => {
    for (const id of ['cores', 'ramTotal', 'diskTotal', 'reliability']) expect(col(id).align).toBe('right');
  });

  it('formats total RAM in GB and total disk, placeholder when unknown', () => {
    cell('ramTotal', row({ ramTotalMb: 16384 }));
    expect(cellText()).toBe('16.0 GB');
    cleanup();
    cell('diskTotal', row({ diskTotalGb: 512 }));
    expect(cellText()).toBe('512 GB');
    cleanup();
    cell('ramTotal', row());
    isNotReported();
    expect(col('ramTotal').exportValue?.(row({ ramTotalMb: 16384 }))).toBe(16384);
  });

  it('shows core count', () => {
    cell('cores', row({ cpuCores: 8 }));
    expect(cellText()).toBe('8');
  });
});

describe('platform columns', () => {
  it('labels the OS icon and renders the agent-only placeholder for network rows', () => {
    cell('os', row({ os: 'windows' }));
    expect(screen.getByRole('img', { name: 'Windows' })).toBeTruthy();
    cleanup();
    cell('os', row({ class: 'network', os: null }));
    isPlaceholder();
  });

  it('formats the OS version and shows build / architecture / headless', () => {
    cell('osVersion', row({ os: 'macos', osVersion: '14.5' }));
    expect(cellText()).toBe('macOS 14.5');
    cleanup();
    cell('osBuild', row({ osBuild: '22631' }));
    expect(cellText()).toBe('22631');
    cleanup();
    cell('architecture', row({ architecture: 'arm64' }));
    expect(cellText()).toBe('arm64');
    cleanup();
    cell('isHeadless', row({ isHeadless: true }));
    expect(cellText()).toBe('Yes');
    cleanup();
    cell('isHeadless', row({ isHeadless: false }));
    expect(cellText()).toBe('No');
    cleanup();
    cell('isHeadless', row());
    isNotReported();
  });

  it('shows the role for agent rows and a placeholder for network rows', () => {
    cell('role', row({ deviceRole: 'server' }));
    expect(screen.getByLabelText('Server')).toBeTruthy();
    cleanup();
    cell('role', row({ class: 'network', deviceRole: 'printer' }));
    isPlaceholder();
  });

  it('shows the class badge for each class', () => {
    for (const [cls, label] of [['agent', 'Agent'], ['network', 'Network'], ['manual', 'Manual']] as const) {
      cleanup();
      cell('class', row({ class: cls }));
      expect(screen.getByTestId(`device-${ID}-class-badge`)).toHaveTextContent(label);
    }
  });

  it('shows the pending-reboot pill only when set', () => {
    cell('pendingReboot', row({ pendingReboot: true }));
    expect(cellText()).toContain('Reboot pending');
    cleanup();
    cell('pendingReboot', row());
    isNotReported();
  });

  it('shows a battery percent, and the placeholder for no battery', () => {
    cell('power', row({ batteryStatus: { present: true, percent: 41.6, chargingState: 'discharging', pluggedIn: false } }));
    expect(cellText()).toBe('42%');
    cleanup();
    cell('power', row({ batteryStatus: { present: false } }));
    isPlaceholder();
    cleanup();
    cell('power', row());
    isNotReported();
  });

  it('shows cpu model, desktop access mode and tags with the +N overflow', () => {
    cell('cpuModel', row({ cpuModel: 'Ryzen 7' }));
    expect(cellText()).toBe('Ryzen 7');
    cleanup();
    cell('desktopAccess', row({ desktopAccess: { mode: 'ready', loginUiReachable: true, virtualDisplayReady: false } }));
    expect(cellText()).toBe('ready');
    cleanup();
    cell('tags', row({ tags: ['a', 'b', 'c', 'd', 'e'] }));
    expect(cellText()).toContain('a');
    expect(cellText()).toContain('+2');
    expect(screen.queryByText('e')).toBeNull();
    cleanup();
    cell('tags', row());
    isNone();
  });
});

describe('time columns', () => {
  it('formats last seen relative within a week and as a date beyond it', () => {
    const recent = new Date(Date.now() - 3 * 3600_000).toISOString();
    cell('lastSeen', row({ lastSeenAt: recent }));
    expect(cellText()).toMatch(/3/);
    cleanup();
    cell('lastSeen', row({ lastSeenAt: '2020-01-02T12:00:00.000Z' }));
    expect(cellText()).toMatch(/2020|20/);
    cleanup();
    cell('lastSeen', row());
    isNotReported();
    expect(col('lastSeen').exportValue?.(row({ lastSeenAt: recent }))).toBe(recent);
    expect(col('lastSeen').exportValue?.(row())).toBeNull();
  });

  it('shows uptime only while online', () => {
    cell('uptime', row({ uptimeSeconds: 90_000 }));
    expect(cellText()).toBe('1d 1h 0m');
    cleanup();
    cell('uptime', row({ uptimeSeconds: 90_000, status: 'offline' }));
    isNotReported();
  });

  it('shows the enrolled date and exports the ISO timestamp', () => {
    cell('enrolled', row({ enrolledAt: '2025-03-04T12:00:00.000Z' }));
    expect(cellText()).toMatch(/2025/);
    expect(col('enrolled').exportValue?.(row({ enrolledAt: '2025-03-04T12:00:00.000Z' }))).toBe('2025-03-04T12:00:00.000Z');
  });
});

describe('versions and network', () => {
  it('shows the agent version plain when the org has no effective version', () => {
    cell('agentVersion', row({ agentVersion: '0.70.0' }));
    expect(screen.getByTestId(`device-${ID}-agent-version`)).toHaveTextContent('0.70.0');
    expect(document.querySelector('[data-agent-version-relation]')).toBeNull();
  });

  it.each([
    ['0.70.0', '0.70.0', 'equal'],
    ['0.80.0', '0.70.0', 'ahead'],
    ['0.60.0', '0.70.0', 'behind'],
  ])('tints %s against the effective %s as %s', (version, effective, relation) => {
    cell('agentVersion', row({ agentVersion: version }), { effectiveAgentVersionByOrgId: { 'org-1': effective } });
    const pill = document.querySelector('[data-agent-version-relation]')!;
    expect(pill.getAttribute('data-agent-version-relation')).toBe(relation);
    expect(pill).toHaveTextContent(version);
    expect(pill.getAttribute('title')).toContain(effective);
  });

  it('shows the placeholder for a network row with no agent version', () => {
    cell('agentVersion', row({ class: 'network' }));
    expect(cellText()).toContain('—');
  });

  it('shows Not reported for an agent row with no watchdog or Assist version reported, placeholder for network rows', () => {
    cell('watchdogVersion', row());
    isNotReported();
    cleanup();
    cell('helperVersion', row());
    isNotReported();
    cleanup();
    cell('agentVersion', row());
    isNotReported();
    cleanup();
    cell('helperVersion', row({ helperVersion: ' 1.2.3 ' }));
    expect(screen.getByTestId(`device-${ID}-helper-version`)).toHaveTextContent('1.2.3');
    cleanup();
    cell('helperVersion', row({ class: 'network' }));
    isPlaceholder();
  });

  it('shows the control-plane host with the full URL on hover', () => {
    cell('serverUrl', row({ agentServerUrl: 'https://rmm.example.test:8443/x' }));
    const el = screen.getByTestId(`device-${ID}-server-url`);
    expect(el).toHaveTextContent('rmm.example.test');
    expect(el).toHaveAttribute('title', 'https://rmm.example.test:8443/x');
    cleanup();
    cell('serverUrl', row());
    isNotReported();
  });

  it('shows both addresses, a placeholder when unknown, and no WAN address for a network row', () => {
    cell('wanIp', row({ wanIp: '203.0.113.7' }));
    expect(screen.getByTestId(`device-${ID}-wan-ip`)).toHaveTextContent('203.0.113.7');
    cleanup();
    cell('lanIp', row({ lanIp: '10.0.0.5' }));
    expect(screen.getByTestId(`device-${ID}-lan-ip`)).toHaveTextContent('10.0.0.5');
    cleanup();
    cell('lanIp', row());
    isNotReported();
    cleanup();
    cell('wanIp', row({ class: 'network', wanIp: '203.0.113.7' }));
    isPlaceholder();
    cleanup();
    cell('lanIp', row({ class: 'network', lanIp: '10.0.0.9' }));
    expect(screen.getByTestId(`device-${ID}-lan-ip`)).toHaveTextContent('10.0.0.9');
  });
});

describe('reliability and hardware health', () => {
  it('shows the score, with the placeholder when none is computed', () => {
    cell('reliability', row({ reliabilityScore: 88 }));
    expect(screen.getByTestId(`device-${ID}-reliability`)).toHaveTextContent('88');
    cleanup();
    cell('reliability', row());
    isNotReported();
    expect(col('reliability').exportValue?.(row({ reliabilityScore: 88 }))).toBe(88);
  });

  it('shows the hardware health pill, placeholder when missing', () => {
    cell('hardwareHealth', row({ hardwareHealth: 'warning' }));
    expect(screen.getByTestId('hardware-state-pill')).toHaveTextContent('Warning');
    cleanup();
    cell('hardwareHealth', row());
    isNotReported();
  });
});

describe('vpn', () => {
  const vpn = (over: Partial<VpnPresence>): VpnPresence => ({
    provider: 'generic',
    active: true,
    interfaceName: 'utun0',
    detectionSource: 'interface',
    reportedAt: '2026-07-09T00:00:00.000Z',
    ...over,
  });

  it('renders a provider badge, capping at two with a +N overflow', () => {
    cell('vpn', row({ activeVpns: [vpn({ provider: 'tailscale', interfaceName: 'ts0' })] }));
    expect(screen.getByTestId(`device-${ID}-vpn-badge-tailscale`)).toBeTruthy();
    cleanup();
    cell('vpn', row({
      activeVpns: [
        vpn({ provider: 'wireguard', interfaceName: 'wg0' }),
        vpn({ provider: 'openvpn', interfaceName: 'tun0' }),
        vpn({ provider: 'zerotier', interfaceName: 'zt0' }),
      ],
    }));
    expect(screen.getByTestId(`device-${ID}-vpn-overflow`)).toHaveTextContent('+1');
    expect(screen.queryByTestId(`device-${ID}-vpn-badge-zerotier`)).toBeNull();
  });

  it('tells no VPN from none reported and from a row that cannot have one', () => {
    cell('vpn', row({ activeVpns: [] }));
    isNone();
    cleanup();
    cell('vpn', row({ activeVpns: null }));
    isNotReported();
    cleanup();
    cell('vpn', row({ class: 'network', activeVpns: null }));
    isPlaceholder();
  });

  it('labels a service-detected inactive VPN "client running" and a known-down one "disconnected"', () => {
    cell('vpn', row({ activeVpns: [vpn({ provider: 'netbird', active: false, detectionSource: 'service', interfaceName: '' })] }));
    expect(screen.getByTestId(`device-${ID}-vpn-badge-netbird`).getAttribute('title')).toContain('client running');
    cleanup();
    cell('vpn', row({ activeVpns: [vpn({ provider: 'openvpn', active: false, interfaceName: 'tun0' })] }));
    expect(screen.getByTestId(`device-${ID}-vpn-badge-openvpn`).getAttribute('title')).toContain('disconnected');
  });
});

describe('inventory columns', () => {
  it('shows serial, product number and model on agent rows, placeholder elsewhere', () => {
    cell('serial', row({ serialNumber: 'SN123' }));
    expect(screen.getByTestId(`device-${ID}-serial`)).toHaveTextContent('SN123');
    cleanup();
    cell('productSku', row({ productSku: 'ABC#123' }));
    expect(screen.getByTestId(`device-${ID}-product-sku`)).toHaveTextContent('ABC#123');
    cleanup();
    cell('hardwareModel', row({ hardwareModel: 'OptiPlex 7060' }));
    expect(screen.getByTestId(`device-${ID}-model`)).toHaveTextContent('OptiPlex 7060');
    cleanup();
    cell('productSku', row({ class: 'network', productSku: 'x' }));
    isPlaceholder();
    cleanup();
    cell('hardwareModel', row({ class: 'manual', hardwareModel: 'x' }));
    isPlaceholder();
  });

  it('keeps a long serial truncated with the full value on hover', () => {
    const long = 'S'.repeat(80);
    cell('serial', row({ serialNumber: long }));
    expect(screen.getByTitle(long).className).toContain('truncate');
  });

  it('shows the asset tag and location of a manual asset, and the source of a network asset (#14305)', () => {
    cell('assetTag', row({ class: 'manual', assetTag: 'AT-QA-A-1' }));
    expect(cellText()).toBe('AT-QA-A-1');
    cleanup();
    cell('location', row({ class: 'manual', location: 'Closet' }));
    expect(cellText()).toBe('Closet');
    cleanup();
    cell('source', row({ class: 'network', source: 'unifi' }));
    expect(cellText()).toBe('UniFi');
    expect(col('assetTag').exportValue?.(row({ class: 'manual', assetTag: 'AT-1' }))).toBe('AT-1');
    expect(col('location').exportValue?.(row({ class: 'manual', location: 'Closet' }))).toBe('Closet');
    expect(col('source').exportValue?.(row({ class: 'network', source: 'scan' }))).toBe('scan');
  });

  it.each([['manual', 'Manual', 'Manuell'], ['scan', 'Scan', 'Scan'], ['unifi', 'UniFi', 'UniFi']])(
    'names the source %s in the language of the page, as plain text', (source, english, german) => {
      cell('source', row({ class: 'network', source }));
      const shown = screen.getByTestId(`device-${ID}-source`);
      expect(shown).toHaveTextContent(new RegExp(`^${english}$`));
      expect(shown.innerHTML).not.toMatch(/rounded|border|bg-/);
      expect((deDevices.deviceList.source as Record<string, string>)[source]).toBe(german);
    });

  it('shows a source without a label as it is stored', () => {
    cell('source', row({ class: 'network', source: 'later' }));
    expect(cellText()).toBe('later');
  });

  it('draws the placeholder for assetTag, location and source when the row has none', () => {
    for (const id of ['assetTag', 'location', 'source']) {
      cleanup();
      cell(id, row({ class: 'agent' }));
      isPlaceholder();
    }
  });

  it('shows the asset type of a network or manual row, and the placeholder on agent rows (#14305)', () => {
    cell('type', row({ class: 'manual', assetType: 'printer' }));
    expect(cellText()).toBe('Printer');
    expect(col('type').exportValue?.(row({ class: 'manual', assetType: 'printer' }))).toBe('Printer');
    cleanup();
    cell('type', row());
    isPlaceholder();
    expect(col('type').exportValue?.(row())).toBeNull();
  });
});

describe('warranty and disk usage (optional fields)', () => {
  it('shows the end date and stored status when the request asked for warranty', () => {
    cell('warranty', row({ warrantyEndDate: '2027-02-03', warrantyStatus: 'active' }));
    expect(cellText()).toMatch(/2027|27/);
    expect(screen.getByTestId(`device-${ID}-warranty-status`)).toHaveTextContent(/active/i);
  });

  it('shows the placeholder when the warranty fields are absent', () => {
    cell('warranty', row());
    isNotReported();
    expect(col('warranty').exportValue?.(row())).toBeNull();
    expect(col('warranty').exportValue?.(row({ warrantyEndDate: '2027-02-03' }))).toBe('2027-02-03');
  });

  const disk = (mountPoint: string, usedPercent: number, isOsVolume?: boolean) => ({
    id: mountPoint,
    mountPoint,
    isOsVolume: isOsVolume ?? null,
    totalGb: 100,
    usedGb: usedPercent,
    freeGb: 100 - usedPercent,
    usedPercent,
  });

  it('shows each disk with usage and capacity from row.disks', () => {
    cell('diskUsage', row({ disks: [disk('C:\\', 40, true), disk('D:\\', 90, false)] }));
    const el = screen.getByTestId(`device-${ID}-disk-usage`);
    expect(el).toHaveTextContent('C:\\40%');
    expect(el).toHaveTextContent('D:\\90%');
    expect(screen.getByTitle('C:\\: 40 / 100 GB')).toBeTruthy();
  });

  it('honours the OS-only scope and explains an unidentified Windows system volume', () => {
    cell('diskUsage', row({ os: 'windows', disks: [disk('C:\\', 40, true), disk('D:\\', 90, false)] }), { diskUsageScope: 'os' });
    expect(screen.getByTestId(`device-${ID}-disk-usage`)).not.toHaveTextContent('D:\\');
    cleanup();
    cell('diskUsage', row({ os: 'windows', disks: [disk('D:\\', 90, false)] }), { diskUsageScope: 'os' });
    expect(screen.getByTitle('The agent has not identified the system disk yet.')).toBeTruthy();
    expect(screen.getByText('Not reported (The agent has not identified the system disk yet.)')).toHaveClass('sr-only');
  });

  it('shows the placeholder when disks are absent or the row is not an agent', () => {
    cell('diskUsage', row());
    isNotReported();
    cleanup();
    cell('diskUsage', row({ class: 'manual', disks: [disk('/', 10)] }));
    isPlaceholder();
  });
});

describe('custom field columns', () => {
  const withValue = (value: unknown) => ({ ...row(), customFields: { cost_center: value } });

  it('renders text, boolean and array values, the dropdown choice label, else the placeholder', () => {
    const text = { customFields: [field({})] };
    cell('custom.cost_center', withValue('CC-100'), text);
    expect(screen.getByTestId(`device-${ID}-custom-cost_center`)).toHaveTextContent('CC-100');
    cleanup();
    cell('custom.cost_center', withValue(true), { customFields: [field({ type: 'boolean' })] });
    expect(cellText()).toBe('Yes');
    cleanup();
    cell('custom.cost_center', withValue(['a', 'b']), text);
    expect(cellText()).toBe('a, b');
    cleanup();
    cell('custom.cost_center', withValue('eu'), {
      customFields: [field({ type: 'dropdown', options: { choices: [{ label: 'Europe', value: 'eu' }] } })],
    });
    expect(cellText()).toBe('Europe');
    cleanup();
    cell('custom.cost_center', row(), text);
    isNotReported();
    cleanup();
    cell('custom.cost_center', withValue(''), text);
    isNotReported();
  });

  it('exports scalars raw and null when absent', () => {
    const c = col('custom.cost_center', { customFields: [field({})] });
    expect(c.exportValue?.(withValue('CC-100'))).toBe('CC-100');
    expect(c.exportValue?.(withValue(7))).toBe(7);
    expect(c.exportValue?.(row())).toBeNull();
  });
});

describe('attention', () => {
  const ready = (counts: { alerts: Record<string, number>; tickets: number } | null): AttentionLookup => () => ({
    status: 'ready',
    counts: counts as never,
  });
  const zero = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };

  it('is display-only: no sort key, default visible', () => {
    expect(col('attention').sortKey).toBeUndefined();
    expect(col('attention').defaultVisible).toBe(true);
    expect(col('attention').exportValue).toBeUndefined();
  });

  it('renders the top-severity alert pill and a ticket pill from a count', () => {
    cell('attention', row(), { attention: ready({ alerts: { ...zero, critical: 2, high: 4 }, tickets: 3 }) });
    // The pill names the top severity (2 critical, not the 4 high) and the ticket count.
    const alerts = screen.getByTestId(`device-${ID}-attention-alerts`).textContent ?? '';
    expect(alerts).toMatch(/\b2\b/);
    expect(alerts).not.toMatch(/\b4\b/);
    expect(screen.getByTestId(`device-${ID}-attention-tickets`).textContent).toMatch(/\b3\b/);
  });

  it('renders the quiet dash for zero or a missing entry, the skeleton while loading, a dash on error', () => {
    cell('attention', row(), { attention: ready(null) });
    expect(screen.getByTestId(`device-${ID}-attention-none`)).toBeTruthy();
    cleanup();
    cell('attention', row(), { attention: ready({ alerts: zero, tickets: 0 }) });
    expect(screen.getByTestId(`device-${ID}-attention-none`)).toBeTruthy();
    cleanup();
    cell('attention', row(), { attention: () => ({ status: 'loading' }) });
    expect(screen.getByTestId(`device-${ID}-attention-loading`)).toBeTruthy();
    cleanup();
    cell('attention', row(), { attention: () => ({ status: 'error' }) });
    expect(screen.getByTestId(`device-${ID}-attention-unavailable`)).toBeTruthy();
  });

  it('renders the placeholder for non-agent rows and when no lookup is supplied', () => {
    cell('attention', row({ class: 'network' }), { attention: ready(null) });
    isPlaceholder();
    cleanup();
    cell('attention', row(), { attention: null });
    isNotReported();
  });

  describe('batch read for the visible page', () => {
    beforeEach(() => {
      fetchMock.mockImplementation(
        async () =>
          ({
            ok: true,
            status: 200,
            json: async () => ({ counts: { [ID]: { alerts: { ...zero, critical: 1 }, tickets: 0 } } }),
          }) as unknown as Response,
      );
    });

    it('asks one request for the page ids and feeds the cell', async () => {
      const { result } = renderHook(() => useDeviceAttentionCounts([ID], true));
      await waitFor(() => expect(result.current(ID).status).toBe('ready'));
      const calls = fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/devices/attention-counts'));
      expect(calls).toHaveLength(1);
      cell('attention', row(), { attention: result.current });
      expect(screen.getByTestId(`device-${ID}-attention-alerts`)).toBeTruthy();
    });
  });
});

describe('the reason of a missing value', () => {
  // Columns with no cell for a missing value (name, class, organization, status, os, role) are left out.
  const NOT_REPORTED = [
    'site', 'osVersion', 'osBuild', 'architecture', 'isHeadless', 'cpu', 'ram', 'power', 'cpuModel', 'cores',
    'ramTotal', 'diskTotal', 'diskUsage', 'lastSeen', 'agentVersion', 'watchdogVersion', 'helperVersion',
    'serverUrl', 'wanIp', 'lanIp', 'lastUser', 'uptime', 'enrolled', 'desktopAccess', 'reliability',
    'hardwareHealth', 'vpn', 'serial', 'productSku', 'hardwareModel', 'warranty',
  ];
  const blank = {
    siteId: null, siteName: null, osVersion: null, osBuild: null, architecture: null, isHeadless: null,
    cpuPercent: null, ramPercent: null, batteryStatus: null, cpuModel: null, cpuCores: null, ramTotalMb: null,
    diskTotalGb: null, serialNumber: null, pendingReboot: null,
  } as Partial<DeviceSummary>;

  it.each([...NOT_REPORTED, 'pendingReboot'])('%s: Not reported on an agent row, Not applicable elsewhere', (id) => {
    cell(id, row(blank));
    isNotReported();
    for (const cls of ['network', 'manual'] as const) {
      cleanup();
      cell(id, row({ ...blank, class: cls }));
      isPlaceholder();
    }
  });

  it('writes None where the value is known and is nothing', () => {
    cell('pendingReboot', row({ pendingReboot: false }));
    isNone();
    for (const cls of ['agent', 'network', 'manual'] as const) {
      cleanup();
      cell('tags', row({ class: cls, tags: [] }));
      isNone();
    }
  });
});
