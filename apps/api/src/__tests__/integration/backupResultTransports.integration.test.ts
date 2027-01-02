/**
 * A SQL Server / Hyper-V backup is recorded the same whether the agent's
 * result comes back over its websocket or over HTTP, against real Postgres.
 *
 * Every case plays one agent output twice, through the real websocket handlers
 * and the real HTTP result route, and compares the rows. The websocket copy
 * carries what the agent adds there (heartbeat.go toWSCommandResult: `result`
 * is its own JSON output, parsed); the HTTP copy carries only the output.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, asc, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

type Frame = { id: string; type: string; payload: Record<string, unknown> };
type Output = { status: 'completed' | 'failed'; stdout?: string; error?: string };

const ws = vi.hoisted(() => ({
  frames: [] as Array<{ id: string; type: string; payload: Record<string, unknown> }>,
  answer: null as null | ((frame: { id: string; type: string; payload: Record<string, unknown> }) => Promise<void>),
  answers: [] as Array<Promise<void>>,
}));
const config = vi.hoisted(() => ({ byDevice: new Map<string, string>() }));

// The only stub on delivery: the command the server sends is handed to the test's agent.
vi.mock('../../routes/agentWs', async (importOriginal) => {
  const send = vi.fn((_agentId: string, frame: Frame) => {
    ws.frames.push(frame);
    if (!frame.type.endsWith('_backup')) return true;
    ws.answers.push(new Promise<void>((resolve, reject) => {
      // Outside the sender's DB context: a real answer is a request of its own.
      runOutsideDbContext(() => setTimeout(() => { (ws.answer?.(frame) ?? Promise.resolve()).then(resolve, reject); }, 10));
    }));
    return true;
  });
  return {
    ...(await importOriginal<typeof import('../../routes/agentWs')>()),
    isAgentConnected: vi.fn(() => true),
    sendCommandToAgent: send,
    writeCommandToLocalSocket: (agentId: string, frame: Frame) => (send(agentId, frame) ? 'written' : 'not_connected'),
  };
});
vi.mock('../../services/featureConfigResolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/featureConfigResolver')>()),
  resolveBackupConfigForDevice: vi.fn(async (deviceId: string) => {
    const configId = config.byDevice.get(deviceId);
    return configId ? { configId, featureLinkId: null } : null;
  }),
}));

import { runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { backupChains, backupJobs, backupSnapshots, backupStorageSessions, deviceCommands, devices, restoreJobs } from '../../db/schema';
import { STALE_BACKUP_REAP_MARKER } from '../../db/schema/backup';
import { __testOnly, getBackupQueue } from '../../jobs/backupWorker';
import { authMiddleware } from '../../middleware/auth';
import { createAgentWsHandlers } from '../../routes/agentWs';
import { commandsRoutes } from '../../routes/agents/commands';
import { hypervRoutes } from '../../routes/backup/hyperv';
import { mssqlRoutes } from '../../routes/backup/mssql';
import { backupPublishLeaseExpiresAt } from '../../services/backupGcKnobs';
import { LEGACY_FLAT_ROOT } from '../../services/backupKeyLayout';
import { reserveNewSnapshotId } from '../../services/backupSnapshotIdReservations';
import { reconcileOrphanedBackupSnapshots } from '../../services/backupSnapshotReconcile';
import { createAccessToken } from '../../services/jwt';
import { setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const TIMEOUT = 60_000;
const NO_RESTORE_POINT = 'The device reported success but sent no backup details, so there is no restore point';
const fakeWs = { send: () => {} } as unknown as Parameters<ReturnType<typeof createAgentWsHandlers>['onMessage']>[1];
const TRANSPORTS = ['websocket', 'http'] as const;
type Transport = (typeof TRANSPORTS)[number];
type Subtype = 'full' | 'differential' | 'log';

async function seed(localRoot?: string) {
  const env = await setupTestEnvironment({ scope: 'organization' });
  const orgId = env.organization.id;
  const agentId = `agent-${randomUUID()}`;
  const [device] = await getTestDb().insert(devices).values({
    orgId, siteId: env.site.id, agentId, hostname: `host-${randomUUID().slice(0, 8)}`, osType: 'windows', osVersion: '11',
    architecture: 'amd64', agentVersion: '2.0.0', status: 'online', lastSeenAt: new Date(), enrolledAt: new Date(),
  }).returning({ id: devices.id });
  const configId = randomUUID();
  // The only directory the server itself may read for a local destination.
  const path = localRoot ? join(localRoot, orgId, configId) : '/backups';
  await getTestDb().execute(sql`
    INSERT INTO backup_configs (id, org_id, name, type, provider, provider_config)
    VALUES (${configId}, ${orgId}, 'Primary', 'file', 'local', ${JSON.stringify({ path })}::jsonb)
  `);
  config.byDevice.set(device!.id, configId);
  const token = await createAccessToken({
    sub: env.user.id, email: env.user.email, roleId: env.role.id, orgId, partnerId: env.partner.id, scope: 'organization',
    mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
  return { env, orgId, agentId, deviceId: device!.id, configId, token, path, storageIdentity: `local::${path}` };
}
type Fixture = Awaited<ReturnType<typeof seed>>;

/** The agent's own rule for the websocket copy of a result. */
function overWebSocket(output: Output): Record<string, unknown> {
  if (output.error || !output.stdout) return { ...output };
  try {
    return { ...output, result: JSON.parse(output.stdout) };
  } catch {
    return { ...output };
  }
}

async function deliver(fx: Fixture, transport: Transport, commandId: string, output: Output) {
  const exit = { exitCode: output.status === 'completed' ? 0 : 1, durationMs: 1 };
  const identity = {
    installIncarnation: 1, deviceId: fx.deviceId, agentId: fx.agentId, orgId: fx.orgId, partnerId: fx.env.partner.id, siteId: fx.env.site.id,
  };
  if (transport === 'websocket') {
    const handlers = createAgentWsHandlers(fx.agentId, identity);
    await handlers.onOpen({}, fakeWs);
    await handlers.onMessage({
      data: JSON.stringify({ type: 'command_result', commandId, ...exit, ...overWebSocket(output) }),
    } as MessageEvent, fakeWs);
    await handlers.onClose({}, fakeWs);
    return;
  }
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('agent', { ...identity, role: 'agent' });
    await withDbAccessContext(
      { scope: 'organization', orgId: fx.orgId, accessibleOrgIds: [fx.orgId], accessiblePartnerIds: [], currentPartnerId: null },
      async () => { await next(); },
    );
  });
  app.route('/agents', commandsRoutes);
  const res = await app.request(`/agents/${fx.agentId}/commands/${commandId}/result`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ commandId, ...exit, ...output }),
  });
  expect(res.status, await res.text()).toBe(200);
}

const lsn = (n: number) => `4611686018427387904${String(n).padStart(6, '0')}`;
const POSITIONS: Record<Subtype, Record<string, string>> = {
  full: { firstLsn: lsn(100), lastLsn: lsn(200), checkpointLsn: lsn(100) },
  differential: { firstLsn: lsn(300), lastLsn: lsn(400), checkpointLsn: lsn(300), baseCheckpointLsn: lsn(100) },
  log: { firstLsn: lsn(200), lastLsn: lsn(500), checkpointLsn: lsn(300), baseCheckpointLsn: lsn(100) },
};

const KINDS = [
  {
    name: 'SQL Server', type: 'mssql_backup', mode: 'mssql', path: '/api/v1/backup/mssql/backup', chains: 1,
    body: (deviceId: string, backupType: Subtype = 'full') => ({ deviceId, instance: 'MSSQLSERVER', database: 'AppDb', backupType }),
    details: (id: string, subtype: Subtype = 'full') => ({
      snapshotId: id, filesBackedUp: 1, bytesBackedUp: 4096, backupType: 'database',
      metadata: {
        backupKind: 'mssql_database', instance: 'MSSQLSERVER', database: 'AppDb', backupSubtype: subtype,
        backupFileName: 'AppDb.bak', ...POSITIONS[subtype], backupFinishDate: new Date().toISOString(), storagePrefix: `snapshots/${id}`,
      },
      snapshot: { id, timestamp: new Date().toISOString(), size: 4096,
        files: [{ sourcePath: 'AppDb.bak', backupPath: `snapshots/${id}/files/AppDb.bak`, size: 4096 }] },
    }),
  },
  {
    name: 'Hyper-V', type: 'hyperv_backup', mode: 'hyperv', path: '/api/v1/backup/hyperv/backup', chains: 0,
    body: (deviceId: string) => ({ deviceId, vmName: 'Accounting VM', consistencyType: 'application' }),
    details: (id: string) => ({
      snapshotId: id, filesBackedUp: 1, bytesBackedUp: 4096, backupType: 'application',
      metadata: { backupKind: 'hyperv_export', vmName: 'Accounting VM', storagePrefix: `snapshots/${id}` },
      snapshot: { id, timestamp: new Date().toISOString(), size: 4096,
        files: [{ sourcePath: 'vm.vhdx', backupPath: `snapshots/${id}/files/vm.vhdx`, size: 4096 }] },
    }),
  },
] as const;
type Kind = (typeof KINDS)[number];

const done = (details: unknown): Output => ({ status: 'completed', stdout: JSON.stringify(details) });

/** One backup by hand: the real route waits while the device answers. */
async function byHand(
  fx: Fixture, kind: Kind, transport: Transport, output: Output, subtype: Subtype = 'full', beforeAnswer?: (jobId: string) => Promise<void>,
) {
  ws.frames = [];
  ws.answers = [];
  ws.answer = async (frame) => {
    await beforeAnswer?.(frame.payload.jobId as string);
    await deliver(fx, transport, frame.id, output);
  };
  // Closing the previous answer's socket marked the device offline.
  await getTestDb().update(devices).set({ status: 'online' }).where(eq(devices.id, fx.deviceId));
  const app = new Hono();
  app.use('*', authMiddleware);
  app.route('/api/v1/backup', mssqlRoutes);
  app.route('/api/v1/backup/hyperv', hypervRoutes);
  const res = await app.request(kind.path, {
    method: 'POST', headers: { Authorization: `Bearer ${fx.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(kind.body(fx.deviceId, subtype)),
  });
  const body = await res.json() as { error?: string; data?: Record<string, unknown> };
  await Promise.all(ws.answers);
  expect(ws.frames.map((f) => f.type)).toEqual([kind.type]);
  return { status: res.status, body, commandId: ws.frames[0]!.id, jobId: ws.frames[0]!.payload.jobId as string };
}

async function policyJob(fx: Fixture, kind: Kind) {
  const [job] = await getTestDb().insert(backupJobs).values({
    orgId: fx.orgId, deviceId: fx.deviceId, configId: fx.configId, type: 'scheduled', status: 'running', backupMode: kind.mode, modeTargets: {},
    backupType: kind.mode === 'mssql' ? 'database' : 'application', startedAt: new Date(), storageIdentity: fx.storageIdentity,
    publishLeaseExpiresAt: backupPublishLeaseExpiresAt(new Date()),
  }).returning({ id: backupJobs.id });
  return job!.id;
}

/** A command row that carries a policy's job, the shape a device without a websocket would collect. */
async function commandFor(fx: Fixture, kind: Kind, jobId: string) {
  const [row] = await getTestDb().insert(deviceCommands).values({
    deviceId: fx.deviceId, type: kind.type, targetRole: 'agent', status: 'sent', payload: { jobId, configId: fx.configId },
  }).returning({ id: deviceCommands.id });
  return row!.id;
}

/** A policy's backup as the worker sends it, under the job's own id, with the queued result job. */
async function byPolicyDirect(fx: Fixture, jobId: string, output: Output) {
  await getBackupQueue().drain();
  await deliver(fx, 'websocket', jobId, output);
  await vi.waitFor(async () => {
    const queued = (await getBackupQueue().getJobs(['waiting', 'delayed', 'prioritized']))
      .filter((q) => (q.data as { jobId?: string }).jobId === jobId);
    expect(queued).toHaveLength(1);
  });
  await __testOnly.recordStoredResult(jobId);
}

/** What a device's backups left behind, without the ids and clocks that differ between two runs. */
async function rowsOf(fx: Fixture) {
  const db = getTestDb();
  const jobs = await db.select().from(backupJobs).where(eq(backupJobs.deviceId, fx.deviceId)).orderBy(asc(backupJobs.createdAt));
  const snapshots = await db.select().from(backupSnapshots).where(eq(backupSnapshots.deviceId, fx.deviceId)).orderBy(asc(backupSnapshots.timestamp));
  const chains = await db.select().from(backupChains).where(and(eq(backupChains.deviceId, fx.deviceId), eq(backupChains.chainType, 'mssql')));
  const names = new Map<string, string>([[fx.orgId, 'org'], [fx.deviceId, 'device'], [fx.configId, 'config']]);
  jobs.forEach((j, i) => { names.set(j.id, `job-${i}`); if (j.snapshotId) names.set(j.snapshotId, `key-${i}`); });
  snapshots.forEach((s, i) => { names.set(s.id, `snapshot-${i}`); names.set(s.snapshotId, `key-${i}`); });
  chains.forEach((c, i) => names.set(c.id, `chain-${i}`));
  const plain = (value: unknown) => {
    let text = JSON.stringify(value, (_key, v) => (typeof v === 'string' && /^\d{4}-\d\d-\d\d[T ]\d\d:/.test(v) ? '<time>' : v));
    for (const [id, name] of names) text = text.split(id).join(name);
    // A label carries the time of the backup.
    return JSON.parse(text.replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d)?(\.\d+)?Z?/g, '<time>')) as Array<Record<string, unknown>>;
  };
  // Only a result that waits in the queue is stored first (services/backupReceivedResult.ts); none may be left over.
  expect(jobs.map((job) => job.receivedResult)).toEqual(jobs.map(() => null));
  const comparable = jobs.map(({ resultReceivedAt: _arrived, resultTries: _tries, resultNextTryAt: _next, ...job }) => job);
  return { jobs: plain(comparable), snapshots: plain(snapshots), chains: plain(chains) };
}

async function expectRestorePoints(fx: Fixture, kind: Kind, count: number) {
  const rows = await rowsOf(fx);
  expect(rows.jobs.map((j) => [j.status, j.errorLog, j.publishLeaseExpiresAt])).toEqual(Array(count).fill(['completed', null, null]));
  expect(rows.snapshots.map((s) => [s.jobId, s.snapshotId])).toEqual(rows.jobs.map((_, i) => [`job-${i}`, `key-${i}`]));
  expect(rows.chains).toHaveLength(kind.chains);
  return rows;
}

async function expectNoRestorePoint(fx: Fixture, error: string | RegExp) {
  const rows = await rowsOf(fx);
  expect(rows.jobs).toHaveLength(1);
  expect(rows.jobs[0]!.status).toBe('failed');
  if (typeof error === 'string') expect(rows.jobs[0]!.errorLog).toBe(error);
  else expect(rows.jobs[0]!.errorLog).toMatch(error);
  expect(rows.snapshots).toHaveLength(0);
  expect(rows.chains).toHaveLength(0);
  return rows;
}

/** Runs one story over both transports, each on its own device, and expects the same rows. */
async function same<T>(story: (transport: Transport) => Promise<T>) {
  const overWs = await story('websocket');
  expect(await story('http')).toEqual(overWs);
}

const OUTCOMES: Array<{ name: string; output: Output; error: string | RegExp }> = [
  { name: 'a failure', output: { status: 'failed', error: 'disk full' }, error: 'disk full' },
  { name: 'a failure with unreadable output', output: { status: 'failed', stdout: '[1]', error: 'disk full' }, error: 'disk full' },
  { name: 'a success with no output', output: { status: 'completed' }, error: NO_RESTORE_POINT },
  { name: 'a success with empty output', output: { status: 'completed', stdout: '' }, error: NO_RESTORE_POINT },
  { name: 'a success with text for output', output: { status: 'completed', stdout: 'BACKUP DATABASE finished' }, error: NO_RESTORE_POINT },
  { name: 'a success that names no snapshot', output: done({ filesBackedUp: 1 }), error: NO_RESTORE_POINT },
  { name: 'a success with details of the wrong shape', output: done({ snapshotId: 42 }), error: /^The device reported success but .*Malformed backup result payload/ },
];

const directories: string[] = [];
afterEach(async () => {
  ws.answer = null;
  vi.unstubAllEnvs();
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe.each(KINDS)('a $name backup', (kind) => {
  runDb('by hand gets the same restore point over HTTP as over the websocket, and no warning about a lost one', async () => {
    const errors = vi.spyOn(console, 'error');
    try {
      await same(async (transport) => {
        const fx = await seed();
        const answer = await byHand(fx, kind, transport, done(kind.details(`snap-${randomUUID()}`)));
        expect(answer.status, JSON.stringify(answer.body)).toBe(200);
        // The result arrives by its own way and again through the request that waited for it.
        const [snapshot] = await getTestDb().select({ id: backupSnapshots.id }).from(backupSnapshots).where(eq(backupSnapshots.deviceId, fx.deviceId));
        expect(JSON.stringify(answer.body)).toContain(snapshot!.id);
        expect(errors.mock.calls.filter(([text]) => String(text).includes('orphaned in storage'))).toEqual([]);
        return expectRestorePoints(fx, kind, 1);
      });
    } finally {
      errors.mockRestore();
    }
  }, TIMEOUT);

  runDb('by hand is read the same from an older agent that encodes its output twice', async () => {
    await same(async (transport) => {
      const fx = await seed();
      const answer = await byHand(fx, kind, transport, done(JSON.stringify(kind.details(`snap-${randomUUID()}`))));
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      return expectRestorePoints(fx, kind, 1);
    });
  }, TIMEOUT);

  runDb.each([['once', false], ['twice', true]] as const)('is queued on the device first (encoded %s), then recorded', async (_name, twice) => {
    await same(async (transport) => {
      const fx = await seed();
      const encode = (details: unknown) => done(twice ? JSON.stringify(details) : details);
      const queued = await byHand(fx, kind, transport, encode({ queued: true }));
      expect(queued.status, JSON.stringify(queued.body)).toBe(202);
      const [job] = await getTestDb().select().from(backupJobs).where(eq(backupJobs.id, queued.jobId));
      expect(job!.status).toBe('pending');
      expect(job!.lastKeepaliveAt).not.toBeNull();
      await deliver(fx, transport, queued.commandId, encode(kind.details(`snap-${randomUUID()}`)));
      return expectRestorePoints(fx, kind, 1);
    });
  }, TIMEOUT);

  runDb('by a policy gets the same restore point over HTTP as over the websocket', async () => {
    const overHttp = await (async () => {
      const fx = await seed();
      const jobId = await policyJob(fx, kind);
      await deliver(fx, 'http', await commandFor(fx, kind, jobId), done(kind.details(`snap-${randomUUID()}`)));
      return expectRestorePoints(fx, kind, 1);
    })();
    // As the worker sends it, and as the same command row over the websocket.
    const direct = await seed();
    await byPolicyDirect(direct, await policyJob(direct, kind), done(kind.details(`snap-${randomUUID()}`)));
    expect(overHttp).toEqual(await expectRestorePoints(direct, kind, 1));
    const rowed = await seed();
    await deliver(rowed, 'websocket', await commandFor(rowed, kind, await policyJob(rowed, kind)), done(kind.details(`snap-${randomUUID()}`)));
    expect(overHttp).toEqual(await expectRestorePoints(rowed, kind, 1));
  }, TIMEOUT);

  runDb.each(OUTCOMES)('by hand with $name has no restore point and says why', async ({ output, error }) => {
    await same(async (transport) => {
      const fx = await seed();
      const answer = await byHand(fx, kind, transport, output);
      expect(answer.status, JSON.stringify(answer.body)).toBe(500);
      const rows = await expectNoRestorePoint(fx, error);
      // With the code, the page tells it as a failure and not as "no answer came".
      expect(answer.body).toEqual({ error: rows.jobs[0]!.errorLog, code: 'command_failed' });
      return rows;
    });
  }, TIMEOUT);

  runDb.each(OUTCOMES)('by a policy with $name has no restore point and says why', async ({ output, error }) => {
    await same(async (transport) => {
      const fx = await seed();
      await deliver(fx, transport, await commandFor(fx, kind, await policyJob(fx, kind)), output);
      return expectNoRestorePoint(fx, error);
    });
    const direct = await seed();
    await byPolicyDirect(direct, await policyJob(direct, kind), output);
    await expectNoRestorePoint(direct, error);
  }, TIMEOUT);

  runDb.each(TRANSPORTS)('ended by the reaper keeps that reason after an empty success over %s, and the real result repairs it', async (transport) => {
    const fx = await seed();
    const jobId = await policyJob(fx, kind);
    const reason = `${STALE_BACKUP_REAP_MARKER} no agent signal`;
    await getTestDb().update(backupJobs).set({ status: 'failed', errorLog: reason, completedAt: new Date() }).where(eq(backupJobs.id, jobId));
    await deliver(fx, transport, await commandFor(fx, kind, jobId), { status: 'completed' });
    await expectNoRestorePoint(fx, reason);
    await deliver(fx, transport, await commandFor(fx, kind, jobId), done(kind.details(`snap-${randomUUID()}`)));
    await expectRestorePoints(fx, kind, 1);
  }, TIMEOUT);

  runDb.each(TRANSPORTS)('ended by the reaper keeps that reason after an empty success over %s, also when its upload window is over', async (transport) => {
    const fx = await seed();
    const jobId = await policyJob(fx, kind);
    const reason = `${STALE_BACKUP_REAP_MARKER} no agent signal`;
    await getTestDb().update(backupJobs).set({
      status: 'failed', errorLog: reason, completedAt: new Date(), publishLeaseExpiresAt: new Date(Date.now() - 60_000),
    }).where(eq(backupJobs.id, jobId));
    if (transport === 'websocket') await byPolicyDirect(fx, jobId, { status: 'completed' });
    else await deliver(fx, transport, await commandFor(fx, kind, jobId), { status: 'completed' });
    // Any other reason would also keep the storage search from adopting it.
    await expectNoRestorePoint(fx, reason);
  }, TIMEOUT);

  runDb('by hand that names another snapshot than it was issued is answered as the failure it is', async () => {
    await same(async (transport) => {
      const fx = await seed();
      const answer = await byHand(fx, kind, transport, done(kind.details(`snap-${randomUUID()}`)), 'full', async (jobId) => {
        const issued = await runOutsideDbContext(() => withSystemDbAccessContext(() => reserveNewSnapshotId({
          orgId: fx.orgId, deviceId: fx.deviceId, configId: fx.configId, jobId, storageIdentity: fx.storageIdentity, keyRoot: LEGACY_FLAT_ROOT,
        })));
        await getTestDb().insert(backupStorageSessions).values({
          orgId: fx.orgId, deviceId: fx.deviceId, sourceDeviceId: fx.deviceId, configId: fx.configId, storageIdentity: fx.storageIdentity, jobId,
          scope: 'snapshot_write', useFileIndex: false, tokenHash: randomUUID().replaceAll('-', '').repeat(2), generation: 1, maxCalls: 10,
          maxResolvedObjects: 10, expiresAt: new Date(Date.now() + 300_000), deadline: new Date(Date.now() + 3_600_000),
          rateCallsAvailable: 1, rateObjectsAvailable: 1, rateRefilledAt: new Date(), reservationSnapshotId: issued, reservationGeneration: 1,
        });
      });
      const rows = await expectNoRestorePoint(fx, 'The backup reported a different snapshot than it was allowed to write.');
      expect(answer).toMatchObject({ status: 500, body: { error: rows.jobs[0]!.errorLog, code: 'command_failed' } });
      return rows;
    });
  }, TIMEOUT);

  runDb.each(TRANSPORTS)('that comes over %s first is recorded once when the other transport repeats it', async (transport) => {
    const fx = await seed();
    const output = done(kind.details(`snap-${randomUUID()}`));
    const { commandId } = await byHand(fx, kind, transport, output);
    const first = await expectRestorePoints(fx, kind, 1);
    await deliver(fx, transport === 'http' ? 'websocket' : 'http', commandId, output);
    await deliver(fx, transport, commandId, { status: 'completed' });
    expect(await rowsOf(fx)).toEqual(first);
  }, TIMEOUT);

  runDb.each(TRANSPORTS)('that was cancelled stays cancelled whatever the device answers over %s', async (transport) => {
    for (const output of [{ status: 'completed' } as Output, done(kind.details(`snap-${randomUUID()}`)), { status: 'failed', error: 'stopped' } as Output]) {
      const fx = await seed();
      const jobId = await policyJob(fx, kind);
      await getTestDb().update(backupJobs).set({ status: 'cancelled', completedAt: new Date() }).where(eq(backupJobs.id, jobId));
      if (transport === 'websocket') await byPolicyDirect(fx, jobId, output);
      await deliver(fx, transport, await commandFor(fx, kind, jobId), output);
      const rows = await rowsOf(fx);
      expect(rows.jobs.map((j) => j.status)).toEqual(['cancelled']);
      expect(rows.snapshots).toHaveLength(0);
      expect(rows.chains).toHaveLength(0);
    }
  }, TIMEOUT);

  /** A manifest in a real local destination, and the job row the old HTTP path left behind. */
  async function closedWithoutRestorePoint(recordedId: boolean, closed: { status: 'completed' | 'failed'; errorLog?: string } = { status: 'completed' }) {
    const root = await mkdtemp(join(tmpdir(), 'breeze-backup-'));
    directories.push(root);
    vi.stubEnv('BACKUP_LOCAL_ROOT', root);
    const fx = await seed(root);
    const id = `snap-${randomUUID()}`;
    const details = kind.details(id);
    await mkdir(join(fx.path, 'snapshots', id), { recursive: true });
    await writeFile(join(fx.path, 'snapshots', id, 'manifest.json'), JSON.stringify({
      ...details.snapshot, ...(kind.mode === 'hyperv' ? { vmName: 'Accounting VM', exportRoot: 'export' } : {}),
    }));
    const jobId = await policyJob(fx, kind);
    await getTestDb().update(backupJobs).set({
      ...closed, completedAt: new Date(), snapshotId: recordedId ? id : null, backupType: null, fileCount: null, totalSize: null,
    })
      .where(eq(backupJobs.id, jobId));
    const result = await runOutsideDbContext(() => reconcileOrphanedBackupSnapshots({
      orgId: fx.orgId, configId: fx.configId, runInDbContext: (fn) => withSystemDbAccessContext(fn),
    }));
    return { fx, id, jobId, result };
  }

  runDb('closed earlier without a restore point is adopted by the storage search when the job recorded its snapshot', async () => {
    const { fx, id, jobId, result } = await closedWithoutRestorePoint(true);
    expect(result.adopted, JSON.stringify(result)).toBe(1);
    const snapshots = await getTestDb().select().from(backupSnapshots).where(eq(backupSnapshots.deviceId, fx.deviceId));
    expect(snapshots.map((s) => [s.jobId, s.snapshotId, s.resultProvenance])).toEqual([[jobId, id, 'reconcile']]);
    // A Hyper-V manifest names its machine. A SQL Server one does not say that it holds a database:
    // the files are restorable, but no chain comes back.
    expect(snapshots[0]!.backupType).toBe(kind.mode === 'hyperv' ? 'application' : 'file');
    expect((await rowsOf(fx)).chains).toHaveLength(0);
  }, TIMEOUT);

  runDb.each([true, false])('refused because it came without details is adopted by the storage search too (snapshot recorded: %s)', async (recordedId) => {
    const { fx, id, jobId, result } = await closedWithoutRestorePoint(recordedId, { status: 'failed', errorLog: NO_RESTORE_POINT });
    expect(result.adopted, JSON.stringify(result)).toBe(1);
    const rows = await rowsOf(fx);
    expect(rows.jobs[0]).toMatchObject({ status: 'completed', errorLog: `[reconciled-from-storage] prior failure: ${NO_RESTORE_POINT}` });
    const snapshots = await getTestDb().select().from(backupSnapshots).where(eq(backupSnapshots.deviceId, fx.deviceId));
    expect(snapshots.map((s) => [s.jobId, s.snapshotId])).toEqual([[jobId, id]]);
  }, TIMEOUT);

  runDb('closed earlier without a restore point is not guessed at when the job recorded no snapshot', async () => {
    const { fx, result } = await closedWithoutRestorePoint(false);
    expect(result).toMatchObject({ adopted: 0, skippedByReason: { 'no-matching-job': 1 } });
    expect((await rowsOf(fx)).snapshots).toHaveLength(0);
  }, TIMEOUT);
});

runDb('a full, a differential and a log backup build the same chain over HTTP as over the websocket', async () => {
  await same(async (transport) => {
    const fx = await seed();
    for (const subtype of ['full', 'differential', 'log'] as const) {
      const answer = await byHand(fx, KINDS[0], transport, done(KINDS[0].details(`snap-${randomUUID()}`, subtype)), subtype);
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    }
    const rows = await expectRestorePoints(fx, KINDS[0], 3);
    expect(rows.chains[0]).toMatchObject({
      fullSnapshotId: 'snapshot-0', isActive: true, chainMetadata: { health: 'active', continuity: 'ok', lastBackupType: 'log', lastLastLsn: lsn(500) },
    });
    return rows;
  });
}, TIMEOUT);
runDb('a policy\'s full, differential and log backups build the same chain too', async () => {
  await same(async (transport) => {
    const fx = await seed();
    for (const subtype of ['full', 'differential', 'log'] as const) {
      const jobId = await policyJob(fx, KINDS[0]);
      await deliver(fx, transport, await commandFor(fx, KINDS[0], jobId), done(KINDS[0].details(`snap-${randomUUID()}`, subtype)));
    }
    const rows = await expectRestorePoints(fx, KINDS[0], 3);
    expect(rows.chains[0]).toMatchObject({ chainMetadata: { health: 'active', continuity: 'ok', lastBackupType: 'log' } });
    return rows;
  });
}, TIMEOUT);

/** The restore of each kind, as its agent answers (mssql and hyperv RestoreResult). */
const RESTORES = [
  { name: 'SQL Server', type: 'mssql_restore', output: { databaseName: 'AppDb', restoredAs: 'AppDb_copy', filesRestored: 1 } },
  { name: 'Hyper-V', type: 'hyperv_restore', output: { vmName: 'Accounting VM', newVmId: '6f0b1e0e-restored' } },
] as const;

describe.each(RESTORES)('a $name restore', ({ type, output }) => {
  runDb.each([
    { name: 'completed', answer: done({ ...output, status: 'completed', durationMs: 1200 }), status: 'completed', result: { status: 'completed' } },
    { name: 'failed', answer: { status: 'failed', error: 'access denied' } as Output, status: 'failed', result: { status: 'failed', error: 'access denied' } },
  ])('that $name closes its restore job over HTTP as over the websocket', async ({ answer, status, result }) => {
    await same(async (transport) => {
      const fx = await seed();
      const [command] = await getTestDb().insert(deviceCommands).values({
        deviceId: fx.deviceId, type, targetRole: 'agent', status: 'sent', payload: {},
      }).returning({ id: deviceCommands.id });
      const [restore] = await getTestDb().insert(restoreJobs).values({
        orgId: fx.orgId, deviceId: fx.deviceId, restoreType: 'full', status: 'pending', commandId: command!.id,
      }).returning({ id: restoreJobs.id });
      await deliver(fx, transport, command!.id, answer);
      const [row] = await getTestDb().select().from(restoreJobs).where(eq(restoreJobs.id, restore!.id));
      expect(row).toMatchObject({ status, completedAt: expect.any(Date), targetConfig: { result: { commandType: type, ...result } } });
      return { status: row!.status, files: row!.restoredFiles, targetConfig: row!.targetConfig };
    });
  }, TIMEOUT);
});
