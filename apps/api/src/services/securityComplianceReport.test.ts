import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// #12726: every integration behind these fixtures' agent rows is connected.
// The disconnected case runs on real Postgres in
// edrCoverageDisconnectedIntegration.integration.test.ts.
vi.mock('./securityIntegrationDisconnect', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./securityIntegrationDisconnect')>()),
  activeIntegrationIds: vi.fn(async (_vendor: string, ids: readonly string[]) => new Set(ids)),
  activeIntegrationIdsByVendor: vi.fn(async (ids: { sentinelone?: readonly string[]; huntress?: readonly string[] }) => ({
    sentinelone: new Set(ids.sentinelone ?? []),
    huntress: new Set(ids.huntress ?? []),
  })),
  activeIntegrationIdsOfReadableAgents: vi.fn(async () => ({
    sentinelone: ['connected-integration'],
    huntress: ['connected-integration'],
  })),
  activeAgentIntegrationIdsForOrg: vi.fn(async () => ({
    sentinelone: ['connected-integration'],
    huntress: ['connected-integration'],
  })),
}));

const vulnerabilityMocks = vi.hoisted(() => ({
  loadOpenVulnerabilityCounts: vi.fn(),
}));

vi.mock('../db', () => ({ db: { select: vi.fn() } }));
const uacMocks = vi.hoisted(() => ({ countUacInterception: vi.fn() }));
vi.mock('./uacInterceptionCount', () => uacMocks);
vi.mock('./backupConnectionFreshness', () => ({ loadBackupConnectionFreshness: vi.fn(async () => new Map([
  ['connection-1', { isActive: true, lastSyncAt: new Date(), syncIntervalMinutes: 30 }],
])) }));
vi.mock('./securityComplianceReportVulnerabilities', () => vulnerabilityMocks);
// Third-party backup evidence (#6012) has its own module + suite
// (securityComplianceReportBackupProviders.test.ts); here it is a seam, so the
// positional db.select sequence below is unchanged by it.
const backupProviderMocks = vi.hoisted(() => ({
  loadBackupProviderEvidence: vi.fn(),
}));
vi.mock('./securityComplianceReportBackupProviders', () => backupProviderMocks);
// EDR provider framework (#8164) coverage has its own module + suite
// (securityComplianceReportEdr.test.ts, securityComplianceReport.edr.test.ts);
// here it is a seam returning "no EDR", so the positional sequence is unchanged.
vi.mock('./securityComplianceReportEdr', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./securityComplianceReportEdr')>()),
  loadEdrDeviceCoverage: vi.fn(async () => new Set<string>()),
}));
// Site-scoped posture score (#12134): the latest per-device scores of the
// in-scope devices are a seam here, so the positional sequence is unchanged.
const postureScoreMocks = vi.hoisted(() => ({
  listLatestPostureScoresByOrgs: vi.fn(),
}));
vi.mock('./securityPosture', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./securityPosture')>()),
  listLatestPostureScoresByOrgs: postureScoreMocks.listLatestPostureScoresByOrgs,
}));
// The partner approval-security policy is read through loadPartnerPolicy (a
// system-context partner-axis read), not the positional db.select sequence.
vi.mock('./authenticatorPolicy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./authenticatorPolicy')>()),
  loadPartnerPolicy: vi.fn(),
}));

import { db } from '../db';
import { loadPartnerPolicy } from './authenticatorPolicy';
import {
  generateSecurityCompliancePostureReport as generateSecurityCompliancePostureReportWithAuthority,
} from './securityComplianceReport';
import type { OrgReportExecutionAuthority } from './siteScope';
import { POSTURE_DEVICE_ROW_CSV_LABELS } from '@breeze/shared';

/** Thenable that resolves to `rows` and supports any drizzle chain method. */
function selectChain(rows: any) {
  const p: any = Promise.resolve(rows);
  for (const m of ['from', 'where', 'innerJoin', 'leftJoin', 'orderBy', 'groupBy', 'limit']) {
    p[m] = () => p;
  }
  return p;
}

const ORG = '00000000-0000-0000-0000-000000000001';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const SITE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function authority(siteIds?: string[]): OrgReportExecutionAuthority {
  return {
    principalKind: 'user',
    scope: siteIds === undefined
      ? { version: 1, kind: 'unrestricted', orgId: ORG }
      : { version: 1, kind: 'restricted', orgId: ORG, siteIds },
    principalUserId: USER_ID,
    capturedAt: new Date('2026-07-25T12:00:00.000Z'),
    fingerprint: siteIds === undefined ? 'f'.repeat(64) : 'a'.repeat(64),
  };
}

function generateSecurityCompliancePostureReport(
  orgId: string,
  config: Record<string, unknown>,
  executionAuthority: OrgReportExecutionAuthority = authority(),
) {
  return generateSecurityCompliancePostureReportWithAuthority(
    orgId,
    config,
    executionAuthority,
  );
}

/**
 * The generator issues selects in this fixed order:
 *  1 organizations   2 devices   3 security_status   4 s1_agents
 *  5 huntress_agents   6 device_patches+severity   7 dns_filter
 *  8 backup_configs   9 c2c_connections   10 m365   11 google
 * 12 (free)   13 pam_rules   14 elevation_requests
 * 15 authenticator_policies (only if org has partnerId)   16 latest org posture snapshot
 * 17 cis_baseline_results (only if includeCis)   18 device_patches scanned-set (any status)
 */
function mockGeneratorQueries(over: Partial<Record<number, any[]>> = {}, opts: { noPartner?: boolean } = {}) {
  const seq: any[][] = [
    /* 1 organizations */      [{ id: ORG, name: 'Acme Co', partnerId: opts.noPartner ? null : 'p1' }],
    /* 2 devices */            [
      { id: 'dev-1', hostname: 'pc-1', osType: 'windows', siteName: 'HQ' },
      { id: 'dev-2', hostname: 'pc-2', osType: 'macos', siteName: 'HQ' },
      { id: 'dev-3', hostname: 'pc-3', osType: 'windows', siteName: 'Remote' }
    ],
    /* 3 security_status */    [
      { deviceId: 'dev-1', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: { minLength: 12, lockoutThreshold: 5 }, localAdminSummary: { adminCount: 1 } },
      { deviceId: 'dev-2', provider: 'other', realTimeProtection: false, definitionsDate: null, encryptionStatus: 'unencrypted', firewallEnabled: false, passwordPolicySummary: { minLength: 4 }, localAdminSummary: { adminCount: 5 } }
    ],
    /* 4 s1_agents */          [],
    /* 5 huntress_agents */    [{ deviceId: 'dev-1' }],
    /* 6 device_patches */     [{ deviceId: 'dev-2', severity: 'critical' }],
    /* 7 dns_filter */         [{ isActive: true, provider: 'umbrella', lastSyncStatus: 'success' }],
    /* 8 backup_configs */     [{ isActive: true, provider: 's3', encryption: true }],
    /* 9 c2c */                [],
    /* 10 m365 */              [{ status: 'active' }],
    /* 11 google */            [],
    /* 12 (free) */            [],
    /* 13 pam_rules */         [{ id: 'r1' }, { id: 'r2' }],
    /* 14 elevation_requests*/ [{ approvedAt: new Date(), deniedByUserId: null }, { approvedAt: null, deniedByUserId: 'u1' }],
    /* 15 authenticator */     [{ requireEnrollment: true, enforceFrom: new Date(Date.now() - 86400000) }],
    /* 16 posture snapshot */  [{ overallScore: 82 }]
  ];
  for (const [i, rows] of Object.entries(over)) {
    if (rows) seq[Number(i) - 1] = rows;
  }
  // Slot 15 is served by loadPartnerPolicy, not db.select — drop it from the
  // positional sequence and hand its first row to the policy loader instead.
  const [authenticatorPolicyRow] = seq.splice(14, 1)[0] ?? [];
  vi.mocked(loadPartnerPolicy).mockReset();
  vi.mocked(loadPartnerPolicy).mockImplementation(async (partnerId) =>
    partnerId ? ((authenticatorPolicyRow ?? null) as any) : null,
  );
  seq.splice(11, 1); // slot 12: nothing is read there
  const m = vi.mocked(db.select);
  m.mockReset();
  // Fill any sparse holes (e.g. overriding #18 without #17) with [] so every
  // queued query resolves to an iterable, not undefined.
  for (let i = 0; i < seq.length; i++) m.mockReturnValueOnce(selectChain(seq[i] ?? []));
  m.mockReturnValue(selectChain([]));
}

describe('generateSecurityCompliancePostureReport', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The positional query sequence above includes the Cloud Backup query (slot 9), which
    // runs only while c2c_backup is previewed (feature maturity registry). The hidden-by-default
    // behaviour is pinned in postureEvidence.test.ts.
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'c2c_backup');
    backupProviderMocks.loadBackupProviderEvidence.mockResolvedValue({ evidence: [], coveredDeviceCount: 0 });
    postureScoreMocks.listLatestPostureScoresByOrgs.mockResolvedValue([]);
    uacMocks.countUacInterception.mockResolvedValue({ windowsDevices: 2, enabledDevices: 2 });
    vulnerabilityMocks.loadOpenVulnerabilityCounts.mockResolvedValue(
      new Map([
        ['dev-1', { high: 2, critical: 1 }],
        ['dev-2', { high: 1, critical: 0 }],
      ]),
    );
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('preserves backupConfigured for an org with only native C2C backup', async () => {
    mockGeneratorQueries({ 8: [], 9: [{ status: 'active', provider: 'm365' }] });
    const result = await generateSecurityCompliancePostureReport(ORG, {});
    expect((result.summary as any).controls.backupConfigured).toBe(true);
  });

  it.each([
    ['previewed', 'c2c_backup', true],
    ['not previewed', '', false],
  ] as const)('counts native Cloud Backup toward backupConfigured only while c2c_backup is %s', async (_label, preview, expected) => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', preview);
    mockGeneratorQueries({ 8: [] }, { noPartner: true });
    vi.mocked(db.select).mockReset(); // drop the positional queue
    // Keyed on the select shape, not on query order: the organization, one device, and an
    // active Cloud Backup connection ({ status, provider }); every other query is empty.
    vi.mocked(db.select).mockImplementation(((selection: Record<string, unknown> | undefined) => {
      const keys = selection ? Object.keys(selection).sort().join(',') : '';
      if (keys === 'id,name,partnerId') return selectChain([{ id: ORG, name: 'Acme Co', partnerId: null }]);
      if (selection && 'hostname' in selection) return selectChain([{ id: 'dev-1', hostname: 'pc-1', osType: 'windows', siteName: 'HQ' }]);
      if (keys === 'provider,status') return selectChain([{ status: 'active', provider: 'm365' }]);
      return selectChain([]);
    }) as never);
    const result = await generateSecurityCompliancePostureReport(ORG, {});
    expect((result.summary as any).controls.backupConfigured).toBe(expected);
  });

  it('keeps endpoint backup unconfigured with provider SaaS evidence alone', async () => {
    mockGeneratorQueries({ 8: [] });
    vi.mocked(db.select).mockImplementation(((selection: Record<string, unknown>) => selectChain(selection?.accountType ? [{
      orgId: ORG, provider: 'dropsuite', portalShowProviderName: true, connectionId: 'connection-1', accountType: 'm365', dataSources: ['m365_mail'],
      status: 'completed', lastSuccessAt: new Date(), errorsCount: 0,
    }] : [])) as never);
    const result = await generateSecurityCompliancePostureReport(ORG, {});
    expect((result.summary as any).controls.backupConfigured).toBe(false);
    expect(JSON.stringify(result.summary)).toContain('NinjaOne SaaS Backup (Dropsuite)');
  });

  it('places tenant-safe open vulnerability counts into per-device rows', async () => {
    mockGeneratorQueries();
    const result = await generateSecurityCompliancePostureReport(ORG, {});
    const rows = Object.fromEntries((result.rows as any[]).map((row) => [row.hostname, row]));

    expect(vulnerabilityMocks.loadOpenVulnerabilityCounts).toHaveBeenCalledWith([
      'dev-1',
      'dev-2',
      'dev-3',
    ]);
    expect(rows['pc-1']).toMatchObject({ openVulnHigh: 2, openVulnCritical: 1 });
    expect(rows['pc-2']).toMatchObject({ openVulnHigh: 1, openVulnCritical: 0 });
  });

  // #9964: the portal CSV header row is labelled from this map, so every
  // per-device row column needs an entry (and no label may name a dead column).
  it('emits exactly the per-device columns the CSV label map covers', async () => {
    mockGeneratorQueries();
    const result = await generateSecurityCompliancePostureReport(ORG, {});
    const rows = result.rows as Array<Record<string, unknown>>;
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(Object.keys(POSTURE_DEVICE_ROW_CSV_LABELS).sort());
    }
  });

  it('does not query or expose organization-wide posture evidence to a site-restricted caller', async () => {
    const sequences = [
      [{ id: ORG, name: 'Acme Co', partnerId: 'p1' }],
      [{ id: 'dev-a', hostname: 'site-a-device', osType: 'windows', siteName: 'Site A' }],
      [], // security_status
      [], // s1_agents
      [], // huntress_agents
      [], // outstanding device patches
      [], // patch-assessed device set
      [], // backup_jobs device set (backups_verified; no M365 read when restricted)
    ];
    const select = vi.mocked(db.select);
    select.mockReset();
    for (const rows of sequences) select.mockReturnValueOnce(selectChain(rows));
    select.mockReturnValue(selectChain([]));

    const result = await generateSecurityCompliancePostureReport(
      ORG,
      { includeCis: false },
      authority([SITE_A]),
    );
    const summary = result.summary as any;

    expect(select).toHaveBeenCalledTimes(sequences.length);
    // Third-party backup evidence is device-scoped: only the caller's
    // in-site devices are ever looked up (#6012).
    expect(backupProviderMocks.loadBackupProviderEvidence).toHaveBeenCalledWith(ORG, ['dev-a']);
    expect(summary.controls).not.toHaveProperty('identityProviderConnected');
    expect(summary.controls).not.toHaveProperty('backupConfigured');
    expect(summary.controls).not.toHaveProperty('dnsFilteringActive');
    expect(summary).not.toHaveProperty('privilegedAccess');
    // The org-wide snapshot is never read; the score is the caller's own
    // devices' (#12134) — none has one here, so it is unmeasured.
    expect(postureScoreMocks.listLatestPostureScoresByOrgs).toHaveBeenCalledWith([ORG], ['dev-a']);
    expect(summary.postureScore).toBeNull();
  });

  describe('figures that must reconcile on the PDF (#12044)', () => {
    it('a checked-in device with no protection data is not assessed, never unprotected', async () => {
      mockGeneratorQueries({ 2: [
        { id: 'dev-1', hostname: 'pc-1', osType: 'windows', siteName: 'HQ', lastSeenAt: new Date() },
        { id: 'dev-2', hostname: 'pc-2', osType: 'macos', siteName: 'HQ', lastSeenAt: new Date() },
        { id: 'dev-3', hostname: 'pc-3', osType: 'windows', siteName: 'Remote', lastSeenAt: new Date() },
      ] });
      const r = await generateSecurityCompliancePostureReport(ORG, {});
      const c = (r.summary as any).controls;
      const byHost = Object.fromEntries((r.rows as any[]).map((x) => [x.hostname, x]));
      expect(byHost['pc-3'].protection).toBe('No data');
      // pc-1 protected, pc-2 unprotected, pc-3 not assessed.
      expect(c.unprotectedCount).toBe(1);
      expect(c.anyAvUnknownCount).toBe(1);
      expect(c.anyAvCoveragePct).toBe(50);
    });

    it('counts an EDR the device reports itself toward EDR coverage, as the product list does', async () => {
      mockGeneratorQueries({
        3: [
          { deviceId: 'dev-1', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null },
          { deviceId: 'dev-2', provider: 'sentinelone', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null },
        ],
      });
      const r = await generateSecurityCompliancePostureReport(ORG, {});
      const s = r.summary as any;
      // dev-1 Huntress (integration), dev-2 SentinelOne (self-reported); dev-3 not assessed.
      expect(s.controls.edrCoveragePct).toBe(100);
      expect(s.securityProducts.map((p: any) => p.product)).toEqual(expect.arrayContaining(['Huntress', 'SentinelOne']));
    });

    // #12134: the self-reported EDR claim is status-row evidence, so it obeys
    // the same evidence-age window as every other status-derived control.
    it('does not count a self-reported EDR from a stale status row', async () => {
      const stale = new Date(Date.now() - 200 * 86_400_000);
      mockGeneratorQueries({
        2: [
          { id: 'dev-1', hostname: 'pc-1', osType: 'windows', siteName: 'HQ', lastSeenAt: new Date() },
          { id: 'dev-2', hostname: 'pc-2', osType: 'windows', siteName: 'HQ', lastSeenAt: new Date() },
          { id: 'dev-3', hostname: 'pc-3', osType: 'windows', siteName: 'Remote' },
        ],
        3: [
          { deviceId: 'dev-1', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null, updatedAt: new Date() },
          // Recorded 200 days ago (window 30): the device still checks in, so
          // it is assessed — but this row is no longer evidence of an EDR.
          { deviceId: 'dev-2', provider: 'sentinelone', realTimeProtection: true, definitionsDate: stale, encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null, updatedAt: stale },
        ],
      });
      const r = await generateSecurityCompliancePostureReport(ORG, {});
      const s = r.summary as any;
      // dev-1 Huntress; dev-2 assessed (recent check-in) with no current EDR evidence; dev-3 not assessed.
      expect(s.controls.edrCoveragePct).toBe(50);
      expect(s.controls.edrUnknownCount).toBe(1);
      // The inventory agrees: the product is listed, but not as protecting.
      const s1 = s.securityProducts.find((p: any) => p.product === 'SentinelOne');
      expect(s1).toMatchObject({ active: false, activeDeviceCoverage: 0 });
    });

    // #12134: the cover's posture score covers the same devices as the rest.
    it('scores only the in-scope devices under a site filter, not the org snapshot', async () => {
      mockGeneratorQueries();
      postureScoreMocks.listLatestPostureScoresByOrgs.mockResolvedValue([
        { orgId: ORG, deviceId: 'dev-1', overallScore: 60 },
        { orgId: ORG, deviceId: 'dev-2', overallScore: 71 },
      ]);
      const r = await generateSecurityCompliancePostureReport(ORG, { sites: [SITE_A] });
      expect(postureScoreMocks.listLatestPostureScoresByOrgs).toHaveBeenCalledWith([ORG], ['dev-1', 'dev-2', 'dev-3']);
      // mean(60, 71) = 65.5 → 66; the org-wide snapshot (82) is not used.
      expect((r.summary as any).postureScore).toBe(66);
    });

    it('scores a site-restricted caller\'s devices only', async () => {
      mockGeneratorQueries();
      postureScoreMocks.listLatestPostureScoresByOrgs.mockResolvedValue([
        { orgId: ORG, deviceId: 'dev-1', overallScore: 40 },
      ]);
      const r = await generateSecurityCompliancePostureReport(ORG, {}, authority([SITE_A]));
      expect(postureScoreMocks.listLatestPostureScoresByOrgs).toHaveBeenCalledWith([ORG], ['dev-1', 'dev-2', 'dev-3']);
      expect((r.summary as any).postureScore).toBe(40);
    });

    it('keeps the org snapshot score for an unfiltered org-wide run', async () => {
      mockGeneratorQueries();
      const r = await generateSecurityCompliancePostureReport(ORG, {});
      expect(postureScoreMocks.listLatestPostureScoresByOrgs).not.toHaveBeenCalled();
      expect((r.summary as any).postureScore).toBe(82);
    });

    it('carries each device\'s last check-in so rows sharing a hostname can be told apart', async () => {
      const seen = new Date('2026-11-09T08:00:00.000Z');
      mockGeneratorQueries({ 2: [
        { id: 'dev-1', hostname: 'pc-1', osType: 'windows', siteName: 'HQ', lastSeenAt: seen },
        { id: 'dev-2', hostname: 'pc-1', osType: 'windows', siteName: 'HQ', lastSeenAt: null },
      ] });
      const r = await generateSecurityCompliancePostureReport(ORG, {});
      expect((r.rows as any[]).map((x) => x.lastSeenAt)).toEqual([seen.toISOString(), null]);
    });

    it('states how many managed devices the site filter left out (org-wide caller)', async () => {
      mockGeneratorQueries();
      const select = vi.mocked(db.select);
      select.mockImplementation(((selection: Record<string, unknown> | undefined) =>
        selectChain(selection && 'managedDeviceCount' in selection ? [{ managedDeviceCount: 7 }] : [])) as never);
      const r = await generateSecurityCompliancePostureReport(ORG, { sites: [SITE_A] });
      // 7 managed devices in the org, 3 in the selected sites.
      expect((r.summary as any).excludedBySiteFilterCount).toBe(4);
    });

    it('never counts devices outside a site-restricted caller\'s sites', async () => {
      mockGeneratorQueries();
      const select = vi.mocked(db.select);
      const r = await generateSecurityCompliancePostureReport(ORG, { sites: [SITE_A] }, authority([SITE_A]));
      expect(r.summary).not.toHaveProperty('excludedBySiteFilterCount');
      const countQueries = select.mock.calls.filter(([selection]) => selection && 'managedDeviceCount' in (selection as object));
      expect(countQueries).toHaveLength(0);
    });

    it('omits the excluded count without a site filter', async () => {
      mockGeneratorQueries();
      const r = await generateSecurityCompliancePostureReport(ORG, {});
      expect(r.summary).not.toHaveProperty('excludedBySiteFilterCount');
    });
  });

  it('merges managed EDR with native AV and flags unprotected devices', async () => {
    mockGeneratorQueries();
    const r = await generateSecurityCompliancePostureReport(ORG, { sites: [] });

    const byHost = Object.fromEntries((r.rows as any[]).map((x) => [x.hostname, x]));
    expect(byHost['pc-1'].protectionManaged).toBe(true);
    expect(byHost['pc-1'].protection).toMatch(/Huntress/i);
    expect(byHost['pc-2'].protectionManaged).toBe(false);

    // EDR/AV denominators are the assessed devices (spec §19.7): pc-3 has no
    // status row, agent row or check-in, so it is unknown, not a failure.
    expect((r.summary as any).controls.edrCoveragePct).toBe(50);
    expect((r.summary as any).controls.edrUnknownCount).toBe(1);
    expect((r.summary as any).controls.anyAvUnknownCount).toBe(1);
    // pc-3 is not assessed, so only pc-2 is unprotected (#12044).
    expect((r.summary as any).controls.unprotectedCount).toBe(1);
  });

  it('counts an Elastic Defend device with RTP on as AV-covered, not unprotected (#2018)', async () => {
    mockGeneratorQueries({
      // dev-1: Huntress-managed (#5). dev-2: native Elastic Defend with RTP on.
      // dev-3: no security_status row → not assessed (#12044).
      3: [
        { deviceId: 'dev-2', provider: 'elastic_defend', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: { minLength: 12, lockoutThreshold: 5 }, localAdminSummary: { adminCount: 1 } }
      ]
    });
    const r = await generateSecurityCompliancePostureReport(ORG, { sites: [] });
    const c = (r.summary as any).controls;
    // Before the fix, elastic_defend normalized to 'other' → dev-2 would be
    // unprotected. Recognized as native AV it joins dev-1 in coverage; dev-3
    // (no evidence) is unknown and out of the assessed denominator (spec §19.7).
    expect(c.anyAvCoveragePct).toBe(100);
    expect(c.anyAvUnknownCount).toBe(1);
    expect(c.unprotectedCount).toBe(0);
    const byHost = Object.fromEntries((r.rows as any[]).map((x) => [x.hostname, x]));
    expect(byHost['pc-2'].protection).toMatch(/Elastic Defend/i);
  });

  it('computes control percentages from security_status', async () => {
    mockGeneratorQueries();
    const r = await generateSecurityCompliancePostureReport(ORG, {});
    const c = (r.summary as any).controls;
    expect(c.encryptionPct).toBe(50);
    expect(c.firewallPct).toBe(50);
    expect(c.passwordComplexityPct).toBe(50);
  });

  it('excludes a stale security_status row from firewall/encryption, marking it unknown', async () => {
    const stale = new Date(Date.now() - 60 * 86400000); // 60 days ago
    mockGeneratorQueries({
      2: [
        { id: 'fresh', hostname: 'pc-fresh', osType: 'windows', siteName: 'S' },
        { id: 'stale', hostname: 'pc-stale', osType: 'windows', siteName: 'S' },
      ],
      3: [
        { deviceId: 'fresh', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: { minLength: 12, lockoutThreshold: 5 }, localAdminSummary: { adminCount: 1 }, updatedAt: new Date() },
        { deviceId: 'stale', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'unencrypted', firewallEnabled: false, passwordPolicySummary: { minLength: 4 }, localAdminSummary: { adminCount: 5 }, updatedAt: stale },
      ],
      4: [],
      5: [],
    });
    // Default cutoff is 30 days → the 60-day-old row is excluded from both controls.
    const r = await generateSecurityCompliancePostureReport(ORG, {});
    const c = (r.summary as any).controls;
    // Only pc-fresh is assessed: 1/1 encrypted, 1/1 firewall on. The stale
    // 'unencrypted'/firewall-off row does NOT drag the pass rate down.
    expect(c.encryptionPct).toBe(100);
    expect(c.firewallPct).toBe(100);
    // Two in-scope devices, one assessed → one unknown each.
    expect(c.encryptionUnknownCount).toBe(1);
    expect(c.firewallUnknownCount).toBe(1);
    // The stale device's per-row cells read as "no data", matching the aggregate.
    const byHost = Object.fromEntries((r.rows as any[]).map((x) => [x.hostname, x]));
    expect(byHost['pc-stale'].encryption).toBe('no data');
    expect(byHost['pc-stale'].firewall).toBeNull();
  });

  it('honors a custom maxSecurityStatusAgeDays cutoff', async () => {
    const tenDaysAgo = new Date(Date.now() - 10 * 86400000);
    mockGeneratorQueries({
      2: [{ id: 'd', hostname: 'h', osType: 'windows', siteName: 'S' }],
      3: [
        { deviceId: 'd', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null, updatedAt: tenDaysAgo },
      ],
      4: [],
      5: [],
    });
    // A 10-day-old row is fresh under the 30-day default but stale under a 7-day cutoff.
    const c = (await generateSecurityCompliancePostureReport(ORG, { maxSecurityStatusAgeDays: 7 })).summary!.controls as any;
    expect(c.encryptionPct).toBeNull();
    expect(c.firewallPct).toBeNull();
    expect(c.encryptionUnknownCount).toBe(1);
    expect(c.firewallUnknownCount).toBe(1);
  });

  it('counts a device with no security_status row toward the unknown tally (deviceCount basis)', async () => {
    const stale = new Date(Date.now() - 60 * 86400000);
    mockGeneratorQueries({
      2: [
        { id: 'assessed', hostname: 'pc-a', osType: 'windows', siteName: 'S' },
        { id: 'stale', hostname: 'pc-s', osType: 'windows', siteName: 'S' },
        { id: 'norow', hostname: 'pc-n', osType: 'windows', siteName: 'S' },
      ],
      3: [
        { deviceId: 'assessed', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null, updatedAt: new Date() },
        { deviceId: 'stale', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null, updatedAt: stale },
        // 'norow' intentionally has no security_status row.
      ],
      4: [],
      5: [],
    });
    const c = (await generateSecurityCompliancePostureReport(ORG, {})).summary!.controls as any;
    // 3 in-scope devices, only 'assessed' is fresh with data. Unknown must be 2
    // (stale + no-row). A `reporting - assessed` basis would wrongly yield 1 by
    // dropping the no-row device — this pins the deviceCount denominator.
    expect(c.encryptionPct).toBe(100);
    expect(c.firewallPct).toBe(100);
    expect(c.encryptionUnknownCount).toBe(2);
    expect(c.firewallUnknownCount).toBe(2);
  });

  it('treats a row exactly at the cutoff as fresh and one day past it as stale', async () => {
    mockGeneratorQueries({
      2: [
        { id: 'edge', hostname: 'pc-edge', osType: 'windows', siteName: 'S' },
        { id: 'past', hostname: 'pc-past', osType: 'windows', siteName: 'S' },
      ],
      3: [
        // daysAgo floors to whole days: exactly 30d → 30 (<= 30, fresh); 31d → stale.
        { deviceId: 'edge', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null, updatedAt: new Date(Date.now() - 30 * 86400000) },
        { deviceId: 'past', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null, updatedAt: new Date(Date.now() - 31 * 86400000) },
      ],
      4: [],
      5: [],
    });
    const c = (await generateSecurityCompliancePostureReport(ORG, {})).summary!.controls as any;
    // Only 'edge' (exactly at the inclusive 30-day cutoff) is assessed; 'past' is unknown.
    expect(c.encryptionPct).toBe(100);
    expect(c.firewallPct).toBe(100);
    expect(c.encryptionUnknownCount).toBe(1);
    expect(c.firewallUnknownCount).toBe(1);
  });

  it('fails open: a row with no updatedAt is treated as fresh, not stale', async () => {
    mockGeneratorQueries({
      2: [{ id: 'd', hostname: 'h', osType: 'windows', siteName: 'S' }],
      3: [
        // updatedAt omitted → daysAgo returns null → fail-open as fresh (defensive;
        // the column is NOT NULL in prod, so this documents the intended default).
        { deviceId: 'd', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null },
      ],
      4: [],
      5: [],
    });
    const c = (await generateSecurityCompliancePostureReport(ORG, {})).summary!.controls as any;
    expect(c.encryptionPct).toBe(100);
    expect(c.firewallPct).toBe(100);
    expect(c.encryptionUnknownCount).toBe(0);
    expect(c.firewallUnknownCount).toBe(0);
  });

  it('carries the backup requirement without changing posture score', async () => {
    mockGeneratorQueries();
    const summary = (await generateSecurityCompliancePostureReport(ORG, {
      backupRequired: false,
    })).summary as any;
    expect(summary.controls.backupRequired).toBe(false);
    expect(summary.controls.backupConfigured).toBe(true);
    expect(summary.securityProducts).toContainEqual(
      expect.objectContaining({ category: 'backup' }),
    );
    expect(summary.postureScore).toBe(82);
  });

  it('lists a third-party backup provider as a backup product (#6012)', async () => {
    backupProviderMocks.loadBackupProviderEvidence.mockResolvedValue({
      evidence: [
        { product: 'Managed cloud backup', category: 'backup', active: true, lastSyncStatus: null, deviceIds: ['dev-1'] },
        { product: 'Managed cloud backup', category: 'backup', active: false, lastSyncStatus: null, deviceIds: ['dev-2'] },
      ],
      coveredDeviceCount: 1,
    });
    mockGeneratorQueries();
    const summary = (await generateSecurityCompliancePostureReport(ORG, {})).summary as any;
    expect(summary.securityProducts).toContainEqual({
      product: 'Managed cloud backup', category: 'backup', active: true, lastSyncStatus: null,
      deviceCoverage: 2, activeDeviceCoverage: 1,
    });
    expect(backupProviderMocks.loadBackupProviderEvidence).toHaveBeenCalledWith(ORG, ['dev-1', 'dev-2', 'dev-3']);
  });

  it('counts backup as configured from third-party coverage alone', async () => {
    backupProviderMocks.loadBackupProviderEvidence.mockResolvedValue({
      evidence: [{ product: 'Managed cloud backup', category: 'backup', active: true, lastSyncStatus: null, deviceIds: ['dev-1'] }],
      coveredDeviceCount: 1,
    });
    mockGeneratorQueries({ 8: [], 9: [] }); // no first-party config, no SaaS backup
    const summary = (await generateSecurityCompliancePostureReport(ORG, {})).summary as any;
    expect(summary.controls.backupConfigured).toBe(true);
  });

  it('does not count backup as configured from a third party with no fresh backup', async () => {
    backupProviderMocks.loadBackupProviderEvidence.mockResolvedValue({
      evidence: [{ product: 'Managed cloud backup', category: 'backup', active: false, lastSyncStatus: null, deviceIds: ['dev-1'] }],
      coveredDeviceCount: 0,
    });
    mockGeneratorQueries({ 8: [], 9: [] });
    const summary = (await generateSecurityCompliancePostureReport(ORG, {})).summary as any;
    expect(summary.controls.backupConfigured).toBe(false);
  });

  it('summarizes privileged access from PAM tables', async () => {
    mockGeneratorQueries();
    const r = await generateSecurityCompliancePostureReport(ORG, {});
    const p = (r.summary as any).privilegedAccess;
    expect(p.uacInterceptionEnabled).toBe(true);
    expect(p.activePamRules).toBe(2);
    expect(p.elevationsApproved).toBe(1);
    expect(p.elevationsDenied).toBe(1);
    expect(p.mfaStepUpEnforced).toBe(true);
  });

  it('counts UAC interception per device, by the policies, and is "on" only when every Windows device has it', async () => {
    const read = async (count: { windowsDevices: number; enabledDevices: number }) => {
      uacMocks.countUacInterception.mockResolvedValue(count);
      mockGeneratorQueries();
      return ((await generateSecurityCompliancePostureReport(ORG, {})).summary as any).privilegedAccess;
    };
    expect(await read({ windowsDevices: 2, enabledDevices: 1 }))
      .toMatchObject({ uacInterceptionEnabled: false, uacInterceptionDevices: 1, uacInterceptionWindowsDevices: 2 });
    expect(uacMocks.countUacInterception).toHaveBeenCalledWith(ORG, expect.arrayContaining([
      expect.objectContaining({ id: 'dev-1', osType: 'windows' }), expect.objectContaining({ id: 'dev-2', osType: 'macos' }),
    ]));
    const none = await read({ windowsDevices: 0, enabledDevices: 0 });
    expect(none).not.toHaveProperty('uacInterceptionEnabled');
    expect(none.uacInterceptionWindowsDevices).toBe(0);
  });

  it('reports MFA step-up as not enforced for a partner that explicitly chose "not required"', async () => {
    const original = process.env.APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM;
    try {
      process.env.APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM = '2000-01-01';
      mockGeneratorQueries({ 15: [{ requireEnrollment: false, enforceFrom: null, floorOverrides: {} }] });
      const r = await generateSecurityCompliancePostureReport(ORG, {});
      expect((r.summary as any).privilegedAccess.mfaStepUpEnforced).toBe(false);
      expect(loadPartnerPolicy).toHaveBeenCalledWith('p1');
    } finally {
      if (original === undefined) delete process.env.APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM;
      else process.env.APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM = original;
    }
  });

  it('reports MFA step-up as enforced for a partner inheriting the platform default after the date', async () => {
    const original = process.env.APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM;
    try {
      process.env.APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM = '2000-01-01';
      mockGeneratorQueries({ 15: [] });
      const r = await generateSecurityCompliancePostureReport(ORG, {});
      expect((r.summary as any).privilegedAccess.mfaStepUpEnforced).toBe(true);
    } finally {
      if (original === undefined) delete process.env.APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM;
      else process.env.APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM = original;
    }
  });

  it('renders CIS as null (not 0) when no baseline scans exist', async () => {
    mockGeneratorQueries();
    const r = await generateSecurityCompliancePostureReport(ORG, {});
    expect((r.summary as any).controls.cisAvgPassRate).toBeNull();
    expect((r.summary as any).controls.cisIncluded).toBe(true);
  });

  it('aggregates CIS pass-rate per device when included and scans exist', async () => {
    // CIS is query #17 (after posture); provide latest-scan rows per device.
    mockGeneratorQueries({
      17: [
        { deviceId: 'dev-1', passedChecks: 80, totalChecks: 100 },
        { deviceId: 'dev-2', passedChecks: 60, totalChecks: 100 }
      ]
    });
    const r = await generateSecurityCompliancePostureReport(ORG, {});
    expect((r.summary as any).controls.cisIncluded).toBe(true);
    expect((r.summary as any).controls.cisAvgPassRate).toBe(70); // (80 + 60) / 2
    const byHost = Object.fromEntries((r.rows as any[]).map((x) => [x.hostname, x]));
    expect(byHost['pc-1'].cisPassRate).toBe(80);
    expect(byHost['pc-2'].cisPassRate).toBe(60);
  });

  it('omits CIS entirely when includeCis is false', async () => {
    mockGeneratorQueries();
    const r = await generateSecurityCompliancePostureReport(ORG, { includeCis: false });
    expect((r.summary as any).controls.cisIncluded).toBe(false);
    expect((r.summary as any).controls.cisAvgPassRate).toBeNull();
    expect((r.rows as any[]).every((row) => row.cisPassRate === null)).toBe(true);
  });

  it('reports identity-connected (not MFA) and AV-definitions currency, with patch unknowns', async () => {
    mockGeneratorQueries(); // patch-scanned (#18) defaults empty → nothing patch-assessed
    const c = (await generateSecurityCompliancePostureReport(ORG, {})).summary!.controls as any;
    // C2: the control says only what's proven — identity connected, NOT MFA enforced.
    expect(c.identityProviderConnected).toBe(true);
    expect(c.mfaIdentityConnected).toBeUndefined();
    // H2: maxAvDefinitionsAgeDays now drives a real control (dev-1 defs are fresh).
    expect(c.avDefinitionsCurrentPct).toBe(100);
    // H1: no device_patches rows → patch currency is "not assessed", all unknown.
    expect(c.patchCurrentPct).toBeNull();
    expect(c.patchUnknownCount).toBe(3);
    // H3: DNS sync status is surfaced.
    expect(c.dnsFilteringSyncStatus).toBe('success');
  });

  it('computes patch currency only over patch-scanned devices (H1)', async () => {
    // #6 pending = dev-2 critical; #18 scanned-set = dev-1 + dev-2 (dev-3 never scanned)
    mockGeneratorQueries({ 18: [{ deviceId: 'dev-1' }, { deviceId: 'dev-2' }] });
    const c = (await generateSecurityCompliancePostureReport(ORG, {})).summary!.controls as any;
    expect(c.patchCurrentPct).toBe(50); // dev-1 current, dev-2 has critical pending
    expect(c.patchUnknownCount).toBe(1); // dev-3 unscanned
  });

  it('password/local-admin unknown counts include devices with no status row (Ruling 23: deviceCount − assessed)', async () => {
    mockGeneratorQueries({
      2: [{ id: 'd', hostname: 'h', osType: 'windows', siteName: 'S' }, { id: 'silent', hostname: 's', osType: 'windows', siteName: 'S' }],
      3: [{ deviceId: 'd', provider: 'other', realTimeProtection: false, definitionsDate: null, encryptionStatus: 'unknown', firewallEnabled: null, passwordPolicySummary: null, localAdminSummary: null }],
      4: [],
      5: []
    });
    const c = (await generateSecurityCompliancePostureReport(ORG, {})).summary!.controls as any;
    expect(c.passwordUnknownCount).toBe(2);
    expect(c.localAdminUnknownCount).toBe(2);
  });

  it('treats missing per-device data as explicit unknown, never pass/fail (C1/M1/M2)', async () => {
    mockGeneratorQueries({
      2: [{ id: 'd', hostname: 'h', osType: 'windows', siteName: 'S' }],
      3: [{ deviceId: 'd', provider: 'other', realTimeProtection: false, definitionsDate: null, encryptionStatus: 'unknown', firewallEnabled: null, passwordPolicySummary: null, localAdminSummary: null }],
      4: [],
      5: []
    });
    const c = (await generateSecurityCompliancePostureReport(ORG, {})).summary!.controls as any;
    // assessed denominators are 0 → null ("N/A"), and the unknowns are surfaced.
    expect(c.localAdminExposurePct).toBeNull();
    expect(c.localAdminUnknownCount).toBe(1);
    expect(c.passwordComplexityPct).toBeNull();
    expect(c.passwordUnknownCount).toBe(1);
    expect(c.encryptionPct).toBeNull();
    expect(c.firewallPct).toBeNull();
  });

  it('marks a failing-sync DNS integration as degraded, not active (H3)', async () => {
    mockGeneratorQueries({ 7: [{ isActive: true, provider: 'umbrella', lastSyncStatus: 'error' }] });
    const summary = (await generateSecurityCompliancePostureReport(ORG, {})).summary as any;
    expect(summary.controls.dnsFilteringActive).toBe(false);
    expect(summary.controls.dnsFilteringSyncStatus).toBe('error');
    const dnsProduct = summary.securityProducts.find((p: any) => p.category === 'dns_filtering');
    expect(dnsProduct.active).toBe(false);
  });

  it('reports CIS coverage (assessed count) alongside the average (H4)', async () => {
    mockGeneratorQueries({ 17: [{ deviceId: 'dev-1', passedChecks: 90, totalChecks: 100 }] });
    const c = (await generateSecurityCompliancePostureReport(ORG, {})).summary!.controls as any;
    expect(c.cisAvgPassRate).toBe(90);
    expect(c.cisAssessedCount).toBe(1); // 1 of 3 devices scanned — coverage is visible
  });

  it('counts native-AV-only toward anyAv but not EDR, and SentinelOne as managed', async () => {
    mockGeneratorQueries({
      2: [
        { id: 'a', hostname: 'pc-a', osType: 'windows', siteName: 'S' },
        { id: 'n', hostname: 'pc-n', osType: 'windows', siteName: 'S' }
      ],
      3: [
        { deviceId: 'a', provider: 'sentinelone', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: { minLength: 12, lockoutThreshold: 5 }, localAdminSummary: { adminCount: 1 } },
        { deviceId: 'n', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: { minLength: 12, lockoutThreshold: 5 }, localAdminSummary: { adminCount: 1 } }
      ],
      4: [{ deviceId: 'a' }], // SentinelOne manages pc-a
      5: [] // no Huntress
    });
    const r = await generateSecurityCompliancePostureReport(ORG, {});
    const c = (r.summary as any).controls;
    expect(c.edrCoveragePct).toBe(50); // only pc-a is managed
    expect(c.anyAvCoveragePct).toBe(100); // pc-a managed + pc-n native RTP-on
    expect(c.unprotectedCount).toBe(0);
    const byHost = Object.fromEntries((r.rows as any[]).map((x) => [x.hostname, x]));
    expect(byHost['pc-a'].protectionManaged).toBe(true);
    expect(byHost['pc-a'].protection).toMatch(/SentinelOne/);
    expect(byHost['pc-n'].protectionManaged).toBe(false);
    expect(byHost['pc-n'].protection).toMatch(/Defender \(RTP on\)/);
    expect((r.summary as any).securityProducts.map((p: any) => p.product)).toContain('SentinelOne');
  });

  it('excludes provider "other" and real-provider-with-RTP-off from protection', async () => {
    mockGeneratorQueries({
      2: [
        { id: 'o', hostname: 'pc-o', osType: 'windows', siteName: 'S' },
        { id: 'f', hostname: 'pc-f', osType: 'windows', siteName: 'S' }
      ],
      3: [
        { deviceId: 'o', provider: 'other', realTimeProtection: true, definitionsDate: null, encryptionStatus: 'unknown', firewallEnabled: null, passwordPolicySummary: null, localAdminSummary: null },
        { deviceId: 'f', provider: 'crowdstrike', realTimeProtection: false, definitionsDate: new Date(), encryptionStatus: 'unknown', firewallEnabled: null, passwordPolicySummary: null, localAdminSummary: null }
      ],
      4: [],
      5: []
    });
    const c = (await generateSecurityCompliancePostureReport(ORG, {})).summary!.controls as any;
    expect(c.anyAvCoveragePct).toBe(0); // 'other'+RTP-on and real+RTP-off both excluded
    expect(c.unprotectedCount).toBe(2);
  });

  it('does not count provider "unknown" (failed collection, #8538) as native AV or list it as a product', async () => {
    mockGeneratorQueries({
      2: [{ id: 'u', hostname: 'pc-u', osType: 'windows', siteName: 'S' }],
      3: [
        { deviceId: 'u', provider: 'unknown', realTimeProtection: true, definitionsDate: null, encryptionStatus: 'unknown', firewallEnabled: null, passwordPolicySummary: null, localAdminSummary: null }
      ],
      4: [],
      5: []
    });
    const r = await generateSecurityCompliancePostureReport(ORG, {});
    const c = r.summary!.controls as any;
    expect(c.anyAvCoveragePct).toBe(0);
    expect(c.unprotectedCount).toBe(1);
    const names = (r.summary as any).securityProducts.map((p: any) => p.product.toLowerCase());
    expect(names).not.toContain('unknown');
  });

  it('handles a no-partner org (no policy → platform default decides MFA step-up)', async () => {
    const original = process.env.APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM;
    try {
      process.env.APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM = '2999-01-01';
      mockGeneratorQueries({}, { noPartner: true });
      const before = await generateSecurityCompliancePostureReport(ORG, {});
      expect((before.summary as any).privilegedAccess.mfaStepUpEnforced).toBe(false);
      process.env.APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM = '2000-01-01';
      mockGeneratorQueries({}, { noPartner: true });
      const after = await generateSecurityCompliancePostureReport(ORG, {});
      expect((after.summary as any).privilegedAccess.mfaStepUpEnforced).toBe(true);
    } finally {
      if (original === undefined) delete process.env.APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM;
      else process.env.APPROVER_ASSURANCE_DEFAULT_ENFORCE_FROM = original;
    }
    mockGeneratorQueries({}, { noPartner: true });
    const r = await generateSecurityCompliancePostureReport(ORG, {});
    expect((r.summary as any).postureScore).toBe(82); // posture query still aligned
    expect((r.summary as any).controls.edrCoveragePct).toBe(50); // unchanged from base fixture (1 of 2 assessed)
  });

  it('lists active security products', async () => {
    mockGeneratorQueries();
    const r = await generateSecurityCompliancePostureReport(ORG, {});
    const names = (r.summary as any).securityProducts.map((p: any) => p.product.toLowerCase());
    expect(names).toContain('huntress');
    expect(names.join(' ')).toMatch(/umbrella|dns/);
  });

  it('keeps the unidentified "other" provider off a client-facing inventory', async () => {
    // The base fixture has a provider:'other' row. There is no pretty name for
    // it, so dropping the guard in the generator would ship a green-dotted
    // product literally called "other" on an insurance attestation PDF.
    mockGeneratorQueries();
    const r = await generateSecurityCompliancePostureReport(ORG, {});
    const names = (r.summary as any).securityProducts.map((p: any) => p.product.toLowerCase());
    expect(names).not.toContain('other');
  });

  it('lists native and managed products once with unique scoped coverage', async () => {
    mockGeneratorQueries({
      2: [
        { id: 'dev-1', hostname: 'pc-1', osType: 'windows', siteName: 'HQ' },
        { id: 'dev-2', hostname: 'pc-2', osType: 'windows', siteName: 'HQ' },
        { id: 'dev-3', hostname: 'pc-3', osType: 'windows', siteName: 'Remote' },
        { id: 'dev-4', hostname: 'pc-4', osType: 'windows', siteName: 'Remote' },
        { id: 'dev-5', hostname: 'pc-5', osType: 'windows', siteName: 'HQ' },
        { id: 'dev-6', hostname: 'pc-6', osType: 'windows', siteName: 'Remote' },
      ],
      3: [
        { deviceId: 'dev-1', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null },
        { deviceId: 'dev-2', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null },
        { deviceId: 'dev-3', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null },
        { deviceId: 'dev-4', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null },
        { deviceId: 'dev-5', provider: 'sentinelone', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null },
        { deviceId: 'dev-6', provider: 'sentinelone', realTimeProtection: false, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null },
      ],
      4: [{ deviceId: 'dev-5' }, { deviceId: 'dev-6' }],
    });

    const summary = (await generateSecurityCompliancePostureReport(ORG, {})).summary as any;
    expect(summary.securityProducts.filter((p: any) => p.product === 'Defender')).toEqual([
      expect.objectContaining({ category: 'antivirus', deviceCoverage: 4, active: true }),
    ]);
    expect(summary.securityProducts.filter((p: any) => p.product === 'SentinelOne')).toEqual([
      expect.objectContaining({ category: 'edr', deviceCoverage: 2, active: true }),
    ]);
  });

  it('returns empty rows but a valid summary when no devices in scope', async () => {
    mockGeneratorQueries();
    const r = await generateSecurityCompliancePostureReport(
      ORG,
      { backupRequired: false },
      authority([]),
    );
    expect(r.rows).toEqual([]);
    expect((r.summary as any).deviceCount).toBe(0);
    expect((r.summary as any).controls.backupRequired).toBe(false);
    // No devices assessed → null ("N/A"), never a misleading 0%.
    expect((r.summary as any).controls.edrCoveragePct).toBeNull();
  });

  it('carries backupRequired when the device query returns no rows', async () => {
    mockGeneratorQueries({ 2: [] });
    const r = await generateSecurityCompliancePostureReport(ORG, { backupRequired: false });
    expect(r.rows).toEqual([]);
    expect((r.summary as any).controls.backupRequired).toBe(false);
  });

  // Parity for the `classifyDeviceProtection` extraction (portal/protection.ts):
  // every protection/freshness fixture group already exercised above is
  // replayed here, and the full protection-relevant slice of the report
  // (edrCoveragePct, anyAvCoveragePct, unprotectedCount, and each row's
  // protectionManaged/protection/realTimeProtection) is asserted against
  // values independently derived from the pre-extraction rule
  // (`isManaged || (provider !== 'other' && realTimeProtection === true)`),
  // not from the new helper itself. The helper has no freshness gate, so a
  // stale row with RTP on is still protected. #12044 changed the report's
  // buckets on purpose: a device whose protection is 'unknown' (or that has no
  // protection evidence) is NOT ASSESSED, never unprotected, and an EDR the
  // device reports itself with RTP on counts toward EDR coverage.
  describe('protection extraction parity (byte-for-byte with the pre-extraction rule)', () => {
    async function protectionSlice(overrides: Partial<Record<number, any[]>>) {
      mockGeneratorQueries(overrides);
      const r = await generateSecurityCompliancePostureReport(ORG, {});
      const c = (r.summary as any).controls;
      return {
        edrCoveragePct: c.edrCoveragePct,
        anyAvCoveragePct: c.anyAvCoveragePct,
        unprotectedCount: c.unprotectedCount,
        rows: (r.rows as any[]).map((row) => ({
          hostname: row.hostname,
          protectionManaged: row.protectionManaged,
          realTimeProtection: row.realTimeProtection,
        })),
      };
    }

    it('base Defender/other rows (lines 71-72): Huntress-managed + other/RTP-off + no-row', async () => {
      // dev-1 Huntress-managed (protected); dev-2 provider 'other' (unprotected);
      // dev-3 no status row (unknown → not assessed, #12044).
      // EDR/AV over assessed devices (spec §19.7): dev-3 has no evidence → 1 of 2.
      expect(await protectionSlice({})).toEqual({
        edrCoveragePct: 50,
        anyAvCoveragePct: 50,
        unprotectedCount: 1,
        rows: [
          { hostname: 'pc-1', protectionManaged: true, realTimeProtection: true },
          { hostname: 'pc-2', protectionManaged: false, realTimeProtection: false },
          { hostname: 'pc-3', protectionManaged: false, realTimeProtection: null },
        ],
      });
    });

    it('Elastic Defend (line 175): native RTP-on provider counts as protected, not "other"', async () => {
      expect(await protectionSlice({
        3: [
          { deviceId: 'dev-2', provider: 'elastic_defend', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: { minLength: 12, lockoutThreshold: 5 }, localAdminSummary: { adminCount: 1 } }
        ]
      })).toEqual({
        // over assessed devices (spec §19.7): dev-3 has no evidence. Elastic
        // Defend is an EDR the device reports with RTP on → EDR too (#12044).
        edrCoveragePct: 100,
        anyAvCoveragePct: 100,
        unprotectedCount: 0,
        rows: [
          { hostname: 'pc-1', protectionManaged: true, realTimeProtection: null },
          { hostname: 'pc-2', protectionManaged: false, realTimeProtection: true },
          { hostname: 'pc-3', protectionManaged: false, realTimeProtection: null },
        ],
      });
    });

    it('fresh/stale rows (lines 205-206): staleness never affects protection, only enc/fw', async () => {
      const stale = new Date(Date.now() - 60 * 86400000);
      mockGeneratorQueries({
        2: [
          { id: 'fresh', hostname: 'pc-fresh', osType: 'windows', siteName: 'S' },
          { id: 'stale', hostname: 'pc-stale', osType: 'windows', siteName: 'S' },
        ],
        3: [
          { deviceId: 'fresh', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: { minLength: 12, lockoutThreshold: 5 }, localAdminSummary: { adminCount: 1 }, updatedAt: new Date() },
          { deviceId: 'stale', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'unencrypted', firewallEnabled: false, passwordPolicySummary: { minLength: 4 }, localAdminSummary: { adminCount: 5 }, updatedAt: stale },
        ],
        4: [],
        5: [],
      });
      const r = await generateSecurityCompliancePostureReport(ORG, {});
      const c = (r.summary as any).controls;
      // Both native Defender rows with RTP on remain protected regardless of
      // staleness — the rule has no freshness gate.
      expect(c.edrCoveragePct).toBe(0);
      expect(c.anyAvCoveragePct).toBe(100);
      expect(c.unprotectedCount).toBe(0);
    });

    it('custom-age row (line 232): a 10-day-old Defender row with RTP on remains protected but is not AV-coverage evidence', async () => {
      const tenDaysAgo = new Date(Date.now() - 10 * 86400000);
      mockGeneratorQueries({
        2: [{ id: 'd', hostname: 'h', osType: 'windows', siteName: 'S' }],
        3: [
          { deviceId: 'd', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null, updatedAt: tenDaysAgo },
        ],
        4: [],
        5: [],
      });
      // maxSecurityStatusAgeDays: 7 makes this row "stale". The protection
      // classification (unprotectedCount) ignores freshness, but since spec
      // §19 item 18 a stale row is no longer EVIDENCE for the AV coverage
      // denominator: with no agent row and no check-in the device is an
      // explicit unknown (was: anyAvCoveragePct 100).
      const r = await generateSecurityCompliancePostureReport(ORG, { maxSecurityStatusAgeDays: 7 });
      const c = (r.summary as any).controls;
      expect(c.unprotectedCount).toBe(0);
      expect(c.anyAvCoveragePct).toBeNull();
      expect(c.anyAvUnknownCount).toBe(1);
    });

    it('assessed/stale rows (lines 254-255): a no-row device is not assessed, not unprotected (#12044)', async () => {
      const stale = new Date(Date.now() - 60 * 86400000);
      expect(await protectionSlice({
        2: [
          { id: 'assessed', hostname: 'pc-a', osType: 'windows', siteName: 'S' },
          { id: 'stale', hostname: 'pc-s', osType: 'windows', siteName: 'S' },
          { id: 'norow', hostname: 'pc-n', osType: 'windows', siteName: 'S' },
        ],
        3: [
          { deviceId: 'assessed', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null, updatedAt: new Date() },
          { deviceId: 'stale', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null, updatedAt: stale },
        ],
        4: [],
        5: [],
      })).toEqual({
        // over assessed devices (spec §19.7): pc-n has no evidence and pc-s's
        // only evidence is stale, so only pc-a is assessed for AV.
        edrCoveragePct: 0,
        anyAvCoveragePct: 100,
        unprotectedCount: 0,
        rows: [
          { hostname: 'pc-a', protectionManaged: false, realTimeProtection: true },
          { hostname: 'pc-s', protectionManaged: false, realTimeProtection: true },
          { hostname: 'pc-n', protectionManaged: false, realTimeProtection: null },
        ],
      });
    });

    it('exact-cutoff/past-cutoff rows (lines 279-280): both remain protected', async () => {
      expect(await protectionSlice({
        2: [
          { id: 'edge', hostname: 'pc-edge', osType: 'windows', siteName: 'S' },
          { id: 'past', hostname: 'pc-past', osType: 'windows', siteName: 'S' },
        ],
        3: [
          { deviceId: 'edge', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null, updatedAt: new Date(Date.now() - 30 * 86400000) },
          { deviceId: 'past', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null, updatedAt: new Date(Date.now() - 31 * 86400000) },
        ],
        4: [],
        5: [],
      })).toEqual({
        edrCoveragePct: 0,
        anyAvCoveragePct: 100,
        unprotectedCount: 0,
        rows: [
          { hostname: 'pc-edge', protectionManaged: false, realTimeProtection: true },
          { hostname: 'pc-past', protectionManaged: false, realTimeProtection: true },
        ],
      });
    });

    it('missing-updatedAt row (line 299): a legacy row with no updatedAt still classifies on provider/RTP alone', async () => {
      expect(await protectionSlice({
        2: [{ id: 'd', hostname: 'h', osType: 'windows', siteName: 'S' }],
        3: [
          { deviceId: 'd', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null },
        ],
        4: [],
        5: [],
      })).toEqual({
        edrCoveragePct: 0,
        anyAvCoveragePct: 100,
        unprotectedCount: 0,
        rows: [
          { hostname: 'h', protectionManaged: false, realTimeProtection: true },
        ],
      });
    });

    it('"other" provider row (line 392): unprotected regardless of RTP value', async () => {
      expect(await protectionSlice({
        2: [{ id: 'd', hostname: 'h', osType: 'windows', siteName: 'S' }],
        3: [{ deviceId: 'd', provider: 'other', realTimeProtection: false, definitionsDate: null, encryptionStatus: 'unknown', firewallEnabled: null, passwordPolicySummary: null, localAdminSummary: null }],
        4: [],
        5: []
      })).toEqual({
        edrCoveragePct: 0,
        anyAvCoveragePct: 0,
        unprotectedCount: 1,
        rows: [
          { hostname: 'h', protectionManaged: false, realTimeProtection: false },
        ],
      });
    });

    it('SentinelOne/native rows (lines 429-430): managed SentinelOne and native Defender both protected', async () => {
      expect(await protectionSlice({
        2: [
          { id: 'a', hostname: 'pc-a', osType: 'windows', siteName: 'S' },
          { id: 'n', hostname: 'pc-n', osType: 'windows', siteName: 'S' }
        ],
        3: [
          { deviceId: 'a', provider: 'sentinelone', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: { minLength: 12, lockoutThreshold: 5 }, localAdminSummary: { adminCount: 1 } },
          { deviceId: 'n', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: { minLength: 12, lockoutThreshold: 5 }, localAdminSummary: { adminCount: 1 } }
        ],
        4: [{ deviceId: 'a' }],
        5: []
      })).toEqual({
        edrCoveragePct: 50,
        anyAvCoveragePct: 100,
        unprotectedCount: 0,
        rows: [
          { hostname: 'pc-a', protectionManaged: true, realTimeProtection: true },
          { hostname: 'pc-n', protectionManaged: false, realTimeProtection: true },
        ],
      });
    });

    it('"other"/RTP-off rows (lines 455-456): both excluded from protection', async () => {
      expect(await protectionSlice({
        2: [
          { id: 'o', hostname: 'pc-o', osType: 'windows', siteName: 'S' },
          { id: 'f', hostname: 'pc-f', osType: 'windows', siteName: 'S' }
        ],
        3: [
          { deviceId: 'o', provider: 'other', realTimeProtection: true, definitionsDate: null, encryptionStatus: 'unknown', firewallEnabled: null, passwordPolicySummary: null, localAdminSummary: null },
          { deviceId: 'f', provider: 'crowdstrike', realTimeProtection: false, definitionsDate: new Date(), encryptionStatus: 'unknown', firewallEnabled: null, passwordPolicySummary: null, localAdminSummary: null }
        ],
        4: [],
        5: []
      })).toEqual({
        edrCoveragePct: 0,
        anyAvCoveragePct: 0,
        unprotectedCount: 2,
        rows: [
          { hostname: 'pc-o', protectionManaged: false, realTimeProtection: true },
          { hostname: 'pc-f', protectionManaged: false, realTimeProtection: false },
        ],
      });
    });

    it('six coverage rows (lines 504-509): four native Defender + two managed SentinelOne, all protected', async () => {
      expect(await protectionSlice({
        2: [
          { id: 'dev-1', hostname: 'pc-1', osType: 'windows', siteName: 'HQ' },
          { id: 'dev-2', hostname: 'pc-2', osType: 'windows', siteName: 'HQ' },
          { id: 'dev-3', hostname: 'pc-3', osType: 'windows', siteName: 'Remote' },
          { id: 'dev-4', hostname: 'pc-4', osType: 'windows', siteName: 'Remote' },
          { id: 'dev-5', hostname: 'pc-5', osType: 'windows', siteName: 'HQ' },
          { id: 'dev-6', hostname: 'pc-6', osType: 'windows', siteName: 'Remote' },
        ],
        3: [
          { deviceId: 'dev-1', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null },
          { deviceId: 'dev-2', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null },
          { deviceId: 'dev-3', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null },
          { deviceId: 'dev-4', provider: 'windows_defender', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null },
          { deviceId: 'dev-5', provider: 'sentinelone', realTimeProtection: true, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null },
          { deviceId: 'dev-6', provider: 'sentinelone', realTimeProtection: false, definitionsDate: new Date(), encryptionStatus: 'encrypted', firewallEnabled: true, passwordPolicySummary: null, localAdminSummary: null },
        ],
        4: [{ deviceId: 'dev-5' }, { deviceId: 'dev-6' }],
        5: [],
      })).toEqual({
        edrCoveragePct: 33,
        anyAvCoveragePct: 100,
        unprotectedCount: 0,
        rows: [
          { hostname: 'pc-1', protectionManaged: false, realTimeProtection: true },
          { hostname: 'pc-2', protectionManaged: false, realTimeProtection: true },
          { hostname: 'pc-3', protectionManaged: false, realTimeProtection: true },
          { hostname: 'pc-4', protectionManaged: false, realTimeProtection: true },
          { hostname: 'pc-5', protectionManaged: true, realTimeProtection: true },
          { hostname: 'pc-6', protectionManaged: true, realTimeProtection: false },
        ],
      });
    });
  });
});
