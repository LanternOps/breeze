/**
 * #13538: a scheduled occurrence that fires while the same selection's
 * previous job is still queued or running is skipped and recorded, instead of
 * being queued behind it on the device, where the write session minted at its
 * dispatch would spend its fixed deadline waiting. Against real Postgres: the
 * selection lock a manual request and a tick share, and the SQL scope of
 * "active", which unit-test mocks cannot see.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run -c vitest.integration.config.ts \
 *     src/__tests__/integration/backupScheduledSkipWhileActive.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import {
  backupConfigs,
  backupJobs,
  configPolicyFeatureLinks,
  backupSeedSeries,
  backupSnapshots,
  configurationPolicies,
  devices,
} from '../../db/schema';
import {
  createManualBackupJobIfIdle,
  createScheduledBackupJobIfAbsent,
  loadActiveBackupSelections,
} from '../../services/backupJobCreation';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const HOUR = 3_600_000;

const inSystemContext = <T>(fn: () => Promise<T>): Promise<T> =>
  runOutsideDbContext(() => withSystemDbAccessContext(fn));

/** A deferred: the caller decides when the held transaction may commit. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

type Seeded = { orgId: string; deviceId: string; configId: string; featureLinkId: string };

async function seedSelection(): Promise<Seeded> {
  const partner = await createPartner({ status: 'active' });
  const org = await createOrganization({ partnerId: partner.id, status: 'active' });
  const site = await createSite({ orgId: org.id });
  const suffix = randomUUID().slice(0, 8);
  const db = getTestDb();
  const [device] = await db.insert(devices).values({
    orgId: org.id,
    siteId: site.id,
    agentId: `agent-skip-${suffix}`,
    hostname: `host-skip-${suffix}`,
    osType: 'windows',
    osVersion: '11',
    architecture: 'x86_64',
    agentVersion: '0.0.0-test',
    status: 'online',
    agentTokenHash: `hash-${suffix}`,
    enrolledAt: new Date(),
  }).returning({ id: devices.id });
  const [config] = await db.insert(backupConfigs).values({
    orgId: org.id,
    name: `Local ${suffix}`,
    type: 'file',
    provider: 'local',
    providerConfig: { path: '/backups' },
  }).returning({ id: backupConfigs.id });
  const [policy] = await db.insert(configurationPolicies).values({
    orgId: org.id,
    name: `Policy ${suffix}`,
    status: 'active',
  }).returning({ id: configurationPolicies.id });
  const [link] = await db.insert(configPolicyFeatureLinks).values({
    configPolicyId: policy!.id,
    featureType: 'backup',
  }).returning({ id: configPolicyFeatureLinks.id });
  return { orgId: org.id, deviceId: device!.id, configId: config!.id, featureLinkId: link!.id };
}

async function seedJob(t: Seeded, values: Partial<typeof backupJobs.$inferInsert> = {}): Promise<string> {
  const [job] = await getTestDb().insert(backupJobs).values({
    orgId: t.orgId,
    configId: t.configId,
    deviceId: t.deviceId,
    featureLinkId: t.featureLinkId,
    status: 'running',
    type: 'manual',
    backupMode: 'file',
    modeTargets: { paths: ['C:\\Data'] },
    // An earlier occurrence's job: outside this occurrence's dedupe window.
    createdAt: new Date(Date.now() - 24 * HOUR),
    startedAt: new Date(Date.now() - 9 * HOUR),
    ...values,
  }).returning({ id: backupJobs.id });
  return job!.id;
}

const tick = (t: Seeded, occurrenceKey: string, createdAt = new Date()) =>
  createScheduledBackupJobIfAbsent({
    orgId: t.orgId,
    configId: t.configId,
    featureLinkId: t.featureLinkId,
    deviceId: t.deviceId,
    occurrenceKey,
    createdAt,
    dedupeWindowMinutes: 5,
    backupMode: 'file',
    modeTargets: { paths: ['C:\\Data'] },
    helperQueues: true,
  });

const manual = (t: Seeded) =>
  createManualBackupJobIfIdle({
    orgId: t.orgId,
    configId: t.configId,
    featureLinkId: t.featureLinkId,
    deviceId: t.deviceId,
    backupMode: 'file',
    modeTargets: { paths: ['C:\\Data'] },
    helperQueues: true,
  });

async function jobsOf(t: Seeded) {
  return getTestDb().select().from(backupJobs).where(and(eq(backupJobs.deviceId, t.deviceId), eq(backupJobs.orgId, t.orgId)));
}

describe('scheduled backup while the same selection is still active (#13538)', () => {
  it('skips the occurrence and records why, once per occurrence', async () => {
    const t = await seedSelection();
    const running = await seedJob(t);

    const first = await inSystemContext(() => tick(t, 'occ-1'));
    expect(first?.created).toBe(false);
    expect(first?.skippedFor?.id).toBe(running);
    expect(first?.job.status).toBe('cancelled');
    expect(first?.job.type).toBe('scheduled');
    expect(first?.job.completedAt).toBeInstanceOf(Date);
    expect(first?.job.errorLog).toMatch(/^Skipped: the previous backup of this selection was still running \(started /);

    // A later tick inside the same occurrence's window finds the skip row.
    const again = await inSystemContext(() => tick(t, 'occ-1'));
    expect(again).toEqual({ job: expect.objectContaining({ id: first!.job.id }), created: false });

    const rows = await jobsOf(t);
    expect(rows.map((r) => r.status).sort()).toEqual(['cancelled', 'running']);
  });

  it('skips while the previous job is still queued on the device', async () => {
    const t = await seedSelection();
    const queuedJob = await seedJob(t, { status: 'pending', startedAt: null, lastKeepaliveAt: new Date(), type: 'scheduled' });

    const result = await inSystemContext(() => tick(t, 'occ-1'));

    expect(result?.skippedFor?.id).toBe(queuedJob);
    expect(result?.job.errorLog).toMatch(/^Skipped: the previous backup of this selection was still queued/);
  });

  it('creates the job when the previous one has ended', async () => {
    const t = await seedSelection();
    await seedJob(t, { status: 'failed', completedAt: new Date() });

    const result = await inSystemContext(() => tick(t, 'occ-1'));

    expect(result?.created).toBe(true);
    expect(result?.job.status).toBe('pending');
  });

  it('is not held back by a catch-up still waiting for its device', async () => {
    const t = await seedSelection();
    await seedJob(t, { status: 'pending', startedAt: null, type: 'scheduled', catchUpUntil: new Date(Date.now() + HOUR) });

    const result = await inSystemContext(() => tick(t, 'occ-1'));

    expect(result?.created).toBe(true);
  });

  it('is not held back by another selection of the same device', async () => {
    const t = await seedSelection();
    await seedJob(t, { backupMode: 'system_image', modeTargets: {} });

    const result = await inSystemContext(() => tick(t, 'occ-1'));

    expect(result?.created).toBe(true);
  });

  it('on an older helper (no device queue), any active job of the same device and mode holds the tick back', async () => {
    const t = await seedSelection();
    // Another policy link of the same mode: separate selections on a queue-capable helper.
    const [policy] = await getTestDb().insert(configurationPolicies).values({
      orgId: t.orgId, name: `Other ${randomUUID().slice(0, 8)}`, status: 'active',
    }).returning({ id: configurationPolicies.id });
    const [otherLink] = await getTestDb().insert(configPolicyFeatureLinks).values({
      configPolicyId: policy!.id, featureType: 'backup',
    }).returning({ id: configPolicyFeatureLinks.id });
    const running = await seedJob(t, { featureLinkId: otherLink!.id });

    const queueCapable = await inSystemContext(() => tick(t, 'occ-1'));
    expect(queueCapable?.created).toBe(true);

    // Same occurrence again, as the older helper would see it.
    await getTestDb().delete(backupJobs).where(eq(backupJobs.id, queueCapable!.job.id));
    const legacy = await inSystemContext(() => createScheduledBackupJobIfAbsent({
      orgId: t.orgId, configId: t.configId, featureLinkId: t.featureLinkId, deviceId: t.deviceId,
      occurrenceKey: 'occ-1', createdAt: new Date(), dedupeWindowMinutes: 5,
      backupMode: 'file', modeTargets: { paths: ['C:\\Data'] }, helperQueues: false,
    }));
    expect(legacy?.created).toBe(false);
    expect(legacy?.skippedFor?.id).toBe(running);
  });

  it('a tick that meets a manual request mid-creation defers, then records the skip', async () => {
    const t = await seedSelection();
    const hold = gate();
    let manualJobId: string | undefined;
    const manualTx = inSystemContext(async () => {
      const result = await manual(t);
      manualJobId = result?.job.id;
      // Keep the transaction, and with it the selection lock, open.
      await hold.opened;
      return result;
    });
    // Wait until the manual transaction holds the lock and has inserted.
    for (let i = 0; i < 200 && !manualJobId; i++) await new Promise((r) => setTimeout(r, 10));
    expect(manualJobId).toBeDefined();

    let contended: Awaited<ReturnType<typeof tick>> | undefined;
    try {
      contended = await inSystemContext(() => tick(t, 'occ-1'));
    } finally {
      hold.open();
    }
    expect(contended).toBeNull();
    expect((await manualTx)?.created).toBe(true);

    const next = await inSystemContext(() => tick(t, 'occ-1'));
    expect(next?.skippedFor?.id).toBe(manualJobId);
    const active = (await jobsOf(t)).filter((r) => r.status === 'pending' || r.status === 'running');
    expect(active.map((r) => r.id)).toEqual([manualJobId]);
  });

  it('a manual request that meets a tick mid-creation waits, then reuses the scheduled job', async () => {
    const t = await seedSelection();
    const hold = gate();
    let scheduledJobId: string | undefined;
    const tickTx = inSystemContext(async () => {
      const result = await tick(t, 'occ-1');
      scheduledJobId = result?.job.id;
      await hold.opened;
      return result;
    });
    for (let i = 0; i < 200 && !scheduledJobId; i++) await new Promise((r) => setTimeout(r, 10));
    expect(scheduledJobId).toBeDefined();

    let manualSettled = false;
    let manualTx: Promise<Awaited<ReturnType<typeof manual>>>;
    try {
      manualTx = inSystemContext(() => manual(t)).finally(() => { manualSettled = true; });
      await new Promise((r) => setTimeout(r, 300));
    } finally {
      hold.open();
    }
    // It was blocked on the selection lock the tick held.
    expect(manualSettled).toBe(false);
    expect((await tickTx)?.created).toBe(true);
    const manualResult = await manualTx;
    expect(manualResult?.created).toBe(false);
    expect(manualResult?.job.id).toBe(scheduledJobId);
  });

  it('two concurrent ticks of one occurrence create one job', async () => {
    const t = await seedSelection();

    const [a, b] = await Promise.all([
      inSystemContext(() => tick(t, 'occ-1')),
      inSystemContext(() => tick(t, 'occ-1')),
    ]);

    expect([a?.created, b?.created].sort()).toEqual([false, true]);
    expect(a?.job.id).toBe(b?.job.id);
    expect((await jobsOf(t))).toHaveLength(1);
  });
});

describe('the preview of a manual run decides as the run does', () => {
  afterEach(() => vi.unstubAllEnvs());

  /** What the preview says, and whether the run then finds the selection active. */
  const compare = async (t: Seeded, helperQueues: boolean) => {
    const selection = { deviceId: t.deviceId, configId: t.configId, featureLinkId: t.featureLinkId, backupMode: 'file' as const };
    const previewed = await inSystemContext(async () => (await loadActiveBackupSelections(t.orgId))(selection, helperQueues));
    const run = await inSystemContext(() => createManualBackupJobIfIdle({ ...selection, orgId: t.orgId, modeTargets: {}, helperQueues }));
    expect(previewed).toBe(run?.created === false);
    return previewed ? 'active' : 'starts';
  };

  it('for another kind, a job that waits for its device, and a first backup in parts', async () => {
    const running = await seedSelection();
    await seedJob(running);
    expect(await compare(running, true)).toBe('active');

    const otherKind = await seedSelection();
    await seedJob(otherKind, { backupMode: 'mssql' });
    expect(await compare(otherKind, true)).toBe('starts');

    const waiting = { status: 'pending', type: 'scheduled', startedAt: null, catchUpUntil: new Date(Date.now() + HOUR) } as const;
    const oldHelper = await seedSelection();
    await seedJob(oldHelper, waiting);
    expect(await compare(oldHelper, false)).toBe('active');
    const newHelper = await seedSelection();
    await seedJob(newHelper, waiting);
    expect(await compare(newHelper, true)).toBe('starts');

    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
    const inParts = await seedSelection();
    await seedJob(inParts, waiting);
    const db = getTestDb();
    await db.update(devices).set({ backupSeedProtocolVersion: 1 }).where(eq(devices.id, inParts.deviceId));
    await db.insert(backupSeedSeries).values({
      orgId: inParts.orgId, deviceId: inParts.deviceId, configId: inParts.configId, featureLinkId: inParts.featureLinkId,
      backupMode: 'file', storageIdentity: 's', layoutFingerprint: 'l', filterFingerprint: 'f', phase: 'inventorying',
    });
    expect(await compare(inParts, true)).toBe('active');
    await db.update(devices).set({ backupSeedProtocolVersion: 2 }).where(eq(devices.id, inParts.deviceId));
    expect(await compare(inParts, true)).toBe('active');
  });

  // A later backup in parts that cannot go on lets an ordinary backup start.
  it.each([
    ['goes on', {}, 2, 'active', 'on'],
    ['is paused', { hold: 'paused', holdReason: 'operator' }, 2, 'starts', 'on'],
    ['failed three times', { reconcileAttempts: 3 }, 2, 'starts', 'on'],
    ['needs a newer helper', {}, 1, 'starts', 'on'],
    ['is switched off', {}, 2, 'starts', 'off'],
  ] as const)('for a waiting job while a later backup in parts %s', async (_name, state, version, expected, later) => {
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING_LATER', later);
    const t = await seedSelection();
    const db = getTestDb();
    const [done] = await db.insert(backupJobs).values({
      orgId: t.orgId, deviceId: t.deviceId, configId: t.configId, featureLinkId: t.featureLinkId,
      backupMode: 'file', status: 'completed', type: 'scheduled', completedAt: new Date(),
    }).returning({ id: backupJobs.id });
    const [base] = await db.insert(backupSnapshots).values({
      orgId: t.orgId, deviceId: t.deviceId, configId: t.configId, jobId: done!.id, snapshotId: `base-${randomUUID()}`,
    }).returning({ id: backupSnapshots.id });
    await db.update(devices).set({ backupSeedProtocolVersion: version }).where(eq(devices.id, t.deviceId));
    await db.insert(backupSeedSeries).values({
      orgId: t.orgId, deviceId: t.deviceId, configId: t.configId, featureLinkId: t.featureLinkId,
      backupMode: 'file', storageIdentity: 's', layoutFingerprint: 'l', filterFingerprint: 'f',
      phase: 'reconciling', baseSnapshotDbId: base!.id, ...state,
    });
    await seedJob(t, { status: 'pending', type: 'scheduled', startedAt: null, catchUpUntil: new Date(Date.now() + HOUR) });
    expect(await compare(t, true)).toBe(expected);
  });
});
