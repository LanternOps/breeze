/**
 * The server CSV writes what today's Devices export writes (owner ruling
 * 2026-12-13): the same header text, column order, labels, Yes/No booleans,
 * number and date formats and blanks, so no spreadsheet built on today's file
 * changes when the server export replaces it.
 *
 * The expected file below is written by hand from the rules of today's web
 * exporter (`apps/web/src/components/devices/deviceCsvExport.ts`, `buildDevicesCsv`)
 * applied to the same fleet: one agent of each status shape, a network asset
 * and a manual asset.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEVICE_FACTS, DEVICE_LIST_COLUMN_IDS, type DeviceListColumnId, type DeviceSummary } from '@breeze/shared';
import { DEVICE_STATUS_EXPORT_LABELS, deviceListExportBodySchema, devicesToCsv, exportableColumns, UNKNOWN_ORG_LABEL, UNKNOWN_SITE_LABEL } from './export';
import { DEVICE_LIST_PROJECTIONS } from './projections';

const base: Omit<DeviceSummary, 'rowId' | 'id' | 'class' | 'hostname' | 'status'> = {
  orgId: '00000000-0000-4000-8000-0000000000a1', orgName: 'Org A',
  siteId: '00000000-0000-4000-8000-0000000000b1', siteName: 'HQ',
  agentId: null, displayName: null, os: null, osVersion: null, osBuild: null, architecture: null, deviceRole: null,
  isHeadless: null, pendingReboot: null, cpuPercent: null, ramPercent: null, batteryStatus: null, cpuModel: null,
  cpuCores: null, ramTotalMb: null, diskTotalGb: null, serialNumber: null, productSku: null, hardwareModel: null,
  lastSeenAt: null, enrolledAt: null, agentVersion: null, watchdogVersion: null, helperVersion: null,
  agentServerUrl: null, wanIp: null, lanIp: null, tags: [], lastUser: null, uptimeSeconds: null, desktopAccess: null,
  activeVpns: null, reliabilityScore: null, hardwareHealth: null, linkGroupId: null, linkGroupRole: null,
};
const row = (n: number, cls: DeviceSummary['class'], values: Partial<DeviceSummary> & Pick<DeviceSummary, 'hostname' | 'status'>): DeviceSummary => {
  const id = `00000000-0000-4000-8000-00000000000${n}`;
  return { ...base, rowId: `${cls}:${id}`, id, class: cls, ...values };
};

const FLEET: DeviceSummary[] = [
  row(1, 'agent', {
    hostname: 'fd-01', displayName: 'Front Desk', status: 'online',
    os: 'windows', osVersion: 'Windows 11 Pro 23H2', osBuild: '22631.4460', architecture: 'x64', deviceRole: 'workstation',
    isHeadless: false, pendingReboot: true, cpuPercent: 37.456, ramPercent: 61.04, batteryStatus: { present: true, percent: 81 },
    cpuModel: 'Intel Core i5', cpuCores: 6, ramTotalMb: 16384, diskTotalGb: 512,
    lastSeenAt: '2026-12-01T10:00:00.000Z', enrolledAt: '2026-01-02T03:04:05.000Z',
    agentVersion: '0.132.1', watchdogVersion: ' 0.132.1 ', helperVersion: '0.132.0',
    agentServerUrl: 'https://rmm.example.com/api', wanIp: '203.0.113.5', lanIp: '192.0.2.10',
    tags: ['a', 'b'], lastUser: 'user1', uptimeSeconds: 3600, desktopAccess: { mode: 'user_session' },
    reliabilityScore: 87, hardwareHealth: 'healthy',
    activeVpns: [
      { provider: 'wireguard', active: true, interfaceName: 'wg0' },
      { provider: 'tailscale', active: true, interfaceName: 'utun3' },
      { provider: 'zerotier', active: false, interfaceName: '' },
      { provider: 'wireguard', active: true, interfaceName: 'wg1' },
      { provider: 'tailscale', active: true, interfaceName: 'utun3' },
    ],
    serialNumber: 'SN123', productSku: 'SKU-1', hardwareModel: 'OptiPlex 7060', warrantyEndDate: '2027-03-31',
  }),
  row(2, 'agent', {
    hostname: 'mac-02', status: 'offline', os: 'macos', osVersion: '14.4.1', pendingReboot: false,
    cpuPercent: 12.3, ramPercent: 40, uptimeSeconds: 7200, agentServerUrl: 'not a url', activeVpns: [
      { provider: 'openvpn', active: false, interfaceName: '' },
    ],
    batteryStatus: { present: false, percent: 0 }, warrantyEndDate: null,
  }),
  row(3, 'agent', {
    hostname: 'srv-03', status: 'online', os: 'linux', osVersion: 'ubuntu 22.04.4 LTS', deviceRole: 'server',
    isHeadless: true, cpuPercent: null, ramPercent: 100.7, reliabilityScore: 0, activeVpns: [],
    warrantyEndDate: '2026-12-31T00:00:00Z',
  }),
  row(4, 'network', {
    hostname: 'printer-3f', status: 'online', assetType: 'printer', model: 'LaserJet', source: 'scan',
    lanIp: '192.0.2.50', lastSeenAt: '2026-12-02T08:00:00.000Z', enrolledAt: '2026-11-01T00:00:00.000Z',
    tags: ['floor-3'], warrantyEndDate: null,
  }),
  row(5, 'manual', {
    hostname: 'Closet NAS', displayName: 'Closet NAS', status: 'unknown', assetType: 'nas', model: 'DS920',
    siteId: null, siteName: null, serialNumber: 'M-77', assetTag: 'T-9', location: 'Closet',
    enrolledAt: '2026-10-10T10:10:10.000Z', warrantyEndDate: null,
  }),
];

/** Every column the server writes, hostname deliberately not first: the file still starts with it. */
const COLUMNS = DEVICE_LIST_COLUMN_IDS.filter((id): id is DeviceListColumnId => !['hostname', 'attention', 'diskUsage'].includes(id));

const EXPECTED = [
  ['Device', 'Hostname', 'Class', 'Type', 'Organization', 'Site', 'OS', 'OS Version', 'OS Build', 'Architecture', 'Role', 'Headless',
    'Status', 'Pending Reboot', 'CPU %', 'RAM %', 'Power (%)', 'CPU Model', 'Cores', 'RAM (MB)', 'Disk (GB)', 'Last Seen',
    'Agent Version', 'Watchdog Version', 'Assist version', 'Server', 'WAN IP', 'LAN IP', 'Tags', 'Last User', 'Uptime (s)',
    'Enrolled', 'Desktop Access', 'Reliability', 'Hardware', 'VPN', 'Serial', 'Product Number', 'Model', 'Warranty Ends',
    'Asset Tag', 'Location', 'Source'],
  ['Front Desk', 'fd-01', 'Agent', '', 'Org A', 'HQ', 'Windows', 'Windows 11 Pro 23H2', '22631.4460', 'x64', 'Workstation', 'No',
    'Online', 'Yes', '37.5', '61', '81', 'Intel Core i5', '6', '16384', '512', '2026-12-01T10:00:00.000Z',
    '0.132.1', '0.132.1', '0.132.0', 'rmm.example.com', '203.0.113.5', '192.0.2.10', 'a, b', 'user1', '3600',
    '2026-01-02T03:04:05.000Z', 'user_session', '87', 'healthy', 'Tailscale, WireGuard, WireGuard, ZeroTier', 'SN123', 'SKU-1',
    'OptiPlex 7060', '2027-03-31', '', '', ''],
  ['mac-02', 'mac-02', 'Agent', '', 'Org A', 'HQ', 'macOS', 'macOS 14.4.1', '', '', 'Unknown', '',
    'Offline', '', '', '', '', '', '', '', '', '',
    '', '', '', '', '', '', '', '', '',
    '', '', '', '', 'OpenVPN', '', '', '', '', '', '', ''],
  ['srv-03', 'srv-03', 'Agent', '', 'Org A', 'HQ', 'Linux', 'Ubuntu 22.04.4 LTS', '', '', 'Server', 'Yes',
    'Online', '', '', '100', '', '', '', '', '', '',
    '', '', '', '', '', '', '', '', '',
    '', '', '0', '', '', '', '', '', '2026-12-31T00:00:00.000Z', '', '', ''],
  ['printer-3f', 'printer-3f', 'Network', 'Printer', 'Org A', 'HQ', '', '', '', '', '', '',
    'Online', '', '', '', '', '', '', '', '', '2026-12-02T08:00:00.000Z',
    '', '', '', '', '', '192.0.2.50', 'floor-3', '', '',
    '2026-11-01T00:00:00.000Z', '', '', '', '', '', '', '', '', '', '', 'scan'],
  ['Closet NAS', 'Closet NAS', 'Manual', 'NAS', 'Org A', 'Unknown Site', '', '', '', '', '', '',
    'Unknown', '', '', '', '', '', '', '', '', '',
    '', '', '', '', '', '', '', '', '',
    '2026-10-10T10:10:10.000Z', '', '', '', '', 'M-77', '', '', '', 'T-9', 'Closet', ''],
].map((cells) => cells.map((cell) => `"${cell}"`).join(',')).join('\n');

const Q = { scope: {}, class: 'agent', page: 1, pageSize: 50 };

describe('custom-field columns and unknown metrics (#14305, #14306)', () => {
  it('writes a requested custom-field column after the catalog columns, blank when the device has no value', () => {
    const [frontDesk, mac] = FLEET;
    const csv = devicesToCsv(exportableColumns(['status', 'custom.qa_tag', 'custom.seats']), [
      { ...frontDesk!, customFields: { qa_tag: 'TAG-001', seats: 4, retired: false } },
      { ...mac!, customFields: {} },
      row(7, 'agent', { hostname: 'no-key', status: 'online' }),
    ]);
    expect(csv).toBe([
      '"Device","Hostname","Status","qa_tag","seats"',
      '"Front Desk","fd-01","Online","TAG-001","4"',
      '"mac-02","mac-02","Offline","",""',
      '"no-key","no-key","Online","",""',
    ].join('\n'));
  });

  describe("a custom column's name and choice labels", () => {
    const [orgA, orgB, orgC] = ['a1', 'a2', 'a3'].map((end) => `00000000-0000-4000-8000-0000000000${end}`) as [string, string, string];
    const [p1, p2] = ['b1', 'b2'].map((end) => `00000000-0000-4000-8000-0000000000${end}`) as [string, string];
    const tier = (owner: { orgId: string } | { partnerId: string }, name: string, label: string) => ({
      fieldKey: 'tier', name, type: 'dropdown', orgId: null, partnerId: null, options: { choices: [{ label, value: 'g1' }] }, ...owner,
    });
    const device = (n: number, orgId: string) => row(n, 'agent', { hostname: `d${n}`, status: 'online', orgId, customFields: { tier: 'g1' } });
    const partnerByOrg = new Map([[orgA, p1], [orgB, p1], [orgC, p2]]);
    const lines = (rows: DeviceSummary[], definitions: ReturnType<typeof tier>[]) =>
      devicesToCsv(exportableColumns(['custom.tier']), rows, { definitions, partnerByOrg }).split('\n');

    it("come from the row's partner's definition, never another partner's", () => {
      // The other partner's definition sorts first.
      const definitions = [tier({ partnerId: p2 }, 'Account Level', 'Gold'), tier({ partnerId: p1 }, 'Support Tier', 'Bronze')];
      expect(lines([device(1, orgA), device(2, orgB)], definitions)).toEqual(['"Device","Hostname","Support Tier"', '"d1","d1","Bronze"', '"d2","d2","Bronze"']);
      expect(lines([device(3, orgC)], definitions)).toEqual(['"Device","Hostname","Account Level"', '"d3","d3","Gold"']);
    });

    it('head the column with the key when the rows\' definitions disagree on the name, and with the name when they agree', () => {
      const rows = [device(1, orgA), device(3, orgC)];
      expect(lines(rows, [tier({ partnerId: p2 }, 'Account Level', 'Gold'), tier({ partnerId: p1 }, 'Support Tier', 'Bronze')]))
        .toEqual(['"Device","Hostname","tier"', '"d1","d1","Bronze"', '"d3","d3","Gold"']);
      expect(lines(rows, [tier({ partnerId: p2 }, 'Tier', 'Gold'), tier({ partnerId: p1 }, 'Tier', 'Bronze')]))
        .toEqual(['"Device","Hostname","Tier"', '"d1","d1","Bronze"', '"d3","d3","Gold"']);
    });

    it("come from the organization's own definition where it has one", () => {
      expect(lines([device(1, orgA), device(2, orgB)], [tier({ orgId: orgA }, 'Tier', 'Silver'), tier({ orgId: orgB }, 'Tier', 'Bronze')]))
        .toEqual(['"Device","Hostname","Tier"', '"d1","d1","Silver"', '"d2","d2","Bronze"']);
    });

    it('fall back to the stored value where no definition applies to the row', () => {
      expect(lines([device(1, orgA)], [tier({ partnerId: p2 }, 'Account Level', 'Gold')])[1]).toBe('"d1","d1","g1"');
    });

    it('head a column with no applicable definition by the name every readable definition agrees on, else the key', () => {
      expect(lines([], [tier({ partnerId: p1 }, 'Support Tier', 'Bronze')])).toEqual(['"Device","Hostname","Support Tier"']);
      expect(lines([], [tier({ partnerId: p1 }, 'Support Tier', 'Bronze'), tier({ partnerId: p2 }, 'Account Level', 'Gold')])).toEqual(['"Device","Hostname","tier"']);
    });
  });

  it('writes custom-field columns before the page columns read from projections, each under its own header (#14311)', () => {
    const csv = devicesToCsv(
      exportableColumns(['custom.qa_tag', 'cpu']),
      [row(6, 'agent', { hostname: 'both', status: 'online', cpuPercent: null, customFields: { qa_tag: 'TAG-001' }, projections: { software: { version: '10.0' } } })],
      {},
      [{ header: 'Version', projection: 'software', field: 'version' }],
    );
    expect(csv).toBe('"Device","Hostname","qa_tag","CPU %","Version"\n"both","both","TAG-001","","10.0"');
  });

  it('writes a boolean custom field as Yes/No', () => {
    const csv = devicesToCsv(exportableColumns(['custom.retired']), [row(8, 'agent', { hostname: 'b', status: 'online', customFields: { retired: false } })]);
    expect(csv).toBe('"Device","Hostname","retired"\n"b","b","No"');
  });

  it('writes an online agent with no CPU or RAM sample as empty cells, not 0', () => {
    const csv = devicesToCsv(exportableColumns(['cpu', 'ram']), [row(9, 'agent', { hostname: 'n', status: 'online', cpuPercent: null, ramPercent: null })]);
    expect(csv).toBe('"Device","Hostname","CPU %","RAM %"\n"n","n","",""');
  });

  it('keeps a real 0 sample as 0', () => {
    const csv = devicesToCsv(exportableColumns(['cpu']), [row(10, 'agent', { hostname: 'z', status: 'online', cpuPercent: 0 })]);
    expect(csv).toBe('"Device","Hostname","CPU %"\n"z","z","0"');
  });

  it('refuses a malformed custom column id', () => {
    expect(deviceListExportBodySchema.safeParse({ query: Q, columns: ['custom.Bad Key'] }).success).toBe(false);
    expect(deviceListExportBodySchema.safeParse({ query: Q, columns: ['custom.qa_tag'] }).success).toBe(true);
    // A field key is at most 100 characters.
    expect(deviceListExportBodySchema.safeParse({ query: Q, columns: [`custom.${'a'.repeat(100)}`] }).success).toBe(true);
    expect(deviceListExportBodySchema.safeParse({ query: Q, columns: [`custom.${'a'.repeat(101)}`] }).success).toBe(false);
  });
});

describe("device list CSV matches today's Devices export", () => {
  it('writes the same file for the fixture fleet', () => {
    expect(devicesToCsv(exportableColumns(COLUMNS), FLEET)).toBe(EXPECTED);
  });

  it("writes Attention as today's export does: open alerts by severity then tickets, blank with nothing open or off agents (#14049)", () => {
    const empty = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
    const [frontDesk, mac, srv, printer] = FLEET;
    const csv = devicesToCsv(exportableColumns(['attention']), [frontDesk!, mac!, srv!, printer!], {
      attention: {
        [frontDesk!.id]: { alerts: { ...empty, high: 1, critical: 2 }, tickets: 3 },
        [srv!.id]: { alerts: { ...empty, info: 4 }, tickets: 0 },
        [printer!.id]: { alerts: { ...empty, critical: 9 }, tickets: 9 },
      },
    });
    expect(csv).toBe([
      '"Device","Hostname","Attention"',
      '"Front Desk","fd-01","alerts: critical 2, high 1; tickets: 3"',
      '"mac-02","mac-02",""',
      '"srv-03","srv-03","alerts: info 4"',
      '"printer-3f","printer-3f",""',
    ].join('\n'));
  });

  it('a column order is kept after the forced leading Device column, and Device is never written twice', () => {
    const csv = devicesToCsv(exportableColumns(['status', 'hostname', 'class']), FLEET.slice(0, 1));
    expect(csv).toBe('"Device","Hostname","Status","Class"\n"Front Desk","fd-01","Online","Agent"');
  });

  it("a missing organization name and an unknown status write today's fallbacks", () => {
    const csv = devicesToCsv(exportableColumns(['organization', 'status']), [
      row(6, 'agent', { hostname: 'x', status: 'something-new', orgName: '' }),
    ]);
    expect(csv).toBe('"Device","Hostname","Organization","Status"\n"x","x","Unknown Org","something-new"');
  });

  it('formula-leading cells are still neutralized', () => {
    const csv = devicesToCsv(exportableColumns(['lastUser']), [row(7, 'agent', { hostname: '=cmd|calc', status: 'online', lastUser: '@SUM(A1)' })]);
    expect(csv).toBe(`"Device","Hostname","Last User"\n"'=cmd|calc","'=cmd|calc","'@SUM(A1)"`);
  });

  it("the English labels are the web's en locale strings", () => {
    const en = JSON.parse(readFileSync(resolve(__dirname, '../../../../web/src/locales/en/devices.json'), 'utf8')) as {
      deviceList: { statuses: { full: Record<string, string> } };
      devicesPage: { unknownOrg: string; unknownSite: string };
    };
    expect(DEVICE_STATUS_EXPORT_LABELS).toEqual(en.deviceList.statuses.full);
    expect(UNKNOWN_ORG_LABEL).toBe(en.devicesPage.unknownOrg);
    expect(UNKNOWN_SITE_LABEL).toBe(en.devicesPage.unknownSite);
  });
});

describe('the Status cell', () => {
  const status = (values: Partial<DeviceSummary> & Pick<DeviceSummary, 'status'>) =>
    devicesToCsv(exportableColumns(['status']), [row(1, 'agent', { hostname: 'h', ...values })]).split('\n')[1];
  const running = new Date(Date.now() + 3_600_000).toISOString();

  it('writes Maintenance while the lease runs, as the badge does, and the real state once it ended', () => {
    expect(status({ status: 'online', maintenanceUntil: running })).toBe('"h","h","Maintenance"');
    expect(status({ status: 'online', maintenanceUntil: new Date(Date.now() - 1000).toISOString() })).toBe('"h","h","Online"');
    expect(status({ status: 'maintenance', maintenanceUntil: null })).toBe('"h","h","Maintenance"');
  });

  it('keeps Removed and Quarantined', () => {
    expect(status({ status: 'decommissioned', maintenanceUntil: running })).toBe('"h","h","Removed"');
    expect(status({ status: 'quarantined', maintenanceUntil: running })).toBe('"h","h","Quarantined"');
  });
});

describe('the security facts in the file (#15690)', () => {
  const NAMES = [
    ...DEVICE_FACTS.security.fields.map(({ key }) => key.slice('securityStatus.'.length)),
    // The page fields on the report's JSON say the same.
    'encryptionStatus', 'encryptionMethod', 'passwordPolicyCompliant', 'localAccounts', 'adminAccounts',
  ];
  /** The cells of one row whose report is `over`, by fact. */
  function cells(over: Record<string, unknown>, cls: DeviceSummary['class'] = 'agent'): Record<string, string> {
    const values = { ...DEVICE_LIST_PROJECTIONS.securityStatus!.empty, ...over };
    const csv = devicesToCsv(exportableColumns(['hostname']), [row(1, cls, { hostname: 'h', status: 'online', projections: { securityStatus: values } })], {},
      NAMES.map((field) => ({ header: field, projection: 'securityStatus', field })));
    const [header, line] = csv.split('\n').map((text) => text.slice(1, -1).split('","'));
    return Object.fromEntries(header!.map((name, i) => [name, line![i]!]).filter(([name]) => NAMES.includes(name!)));
  }
  const each = (value: string) => Object.fromEntries(NAMES.map((name) => [name, value]));

  it('each fact exports Not reported, Unknown or its value', () => {
    // No report: the two facts that are known anyway keep their yes or no.
    for (const cls of ['agent', 'network', 'manual'] as const) {
      expect(cells({}, cls), cls).toEqual({ ...each('Not reported'), reported: 'No', recoveryKeyEscrowed: 'No' });
    }
    expect(cells({ recoveryKeyEscrowed: true })).toMatchObject({ provider: 'Not reported', recoveryKeyEscrowed: 'Yes' });
    // A report without the values.
    expect(cells({ reported: true })).toEqual({ ...each('Unknown'), reported: 'Yes', recoveryKeyEscrowed: 'No' });
    expect(cells({
      reported: true, provider: { id: 'sophos', name: 'Sophos', vendor: 'Sophos' }, antivirusStatus: 'unprotected', realTimeProtection: false,
      threatsDetected: 3, firewallEnabled: true, encryptionStatus: 'partial', encryptionMethod: 'luks', recoveryKeyEscrowed: true,
      passwordPolicyCompliant: false, localAccounts: 0, adminAccounts: 2,
    })).toEqual({
      reported: 'Yes', provider: 'Sophos', antivirusStatus: 'unprotected', realTimeProtection: 'No', threatsDetected: '3', firewallEnabled: 'Yes',
      encryptionStatus: 'partial', encryptionMethod: 'luks', recoveryKeyEscrowed: 'Yes', passwordPolicyCompliant: 'No', localAccounts: '0', adminAccounts: '2',
    });
  });

  it('0 threats export as None reported', () => {
    expect(cells({ reported: true, threatsDetected: 0 }).threatsDetected).toBe('None reported');
    // Another count of 0 is a count.
    expect(cells({ reported: true, localAccounts: 0, adminAccounts: 0 })).toMatchObject({ localAccounts: '0', adminAccounts: '0' });
  });
});
