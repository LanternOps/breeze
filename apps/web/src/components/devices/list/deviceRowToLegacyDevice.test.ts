import { describe, expect, it } from 'vitest';
import type { DeviceSummary } from '@breeze/shared';
import { deviceRowToLegacyDevice } from './deviceRowToLegacyDevice';

const ID = '11111111-1111-4111-8111-111111111111';

const base: DeviceSummary = {
  rowId: `agent:${ID}`, id: ID, class: 'agent', orgId: 'org-1', orgName: 'Org One', siteId: null, siteName: null,
  agentId: 'a1', hostname: 'host-1', displayName: 'Front desk', status: 'maintenance', os: 'linux', osVersion: '22.04',
  osBuild: '5.15', architecture: 'x86_64', deviceRole: 'server', isHeadless: true, pendingReboot: true, cpuPercent: 12,
  ramPercent: null, batteryStatus: null, cpuModel: null, cpuCores: null, ramTotalMb: null, diskTotalGb: null,
  serialNumber: 'SN1', productSku: null, hardwareModel: null, lastSeenAt: '2026-12-01T00:00:00.000Z', enrolledAt: null,
  agentVersion: '1.2.3', watchdogVersion: null, helperVersion: '0.9', agentServerUrl: null, wanIp: '198.51.100.7',
  lanIp: null, tags: ['a'], lastUser: 'jdoe', uptimeSeconds: 60, desktopAccess: null, activeVpns: null,
  reliabilityScore: null, hardwareHealth: null, linkGroupId: 'lg-1', linkGroupRole: 'host',
};

describe('deviceRowToLegacyDevice', () => {
  it('carries the maintenance lease, which the card and the page handlers read', () => {
    const maintenanceUntil = '2026-12-24T12:00:00.000Z';
    expect(deviceRowToLegacyDevice({ ...base, maintenanceUntil }).maintenanceUntil).toBe(maintenanceUntil);
    expect(deviceRowToLegacyDevice(base).maintenanceUntil).toBeNull();
  });

  it('carries what the page handlers read: identity, class, status, organization, site and link group', () => {
    const d = deviceRowToLegacyDevice(base);
    expect(d).toMatchObject({
      id: ID,
      deviceClass: 'agent',
      hostname: 'host-1',
      displayName: 'Front desk',
      status: 'maintenance',
      os: 'linux',
      osVersion: '22.04',
      orgId: 'org-1',
      orgName: 'Org One',
      siteId: '',
      siteName: '',
      lastSeen: '2026-12-01T00:00:00.000Z',
      agentVersion: '1.2.3',
      cpuPercent: 12,
      ramPercent: null, // no sample stays unknown, never 0 (#14306)
      isHeadless: true,
      pendingReboot: true,
      serialNumber: 'SN1',
      linkGroupId: 'lg-1',
      linkGroupRole: 'host',
      tags: ['a'],
      lastUser: 'jdoe',
      wanIp: '198.51.100.7',
    });
  });

  it('turns absent text into the empty values the old row uses', () => {
    const d = deviceRowToLegacyDevice({ ...base, displayName: null, os: null, osVersion: null, lastSeenAt: null, agentVersion: null, lastUser: null });
    expect(d.displayName).toBeUndefined();
    expect(d.os).toBe('');
    expect(d.osVersion).toBe('');
    expect(d.lastSeen).toBe('');
    expect(d.agentVersion).toBe('');
    expect(d.lastUser).toBeUndefined();
  });

  it('keeps only the link roles the old row knows and reads a missing pending reboot as false', () => {
    const d = deviceRowToLegacyDevice({ ...base, linkGroupRole: 'something-else', pendingReboot: null });
    expect(d.linkGroupRole).toBeNull();
    expect(d.pendingReboot).toBe(false);
  });
});
