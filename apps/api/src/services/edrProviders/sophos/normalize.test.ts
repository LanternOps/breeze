import { describe, expect, it } from 'vitest';
import type { SophosAlert, SophosEndpoint, SophosTenant } from './client';
import {
  SOPHOS_ALERT_CATEGORY_CLASS, alertDisposition, alertState, isKnownAlertCategory, toStatusUpdate, toVendorDetection, toVendorEndpoint, toVendorTenant,
} from './normalize';
import { HOST_A, TENANT_A, fixture, uid } from './__fixtures__/fakeSophos';

const ep = (o: Record<string, unknown> = {}): SophosEndpoint => ({ ...fixture('endpoints-page.json').items[0], ...o });
const alert = (o: Record<string, unknown> = {}): SophosAlert => ({ ...fixture('alerts-page.json').items[0], ...o });
const tenant = (o: Partial<SophosTenant> = {}): SophosTenant => ({ ...fixture('tenants-page.json').items[0], ...o });

describe('toVendorTenant', () => {
  it('maps a tenant; showAs wins over name when it is not blank', () => {
    expect(toVendorTenant(tenant({ name: 'Legal name', showAs: ' Shown ' }), 'p')).toEqual({
      vendorTenantId: TENANT_A, name: 'Shown', parentId: 'p', tenantType: 'tenant', externalCode: null, apiHost: HOST_A,
    });
    expect(toVendorTenant(tenant({ name: 'Legal name', showAs: '  ' }), null).name).toBe('Legal name');
    expect(toVendorTenant(tenant({ name: null, showAs: null }), null).name).toBe(TENANT_A);
  });

  it.each([null, undefined, '', 'https://api-eu01.central.sophos.com.evil.test', 'http://api-eu01.central.sophos.com', 'https://192.0.2.1', 'https://api.central.sophos.com', `${HOST_A}/`])(
    'apiHost %j -> null', (apiHost) => {
      expect(toVendorTenant(tenant({ apiHost }), null).apiHost).toBeNull();
    });
});

describe('toVendorTenant: a tenant Sophos no longer serves', () => {
  it.each([
    ['suspended', 'suspended'], ['Suspended', 'suspended'], ['cancelled', 'cancelled'], [' canceled ', 'cancelled'],
    ['active', undefined], ['brandNew', undefined], ['constructor', undefined], ['', undefined], [null, undefined], [undefined, undefined],
  ] as const)('status %j -> %s', (status, inactive) => {
    expect(toVendorTenant(tenant({ status }), null).inactive).toBe(inactive);
  });
});

describe('toVendorEndpoint', () => {
  it('maps the full record, projecting raw explicitly', () => {
    const v = toVendorEndpoint(ep(), TENANT_A);
    expect(v).toEqual({
      vendorEndpointId: uid(11), vendorTenantId: TENANT_A, hostname: 'ws-01.example.test', fqdn: 'ws-01.example.test', serialNumber: null,
      macAddresses: ['00:00:5e:00:53:01'], ipAddresses: ['192.0.2.10', '2001:db8::10'], osPlatform: 'windows', osName: 'Windows 11 Pro',
      endpointType: 'workstation', agentVersion: '2026.1.0.1', health: 'healthy', online: true, isolationState: 'not_isolated',
      tamperProtection: true, policyName: 'Workstations', lastSeenAt: new Date('2026-12-20T08:00:00Z'),
      raw: {
        type: 'computer', healthOverall: 'good', isolation: { status: 'notIsolated', adminIsolated: false, selfIsolated: false },
        products: [{ code: 'coreAgent', version: '2026.1.0.1' }, { code: 'interceptX', version: '2026.1.0.2' }], tamperProtectionSupported: true,
      },
    });
    expect(JSON.stringify(v)).not.toContain('PERSON-NOT-STORED');
  });

  it('a hostname without a dot is not an fqdn', () => {
    expect(toVendorEndpoint(ep({ hostname: 'srv-01' }), TENANT_A)).toMatchObject({ hostname: 'srv-01', fqdn: null });
  });

  it.each([['windows', 'windows'], ['macOS', 'macos'], ['linux', 'linux'], ['beos', 'other'], ['__proto__', 'other'], [null, 'other']])(
    'os.platform %s -> %s', (platform, want) => {
      expect(toVendorEndpoint(ep({ os: { platform } }), TENANT_A).osPlatform).toBe(want);
    });

  it.each([['computer', false, 'workstation'], ['computer', true, 'server'], ['server', false, 'server'], ['server', null, 'server'], ['securityVm', false, 'unknown'], [null, null, 'unknown']])(
    'type %s isServer %s -> %s', (type, isServer, want) => {
      expect(toVendorEndpoint(ep({ type, os: { isServer } }), TENANT_A).endpointType).toBe(want);
    });

  it.each([['good', 'healthy'], ['suspicious', 'degraded'], ['bad', 'unhealthy'], ['unknown', 'unknown'], ['constructor', 'unknown'], [undefined, 'unknown']])(
    'health %s -> %s', (overall, want) => {
      expect(toVendorEndpoint(ep({ health: { overall } }), TENANT_A).health).toBe(want);
    });

  it.each([['isolated', 'isolated'], ['notIsolated', 'not_isolated'], ['pending', 'unknown'], [undefined, 'unknown']])(
    'isolation %s -> %s', (status, want) => {
      expect(toVendorEndpoint(ep({ isolation: { status } }), TENANT_A).isolationState).toBe(want);
    });

  it('agent version: coreAgent, then endpointProtection, then interceptX, else null', () => {
    const v = (codes: string[]) => toVendorEndpoint(ep({ assignedProducts: codes.map((code) => ({ code, version: `v-${code}` })) }), TENANT_A).agentVersion;
    expect(v(['interceptX', 'endpointProtection', 'coreAgent'])).toBe('v-coreAgent');
    expect(v(['interceptX', 'endpointProtection'])).toBe('v-endpointProtection');
    expect(v(['interceptX'])).toBe('v-interceptX');
    expect(v(['mtr'])).toBeNull();
  });

  it('a bare record: everything unknown or null, never a guess', () => {
    expect(toVendorEndpoint({ id: uid(1) } as SophosEndpoint, TENANT_A)).toMatchObject({
      hostname: null, fqdn: null, serialNumber: null, macAddresses: [], ipAddresses: [], osPlatform: 'other', osName: null, endpointType: 'unknown',
      agentVersion: null, health: 'unknown', online: null, isolationState: 'unknown', tamperProtection: null, policyName: null, lastSeenAt: null,
    });
    expect(toVendorEndpoint(ep({ serialNumber: 'TESTSERIAL01' }), TENANT_A).serialNumber).toBe('TESTSERIAL01');
  });
});

// Frozen copy of the 40 values of the `category` enum in common-v1.yaml.
const ENUM = [
  'adSync', 'appReputation', 'applicationControl', 'azure', 'blockListed', 'connectivity', 'credentialManager', 'criticalAttackWarning', 'cswitch',
  'cwg', 'denc', 'deviceAndPlatformHealth', 'dnsProtectionLocation', 'downloadReputation', 'endpointFirewall', 'fenc', 'forensicSnapshot', 'general',
  'integrations', 'isolation', 'malware', 'mobiles', 'mtr', 'policy', 'protection', 'pua', 'runtimeDetections', 'security', 'smc', 'systemHealth',
  'uav', 'uncategorized', 'updating', 'utm', 'virt', 'wireless', 'xgEmail', 'ztnaAuthentication', 'ztnaGateway', 'ztnaResource',
];
const THREAT = ['appReputation', 'blockListed', 'criticalAttackWarning', 'downloadReputation', 'malware', 'mtr', 'pua', 'runtimeDetections'];

describe('alert categories', () => {
  it('the table covers exactly the documented enum, with the reviewed threat set', () => {
    expect(ENUM).toHaveLength(40);
    expect(Object.keys(SOPHOS_ALERT_CATEGORY_CLASS).sort()).toEqual([...ENUM].sort());
    expect(Object.entries(SOPHOS_ALERT_CATEGORY_CLASS).filter(([, c]) => c === 'threat').map(([k]) => k).sort()).toEqual(THREAT);
  });

  it.each(ENUM)('%s', (category) => {
    expect(isKnownAlertCategory(category)).toBe(true);
    expect(alertDisposition(alert({ category }))).toBe(THREAT.includes(category) ? 'detection' : 'skip_operational');
  });

  it.each(['futureCategory', 'toString', '__proto__', null, undefined])('an unrecognised category (%s) stays visible', (category) => {
    expect(isKnownAlertCategory(category)).toBe(false);
    expect(alertDisposition(alert({ category }))).toBe('detection');
  });

  it('only endpoint and server alerts are ours', () => {
    expect(alertDisposition(alert({ product: 'server' }))).toBe('detection');
    for (const product of ['firewall', 'email', 'mobile', null]) expect(alertDisposition(alert({ product }))).toBe('skip_product');
  });
});

describe('toVendorDetection', () => {
  it('maps an alert, projecting details explicitly', () => {
    const at = new Date('2026-12-20T09:00:00Z');
    const d = toVendorDetection(alert(), TENANT_A);
    expect(d).toEqual({
      vendorDetectionId: uid(51), vendorKind: 'alert', vendorTenantId: TENANT_A, vendorEndpointId: uid(11), severity: 'high', vendorSeverity: 'high',
      status: 'open', vendorStatus: 'open', title: alert().description, category: 'malware', threatName: null, filePath: null, processName: null,
      mitreTechniques: [], detectedAt: at, resolvedAt: null, lastVendorUpdateAt: at, vendorRef: null, groupKey: null,
      details: { product: 'endpoint', type: 'Event::Endpoint::Threat::Detected', allowedActions: ['acknowledge', 'clearThreat'], vendorGroupKey: 'FAKE-GROUP-KEY' },
    });
    expect(JSON.stringify(d)).not.toMatch(/NOT-STORED/);
  });

  it.each([['high', 'high'], ['medium', 'medium'], ['low', 'low'], ['info', 'unknown'], [null, 'unknown'], ['constructor', 'unknown']])(
    'severity %s -> %s', (severity, want) => {
      expect(toVendorDetection(alert({ severity }), TENANT_A).severity).toBe(want);
    });

  it.each([['computer', true], ['server', true], ['mobile', false], ['utm', false], [undefined, false]])('managedAgent type %s links: %s', (type, linked) => {
    expect(toVendorDetection(alert({ managedAgent: { id: uid(11), type } }), TENANT_A).vendorEndpointId).toBe(linked ? uid(11) : null);
  });

  it('no agent, no time, a very long title', () => {
    const d = toVendorDetection(alert({ managedAgent: null, raisedAt: null, description: 'x'.repeat(900) }), TENANT_A);
    expect(d).toMatchObject({ vendorEndpointId: null, detectedAt: null, lastVendorUpdateAt: null });
    expect(d.title).toHaveLength(500);
  });

  it('toStatusUpdate is a full update with the current severity', () => {
    expect(toStatusUpdate(alert({ severity: 'low' }), new Date(0))).toEqual({
      kind: 'full', vendorDetectionId: uid(51), vendorKind: 'alert', status: 'open', vendorStatus: 'open', severity: 'low', vendorSeverity: 'low',
      resolvedAt: null, lastVendorUpdateAt: new Date('2026-12-20T09:00:00Z'),
    });
  });
});

describe('alert status, which Sophos shows only in its examples', () => {
  const UPDATED = '2026-12-21T08:00:00.000Z';
  const now = new Date('2026-12-22T12:00:00Z');

  it.each([
    [undefined, 'unstated'], [null, 'unstated'], ['', 'unstated'], ['open', 'open'], ['Open', 'open'], ['closed', 'closed'], [' CLOSED ', 'closed'],
    ['snoozed', 'unrecognised'], ['constructor', 'unrecognised'],
  ] as const)('%j -> %s', (status, want) => {
    expect(alertState(alert({ status }))).toBe(want);
  });

  it('closed is resolved, at the time Sophos last changed the alert', () => {
    expect(toVendorDetection(alert({ status: 'closed', updatedAt: UPDATED }), TENANT_A)).toMatchObject({
      status: 'resolved', vendorStatus: 'closed', resolvedAt: new Date(UPDATED), lastVendorUpdateAt: new Date(UPDATED), severity: 'high',
    });
    expect(toStatusUpdate(alert({ status: 'closed', updatedAt: UPDATED }), now)).toMatchObject({
      kind: 'full', status: 'resolved', vendorStatus: 'closed', resolvedAt: new Date(UPDATED), lastVendorUpdateAt: new Date(UPDATED),
    });
  });

  it('closed without a time: a list read keeps the stored time, a status change takes now', () => {
    const d = toVendorDetection(alert({ status: 'closed' }), TENANT_A);
    expect(d.status).toBe('resolved');
    expect(d.resolvedAt).toBeUndefined();
    expect(toStatusUpdate(alert({ status: 'closed' }), now).resolvedAt).toEqual(now);
  });

  it('an unrecognised value stays open and is shown as Sophos sent it', () => {
    expect(toVendorDetection(alert({ status: 'snoozed' }), TENANT_A)).toMatchObject({ status: 'open', vendorStatus: 'snoozed', resolvedAt: null });
    expect(toStatusUpdate(alert({ status: 'snoozed' }), now)).toMatchObject({ status: 'open', vendorStatus: 'snoozed', resolvedAt: null });
  });
});
