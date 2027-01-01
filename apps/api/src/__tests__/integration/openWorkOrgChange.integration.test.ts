/**
 * A device with unfinished work of every kind changes its organization: by a
 * move, and by a merge of its organization into another one. Then every regular
 * pass that finishes such work runs, twice.
 *
 * Each kind has tests of its own. This one looks at what they do to each other:
 * the triggers on `devices.org_id` run side by side, no pass fails on a row whose
 * organization changed, nothing that the old organization asked for reaches a
 * device that was moved away, and nothing stays open.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';

const { forwarded } = vi.hoisted(() => ({ forwarded: [] as Array<{ org: string; message: string }> }));
vi.mock('../../services/urlSafety', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/urlSafety')>()),
  safeFetch: vi.fn(async (_url: string, init: { body: string }) => {
    const documents = init.body.trimEnd().split('\n').map((line) => JSON.parse(line)).filter((_, i) => i % 2 === 1);
    forwarded.push(...documents.map((doc) => ({ org: doc.orgId, message: doc.message })));
    return new Response(JSON.stringify({ errors: false, items: documents.map(() => ({ index: { status: 201 } })) }), { status: 200, headers: { 'content-type': 'application/json' } });
  }),
}));

import { db, withSystemDbAccessContext } from '../../db';
import {
  alerts, automationPolicies, automationRuns, automations, backupConfigs, backupJobs, backupSnapshots, cisBaselines, cisRemediationActions,
  deviceCommands, deviceEventLogs, devices, eventDeliveryReceipts, logForwardingCursors, organizations, patchJobResults, patchJobs, remoteSessions,
} from '../../db/schema';
import { __testOnly as automationWorker, getAutomationQueue } from '../../jobs/automationWorker';
import { __testOnly as backupWorker, getBackupQueue } from '../../jobs/backupWorker';
import { __testOnly as cis, shutdownCisJobs } from '../../jobs/cisJobs';
import { offersSettledForTests } from '../../jobs/offerEach';
import { recoverPatchRuns } from '../../jobs/patchRunRecovery';
import { __processScanDuePolicies, shutdownPolicyEvaluationWorker } from '../../jobs/policyEvaluationWorker';
import { sweepOpenPamActuations } from '../../jobs/pamActuationSweep';
import { runStaleCommandReaperCycle } from '../../jobs/staleCommandReaper';
import { recoverAlertNotices } from '../../services/alertNotices/recovery';
import { executeAutomationRun } from '../../services/automationRuntime';
import { backupPublishLeaseExpiresAt } from '../../services/backupGcKnobs';
import { storeBackupResult } from '../../services/backupReceivedResult';
import { claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { moveDeviceOrgInTransaction } from '../../services/deviceOrgMove/moveDeviceOrgInTransaction';
import { runOwedDeliveries, storeUnpublishedEvent } from '../../services/eventOutbox';
import { forwardOrganization } from '../../services/logForwardingCursor';
import { executeOrgMerge } from '../../services/orgMerge';
import { closeRedis } from '../../services/redis';
import { createOrganization, createSite, setupTestEnvironment, type TestEnvironment } from './db-utils';
import { makeCriticalPatch } from './helpers/patchPolicy';
import { recordPublishedEvents } from './helpers/publishedEvents';
import { getTestDb } from './setup';

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);
const published = recordPublishedEvents();
const TIMEOUT = 120_000;

let env: TestEnvironment;
let target: { orgId: string; siteId: string };
let device: { id: string; agentId: string };
let open: Awaited<ReturnType<typeof openWork>>;

const setForwarding = (orgId: string) => getTestDb().update(organizations)
  .set({ settings: { logForwarding: { enabled: true, elasticsearchUrl: 'https://logs.example', indexPrefix: 'logs' } } as never })
  .where(eq(organizations.id, orgId));

const waiting = (type: string, payload: Record<string, unknown>) => getTestDb().insert(deviceCommands).values({
  deviceId: device.id, type, payload, status: 'pending', submittedOrgId: env.organization.id,
  deliverBy: new Date(Date.now() + 3_600_000), createdBy: env.user.id,
}).returning({ id: deviceCommands.id }).then(([row]) => row!.id);

/** One piece of unfinished work of each kind, all of `env.organization`. */
async function openWork() {
  const orgId = env.organization.id;
  const patch = await makeCriticalPatch();
  const [patchJob] = await getTestDb().insert(patchJobs).values({
    orgId, name: 'waits for the device', patches: { patchIds: [patch.id] }, targets: { deviceIds: [device.id] },
    status: 'running', startedAt: minutesAgo(50), createdAt: minutesAgo(50), devicesTotal: 1, devicesPending: 0, devicesQueued: 1,
  }).returning({ id: patchJobs.id });
  await getTestDb().insert(patchJobResults).values({ jobId: patchJob!.id, deviceId: device.id, patchId: patch.id, status: 'queued' });
  await waiting('install_patches', { patchJobId: patchJob!.id, patchIds: [patch.id] });

  const [baseline] = await getTestDb().insert(cisBaselines)
    .values({ orgId, name: 'baseline', osType: 'windows', benchmarkVersion: '1', level: 'l1' }).returning({ id: cisBaselines.id });
  const cisAction = (values: Partial<typeof cisRemediationActions.$inferInsert>) => getTestDb().insert(cisRemediationActions).values({
    orgId, deviceId: device.id, baselineId: baseline!.id, checkId: `1.${randomUUID().slice(0, 6)}`, action: 'apply', approvalStatus: 'approved',
    approvedBy: env.user.id, approvedAt: minutesAgo(1), requestedBy: env.user.id, status: 'queued', ...values,
  }).returning({ id: cisRemediationActions.id }).then(([row]) => row!.id);
  const cisUnsent = await cisAction({});
  const cisSent = await cisAction({ status: 'in_progress' });
  const cisCommand = await waiting('apply_cis_remediation', { actionId: cisSent });
  await getTestDb().update(cisRemediationActions).set({ commandId: cisCommand }).where(eq(cisRemediationActions.id, cisSent));

  const [config] = await getTestDb().insert(backupConfigs).values({
    orgId, name: 'Destination', type: 'file', provider: 'local', providerConfig: { path: '/stored' },
  }).returning({ id: backupConfigs.id });
  const [backup] = await getTestDb().insert(backupJobs).values({
    orgId, configId: config!.id, deviceId: device.id, status: 'running', type: 'scheduled', backupMode: 'file',
    modeTargets: { paths: ['C:\\Data'] }, startedAt: minutesAgo(10), storageIdentity: 'local::/stored',
    publishLeaseExpiresAt: backupPublishLeaseExpiresAt(new Date()),
  }).returning({ id: backupJobs.id });
  // As the socket handler stores it.
  const result = {
    status: 'completed', agentStatus: 'completed', snapshotId: 'snap-1', filesBackedUp: 1, bytesBackedUp: 4096, backupType: 'file',
    snapshot: { id: 'snap-1', timestamp: new Date().toISOString(), size: 4096, files: [{ sourcePath: 'C:\\Data\\a.txt', backupPath: 'snapshots/snap-1/files/a.txt', size: 4096 }] },
  };
  expect(await withSystemDbAccessContext(() => storeBackupResult({ jobId: backup!.id, deviceId: device.id, result }))).toBe('stored');
  // The first try, from the queue, did not happen.
  await getTestDb().update(backupJobs).set({ resultNextTryAt: minutesAgo(1) }).where(eq(backupJobs.id, backup!.id));

  const [automation] = await getTestDb().insert(automations).values({
    orgId, name: `open work ${randomUUID()}`, enabled: true, trigger: { type: 'manual' },
    conditions: { type: 'devices', deviceIds: [device.id] }, actions: [{ type: 'execute_command', command: 'synthetic-open-work' }], onFailure: 'stop',
  }).returning({ id: automations.id });
  const [policy] = await getTestDb().insert(automationPolicies).values({
    orgId, name: 'policy', enabled: true, enforcement: 'enforce', checkIntervalMinutes: 60, targets: { deviceIds: [device.id] },
    lastEvaluatedAt: new Date(), rules: [{ type: 'os_version', minOsVersion: '99.0.0', remediationAutomationId: automation!.id }],
  }).returning({ id: automationPolicies.id });
  const run = (values: Partial<typeof automationRuns.$inferInsert>) => getTestDb().insert(automationRuns).values({
    automationId: automation!.id, triggeredBy: 'event:device.online', status: 'running', devicesTargeted: 1, targetDeviceIds: [device.id],
    startedAt: minutesAgo(3), createdAt: minutesAgo(3), ...values,
  }).returning({ id: automationRuns.id }).then(([row]) => row!.id);
  const eventRun = await run({ occurrenceKey: `event:${randomUUID()}` });
  const policyRun = await run({ triggeredBy: `policy:${policy!.id}` });

  const [alert] = await getTestDb().insert(alerts).values({
    orgId, deviceId: device.id, severity: 'high', title: 'open', message: 'open', triggeredAt: minutesAgo(3), noticesDueAt: minutesAgo(1),
  }).returning({ id: alerts.id });
  await storeUnpublishedEvent({
    id: randomUUID(), type: 'device.updated', orgId, source: 'test', priority: 'normal', payload: { deviceId: device.id },
    metadata: { timestamp: minutesAgo(2).toISOString() },
  }, { generatedId: true }, new Error('Redis was away'));

  const [session] = await getTestDb().insert(remoteSessions).values({
    deviceId: device.id, orgId, userId: env.user.id, type: 'terminal', status: 'disconnected', endedAt: minutesAgo(5), authEpochSnapshot: 1, mfaEpochSnapshot: 1,
  }).returning({ id: remoteSessions.id });

  await getTestDb().execute(sql`
    INSERT INTO device_event_logs (org_id, device_id, timestamp, level, category, source, event_id, message, to_forward, created_at)
    VALUES (${orgId}, ${device.id}, now(), 'error', 'system', 'test', gen_random_uuid()::text, 'reported to the old organization', true, (now() - interval '5 minutes')::timestamp)`);
  for (const id of [orgId, target.orgId]) {
    await setForwarding(id);
    await getTestDb().insert(logForwardingCursors).values({
      orgId: id, positionAt: sql`(now() - interval '1 hour')::timestamp`, positionId: '00000000-0000-0000-0000-000000000000',
    });
  }
  return {
    patchJobId: patchJob!.id, cisUnsent, cisSent, backupId: backup!.id, eventRun, policyRun, alertId: alert!.id, sessionId: session!.id,
  };
}

/** Every regular pass that finishes open work, as its tick runs it. None may fail. */
async function everyPass(): Promise<void> {
  const errors = vi.spyOn(console, 'error').mockClear();
  const reaped = await runStaleCommandReaperCycle();
  expect(Object.entries(reaped).filter(([, n]) => n === -1)).toEqual([]);
  await offersSettledForTests();
  for (const job of await getBackupQueue().getJobs(['waiting', 'delayed', 'prioritized'])) {
    if (job.name === 'process-results') await backupWorker.processBackupQueueJob(job);
  }
  await automationWorker.processScheduleTick(new Date().toISOString());
  await __processScanDuePolicies();
  await recoverPatchRuns();
  await cis.requeueApprovedRemediations();
  await sweepOpenPamActuations();
  await recoverAlertNotices();
  await runOwedDeliveries();
  for (const orgId of [env.organization.id, target.orgId]) await forwardOrganization(orgId);
  // What the passes queued.
  for (const runId of [open.eventRun, open.policyRun]) {
    if (await getAutomationQueue().getJob(`automation-run-${runId}`)) await executeAutomationRun(runId).catch(() => undefined);
  }
  await cis.processRemediationAction({ type: 'remediate-action', actionId: open.cisUnsent });
  expect(errors.mock.calls.map((call) => call.map(String).join(' '))).toEqual([]);
}

/** What the device reports in its new organization, three minutes ago. */
async function reportThere(): Promise<void> {
  await getTestDb().execute(sql`
    INSERT INTO device_event_logs (org_id, device_id, timestamp, level, category, source, event_id, message, to_forward, created_at)
    VALUES (${target.orgId}, ${device.id}, now(), 'error', 'system', 'test', gen_random_uuid()::text, 'reported to the new organization', true, (now() - interval '3 minutes')::timestamp)`);
}

const one = async <T>(rows: Promise<T[]>): Promise<T> => (await rows)[0]!;
const cisRow = (id: string) => one(getTestDb().select().from(cisRemediationActions).where(eq(cisRemediationActions.id, id)));
const runRow = (id: string) => one(getTestDb().select().from(automationRuns).where(eq(automationRuns.id, id)));
const commands = () => getTestDb().select().from(deviceCommands).where(eq(deviceCommands.deviceId, device.id));
const claim = () => withSystemDbAccessContext(() => claimPendingCommandsForDevice({ deviceId: device.id, agentId: device.agentId, installIncarnation: 1 }));
/** Rows about the device that still name the old organization. */
const leftBehind = async () => {
  const tables = { alerts, backupJobs, backupSnapshots, cisRemediationActions, deviceEventLogs, remoteSessions };
  const left: string[] = [];
  for (const [name, table] of Object.entries(tables)) {
    const count = await getTestDb().$count(table, and(eq(table.deviceId, device.id), eq(table.orgId, env.organization.id)));
    if (count > 0) left.push(name);
  }
  return left;
};

beforeEach(async () => {
  for (const method of ['log', 'info', 'warn'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  vi.stubEnv('ORG_MERGE_FENCE_DRAIN_MS', '0');
  forwarded.length = 0;
  env = await setupTestEnvironment({ scope: 'partner', userOptions: { email: `open-work-${randomUUID()}@example.com` } });
  const org = await createOrganization({ partnerId: env.partner.id });
  target = { orgId: org.id, siteId: (await createSite({ orgId: org.id })).id };
  const [row] = await getTestDb().insert(devices).values({
    orgId: env.organization.id, siteId: env.site.id, agentId: `open-work-${randomUUID()}`, hostname: 'open-work', osType: 'windows',
    osVersion: '10.0.19045', architecture: 'amd64', agentVersion: '1.0.0', status: 'online', lastSeenAt: new Date(), enrolledAt: minutesAgo(1000),
  }).returning({ id: devices.id, agentId: devices.agentId });
  device = { id: row!.id, agentId: row!.agentId! };
  await getAutomationQueue().obliterate({ force: true });
  await getBackupQueue().obliterate({ force: true });
  open = await openWork();
  published.clear();
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => {
  vi.unstubAllEnvs();
  published.stop();
  await shutdownCisJobs();
  await shutdownPolicyEvaluationWorker();
  await getAutomationQueue().close();
  await getBackupQueue().close();
  await closeRedis();
});

describe('a device with unfinished work of every kind', () => {
  it('that is moved: its old work is closed, and nothing of it reaches the device', async () => {
    await withSystemDbAccessContext(() => db.transaction((tx) => moveDeviceOrgInTransaction(tx, {
      deviceId: device.id, sourceOrgId: env.organization.id, targetOrgId: target.orgId, targetSiteId: target.siteId,
      targetOrgName: 'Target', deviceLinkGroupId: null, acceptCurrencyMismatch: false,
      actor: { userId: env.user.id, allowedSiteIds: undefined }, stepUp: null, via: 'generic_move',
    })));
    const moved = await one(getTestDb().select().from(devices).where(eq(devices.id, device.id)));
    expect(moved.orgId).toBe(target.orgId);
    expect(await leftBehind()).toEqual([]);

    await reportThere();
    await everyPass();
    await everyPass();
    expect(await leftBehind()).toEqual([]);

    expect(await claim()).toEqual([]);
    expect((await commands()).map((row) => row.status)).toEqual(['cancelled', 'cancelled']);
    expect(await cisRow(open.cisUnsent)).toMatchObject({ status: 'cancelled', orgId: target.orgId, details: { cancelledReason: 'device_org_changed_before_dispatch' } });
    expect(await cisRow(open.cisSent)).toMatchObject({ status: 'cancelled', orgId: target.orgId, details: { error: 'The device moved to another organization before the change was sent.' } });
    expect((await one(getTestDb().select().from(patchJobs).where(eq(patchJobs.id, open.patchJobId)))).status).not.toBe('running');
    for (const id of [open.eventRun, open.policyRun]) expect((await runRow(id)).status).not.toBe('running');
    expect(await one(getTestDb().select().from(backupJobs).where(eq(backupJobs.id, open.backupId)))).toMatchObject({ receivedResult: null, completedAt: expect.any(Date) });
    expect(await getTestDb().$count(eventDeliveryReceipts, inArray(eventDeliveryReceipts.status, ['planned', 'delivering']))).toBe(0);
    expect(forwarded).toEqual([{ org: target.orgId, message: 'reported to the new organization' }]);
  }, TIMEOUT);

  it('whose organization is merged: its work goes on in the organization that stays', async () => {
    await executeOrgMerge({
      loserOrgId: env.organization.id, survivorOrgId: target.orgId, partnerId: env.partner.id, performedBy: env.user.id, performedByEmail: env.user.email,
    });
    const merged = await one(getTestDb().select().from(devices).where(eq(devices.id, device.id)));
    expect(merged).toMatchObject({ orgId: target.orgId });
    expect(await leftBehind()).toEqual([]);

    await reportThere();
    await everyPass();
    await everyPass();
    expect(await leftBehind()).toEqual([]);

    // Approved and not sent yet: the approval goes with the organization.
    expect(await cisRow(open.cisUnsent)).toMatchObject({ status: 'in_progress', orgId: target.orgId });
    expect(await one(getTestDb().select().from(backupJobs).where(eq(backupJobs.id, open.backupId)))).toMatchObject({ status: 'completed', orgId: target.orgId, receivedResult: null });
    expect(await getTestDb().select().from(backupSnapshots).where(eq(backupSnapshots.jobId, open.backupId))).toMatchObject([{ snapshotId: 'snap-1', orgId: target.orgId }]);
    // The event's run was queued again and sent its command once.
    const script = (rows: Array<{ payload: unknown }>) => rows.filter((row) => (row.payload as { content?: string } | null)?.content === 'synthetic-open-work');
    expect(script(await commands())).toHaveLength(1);
    expect(published.of(target.orgId).filter((event) => event.type === 'device.updated')).toHaveLength(1);
    expect(published.of(env.organization.id)).toEqual([]);
    // The notices are queued; the pass looks again later.
    const alert = await one(getTestDb().select().from(alerts).where(eq(alerts.id, open.alertId)));
    expect(alert.orgId).toBe(target.orgId);
    expect(alert.noticesDueAt!.getTime()).toBeGreaterThan(Date.now());
    expect(forwarded).toEqual([{ org: target.orgId, message: 'reported to the new organization' }]);

    // The device asks. A command that waited since before the merge is refused, as after a move, and what it was for ends with it.
    const delivered = await claim();
    expect(delivered.map((row) => row.type).sort()).toEqual(['apply_cis_remediation', 'script']);
    expect(script(delivered)).toHaveLength(1);
    expect(await cisRow(open.cisSent)).toMatchObject({ status: 'cancelled', details: { error: 'The device moved to another organization before the change was sent.' } });
    expect((await one(getTestDb().select().from(patchJobs).where(eq(patchJobs.id, open.patchJobId)))).status).not.toBe('running');
  }, TIMEOUT);
});
