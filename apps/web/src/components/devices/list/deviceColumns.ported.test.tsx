/**
 * Behaviour of the old Devices list's column tests (DeviceList.hardwareHealth,
 * productSku, warranty, model, ipColumns, vpn, customFieldColumns,
 * agentVersionRelation, diskUsage, attention, ptBR, polish) that the new list
 * keeps, pinned on the shared list's device columns. Complements
 * deviceColumns.test.tsx; what the summary does not carry is not ported.
 */
import { render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { DEVICE_LIST_SORT, type DeviceSummary, type VpnPresence } from '@breeze/shared';

import { applyLocale, i18n } from '../../../lib/i18n';
import { fetchWithAuth } from '../../../stores/auth';
import type { CustomFieldDefinition } from '../../../stores/customFieldDefinitions';
import { useDeviceAttentionCounts } from '../deviceAttentionCounts';
import { displayedDisks, type DeviceDiskUsage } from '../diskUsage';
import { buildDeviceColumns, type DeviceColumnOptions } from './deviceColumns';

vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (s: unknown) => unknown) =>
    select({ user: { permissions: [{ resource: '*', action: '*' }] }, tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'partner' }))}.x` } }),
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
function cell(id: string, r: DeviceSummary, opts: Partial<DeviceColumnOptions> = {}) {
  const node: ReactNode = col(id, opts).cell(r);
  return render(<div data-testid="cell">{node}</div>);
}
const cellText = () => screen.getByTestId('cell').textContent ?? '';
const cleanup = () => {
  document.body.innerHTML = '';
};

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
  vi.useRealTimers();
  fetchMock.mockReset();
});

describe('opt-in columns stay hidden by default and keep their labels', () => {
  // old: hardwareHealth / productSku / model (+serial) / warranty / ipColumns / vpn /
  // customFieldColumns / diskUsage "hidden by default"
  it.each(['hardwareHealth', 'productSku', 'hardwareModel', 'serial', 'warranty', 'wanIp', 'lanIp', 'vpn', 'agentVersion', 'helperVersion', 'diskUsage'])(
    '%s is not visible until opted in',
    (id) => {
      expect(col(id).defaultVisible).toBe(false);
    },
  );

  it('a custom-field column is hidden by default', () => {
    expect(col('custom.cost_center', { customFields: [field({})] }).defaultVisible).toBe(false);
  });

  it('labels the IP columns WAN IP and LAN IP (picker catalog)', () => {
    expect(col('wanIp').label).toBe('WAN IP');
    expect(col('lanIp').label).toBe('LAN IP');
  });
});

describe('hardware health pill (old hardwareHealth)', () => {
  it.each(['ok', 'warning', 'critical', 'unknown'] as const)('draws a pill for %s inside the health cell', (health) => {
    cell('hardwareHealth', row({ hardwareHealth: health }));
    const pill = within(screen.getByTestId(`device-${ID}-hardware-health`)).getByTestId('hardware-state-pill');
    expect(pill).toBeTruthy();
    expect(col('hardwareHealth').exportValue?.(row({ hardwareHealth: health }))).toBe(health);
  });

  it('draws different text for critical and ok', () => {
    cell('hardwareHealth', row({ hardwareHealth: 'critical' }));
    const critical = screen.getByTestId('hardware-state-pill').textContent;
    cleanup();
    cell('hardwareHealth', row({ hardwareHealth: 'ok' }));
    expect(screen.getByTestId('hardware-state-pill').textContent).not.toBe(critical);
  });

  it('draws the dash for a missing roll-up, inside the same testid wrapper', () => {
    cell('hardwareHealth', row({ hardwareHealth: null }));
    expect(screen.getByTestId(`device-${ID}-hardware-health`)).toHaveTextContent('—');
    expect(screen.queryByTestId('hardware-state-pill')).toBeNull();
  });
});

describe('warranty (old warranty)', () => {
  it('prints a bare YYYY-MM-DD as that local day, with the stored status word', () => {
    cell('warranty', row({ warrantyEndDate: '2026-12-31', warrantyStatus: 'expiring' }));
    expect(screen.getByTestId(`device-${ID}-warranty`)).toHaveTextContent(new Date(2026, 11, 31).toLocaleDateString());
    expect(screen.getByTestId(`device-${ID}-warranty-status`)).toHaveTextContent('Expiring');
  });

  it('draws a dash and no status when the record has neither', () => {
    cell('warranty', row({ warrantyEndDate: null, warrantyStatus: null }));
    expect(screen.getByTestId(`device-${ID}-warranty`)).toHaveTextContent('—');
    expect(screen.queryByTestId(`device-${ID}-warranty-status`)).toBeNull();
  });

  it('is sorted by the server by end date', () => {
    expect(col('warranty').sortKey).toBe(DEVICE_LIST_SORT.warranty && 'key' in DEVICE_LIST_SORT.warranty ? DEVICE_LIST_SORT.warranty.key : undefined);
    expect(col('warranty').sortKey).toBeTruthy();
  });
});

describe('serial, model and product number (old model, productSku)', () => {
  it('bounds the cell width and truncates a long serial, full value on hover', () => {
    const long = 'VMware-42 1f 2e 3d 4c 5b 6a 79-88 97 a6 b5 c4 d3 e2 f1';
    cell('serial', row({ serialNumber: long }));
    const wrapper = screen.getByTestId(`device-${ID}-serial`);
    expect(wrapper.className).toMatch(/max-w-\[/);
    const span = wrapper.querySelector('span')!;
    expect(span.getAttribute('title')).toBe(long);
    expect(span.className).toContain('truncate');
    expect(span.className).toContain('block');
  });

  it('prints the model exactly as reported and the product number untouched', () => {
    cell('hardwareModel', row({ hardwareModel: 'VMware20,1' }));
    expect(screen.getByTestId(`device-${ID}-model`).textContent).toBe('VMware20,1');
    cleanup();
    cell('productSku', row({ productSku: '5S3F8EA#ABB' }));
    expect(screen.getByTestId(`device-${ID}-product-sku`).textContent).toBe('5S3F8EA#ABB');
  });

  it('gets the dash from the class gate, not from a missing value (leaking values on manual and network rows)', () => {
    for (const [id, over, testId] of [
      ['productSku', { productSku: 'leak' }, 'product-sku'],
      ['hardwareModel', { hardwareModel: 'leak' }, 'model'],
    ] as const) {
      for (const cls of ['manual', 'network'] as const) {
        cleanup();
        cell(id, row({ class: cls, ...over }));
        const el = screen.getByTestId(`device-${ID}-${testId}`);
        expect(el.textContent).toContain('—');
        expect(el.textContent).not.toContain('leak');
        expect(col(id).exportValue?.(row({ class: cls, ...over }))).toBeNull();
      }
    }
    cleanup();
    cell('productSku', row());
    expect(screen.getByTestId(`device-${ID}-product-sku`).textContent).toContain('—');
  });
});

describe('IP columns (old ipColumns)', () => {
  it('prints both addresses exactly', () => {
    cell('wanIp', row({ wanIp: '198.51.100.24' }));
    expect(screen.getByTestId(`device-${ID}-wan-ip`).textContent).toBe('198.51.100.24');
    cleanup();
    cell('lanIp', row({ lanIp: '192.168.1.10' }));
    expect(screen.getByTestId(`device-${ID}-lan-ip`).textContent).toBe('192.168.1.10');
  });

  it('dashes the WAN address of a network row even when a value leaks in, but keeps its LAN address', () => {
    const printer = row({ class: 'network', wanIp: '198.51.100.99', lanIp: '192.168.1.55' });
    cell('wanIp', printer);
    expect(screen.getByTestId(`device-${ID}-wan-ip`).textContent).toContain('—');
    expect(screen.getByTestId(`device-${ID}-wan-ip`).textContent).not.toContain('198.51.100.99');
    cleanup();
    cell('lanIp', printer);
    expect(screen.getByTestId(`device-${ID}-lan-ip`).textContent).toBe('192.168.1.55');
  });

  it('dashes an unknown address rather than leaving the cell blank', () => {
    cell('wanIp', row());
    expect(screen.getByTestId(`device-${ID}-wan-ip`).textContent).toContain('—');
  });

  it('asks the server to sort both (numeric order and blanks-last are the API\'s)', () => {
    expect(col('wanIp').sortKey).toBe('wanIp');
    expect(col('lanIp').sortKey).toBe('lanIp');
  });
});

describe('VPN column (old vpn)', () => {
  const vpn = (over: Partial<VpnPresence>): VpnPresence => ({
    provider: 'generic',
    active: true,
    interfaceName: 'utun0',
    detectionSource: 'interface',
    reportedAt: '2026-07-09T00:00:00.000Z',
    ...over,
  });

  it('labels the provider and carries interface, address and DNS name in the tooltip', () => {
    cell('vpn', row({ activeVpns: [vpn({ provider: 'tailscale', interfaceName: 'tailscale0', ipv4: '100.64.0.1', dnsName: 'ts-box.tailnet.ts.net' })] }));
    const badge = screen.getByTestId(`device-${ID}-vpn-badge-tailscale`);
    expect(badge.textContent).toMatch(/Tailscale/);
    expect(badge.getAttribute('title')).toContain('ts-box.tailnet.ts.net');
    expect(badge.getAttribute('title')).toContain('100.64.0.1');
  });

  it('sorts the shown badges by label, so the two left are OpenVPN and WireGuard and ZeroTier folds into +1', () => {
    cell('vpn', row({
      activeVpns: [
        vpn({ provider: 'wireguard', interfaceName: 'wg0' }),
        vpn({ provider: 'zerotier', interfaceName: 'zt0' }),
        vpn({ provider: 'openvpn', interfaceName: 'tun0' }),
      ],
    }));
    const wrapper = screen.getByTestId(`device-${ID}-vpn`);
    expect(within(wrapper).getByTestId(`device-${ID}-vpn-badge-openvpn`)).toBeTruthy();
    expect(within(wrapper).getByTestId(`device-${ID}-vpn-badge-wireguard`)).toBeTruthy();
    expect(within(wrapper).queryByTestId(`device-${ID}-vpn-badge-zerotier`)).toBeNull();
    expect(within(wrapper).getByTestId(`device-${ID}-vpn-overflow`).textContent).toBe('+1');
  });

  it('draws a badge, not the dash, for a device whose only VPN is inactive', () => {
    cell('vpn', row({ activeVpns: [vpn({ provider: 'netbird', active: false, interfaceName: '' })] }));
    const badge = screen.getByTestId(`device-${ID}-vpn-badge-netbird`);
    expect(badge.textContent).toMatch(/NetBird/);
    expect(badge.getAttribute('data-vpn-active')).toBe('false');
    expect(screen.getByTestId(`device-${ID}-vpn`).textContent).not.toContain('—');
  });

  it('puts the active badge before the inactive one', () => {
    cell('vpn', row({
      activeVpns: [
        vpn({ provider: 'openvpn', active: false, interfaceName: '' }),
        vpn({ provider: 'tailscale', active: true, interfaceName: 'tailscale0' }),
      ],
    }));
    const badges = Array.from(screen.getByTestId(`device-${ID}-vpn`).querySelectorAll('[data-vpn-active]'));
    expect(badges.map((b) => b.getAttribute('data-vpn-active'))).toEqual(['true', 'false']);
    expect(badges[0]).toBe(screen.getByTestId(`device-${ID}-vpn-badge-tailscale`));
  });

  it('a service-detected inactive VPN is "client running", never "disconnected"', () => {
    cell('vpn', row({ activeVpns: [vpn({ provider: 'zscaler', active: false, interfaceName: '', detectionSource: 'service' })] }));
    const title = screen.getByTestId(`device-${ID}-vpn-badge-zscaler`).getAttribute('title') ?? '';
    expect(title).toMatch(/client running/);
    expect(title).not.toMatch(/disconnected/);
  });

  it('exports the providers, none when there is no VPN', () => {
    expect(col('vpn').exportValue?.(row({ activeVpns: [vpn({ provider: 'tailscale' })] }))).toBe('tailscale');
    expect(col('vpn').exportValue?.(row({ activeVpns: [] }))).toBeNull();
  });
});

describe('custom field columns (old customFieldColumns)', () => {
  const withValue = (value: unknown, over: Partial<DeviceSummary> = {}) => ({ ...row(over), customFields: { tier: value } });
  const tier = field({
    fieldKey: 'tier',
    name: 'Tier',
    type: 'dropdown',
    options: { choices: [{ label: 'Standard', value: 's' }, { label: 'Gold', value: 'gold_tier' }] },
  });

  it('shows the choice label for a stored dropdown value and the raw value for an orphaned choice', () => {
    cell('custom.tier', withValue('s'), { customFields: [tier] });
    expect(screen.getByTestId(`device-${ID}-custom-tier`).textContent).toBe('Standard');
    cleanup();
    cell('custom.tier', withValue('retired'), { customFields: [tier] });
    expect(screen.getByTestId(`device-${ID}-custom-tier`).textContent).toBe('retired');
  });

  it('draws a dash, not a crash, for a network row that carries no customFields at all', () => {
    cell('custom.tier', row({ class: 'network' }), { customFields: [tier] });
    expect(screen.getByTestId(`device-${ID}-custom-tier`).textContent).toContain('—');
  });

  it('draws a column only for a definition it is given (a deleted field has none)', () => {
    const cols = build({ customFields: [tier] }).map((c) => c.id);
    expect(cols).toContain('custom.tier');
    expect(cols).not.toContain('custom.deleted_field');
  });
});

describe('agent version tint (old agentVersionRelation)', () => {
  it('uses the effective version of the row\'s own organization', () => {
    cell('agentVersion', row({ agentVersion: '0.60.0', orgId: 'org-2' }), {
      effectiveAgentVersionByOrgId: { 'org-1': '0.50.0', 'org-2': '0.70.0' },
    });
    expect(document.querySelector('[data-agent-version-relation]')!.getAttribute('data-agent-version-relation')).toBe('behind');
  });

  it('draws the plain text, uncoloured, when the organization has no effective version yet', () => {
    cell('agentVersion', row({ agentVersion: '0.110.0' }), { effectiveAgentVersionByOrgId: {} });
    expect(screen.getByTestId(`device-${ID}-agent-version`).textContent).toContain('0.110.0');
    expect(document.querySelector('[data-agent-version-relation]')).toBeNull();
  });

  it('draws the dash, uncoloured, for a network row with an empty version', () => {
    cell('agentVersion', row({ class: 'network', agentVersion: '' }), { effectiveAgentVersionByOrgId: { 'org-1': '0.110.0' } });
    expect(screen.getByTestId(`device-${ID}-agent-version`).textContent).toContain('—');
    expect(document.querySelector('[data-agent-version-relation]')).toBeNull();
  });

  it('draws no "logs silent" pill on a quiet online device (#7067)', () => {
    cell('status', row({ enrolledAt: new Date(Date.now() - 7 * 3_600_000).toISOString() }));
    expect(screen.queryByTestId(`device-${ID}-logs-silent-badge`)).toBeNull();
    expect(cellText()).not.toContain('Logs silent');
  });
});

describe('disk usage (old diskUsage)', () => {
  const disk = (mountPoint: string, usedPercent: number, isOsVolume?: boolean): DeviceDiskUsage => ({
    mountPoint,
    totalGb: 100,
    usedGb: usedPercent,
    freeGb: 100 - usedPercent,
    usedPercent,
    isOsVolume,
  });
  const asRow = (os: string, disks: DeviceDiskUsage[]) => row({ os, disks: disks.map((d, i) => ({ id: String(i), ...d, isOsVolume: d.isOsVolume ?? null })) });
  const shown = (os: string, disks: DeviceDiskUsage[], scope: 'all' | 'os') =>
    // The cell draws the mount points of displayedDisks; the export is the highest of them.
    col('diskUsage', { diskUsageScope: scope }).exportValue?.(asRow(os, disks));

  it('shows each disk with usage and capacity, including cached inventory of an offline device', () => {
    cell('diskUsage', row({ status: 'offline', disks: [{ id: 'c', ...disk('C:\\', 40, true) } as never, { id: 'd', ...disk('D:\\', 90, false) } as never] }));
    const el = screen.getByTestId(`device-${ID}-disk-usage`);
    expect(el).toHaveTextContent('C:\\40%');
    expect(el).toHaveTextContent('D:\\90%');
    expect(screen.getByTitle('C:\\: 40 / 100 GB')).toBeTruthy();
  });

  it('draws the dash for a data-only Windows disk set and for an unflagged one, with the reason on the unflagged', () => {
    cell('diskUsage', asRow('windows', [disk('C:\\', 90, false)]), { diskUsageScope: 'os' });
    expect(screen.getByTestId(`device-${ID}-disk-usage`)).toHaveTextContent('—');
    cleanup();
    cell('diskUsage', asRow('windows', [disk('C:\\', 90)]), { diskUsageScope: 'os' });
    expect(screen.getByTestId(`device-${ID}-disk-usage`)).toHaveTextContent('—');
    expect(within(screen.getByTestId(`device-${ID}-disk-usage`)).getByTitle('The agent has not identified the system disk yet.')).toBeTruthy();
    cleanup();
    cell('diskUsage', asRow('windows', []), { diskUsageScope: 'os' });
    expect(screen.getByTestId(`device-${ID}-disk-usage`)).toHaveTextContent('—');
  });

  it('OS scope: the reported Windows system volume, and nothing when identity is unknown', () => {
    expect(shown('windows', [disk('C:\\', 60, false), disk('D:\\', 90, true)], 'os')).toBe(90);
    expect(shown('windows', [disk('C:\\', 90)], 'os')).toBeNull();
    expect(shown('windows', [disk('C:\\', 60, false), disk('D:\\', 90, true)], 'all')).toBe(90);
  });

  it('OS scope: Linux root, the writable macOS Data volume when there is one, root otherwise', () => {
    const disks = [disk('/', 30), disk('/System/Volumes/Data', 60), disk('/home', 90)];
    expect(shown('linux', disks, 'os')).toBe(30);
    expect(shown('macos', disks, 'os')).toBe(60);
    expect(shown('macos', [disks[0]!], 'os')).toBe(30);
    expect(shown('linux', disks, 'all')).toBe(90);
  });

  it('OS scope: prefers the agent-flagged Linux OS volume over the read-only image root', () => {
    const disks = [disk('/', 100, false), disk('/sysroot', 35, true), disk('/boot', 20, false)];
    expect(shown('linux', disks, 'os')).toBe(35);
    expect(shown('linux', [disk('/', 30), disk('/home', 90)], 'os')).toBe(30);
    expect(shown('linux', [disk('/', 30, false), disk('/home', 90, false)], 'os')).toBe(30);
  });

  it('skips malformed inventory in the cell and the export', () => {
    const valid = disk('/', 99);
    const bad = [
      valid,
      disk('/bad', NaN),
      { ...disk('/missing', 90), mountPoint: null } as unknown as DeviceDiskUsage,
      { ...disk('/empty', 90), totalGb: 0 },
    ];
    expect(displayedDisks(bad, 'all', 'linux')).toEqual([valid]);
    cell('diskUsage', asRow('linux', bad));
    const el = screen.getByTestId(`device-${ID}-disk-usage`);
    expect(el).toHaveTextContent('/99%');
    expect(el).not.toHaveTextContent('/bad');
    expect(el).not.toHaveTextContent('/empty');
    expect(col('diskUsage').exportValue?.(asRow('linux', bad))).toBe(99);
  });
});

describe('attention counts (old attention)', () => {
  const zero = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  const CRIT = ID;
  const TICKETS_ONLY = '33333333-3333-4333-8333-333333333333';

  function respond(status = 200) {
    fetchMock.mockImplementation(async () =>
      status !== 200
        ? ({ ok: false, status, json: async () => ({}) } as unknown as Response)
        : ({
            ok: true,
            status: 200,
            json: async () => ({
              counts: {
                [CRIT]: { alerts: { ...zero, critical: 2, high: 4 }, tickets: 3 },
                [TICKETS_ONLY]: { alerts: zero, tickets: 1 },
              },
            }),
          } as unknown as Response),
    );
  }
  const attentionCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/devices/attention-counts'));

  beforeEach(() => fetchMock.mockReset());

  it('draws the top-severity alert pill and the ticket pill, each linking to the matching tab', async () => {
    respond();
    const { result } = renderHook(() => useDeviceAttentionCounts([CRIT, TICKETS_ONLY], true));
    await waitFor(() => expect(result.current(CRIT).status).toBe('ready'));
    cell('attention', row(), { attention: result.current });
    const alerts = screen.getByTestId(`device-${CRIT}-attention-alerts`);
    expect(alerts.textContent).toBe('2 critical');
    expect(within(alerts).getByRole('link').getAttribute('href')).toBe(`/devices/${CRIT}#alerts`);
    const tickets = screen.getByTestId(`device-${CRIT}-attention-tickets`);
    expect(tickets.textContent).toBe('3 open tickets');
    expect(within(tickets).getByRole('link').getAttribute('href')).toBe(`/devices/${CRIT}#tickets&ticketStatus=group-open`);
    cleanup();
    cell('attention', row({ id: TICKETS_ONLY, rowId: `agent:${TICKETS_ONLY}` }), { attention: result.current });
    expect(screen.getByTestId(`device-${TICKETS_ONLY}-attention-tickets`).textContent).toBe('1 open ticket');
    expect(screen.queryByTestId(`device-${TICKETS_ONLY}-attention-alerts`)).toBeNull();
  });

  it('asks one request for every id of the page', async () => {
    respond();
    const { result } = renderHook(() => useDeviceAttentionCounts([CRIT, TICKETS_ONLY], true));
    await waitFor(() => expect(result.current(CRIT).status).toBe('ready'));
    expect(attentionCalls()).toHaveLength(1);
    const ids = new URL(String(attentionCalls()[0]![0]), 'http://x').searchParams.get('ids')!.split(',');
    expect(ids.sort()).toEqual([CRIT, TICKETS_ONLY].sort());
  });

  it('is loading until the counts arrive', async () => {
    respond();
    const { result } = renderHook(() => useDeviceAttentionCounts([CRIT], true));
    cell('attention', row(), { attention: result.current });
    expect(screen.getByTestId(`device-${CRIT}-attention-loading`)).toBeTruthy();
    await waitFor(() => expect(result.current(CRIT).status).toBe('ready'));
  });

  it('draws a dash silently, with one console warning, when the request fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    respond(500);
    const { result } = renderHook(() => useDeviceAttentionCounts([CRIT], true));
    await waitFor(() => expect(result.current(CRIT).status).toBe('error'));
    cell('attention', row(), { attention: result.current });
    expect(screen.getByTestId(`device-${CRIT}-attention-unavailable`).textContent).toContain('—');
    expect(screen.queryByTestId(`device-${CRIT}-attention-alerts`)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('asks for nothing while disabled', async () => {
    respond();
    renderHook(() => useDeviceAttentionCounts([CRIT], false));
    await new Promise((r) => setTimeout(r, 300));
    expect(attentionCalls()).toHaveLength(0);
  });
});

describe('pt-BR (old ptBR)', () => {
  let pt: typeof t;

  beforeEach(async () => {
    await applyLocale('pt-BR');
    pt = i18n.getFixedT('pt-BR', 'devices');
  });
  afterEach(async () => {
    await applyLocale('en');
  });

  it('translates the default column headers', () => {
    const cols = buildDeviceColumns({ t: pt, timezone: 'UTC' });
    const label = (id: string) => cols.find((c) => c.id === id)!.label;
    expect(label('hostname')).toBe('Dispositivo');
    expect(label('organization')).toBe('Organização');
    expect(label('site')).toBe('Local');
    expect(label('os')).toBe('SO');
    expect(label('role')).toBe('Função');
    expect(label('cpu')).toBe('CPU %');
    expect(label('ram')).toBe('RAM %');
    expect(label('lastSeen')).toBe('Visto por último');
    for (const english of ['Device', 'Organization', 'Site', 'Role']) {
      expect(cols.filter((c) => c.defaultVisible).map((c) => c.label)).not.toContain(english);
    }
  });

  it('translates the status word, the role label and the relative last-seen age', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-11T18:00:00.000Z'));
    const cols = buildDeviceColumns({ t: pt, timezone: 'UTC' });
    const cellOf = (id: string, r: DeviceSummary) => render(<div data-testid="cell">{cols.find((c) => c.id === id)!.cell(r)}</div>);
    cellOf('status', row({ status: 'online' }));
    expect(cellText()).toContain('Online');
    cleanup();
    cellOf('role', row({ deviceRole: 'unknown' }));
    expect(screen.getByLabelText('Desconhecido')).toBeTruthy();
    cleanup();
    cellOf('lastSeen', row({ lastSeenAt: '2026-07-11T17:56:00.000Z' }));
    expect(cellText()).toContain('há 4 min.');
    expect(cellText()).not.toContain('4m ago');
  });
});

describe('row links and tone (old polish)', () => {
  it('keeps the device, organization and site links out of the tab order but real anchors', () => {
    for (const id of ['hostname', 'organization', 'site']) {
      cleanup();
      cell(id, row());
      const link = screen.getByTestId({ hostname: 'device-record-link', organization: 'org-record-link', site: 'site-record-link' }[id]!);
      expect(link).toHaveAttribute('tabindex', '-1');
      expect(link.tagName).toBe('A');
      expect(link).toHaveAttribute('href');
    }
  });

  it('keeps the organization and site links muted and the device link primary (#9033 tone)', () => {
    cell('hostname', row());
    expect(screen.getByTestId('device-record-link')).toHaveClass('text-foreground');
    cleanup();
    cell('organization', row());
    expect(screen.getByTestId('org-record-link')).toHaveClass('text-muted-foreground');
    cleanup();
    cell('site', row());
    expect(screen.getByTestId('site-record-link')).toHaveClass('text-muted-foreground');
  });

  it('lets the organization cell grow past 160px', () => {
    cell('organization', row({ orgName: 'A very long organization name indeed' }));
    const wrapper = screen.getByTestId('org-record-link').closest('span.block') as HTMLElement;
    expect(wrapper.className).not.toContain('max-w-[160px]');
    expect(wrapper).toHaveClass('min-w-0');
    // Only the table limits it, which `ResponsiveTable` draws from `sm:` on: on the card of a phone the row beside it is empty.
    expect(wrapper.className.split(/\s+/).filter((name) => name.includes('max-w-'))).toEqual(['sm:max-w-[min(20rem,25vw)]']);
  });

  it('draws no pill text below 11px (class, status, pending reboot)', () => {
    cell('class', row({ class: 'network' }));
    cell('pendingReboot', row({ pendingReboot: true }));
    cell('status', row());
    expect(document.body.innerHTML).not.toContain('text-[10px]');
    expect(document.body.querySelectorAll('.text-\\[11px\\]').length).toBeGreaterThanOrEqual(2);
  });
});
