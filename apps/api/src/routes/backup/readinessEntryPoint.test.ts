/**
 * The low-readiness event through the module the rest of the API imports.
 * verificationService re-exports readinessCalculator, which imports
 * verificationService back, so a value the calculator reads while it loads is
 * not there yet when the service is the first of the two to load. The order of
 * the imports below is the subject of this suite: do not import
 * readinessCalculator here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const publishEventMock = vi.fn(async (..._args: unknown[]) => 'event-id');
vi.mock('../../services/eventBus', () => ({ publishEvent: (...a: unknown[]) => publishEventMock(...a) }));
vi.mock('../../services/bareMetalReadinessEvidence', () => ({
  loadBareMetalEvidence: vi.fn(async () => null),
}));
const evalMock = vi.fn();
vi.mock('../../services/redis', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getRedis: () => ({ eval: evalMock }),
}));

import { BACKUP_READINESS_RECOVERY_THRESHOLD, recomputeRecoveryReadinessForDevice } from './verificationService';
import { addBackupVerification, backupVerifications, verificationOrgById } from './store';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Leaves exactly one verification for the device, so the score is the one named. */
function setScore(orgId: string, deviceId: string, score: 66 | 80) {
  for (let i = backupVerifications.length - 1; i >= 0; i -= 1) {
    if (backupVerifications[i]!.deviceId !== deviceId) continue;
    verificationOrgById.delete(backupVerifications[i]!.id);
    backupVerifications.splice(i, 1);
  }
  const at = new Date(Date.now() - (score === 66 ? 40 * DAY_MS : 0)).toISOString();
  addBackupVerification({
    orgId, deviceId, backupJobId: 'job', snapshotId: 'snap', status: 'passed',
    verificationType: score === 66 ? 'test_restore' : 'integrity',
    restoreTimeSeconds: score === 66 ? 240 : undefined,
    startedAt: at, completedAt: at, filesVerified: 1, filesFailed: 0, details: {},
  }, orgId);
}

async function alertsFor(orgId: string, deviceId: string, scores: Array<66 | 80>): Promise<number[]> {
  const alerts: number[] = [];
  for (const score of scores) {
    publishEventMock.mockClear();
    setScore(orgId, deviceId, score);
    expect((await recomputeRecoveryReadinessForDevice(orgId, deviceId)).readinessScore).toBe(score);
    alerts.push(publishEventMock.mock.calls.length);
  }
  return alerts;
}

describe('low readiness, loaded through verificationService', () => {
  beforeEach(() => { evalMock.mockReset(); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('without Redis: a drop, a recovery and a second drop alert twice', async () => {
    expect(await alertsFor('entry-org-m', 'entry-dev-m', [66, 80, 66, 66])).toEqual([1, 0, 1, 0]);
    expect(evalMock).not.toHaveBeenCalled();
  });

  it('with Redis: the step is given the real thresholds', async () => {
    vi.stubEnv('NODE_ENV', 'staging');
    vi.stubEnv('REDIS_URL', 'redis://localhost:6399');
    evalMock.mockResolvedValue(1);
    expect(await alertsFor('entry-org-r', 'entry-dev-r', [66])).toEqual([1]);
    expect(BACKUP_READINESS_RECOVERY_THRESHOLD).toBe(75);
    expect(evalMock.mock.calls[0]!.slice(5, 7)).toEqual(['70', '75']);
  });

  it('with Redis: the step is given the time of each score', async () => {
    vi.stubEnv('NODE_ENV', 'staging');
    vi.stubEnv('REDIS_URL', 'redis://localhost:6399');
    evalMock.mockResolvedValue(0);
    const [org, dev] = ['entry-org-t', 'entry-dev-t'];
    const times: number[] = [];
    for (const score of [66, 80] as const) {
      setScore(org, dev, score);
      times.push(Date.parse((await recomputeRecoveryReadinessForDevice(org, dev)).calculatedAt));
      await new Promise((done) => { setTimeout(done, 5); });
    }
    expect(times[1]).toBeGreaterThan(times[0]!);
    expect(evalMock.mock.calls.map((call) => call.slice(8, 10))).toEqual([
      ['', String(times[0])],
      [String(times[0]), String(times[1])],
    ]);
  });
});
