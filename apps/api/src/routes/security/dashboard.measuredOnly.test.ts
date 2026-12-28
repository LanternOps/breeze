/**
 * The overview and the score page answer from measured devices only: null, not
 * 0, when nothing was measured, no "affected" device without a reading, and
 * only recommendations that are still open.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

vi.mock('../../db', async () => ({ ...(await vi.importActual<any>('../../db')), db: { select: vi.fn() } }));

vi.mock('../../middleware/auth', async () => ({
  ...(await vi.importActual<any>('../../middleware/auth')),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
}));

const { postureMock, statusRowsMock, threatRowsMock, recommendationsMock, statusMapMock } = vi.hoisted(() => ({
  postureMock: vi.fn(), statusRowsMock: vi.fn(), threatRowsMock: vi.fn(), recommendationsMock: vi.fn(), statusMapMock: vi.fn(),
}));

vi.mock('../../services/securityPosture', () => ({
  listLatestSecurityPosture: postureMock,
  getSecurityPostureTrend: vi.fn(async () => []),
}));

vi.mock('./passwordPolicyShare', async () => ({
  ...(await vi.importActual<any>('./passwordPolicyShare')),
  listUnlistedDeviceIds: vi.fn(async () => new Set()),
}));

vi.mock('./helpers', async () => ({
  ...(await vi.importActual<any>('./helpers')),
  listStatusRows: statusRowsMock,
  listThreatRows: threatRowsMock,
  buildBe9Recommendations: recommendationsMock,
  getRecommendationStatusMap: statusMapMock,
}));

import { dashboardRoutes } from './dashboard';

const ORG = '33333333-3333-4333-8333-333333333333';

const app = new Hono();
app.use('*', async (c, next) => {
  c.set('auth', {
    scope: 'organization', orgId: ORG, partnerId: null, accessibleOrgIds: [ORG], user: { id: 'u' },
    orgCondition: () => undefined, canAccessOrg: () => true,
  } as any);
  await next();
});
app.route('/security', dashboardRoutes);
const read = async (path: string) => {
  const res = await app.request(`/security/${path}`);
  expect(res.status).toBe(200);
  return (await res.json()).data;
};

const statusRow = (overrides: Record<string, unknown>) => ({
  deviceId: 'dev', orgId: ORG, deviceName: 'pc', os: 'windows', deviceState: 'online', provider: 'windows_defender',
  providerVersion: null, definitionsVersion: null, definitionsDate: null, realTimeProtection: true, threatCount: 0,
  firewallEnabled: true, encryptionStatus: 'encrypted', encryptionDetails: null, localAdminSummary: null,
  passwordPolicySummary: null, gatekeeperEnabled: null, lastScan: null, lastScanType: null, hasStatusRow: true,
  ...overrides,
});
const unreported = (deviceId: string) => statusRow({
  deviceId, hasStatusRow: false, provider: 'unknown', realTimeProtection: null, firewallEnabled: null, encryptionStatus: 'unknown',
});

type Factor = { score: number; confidence: number; dataGap?: string; evidence?: Record<string, unknown> };
const gap = (score: number): Factor => ({ score, confidence: 0.2, dataGap: 'not reported' });
const ok = (score: number): Factor => ({ score, confidence: 1 });
const FACTORS = ['patch_compliance', 'encryption', 'av_health', 'firewall', 'open_ports', 'password_policy', 'os_currency', 'admin_exposure'];
const posture = (deviceId: string, base: Factor, overrides: Record<string, Factor> = {}) => ({
  orgId: ORG, deviceId, deviceName: deviceId, osType: 'windows', deviceStatus: 'online', capturedAt: '2026-10-01T00:00:00.000Z',
  overallScore: 60, riskLevel: 'medium', recommendations: [],
  factors: { ...Object.fromEntries(FACTORS.map((key) => [key, base])), ...overrides },
});

beforeEach(() => {
  vi.clearAllMocks();
  postureMock.mockResolvedValue([]);
  statusRowsMock.mockResolvedValue([]);
  threatRowsMock.mockResolvedValue([]);
  recommendationsMock.mockResolvedValue({ recommendations: [] });
  statusMapMock.mockResolvedValue(new Map());
});

describe('GET /dashboard: threats by status', () => {
  it('counts a restored threat as restored, not as removed', async () => {
    threatRowsMock.mockResolvedValue(['active', 'quarantined', 'removed', 'restored', 'restored'].map((status) => ({ status })));
    expect(await read('dashboard')).toMatchObject({
      totalThreatsDetected: 5, activeThreats: 1, quarantinedThreats: 1, removedThreats: 1, restoredThreats: 2,
    });
  });
});

describe('GET /dashboard: nothing measured is null, not 0', () => {
  it('has no score and no password share when no device sent anything', async () => {
    statusRowsMock.mockResolvedValue([unreported('a'), unreported('b')]);
    const data = await read('dashboard');
    expect(data).toMatchObject({ totalDevices: 2, securityScore: null, passwordPolicyCompliance: null, atRiskDevices: 0 });
  });

  it('has no score when the snapshots hold stand-ins only, as for devices that never reported', async () => {
    statusRowsMock.mockResolvedValue([unreported('a')]);
    postureMock.mockResolvedValue([posture('a', gap(60), { os_currency: ok(90) })]);
    expect((await read('dashboard')).securityScore).toBeNull();
    expect(await read('score-breakdown')).toMatchObject({ overallScore: null, grade: null });
    // One device with one reading is measured.
    postureMock.mockResolvedValue([posture('a', gap(60)), posture('b', gap(60), { firewall: ok(100) })]);
    expect((await read('dashboard')).securityScore).toBe(60);
    expect(await read('score-breakdown')).toMatchObject({ overallScore: 60, grade: 'D' });
  });

  it('scores the reporting devices alone when there is no posture yet', async () => {
    statusRowsMock.mockResolvedValue([statusRow({ deviceId: 'a' })]);
    const alone = (await read('dashboard')).securityScore;
    expect(alone).toBeGreaterThan(0);
    statusRowsMock.mockResolvedValue([statusRow({ deviceId: 'a' }), unreported('b'), unreported('c')]);
    expect((await read('dashboard')).securityScore).toBe(alone);
  });

  it('shows the share of compliant devices among the measured ones, whatever the posture scores say', async () => {
    const policy = (pass: boolean) => ({ checks: [{ rule: 'Minimum length', key: 'min_length', pass }] });
    statusRowsMock.mockResolvedValue([
      statusRow({ deviceId: 'a', passwordPolicySummary: policy(true) }),
      statusRow({ deviceId: 'b', passwordPolicySummary: policy(false) }),
      statusRow({ deviceId: 'c', passwordPolicySummary: policy(false) }),
      statusRow({ deviceId: 'd' }),
      unreported('e'),
    ]);
    postureMock.mockResolvedValue([posture('a', ok(90)), posture('b', ok(90), { password_policy: ok(80) })]);
    const data = await read('dashboard');
    expect(data.passwordPolicyCompliance).toBe(33);
    expect(data.passwordPolicy).toEqual({ total: 5, compliant: 1, nonCompliant: 2, unknown: 1, notReported: 1, compliancePercent: 33 });
    expect(data.securityScore).toBe(60);

    // Scores without a device that sent its policy are no share.
    statusRowsMock.mockResolvedValue([statusRow({ deviceId: 'd' }), unreported('e')]);
    expect((await read('dashboard')).passwordPolicyCompliance).toBeNull();
  });
});

describe('GET /dashboard: recommendations still open', () => {
  it('leaves out the completed and the dismissed ones', async () => {
    const rec = (id: string) => ({ id, title: id, description: id, priority: 'high', category: 'antivirus' });
    recommendationsMock.mockResolvedValue({
      recommendations: [rec('open'), rec('done'), rec('dismissed')],
      affectedByOrg: new Map(['open', 'done', 'dismissed'].map((id) => [id, new Map([[ORG, { count: 2, latestObservedMs: 1000 }]])])),
    });
    const saved = new Map(['completed', 'dismissed'].map((status) => [
      status === 'completed' ? 'done' : status, new Map([[ORG, { status, at: new Date(2000) }]]),
    ]));
    statusMapMock.mockResolvedValue(saved);
    expect((await read('dashboard')).recommendations.map((r: any) => r.id)).toEqual(['open']);
  });
});

describe('GET /score-breakdown', () => {
  it('answers null everywhere when no device was measured', async () => {
    const data = await read('score-breakdown');
    expect(data).toMatchObject({ overallScore: null, grade: null, devicesAudited: 0 });
    for (const component of data.components) {
      expect(component).toMatchObject({ score: null, status: 'no_data', affectedDevices: 0, noDataDevices: 0 });
    }
  });

  it('does not count a device without a reading as affected and says how many there are', async () => {
    postureMock.mockResolvedValue([
      posture('a', ok(95), { av_health: { score: 20, confidence: 1, evidence: { realTimeProtection: false, definitionsAgeHours: 1 } } }),
      ...['b', 'c'].map((id) => posture(id, ok(95), { av_health: { ...gap(40), evidence: { realTimeProtection: null, definitionsAgeHours: null } }, firewall: gap(50) })),
    ]);
    const { components } = await read('score-breakdown');
    const of = (category: string) => components.find((c: any) => c.category === category);
    expect(of('av_health')).toMatchObject({ score: 20, affectedDevices: 1, noDataDevices: 2, totalDevices: 3 });
    expect(of('firewall')).toMatchObject({ score: 95, status: 'good', affectedDevices: 0, noDataDevices: 2 });
  });
});
