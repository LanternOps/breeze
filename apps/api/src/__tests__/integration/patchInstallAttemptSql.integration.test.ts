/**
 * `latestInstallAttemptFailedSql` (feature #13852 W6a): "the latest install
 * attempt at this (device, patch) failed", in SQL, against real Postgres. The
 * Patches compliance page (`loadFailedInstallPairs`) and the device list's
 * `patch` projection both read it, so they agree by construction.
 *
 * One fixture, one outstanding (device, patch) pair per case; the set of pairs
 * the builder marks failed must equal the expected set, and so must
 * `loadFailedInstallPairs`.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/patchInstallAttemptSql.integration.test.ts
 */
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { deviceCommands, devicePatches, devices, patches, patchJobResults, patchJobs } from '../../db/schema';
import { withSystemDbAccessContext } from '../../db';
import { failedInstallAttemptPatchesSql, latestInstallAttemptFailedSql } from '../../services/patchInstallAttemptSql';
import { loadFailedInstallPairs } from '../../services/patchInstallFailures';
import { insertDevices, seedTwoPartners } from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const DAY = 24 * 3600_000;
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

async function seedPatch(): Promise<string> {
  const [row] = await getTestDb().insert(patches).values({
    source: 'microsoft',
    externalId: `microsoft:${randomUUID()}`,
    title: `KB-W6A-${randomUUID().slice(0, 8)}`,
    severity: 'important',
    osTypes: ['windows'],
  }).returning({ id: patches.id });
  return row!.id;
}

async function outstanding(orgId: string, deviceId: string, patchId: string, status: 'pending' | 'installed' = 'pending') {
  await getTestDb().insert(devicePatches).values({ deviceId, orgId, patchId, status, lastCheckedAt: new Date() });
}

async function jobAttempt(opts: {
  jobOrgId: string; deviceId: string; patchId: string;
  status: 'failed' | 'completed' | 'running' | 'pending';
  createdAt: Date; completedAt?: Date | null;
}) {
  const [job] = await getTestDb().insert(patchJobs)
    .values({ orgId: opts.jobOrgId, name: 'W6a job', status: 'running', devicesTotal: 1 })
    .returning({ id: patchJobs.id });
  await getTestDb().insert(patchJobResults).values({
    jobId: job!.id,
    deviceId: opts.deviceId,
    patchId: opts.patchId,
    status: opts.status,
    startedAt: opts.createdAt,
    completedAt: opts.completedAt === undefined
      ? (opts.status === 'running' || opts.status === 'pending' ? null : opts.createdAt)
      : opts.completedAt,
    createdAt: opts.createdAt,
  });
}

async function commandAttempt(opts: {
  deviceId: string; patchIds: string[];
  status: 'pending' | 'sent' | 'completed' | 'failed' | 'timeout' | 'cancelled';
  createdAt: Date; completedAt?: Date | null;
  /** The stored `result.stdout`: an object, a JSON string, plain text, or absent. */
  stdout?: unknown;
  submittedOrgId: string | null;
  deliverBy?: Date | null;
}) {
  const terminal = ['completed', 'failed', 'timeout'].includes(opts.status);
  await getTestDb().insert(deviceCommands).values({
    deviceId: opts.deviceId,
    type: 'install_patches',
    payload: { patchIds: opts.patchIds },
    status: opts.status,
    createdAt: opts.createdAt,
    completedAt: opts.completedAt === undefined ? (terminal ? opts.createdAt : null) : opts.completedAt,
    result: terminal ? { status: opts.status, ...(opts.stdout === undefined ? {} : { stdout: opts.stdout }) } : null,
    submittedOrgId: opts.submittedOrgId,
    deliverBy: opts.deliverBy ?? null,
  });
}

const summary = (results: unknown[]) => JSON.stringify({ results });

describe('latestInstallAttemptFailedSql', () => {
  runDb('marks exactly the pairs whose latest attempt failed, and loadFailedInstallPairs agrees', async () => {
    const f = await seedTwoPartners();
    const org = f.p1.orgA;
    const otherOrg = f.p1.orgB;
    const deviceIds = await insertDevices(Array.from({ length: 22 }, (_, i) => ({ orgId: org, siteId: f.p1.siteA1, hostname: `attempt-${i}` })));
    const pairs: Record<string, { deviceId: string; patchId: string }> = {};
    const cases = [
      'jobFailed',
      'jobFailedThenCommandSucceeded',
      'commandFailedThenJobRunning',
      'tieJobFailedCommandSucceeded',
      'tieJobSucceededCommandFailed',
      'entryStatusFailed',
      'entrySuccessFalse',
      'entryMatchedByPatchId',
      'objectStdout',
      'plainTextStdoutFailedCommand',
      'plainTextStdoutCompletedCommand',
      'timeout',
      'jobFailedThenCancelledCommand',
      'command91DaysOld',
      'noLongerOutstanding',
      'jobFromPreviousOrg',
      'legacyCommandNoProvenance',
      'erasedOrgCommand',
      'commandFromOtherOrg',
      'jobFailedThenCompletedCommandWithoutEntry',
      'commandFailedThenSent',
      'noAttempt',
    ] as const;
    for (const [i, name] of cases.entries()) {
      const patchId = await seedPatch();
      pairs[name] = { deviceId: deviceIds[i]!, patchId };
      await outstanding(org, deviceIds[i]!, patchId, name === 'noLongerOutstanding' ? 'installed' : 'pending');
    }
    const p = (name: (typeof cases)[number]) => pairs[name]!;
    const installed = (patchId: string, key: 'id' | 'patchId' = 'id') => ({ [key]: patchId, status: 'installed' });
    const failed = (patchId: string, key: 'id' | 'patchId' = 'id') => ({ [key]: patchId, status: 'failed', error: 'boom' });

    await jobAttempt({ jobOrgId: org, ...p('jobFailed'), status: 'failed', createdAt: minutesAgo(30) });

    await jobAttempt({ jobOrgId: org, ...p('jobFailedThenCommandSucceeded'), status: 'failed', createdAt: minutesAgo(60) });
    await commandAttempt({ deviceId: p('jobFailedThenCommandSucceeded').deviceId, patchIds: [p('jobFailedThenCommandSucceeded').patchId],
      status: 'completed', createdAt: minutesAgo(20), stdout: summary([installed(p('jobFailedThenCommandSucceeded').patchId)]), submittedOrgId: org });

    await commandAttempt({ deviceId: p('commandFailedThenJobRunning').deviceId, patchIds: [p('commandFailedThenJobRunning').patchId],
      status: 'failed', createdAt: minutesAgo(60), stdout: summary([failed(p('commandFailedThenJobRunning').patchId)]), submittedOrgId: org });
    await jobAttempt({ jobOrgId: org, ...p('commandFailedThenJobRunning'), status: 'running', createdAt: minutesAgo(5) });

    const tie = minutesAgo(15);
    await jobAttempt({ jobOrgId: org, ...p('tieJobFailedCommandSucceeded'), status: 'failed', createdAt: minutesAgo(40), completedAt: tie });
    await commandAttempt({ deviceId: p('tieJobFailedCommandSucceeded').deviceId, patchIds: [p('tieJobFailedCommandSucceeded').patchId],
      status: 'completed', createdAt: minutesAgo(30), completedAt: tie, stdout: summary([installed(p('tieJobFailedCommandSucceeded').patchId)]), submittedOrgId: org });
    await jobAttempt({ jobOrgId: org, ...p('tieJobSucceededCommandFailed'), status: 'completed', createdAt: minutesAgo(40), completedAt: tie });
    await commandAttempt({ deviceId: p('tieJobSucceededCommandFailed').deviceId, patchIds: [p('tieJobSucceededCommandFailed').patchId],
      status: 'failed', createdAt: minutesAgo(30), completedAt: tie, stdout: summary([failed(p('tieJobSucceededCommandFailed').patchId)]), submittedOrgId: org });

    // One command naming two patches: the entry for the other one must not decide this one.
    const unrelated = await seedPatch();
    await commandAttempt({ deviceId: p('entryStatusFailed').deviceId, patchIds: [p('entryStatusFailed').patchId, unrelated],
      status: 'completed', createdAt: minutesAgo(10), stdout: summary([installed(unrelated), failed(p('entryStatusFailed').patchId)]), submittedOrgId: org });
    await commandAttempt({ deviceId: p('entrySuccessFalse').deviceId, patchIds: [p('entrySuccessFalse').patchId],
      status: 'completed', createdAt: minutesAgo(10), stdout: summary([{ id: p('entrySuccessFalse').patchId, success: false }]), submittedOrgId: org });
    await commandAttempt({ deviceId: p('entryMatchedByPatchId').deviceId, patchIds: [p('entryMatchedByPatchId').patchId],
      status: 'completed', createdAt: minutesAgo(10), stdout: summary([failed(p('entryMatchedByPatchId').patchId, 'patchId')]), submittedOrgId: org });
    await commandAttempt({ deviceId: p('objectStdout').deviceId, patchIds: [p('objectStdout').patchId],
      status: 'completed', createdAt: minutesAgo(10), stdout: { results: [failed(p('objectStdout').patchId)] }, submittedOrgId: org });
    await commandAttempt({ deviceId: p('plainTextStdoutFailedCommand').deviceId, patchIds: [p('plainTextStdoutFailedCommand').patchId],
      status: 'failed', createdAt: minutesAgo(10), stdout: 'no update provider available', submittedOrgId: org });
    await commandAttempt({ deviceId: p('plainTextStdoutCompletedCommand').deviceId, patchIds: [p('plainTextStdoutCompletedCommand').patchId],
      status: 'completed', createdAt: minutesAgo(10), stdout: 'done', submittedOrgId: org });
    await commandAttempt({ deviceId: p('timeout').deviceId, patchIds: [p('timeout').patchId],
      status: 'timeout', createdAt: minutesAgo(10), submittedOrgId: org });

    await jobAttempt({ jobOrgId: org, ...p('jobFailedThenCancelledCommand'), status: 'failed', createdAt: minutesAgo(60) });
    await commandAttempt({ deviceId: p('jobFailedThenCancelledCommand').deviceId, patchIds: [p('jobFailedThenCancelledCommand').patchId],
      status: 'cancelled', createdAt: minutesAgo(5), completedAt: minutesAgo(5), submittedOrgId: org });

    await commandAttempt({ deviceId: p('command91DaysOld').deviceId, patchIds: [p('command91DaysOld').patchId],
      status: 'failed', createdAt: new Date(Date.now() - 91 * DAY), stdout: summary([failed(p('command91DaysOld').patchId)]), submittedOrgId: org });

    await jobAttempt({ jobOrgId: org, ...p('noLongerOutstanding'), status: 'failed', createdAt: minutesAgo(30) });

    // Stated changes: another organization's job, and a command whose
    // originating organization was erased (null provenance, deliver_by set).
    await jobAttempt({ jobOrgId: otherOrg, ...p('jobFromPreviousOrg'), status: 'failed', createdAt: minutesAgo(30) });
    await commandAttempt({ deviceId: p('legacyCommandNoProvenance').deviceId, patchIds: [p('legacyCommandNoProvenance').patchId],
      status: 'failed', createdAt: minutesAgo(10), stdout: summary([failed(p('legacyCommandNoProvenance').patchId)]), submittedOrgId: null });
    await commandAttempt({ deviceId: p('erasedOrgCommand').deviceId, patchIds: [p('erasedOrgCommand').patchId],
      status: 'failed', createdAt: minutesAgo(10), stdout: summary([failed(p('erasedOrgCommand').patchId)]), submittedOrgId: null,
      deliverBy: new Date(Date.now() + DAY) });
    await commandAttempt({ deviceId: p('commandFromOtherOrg').deviceId, patchIds: [p('commandFromOtherOrg').patchId],
      status: 'failed', createdAt: minutesAgo(10), stdout: summary([failed(p('commandFromOtherOrg').patchId)]), submittedOrgId: otherOrg });

    await jobAttempt({ jobOrgId: org, ...p('jobFailedThenCompletedCommandWithoutEntry'), status: 'failed', createdAt: minutesAgo(60) });
    await commandAttempt({ deviceId: p('jobFailedThenCompletedCommandWithoutEntry').deviceId, patchIds: [p('jobFailedThenCompletedCommandWithoutEntry').patchId],
      status: 'completed', createdAt: minutesAgo(10), stdout: summary([]), submittedOrgId: org });

    await commandAttempt({ deviceId: p('commandFailedThenSent').deviceId, patchIds: [p('commandFailedThenSent').patchId],
      status: 'failed', createdAt: minutesAgo(60), stdout: summary([failed(p('commandFailedThenSent').patchId)]), submittedOrgId: org });
    await commandAttempt({ deviceId: p('commandFailedThenSent').deviceId, patchIds: [p('commandFailedThenSent').patchId],
      status: 'sent', createdAt: minutesAgo(5), submittedOrgId: org });

    const expected = [
      'jobFailed',
      'tieJobFailedCommandSucceeded',
      'entryStatusFailed',
      'entrySuccessFalse',
      'entryMatchedByPatchId',
      'objectStdout',
      'plainTextStdoutFailedCommand',
      'timeout',
      'jobFailedThenCancelledCommand',
      'legacyCommandNoProvenance',
    ].sort();
    const nameOf = new Map(Object.entries(pairs).map(([name, pair]) => [`${pair.deviceId}:${pair.patchId}`, name]));
    const names = (rows: Array<{ deviceId: string; patchId: string }>) =>
      rows.map((r) => nameOf.get(`${r.deviceId}:${r.patchId}`) ?? `unknown ${r.deviceId}:${r.patchId}`).sort();

    const marked = await getTestDb()
      .select({ deviceId: devicePatches.deviceId, patchId: devicePatches.patchId })
      .from(devicePatches)
      .innerJoin(devices, eq(devices.id, devicePatches.deviceId))
      .where(and(
        inArray(devicePatches.deviceId, deviceIds),
        eq(devicePatches.status, 'pending'),
        latestInstallAttemptFailedSql(sql`${devicePatches.deviceId}`, sql`${devicePatches.patchId}`, sql`${devices.orgId}`),
      ));
    expect(names(marked)).toEqual(expected);

    // One read of each device's attempts lists the same pairs, with and without a limit on the patches.
    for (const counts of [() => sql`TRUE`, (patchId: SQL) => sql`(SELECT true FROM device_patches o
      WHERE o.device_id = ${devices.id} AND o.patch_id = ${patchId} AND o.status = 'pending' LIMIT 1)`]) {
      const listed = await getTestDb()
        .select({ deviceId: devicePatches.deviceId, patchId: devicePatches.patchId })
        .from(devicePatches)
        .innerJoin(devices, eq(devices.id, devicePatches.deviceId))
        .where(and(
          inArray(devicePatches.deviceId, deviceIds),
          eq(devicePatches.status, 'pending'),
          sql`${devicePatches.patchId} IN (SELECT failed.patch_id FROM ${failedInstallAttemptPatchesSql(sql`${devices.id}`, sql`${devices.orgId}`, counts)} failed)`,
        ));
      expect(names(listed)).toEqual(expected);
    }

    const loaded = await withSystemDbAccessContext(() => loadFailedInstallPairs(deviceIds));
    expect(names(loaded)).toEqual(expected);
  });
});
