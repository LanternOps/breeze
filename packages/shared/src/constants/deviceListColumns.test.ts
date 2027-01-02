import { describe, it, expect } from 'vitest';
import {
  DEVICE_LIST_COLUMN_IDS,
  DEVICE_LIST_SORT,
  DEVICE_LIST_PROJECTION_SORT_KEYS,
  DEVICE_LIST_SORT_KEYS,
  DEVICE_LIST_CLASS_SORT_KEYS,
  deviceListSortKeyAllowed,
  isDeviceListSortKey,
} from './deviceListColumns';
import { DEVICE_LIST_SECURITY_STATUS_SORT_KEYS } from './deviceListSecurityStatus';
import { DEVICE_FACT_FAMILIES, DEVICE_FACTS } from '../deviceFacts';

describe('DEVICE_LIST_SORT', () => {
  it('every DEVICE_LIST_COLUMN_IDS entry has a DEVICE_LIST_SORT entry', () => {
    for (const id of DEVICE_LIST_COLUMN_IDS) expect(DEVICE_LIST_SORT[id], id).toBeDefined();
    expect(Object.keys(DEVICE_LIST_SORT).sort()).toEqual([...DEVICE_LIST_COLUMN_IDS].sort());
  });
  it('every lostSort reason is non-empty', () => {
    const lost = Object.entries(DEVICE_LIST_SORT).filter(([, v]) => 'lostSort' in v);
    expect(lost.map(([k]) => k).sort()).toEqual(['attention', 'diskUsage', 'vpn']);
    for (const [, v] of lost) expect((v as { lostSort: string }).lostSort.trim().length).toBeGreaterThan(0);
  });
  it('DEVICE_LIST_SORT_KEYS equals the keys of non-lostSort entries', () => {
    const keys = Object.values(DEVICE_LIST_SORT).flatMap((v) => ('key' in v ? [v.key] : []));
    expect([...DEVICE_LIST_SORT_KEYS].sort()).toEqual(keys.sort());
  });
  it('isDeviceListSortKey accepts a projection sort key, which is never a column key', () => {
    expect(DEVICE_LIST_PROJECTION_SORT_KEYS).toEqual([
      'software.app.version',
      'patch.attention',
      'patch.pending',
      'patch.critical',
      'patch.failed',
      'patch.approved',
      'patch.awaitingApproval',
      'patch.os',
      'patch.thirdParty',
      'patch.staleImages',
      'patch.lastActivity',
      'patch.lastInstalledAt',
      'patch.lastScannedAt',
      'quarantine.at',
      'managementPosture.status',
      'managementPosture.version',
      'managementPosture.scannedAt',
      'onedrive.signedIn',
      'onedrive.filesOnDemandOn',
      'onedrive.kfmRedirected',
      'onedrive.kfmShare',
      'onedrive.mountedCount',
      'onedrive.entitledCount',
      'onedrive.driftCount',
      'onedrive.lastReportedAt',
      'fleetFinding.lastSeenAt',
      'fleetFinding.firstSeenAt',
      'fleetFinding.sourceKind',
      ...DEVICE_LIST_SECURITY_STATUS_SORT_KEYS,
      'oemUpdate.state',
      'oemUpdate.lane',
      'oemUpdate.lastAttemptAt',
      'oemUpdate.lastSuccessAt',
    ]);
    for (const key of DEVICE_LIST_PROJECTION_SORT_KEYS) {
      expect(isDeviceListSortKey(key)).toBe(true);
      expect((DEVICE_LIST_SORT_KEYS as readonly string[]).includes(key)).toBe(false);
    }
    expect(isDeviceListSortKey('software.app')).toBe(false);
    for (const unknown of ['patch.unknown', 'patch', 'patch.attention.x', 'managementPosture.detected', 'managementPosture', 'oemUpdate.unknown', 'oemUpdate']) {
      expect(isDeviceListSortKey(unknown)).toBe(false);
    }
  });
  it('isDeviceListSortKey accepts column keys and custom.<key> only', () => {
    expect(isDeviceListSortKey('hostname')).toBe(true);
    expect(isDeviceListSortKey('custom.my_field')).toBe(true);
    expect(isDeviceListSortKey('custom.My-Field')).toBe(false);
    expect(isDeviceListSortKey('custom.')).toBe(false);
    expect(isDeviceListSortKey('attention')).toBe(false);
    expect(isDeviceListSortKey('bogus')).toBe(false);
  });
});

describe('deviceListSortKeyAllowed', () => {
  it('agents sort by every column key but the asset-only ones; network, manual and all by their own subset', () => {
    const assetOnly = ['type', 'assetTag', 'location', 'source'];
    for (const key of DEVICE_LIST_SORT_KEYS) {
      expect(deviceListSortKeyAllowed('agent', key), key).toBe(!assetOnly.includes(key));
    }
    expect([...DEVICE_LIST_CLASS_SORT_KEYS.agent].sort()).toEqual(
      DEVICE_LIST_SORT_KEYS.filter((key) => !assetOnly.includes(key)).sort(),
    );
    expect(deviceListSortKeyAllowed('agent', 'custom.cost_center')).toBe(true);
    expect(deviceListSortKeyAllowed('agent', 'software.app.version')).toBe(true);
    expect(deviceListSortKeyAllowed('all', 'hostname')).toBe(true);
    expect(deviceListSortKeyAllowed('all', 'os')).toBe(false);
    expect(deviceListSortKeyAllowed('all', 'custom.cost_center')).toBe(false);
    expect(deviceListSortKeyAllowed('network', 'source')).toBe(true);
    expect(deviceListSortKeyAllowed('manual', 'source')).toBe(false);
    expect(deviceListSortKeyAllowed('manual', 'assetTag')).toBe(true);
    // The union's keys are common to every class.
    for (const key of DEVICE_LIST_CLASS_SORT_KEYS.all) {
      expect(DEVICE_LIST_CLASS_SORT_KEYS.network).toContain(key);
      expect(DEVICE_LIST_CLASS_SORT_KEYS.manual).toContain(key);
    }
  });

  it("class all takes a fact family's sort keys only when asked", () => {
    const factSortKeys = DEVICE_FACT_FAMILIES.flatMap((family) => [...DEVICE_FACTS[family].sortKeys]);
    expect(factSortKeys).toEqual(expect.arrayContaining(['onedrive.signedIn', 'onedrive.kfmShare', 'securityStatus.riskLevel']));
    for (const key of factSortKeys) {
      expect(deviceListSortKeyAllowed('all', key), key).toBe(false);
      expect(deviceListSortKeyAllowed('all', key, {}), key).toBe(false);
      expect(deviceListSortKeyAllowed('all', key, { factSorts: false }), key).toBe(false);
      expect(deviceListSortKeyAllowed('all', key, { factSorts: true }), key).toBe(true);
      // The asset classes have no fact, and agents take the key either way.
      expect(deviceListSortKeyAllowed('network', key, { factSorts: true }), key).toBe(false);
      expect(deviceListSortKeyAllowed('manual', key, { factSorts: true }), key).toBe(false);
      expect(deviceListSortKeyAllowed('agent', key), key).toBe(true);
      expect(deviceListSortKeyAllowed('agent', key, { factSorts: true }), key).toBe(true);
    }
    // It opens the fact families only: other projections' sort keys, custom fields and facts without a sort key stay refused.
    for (const key of ['patch.pending', 'managementPosture.status', 'custom.cost_center', 'os', 'onedrive.reported', 'bogus']) {
      expect(deviceListSortKeyAllowed('all', key, { factSorts: true }), key).toBe(false);
    }
    expect(deviceListSortKeyAllowed('all', 'hostname', { factSorts: true })).toBe(true);
  });
});
