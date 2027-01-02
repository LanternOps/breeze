/**
 * Loops over stored schedules against real Postgres, with values of another
 * type inside the stored JSON (a number where a text belongs, a list, an
 * object). A value with a documented default reads as it. A schedule that cannot
 * be evaluated is skipped and reported by kind and id.
 *
 * Mocked: BullMQ (queues record their adds, workers hand over their processor).
 * All rows are synthetic.
 */
import './setup';
import { processAtScanTime } from './scheduleClock';

import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { processors } = vi.hoisted(() => ({ processors: new Map<string, (job: unknown) => Promise<unknown>>() }));
vi.mock('bullmq', async (importOriginal) => ({
  ...(await importOriginal<typeof import('bullmq')>()),
  Queue: class {
    getJob = async () => undefined;
    getRepeatableJobs = async () => [];
    removeRepeatableByKey = async () => true;
    add = async (_name: string, _data: unknown, opts?: { jobId?: string }) => ({ id: opts?.jobId ?? randomUUID() });
    close = async () => undefined;
  },
  Worker: class {
    constructor(name: string, processor: (job: unknown) => Promise<unknown>) { processors.set(name, processor); }
    on() { return this; }
    close = async () => undefined;
  },
}));
vi.mock('../../services/redis', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/redis')>()),
  isRedisAvailable: () => true,
  getBullMQConnection: () => ({}),
}));

import { withSystemDbAccessContext } from '../../db';
import {
  backupConfigs,
  backupJobs,
  cisBaselines,
  configPolicyAssignments,
  configPolicyBackupSettings,
  configPolicyFeatureLinks,
  configurationPolicies,
  devices,
  networkBaselines,
  reports,
  sensitiveDataPolicies,
  sensitiveDataScans,
} from '../../db/schema';
import { __testOnly as backupWorker } from '../../jobs/backupWorker';
import { __testOnly as cisJobs } from '../../jobs/cisJobs';
import { initializeNetworkBaselineWorker, shutdownNetworkBaselineWorker } from '../../jobs/networkBaselineWorker';
import { findDueReports } from '../../jobs/reportScheduleWorker';
import { createSensitiveDataWorker } from '../../jobs/sensitiveDataJobs';
import { captureSystemSensitiveDataAuthority } from '../../services/sensitiveDataPolicyAuthority';
import { siteScopeFingerprint } from '../../services/siteScope';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const PAST = '2026-01-01T00:00:00.000Z';
const FUTURE = '2099-01-01T00:00:00.000Z';

let error: ReturnType<typeof vi.spyOn>;
beforeEach(() => { error = vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => error.mockRestore());
const reported = () => error.mock.calls.map(([line]: unknown[]) => String(line)).filter((line: string) => line.startsWith('[Schedules]'));

async function owner() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  return { partnerId: partner.id, orgId: org.id, siteId: site.id };
}

async function device(t: { orgId: string; siteId: string }) {
  const suffix = randomUUID().slice(0, 8);
  const [row] = await getTestDb().insert(devices).values({
    orgId: t.orgId, siteId: t.siteId, agentId: `agent-${suffix}`, hostname: `host-${suffix}`, osType: 'windows', osVersion: '11',
    architecture: 'x86_64', agentVersion: '0.0.0-test', status: 'online', agentTokenHash: `hash-${suffix}`, enrolledAt: new Date(),
  }).returning({ id: devices.id });
  return row!.id;
}

describe('scheduled reports', () => {
  runDb('a schedule value of another type is its default', async () => {
    const t = await owner();
    const user = await createUser({ partnerId: t.partnerId, orgId: t.orgId });
    const scope = { version: 1, kind: 'unrestricted', orgId: t.orgId } as const;
    const schedules = [
      { time: '09:00', day: 'monday' }, { time: '09:00', day: 1 }, { time: 900, day: ['monday'] }, 'weekly', { time: '09:00', day: 'wednesday' },
    ];
    const rows = await getTestDb().insert(reports).values(schedules.map((schedule, i) => ({
      orgId: t.orgId, name: `Report ${i}`, type: 'device_inventory' as const, config: { schedule }, schedule: 'weekly' as const, format: 'csv' as const,
      createdBy: user.id, createdAt: new Date('2026-06-01T00:00:00Z'),
      executionScopeVersion: 1, executionScopeKind: 'unrestricted' as const, executionScopeUserId: user.id,
      executionScopeFingerprint: siteScopeFingerprint(scope), executionScopeCapturedAt: new Date('2026-06-01T00:00:00Z'), executionScopePrincipalKind: 'user' as const,
    }))).returning({ id: reports.id });

    const due = await withSystemDbAccessContext(() => findDueReports(new Date('2026-07-01T08:00:00Z'))); // Wednesday, 08:00
    const keys = new Map(due.map((row) => [row.id, row.occurrenceKey]));
    expect(rows.map((row) => keys.get(row.id))).toEqual([202606290900, 202606290900, 202606290900, 202606290900, 202606240900]);
    expect(reported()).toEqual([]);
  });
});

describe('scheduled backups', () => {
  runDb('a link whose schedule cannot be read is skipped and named once; the due devices get their job', async () => {
    const db = getTestDb();
    const t = await owner();
    const [config] = await db.insert(backupConfigs).values({
      orgId: t.orgId, name: 'Local', type: 'file', provider: 'local', providerConfig: { path: '/backups' },
    }).returning({ id: backupConfigs.id });
    const link = async (schedule: unknown) => {
      const deviceId = await device(t);
      const [policy] = await db.insert(configurationPolicies).values({ orgId: t.orgId, name: `Backup ${randomUUID()}`, status: 'active' }).returning();
      const [row] = await db.insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'backup' }).returning();
      await db.insert(configPolicyBackupSettings).values({
        featureLinkId: row!.id, orgId: t.orgId, schedule, retention: {}, paths: ['/srv'], backupMode: 'file', targets: { paths: ['/srv'] }, destinationConfigId: config!.id,
      });
      await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level: 'device', targetId: deviceId, priority: 0 });
      return { linkId: row!.id, deviceId };
    };
    const schedule = { frequency: 'daily', time: '10:00', timezone: 'UTC' };
    const first = await link(schedule);
    const broken = [await link({ ...schedule, time: 1000 }), await link({ ...schedule, timezone: ['UTC'] }), await link({ ...schedule, windowStart: 9, windowEnd: 11 })];
    const second = await link({ ...schedule, runMissedBackupsOnConnect: 'yes', dayOfWeek: 'monday' });

    const tick = () => processAtScanTime(() => backupWorker.processCheckSchedules(), { scanAt: '2027-03-01T10:00:20.000Z' });
    await tick();
    await tick();

    const jobs = await db.select({ deviceId: backupJobs.deviceId }).from(backupJobs).where(eq(backupJobs.orgId, t.orgId));
    expect(jobs.map((job) => job.deviceId).sort()).toEqual([first.deviceId, second.deviceId].sort());
    expect(reported().map((line: string) => /backup_policy_link (\S+): /.exec(line)?.[1]).sort()).toEqual(broken.map(({ linkId }) => linkId).sort());
  });
});

describe('sensitive data policies', () => {
  runDb('a policy with a device id that is no id is skipped and named; the due one is scanned', async () => {
    const db = getTestDb();
    const t = await owner();
    const deviceId = await device(t);
    const rows = await db.insert(sensitiveDataPolicies).values([
      { type: 'interval', intervalMinutes: 60, deviceIds: [deviceId] },
      { type: 'interval', intervalMinutes: '60', deviceIds: ['laptop'] },
    ].map((schedule, i) => ({
      orgId: t.orgId, name: `Policy ${i}`, scope: {}, detectionClasses: ['credential'], schedule, isActive: true,
      ...captureSystemSensitiveDataAuthority({ orgId: t.orgId, partnerId: null }),
    }))).returning({ id: sensitiveDataPolicies.id });

    createSensitiveDataWorker();
    await processors.get('sensitive-data')!({ id: 'tick', name: 'schedule-policies', data: { type: 'schedule-policies', scanAt: PAST } });

    const scans = await db.select({ policyId: sensitiveDataScans.policyId }).from(sensitiveDataScans).where(eq(sensitiveDataScans.orgId, t.orgId));
    expect(scans).toEqual([{ policyId: rows[0]!.id }]);
    expect(reported()).toEqual([expect.stringContaining(`sensitive_data_policy ${rows[1]!.id}: `)]);
  });
});

/** [stored scan_schedule, due when the row is on by default, due when it is off by default] */
const SCAN_SCHEDULES: Array<[unknown, boolean, boolean]> = [
  [{ enabled: true, intervalHours: 24, nextScanAt: PAST }, true, true],
  [{ enabled: true, intervalHours: 24, nextScanAt: FUTURE }, false, false],
  [{ enabled: false, nextScanAt: PAST }, false, false],
  [{ enabled: true, nextScanAt: null }, true, true],
  [{ enabled: true, nextScanAt: 5 }, true, true],
  [{ enabled: true, nextScanAt: 'soon' }, true, true],
  [{ enabled: true, nextScanAt: { at: PAST } }, true, true],
  [{ enabled: 'true', intervalHours: 'often', nextScanAt: PAST }, true, true],
  [{ enabled: 'maybe', nextScanAt: PAST }, true, false],
  [{ enabled: ['yes'], nextScanAt: PAST }, true, false],
  [{ enabled: 'maybe', nextScanAt: FUTURE }, false, false],
  ['daily', true, false],
  [[], true, false],
];

describe('baseline scan schedules', () => {
  // The rows have no approver, so a due one is counted as such and not queued.
  runDb('CIS baselines: a value of another type reads as absent', async () => {
    const t = await owner();
    const rows = await getTestDb().insert(cisBaselines).values(SCAN_SCHEDULES.map(([scanSchedule], i) => ({
      orgId: t.orgId, name: `Baseline ${i}`, osType: 'windows' as const, benchmarkVersion: '3.0.0', level: 'l1' as const,
      customExclusions: [], scanSchedule: scanSchedule as never, isActive: true,
    }))).returning({ id: cisBaselines.id });
    expect(await withSystemDbAccessContext(() => cisJobs.processScheduleScans())).toEqual({
      enqueued: 0, reapprovalRequired: SCAN_SCHEDULES.filter(([, dueWhenOnByDefault]) => dueWhenOnByDefault).length,
    });
    await getTestDb().delete(cisBaselines).where(inArray(cisBaselines.id, rows.map((row) => row.id)));
  });

  runDb('network baselines: a value of another type reads as absent', async () => {
    const t = await owner();
    const rows = await getTestDb().insert(networkBaselines).values(SCAN_SCHEDULES.map(([scanSchedule], i) => ({
      orgId: t.orgId, siteId: t.siteId, subnet: `10.20.${i}.0/24`, knownDevices: [], scanSchedule: scanSchedule as never,
    }))).returning({ id: networkBaselines.id });
    await initializeNetworkBaselineWorker();
    expect(await processors.get('network-baseline')!({ id: 'tick', name: 'schedule-baseline-scans', data: { type: 'schedule-baseline-scans' } })).toEqual({
      enqueued: 0, blocked: SCAN_SCHEDULES.filter(([, , dueWhenOffByDefault]) => dueWhenOffByDefault).length,
    });
    await shutdownNetworkBaselineWorker();

    // The scan stored the next one: a later tick has nothing due.
    const after = await getTestDb().select({ scanSchedule: networkBaselines.scanSchedule }).from(networkBaselines)
      .where(eq(networkBaselines.id, rows[4]!.id));
    expect(Date.parse(after[0]!.scanSchedule!.nextScanAt!)).toBeGreaterThan(Date.now());
  });
});
