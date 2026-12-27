import { describe, it, expect } from 'vitest';
import {
  BACKUP_CRITICAL_AFTER_HOURS,
  BACKUP_STATUS_BUCKET_IDS,
  BACKUP_STATUS_BUCKET_MEMBERS,
  BACKUP_WARNING_AFTER_HOURS,
  EXTERNAL_BACKUP_STATUS_SEVERITY,
  bucketForBackupRow,
  bucketForBackupStatus,
  checkpointRestoreRefusal,
  deriveBackupHealth,
  isFirstBackupInProgress,
  isOverdueBackup,
  mapBackupJobStatus,
  worstBackupStatus,
  saasWorkloadLabel,
  verifiedBootableState,
  VERIFIED_BOOTABLE_PROVIDER_KEYS,
} from './backupHealth';
import { EXTERNAL_BACKUP_STATUSES, type ExternalBackupStatus } from '../types/backupHealth';

const NOW = new Date('2026-09-15T12:00:00.000Z');
/** `hours` ago relative to NOW, as an ISO string (the shape the API serves). */
const ago = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString();

describe('EXTERNAL_BACKUP_STATUSES', () => {
  it('carries exactly the eleven pg enum labels, in the enum order', () => {
    // The order is the contract with the `external_backup_status` pg type
    // (migration 2026-10-17-120000, plus `paused` appended by
    // 2027-01-22-205900). backupProviderRls.integration.test.ts compares this
    // tuple against live pg_enum; keep them in step.
    expect(EXTERNAL_BACKUP_STATUSES).toEqual([
      'completed',
      'completed_with_errors',
      'failed',
      'in_progress',
      'interrupted',
      'over_quota',
      'no_selection',
      'not_started',
      'no_backups',
      'unknown',
      'paused',
    ]);
  });

  it('assigns every status a severity, with no ties', () => {
    const severities = EXTERNAL_BACKUP_STATUSES.map((s) => EXTERNAL_BACKUP_STATUS_SEVERITY[s]);
    expect(severities.every((n) => Number.isInteger(n))).toBe(true);
    expect(new Set(severities).size).toBe(EXTERNAL_BACKUP_STATUSES.length);
  });
});

describe('worstBackupStatus', () => {
  it('orders failed > over_quota > no_selection > no_backups > interrupted > completed_with_errors > not_started > paused > unknown > in_progress > completed', () => {
    const descending: ExternalBackupStatus[] = [
      'failed', 'over_quota', 'no_selection', 'no_backups', 'interrupted',
      'completed_with_errors', 'not_started', 'paused', 'unknown', 'in_progress', 'completed',
    ];
    expect(descending).toHaveLength(EXTERNAL_BACKUP_STATUSES.length);
    for (let i = 0; i < descending.length - 1; i++) {
      const worse = descending[i]!;
      const better = descending[i + 1]!;
      expect(worstBackupStatus(worse, better)).toBe(worse);
      expect(worstBackupStatus(better, worse)).toBe(worse);
    }
  });

  it('is idempotent and total over the whole enum', () => {
    for (const a of EXTERNAL_BACKUP_STATUSES) {
      expect(worstBackupStatus(a, a)).toBe(a);
      for (const b of EXTERNAL_BACKUP_STATUSES) {
        expect(EXTERNAL_BACKUP_STATUSES).toContain(worstBackupStatus(a, b));
      }
    }
  });
});

describe('BACKUP_STATUS_BUCKET_MEMBERS', () => {
  it('declares the bucket ids in the order the Cove-email layout renders them, overdue beside completed', () => {
    expect(BACKUP_STATUS_BUCKET_IDS).toEqual([
      'no_backups', 'completed', 'overdue', 'completed_with_errors', 'in_progress', 'unsuccessful', 'other',
    ]);
    expect(Object.keys(BACKUP_STATUS_BUCKET_MEMBERS)).toEqual([...BACKUP_STATUS_BUCKET_IDS]);
  });

  it('defines Unsuccessful as failed + over_quota + no_selection + interrupted', () => {
    // The product rule the spec names. A second copy of it in the web overview
    // and a third in the W05 report is how two surfaces come to disagree about
    // how many devices are failing.
    expect([...BACKUP_STATUS_BUCKET_MEMBERS.unsuccessful].sort()).toEqual(
      ['failed', 'interrupted', 'no_selection', 'over_quota'],
    );
  });

  it('puts every ExternalBackupStatus in EXACTLY ONE bucket', () => {
    for (const status of EXTERNAL_BACKUP_STATUSES) {
      const owning = BACKUP_STATUS_BUCKET_IDS.filter(
        (bucket) => BACKUP_STATUS_BUCKET_MEMBERS[bucket].includes(status),
      );
      expect(owning, `${status} is in ${owning.length} buckets`).toHaveLength(1);
    }
  });

  it('covers the enum exactly — no extra member, no missing one', () => {
    // A status with no bucket would silently vanish from a chart whose
    // percentages still summed to 100%; a member that is not a live enum label
    // would be a bucket nothing can ever land in.
    const members = BACKUP_STATUS_BUCKET_IDS.flatMap((b) => [...BACKUP_STATUS_BUCKET_MEMBERS[b]]);
    expect(new Set(members)).toEqual(new Set(EXTERNAL_BACKUP_STATUSES));
    expect(members).toHaveLength(EXTERNAL_BACKUP_STATUSES.length);
  });

  it('collects not_started, unknown and paused into `other`', () => {
    expect([...BACKUP_STATUS_BUCKET_MEMBERS.other].sort()).toEqual(['not_started', 'paused', 'unknown']);
  });
});

describe('bucketForBackupStatus', () => {
  it('round-trips every status against its members list', () => {
    for (const bucket of BACKUP_STATUS_BUCKET_IDS) {
      for (const status of BACKUP_STATUS_BUCKET_MEMBERS[bucket]) {
        expect(bucketForBackupStatus(status), `${status} -> ${bucket}`).toBe(bucket);
      }
    }
  });

  it('is total over the enum and never returns undefined', () => {
    for (const status of EXTERNAL_BACKUP_STATUSES) {
      expect(BACKUP_STATUS_BUCKET_IDS).toContain(bucketForBackupStatus(status));
    }
  });

  it.each([
    ['failed', 'unsuccessful'],
    ['over_quota', 'unsuccessful'],
    ['no_selection', 'unsuccessful'],
    ['interrupted', 'unsuccessful'],
    ['completed', 'completed'],
    ['completed_with_errors', 'completed_with_errors'],
    ['in_progress', 'in_progress'],
    ['no_backups', 'no_backups'],
    ['not_started', 'other'],
    ['unknown', 'other'],
  ] as const)('maps %s to the %s bucket', (status, bucket) => {
    expect(bucketForBackupStatus(status)).toBe(bucket);
  });

  it('falls back to `other` for a label outside the enum instead of throwing', () => {
    // A future ALTER TYPE ... ADD VALUE reaches the read model before this file
    // is updated; a throw there would 500 the whole overview.
    expect(bucketForBackupStatus('brand_new_vendor_status' as ExternalBackupStatus)).toBe('other');
  });

  it('gives `overdue` no static members — no vendor status means "overdue" on its own', () => {
    expect(BACKUP_STATUS_BUCKET_MEMBERS.overdue).toEqual([]);
  });
});

describe('isOverdueBackup / bucketForBackupRow (#12025)', () => {
  it.each([
    ['over_48h', true],
    ['never', true],
    ['under_48h', false],
    ['under_24h', false],
  ] as const)('a completed last session with recency %s is overdue: %s', (recency, overdue) => {
    expect(isOverdueBackup({ status: 'completed', recency })).toBe(overdue);
    expect(bucketForBackupRow({ status: 'completed', recency })).toBe(overdue ? 'overdue' : 'completed');
  });

  it('never marks a non-completed status overdue — its own bucket already says it is not fine', () => {
    for (const status of EXTERNAL_BACKUP_STATUSES) {
      if (status === 'completed') continue;
      expect(isOverdueBackup({ status, recency: 'over_48h' }), status).toBe(false);
      expect(bucketForBackupRow({ status, recency: 'over_48h' })).toBe(bucketForBackupStatus(status));
    }
  });
});

describe('mapBackupJobStatus', () => {
  it.each([
    ['completed', 'completed'],
    ['partial', 'completed_with_errors'],
    ['completed_with_errors', 'completed_with_errors'],
    ['failed', 'failed'],
    ['running', 'in_progress'],
    ['pending', 'in_progress'],
    ['cancelled', 'interrupted'],
    [null, 'no_backups'],
  ] as const)('maps backup_jobs.status %s to %s', (jobStatus, expected) => {
    expect(mapBackupJobStatus(jobStatus)).toBe(expected);
  });

  it('maps partial to completed_with_errors, never to failed', () => {
    // RESTORABLE_BACKUP_JOB_STATUSES (apps/api/src/db/schema/backup.ts:82)
    // counts `partial` as a usable restore point; mapping it to `failed` would
    // contradict the SLA worker and make a device with a real snapshot read as
    // never backed up.
    expect(mapBackupJobStatus('partial')).toBe('completed_with_errors');
  });
});

describe('deriveBackupHealth — status-driven verdicts', () => {
  it.each(['failed', 'over_quota', 'no_selection', 'no_backups'] as const)(
    '%s is critical regardless of recency',
    (status) => {
      for (const lastSuccessAt of [null, ago(1), ago(30), ago(100)]) {
        expect(deriveBackupHealth({ status, lastSuccessAt, errorsCount: 0, now: NOW }).health)
          .toBe('critical');
      }
    },
  );

  it.each(['completed_with_errors', 'interrupted'] as const)(
    '%s is warning regardless of recency',
    (status) => {
      for (const lastSuccessAt of [null, ago(1), ago(30), ago(100)]) {
        expect(deriveBackupHealth({ status, lastSuccessAt, errorsCount: 0, now: NOW }).health)
          .toBe('warning');
      }
    },
  );

  it('unknown is unknown regardless of recency or errors', () => {
    for (const lastSuccessAt of [null, ago(1), ago(100)]) {
      expect(deriveBackupHealth({ status: 'unknown', lastSuccessAt, errorsCount: 7, now: NOW }).health)
        .toBe('unknown');
    }
  });

  it('in_progress with errorsCount > 0 is warning, not recency-driven', () => {
    // A run that is still going but already reporting faults (Cove F00 = 9)
    // must not read as healthy just because yesterday's run succeeded.
    expect(deriveBackupHealth({ status: 'in_progress', lastSuccessAt: ago(1), errorsCount: 3, now: NOW }).health)
      .toBe('warning');
    expect(deriveBackupHealth({ status: 'in_progress', lastSuccessAt: null, errorsCount: 3, now: NOW }).health)
      .toBe('warning');
  });

  it('errorsCount > 0 does NOT change the verdict for any other status', () => {
    expect(deriveBackupHealth({ status: 'completed', lastSuccessAt: ago(1), errorsCount: 9, now: NOW }).health)
      .toBe('healthy');
    expect(deriveBackupHealth({ status: 'failed', lastSuccessAt: ago(1), errorsCount: 0, now: NOW }).health)
      .toBe('critical');
  });
});

describe('deriveBackupHealth — a supervised first backup still running (#13546)', () => {
  it('in_progress, no faults, never succeeded, supervised: warning and NOT covered', () => {
    const r = deriveBackupHealth({ status: 'in_progress', lastSuccessAt: null, errorsCount: 0, runIsSupervised: true, now: NOW });
    expect(r).toEqual({ health: 'warning', recency: 'never', covered: false });
  });

  it('the same row WITHOUT supervision (a provider row, a queued job) stays critical', () => {
    // Nothing in Breeze bounds a vendor-reported run, and a queued first-party
    // job may wait for an offline device, so "nothing has failed" is not
    // established for either.
    expect(deriveBackupHealth({ status: 'in_progress', lastSuccessAt: null, errorsCount: 0, now: NOW }).health)
      .toBe('critical');
    expect(deriveBackupHealth({ status: 'in_progress', lastSuccessAt: null, errorsCount: 0, runIsSupervised: false, now: NOW }).health)
      .toBe('critical');
  });

  it('control: in_progress with faults stays warning, supervised or not', () => {
    for (const runIsSupervised of [true, false]) {
      for (const lastSuccessAt of [null, ago(1), ago(72)]) {
        expect(deriveBackupHealth({ status: 'in_progress', lastSuccessAt, errorsCount: 2, runIsSupervised, now: NOW }).health)
          .toBe('warning');
      }
    }
  });

  it('control: an in_progress device with an earlier success keeps recency grading when supervised', () => {
    expect(deriveBackupHealth({ status: 'in_progress', lastSuccessAt: ago(2), errorsCount: 0, runIsSupervised: true, now: NOW }))
      .toEqual({ health: 'healthy', recency: 'under_24h', covered: true });
    expect(deriveBackupHealth({ status: 'in_progress', lastSuccessAt: ago(30), errorsCount: 0, runIsSupervised: true, now: NOW }))
      .toEqual({ health: 'warning', recency: 'under_48h', covered: true });
    expect(deriveBackupHealth({ status: 'in_progress', lastSuccessAt: ago(72), errorsCount: 0, runIsSupervised: true, now: NOW }))
      .toEqual({ health: 'critical', recency: 'over_48h', covered: false });
  });

  it('control: every other status keeps its grade and coverage when the flag is set', () => {
    for (const status of EXTERNAL_BACKUP_STATUSES.filter((s) => s !== 'in_progress')) {
      for (const lastSuccessAt of [null, ago(2), ago(36), ago(72)]) {
        const without = deriveBackupHealth({ status, lastSuccessAt, errorsCount: 0, now: NOW });
        const withFlag = deriveBackupHealth({ status, lastSuccessAt, errorsCount: 0, runIsSupervised: true, now: NOW });
        expect(withFlag, `${status} @ ${lastSuccessAt}`).toEqual(without);
      }
    }
    // The two statuses closest to the new rule, pinned explicitly.
    expect(deriveBackupHealth({ status: 'failed', lastSuccessAt: null, errorsCount: 0, runIsSupervised: true, now: NOW }).health)
      .toBe('critical');
    expect(deriveBackupHealth({ status: 'not_started', lastSuccessAt: null, errorsCount: 0, runIsSupervised: true, now: NOW }).health)
      .toBe('critical');
  });
});

describe('isFirstBackupInProgress', () => {
  const row = { status: 'in_progress', recency: 'never', health: 'warning', errorsCount: 0 } as const;

  it('is true exactly for the row the #13546 rule graded', () => {
    expect(isFirstBackupInProgress(row)).toBe(true);
    const derived = deriveBackupHealth({ status: 'in_progress', lastSuccessAt: null, errorsCount: 0, runIsSupervised: true, now: NOW });
    expect(isFirstBackupInProgress({ ...derived, status: 'in_progress', errorsCount: 0 })).toBe(true);
  });

  it('is false for the neighbouring rows', () => {
    // Unsupervised: still critical, and must not be dressed up as progress.
    expect(isFirstBackupInProgress({ ...row, health: 'critical' })).toBe(false);
    // Faults: the warning is about the faults, not about being first.
    expect(isFirstBackupInProgress({ ...row, errorsCount: 3 })).toBe(false);
    // An earlier success exists: not a first backup.
    expect(isFirstBackupInProgress({ ...row, recency: 'over_48h' })).toBe(false);
    expect(isFirstBackupInProgress({ ...row, recency: 'under_48h' })).toBe(false);
    // Any other status.
    expect(isFirstBackupInProgress({ ...row, status: 'not_started' })).toBe(false);
    expect(isFirstBackupInProgress({ ...row, status: 'paused' })).toBe(false);
  });
});

describe('deriveBackupHealth — recency-driven verdicts', () => {
  const RECENCY_DRIVEN = ['completed', 'in_progress', 'not_started'] as const;

  it.each(RECENCY_DRIVEN)('%s: a success under 24h is healthy/under_24h/covered', (status) => {
    const r = deriveBackupHealth({ status, lastSuccessAt: ago(23), errorsCount: 0, now: NOW });
    expect(r).toEqual({ health: 'healthy', recency: 'under_24h', covered: true });
  });

  it.each(RECENCY_DRIVEN)('%s: a success between 24h and 48h is warning/under_48h/covered', (status) => {
    const r = deriveBackupHealth({ status, lastSuccessAt: ago(30), errorsCount: 0, now: NOW });
    expect(r).toEqual({ health: 'warning', recency: 'under_48h', covered: true });
  });

  it.each(RECENCY_DRIVEN)('%s: a success older than 48h is critical/over_48h/uncovered', (status) => {
    const r = deriveBackupHealth({ status, lastSuccessAt: ago(49), errorsCount: 0, now: NOW });
    expect(r).toEqual({ health: 'critical', recency: 'over_48h', covered: false });
  });

  it.each(RECENCY_DRIVEN)('%s: no success ever is critical/never/uncovered', (status) => {
    const r = deriveBackupHealth({ status, lastSuccessAt: null, errorsCount: 0, now: NOW });
    expect(r).toEqual({ health: 'critical', recency: 'never', covered: false });
  });

  it('boundaries are inclusive at exactly 24h and 48h', () => {
    expect(deriveBackupHealth({ status: 'completed', lastSuccessAt: ago(BACKUP_WARNING_AFTER_HOURS), errorsCount: 0, now: NOW }).recency)
      .toBe('under_48h');
    expect(deriveBackupHealth({ status: 'completed', lastSuccessAt: ago(BACKUP_CRITICAL_AFTER_HOURS), errorsCount: 0, now: NOW }).recency)
      .toBe('over_48h');
  });

  it('a future lastSuccessAt (vendor clock skew) is treated as under_24h, never negative', () => {
    const future = new Date(NOW.getTime() + 3_600_000).toISOString();
    expect(deriveBackupHealth({ status: 'completed', lastSuccessAt: future, errorsCount: 0, now: NOW }).recency)
      .toBe('under_24h');
  });

  it('accepts a Date as well as an ISO string, and ignores an unparseable one', () => {
    expect(deriveBackupHealth({ status: 'completed', lastSuccessAt: new Date(ago(2)), errorsCount: 0, now: NOW }).recency)
      .toBe('under_24h');
    expect(deriveBackupHealth({ status: 'completed', lastSuccessAt: 'not-a-date', errorsCount: 0, now: NOW }))
      .toEqual({ health: 'critical', recency: 'never', covered: false });
  });
});

describe('deriveBackupHealth — covered semantics (D4)', () => {
  it('covered is positive, fresh success evidence and is independent of health', () => {
    // The refined D4: a device whose last run FAILED but which has a 20-hour-old
    // restore point is covered AND critical. Coverage says "it has a backup";
    // health says "look at it". The posture report reads `covered`; the alert
    // center reads `health`.
    const r = deriveBackupHealth({ status: 'failed', lastSuccessAt: ago(20), errorsCount: 2, now: NOW });
    expect(r).toEqual({ health: 'critical', recency: 'under_24h', covered: true });
  });

  it('covered is true for exactly {under_24h, under_48h} across every status except paused', () => {
    for (const status of EXTERNAL_BACKUP_STATUSES.filter((s) => s !== 'paused')) {
      expect(deriveBackupHealth({ status, lastSuccessAt: ago(1), errorsCount: 0, now: NOW }).covered).toBe(true);
      expect(deriveBackupHealth({ status, lastSuccessAt: ago(40), errorsCount: 0, now: NOW }).covered).toBe(true);
      expect(deriveBackupHealth({ status, lastSuccessAt: ago(72), errorsCount: 0, now: NOW }).covered).toBe(false);
      expect(deriveBackupHealth({ status, lastSuccessAt: null, errorsCount: 0, now: NOW }).covered).toBe(false);
    }
    // A parked device is deliberately unprotected, so a fresh restore point
    // from before it was parked never counts as coverage.
    expect(deriveBackupHealth({ status: 'paused', lastSuccessAt: ago(1), errorsCount: 0, now: NOW }).covered).toBe(false);
  });

  it.each([1, 30, 60, null])('paused is warning and uncovered regardless of recency (lastSuccess %s h ago)', (hours) => {
    const r = deriveBackupHealth({ status: 'paused', lastSuccessAt: hours === null ? null : ago(hours), errorsCount: 0, now: NOW });
    expect(r.health).toBe('warning');
    expect(r.covered).toBe(false);
    expect(r.recency).toBe(hours === null ? 'never' : hours < 24 ? 'under_24h' : hours < 48 ? 'under_48h' : 'over_48h');
  });

  it('an unknown status with a fresh success is still covered but never healthy', () => {
    const r = deriveBackupHealth({ status: 'unknown', lastSuccessAt: ago(2), errorsCount: 0, now: NOW });
    expect(r).toEqual({ health: 'unknown', recency: 'under_24h', covered: true });
  });
});

describe('deriveBackupHealth — exhaustive status x recency matrix', () => {
  const RECENCIES = [
    ['under_24h', ago(2)],
    ['under_48h', ago(36)],
    ['over_48h', ago(72)],
    ['never', null],
  ] as const;

  it('produces the documented health for all 44 cells', () => {
    const CRITICAL_STATUSES = new Set(['failed', 'over_quota', 'no_selection', 'no_backups']);
    const WARNING_STATUSES = new Set(['completed_with_errors', 'interrupted']);
    const RECENCY_STATUSES = new Set(['completed', 'in_progress', 'not_started']);

    for (const status of EXTERNAL_BACKUP_STATUSES) {
      for (const [recency, lastSuccessAt] of RECENCIES) {
        const r = deriveBackupHealth({ status, lastSuccessAt, errorsCount: 0, now: NOW });
        expect(r.recency, `${status} @ ${recency}`).toBe(recency);
        const expected =
          CRITICAL_STATUSES.has(status) ? 'critical'
          : WARNING_STATUSES.has(status) ? 'warning'
          : status === 'unknown' ? 'unknown'
          : status === 'paused' ? 'warning'
          : RECENCY_STATUSES.has(status)
            ? (recency === 'under_24h' ? 'healthy' : recency === 'under_48h' ? 'warning' : 'critical')
            : (() => { throw new Error(`unclassified status ${status}`); })();
        expect(r.health, `${status} @ ${recency}`).toBe(expected);
        expect(r.covered, `${status} @ ${recency}`).toBe(
          status !== 'paused' && (recency === 'under_24h' || recency === 'under_48h'),
        );
      }
    }
  });
});

describe('saasWorkloadLabel', () => {
  it.each([
    ['m365_mail', 'Microsoft 365 mail'],
    ['m365_onedrive', 'Microsoft 365 OneDrive'],
    ['m365_sharepoint', 'Microsoft 365 SharePoint'],
    ['m365_teams', 'Microsoft 365 Teams'],
    ['gws_mail', 'Google Workspace mail'],
    ['gws_drive', 'Google Drive'],
    ['gws_shared_drive', 'Google shared drives'],
    ['future_workload', 'SaaS'],
    ['__proto__', 'SaaS'],
    ['constructor', 'SaaS'],
    [undefined, 'SaaS'],
  ])('labels %s as %s', (source, label) => {
    expect(saasWorkloadLabel(source)).toBe(label);
  });
});

describe('verifiedBootableState', () => {
  it('only Axcient supplies the evidence in phase 1', () => {
    expect(VERIFIED_BOOTABLE_PROVIDER_KEYS).toEqual(['axcient']);
  });

  it.each([
    [{ providerKey: 'axcient', verifiedBootable: true }, 'passed'],
    [{ providerKey: 'axcient', verifiedBootable: false }, 'failed'],
    [{ providerKey: 'axcient', verifiedBootable: null }, 'never_run'],
    [{ providerKey: 'cove', verifiedBootable: null }, 'not_applicable'],
    // A provider outside the list cannot read as passed even if a value appears.
    [{ providerKey: 'cove', verifiedBootable: true }, 'not_applicable'],
    [{ providerKey: 'dropsuite', verifiedBootable: false }, 'not_applicable'],
    [{ providerKey: null }, 'not_applicable'], // first-party row
    [{ providerKey: 'cove' }, 'not_applicable'], // field absent: old persisted report row
    // A report saved before W02 can already hold an Axcient row (W01 shipped the
    // adapter first). No field means nobody recorded a check, not "never run".
    [{ providerKey: 'axcient' }, 'not_applicable'],
  ] as const)('verifiedBootableState(%j) => %s', (row, expected) => {
    expect(verifiedBootableState(row)).toBe(expected);
  });
});

describe('seed checkpoint health', () => {
  it.each([
    ['pending', 'in_progress', 'critical'], ['running', 'in_progress', 'warning'],
    ['completed', 'completed', 'critical'], ['completed_with_errors', 'completed_with_errors', 'warning'],
    ['partial', 'completed_with_errors', 'warning'], ['failed', 'failed', 'critical'],
    ['cancelled', 'interrupted', 'warning'], [null, 'no_backups', 'critical'],
  ] as const)('preserves %s without a series or recent success', (job, expected, health) => {
    const status = mapBackupJobStatus(job);
    expect(status).toBe(expected);
    expect(deriveBackupHealth({ status, errorsCount: 0, lastSuccessAt: null, runIsSupervised: job === 'running' }))
      .toEqual({ health, covered: false, recency: 'never' });
  });

  it.each([
    ['pending', 'healthy'], ['running', 'healthy'], ['completed', 'healthy'],
    ['completed_with_errors', 'warning'], ['partial', 'warning'], ['failed', 'critical'],
    ['cancelled', 'warning'], [null, 'critical'],
  ] as const)('preserves %s with a recent success and no series', (job, health) => {
    const status = mapBackupJobStatus(job);
    expect(deriveBackupHealth({ status, errorsCount: 0, lastSuccessAt: ago(1), now: NOW, runIsSupervised: job === 'running' }))
      .toStrictEqual({ health, covered: true, recency: 'under_24h' });
  });

  it('only offers indexed, promoted checkpoint files for explicit selection', () => {
    const ready = { seedPromotedAt: ago(1), seedDroppedAt: null, fileIndexStatus: 'complete' };
    expect(checkpointRestoreRefusal(ready, 'selective')).toBeNull();
    expect(checkpointRestoreRefusal(ready, 'bare_metal')?.code).toBe('checkpoint_selective_only');
    expect(checkpointRestoreRefusal(ready, 'full')?.code).toBe('checkpoint_selective_only');
    expect(checkpointRestoreRefusal({ ...ready, seedPromotedAt: null }, 'selective')?.code).toBe('checkpoint_not_ready');
  });

  it('maps a checkpoint to progress', () => {
    expect(mapBackupJobStatus('checkpointed')).toBe('in_progress');
  });

  it.each([[false, false, 'warning'], [true, false, 'critical'], [false, true, 'critical']] as const)(
    'grades a seed stalled=%s overdue=%s independently of prior coverage', (stalled, overdue, health) => {
      const input = { status: 'in_progress' as const, errorsCount: 0, seed: { stalled, overdue }, now: NOW };
      expect(deriveBackupHealth({ ...input, lastSuccessAt: ago(1) })).toEqual({ health, recency: 'under_24h', covered: true });
      expect(deriveBackupHealth({ ...input, lastSuccessAt: null })).toEqual({ health, recency: 'never', covered: false });
      expect(isFirstBackupInProgress({ ...input, health: 'warning', recency: 'never' })).toBe(false);
    });
});

describe('large backup in parts (#14633)', () => {
  // A system image completed an hour ago: healthy without the rule.
  const judge = (parts: { stalled?: boolean; overdue?: boolean; age: number | null }[], status: ExternalBackupStatus = 'completed') =>
    deriveBackupHealth({
      status, lastSuccessAt: ago(1), errorsCount: 0, now: NOW,
      largeBackups: parts.map(({ stalled = false, overdue = false, age }) => ({
        stalled, overdue, lastCompleteAt: age === null ? null : ago(age),
      })),
    });

  it.each([
    ['recent, whatever the series does', { age: 47.9, stalled: true, overdue: true }, 'healthy'],
    ['old and progressing', { age: 48 }, 'warning'],
    ['old and stalled', { age: 48, stalled: true }, 'critical'],
    ['old and overdue', { age: 48, overdue: true }, 'critical'],
    ['never recorded', { age: null }, 'warning'],
  ] as const)('last complete backup %s', (_name, part, health) => {
    // Only the verdict moves. The restore point of the image still counts.
    expect(judge([part])).toEqual({ health, recency: 'under_24h', covered: true });
  });

  it('takes the worst of several selections and never improves a verdict', () => {
    expect(judge([{ age: 1 }, { age: 72 }, { age: 72, stalled: true }]).health).toBe('critical');
    expect(judge([{ age: 72 }], 'failed').health).toBe('critical');
    expect(judge([{ age: 1 }], 'completed_with_errors').health).toBe('warning');
    expect(judge([]).health).toBe('healthy');
  });
});
