/**
 * What every reader of backup state says about a device whose large backup is
 * saved in parts (#14633): the last backup date of each reader, and the
 * verdict of the list, summary, coverage, dashboard, portal and history.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../middleware/orgReadOrOwnOrgRead', async original => ({
  ...await original<object>(),
  requireOrgReadOrOwnOrgRead: () => async (_c: unknown, next: () => Promise<void>) => next(),
}));

import { withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  backupConfigs, backupJobs, backupSeedSeries, backupSlaConfigs, backupSnapshots, configPolicyAssignments,
  configPolicyBackupSettings, configPolicyFeatureLinks, configurationPolicies, devices,
} from '../../db/schema';
import { latestSuccess } from '../../jobs/backupSlaWorker';
import { dashboardRoutes } from '../../routes/backup/dashboard';
import { getLatestCompletedBackup } from '../../routes/backup/readinessCalculator';
import { registerBackupTools } from '../../services/aiToolsBackup';
import { backupContinuityHandler } from '../../services/alertConditions/handlers/backupContinuity';
import { getFirstPartyCoverageForDevices, getLargeBackupAttention, listBackupHealthRows, summarizeBackupHealth } from '../../services/backupHealthReadModel';
import { backupDevicesPage } from '../../services/portal/backupReadModel';
import { enrichedDevicesForOrg } from '../../services/portal/deviceReadModel';
import { orgContext, seedWriteDevice, seedWriteTenant, WRITE_DESTINATION, WRITE_IDENTITY } from './backupWriteFixtures';
import { getTestDb } from './setup';

const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
const hoursSince = (value: unknown) => (value ? Math.round((Date.now() - +new Date(value as string)) / HOUR) : null);

type Selection = { orgId: string; deviceId: string; configId: string; linkId: string; seriesId: string | null };
type World = Selection & { base: { jobId: string; id: string; snapshotId: string } };
type Run = {
  hours: number; status?: typeof backupJobs.$inferInsert['status']; mode?: 'file' | 'system_image';
  part?: number; coverage?: 'seed_checkpoint' | 'selection_complete'; base?: string; link?: string | null;
  promoted?: boolean; dropped?: boolean; integrity?: string; destination?: string;
};

/** A device whose file backup completed ten days ago, with its policy. */
async function world(): Promise<World> {
  const { orgId, deviceId, configId } = await seedWriteTenant();
  const db = getTestDb();
  await db.delete(backupJobs).where(eq(backupJobs.deviceId, deviceId));
  const [policy] = await db.insert(configurationPolicies).values({ orgId, name: randomUUID(), status: 'active' }).returning();
  const [link] = await db.insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'backup' }).returning();
  await db.insert(configPolicyBackupSettings).values({ orgId, featureLinkId: link!.id, destinationConfigId: configId, backupMode: 'file' });
  await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level: 'device', targetId: deviceId });
  const w: Selection = { orgId, deviceId, configId, linkId: link!.id, seriesId: null };
  return { ...w, base: await run(w, { hours: 240 }) };
}

async function run(w: Selection, o: Run) {
  const status = o.status ?? 'completed';
  const snapshotId = randomUUID();
  const seed = o.part === undefined ? {} : { seedSeriesId: w.seriesId, seedOrdinal: o.part };
  const key = { orgId: w.orgId, deviceId: w.deviceId, configId: w.configId, storageIdentity: o.destination ?? WRITE_IDENTITY };
  const [job] = await getTestDb().insert(backupJobs).values({
    ...key, ...seed, featureLinkId: o.link === undefined ? w.linkId : o.link, backupMode: o.mode ?? 'file', type: 'scheduled', status,
    ...(seed.seedOrdinal ? { seedSliceKind: 'reconcile' } : {}), snapshotId, baseSnapshotId: o.base ?? null,
    createdAt: ago(o.hours + 0.2), startedAt: ago(o.hours + 0.1), completedAt: ago(o.hours),
    ...(status === 'failed' ? { errorLog: 'timeout' } : {}),
  }).returning();
  if (status === 'failed' && !o.dropped) return { jobId: job!.id, id: '', snapshotId };
  const [snapshot] = await getTestDb().insert(backupSnapshots).values({
    ...key, ...seed, jobId: job!.id, snapshotId, timestamp: ago(o.hours + 0.1), integrityStatus: o.integrity ?? 'attested',
    coverageKind: o.coverage ?? null, seedPromotedAt: o.promoted ? ago(o.hours) : null, seedDroppedAt: o.dropped ? new Date() : null,
  } as typeof backupSnapshots.$inferInsert).returning();
  return { jobId: job!.id, id: snapshot!.id, snapshotId };
}

/** Opens a later series over the ten-day-old backup, with its first part saved. */
async function openSeries(w: World, o: Partial<typeof backupSeedSeries.$inferInsert> = {}) {
  const [series] = await getTestDb().insert(backupSeedSeries).values({
    orgId: w.orgId, deviceId: w.deviceId, configId: w.configId, featureLinkId: w.linkId, backupMode: 'file',
    storageIdentity: WRITE_IDENTITY, phase: 'reconciling', epoch: 1, nextOrdinal: 2, layoutFingerprint: 'a'.repeat(64),
    filterFingerprint: 'b'.repeat(64), openedAt: ago(216), lastAdvanceAt: ago(30), baseSnapshotDbId: w.base.id, ...o,
  }).returning();
  w.seriesId = series!.id;
  const part = await run(w, { hours: 216, status: 'checkpointed', part: 1, coverage: 'seed_checkpoint', promoted: true, base: w.base.snapshotId });
  await getTestDb().update(backupSeedSeries).set({ baseSnapshotDbId: part.id }).where(eq(backupSeedSeries.id, series!.id));
}

const tools = new Map<string, { handler: (input: unknown, auth: unknown) => Promise<string> }>();
registerBackupTools(tools as never);

async function readers({ orgId, deviceId }: World) {
  const asOrg = <T,>(read: () => Promise<T>) => withDbAccessContext(orgContext(orgId), read);
  const auth = {
    scope: 'organization', orgId, accessibleOrgIds: [orgId], canAccessOrg: (id: string) => id === orgId,
    orgCondition: (column: never) => eq(column, orgId), user: { id: randomUUID() },
  };
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('auth' as never, auth as never); await next(); });
  app.route('/', dashboardRoutes);
  const get = async (path: string) => {
    const response = await asOrg(async () => app.request(path));
    expect(response.status).toBe(200);
    return (await response.json() as { data: any }).data;
  };
  const page = { page: 1, limit: 5, timezone: 'UTC' };
  const { rows: [row] } = await asOrg(() => listBackupHealthRows({ orgIds: [orgId] }, { page: { limit: 5 } }));
  const summary = await asOrg(() => summarizeBackupHealth({ orgIds: [orgId] }));
  const coverage = (await asOrg(() => getFirstPartyCoverageForDevices(orgId, [deviceId]))).get(deviceId)!;
  const portal = (await asOrg(() => backupDevicesPage(orgId, { ...page, now: new Date() }))).data[0]!;
  const portalDevice = (await asOrg(() => enrichedDevicesForOrg(orgId, page))).data[0]!;
  const dashboard = await get('/dashboard');
  const status = await get(`/status/${deviceId}`);
  const alert = await asOrg(() => backupContinuityHandler.evaluate(
    { type: 'backup_continuity', check: 'no_successful_backup', maxAgeHours: 24 } as never, deviceId));
  const ai = JSON.parse(await asOrg(() => tools.get('get_backup_status')!.handler({ deviceId }, auth)));
  return {
    row: row!, summary, coverage, portal, dashboard, status, ai, portalDevice, alert,
    slaDate: (await withSystemDbAccessContext(() => latestSuccess(orgId, deviceId)))?.completedAt,
    readinessDate: (await getLatestCompletedBackup(orgId, deviceId))?.completedAt,
  };
}

/** The last backup date of every reader, in hours, by reader. */
function dates(r: Awaited<ReturnType<typeof readers>>) {
  return {
    list: hoursSince(r.row.lastSuccessAt), coverage: hoursSince(r.coverage.lastSuccessAt),
    portalBackupPage: hoursSince(r.portal.lastRestorePointAt), portalDevicePage: hoursSince(r.portalDevice.lastBackupAt),
    statusPage: hoursSince(r.status.lastSuccessAt), aiTool: hoursSince(r.ai.lastSuccessfulBackup),
    sla: hoursSince(r.slaDate), readiness: hoursSince(r.readinessDate), alert: r.alert.actualValue,
  };
}
const everyReader = (hours: number) => ({
  list: hours, coverage: hours, portalBackupPage: hours, portalDevicePage: hours, statusPage: hours,
  aiTool: hours, sla: hours, readiness: hours, alert: hours,
});

describe('the last backup date', () => {
  it.each([
    ['waits for its check', { integrity: 'pending' }, 240],
    ['is promoted', { promoted: true }, 2],
    ['was dropped', { status: 'failed', dropped: true, integrity: 'attestation_failed' }, 240],
  ] as const)('is the same for every reader when the final part %s', async (_name, final, hours) => {
    const w = await world();
    await openSeries(w);
    await run(w, { hours: 3, status: 'failed' });
    await run(w, { hours: 2, part: 2, coverage: 'selection_complete', ...final });
    const r = await readers(w);
    expect(dates(r)).toEqual(everyReader(hours));
    // A waiting part does not hide the failed run before it either.
    expect(r.dashboard.attentionItems.map((item: { id: string }) => item.id))
      .toEqual(hours === 2 ? [] : [`backup-failing-${w.deviceId}`]);
  });

  it('counts the waiting final part of a first backup, as before', async () => {
    const w = await world();
    await getTestDb().delete(backupJobs).where(eq(backupJobs.id, w.base.jobId));
    const [series] = await getTestDb().insert(backupSeedSeries).values({
      orgId: w.orgId, deviceId: w.deviceId, configId: w.configId, featureLinkId: w.linkId, backupMode: 'file',
      storageIdentity: WRITE_IDENTITY, phase: 'reconciling', epoch: 1, nextOrdinal: 2, layoutFingerprint: 'a', filterFingerprint: 'b',
    }).returning();
    w.seriesId = series!.id;
    await run(w, { hours: 50, status: 'checkpointed', part: 1, coverage: 'seed_checkpoint', promoted: true });
    await run(w, { hours: 2, part: 2, coverage: 'selection_complete', integrity: 'pending' });
    const r = await readers(w);
    expect(dates(r)).toEqual(everyReader(2));
    expect(r.row).toMatchObject({ seed: { phase: 'reconciling' }, health: 'warning' });
    expect(r.row.largeBackupInParts).toBeUndefined();
  });
});

describe('the verdict of a large backup in parts', () => {
  const nights = [9, 8, 7, 6, 5, 4, 3, 2, 1, 0].map(n => n * 24);
  const nightly = async (w: World, o: Omit<Run, 'hours'>, at = 2) => {
    for (const hours of nights) await run(w, { ...o, hours: hours + at });
  };
  const image = (w: World, at = 1) => nightly(w, { mode: 'system_image' }, at);
  const parts = async (w: World) => {
    let part = 2;
    for (const hours of nights.slice(1)) await run(w, { hours: hours + 2, status: 'checkpointed', part: part++, coverage: 'seed_checkpoint', promoted: true });
  };
  const stalled = { hold: 'stalled', holdReason: 'not_converging', stalledSince: ago(72) };

  /** Every surface gives the same verdict, and no green day contradicts it. */
  async function expectVerdict(w: World, health: 'healthy' | 'warning' | 'critical', says: 'parts' | 'stalled') {
    const r = await readers(w);
    expect(r.row).toMatchObject({ health, largeBackupInParts: true });
    expect(r.row.largeBackupStalled).toBe(says === 'stalled' ? true : undefined);
    expect(r.coverage.health).toBe(health);
    expect(r.portal.health).toBe(health);
    expect(r.summary.byHealth).toEqual({ healthy: 0, warning: 0, critical: 0, unknown: 0, [health]: 1 });
    expect(r.dashboard.attentionError).toBe(false);
    expect(r.dashboard.attentionItems.map((item: { severity: string }) => item.severity)).toEqual(health === 'healthy' ? [] : [health]);
    const lastDay = r.row.history28d.filter(day => day.status !== null).at(-1)?.status;
    return { ...r, lastDay };
  }

  it('is a warning while slices fail every night beside a system image', async () => {
    const w = await world();
    await openSeries(w);
    await nightly(w, { status: 'failed', part: 2 });
    await image(w);
    const r = await expectVerdict(w, 'warning', 'parts');
    // The date keeps its one meaning.
    expect(dates(r)).toEqual(everyReader(1));
    expect(r.dashboard.attentionItems[0]).toMatchObject({ kind: 'large_backup_in_parts', stalled: false });
  });

  it('keeps the failed run in the attention list and gives it the severity of the row', async () => {
    const w = await world();
    await openSeries(w, stalled);
    await image(w, 3);
    await run(w, { hours: 2, status: 'failed' });
    const r = await expectVerdict(w, 'critical', 'stalled');
    expect(r.dashboard.attentionItems[0].title).toContain('latest backup failed');
  });

  it('is a warning while a part is saved every night beside a system image', async () => {
    const w = await world();
    await openSeries(w);
    await parts(w);
    await image(w);
    expect((await expectVerdict(w, 'warning', 'parts')).lastDay).toBe('in_progress');
  });

  it('is critical once the series is overdue by the settings of the organization', async () => {
    const w = await world();
    await openSeries(w);
    await parts(w);
    await image(w);
    const [sla] = await getTestDb().insert(backupSlaConfigs).values({
      orgId: w.orgId, name: 'SLA', targetDevices: [w.deviceId], rpoTargetMinutes: 60, rtoTargetMinutes: 60, seedOverdueGraceDays: 9,
    }).returning();
    await expectVerdict(w, 'critical', 'parts');
    await getTestDb().update(backupSlaConfigs).set({ seedOverdueGraceDays: 10 }).where(eq(backupSlaConfigs.id, sla!.id));
    await expectVerdict(w, 'warning', 'parts');
    await getTestDb().delete(backupSlaConfigs).where(eq(backupSlaConfigs.id, sla!.id));
    await getTestDb().update(backupSeedSeries).set({ openedAt: ago(31 * 24) }).where(eq(backupSeedSeries.id, w.seriesId!));
    await expectVerdict(w, 'critical', 'parts');
  });

  it('is critical when the series stalled beside a system image', async () => {
    const w = await world();
    await openSeries(w, stalled);
    await image(w);
    const r = await expectVerdict(w, 'critical', 'stalled');
    expect(r.lastDay).toBe('interrupted');
    expect(r.dashboard.attentionItems[0]).toMatchObject({ kind: 'large_backup_in_parts', stalled: true });
  });

  it('is a warning when the series is paused and the ordinary runs fail', async () => {
    const w = await world();
    await openSeries(w, { hold: 'paused', holdReason: 'operator' });
    await nightly(w, { status: 'failed' });
    await image(w);
    await expectVerdict(w, 'warning', 'parts');
  });

  it('stays healthy with an ordinary backup every night, without proof, beside a stalled series', async () => {
    const w = await world();
    await openSeries(w, stalled);
    await nightly(w, { integrity: 'unattested' });
    expect((await expectVerdict(w, 'healthy', 'stalled')).lastDay).toBe('completed');
    // The new destination of the same selection counts as well.
    await getTestDb().update(backupJobs).set({ storageIdentity: 's3::moved' }).where(eq(backupJobs.status, 'completed'));
    await expectVerdict(w, 'healthy', 'stalled');
  });

  it('does not take the backup of another policy or a waiting final part for a backup of the selection', async () => {
    const w = await world();
    await openSeries(w, stalled);
    await run(w, { hours: 3, link: null });
    await run(w, { hours: 2, part: 2, coverage: 'selection_complete', integrity: 'pending' });
    await expectVerdict(w, 'critical', 'stalled');
  });

  it.each([[{}, 'parts'], [stalled, 'stalled']] as const)('stays critical without a system image (%s)', async (series, says) => {
    const w = await world();
    await openSeries(w, series);
    await parts(w);
    const r = await expectVerdict(w, 'critical', says);
    expect(dates(r)).toEqual(everyReader(240));
  });

  it('looks at the worst of two large backups', async () => {
    const w = await world();
    await openSeries(w);
    const fileSeries = w.seriesId;
    await openSeries(w, { backupMode: 'system_image', ...stalled });
    await run(w, { hours: 1 });
    // The image series has no complete backup of its own at all.
    await expectVerdict(w, 'critical', 'stalled');
    await getTestDb().update(backupSeedSeries).set({ closedAt: new Date() }).where(eq(backupSeedSeries.id, w.seriesId!));
    w.seriesId = fileSeries;
    await expectVerdict(w, 'healthy', 'parts');
  });

  // The server's own time zone must not move the line.
  it.each(['UTC', 'America/Denver', 'Pacific/Auckland'])('turns 48 hours after the last complete backup (server in %s)', async (zone) => {
    const w = await world();
    await openSeries(w, stalled);
    await image(w);
    const last = await run(w, { hours: 47.8 });
    const before = process.env.TZ;
    process.env.TZ = zone;
    try {
      await expectVerdict(w, 'healthy', 'stalled');
      await getTestDb().update(backupJobs).set({ startedAt: ago(48.3), completedAt: ago(48.2) }).where(eq(backupJobs.id, last.jobId));
      await expectVerdict(w, 'critical', 'stalled');
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  it('does not take the backup to another destination entry for a backup of the selection', async () => {
    const w = await world();
    await openSeries(w, stalled);
    const [other] = await getTestDb().insert(backupConfigs).values({
      orgId: w.orgId, name: 'Second', type: 'file', provider: 's3', providerConfig: WRITE_DESTINATION,
    }).returning();
    await run({ ...w, configId: other!.id }, { hours: 2 });
    await expectVerdict(w, 'critical', 'stalled');
  });

  it('keeps two devices of one organization apart', async () => {
    const w = await world();
    await openSeries(w, stalled);
    await image(w);
    const [device] = await getTestDb().select({ siteId: devices.siteId }).from(devices).where(eq(devices.id, w.deviceId));
    const selection = { ...w, deviceId: await seedWriteDevice(w.orgId, device!.siteId), seriesId: null };
    const second: World = { ...selection, base: await run(selection, { hours: 240 }) };
    await openSeries(second);
    await run(second, { hours: 2 });
    const { rows } = await withDbAccessContext(orgContext(w.orgId), () => listBackupHealthRows({ orgIds: [w.orgId] }, { page: { limit: 5 } }));
    expect(new Map(rows.map(row => [row.deviceId, [row.health, row.largeBackupStalled]]))).toEqual(new Map([
      [w.deviceId, ['critical', true]], [second.deviceId, ['healthy', undefined]],
    ]));
  });

  it('leaves a device without an open later series exactly as it was', async () => {
    const w = await world();
    await image(w);
    const before = await readers(w);
    expect(before.row.health).toBe('healthy');
    expect(Object.keys(before.row).filter(key => key.startsWith('largeBackup'))).toEqual([]);
    expect(Object.keys(before.coverage).sort()).toEqual(['covered', 'health', 'lastSuccessAt', 'status']);
    await openSeries(w);
    await getTestDb().update(backupSeedSeries).set({ closedAt: new Date() }).where(eq(backupSeedSeries.id, w.seriesId!));
    const after = await readers(w);
    expect(after.row).toStrictEqual(before.row);
    expect(after.coverage).toStrictEqual(before.coverage);
    expect(after.dashboard.attentionItems).toEqual([]);
  });

  it('hides the devices of other sites from the attention list', async () => {
    const w = await world();
    await openSeries(w, stalled);
    await image(w);
    const list = (allowedDeviceIds: string[] | null) =>
      withDbAccessContext(orgContext(w.orgId), () => getLargeBackupAttention(w.orgId, { allowedDeviceIds }));
    expect(await list(null)).toMatchObject([{ deviceId: w.deviceId, severity: 'critical', stalled: true }]);
    expect(await list([w.deviceId])).toHaveLength(1);
    expect(await list([randomUUID()])).toEqual([]);
    expect(await list([])).toEqual([]);
    await getTestDb().update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, w.deviceId));
    expect(await list(null)).toEqual([]);
  });
});
