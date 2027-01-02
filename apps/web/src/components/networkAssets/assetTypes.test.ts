import { describe, expect, it } from 'vitest';
import { NETWORK_ASSET_APPROVALS, NETWORK_ASSET_TYPES } from '@breeze/shared';
import { expectReadable } from '../../testUtils/themeContrast';
import { approvalStatusConfig, mapAsset, toDetail, typeConfig, type ApiDiscoveryAsset } from './assetTypes';

const REACHABILITY = { state: 'responding', source: 'scan', observedAt: '2026-12-01T10:00:00.000Z' } as const;

/** Every field of an answer of `GET /discovery/assets`. */
const FULL: ApiDiscoveryAsset = {
  id: 'a1',
  assetType: 'Access_Point',
  approvalStatus: 'dismissed',
  isOnline: true,
  hostname: 'ap-1',
  label: 'Lobby',
  ipAddress: '192.0.2.10',
  macAddress: '00:11:22:33:44:55',
  manufacturer: 'Acme',
  openPorts: [{ port: 443, service: 'https' }, 22, { port: 0, service: 'bad' }],
  osFingerprint: 'Linux 5',
  snmpData: { sysName: 'ap-1' },
  responseTimeMs: 1.5,
  linkedDeviceId: 'd1',
  linkSource: 'agent_report',
  typeSource: 'manual',
  detectedAssetType: 'ROUTER',
  linkedDeviceName: 'AP device',
  monitoringEnabled: true,
  discoveryMethods: ['arp', 'snmp'],
  profileId: 'p1',
  profileName: 'Office',
  profileSubnets: ['192.0.2.0/24'],
  notes: 'Behind the desk',
  tags: ['floor 1'],
  lastSeenAt: '2026-12-01T09:00:00.000Z',
  reachability: REACHABILITY,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-12-02T00:00:00.000Z',
};

const MAPPED_FULL = {
  id: 'a1',
  ip: '192.0.2.10',
  mac: '00:11:22:33:44:55',
  hostname: 'ap-1',
  label: 'Lobby',
  type: 'access_point',
  approvalStatus: 'dismissed',
  isOnline: true,
  manufacturer: 'Acme',
  reachability: REACHABILITY,
  lastSeen: '2026-12-01T09:00:00.000Z',
  openPorts: [{ port: 443, service: 'https' }, { port: 22, service: '' }],
  webPages: { state: 'found', pages: [{ port: 443, scheme: 'https', confirmed: false }] },
  osFingerprint: 'Linux 5',
  snmpData: { sysName: 'ap-1' },
  responseTimeMs: 1.5,
  linkedDeviceId: 'd1',
  linkSource: 'agent_report',
  typeSource: 'manual',
  detectedType: 'router',
  linkedDeviceName: 'AP device',
  monitoringEnabled: true,
  discoveryMethods: ['arp', 'snmp'],
  notes: 'Behind the desk',
  tags: ['floor 1'],
  profileId: 'p1',
  profileName: 'Office',
  profileSubnets: ['192.0.2.0/24'],
};

const MAPPED_SPARSE = {
  id: 'a2',
  ip: '—',
  mac: '—',
  hostname: '',
  label: null,
  type: 'unknown',
  approvalStatus: 'pending',
  isOnline: false,
  manufacturer: '—',
  reachability: undefined,
  lastSeen: undefined,
  openPorts: [],
  webPages: { state: 'unchecked', pages: [] },
  osFingerprint: undefined,
  snmpData: undefined,
  responseTimeMs: null,
  linkedDeviceId: undefined,
  linkSource: null,
  typeSource: 'auto',
  detectedType: null,
  linkedDeviceName: undefined,
  monitoringEnabled: false,
  discoveryMethods: undefined,
  notes: null,
  tags: undefined,
  profileId: null,
  profileName: null,
  profileSubnets: null,
};

describe('mapAsset and toDetail', () => {
  it('read a full answer', () => {
    expect(mapAsset(FULL)).toStrictEqual(MAPPED_FULL);
    expect(toDetail(mapAsset(FULL))).toStrictEqual(MAPPED_FULL);
  });

  it('read a sparse answer', () => {
    // Not a sighting: the time the record was made or changed.
    const sparse = { id: 'a2', assetType: 'martian', createdAt: FULL.createdAt, updatedAt: FULL.updatedAt };
    expect(mapAsset(sparse)).toStrictEqual(MAPPED_SPARSE);
    expect(toDetail(mapAsset(sparse))).toStrictEqual({ ...MAPPED_SPARSE, osFingerprint: '—', snmpData: {} });
  });
});

it.each(Object.entries(typeConfig))('the colour of the type %s can be read in both themes', (type, { color }) => {
  expectReadable(type, color, [], ['page', 'card']);
});

it.each(Object.entries(approvalStatusConfig))('the colour of the approval %s, beside it, can be read too', (status, { color }) => {
  expectReadable(status, color, [], ['page', 'card']);
});

it('typeConfig and approvalStatusConfig hold the values of the shared contract', () => {
  expect(Object.keys(typeConfig).sort()).toEqual([...NETWORK_ASSET_TYPES].sort());
  expect(Object.keys(approvalStatusConfig)).toEqual([...NETWORK_ASSET_APPROVALS]);
});
