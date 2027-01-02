import { beforeEach, describe, expect, it, vi } from 'vitest';

const publishEventMock = vi.fn(async (..._args: any[]) => 'event-id');

vi.mock('../../services/eventBus', () => ({
  publishEvent: (...args: any[]) => publishEventMock(...args),
}));

const evidenceMock = vi.fn();
vi.mock('../../services/bareMetalReadinessEvidence', () => ({
  loadBareMetalEvidence: (...args: any[]) => evidenceMock(...args),
}));

import { recomputeRecoveryReadinessForDevice } from './readinessCalculator';
import { addBackupVerification, backupJobs, jobOrgById, backupVerifications, verificationOrgById } from './store';
import { verificationStuckAfterMs } from './verificationTimeout';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('recomputeRecoveryReadinessForDevice — restore-proof scoring (#3970)', () => {
  beforeEach(() => {
    publishEventMock.mockClear();
  });

  it('keeps a manual checkpoint pass limited to the listed files', async () => {
    const orgId = 'seed-org', deviceId = 'seed-device', jobId = 'seed-job';
    const at = new Date().toISOString();
    backupJobs.push({
      id: jobId, deviceId, type: 'scheduled', configId: 'cfg', snapshotId: 'snap',
      status: 'checkpointed' as typeof backupJobs[number]['status'], createdAt: at, updatedAt: at, completedAt: at,
    });
    jobOrgById.set(jobId, orgId);
    try {
      const verification = addBackupVerification({
        orgId, deviceId, backupJobId: jobId, snapshotId: 'snap', verificationType: 'test_restore',
        status: 'passed', startedAt: at, completedAt: at, filesVerified: 5, filesFailed: 0, details: {},
      }, orgId);
      try {
        const score = await recomputeRecoveryReadinessForDevice(orgId, deviceId);
        expect(score.readinessScore).toBe(0);
        expect(score.estimatedRpoMinutes).toBeNull();
      } finally {
        backupVerifications.splice(backupVerifications.indexOf(verification), 1);
        verificationOrgById.delete(verification.id);
      }
    } finally {
      backupJobs.pop();
      jobOrgById.delete(jobId);
    }
  });

  /**
   * Regression coverage for #3970: a device with no `test_restore` rows must
   * not be double-charged — once by zeroing the 30-point restoreQuality band,
   * and again by MISSING_RESTORE_PROOF_PENALTY. The penalty alone should
   * carry the cost of missing restore proof.
   */
  it.each([
    {
      name: 'no restore tests + perfect otherwise (integrity passed, fresh, no failures) -> 80',
      rows: [
        { verificationType: 'integrity' as const, status: 'passed' as const, ageDays: 0 },
      ],
      expectedScore: 80,
      expectMissingRestoreRisk: true,
    },
    {
      name: 'no restore tests + a failure -> well below the 70 threshold',
      rows: [
        { verificationType: 'integrity' as const, status: 'failed' as const, ageDays: 0 },
      ],
      expectedScore: 19,
      expectMissingRestoreRisk: true,
    },
    {
      name: 'restore test present, recent (within 30d) -> unchanged baseline (100)',
      rows: [
        { verificationType: 'test_restore' as const, status: 'passed' as const, ageDays: 0, restoreTimeSeconds: 240 },
      ],
      expectedScore: 100,
      expectMissingRestoreRisk: false,
    },
    {
      name: 'restore test present but stale (40d old) -> restoreQuality unaffected, penalty still applies -> 66',
      rows: [
        { verificationType: 'test_restore' as const, status: 'passed' as const, ageDays: 40, restoreTimeSeconds: 240 },
      ],
      expectedScore: 66,
      expectMissingRestoreRisk: true,
    },
  ])('$name', async ({ rows, expectedScore, expectMissingRestoreRisk }) => {
    const orgId = `org-restore-proof-${Date.now()}-${Math.random()}`;
    const deviceId = `dev-restore-proof-${Date.now()}-${Math.random()}`;
    const insertedIds: string[] = [];

    try {
      for (const row of rows) {
        const completedAt = new Date(Date.now() - row.ageDays * DAY_MS).toISOString();
        const inserted = addBackupVerification({
          orgId,
          deviceId,
          backupJobId: 'job-restore-proof',
          snapshotId: 'snap-restore-proof',
          verificationType: row.verificationType,
          status: row.status,
          startedAt: completedAt,
          completedAt,
          restoreTimeSeconds: 'restoreTimeSeconds' in row ? row.restoreTimeSeconds : undefined,
          filesVerified: row.status === 'passed' ? 10 : 0,
          filesFailed: row.status === 'failed' ? 1 : 0,
          details: { source: 'test' },
        }, orgId);
        insertedIds.push(inserted.id);
      }

      const readiness = await recomputeRecoveryReadinessForDevice(orgId, deviceId);

      expect(readiness.readinessScore).toBe(expectedScore);
      expect(
        readiness.riskFactors.some((factor) => factor.code === 'restore_test_missing')
      ).toBe(expectMissingRestoreRisk);
    } finally {
      for (const id of insertedIds) {
        const index = backupVerifications.findIndex((v) => v.id === id);
        if (index >= 0) backupVerifications.splice(index, 1);
        verificationOrgById.delete(id);
      }
    }
  });
});

describe('recomputeRecoveryReadinessForDevice — in-flight verifications (#7495)', () => {
  const MINUTE_MS = 60 * 1000;

  async function scoreWith(
    rows: Array<{ verificationType: 'integrity' | 'test_restore'; status: 'passed' | 'failed' | 'pending' | 'running'; ageMs: number; restoreTimeSeconds?: number; timeBudgetSeconds?: number }>
  ) {
    const orgId = `org-inflight-${Date.now()}-${Math.random()}`;
    const deviceId = `dev-inflight-${Date.now()}-${Math.random()}`;
    const ids: string[] = [];
    try {
      for (const row of rows) {
        const startedAt = new Date(Date.now() - row.ageMs).toISOString();
        const inFlight = row.status === 'pending' || row.status === 'running';
        const inserted = addBackupVerification({
          orgId,
          deviceId,
          backupJobId: 'job-inflight',
          snapshotId: 'snap-inflight',
          verificationType: row.verificationType,
          status: row.status,
          startedAt,
          completedAt: inFlight ? undefined : startedAt,
          restoreTimeSeconds: row.restoreTimeSeconds,
          filesVerified: 0,
          filesFailed: row.status === 'failed' ? 1 : 0,
          details: row.timeBudgetSeconds === undefined
            ? { source: 'test' }
            : { source: 'test', timeBudgetSeconds: row.timeBudgetSeconds },
        }, orgId);
        ids.push(inserted.id);
      }
      return await recomputeRecoveryReadinessForDevice(orgId, deviceId);
    } finally {
      for (const id of ids) {
        const index = backupVerifications.findIndex((v) => v.id === id);
        if (index >= 0) backupVerifications.splice(index, 1);
        verificationOrgById.delete(id);
      }
    }
  }

  const history = [
    { verificationType: 'test_restore' as const, status: 'passed' as const, ageMs: 2 * DAY_MS, restoreTimeSeconds: 240 },
  ];

  it('pending/running verifications do not lower the score', async () => {
    const baseline = await scoreWith(history);
    const withInFlight = await scoreWith([
      { verificationType: 'integrity', status: 'pending', ageMs: 2 * MINUTE_MS },
      { verificationType: 'test_restore', status: 'running', ageMs: 2 * MINUTE_MS },
      ...history,
    ]);
    expect(withInFlight.readinessScore).toBe(baseline.readinessScore);
    expect(withInFlight.riskFactors.some((f) => f.code === 'recent_verification_failure')).toBe(false);
  });

  it('gives the number of each sentence beside it, and the low-readiness event without it', async () => {
    publishEventMock.mockClear();
    const readiness = await scoreWith([
      { verificationType: 'integrity', status: 'failed', ageMs: 40 * DAY_MS },
      { verificationType: 'test_restore', status: 'failed', ageMs: 41 * DAY_MS },
      { verificationType: 'test_restore', status: 'passed', ageMs: 42 * DAY_MS, restoreTimeSeconds: 50 * 60 - 1 },
    ]);
    const plain = [
      { code: 'recent_verification_failure', severity: 'high', message: '2 recent verification run(s) failed.' },
      { code: 'stale_verification', severity: 'high', message: 'Last verification is 40 day(s) old.' },
      { code: 'rto_above_target', severity: 'high', message: 'Average restore duration is 50 minute(s).' },
      { code: 'restore_test_missing', severity: 'medium', message: 'No restore test has run in the last 30 days.' },
    ];
    expect(readiness.riskFactors).toEqual([{ ...plain[0], count: 2 }, { ...plain[1], days: 40 }, { ...plain[2], minutes: 50 }, plain[3]]);
    const event = publishEventMock.mock.calls.find(([type]) => type === 'backup.recovery_readiness_low');
    // Webhooks and automations get it: their answer stays as it was.
    expect(event?.[2].riskFactors).toEqual(plain);
  });

  it('only in-flight rows -> no failure charged', async () => {
    const readiness = await scoreWith([
      { verificationType: 'integrity', status: 'pending', ageMs: 2 * MINUTE_MS },
    ]);
    expect(readiness.riskFactors.some((f) => f.code === 'recent_verification_failure')).toBe(false);
    expect(readiness.riskFactors.some((f) => f.code === 'no_verification_history')).toBe(true);
  });

  it('a stuck in-flight verification past the timeout counts as failed', async () => {
    const baseline = await scoreWith(history);
    const stuck = await scoreWith([
      { verificationType: 'integrity', status: 'pending', ageMs: verificationStuckAfterMs('integrity', {}) + MINUTE_MS },
      ...history,
    ]);
    expect(stuck.readinessScore).toBeLessThan(baseline.readinessScore);
    expect(stuck.riskFactors.some((f) => f.code === 'recent_verification_failure')).toBe(true);
  });

  // #11813: 45 minutes used to count as stuck (30-minute timeout) although the
  // command it runs has a two-hour budget; a large snapshot is still healthy.
  it('an in-flight verification inside its command budget is not charged as failed', async () => {
    const baseline = await scoreWith(history);
    const longRunning = await scoreWith([
      { verificationType: 'integrity', status: 'running', ageMs: 45 * MINUTE_MS },
      ...history,
    ]);
    expect(longRunning.readinessScore).toBe(baseline.readinessScore);
    expect(longRunning.riskFactors.some((f) => f.code === 'recent_verification_failure')).toBe(false);
  });

  // The readiness view has no executed_at, so it must allow for a command that
  // waited up to its 2h undelivered limit before its scaled budget started.
  // A 6h35m budget delivered 20 minutes late is healthy at 5 hours.
  it('a verification with a scaled budget is not charged as failed past the 2h base', async () => {
    const baseline = await scoreWith(history);
    const scaled = await scoreWith([
      { verificationType: 'integrity', status: 'running', ageMs: 5 * 60 * MINUTE_MS, timeBudgetSeconds: 395 * 60 },
      ...history,
    ]);
    expect(scaled.readinessScore).toBe(baseline.readinessScore);
    expect(scaled.riskFactors.some((f) => f.code === 'recent_verification_failure')).toBe(false);
  });

  it('a verification with a scaled budget past undelivered limit + budget + grace counts as failed', async () => {
    const baseline = await scoreWith(history);
    const details = { timeBudgetSeconds: 395 * 60 };
    const stuck = await scoreWith([
      { verificationType: 'test_restore', status: 'running', ageMs: verificationStuckAfterMs('test_restore', details) + MINUTE_MS, ...details },
      ...history,
    ]);
    expect(stuck.readinessScore).toBeLessThan(baseline.readinessScore);
  });
});

describe('recomputeRecoveryReadinessForDevice — bare-metal rebuild evidence (W08 #5501)', () => {
  const orgId = '11111111-1111-4111-8111-111111111111';
  const deviceId = '22222222-2222-4222-8222-222222222222';
  const none = {
    hasEvidence: false, successCount: 0, failureCount: 0, latestFailed: false,
    rehearsalSuccessCount: 0, productionSuccessCount: 0, measuredRtoMinutes: null, lastSuccessAt: null, riskFactors: [],
  };

  beforeEach(() => {
    publishEventMock.mockClear();
    evidenceMock.mockReset();
    const completedAt = new Date().toISOString();
    addBackupVerification({
      orgId, deviceId, backupJobId: 'job-bm', snapshotId: 'snap-bm', verificationType: 'test_restore',
      status: 'passed', startedAt: completedAt, completedAt, restoreTimeSeconds: 240,
      filesVerified: 10, filesFailed: 0, details: { source: 'test' },
    }, orgId);
  });

  it('a measured rebuild slower than the verification RTO wins, and its risk factors are merged', async () => {
    evidenceMock.mockResolvedValue({
      ...none, hasEvidence: true, successCount: 1, rehearsalSuccessCount: 1, measuredRtoMinutes: 75, lastSuccessAt: new Date(),
      riskFactors: [{ code: 'bare_metal_rto_above_target', severity: 'medium', message: 'slow' }],
    });
    const r = await recomputeRecoveryReadinessForDevice(orgId, deviceId);
    expect(r.estimatedRtoMinutes).toBe(75);
    expect(r.riskFactors.map((f) => f.code)).toContain('bare_metal_rto_above_target');
  });

  it('a latest failed rebuild lowers the score by 10', async () => {
    evidenceMock.mockResolvedValue(none);
    // Snapshot the number: the in-memory store updates the same record in place.
    const baseScore = (await recomputeRecoveryReadinessForDevice(orgId, deviceId)).readinessScore;
    evidenceMock.mockResolvedValue({
      ...none, hasEvidence: true, failureCount: 1, latestFailed: true,
      riskFactors: [{ code: 'bare_metal_recovery_failed', severity: 'high', message: 'failed' }],
    });
    const r = await recomputeRecoveryReadinessForDevice(orgId, deviceId);
    expect(r.readinessScore).toBe(baseScore - 10);
    expect(r.riskFactors.map((f) => f.code)).toContain('bare_metal_recovery_failed');
  });

  it('an evidence lookup failure keeps the generic score and says the evidence was unavailable', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    evidenceMock.mockResolvedValue(none);
    const baseline = await recomputeRecoveryReadinessForDevice(orgId, deviceId);
    const baseScore = baseline.readinessScore;
    const baseRto = baseline.estimatedRtoMinutes;
    evidenceMock.mockRejectedValue(new Error('db down'));
    const r = await recomputeRecoveryReadinessForDevice(orgId, deviceId);
    expect(r.readinessScore).toBe(baseScore);
    expect(r.estimatedRtoMinutes).toBe(baseRto);
    expect(r.riskFactors.map((f) => f.code)).toContain('bare_metal_evidence_unavailable');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('keeps the slower verification RTO when the measured rebuild is faster', async () => {
    evidenceMock.mockResolvedValue({ ...none, hasEvidence: true, successCount: 1, measuredRtoMinutes: 2, lastSuccessAt: new Date() });
    const r = await recomputeRecoveryReadinessForDevice(orgId, deviceId);
    expect(r.estimatedRtoMinutes).toBe(4); // 240 s test restore
  });
});
