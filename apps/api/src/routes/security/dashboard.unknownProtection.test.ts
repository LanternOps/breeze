/**
 * Dashboard AV / firewall counts with an unknown reading (#8252).
 *
 * A NULL `real_time_protection` / `firewall_enabled` means the agent's
 * collector failed. It must be reported in its own `unknown` bucket, never
 * folded into `unprotected` / `disabled`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

vi.mock('../../db', async () => {
  const actual = await vi.importActual<any>('../../db');
  return { ...actual, db: { select: vi.fn() } };
});

vi.mock('../../middleware/auth', async () => {
  const actual = await vi.importActual<any>('../../middleware/auth');
  return {
    ...actual,
    requireScope: vi.fn(() => async (_c: any, next: any) => next()),
    requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  };
});

vi.mock('../../services/securityPosture', () => ({
  listLatestSecurityPosture: vi.fn(async () => []),
  getSecurityPostureTrend: vi.fn(async () => []),
}));

const { listStatusRowsMock } = vi.hoisted(() => ({ listStatusRowsMock: vi.fn() }));

vi.mock('./passwordPolicyShare', async () => ({
  ...(await vi.importActual<any>('./passwordPolicyShare')),
  listUnlistedDeviceIds: vi.fn(async () => new Set()),
}));

vi.mock('./helpers', async () => {
  const actual = await vi.importActual<any>('./helpers');
  return {
    ...actual,
    listStatusRows: listStatusRowsMock,
    listThreatRows: vi.fn(async () => []),
    buildBe9Recommendations: vi.fn(async () => ({ recommendations: [] })),
  };
});

import { dashboardRoutes } from './dashboard';

const ORG = '33333333-3333-4333-8333-333333333333';

function statusRow(overrides: Record<string, unknown>) {
  return {
    deviceId: 'dev', orgId: ORG, deviceName: 'pc', os: 'windows', deviceState: 'online',
    provider: 'windows_defender', providerVersion: null, definitionsVersion: null,
    definitionsDate: null, realTimeProtection: true, threatCount: 0,
    firewallEnabled: true, encryptionStatus: 'encrypted', encryptionDetails: null,
    localAdminSummary: null, passwordPolicySummary: null, gatekeeperEnabled: null,
    lastScan: null, lastScanType: null,
    ...overrides,
  };
}

function buildApp() {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', {
      scope: 'organization', orgId: ORG, partnerId: null,
      accessibleOrgIds: [ORG], user: { id: 'u' },
      orgCondition: () => undefined, canAccessOrg: () => true,
    } as any);
    await next();
  });
  app.route('/security', dashboardRoutes);
  return app;
}

describe('GET /dashboard — unknown AV / firewall state', () => {
  beforeEach(() => vi.clearAllMocks());

  it('counts unknown separately from protected/unprotected and enabled/disabled', async () => {
    listStatusRowsMock.mockResolvedValue([
      statusRow({ deviceId: 'on', realTimeProtection: true, firewallEnabled: true }),
      statusRow({ deviceId: 'off', realTimeProtection: false, firewallEnabled: false }),
      statusRow({ deviceId: 'unknown', realTimeProtection: null, firewallEnabled: null }),
    ]);

    const res = await buildApp().request('/security/dashboard');
    expect(res.status).toBe(200);
    const { data } = await res.json();

    expect(data.antivirus).toEqual({ protected: 1, unprotected: 1, unknown: 1 });
    expect(data.firewall).toEqual({ enabled: 1, disabled: 1, unknown: 1 });
    expect(data.firewallEnabled).toBe(1);
    expect(data.firewallDisabled).toBe(1);
    // Fallback (no posture rows) posture buckets: the unknown device is
    // neither protected nor in the reported-off device's risk bucket.
    expect(data.protectedDevices).toBe(1);
  });

  // #9643 — "BitLocker enabled" counts fully encrypted machines only; partial
  // is reported separately instead of inflating the enabled number.
  it('counts only fully encrypted devices as enabled and reports partial separately', async () => {
    listStatusRowsMock.mockResolvedValue([
      statusRow({ deviceId: 'w1', os: 'windows', encryptionStatus: 'encrypted' }),
      statusRow({ deviceId: 'w2', os: 'windows', encryptionStatus: 'partial' }),
      statusRow({ deviceId: 'w3', os: 'windows', encryptionStatus: 'unencrypted' }),
      statusRow({ deviceId: 'm1', os: 'macos', encryptionStatus: 'encrypted' }),
      statusRow({ deviceId: 'm2', os: 'macos', encryptionStatus: 'partial' }),
    ]);

    const res = await buildApp().request('/security/dashboard');
    expect(res.status).toBe(200);
    const { data } = await res.json();

    expect(data.encryption).toEqual({
      bitlockerEnabled: 1,
      bitlockerPartial: 1,
      filevaultEnabled: 1,
      filevaultPartial: 1,
      total: 5,
    });
  });

  // #8538 — a failed collection is stored as provider 'unknown' and must get its
  // own "Unknown" bucket in the provider breakdown, not be folded into "Other".
  it('reports unknown-provider devices in an Unknown bucket, separate from Other', async () => {
    listStatusRowsMock.mockResolvedValue([
      statusRow({ deviceId: 'a', provider: 'other' }),
      statusRow({ deviceId: 'b', provider: 'unknown', realTimeProtection: null, firewallEnabled: null }),
      statusRow({ deviceId: 'c', provider: 'unknown', realTimeProtection: null, firewallEnabled: null }),
    ]);

    const res = await buildApp().request('/security/dashboard');
    expect(res.status).toBe(200);
    const { data } = await res.json();
    const byId = Object.fromEntries(data.providers.map((p: any) => [p.providerId, p]));
    expect(byId.unknown).toMatchObject({ providerName: 'Unknown', deviceCount: 2 });
    expect(byId.other).toMatchObject({ providerName: 'Other', deviceCount: 1 });
  });
});

describe('GET /dashboard: antivirus card agrees with the antivirus status (#14548)', () => {
  it('counts exactly what computeAntivirusStatus gives each device', async () => {
    const { computeAntivirusStatus } = await import('./helpers');
    const rows = [
      statusRow({ deviceId: 'a', realTimeProtection: true }),
      statusRow({ deviceId: 'b', realTimeProtection: true, firewallEnabled: false, deviceState: 'offline' }),
      statusRow({ deviceId: 'c', realTimeProtection: false }),
      statusRow({ deviceId: 'd', realTimeProtection: true, threatCount: 3 }),
      statusRow({ deviceId: 'e', realTimeProtection: null }),
    ];
    listStatusRowsMock.mockResolvedValue(rows);
    const res = await buildApp().request('/security/dashboard');
    const { data } = await res.json();
    const expected = { protected: 0, unprotected: 0, unknown: 0 };
    for (const r of rows) expected[computeAntivirusStatus(r as never)] += 1;
    expect(expected).toEqual({ protected: 2, unprotected: 2, unknown: 1 });
    expect(data.antivirus).toEqual(expected);
  });
});
