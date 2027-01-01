/**
 * AI patch agent W02 (#5748) — the shared install-eligibility resolver.
 *
 * Two layers under test:
 *  - `evaluatePatchInstallEligibility` — config injected, three Drizzle reads
 *    (org partner → outstanding device_patches ⋈ patches → partner approvals),
 *    exactly the sequence `resolveApprovedPatchesForDevice` has always issued.
 *  - `resolvePatchInstallEligibility` — the LIVE composition the AI path and
 *    the release-time effect digest use: device-in-org read → effective patch
 *    config (mocked `featureConfigResolver` / `configPolicyPatching`) → ring
 *    deferral row → the evaluator above.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../db', () => ({
  db: { select: vi.fn() },
  getCurrentDbAccessContext: vi.fn(() => ({ scope: 'system' })),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => unknown) => fn()),
}));

vi.mock('../db/schema', () => ({
  devicePatches: {
    id: 'id', patchId: 'patchId', deviceId: 'deviceId', orgId: 'orgId', status: 'status',
    createdAt: 'createdAt', availableVersion: 'availableVersion', scope: 'scope',
  },
  patches: {
    id: 'id', externalId: 'externalId', title: 'title', category: 'category',
    severity: 'severity', releaseDate: 'releaseDate', requiresReboot: 'requiresReboot',
    source: 'source', packageId: 'packageId', version: 'version', supersededBy: 'supersededBy',
  },
  patchApprovals: { patchId: 'patchId', status: 'status', ringId: 'ringId', partnerId: 'partnerId' },
  patchPolicies: { id: 'id', kind: 'kind', deferralDays: 'deferralDays', partnerId: 'partnerId' },
  organizations: { id: 'id', partnerId: 'partnerId' },
  devices: { id: 'id', orgId: 'orgId' },
  OUTSTANDING_DEVICE_PATCH_STATUSES: ['pending'],
}));

vi.mock('./featureConfigResolver', () => ({
  resolvePatchConfigPolicyForDevice: vi.fn(),
}));
vi.mock('./configPolicyPatching', () => ({
  loadPolicyLocalPatchConfig: vi.fn(),
}));
vi.mock('./sentry', () => ({ captureException: vi.fn() }));
vi.mock('./oemUpdates/laneDelivery', () => ({ getVendorLaneDelivery: vi.fn() }));
const { loadHeldMock } = vi.hoisted(() => ({ loadHeldMock: vi.fn() }));
vi.mock('./patchHolds/resolver', async () => {
  const match = await vi.importActual<typeof import('./patchHolds/match')>('./patchHolds/match');
  return { ...match, loadHeldVersions: (...a: unknown[]) => loadHeldMock(...a) };
});

import { db } from '../db';
import { getVendorLaneDelivery } from './oemUpdates/laneDelivery';
import { resolvePatchConfigPolicyForDevice } from './featureConfigResolver';
import { loadPolicyLocalPatchConfig } from './configPolicyPatching';
import { captureException } from './sentry';
import type { ApprovalEvaluationConfig } from './patchApprovalEvaluator';
import {
  whyNoPendingPatchInstalls,
  evaluatePatchInstallEligibility,
  resolveApprovedPatchesForDevice,
  resolveDevicePatchEvaluation,
  resolveDevicePatchEvaluationConfig,
  resolvePatchInstallEligibility,
} from './patchEligibility';

const ORG = '11111111-1111-1111-1111-111111111111';
const DEV = '22222222-2222-2222-2222-222222222222';
const RING = '33333333-3333-3333-3333-333333333333';
const OTHER_RING = '33333333-3333-3333-3333-333333333399';
const PARTNER = '44444444-4444-4444-4444-444444444444';
const P1 = 'aaaaaaaa-0000-0000-0000-000000000001';
const P2 = 'aaaaaaaa-0000-0000-0000-000000000002';
const P3 = 'aaaaaaaa-0000-0000-0000-000000000003';

type Row = {
  devicePatchId: string; patchId: string; externalId: string; title: string;
  category: string | null; severity: string | null; releaseDate: string | null;
  requiresReboot: boolean; source: string; packageId: string | null; version: string | null;
  firstSeenAt: Date | null; status: string; supersededBy: string | null;
  scope: string | null;
  reportedUpdateType?: string | null;
  reportedUpdateOwner?: string | null;
  // Whether `title` is this device's own report (or the curated catalog's).
  titleReported?: boolean;
  // THIS device's own reported version only (no shared fallback): what holds are judged on.
  offeredVersion?: string | null;
};
const row = (o: Partial<Row>): Row => ({
  devicePatchId: `dp-${o.patchId ?? P1}`, patchId: P1, externalId: 'KB1', title: 'A patch',
  category: 'security', severity: 'critical', releaseDate: '2020-01-01', requiresReboot: false,
  source: 'microsoft', packageId: null, version: null, firstSeenAt: null, status: 'pending',
  supersededBy: null, scope: null, reportedUpdateOwner: 'dell', titleReported: true, ...o,
});
type Approval = { patchId: string; status: string; ringId: string | null; updatedAt?: Date; deferUntil?: Date | null };

function chain(resolveAt: 'where' | 'limit', rows: unknown[]) {
  const c: Record<string, unknown> = {};
  c.from = vi.fn(() => c);
  c.innerJoin = vi.fn(() => c);
  c.leftJoin = vi.fn(() => c);
  c.where = vi.fn(() => (resolveAt === 'where' ? Promise.resolve(rows) : c));
  c.limit = vi.fn(() => Promise.resolve(rows));
  return c;
}

/** The three reads the config-injected evaluator issues, in order. */
function mockEvaluatorReads(pending: Row[], approvals: Approval[], partnerId: string | null = PARTNER) {
  vi.mocked(db.select)
    .mockReturnValueOnce(chain('limit', partnerId ? [{ partnerId }] : []) as never)
    .mockReturnValueOnce(chain('where', pending) as never)
    .mockReturnValueOnce(chain('where', approvals) as never);
}

const ringConfig = (o: Partial<ApprovalEvaluationConfig> = {}): ApprovalEvaluationConfig => ({
  ringId: RING,
  ringPartnerId: PARTNER,
  categoryRules: [],
  autoApprove: {},
  deferralDays: 0,
  holdFailingVersions: true,
  restorePreviousOnMissing: true,
  ...o,
});

beforeEach(() => {
  vi.mocked(db.select).mockReset();
  vi.mocked(resolvePatchConfigPolicyForDevice).mockReset();
  vi.mocked(loadPolicyLocalPatchConfig).mockReset();
  vi.mocked(getVendorLaneDelivery).mockReset();
  vi.mocked(getVendorLaneDelivery).mockResolvedValue({ lane: null, classes: new Set() });
  loadHeldMock.mockReset();
  loadHeldMock.mockResolvedValue(new Map());
});

// Spec 4.6: Breeze patch jobs leave a class to a vendor lane only while the lane
// really delivers it. Whether it does is laneDelivery's question, tested there.
describe('evaluatePatchInstallEligibility — one owner per update class (#11073)', () => {
  const approved = (...ids: string[]) => ids.map((patchId) => ({ patchId, status: 'approved', ringId: RING }));
  const delivering = (...classes: Array<'driver' | 'firmware'>) =>
    vi.mocked(getVendorLaneDelivery).mockResolvedValue({ lane: 'dell', classes: new Set(classes) });
  const evaluate = (patchIds?: string[]) => evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig(), patchIds });

  it('driver excluded only when the lane delivers', async () => {
    delivering('driver');
    mockEvaluatorReads([row({ patchId: P1, category: 'driver', reportedUpdateType: 'driver' })], []);
    const res = await evaluate();
    expect(res.eligible).toEqual([]);
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'managed_by_vendor_updates' }]);
    expect(getVendorLaneDelivery).toHaveBeenCalledWith(DEV);

    // Nothing left to approve, so the first run never read its approvals.
    vi.mocked(db.select).mockReset();
    vi.mocked(getVendorLaneDelivery).mockResolvedValue({ lane: null, classes: new Set() });
    mockEvaluatorReads([row({ patchId: P1, category: 'driver', reportedUpdateType: 'driver' })], approved(P1));
    const handedBack = await evaluate();
    expect(handedBack.eligible.map((e) => e.patchId)).toEqual([P1]);
    expect(handedBack.ineligible).toEqual([]);
  });

  it('firmware likewise', async () => {
    delivering('firmware');
    mockEvaluatorReads([row({ patchId: P1, category: 'firmware', reportedUpdateType: 'firmware' })], []);
    expect((await evaluate()).ineligible).toEqual([{ patchId: P1, reason: 'managed_by_vendor_updates' }]);

    vi.mocked(db.select).mockReset();
    vi.mocked(getVendorLaneDelivery).mockResolvedValue({ lane: null, classes: new Set() });
    mockEvaluatorReads([row({ patchId: P1, category: 'firmware', reportedUpdateType: 'firmware' })], approved(P1));
    expect((await evaluate()).eligible.map((e) => e.patchId)).toEqual([P1]);
  });

  it('each class answers for itself: a lane delivering drivers leaves firmware with Windows Update', async () => {
    delivering('driver');
    mockEvaluatorReads([
      row({ patchId: P1, category: 'driver', reportedUpdateType: 'driver' }),
      row({ patchId: P2, category: 'driver', reportedUpdateType: 'firmware' }),
    ], approved(P1, P2));
    const res = await evaluate();
    expect(res.eligible.map((e) => e.patchId)).toEqual([P2]);
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'managed_by_vendor_updates' }]);
  });

  // The lane only takes its own vendor's updates: `SelectSurfaceDriverUpdates` leaves
  // an Intel driver "to Windows Update as before", and a printer driver is not in a
  // PC vendor's catalog. Excluding those would leave them with no scheduled path.
  it.each([
    ['no lane owner reported', null],
    ['another vendor', 'hp'],
  ])('a driver the delivering lane does not own stays with Windows Update: %s', async (_label, reportedUpdateOwner) => {
    delivering('driver', 'firmware');
    mockEvaluatorReads([row({ patchId: P1, category: 'driver', reportedUpdateType: 'driver', reportedUpdateOwner })], approved(P1));
    const res = await evaluate();
    expect(res.eligible.map((e) => e.patchId)).toEqual([P1]);
    expect(res.ineligible).toEqual([]);
  });

  it('a Surface lane leaves an Intel driver alone and takes its own', async () => {
    vi.mocked(getVendorLaneDelivery).mockResolvedValue({ lane: 'surface', classes: new Set(['driver']) });
    mockEvaluatorReads([
      row({ patchId: P1, category: 'driver', reportedUpdateType: 'driver', reportedUpdateOwner: null }),
      row({ patchId: P2, category: 'driver', reportedUpdateType: 'driver', reportedUpdateOwner: 'surface' }),
    ], approved(P1, P2));
    const res = await evaluate();
    expect(res.eligible.map((e) => e.patchId)).toEqual([P1]);
    expect(res.ineligible).toEqual([{ patchId: P2, reason: 'managed_by_vendor_updates' }]);
  });

  it('asks no lane question for a driver no lane could own', async () => {
    mockEvaluatorReads([row({ patchId: P1, category: 'driver', reportedUpdateType: 'driver', reportedUpdateOwner: null })], approved(P1));
    await evaluate();
    expect(getVendorLaneDelivery).not.toHaveBeenCalled();
  });

  it('reported_update_type null is not excluded, whatever the category says', async () => {
    delivering('driver', 'firmware');
    mockEvaluatorReads([row({ patchId: P1, category: 'driver', reportedUpdateType: null })], approved(P1));
    const res = await evaluate();
    expect(res.eligible.map((e) => e.patchId)).toEqual([P1]);
    expect(res.ineligible).toEqual([]);
  });

  it.each([['driver'], ['firmware']])('a security classification on a %s-type update is not excluded', async (reportedUpdateType) => {
    delivering('driver', 'firmware');
    mockEvaluatorReads([row({ patchId: P1, category: 'security', reportedUpdateType })], approved(P1));
    const res = await evaluate();
    expect(res.eligible.map((e) => e.patchId)).toEqual([P1]);
    expect(res.ineligible).toEqual([]);
  });

  it('a security classification is found whatever its casing', async () => {
    delivering('driver');
    mockEvaluatorReads([row({ patchId: P1, category: 'Security', reportedUpdateType: 'driver' })], approved(P1));
    expect((await evaluate()).eligible.map((e) => e.patchId)).toEqual([P1]);
  });

  it.each([['quality'], ['feature'], ['definition'], ['other']])('%s updates untouched', async (reportedUpdateType) => {
    delivering('driver', 'firmware');
    mockEvaluatorReads([row({ patchId: P1, category: 'system', reportedUpdateType })], approved(P1));
    const res = await evaluate();
    expect(res.eligible.map((e) => e.patchId)).toEqual([P1]);
    expect(res.ineligible).toEqual([]);
  });

  it('a device with no lane unchanged', async () => {
    mockEvaluatorReads([row({ patchId: P1, category: 'driver', reportedUpdateType: 'driver' })], approved(P1));
    const res = await evaluate();
    expect(res.eligible.map((e) => e.patchId)).toEqual([P1]);
    expect(res.ineligible).toEqual([]);
  });

  it('only a Windows Update row can be left to a lane', async () => {
    delivering('driver');
    mockEvaluatorReads([
      row({ patchId: P1, category: 'driver', reportedUpdateType: 'driver', source: 'third_party', packageId: 'Vendor.Tool' }),
    ], approved(P1));
    const res = await evaluatePatchInstallEligibility({
      deviceId: DEV, orgId: ORG, config: ringConfig({ sources: ['os', 'third_party'] }),
    });
    expect(res.eligible.map((e) => e.patchId)).toEqual([P1]);
  });

  it('lane Overdue at execution means installs again: read fresh on every evaluation of the same snapshot', async () => {
    const config = ringConfig();
    const candidates = [row({ patchId: P1, category: 'driver', reportedUpdateType: 'driver' })];

    vi.mocked(getVendorLaneDelivery).mockResolvedValueOnce({ lane: 'dell', classes: new Set(['driver']) });
    mockEvaluatorReads(candidates, []);
    expect(await resolveApprovedPatchesForDevice(DEV, ORG, config)).toEqual([]);

    // The next job, with the same frozen config: the lane has gone Overdue.
    vi.mocked(db.select).mockReset();
    vi.mocked(getVendorLaneDelivery).mockResolvedValueOnce({ lane: null, classes: new Set() });
    mockEvaluatorReads(candidates, approved(P1));
    expect((await resolveApprovedPatchesForDevice(DEV, ORG, config)).map((p) => p.patchId)).toEqual([P1]);

    expect(getVendorLaneDelivery).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(config)).not.toContain('managed');
  });

  it('a manual approval does not win over the lane on the job path, as with every other narrowing gate', async () => {
    delivering('driver');
    mockEvaluatorReads([row({ patchId: P1, category: 'driver', reportedUpdateType: 'driver' })], approved(P1));
    expect(await resolveApprovedPatchesForDevice(DEV, ORG, ringConfig())).toEqual([]);
  });

  it('a gate that already blocks the patch keeps its own reason', async () => {
    delivering('driver');
    mockEvaluatorReads([row({ patchId: P1, category: 'driver', reportedUpdateType: 'driver' })], []);
    const res = await evaluatePatchInstallEligibility({
      deviceId: DEV, orgId: ORG, config: ringConfig({ excludeCategories: ['driver'] }),
    });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'blocked_by_category' }]);
  });

  it('asks no lane question when no candidate could be left to one', async () => {
    mockEvaluatorReads([row({ patchId: P1, category: 'security', reportedUpdateType: 'quality' })], approved(P1));
    await evaluate();
    expect(getVendorLaneDelivery).not.toHaveBeenCalled();
  });

  it('a read that fails is not swallowed into either answer', async () => {
    vi.mocked(getVendorLaneDelivery).mockRejectedValue(new Error('connection lost'));
    mockEvaluatorReads([row({ patchId: P1, category: 'driver', reportedUpdateType: 'driver' })], approved(P1));
    await expect(evaluate()).rejects.toThrow('connection lost');
  });

  it('names the reason for a requested patch on the AI path too', async () => {
    delivering('driver');
    mockEvaluatorReads([row({ patchId: P1, category: 'driver', reportedUpdateType: 'driver' })], []);
    expect((await evaluate([P1])).ineligible).toEqual([{ patchId: P1, reason: 'managed_by_vendor_updates' }]);
  });
});

describe('whyNoPendingPatchInstalls (#11243)', () => {
  const delivering = () => vi.mocked(getVendorLaneDelivery).mockResolvedValue({ lane: 'dell', classes: new Set(['driver']) });
  const drv = (patchId: string) => row({ patchId, category: 'driver', reportedUpdateType: 'driver' });
  const ask = () => whyNoPendingPatchInstalls(DEV, ORG, ringConfig());

  it('the vendor lane, when every pending update is left to it', async () => {
    delivering();
    mockEvaluatorReads([drv(P1), drv(P2)], []);
    expect(await ask()).toBe('vendor_lane');
  });

  it('no one cause when something else is pending too (still needs an approval)', async () => {
    delivering();
    mockEvaluatorReads([drv(P1), row({ patchId: P2 })], []);
    expect(await ask()).toBeNull();
  });

  it('no cause when nothing is pending', async () => {
    mockEvaluatorReads([], []);
    expect(await ask()).toBeNull();
  });

  const declined = { patchId: P1, status: 'rejected', ringId: RING };
  const deferred = { patchId: P2, status: 'deferred', ringId: null };

  it('decisions, when every pending update is declined or deferred', async () => {
    mockEvaluatorReads([row({ patchId: P1 }), row({ patchId: P2 })], [declined, deferred]);
    expect(await ask()).toBe('decisions');
  });

  it('not decisions, when one of them only waits for an approval', async () => {
    mockEvaluatorReads([row({ patchId: P1 }), row({ patchId: P2 })], [declined]);
    expect(await ask()).toBeNull();
  });
});

describe('evaluatePatchInstallEligibility — the decision, with a reason for every exclusion', () => {
  it("a manual approval for the DEVICE'S ring makes a patch eligible", async () => {
    mockEvaluatorReads([row({ patchId: P1 })], [{ patchId: P1, status: 'approved', ringId: RING }]);
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig() });
    expect(res.eligible.map((e) => e.patchId)).toEqual([P1]);
    expect(res.eligible[0]).toMatchObject({ devicePatchId: `dp-${P1}`, approvalReason: 'manual', requiresReboot: false });
    expect(res.ineligible).toEqual([]);
    expect(res.ringId).toBe(RING);
    expect(typeof res.resolvedAt).toBe('string');
  });

  it('a manual approval for a DIFFERENT ring does NOT (the routes/devices/patches.ts:183-186 bug)', async () => {
    mockEvaluatorReads([row({ patchId: P1 })], [{ patchId: P1, status: 'approved', ringId: OTHER_RING }]);
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig() });
    expect(res.eligible).toEqual([]);
    expect(res.ineligible).toContainEqual({ patchId: P1, reason: 'awaiting_manual_approval' });
  });

  it('a partner-wide blanket approval (ring_id NULL) applies to every ring', async () => {
    mockEvaluatorReads([row({ patchId: P1 })], [{ patchId: P1, status: 'approved', ringId: null }]);
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig({ ringId: OTHER_RING }) });
    expect(res.eligible.map((e) => e.patchId)).toEqual([P1]);
  });

  it('reports held_by_deferral before the deferral window elapses and eligible after', async () => {
    const config = ringConfig({ autoApprove: { enabled: true, severities: ['critical'], deferralDays: 7 } });
    const releasedTwoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
    mockEvaluatorReads([row({ patchId: P1, releaseDate: releasedTwoDaysAgo })], []);
    const held = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config });
    // #7625: the deferral denial carries when the window ends (release + 7 days).
    const sevenDaysAfterRelease = new Date(new Date(releasedTwoDaysAgo).getTime() + 7 * 86_400_000).toISOString();
    expect(held.ineligible).toEqual([{ patchId: P1, reason: 'held_by_deferral', holdUntil: sevenDaysAfterRelease }]);

    const releasedTenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();
    vi.mocked(db.select).mockReset();
    mockEvaluatorReads([row({ patchId: P1, releaseDate: releasedTenDaysAgo })], []);
    const clear = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config });
    expect(clear.eligible.map((e) => e.patchId)).toEqual([P1]);
    expect(clear.eligible[0]!.approvalReason).toBe('ring_auto_approve');
  });

  it('anchors a third-party patch deferral on device_patches.created_at when release_date is null', async () => {
    const config = ringConfig({
      sources: ['os', 'third_party'],
      autoApprove: { enabled: true, severities: ['critical'], thirdPartyApps: true, deferralDays: 7 },
    });
    const firstSeen = new Date(Date.now() - 2 * 86_400_000);
    mockEvaluatorReads([row({ patchId: P1, source: 'third_party', releaseDate: null, firstSeenAt: firstSeen })], []);
    const held = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config });
    expect(held.ineligible).toEqual([{
      patchId: P1, reason: 'held_by_deferral', holdUntil: new Date(firstSeen.getTime() + 7 * 86_400_000).toISOString(),
    }]);

    vi.mocked(db.select).mockReset();
    mockEvaluatorReads([row({ patchId: P1, source: 'third_party', releaseDate: null, firstSeenAt: new Date(Date.now() - 10 * 86_400_000) })], []);
    const clear = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config });
    expect(clear.eligible.map((e) => e.patchId)).toEqual([P1]);
  });

  it('fails CLOSED when neither anchor exists', async () => {
    const config = ringConfig({ autoApprove: { enabled: true, severities: ['critical'], deferralDays: 7 } });
    mockEvaluatorReads([row({ patchId: P1, releaseDate: null, firstSeenAt: null })], []);
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config });
    expect(res.eligible).toEqual([]);
    // No usable age anchor: held, with no end date to report.
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'held_by_deferral', holdUntil: null }]);
  });

  it('reports blocked_by_category for an excluded category and blocked_by_app_rule for a denied app', async () => {
    const config = ringConfig({
      excludeCategories: ['drivers'],
      sources: ['os', 'third_party'],
      apps: [{ source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' }],
      autoApprove: { enabled: true, severities: ['critical'], thirdPartyApps: true },
    });
    mockEvaluatorReads([
      row({ patchId: P1, category: 'drivers' }),
      row({ patchId: P2, source: 'third_party', packageId: 'mozilla.firefox', version: '1.0' }),
      row({ patchId: P3 }),
    ], []);
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config });
    expect(res.ineligible).toEqual(expect.arrayContaining([
      { patchId: P1, reason: 'blocked_by_category' },
      { patchId: P2, reason: 'blocked_by_app_rule' },
    ]));
    expect(res.eligible.map((e) => e.patchId)).toEqual([P3]);
  });

  it('a ring category list holds a manually approved row with no category of its own until its device reports one', async () => {
    const approval = [{ patchId: P1, status: 'approved', ringId: RING }];
    for (const lists of [{ excludeCategories: ['drivers'] }, { categories: ['security'] }]) {
      vi.mocked(db.select).mockReset();
      mockEvaluatorReads([row({ patchId: P1, category: null })], approval);
      const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig(lists) });
      expect(res.ineligible).toEqual([{ patchId: P1, reason: 'blocked_by_category' }]);
      expect(res.eligible).toEqual([]);

      vi.mocked(db.select).mockReset();
      mockEvaluatorReads([row({ patchId: P1, category: 'security' })], approval);
      const reported = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig(lists) });
      expect(reported.eligible.map((e) => e.patchId)).toEqual([P1]);
    }
  });

  // #8184 W01 dual read: ring app rules and policy app rules both apply; the
  // stricter verdict wins, and either overrides a manual approval.
  it('a RING app rule denies a manually approved patch (policy has no rules)', async () => {
    const config = ringConfig({
      ringAppRules: [{ source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' }],
      apps: [],
    });
    mockEvaluatorReads(
      [row({ patchId: P1, source: 'third_party', packageId: 'mozilla.firefox', version: '130.0' }), row({ patchId: P2 })],
      [{ patchId: P1, status: 'approved', ringId: RING }, { patchId: P2, status: 'approved', ringId: RING }],
    );
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'blocked_by_app_rule' }]);
    expect(res.eligible.map((e) => e.patchId)).toEqual([P2]);
  });

  // The evaluator keeps enforcing the legacy `apps` key: a job snapshotted
  // before the W02 cutover carries its rules only there (#8186). The LIVE
  // resolver no longer populates it (see resolveDevicePatchEvaluationConfig).
  it('a legacy `apps` rule (frozen pre-cutover snapshot) still denies a manually approved patch', async () => {
    const config = ringConfig({
      ringAppRules: [],
      apps: [{ source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' }],
    });
    mockEvaluatorReads(
      [row({ patchId: P1, source: 'third_party', packageId: 'mozilla.firefox', version: '130.0' })],
      [{ patchId: P1, status: 'approved', ringId: RING }],
    );
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'blocked_by_app_rule' }]);
    expect(res.eligible).toEqual([]);
  });

  it('a pin that allows on one side does not override a pin that holds on the other', async () => {
    const config = ringConfig({
      ringAppRules: [{ source: 'third_party', packageId: 'Mozilla.Firefox', action: 'pin', pinnedVersion: '200' }],
      apps: [{ source: 'custom', packageId: 'MOZILLA.FIREFOX', action: 'pin', pinnedVersion: '120' }],
    });
    mockEvaluatorReads(
      [row({ patchId: P1, source: 'third_party', packageId: 'mozilla.firefox', version: '130.0' })],
      [{ patchId: P1, status: 'approved', ringId: RING }],
    );
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'blocked_by_app_rule' }]);
  });

  it('an unidentified third-party patch is still allowed with a warning when only the ring has rules', async () => {
    const config = ringConfig({
      ringAppRules: [{ source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' }],
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockEvaluatorReads(
      [row({ patchId: P1, source: 'third_party', packageId: null })],
      [{ patchId: P1, status: 'approved', ringId: RING }],
    );
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config });
    expect(res.eligible.map((e) => e.patchId)).toEqual([P1]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('cannot be matched against app rules'));
    warn.mockRestore();
  });

  it('reports blocked_by_source when the policy sources exclude the patch', async () => {
    mockEvaluatorReads([row({ patchId: P1, source: 'third_party' })], [{ patchId: P1, status: 'approved', ringId: null }]);
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig({ sources: ['os'] }) });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'blocked_by_source' }]);
  });

  it('reports superseded when patches.superseded_by is set — only when asked to', async () => {
    mockEvaluatorReads([row({ patchId: P1, supersededBy: 'KB-newer' })], [{ patchId: P1, status: 'approved', ringId: null }]);
    const ai = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig(), excludeSuperseded: true });
    expect(ai.ineligible).toEqual([{ patchId: P1, reason: 'superseded' }]);

    // The executor path never excluded superseded patches; parity is preserved
    // until that gap is fixed on its own (recorded as a follow-up).
    vi.mocked(db.select).mockReset();
    mockEvaluatorReads([row({ patchId: P1, supersededBy: 'KB-newer' })], [{ patchId: P1, status: 'approved', ringId: null }]);
    const executor = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig() });
    expect(executor.eligible.map((e) => e.patchId)).toEqual([P1]);
  });

  it('reports not_outstanding for status = missing (the tombstone) as well as installed, and for an unknown id', async () => {
    mockEvaluatorReads([
      row({ patchId: P1, status: 'missing' }),
      row({ patchId: P2, status: 'installed' }),
    ], [{ patchId: P1, status: 'approved', ringId: null }, { patchId: P2, status: 'approved', ringId: null }]);
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig(), patchIds: [P1, P2, P3] });
    expect(res.eligible).toEqual([]);
    expect(res.ineligible).toEqual(expect.arrayContaining([
      { patchId: P1, reason: 'not_outstanding' },
      { patchId: P2, reason: 'not_outstanding' },
      { patchId: P3, reason: 'not_outstanding' },
    ]));
    expect(res.ineligible).toHaveLength(3);
  });

  it('ringReferenceInvalid denies every outstanding candidate, manual approvals included (#8186)', async () => {
    mockEvaluatorReads(
      [row({ patchId: P1 }), row({ patchId: P2, status: 'installed' })],
      [{ patchId: P1, status: 'approved', ringId: null }],
    );
    const res = await evaluatePatchInstallEligibility({
      deviceId: DEV, orgId: ORG, patchIds: [P1, P2],
      config: ringConfig({ ringId: null, ringPartnerId: null, ringReferenceInvalid: true }),
    });
    expect(res.eligible).toEqual([]);
    expect(res.ineligible).toEqual([
      { patchId: P2, reason: 'not_outstanding' },
      { patchId: P1, reason: 'ring_reference_invalid' },
    ]);
    // No approvals read: the decision never reaches the manual-approval step.
    expect(vi.mocked(db.select)).toHaveBeenCalledTimes(2);
  });

  it("a ring owned by ANOTHER partner fails closed like any invalid reference — even a partner-wide manual approval is denied (#8186)", async () => {
    mockEvaluatorReads([row({ patchId: P1 })], [{ patchId: P1, status: 'approved', ringId: null }]);
    const res = await evaluatePatchInstallEligibility({
      deviceId: DEV, orgId: ORG, patchIds: [P1],
      config: ringConfig({ ringPartnerId: 'someone-else', ringAppRules: [] }),
    });
    expect(res.eligible).toEqual([]);
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'ring_reference_invalid' }]);
    expect(res.ringId).toBeNull();
  });

  it('reports no_ring_resolved when the device matches no ring and nothing is manually approved', async () => {
    mockEvaluatorReads([row({ patchId: P1 })], []);
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig({ ringId: null, ringPartnerId: null }) });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'no_ring_resolved' }]);
    expect(res.ringId).toBeNull();
  });

  it('reports awaiting_manual_approval when the ring exists but auto-approve does not admit the patch', async () => {
    mockEvaluatorReads([row({ patchId: P1, severity: 'low' })], []);
    const res = await evaluatePatchInstallEligibility({
      deviceId: DEV, orgId: ORG, config: ringConfig({ autoApprove: { enabled: true, severities: ['critical'] } }),
    });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'awaiting_manual_approval' }]);
  });

  it('narrows to the requested patchIds and never widens beyond them', async () => {
    mockEvaluatorReads([row({ patchId: P1 }), row({ patchId: P2 })], [
      { patchId: P1, status: 'approved', ringId: null },
      { patchId: P2, status: 'approved', ringId: null },
    ]);
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig(), patchIds: [P2] });
    expect(res.eligible.map((e) => e.patchId)).toEqual([P2]);
    expect(res.ineligible).toEqual([]);
  });

  it('pins the outstanding read to the org — device_patches.org_id is the tenant boundary, not the device id', async () => {
    mockEvaluatorReads([row({ patchId: P1 })], []);
    await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig() });
    const pendingChain = vi.mocked(db.select).mock.results[1]!.value as { where: ReturnType<typeof vi.fn> };
    const condition = JSON.stringify(pendingChain.where.mock.calls[0]![0]);
    expect(condition).toContain(ORG);
    expect(condition).toContain(DEV);
  });

  it('an org without a partner has no approvals: every candidate is ineligible, never thrown', async () => {
    mockEvaluatorReads([], [], null);
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig(), patchIds: [P1] });
    expect(res.eligible).toEqual([]);
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'not_outstanding' }]);
    expect(vi.mocked(db.select)).toHaveBeenCalledTimes(1);
  });
});

describe('evaluatePatchInstallEligibility — per-user winget installs are never eligible (#10249)', () => {
  // The SYSTEM agent cannot install into a user's profile (#2727). Before
  // #10249 the evaluator never read device_patches.scope, so patch jobs and
  // the AI patch plan dispatched these and failed — or, after an agent
  // restart, installed a second machine-wide copy.
  it('denies a manually approved scope=user row with unsupported_user_scope; machine and NULL scope stay eligible', async () => {
    mockEvaluatorReads(
      [
        row({ patchId: P1, source: 'third_party', packageId: 'Zoom.Zoom', scope: 'user' }),
        row({ patchId: P2, source: 'third_party', packageId: 'Mozilla.Firefox', scope: 'machine' }),
        row({ patchId: P3, scope: null }),
      ],
      [
        { patchId: P1, status: 'approved', ringId: null },
        { patchId: P2, status: 'approved', ringId: null },
        { patchId: P3, status: 'approved', ringId: null },
      ],
    );
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig() });
    expect(res.eligible.map((e) => e.patchId)).toEqual([P2, P3]);
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'unsupported_user_scope' }]);
  });

  it('ring auto-approve does not admit a scope=user row either, and the job executor never sees it', async () => {
    const config = ringConfig({ autoApprove: { enabled: true, severities: ['critical'] } });
    mockEvaluatorReads([row({ patchId: P1, scope: 'user' }), row({ patchId: P2, scope: 'machine' })], []);
    const approved = await resolveApprovedPatchesForDevice(DEV, ORG, config);
    expect(approved.map((p) => p.patchId)).toEqual([P2]);
  });

  it('a non-outstanding scope=user row still reports not_outstanding (status is checked first)', async () => {
    mockEvaluatorReads([row({ patchId: P1, scope: 'user', status: 'missing' })], []);
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig(), patchIds: [P1] });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'not_outstanding' }]);
  });
});

describe('resolveApprovedPatchesForDevice — golden-fixture parity with the pre-extraction evaluator', () => {
  it('returns exactly what it returned before the extraction (shape, order, fields)', async () => {
    mockEvaluatorReads([
      row({ patchId: P1, devicePatchId: 'dp-1', externalId: 'KB1', title: 'One', category: 'security', severity: 'critical', requiresReboot: true }),
      row({ patchId: P2, devicePatchId: 'dp-2', externalId: 'KB2', title: 'Two', category: 'updates', severity: 'low' }),
      row({ patchId: P3, devicePatchId: 'dp-3', externalId: 'KB3', title: 'Three', category: 'security', severity: 'important', supersededBy: 'KB9' }),
    ], [{ patchId: P2, status: 'approved', ringId: RING }]);
    const approved = await resolveApprovedPatchesForDevice(DEV, ORG, ringConfig({
      autoApprove: { enabled: true, severities: ['critical', 'important'] },
    }));
    expect(approved).toEqual([
      { patchId: P1, devicePatchId: 'dp-1', externalId: 'KB1', title: 'One', category: 'security', severity: 'critical', requiresReboot: true, approvalReason: 'ring_auto_approve' },
      { patchId: P2, devicePatchId: 'dp-2', externalId: 'KB2', title: 'Two', category: 'updates', severity: 'low', requiresReboot: false, approvalReason: 'manual' },
      // superseded is NOT excluded on the executor path (parity).
      { patchId: P3, devicePatchId: 'dp-3', externalId: 'KB3', title: 'Three', category: 'security', severity: 'important', requiresReboot: false, approvalReason: 'ring_auto_approve' },
    ]);
  });

  // #8184: the executor's entry point, not just the config-injected core, must
  // deny on a ring app rule (the executor tests mock this function).
  it('drops a manually approved patch blocked by a RING app rule', async () => {
    mockEvaluatorReads(
      [
        row({ patchId: P1, source: 'third_party', packageId: 'Mozilla.Firefox', version: '130.0' }),
        row({ patchId: P2 }),
      ],
      [{ patchId: P1, status: 'approved', ringId: RING }, { patchId: P2, status: 'approved', ringId: RING }],
    );
    const approved = await resolveApprovedPatchesForDevice(DEV, ORG, ringConfig({
      sources: ['os', 'third_party'],
      ringAppRules: [{ source: 'third_party', packageId: 'mozilla.firefox', action: 'block' }],
      apps: [],
    }));
    expect(approved.map((p) => p.patchId)).toEqual([P2]);
  });

  it('ignores a ring owned by another partner (cross-partner ring guard) exactly as before', async () => {
    mockEvaluatorReads([row({ patchId: P1 })], [{ patchId: P1, status: 'approved', ringId: RING }]);
    const approved = await resolveApprovedPatchesForDevice(DEV, ORG, ringConfig({ ringPartnerId: 'someone-else' }));
    // Ring-scoped approval for a ring that is ignored → no match.
    expect(approved).toEqual([]);
  });
});

// An AI-initiated install job (manage_patches install) names its patches in
// patch_jobs.patches.patchIds. The executor's entry point must judge ONLY
// those, under every gate, and never widen to the rest of the device.
describe('resolveApprovedPatchesForDevice — a requested patch list', () => {
  const bothApproved = [
    { patchId: P1, status: 'approved', ringId: null },
    { patchId: P2, status: 'approved', ringId: null },
  ];

  it('returns only the requested patch when another is approved and outstanding too', async () => {
    mockEvaluatorReads([row({ patchId: P1 }), row({ patchId: P2 })], bothApproved);
    const approved = await resolveApprovedPatchesForDevice(DEV, ORG, ringConfig(), { patchIds: [P1], excludeSuperseded: true });
    expect(approved.map((p) => p.patchId)).toEqual([P1]);
  });

  it('the list reaches the evaluator: the outstanding read is keyed on the requested ids', async () => {
    mockEvaluatorReads([row({ patchId: P1 })], bothApproved);
    await resolveApprovedPatchesForDevice(DEV, ORG, ringConfig(), { patchIds: [P1], excludeSuperseded: true });
    const pendingChain = vi.mocked(db.select).mock.results[1]!.value as { where: ReturnType<typeof vi.fn> };
    const condition = JSON.stringify(pendingChain.where.mock.calls[0]![0]);
    expect(condition).toContain(P1);
    expect(condition).not.toContain(P2);
  });

  it('a requested patch that is not approved is not returned', async () => {
    mockEvaluatorReads([row({ patchId: P1 }), row({ patchId: P2 })], [{ patchId: P2, status: 'approved', ringId: null }]);
    const approved = await resolveApprovedPatchesForDevice(DEV, ORG, ringConfig({ ringId: null, ringPartnerId: null }), {
      patchIds: [P1], excludeSuperseded: true,
    });
    expect(approved).toEqual([]);
  });

  it('a requested superseded patch is excluded when asked to (the AI path verdict)', async () => {
    mockEvaluatorReads([row({ patchId: P1, supersededBy: 'KB-newer' })], [{ patchId: P1, status: 'approved', ringId: null }]);
    const approved = await resolveApprovedPatchesForDevice(DEV, ORG, ringConfig(), { patchIds: [P1], excludeSuperseded: true });
    expect(approved).toEqual([]);
  });

  it('an empty requested list resolves to nothing and reads nothing', async () => {
    const approved = await resolveApprovedPatchesForDevice(DEV, ORG, ringConfig(), { patchIds: [], excludeSuperseded: true });
    expect(approved).toEqual([]);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('without a list the outstanding read stays status-keyed (every outstanding patch, unchanged)', async () => {
    mockEvaluatorReads([row({ patchId: P1 }), row({ patchId: P2 })], bothApproved);
    const approved = await resolveApprovedPatchesForDevice(DEV, ORG, ringConfig());
    expect(approved.map((p) => p.patchId)).toEqual([P1, P2]);
  });
});

describe('resolvePatchInstallEligibility — the live composition', () => {
  function mockDevice(found: boolean) {
    vi.mocked(db.select).mockReturnValueOnce(chain('limit', found ? [{ id: DEV, orgId: ORG }] : []) as never);
  }
  function mockRingRow(deferralDays: number, partnerId = PARTNER) {
    vi.mocked(db.select).mockReturnValueOnce(chain('limit', [{ deferralDays, partnerId, enabled: true }]) as never);
  }
  const policyLocal = (o: Record<string, unknown> = {}) => ({
    configPolicyId: 'cp-1', configPolicyName: 'Workstations', orgId: ORG, featureLinkId: 'fl-1',
    featurePolicyId: RING, sourcePolicyId: 'cp-1', inherited: false,
    settings: { sources: ['os'], autoApprove: false, autoApproveSeverities: [], autoApproveDeferralDays: 0, apps: [] },
    ring: {
      classification: 'valid_ring', valid: true, ringId: RING, ringName: 'Ring A',
      categoryRules: [{ category: 'security', autoApprove: true }], categories: [], excludeCategories: [], autoApprove: {},
    },
    ...o,
  });

  it('returns device_not_in_org for every requested id when the device is not in the org', async () => {
    mockDevice(false);
    const res = await resolvePatchInstallEligibility({ deviceId: DEV, orgId: ORG, patchIds: [P1, P2] });
    expect(res.eligible).toEqual([]);
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'device_not_in_org' }, { patchId: P2, reason: 'device_not_in_org' }]);
    expect(res.ringId).toBeNull();
    expect(resolvePatchConfigPolicyForDevice).not.toHaveBeenCalled();
  });

  it("resolves the device's effective ring live, reads its deferral window, and excludes superseded patches", async () => {
    mockDevice(true);
    vi.mocked(resolvePatchConfigPolicyForDevice).mockResolvedValue({ configPolicyId: 'cp-1' } as never);
    vi.mocked(loadPolicyLocalPatchConfig).mockResolvedValue(policyLocal() as never);
    mockRingRow(30);
    mockEvaluatorReads([
      row({ patchId: P1, releaseDate: new Date(Date.now() - 2 * 86_400_000).toISOString() }),
      row({ patchId: P2, supersededBy: 'KB-newer' }),
      row({ patchId: P3 }),
    ], []);
    const res = await resolvePatchInstallEligibility({ deviceId: DEV, orgId: ORG, patchIds: [P1, P2, P3] });
    expect(res.ringId).toBe(RING);
    expect(res.ineligible).toEqual(expect.arrayContaining([
      { patchId: P1, reason: 'held_by_deferral', holdUntil: expect.any(String) },
      { patchId: P2, reason: 'superseded' },
    ]));
    expect(res.eligible.map((e) => e.patchId)).toEqual([P3]);
    expect(res.eligible[0]!.approvalReason).toBe('category_rule');
    expect(loadPolicyLocalPatchConfig).toHaveBeenCalledWith('cp-1');
  });

  // The live path stripped a rule's autoApproveUnrated exactly as the job
  // snapshot did; the Patches tab and the AI plan must agree with the job.
  it.each([
    ['true', { autoApproveUnrated: true }, [P1, P2]],
    ['false', { autoApproveUnrated: false }, []],
    ['absent', {}, []],
    ['malformed', { autoApproveUnrated: 'true' }, []],
  ])('category rule autoApproveUnrated %s decides unrated patches (#12626)', async (_label, flag, expected) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockDevice(true);
    vi.mocked(resolvePatchConfigPolicyForDevice).mockResolvedValue({ configPolicyId: 'cp-1' } as never);
    vi.mocked(loadPolicyLocalPatchConfig).mockResolvedValue(policyLocal({
      ring: {
        classification: 'valid_ring', valid: true, ringId: RING, ringName: 'Ring A',
        categoryRules: [{ category: 'driver', autoApprove: true, autoApproveSeverities: ['critical'], ...flag }],
        categories: [], excludeCategories: [], autoApprove: {},
      },
    }) as never);
    mockRingRow(0);
    mockEvaluatorReads([
      row({ patchId: P1, category: 'driver', severity: 'unknown' }),
      row({ patchId: P2, category: 'driver', severity: null }),
      row({ patchId: P3, category: 'driver', severity: 'low' }),
    ], []);
    const res = await resolvePatchInstallEligibility({ deviceId: DEV, orgId: ORG });
    expect(res.eligible.map((e) => e.patchId)).toEqual(expected);
    expect(res.ineligible).toContainEqual({ patchId: P3, reason: 'awaiting_manual_approval' });
    warn.mockRestore();
  });

  it('with no patch policy at all, only a manual partner-wide approval can admit a patch', async () => {
    mockDevice(true);
    vi.mocked(resolvePatchConfigPolicyForDevice).mockResolvedValue(null);
    mockEvaluatorReads([row({ patchId: P1 }), row({ patchId: P2 })], [{ patchId: P1, status: 'approved', ringId: null }]);
    const res = await resolvePatchInstallEligibility({ deviceId: DEV, orgId: ORG });
    expect(res.ringId).toBeNull();
    expect(res.eligible.map((e) => e.patchId)).toEqual([P1]);
    expect(res.ineligible).toEqual([{ patchId: P2, reason: 'no_ring_resolved' }]);
    expect(loadPolicyLocalPatchConfig).not.toHaveBeenCalled();
  });

  it('fails CLOSED when the ring vanishes between resolution and the deferral read — no ring, loudly', async () => {
    mockDevice(true);
    vi.mocked(resolvePatchConfigPolicyForDevice).mockResolvedValue({ configPolicyId: 'cp-1' } as never);
    vi.mocked(loadPolicyLocalPatchConfig).mockResolvedValue(policyLocal() as never);
    // The ring row read comes back empty (deleted mid-flight).
    vi.mocked(db.select).mockReturnValueOnce(chain('limit', []) as never);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Category rule on the (vanished) ring would otherwise admit P1.
    mockEvaluatorReads([row({ patchId: P1 })], []);
    const res = await resolvePatchInstallEligibility({ deviceId: DEV, orgId: ORG });
    expect(res.ringId).toBeNull();
    expect(res.eligible).toEqual([]);
    // Treating it as "no ring" would drop the ring's app rules, the only rules
    // there are after the cutover — deny instead (#8186).
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'ring_reference_invalid' }]);
    expect(captureException).toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('an invalid ring reference fails CLOSED: even a manually approved patch is denied ring_reference_invalid (#8186)', async () => {
    mockDevice(true);
    vi.mocked(resolvePatchConfigPolicyForDevice).mockResolvedValue({ configPolicyId: 'cp-1' } as never);
    vi.mocked(loadPolicyLocalPatchConfig).mockResolvedValue(policyLocal({
      ring: { classification: 'missing_target', valid: false, ringId: null, ringName: null, categoryRules: [], categories: [], excludeCategories: [], autoApprove: {}, appRules: [] },
    }) as never);
    mockEvaluatorReads([row({ patchId: P1 }), row({ patchId: P2 })], [{ patchId: P1, status: 'approved', ringId: null }]);
    const res = await resolvePatchInstallEligibility({ deviceId: DEV, orgId: ORG, patchIds: [P1, P2, P3] });
    expect(res.ringId).toBeNull();
    expect(res.eligible).toEqual([]);
    expect(res.ineligible).toEqual([
      { patchId: P3, reason: 'not_outstanding' },
      { patchId: P1, reason: 'ring_reference_invalid' },
      { patchId: P2, reason: 'ring_reference_invalid' },
    ]);
  });

  it('a policy with NO ring keeps manual approvals: still approved `manual` (#8186)', async () => {
    mockDevice(true);
    vi.mocked(resolvePatchConfigPolicyForDevice).mockResolvedValue({ configPolicyId: 'cp-1' } as never);
    vi.mocked(loadPolicyLocalPatchConfig).mockResolvedValue(policyLocal({
      featurePolicyId: null,
      ring: { classification: 'null', valid: true, ringId: null, ringName: null, categoryRules: [], categories: [], excludeCategories: [], autoApprove: {}, appRules: [] },
    }) as never);
    mockEvaluatorReads([row({ patchId: P1 }), row({ patchId: P2 })], [{ patchId: P1, status: 'approved', ringId: null }]);
    const res = await resolvePatchInstallEligibility({ deviceId: DEV, orgId: ORG });
    expect(res.ringId).toBeNull();
    expect(res.eligible.map((e) => [e.patchId, e.approvalReason])).toEqual([[P1, 'manual']]);
    expect(res.ineligible).toEqual([{ patchId: P2, reason: 'no_ring_resolved' }]);
  });

  it("threads the resolved ring's app rules into the live evaluation (#8184)", async () => {
    mockDevice(true);
    vi.mocked(resolvePatchConfigPolicyForDevice).mockResolvedValue({ configPolicyId: 'cp-1' } as never);
    vi.mocked(loadPolicyLocalPatchConfig).mockResolvedValue(policyLocal({
      settings: {
        sources: ['os', 'third_party'], autoApprove: false, autoApproveSeverities: [], autoApproveDeferralDays: 0,
        apps: [{ source: 'custom', packageId: 'acme.tool', action: 'block' }],
      },
      ring: {
        classification: 'valid_ring', valid: true, ringId: RING, ringName: 'Ring A',
        categoryRules: [], categories: [], excludeCategories: [], autoApprove: {},
        appRules: [{ source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' }],
      },
    }) as never);
    mockRingRow(0);
    mockEvaluatorReads(
      [
        row({ patchId: P1, source: 'third_party', packageId: 'mozilla.firefox', version: '130.0' }),
        row({ patchId: P2, source: 'third_party', packageId: 'acme.tool', version: '2.0' }),
        row({ patchId: P3, source: 'third_party', packageId: 'zoom.zoom', version: '6.0' }),
      ],
      [P1, P2, P3].map((patchId) => ({ patchId, status: 'approved', ringId: null })),
    );
    const res = await resolvePatchInstallEligibility({ deviceId: DEV, orgId: ORG });
    expect(res.ringId).toBe(RING);
    // Cutover (#8186): only the ring's rule (P1) is enforced. The policy's own
    // inline rule (P2) is no longer read — the backfill moved it to the ring.
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'blocked_by_app_rule' }]);
    expect(res.eligible.map((e) => e.patchId)).toEqual([P2, P3]);
  });
});

describe('resolveDevicePatchEvaluationConfig — ring app rules (#8184)', () => {
  const ringResolution = (o: Record<string, unknown> = {}) => ({
    classification: 'valid_ring', valid: true, ringId: RING, ringName: 'Ring A',
    categoryRules: [], categories: [], excludeCategories: [], autoApprove: {},
    appRules: [{ source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' }],
    ...o,
  });
  const local = (ring: Record<string, unknown>) => ({
    configPolicyId: 'cp-1', configPolicyName: 'Workstations', orgId: ORG, featureLinkId: 'fl-1',
    featurePolicyId: RING, sourcePolicyId: 'cp-1', inherited: false,
    settings: {
      sources: ['os'], autoApprove: false, autoApproveSeverities: [], autoApproveDeferralDays: 0,
      apps: [{ source: 'custom', packageId: 'acme.tool', action: 'block' }],
    },
    ring,
  });

  beforeEach(() => {
    vi.mocked(resolvePatchConfigPolicyForDevice).mockResolvedValue({ configPolicyId: 'cp-1' } as never);
  });

  it('carries the ring rules as ringAppRules and no longer reads the policy rules (#8186 cutover)', async () => {
    vi.mocked(loadPolicyLocalPatchConfig).mockResolvedValue(local(ringResolution()) as never);
    vi.mocked(db.select).mockReturnValueOnce(chain('limit', [{ deferralDays: 0, partnerId: PARTNER, enabled: true }]) as never);
    const config = await resolveDevicePatchEvaluationConfig(DEV);
    expect(config.ringAppRules).toEqual([{ source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' }]);
    expect(config.apps ?? []).toEqual([]);
    expect(config.ringReferenceInvalid).toBeFalsy();
  });

  // #14133: the ring's outcome switches reach the evaluator config.
  it('carries the ring switches into the config (holdFailingVersions off)', async () => {
    vi.mocked(loadPolicyLocalPatchConfig).mockResolvedValue(local(ringResolution({
      holdFailingVersions: false, restorePreviousOnMissing: true,
    })) as never);
    vi.mocked(db.select).mockReturnValueOnce(chain('limit', [{ deferralDays: 0, partnerId: PARTNER, enabled: true }]) as never);
    const config = await resolveDevicePatchEvaluationConfig(DEV);
    expect(config.holdFailingVersions).toBe(false);
    expect(config.restorePreviousOnMissing).toBe(true);
  });

  it('a ring resolution without the switches, or no ring at all, defaults both to true', async () => {
    vi.mocked(loadPolicyLocalPatchConfig).mockResolvedValue(local(ringResolution()) as never);
    vi.mocked(db.select).mockReturnValueOnce(chain('limit', [{ deferralDays: 0, partnerId: PARTNER, enabled: true }]) as never);
    let config = await resolveDevicePatchEvaluationConfig(DEV);
    expect(config.holdFailingVersions).toBe(true);
    expect(config.restorePreviousOnMissing).toBe(true);

    vi.mocked(resolvePatchConfigPolicyForDevice).mockResolvedValueOnce(null as never);
    config = await resolveDevicePatchEvaluationConfig(DEV);
    expect(config.holdFailingVersions).toBe(true);
    expect(config.restorePreviousOnMissing).toBe(true);
  });

  it('a policy with no ring has no app rules at all and is not marked invalid', async () => {
    vi.mocked(loadPolicyLocalPatchConfig).mockResolvedValue(local(ringResolution({
      classification: 'null', valid: true, ringId: null, ringName: null, appRules: [],
    })) as never);
    const config = await resolveDevicePatchEvaluationConfig(DEV);
    expect(config.ringId).toBeNull();
    expect(config.apps ?? []).toEqual([]);
    expect(config.ringAppRules ?? []).toEqual([]);
    expect(config.ringReferenceInvalid).toBeFalsy();
  });

  it('an invalid ring reference is marked ringReferenceInvalid and carries no rules', async () => {
    for (const classification of ['missing_target', 'legacy_patch_policy', 'config_policy_uuid']) {
      vi.mocked(loadPolicyLocalPatchConfig).mockResolvedValue(local(ringResolution({
        classification, valid: false, ringId: null, ringName: null, appRules: [],
      })) as never);
      const config = await resolveDevicePatchEvaluationConfig(DEV);
      expect(config.ringId, classification).toBeNull();
      expect(config.ringReferenceInvalid, classification).toBe(true);
      expect(config.apps ?? [], classification).toEqual([]);
    }
  });

  it('a ring deleted or disabled between resolution and the read fails closed (#8909)', async () => {
    vi.mocked(loadPolicyLocalPatchConfig).mockResolvedValue(local(ringResolution()) as never);
    // Soft delete = `enabled = false`: the row still exists, so only the
    // enabled flag tells the live gate the ring is gone.
    vi.mocked(db.select).mockReturnValueOnce(
      chain('limit', [{ deferralDays: 0, partnerId: PARTNER, enabled: false }]) as never,
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const config = await resolveDevicePatchEvaluationConfig(DEV);
    expect(config.ringId).toBeNull();
    expect(config.ringAppRules ?? []).toEqual([]);
    expect(config.ringReferenceInvalid).toBe(true);
    expect(captureException).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('disabled'),
    }));
    warn.mockRestore();
  });

  it('a ring that vanishes mid-resolution fails closed: marked invalid, no rules', async () => {
    vi.mocked(loadPolicyLocalPatchConfig).mockResolvedValue(local(ringResolution()) as never);
    vi.mocked(db.select).mockReturnValueOnce(chain('limit', []) as never);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const config = await resolveDevicePatchEvaluationConfig(DEV);
    // It took the vanished-ring fail-closed branch, not the happy path.
    expect(captureException).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('vanished between resolution and read'),
    }));
    expect(config.ringId).toBeNull();
    expect(config.ringAppRules ?? []).toEqual([]);
    expect(config.apps ?? []).toEqual([]);
    expect(config.ringReferenceInvalid).toBe(true);
    warn.mockRestore();
  });

  // A job that names its patches records `ring_unavailable` rather than "not
  // eligible" when the device's ring is gone; the resolver says which it is.
  it('ringUnavailable: true only for a disabled (soft-deleted) ring, false for other invalid references', async () => {
    vi.mocked(loadPolicyLocalPatchConfig).mockResolvedValue(local(ringResolution({
      classification: 'disabled_ring', valid: false, ringId: null, ringName: null, appRules: [],
    })) as never);
    const disabled = await resolveDevicePatchEvaluation(DEV);
    expect(disabled.ringUnavailable).toBe(true);
    expect(disabled.config.ringReferenceInvalid).toBe(true);

    for (const classification of ['missing_target', 'legacy_patch_policy', 'config_policy_uuid']) {
      vi.mocked(loadPolicyLocalPatchConfig).mockResolvedValue(local(ringResolution({
        classification, valid: false, ringId: null, ringName: null, appRules: [],
      })) as never);
      const other = await resolveDevicePatchEvaluation(DEV);
      expect(other.ringUnavailable, classification).toBe(false);
      expect(other.config.ringReferenceInvalid, classification).toBe(true);
    }
  });

  it('ringUnavailable: true when the ring is disabled or gone between resolution and the read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const ringRow of [[{ deferralDays: 0, partnerId: PARTNER, enabled: false }], []]) {
      vi.mocked(loadPolicyLocalPatchConfig).mockResolvedValue(local(ringResolution()) as never);
      vi.mocked(db.select).mockReturnValueOnce(chain('limit', ringRow) as never);
      const res = await resolveDevicePatchEvaluation(DEV);
      expect(res.ringUnavailable).toBe(true);
      expect(res.config.ringReferenceInvalid).toBe(true);
    }
    warn.mockRestore();
  });

  it('ringUnavailable: false for a live ring and for no policy at all', async () => {
    vi.mocked(loadPolicyLocalPatchConfig).mockResolvedValue(local(ringResolution()) as never);
    vi.mocked(db.select).mockReturnValueOnce(chain('limit', [{ deferralDays: 0, partnerId: PARTNER, enabled: true }]) as never);
    expect((await resolveDevicePatchEvaluation(DEV)).ringUnavailable).toBe(false);

    vi.mocked(resolvePatchConfigPolicyForDevice).mockResolvedValue(null as never);
    expect((await resolveDevicePatchEvaluation(DEV)).ringUnavailable).toBe(false);
  });
});

// Windows feature releases follow the ring's feature-update policy
// (block | allow | pin). The gate sits after the category filter and before
// app rules, and like those it overrides a manual approval.
describe('evaluatePatchInstallEligibility — Windows feature-update policy', () => {
  const feature = (patchId: string, title: string) =>
    row({ patchId, title, category: 'feature', severity: 'unknown', source: 'microsoft' });

  it('block denies a manually approved feature release', async () => {
    mockEvaluatorReads(
      [feature(P1, 'Windows 11, version 25H2')],
      [{ patchId: P1, status: 'approved', ringId: RING }],
    );
    const res = await evaluatePatchInstallEligibility({
      deviceId: DEV, orgId: ORG, config: ringConfig({ featureUpdates: { mode: 'block' } }),
    });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'blocked_by_feature_update_policy' }]);
    expect(res.eligible).toEqual([]);
  });

  it('an absent policy (legacy snapshot) means block', async () => {
    mockEvaluatorReads(
      [feature(P1, 'Windows 11, version 25H2')],
      [{ patchId: P1, status: 'approved', ringId: RING }],
    );
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig() });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'blocked_by_feature_update_policy' }]);
    expect(res.eligible).toEqual([]);
  });

  it('allow lets a feature release reach the approval rules', async () => {
    mockEvaluatorReads(
      [feature(P1, 'Windows 11, version 26H2')],
      [{ patchId: P1, status: 'approved', ringId: RING }],
    );
    const res = await evaluatePatchInstallEligibility({
      deviceId: DEV, orgId: ORG, config: ringConfig({ featureUpdates: { mode: 'allow' } }),
    });
    expect(res.eligible.map((e) => e.patchId)).toEqual([P1]);
  });

  it('pin allows exactly the pinned release and denies every other one', async () => {
    mockEvaluatorReads(
      [
        feature(P1, 'Windows 11, version 25H2'),
        feature(P2, 'Windows 11, version 26H2'),
        feature(P3, 'Feature update to Windows 10, version 22H2 via Enablement Package (KB5015684)'),
      ],
      [
        { patchId: P1, status: 'approved', ringId: RING },
        { patchId: P2, status: 'approved', ringId: RING },
        { patchId: P3, status: 'approved', ringId: RING },
      ],
    );
    const res = await evaluatePatchInstallEligibility({
      deviceId: DEV, orgId: ORG,
      config: ringConfig({ featureUpdates: { mode: 'pin', product: 'windows-11', targetVersion: '25H2' } }),
    });
    expect(res.eligible.map((e) => e.patchId)).toEqual([P1]);
    expect(res.ineligible).toEqual(expect.arrayContaining([
      { patchId: P2, reason: 'blocked_by_feature_update_policy' },
      { patchId: P3, reason: 'blocked_by_feature_update_policy' },
    ]));
  });

  // A Windows Update row whose device has not reported a category since
  // devices kept their own is held for its device's next report; a manual
  // approval must not carry a release the ring blocks past this gate.
  it('a manually approved Windows row with no category of its own and a release title is blocked until its device reports a category that is not feature', async () => {
    const held = row({ patchId: P1, title: 'Windows 11, version 25H2', category: null, severity: 'unknown', source: 'microsoft' });
    const approval = [{ patchId: P1, status: 'approved', ringId: RING }];

    mockEvaluatorReads([held], approval);
    let res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig({ featureUpdates: { mode: 'block' } }) });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'blocked_by_feature_update_policy' }]);
    expect(res.eligible).toEqual([]);

    // A legacy snapshot with no policy means block as well.
    vi.mocked(db.select).mockReset();
    mockEvaluatorReads([held], approval);
    res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig() });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'blocked_by_feature_update_policy' }]);

    // A pin to another release blocks it too.
    vi.mocked(db.select).mockReset();
    mockEvaluatorReads([{ ...held, title: 'Windows 11, version 26H2' }], approval);
    res = await evaluatePatchInstallEligibility({
      deviceId: DEV, orgId: ORG, config: ringConfig({ featureUpdates: { mode: 'pin', product: 'windows-11', targetVersion: '25H2' } }),
    });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'blocked_by_feature_update_policy' }]);

    // The device reports feature: still blocked.
    vi.mocked(db.select).mockReset();
    mockEvaluatorReads([{ ...held, category: 'feature' }], approval);
    res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig({ featureUpdates: { mode: 'block' } }) });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'blocked_by_feature_update_policy' }]);

    // The device reports a category that is not feature: the manual approval installs it.
    vi.mocked(db.select).mockReset();
    mockEvaluatorReads([{ ...held, category: 'system' }], approval);
    res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig({ featureUpdates: { mode: 'block' } }) });
    expect(res.eligible.map((e) => e.patchId)).toEqual([P1]);
  });

  it('a ring that allows feature releases lets a manually approved row with no category through', async () => {
    mockEvaluatorReads(
      [row({ patchId: P1, title: 'Windows 11, version 25H2', category: null, severity: 'unknown', source: 'microsoft' })],
      [{ patchId: P1, status: 'approved', ringId: RING }],
    );
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig({ featureUpdates: { mode: 'allow' } }) });
    expect(res.eligible.map((e) => e.patchId)).toEqual([P1]);
  });

  it('a manually approved row with no category and an ordinary title of its own is not treated as a feature release', async () => {
    mockEvaluatorReads(
      [row({ patchId: P1, title: '2026-10 Cumulative Update for Windows 11 Version 25H2 for x64-based Systems (KB5066835)', category: null, titleReported: true })],
      [{ patchId: P1, status: 'approved', ringId: RING }],
    );
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig({ featureUpdates: { mode: 'block' } }) });
    expect(res.eligible.map((e) => e.patchId)).toEqual([P1]);
  });

  // A Windows Update row whose device has reported neither a category nor a
  // title carries only the shared catalog title, written by the first device
  // to report the update. That title decides nothing: under a ring that blocks
  // or pins feature releases, scheduled installs wait for the device's next
  // scan. The device's own Install action is a separate route (manual approval
  // only) and is not evaluated here.
  it('a manually approved Windows row with neither its own category nor its own title waits for its device under a ring that blocks feature releases, even when the shared title is not a release title', async () => {
    const unknown = row({
      patchId: P1,
      title: '2026-10 Cumulative Update for Windows 11 Version 25H2 for x64-based Systems (KB5066835)',
      category: null, severity: 'unknown', source: 'microsoft', titleReported: false,
    });
    const approval = [{ patchId: P1, status: 'approved', ringId: RING }];

    mockEvaluatorReads([unknown], approval);
    let res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig({ featureUpdates: { mode: 'block' } }) });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'awaiting_device_report' }]);
    expect(res.eligible).toEqual([]);

    // A legacy snapshot with no policy means block as well.
    vi.mocked(db.select).mockReset();
    mockEvaluatorReads([unknown], approval);
    res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig() });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'awaiting_device_report' }]);

    // A pin: a shared title naming the pinned release does not let it through.
    vi.mocked(db.select).mockReset();
    mockEvaluatorReads([{ ...unknown, title: 'Windows 11, version 25H2' }], approval);
    res = await evaluatePatchInstallEligibility({
      deviceId: DEV, orgId: ORG, config: ringConfig({ featureUpdates: { mode: 'pin', product: 'windows-11', targetVersion: '25H2' } }),
    });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'awaiting_device_report' }]);

    // A ring that allows feature releases lets it through.
    vi.mocked(db.select).mockReset();
    mockEvaluatorReads([unknown], approval);
    res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig({ featureUpdates: { mode: 'allow' } }) });
    expect(res.eligible.map((e) => e.patchId)).toEqual([P1]);
  });

  it('such a row keeps the reason it would have without the feature-update policy when nothing would schedule it', async () => {
    const unknown = row({
      patchId: P1, title: '2026-10 Cumulative Update for Windows 11 Version 25H2 for x64-based Systems (KB5066835)',
      category: null, severity: 'unknown', source: 'microsoft', titleReported: false,
    });
    // A decline still wins.
    mockEvaluatorReads([unknown], [{ patchId: P1, status: 'rejected', ringId: RING }]);
    let res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig({ featureUpdates: { mode: 'block' } }) });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'explicitly_declined' }]);

    // No ring: only a manual approval could admit it.
    vi.mocked(db.select).mockReset();
    mockEvaluatorReads([unknown], []);
    res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig({ ringId: null, ringPartnerId: null }) });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'no_ring_resolved' }]);
  });

  it('once the device reports its own category that is not feature, the row is scheduled as usual', async () => {
    mockEvaluatorReads(
      [row({ patchId: P1, title: '2026-10 Cumulative Update for Windows 11 Version 25H2 for x64-based Systems (KB5066835)', category: 'security', source: 'microsoft', titleReported: false })],
      [{ patchId: P1, status: 'approved', ringId: RING }],
    );
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig({ featureUpdates: { mode: 'block' } }) });
    expect(res.eligible.map((e) => e.patchId)).toEqual([P1]);
    expect(res.ineligible).toEqual([]);
  });

  it('a manually approved Windows row with its own feature category but no title of its own waits for its device under a ring that blocks or pins feature releases, whatever the shared title says', async () => {
    const featureNoTitle = row({
      patchId: P1,
      title: '2026-10 Cumulative Update for Windows 11 Version 25H2 for x64-based Systems (KB5066835)',
      category: 'feature', severity: 'unknown', source: 'microsoft', titleReported: false,
    });
    const approval = [{ patchId: P1, status: 'approved', ringId: RING }];

    mockEvaluatorReads([featureNoTitle], approval);
    let res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig({ featureUpdates: { mode: 'block' } }) });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'awaiting_device_report' }]);
    expect(res.eligible).toEqual([]);

    vi.mocked(db.select).mockReset();
    mockEvaluatorReads([{ ...featureNoTitle, title: 'Windows 11, version 25H2' }], approval);
    res = await evaluatePatchInstallEligibility({
      deviceId: DEV, orgId: ORG, config: ringConfig({ featureUpdates: { mode: 'pin', product: 'windows-11', targetVersion: '25H2' } }),
    });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'awaiting_device_report' }]);

    // With a release title of its own, that title decides as before.
    vi.mocked(db.select).mockReset();
    mockEvaluatorReads([{ ...featureNoTitle, title: 'Windows 11, version 25H2', titleReported: true }], approval);
    res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig({ featureUpdates: { mode: 'block' } }) });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'blocked_by_feature_update_policy' }]);
  });

  it('a row with no category and a release title of its own is still treated as a feature release', async () => {
    mockEvaluatorReads(
      [row({ patchId: P1, title: 'Windows 11, version 25H2', category: null, severity: 'unknown', source: 'microsoft', titleReported: true })],
      [{ patchId: P1, status: 'approved', ringId: RING }],
    );
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig({ featureUpdates: { mode: 'block' } }) });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'blocked_by_feature_update_policy' }]);
  });

  it('a row from another source with neither its own category nor its own title is not held by the feature-update policy', async () => {
    mockEvaluatorReads(
      [row({ patchId: P1, title: 'macOS Sequoia 15.8', category: null, severity: 'unknown', source: 'apple', titleReported: false })],
      [{ patchId: P1, status: 'approved', ringId: RING }],
    );
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig({ featureUpdates: { mode: 'block' } }) });
    expect(res.eligible.map((e) => e.patchId)).toEqual([P1]);
  });

  it('a cumulative update that names the release is not a feature update and is untouched by block', async () => {
    mockEvaluatorReads(
      [row({ patchId: P1, title: '2026-10 Cumulative Update for Windows 11 Version 25H2 for x64-based Systems (KB5066835)', category: 'security' })],
      [{ patchId: P1, status: 'approved', ringId: RING }],
    );
    const res = await evaluatePatchInstallEligibility({
      deviceId: DEV, orgId: ORG, config: ringConfig({ featureUpdates: { mode: 'block' } }),
    });
    expect(res.eligible.map((e) => e.patchId)).toEqual([P1]);
  });

  it('allow + an auto-approving Feature Updates rule still installs a Windows feature release unattended', async () => {
    mockEvaluatorReads([feature(P1, 'Windows 11, version 26H2')], []);
    const res = await evaluatePatchInstallEligibility({
      deviceId: DEV, orgId: ORG,
      config: ringConfig({ featureUpdates: { mode: 'allow' }, categoryRules: [{ category: 'feature', autoApprove: true }] }),
    });
    expect(res.eligible).toEqual([expect.objectContaining({ patchId: P1, approvalReason: 'category_rule' })]);
  });
});

// #13529: the feature-update policy above governs Windows only. A macOS
// major upgrade (Apple source; the device reports category `feature`, which
// reaches the evaluator through the effective-category COALESCE) is never
// auto-approved, whatever the ring's rules say. A manual approval installs it.
describe('evaluatePatchInstallEligibility — macOS major upgrades need manual approval (#13529)', () => {
  const macUpgrade = (patchId: string) =>
    row({ patchId, title: 'macOS Tahoe 26', category: 'feature', severity: 'important', source: 'apple', externalId: 'macOS Tahoe 26-26.0' });
  const permissive = (o: Partial<ApprovalEvaluationConfig> = {}) => ringConfig({
    featureUpdates: { mode: 'allow' },
    categoryRules: [{ category: 'feature', autoApprove: true }],
    autoApprove: { enabled: true, severities: ['critical', 'important', 'moderate', 'low'], autoApproveUnrated: true },
    ...o,
  });

  it('an auto-approving Feature Updates rule and ring auto-approve leave it awaiting manual approval', async () => {
    mockEvaluatorReads([macUpgrade(P1)], []);
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: permissive() });
    expect(res.eligible).toEqual([]);
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'awaiting_manual_approval' }]);
  });

  it('ring-level auto-approve alone leaves it awaiting manual approval', async () => {
    mockEvaluatorReads([macUpgrade(P1)], []);
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: permissive({ categoryRules: [] }) });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'awaiting_manual_approval' }]);
  });

  it('a manual approval installs it, and the Windows block policy does not touch it', async () => {
    mockEvaluatorReads([macUpgrade(P1)], [{ patchId: P1, status: 'approved', ringId: RING }]);
    const res = await evaluatePatchInstallEligibility({
      deviceId: DEV, orgId: ORG, config: permissive({ featureUpdates: { mode: 'block' } }),
    });
    expect(res.eligible).toEqual([expect.objectContaining({ patchId: P1, approvalReason: 'manual' })]);
  });

  it('a macOS point update is unchanged: ring auto-approve still installs it', async () => {
    mockEvaluatorReads([row({ patchId: P1, title: 'macOS Sequoia 15.7.2', category: 'system', severity: 'important', source: 'apple' })], []);
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: permissive({ categoryRules: [] }) });
    expect(res.eligible).toEqual([expect.objectContaining({ patchId: P1, approvalReason: 'ring_auto_approve' })]);
  });
});

describe('evaluatePatchInstallEligibility — Windows feature-update policy resolution', () => {
  it('the live resolver carries the ring policy, and an invalid or missing ring resolves to block', async () => {
    const ringResolution = (o: Record<string, unknown> = {}) => ({
      classification: 'valid_ring', valid: true, ringId: RING, ringName: 'Ring A',
      categoryRules: [], categories: [], excludeCategories: [], autoApprove: {}, appRules: [],
      featureUpdates: { mode: 'pin', product: 'windows-11', targetVersion: '25H2' },
      ...o,
    });
    const local = (ring: Record<string, unknown>) => ({
      configPolicyId: 'cp-1', configPolicyName: 'Workstations', orgId: ORG, featureLinkId: 'fl-1',
      featurePolicyId: RING, sourcePolicyId: 'cp-1', inherited: false,
      settings: { sources: ['os'] },
      ring,
    });
    vi.mocked(resolvePatchConfigPolicyForDevice).mockResolvedValue({ configPolicyId: 'cp-1' } as never);

    vi.mocked(loadPolicyLocalPatchConfig).mockResolvedValue(local(ringResolution()) as never);
    vi.mocked(db.select).mockReturnValueOnce(chain('limit', [{ deferralDays: 0, partnerId: PARTNER, enabled: true }]) as never);
    expect((await resolveDevicePatchEvaluationConfig(DEV)).featureUpdates)
      .toEqual({ mode: 'pin', product: 'windows-11', targetVersion: '25H2' });

    vi.mocked(loadPolicyLocalPatchConfig).mockResolvedValue(local(ringResolution({
      classification: 'null', valid: true, ringId: null, ringName: null, featureUpdates: { mode: 'block' },
    })) as never);
    expect((await resolveDevicePatchEvaluationConfig(DEV)).featureUpdates).toEqual({ mode: 'block' });

    vi.mocked(loadPolicyLocalPatchConfig).mockResolvedValue(local(ringResolution({
      classification: 'missing_target', valid: false, ringId: null, ringName: null, featureUpdates: { mode: 'block' },
    })) as never);
    expect((await resolveDevicePatchEvaluationConfig(DEV)).featureUpdates ?? { mode: 'block' }).toEqual({ mode: 'block' });

    vi.mocked(resolvePatchConfigPolicyForDevice).mockResolvedValue(null);
    expect((await resolveDevicePatchEvaluationConfig(DEV)).featureUpdates ?? { mode: 'block' }).toEqual({ mode: 'block' });
  });
});

// #9369: a decline (status='rejected') is a terminal deny — ring auto-approve must not override it.
describe('evaluatePatchInstallEligibility — explicit decline is terminal (#9369)', () => {
  const unrated = (id = P1) => row({ patchId: id, category: 'application', severity: null, source: 'linux', releaseDate: null });
  const autoUnrated = { enabled: true, severities: ['critical'], autoApproveUnrated: true };
  const T1 = new Date('2026-10-01T00:00:00Z');
  const T2 = new Date('2026-10-02T00:00:00Z');

  it('control: with no decline, autoApproveUnrated admits an unrated patch', async () => {
    mockEvaluatorReads([unrated()], []);
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig({ autoApprove: autoUnrated }) });
    expect(res.eligible.map((e) => e.patchId)).toEqual([P1]);
  });

  it.each([
    ['ring-specific', RING],
    ['blanket (ring_id NULL)', null],
  ])('a %s rejected row denies despite autoApproveUnrated', async (_n, ringId) => {
    mockEvaluatorReads([unrated()], [{ patchId: P1, status: 'rejected', ringId }]);
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig({ autoApprove: autoUnrated }) });
    expect(res.eligible).toEqual([]);
    expect(res.ineligible).toContainEqual({ patchId: P1, reason: 'explicitly_declined' });
  });

  it('a rejected row for a DIFFERENT ring does not deny', async () => {
    mockEvaluatorReads([unrated()], [{ patchId: P1, status: 'rejected', ringId: OTHER_RING }]);
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig({ autoApprove: autoUnrated }) });
    expect(res.eligible.map((e) => e.patchId)).toEqual([P1]);
  });

  it('a LATER explicit approval supersedes an earlier decline', async () => {
    mockEvaluatorReads([unrated()], [
      { patchId: P1, status: 'rejected', ringId: null, updatedAt: T1 },
      { patchId: P1, status: 'approved', ringId: RING, updatedAt: T2 },
    ]);
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig() });
    expect(res.eligible[0]).toMatchObject({ patchId: P1, approvalReason: 'manual' });
  });

  it('a LATER decline beats an earlier approval', async () => {
    mockEvaluatorReads([unrated()], [
      { patchId: P1, status: 'approved', ringId: RING, updatedAt: T1 },
      { patchId: P1, status: 'rejected', ringId: null, updatedAt: T2 },
    ]);
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig() });
    expect(res.eligible).toEqual([]);
    expect(res.ineligible).toContainEqual({ patchId: P1, reason: 'explicitly_declined' });
  });

  it('the executor entry point drops a declined patch', async () => {
    mockEvaluatorReads([unrated()], [{ patchId: P1, status: 'rejected', ringId: RING }]);
    const approved = await resolveApprovedPatchesForDevice(DEV, ORG, ringConfig({ autoApprove: autoUnrated }));
    expect(approved).toEqual([]);
  });
});

describe('explicit decline — tie-break (#9369)', () => {
  const T = new Date('2026-10-01T00:00:00Z');
  it.each([
    ['approved first', ['approved', 'rejected']],
    ['rejected first', ['rejected', 'approved']],
  ])('same updatedAt resolves to the decline (%s)', async (_n, order) => {
    mockEvaluatorReads([row({ patchId: P1 })], order.map((status, i) => ({ patchId: P1, status, ringId: i === 0 ? RING : null, updatedAt: T })));
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig() });
    expect(res.eligible).toEqual([]);
    expect(res.ineligible).toContainEqual({ patchId: P1, reason: 'explicitly_declined' });
  });
});

// #14133 (W3a Task 4): a version held for the partner is ineligible, judged on THIS device's own
// offered version (device_patches.available_version), never the shared patches row's.
describe('evaluatePatchInstallEligibility — version holds (#14133)', () => {
  const EXPIRES = new Date('2027-01-10T00:00:00.000Z');
  const approved = (...ids: string[]) => ids.map((patchId) => ({ patchId, status: 'approved', ringId: RING }));
  const zoom = (o: Partial<Row> = {}) => row({
    patchId: P1, source: 'third_party', externalId: 'winget:Zoom.Zoom', category: 'application',
    packageId: 'Zoom.Zoom', version: '6.4.1', offeredVersion: '6.4.1', ...o,
  });
  function holds(entries: Array<{ version: string; origin: 'partner_auto' | 'partner_manual'; expiresAt?: Date | null }>) {
    return new Map([['winget:zoom.zoom', entries.map((e) => ({
      provider: 'winget', packageId: 'Zoom.Zoom', version: e.version, origin: e.origin,
      reasonCode: e.origin === 'partner_auto' ? 'removes_app' : 'manual', expiresAt: e.expiresAt ?? null,
    }))]]);
  }

  it('a held version is ineligible with held_version and holdUntil = the hold expiry', async () => {
    loadHeldMock.mockResolvedValue(holds([{ version: '6.4.1', origin: 'partner_auto', expiresAt: EXPIRES }]));
    mockEvaluatorReads([zoom()], approved(P1));
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig() });
    expect(res.eligible).toEqual([]);
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'held_version', holdUntil: EXPIRES.toISOString(), hold: { reasonCode: 'removes_app', origin: 'auto' } }]);
    expect(loadHeldMock).toHaveBeenCalledWith(ORG, [{ provider: 'winget', packageId: 'Zoom.Zoom' }], { includeAutomatic: true });
  });

  it('a device offered a different version of the same package is eligible', async () => {
    loadHeldMock.mockResolvedValue(holds([{ version: '6.4.1', origin: 'partner_manual' }]));
    mockEvaluatorReads([zoom({ offeredVersion: '6.4.2', version: '6.4.2' })], approved(P1));
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig() });
    expect(res.eligible.map((e) => e.patchId)).toEqual([P1]);
  });

  it('judges the device\'s own version, never the shared row\'s', async () => {
    loadHeldMock.mockResolvedValue(holds([{ version: '6.4.1', origin: 'partner_manual' }]));
    // The shared (effective) version says 6.4.1; this device reported 6.4.2.
    mockEvaluatorReads([zoom({ version: '6.4.1', offeredVersion: '6.4.2' })], approved(P1));
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig() });
    expect(res.eligible.map((e) => e.patchId)).toEqual([P1]);
  });

  it('a device that reported no version is held when the package has any held version', async () => {
    loadHeldMock.mockResolvedValue(holds([{ version: '6.4.1', origin: 'partner_manual' }]));
    mockEvaluatorReads([zoom({ offeredVersion: null })], approved(P1));
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig() });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'held_version', holdUntil: null, hold: { reasonCode: 'manual', origin: 'manual' } }]);
  });

  it('holdFailingVersions: false asks for manual holds only (an auto hold is ignored, a manual one obeyed)', async () => {
    mockEvaluatorReads([zoom()], approved(P1));
    await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig({ holdFailingVersions: false }) });
    expect(loadHeldMock).toHaveBeenCalledWith(ORG, expect.any(Array), { includeAutomatic: false });

    loadHeldMock.mockResolvedValue(holds([{ version: '6.4.1', origin: 'partner_manual' }]));
    mockEvaluatorReads([zoom()], approved(P1));
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig({ holdFailingVersions: false }) });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'held_version', holdUntil: null, hold: { reasonCode: 'manual', origin: 'manual' } }]);
  });

  it('a released hold (not returned by the resolver) leaves the patch eligible', async () => {
    loadHeldMock.mockResolvedValue(new Map());
    mockEvaluatorReads([zoom()], approved(P1));
    const res = await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig() });
    expect(res.eligible.map((e) => e.patchId)).toEqual([P1]);
  });

  it('reads no holds when no candidate is a winget package', async () => {
    mockEvaluatorReads([row({ patchId: P1 })], approved(P1));
    await evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig() });
    expect(loadHeldMock).not.toHaveBeenCalled();
  });

  it('a hold beats a manual approval and an app rule that allows the version', async () => {
    loadHeldMock.mockResolvedValue(holds([{ version: '6.4.1', origin: 'partner_manual' }]));
    mockEvaluatorReads([zoom()], [{ patchId: P1, status: 'approved', ringId: null }]);
    const res = await evaluatePatchInstallEligibility({
      deviceId: DEV, orgId: ORG,
      config: ringConfig({ ringAppRules: [{ source: 'third_party', packageId: 'Zoom.Zoom', action: 'pin', pinnedVersion: '9.0' }] }),
    });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'held_version', holdUntil: null, hold: { reasonCode: 'manual', origin: 'manual' } }]);
  });

  it('a resolver failure throws, like every other read', async () => {
    loadHeldMock.mockRejectedValue(new Error('db down'));
    mockEvaluatorReads([zoom()], approved(P1));
    await expect(evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig() })).rejects.toThrow('db down');
  });
});

describe('a deferral decided by a person', () => {
  const autoApprove = { enabled: true, severities: ['critical'], deferralDays: 0 };
  const judge = async (approvals: Approval[], config: Partial<ApprovalEvaluationConfig> = {}) => {
    vi.mocked(db.select).mockReset();
    mockEvaluatorReads([row({ patchId: P1 })], approvals);
    return evaluatePatchInstallEligibility({ deviceId: DEV, orgId: ORG, config: ringConfig({ autoApprove, ...config }) });
  };
  const inAWeek = new Date(Date.now() + 7 * 86_400_000);

  it('holds a patch the ring approves by itself, until the date', async () => {
    expect((await judge([])).eligible).toHaveLength(1);
    const held = await judge([{ patchId: P1, status: 'deferred', ringId: RING, deferUntil: inAWeek }]);
    expect(held.eligible).toEqual([]);
    expect(held.ineligible).toEqual([{ patchId: P1, reason: 'deferred_by_decision', holdUntil: inAWeek.toISOString() }]);
  });

  it('lets the ring decide again after the date', async () => {
    const res = await judge([{ patchId: P1, status: 'deferred', ringId: null, deferUntil: new Date(Date.now() - 1000) }]);
    expect(res.eligible[0]?.approvalReason).toBe('ring_auto_approve');
  });

  it('holds without an end when the row has no date, also on a device without a ring', async () => {
    const res = await judge([{ patchId: P1, status: 'deferred', ringId: null, deferUntil: null }], { ringId: null, ringPartnerId: null });
    expect(res.ineligible).toEqual([{ patchId: P1, reason: 'deferred_by_decision', holdUntil: null }]);
  });
});
