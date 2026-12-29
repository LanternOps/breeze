import '@/lib/i18n';

import { describe, expect, it } from 'vitest';

import { mapAsset, toDetail, type ApiDiscoveryAsset } from './DiscoveredAssetList';

// These guard the load-bearing transform seam for #1731: the API now projects
// snmpData, but the modal is fed through mapAsset → toDetail. If either transform
// drops snmpData/discoveryMethods, the SNMP card silently regresses to empty with
// no type error — exactly the bug class this PR fixes. The API test proves the
// server emits the fields and the modal test proves it renders an AssetDetail that
// has them; these tests prove the middle carries them through.

const apiAsset: ApiDiscoveryAsset = {
  id: 'asset-1',
  assetType: 'switch',
  approvalStatus: 'pending',
  isOnline: true,
  hostname: 'core-sw-01',
  ipAddress: '10.0.2.1',
  macAddress: 'aa:bb:cc:dd:ee:ff',
  manufacturer: 'Cisco',
  openPorts: [],
  snmpData: { sysName: 'core-sw-01', sysDescr: 'Cisco IOS', sysObjectId: '1.3.6.1.4.1.9.1.1' },
  discoveryMethods: ['ping', 'snmp'],
  lastSeenAt: '2026-06-22T00:00:00.000Z',
};

describe('DiscoveredAssetList transforms — snmpData seam (#1731)', () => {
  it('mapAsset carries snmpData and discoveryMethods through from the API DTO', () => {
    const mapped = mapAsset(apiAsset);
    expect(mapped.snmpData).toEqual(apiAsset.snmpData);
    expect(mapped.discoveryMethods).toEqual(['ping', 'snmp']);
  });

  it('toDetail preserves snmpData for the detail modal', () => {
    const detail = toDetail(mapAsset(apiAsset));
    expect(detail.snmpData).toEqual(apiAsset.snmpData);
    expect(detail.discoveryMethods).toEqual(['ping', 'snmp']);
  });

  it('toDetail coerces missing snmpData to an empty object (no undefined leak)', () => {
    const detail = toDetail(mapAsset({ ...apiAsset, snmpData: null }));
    expect(detail.snmpData).toEqual({});
  });
});

it('mapAsset carries typeSource and detectedType through', () => {
  const mapped = mapAsset({
    id: 'a1', assetType: 'router', typeSource: 'manual', detectedAssetType: 'workstation'
  } as any);
  expect(mapped.typeSource).toBe('manual');
  expect(mapped.detectedType).toBe('workstation');
});

it('mapAsset defaults typeSource to auto and detectedType to null when absent', () => {
  const mapped = mapAsset({ id: 'a2', assetType: 'server' } as any);
  expect(mapped.typeSource).toBe('auto');
  expect(mapped.detectedType).toBe(null);
});

it('mapAsset falls back to unknown for an unrecognized detectedAssetType', () => {
  const mapped = mapAsset({ id: 'a3', assetType: 'server', detectedAssetType: 'martian-device' } as any);
  expect(mapped.detectedType).toBe('unknown');
});

it('mapAsset defends an invalid typeSource string to auto', () => {
  const mapped = mapAsset({ id: 'a4', assetType: 'server', typeSource: 'garbage' } as any);
  expect(mapped.typeSource).toBe('auto');
});

it('mapAsset preserves a manual typeSource', () => {
  const mapped = mapAsset({ id: 'a5', assetType: 'server', typeSource: 'manual' } as any);
  expect(mapped.typeSource).toBe('manual');
});

it.each([
  ['a string', 'junk', []],
  ['an object', { port: 80 }, []],
  ['a number', 80, []],
  ['a list with bad entries', [null, 'x', {}, [], { port: '80' }, { port: 0 }, { port: 443, service: 5 }, 22], [{ port: 443, service: '' }, { port: 22, service: '' }]],
])('reads open ports that are %s without a failure', (_what, openPorts, expected) => {
  expect(mapAsset({ ...apiAsset, openPorts } as unknown as Parameters<typeof mapAsset>[0]).openPorts).toEqual(expected);
});

it('preserves API reachability through the list-to-peek transform', () => {
  const reachability = { state: 'responding', source: 'snmp', observedAt: '2026-09-15T10:00:00Z', lastKnown: null } as const;
  expect(toDetail(mapAsset({ ...apiAsset, reachability })).reachability).toEqual(reachability);
});

it('preserves agent-reported BMC provenance through both asset transforms', () => {
  const mapped = mapAsset({ id: 'bmc-1', ipAddress: '192.0.2.10', linkedDeviceId: 'dev-9', linkSource: 'agent_report' });
  expect(mapped.linkSource).toBe('agent_report');
  expect(toDetail(mapped).linkSource).toBe('agent_report');
});
