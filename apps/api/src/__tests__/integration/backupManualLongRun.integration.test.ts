/**
 * An on-demand SQL Server / Hyper-V backup is recorded however long it runs,
 * against real Postgres: the real routes and AI tools create it, the real
 * agent websocket handlers receive what the helper sends, and the real reaper
 * runs between the steps.
 *
 * The helper is played as the shipped one behaves (agent/cmd/breeze-backup
 * execution_queue.go): one `{"queued":true}` admission reply, then
 * `backup_progress` frames that carry the COMMAND id (these backups have a
 * command row, unlike scheduled ones, which are dispatched under the job id):
 * `queued` while waiting, `starting` once, `executing` every 15 seconds. All
 * of them carry current:0/total:0 — no counter ever advances. The result is an
 * ordinary command_result at the end.
 *
 * Hours are played by moving the row's own clocks back.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run -c vitest.integration.config.ts \
 *     src/__tests__/integration/backupManualLongRun.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Frame = { id: string; type: string; payload: Record<string, unknown> };

const ws = vi.hoisted(() => ({
  frames: [] as Frame[],
  helper: null as null | ((agentId: string, frame: { id: string; type: string; payload: Record<string, unknown> }) => Promise<void>),
  replies: [] as Array<Promise<void>>,
}));
const config = vi.hoisted(() => ({ byDevice: new Map<string, string>(), linkByDevice: new Map<string, string>() }));
const ack = vi.hoisted(() => ({ failInDatabase: false }));

// Lets one test make the recording of an acknowledgement fail inside Postgres,
// which aborts the transaction it runs in.
vi.mock('../../services/backupProgress', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/backupProgress')>();
  return {
    ...actual,
    applyBackupCommandAck: async (params: Parameters<typeof actual.applyBackupCommandAck>[0]) => {
      if (ack.failInDatabase) await db.execute(sql`SELECT 1 / 0`);
      return actual.applyBackupCommandAck(params);
    },
  };
});

// The only stub on the transport: where the server would write to the socket,
// the frame is recorded and handed to the test's helper.
vi.mock('../../routes/agentWs', async (importOriginal) => {
  const send = vi.fn((agentId: string, frame: Frame) => {
    ws.frames.push(frame);
    // The reaper and a cancel also send backup_stop; only the backup is answered.
    if (!frame.type.endsWith('_backup')) return true;
    ws.replies.push(new Promise<void>((resolve, reject) => {
      // Outside the sender's DB context, which a timer would inherit: a real
      // reply comes in on the socket.
      runOutsideDbContext(() => setTimeout(() => {
        (ws.helper?.(agentId, frame) ?? Promise.resolve()).then(resolve, reject);
      }, 10));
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
    return configId ? { configId, featureLinkId: config.linkByDevice.get(deviceId) ?? null } : null;
  }),
}));

import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  aiSessions, backupChains, backupJobs, backupSnapshots, configPolicyFeatureLinks, configurationPolicies, deviceCommands,
  devices, hypervVms,
} from '../../db/schema';
import { resetSignalRecordingWindowForTests } from '../../jobs/backupSignalRecording';
import { reapStaleBackupJobs, reapStaleDeviceCommands } from '../../jobs/staleCommandReaper';
import { authMiddleware, type AuthContext } from '../../middleware/auth';
import { createAgentWsHandlers } from '../../routes/agentWs';
import { commandsRoutes } from '../../routes/agents/commands';
import { hypervRoutes } from '../../routes/backup/hyperv';
import { mssqlRoutes } from '../../routes/backup/mssql';
import type { AiTool } from '../../services/aiTools';
import { registerHypervTools } from '../../services/aiToolsHyperv';
import { registerMssqlTools } from '../../services/aiToolsMssql';
import { ON_DEMAND_BACKUP_TARGETS } from '../../db/schema/backupConstants';
import { BACKUP_BASE_LEASE_MS_DEFAULT } from '../../services/backupGcKnobs';
import { cancelBackupJob, stopCancelledBackupJob } from '../../services/backupJobCancel';
import {
  createManualBackupJobIfIdle, createScheduledBackupJobIfAbsent, loadActiveBackupSelections,
} from '../../services/backupJobCreation';
import { resetUnmatchedBackupProgressCache } from '../../services/backupProgress';
import { createAccessToken } from '../../services/jwt';
import { setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const TIMEOUT = 60_000;

const fakeWs = { send: () => {} } as unknown as Parameters<
  ReturnType<typeof createAgentWsHandlers>['onMessage']
>[1];

interface Fixture {
  env: Awaited<ReturnType<typeof setupTestEnvironment>>;
  deviceId: string;
  agentId: string;
  token: string;
}

async function addDevice(env: Fixture['env']) {
  const agentId = `agent-${randomUUID()}`;
  const [device] = await getTestDb().insert(devices).values({
    orgId: env.organization.id,
    siteId: env.site.id,
    agentId,
    hostname: `host-${randomUUID().slice(0, 8)}`,
    osType: 'windows',
    osVersion: '11',
    architecture: 'amd64',
    agentVersion: '2.0.0',
    status: 'online',
    lastSeenAt: new Date(),
    enrolledAt: new Date(),
  }).returning({ id: devices.id });
  const configId = randomUUID();
  await getTestDb().execute(sql`
    INSERT INTO backup_configs (id, org_id, name, type, provider, provider_config)
    VALUES (${configId}, ${env.organization.id}, 'Primary', 'file', 'local', ${JSON.stringify({ path: '/backups' })}::jsonb)
  `);
  config.byDevice.set(device!.id, configId);
  return { deviceId: device!.id, agentId };
}

async function seed(): Promise<Fixture> {
  const env = await setupTestEnvironment({ scope: 'organization' });
  const device = await addDevice(env);
  const token = await createAccessToken({
    sub: env.user.id,
    email: env.user.email,
    roleId: env.role.id,
    orgId: env.organization.id,
    partnerId: env.partner.id,
    scope: 'organization',
    mfa: true,
    aep: 1,
    mep: 1,
    sid: randomUUID(),
  });
  return { env, ...device, token };
}

// One open socket per agent for the whole test, as a connected agent has.
const sockets = new Map<string, ReturnType<typeof createAgentWsHandlers>>();
// The installation an agent connects as, when it is not the first.
const installs = new Map<string, number>();

async function deliver(fx: Fixture, agent: { deviceId: string; agentId: string }, message: Record<string, unknown>) {
  let handlers = sockets.get(agent.agentId);
  if (!handlers) {
    handlers = createAgentWsHandlers(agent.agentId, {
      agentId: agent.agentId,
      siteId: fx.env.site.id,
      installIncarnation: installs.get(agent.agentId) ?? 1,
      deviceId: agent.deviceId,
      orgId: fx.env.organization.id,
      partnerId: fx.env.partner.id,
    });
    sockets.set(agent.agentId, handlers);
    await handlers.onOpen({}, fakeWs);
  }
  await handlers.onMessage({ data: JSON.stringify(message) } as MessageEvent, fakeWs);
}

/** A helper frame exactly as main.go sends it: zero counters, never omitted. */
const progress = (fx: Fixture, commandId: string, phase: string, agent: { deviceId: string; agentId: string } = fx) =>
  deliver(fx, agent, { type: 'backup_progress', commandId, progress: { phase, current: 0, total: 0 } });

const reply = (fx: Fixture, commandId: string, body: unknown) =>
  deliver(fx, fx, { type: 'command_result', commandId, status: 'completed', result: body });

const KINDS = [
  {
    name: 'SQL Server',
    type: 'mssql_backup',
    path: '/api/v1/backup/mssql/backup',
    body: (deviceId: string) => ({ deviceId, instance: 'MSSQLSERVER', database: 'AppDb' }),
    result: (snapshotId: string) => ({
      snapshotId,
      filesBackedUp: 1,
      bytesBackedUp: 4096,
      backupType: 'database',
      metadata: {
        backupKind: 'mssql_database', instance: 'MSSQLSERVER', database: 'AppDb', backupSubtype: 'full',
        backupFileName: 'AppDb.bak', firstLsn: '100', lastLsn: '200', databaseBackupLsn: '100',
        storagePrefix: `snapshots/${snapshotId}`,
      },
      snapshot: {
        id: snapshotId, timestamp: new Date().toISOString(), size: 4096,
        files: [{ sourcePath: 'AppDb.bak', backupPath: `snapshots/${snapshotId}/files/AppDb.bak`, size: 4096 }],
      },
    }),
    chains: 1,
  },
  {
    name: 'Hyper-V',
    type: 'hyperv_backup',
    path: '/api/v1/backup/hyperv/backup',
    body: (deviceId: string) => ({ deviceId, vmName: 'Accounting VM', consistencyType: 'application' }),
    result: (snapshotId: string) => ({
      snapshotId,
      filesBackedUp: 1,
      bytesBackedUp: 4096,
      backupType: 'application',
      metadata: { backupKind: 'hyperv_export', vmName: 'Accounting VM', storagePrefix: `snapshots/${snapshotId}` },
      snapshot: {
        id: snapshotId, timestamp: new Date().toISOString(), size: 4096,
        files: [{ sourcePath: 'vm.vhdx', backupPath: `snapshots/${snapshotId}/files/vm.vhdx`, size: 4096 }],
      },
    }),
    chains: 0,
  },
] as const;
type Kind = (typeof KINDS)[number];

function buildApp(): Hono {
  const app = new Hono();
  app.use('*', authMiddleware);
  app.route('/api/v1/backup', mssqlRoutes);
  app.route('/api/v1/backup/hyperv', hypervRoutes);
  return app;
}

/** The agent's HTTP result route, inside the request transaction agents get. */
function httpAgentApp(fx: Fixture): Hono {
  const orgId = fx.env.organization.id;
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('agent', {
      installIncarnation: 1, deviceId: fx.deviceId, agentId: fx.agentId, orgId,
      partnerId: fx.env.partner.id, siteId: fx.env.site.id, role: 'agent',
    });
    await withDbAccessContext(
      { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], currentPartnerId: null },
      async () => { await next(); },
    );
  });
  app.route('/agents', commandsRoutes);
  return app;
}

/** Start one through the REST route; the helper answers with `ack`. */
async function start(kind: Kind, ack: Record<string, unknown> = { queued: true }, fx?: Fixture) {
  const fixture = fx ?? await seed();
  ws.frames = [];
  ws.replies = [];
  ws.helper = (_agentId, frame) => reply(fixture, frame.id, ack);
  const res = await buildApp().request(kind.path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${fixture.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(kind.body(fixture.deviceId)),
  });
  const body = await res.json() as { data?: { backupJobId?: string } };
  expect(res.status, JSON.stringify(body)).toBe(202);
  await Promise.all(ws.replies);
  expect(ws.frames).toHaveLength(1);
  expect(ws.frames[0]!.type).toBe(kind.type);
  return { fx: fixture, jobId: body.data!.backupJobId!, commandId: ws.frames[0]!.id };
}

async function readJob(jobId: string) {
  const [job] = await getTestDb().select().from(backupJobs).where(eq(backupJobs.id, jobId));
  if (!job) throw new Error('no such job');
  return job;
}

/** Let `ms` pass for this job: every clock on its rows moves back. */
async function elapse(jobId: string, commandId: string, ms: number) {
  const by = sql`${ms} * interval '1 millisecond'`;
  await getTestDb().execute(sql`
    UPDATE backup_jobs SET
      created_at = created_at - ${by}, updated_at = updated_at - ${by}, started_at = started_at - ${by},
      last_keepalive_at = last_keepalive_at - ${by}, last_progress_at = last_progress_at - ${by},
      publish_lease_expires_at = publish_lease_expires_at - ${by}, completed_at = completed_at - ${by}
    WHERE id = ${jobId}
  `);
  await getTestDb().execute(sql`
    UPDATE device_commands SET created_at = created_at - ${by}, executed_at = executed_at - ${by},
      completed_at = completed_at - ${by}
    WHERE id = ${commandId}
  `);
}

const reap = () => withSystemDbAccessContext(() => reapStaleBackupJobs());

/** `total` of running time with a frame every `step`, a reaper pass before each. */
async function run(fx: Fixture, jobId: string, commandId: string, total: number, step = 10 * MINUTE) {
  for (let at = 0; at < total; at += step) {
    await elapse(jobId, commandId, step);
    await reap();
    await progress(fx, commandId, 'executing');
  }
}

async function recorded(jobId: string) {
  const db = getTestDb();
  const snapshots = await db.select().from(backupSnapshots).where(eq(backupSnapshots.jobId, jobId));
  const job = await readJob(jobId);
  const chains = await db.select().from(backupChains).where(and(
    eq(backupChains.deviceId, job.deviceId), eq(backupChains.chainType, 'mssql')));
  return { job, snapshots, chains };
}

async function expectRecordedOnce(kind: Kind, jobId: string, snapshotId: string) {
  const { job, snapshots, chains } = await recorded(jobId);
  expect(job.status, job.errorLog ?? '').toBe('completed');
  expect(job.completedAt).not.toBeNull();
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0]).toMatchObject({ snapshotId, storageIdentity: job.storageIdentity });
  expect(job.storageIdentity).toBeTruthy();
  // Tags and retention, as for any other restore point.
  expect(snapshots[0]!.gfsTags).not.toBeNull();
  expect(chains).toHaveLength(kind.chains);
  if (kind.chains) expect(chains[0]!.fullSnapshotId).toBe(snapshots[0]!.id);
  // Settled: nothing left to publish.
  expect(job.publishLeaseExpiresAt).toBeNull();
}

afterEach(async () => {
  for (const handlers of sockets.values()) await handlers.onClose({}, fakeWs);
  sockets.clear();
  installs.clear();
  ack.failInDatabase = false;
});

beforeEach(() => {
  resetSignalRecordingWindowForTests(0);
  resetUnmatchedBackupProgressCache();
  ws.helper = null;
});

describe.each(KINDS)('an on-demand $name backup', (kind) => {
  runDb('is recorded after three hours of helper frames, with the reaper running between them', async () => {
    const { fx, jobId, commandId } = await start(kind);
    // Admitted: a sign of life, a lease, and no false claim that it runs yet.
    const admitted = await readJob(jobId);
    expect(admitted.lastKeepaliveAt).not.toBeNull();
    expect(admitted.publishLeaseExpiresAt!.getTime()).toBeGreaterThan(Date.now());

    await progress(fx, commandId, 'starting');
    const started = await readJob(jobId);
    expect(started.status).toBe('running');
    expect(started.startedAt).not.toBeNull();
    expect(started.transferredSize).toBe(0);

    await run(fx, jobId, commandId, 3 * HOUR);
    const running = await readJob(jobId);
    expect(running.status, running.errorLog ?? '').toBe('running');
    expect(Date.now() - running.startedAt!.getTime()).toBeGreaterThanOrEqual(3 * HOUR);
    expect(Date.now() - running.lastKeepaliveAt!.getTime()).toBeLessThan(MINUTE);

    const snapshotId = `snap-${randomUUID()}`;
    await reply(fx, commandId, kind.result(snapshotId));
    await expectRecordedOnce(kind, jobId, snapshotId);
  }, TIMEOUT);

  runDb('stays queued, and is not ended, while the helper finishes other work first', async () => {
    const { fx, jobId, commandId } = await start(kind);
    for (let i = 0; i < 12; i++) {
      await elapse(jobId, commandId, 10 * MINUTE);
      await reap();
      await progress(fx, commandId, 'queued');
    }
    expect((await readJob(jobId)).status).toBe('pending');
    await progress(fx, commandId, 'starting');
    const job = await readJob(jobId);
    expect(job.status).toBe('running');
    // The run starts now, not when it was queued two hours ago.
    expect(Date.now() - job.startedAt!.getTime()).toBeLessThan(MINUTE);
  }, TIMEOUT);

  runDb('runs from a "started" reply; silence after it ends the job, and the late success is still recorded once', async () => {
    const { fx, jobId, commandId } = await start(kind, { started: true });
    expect((await readJob(jobId)).status).toBe('running');

    await elapse(jobId, commandId, 14 * MINUTE);
    await reap();
    expect((await readJob(jobId)).status).toBe('running');
    await elapse(jobId, commandId, 2 * HOUR);
    await reap();
    const silent = await readJob(jobId);
    expect(silent.status).toBe('failed');
    expect(silent.errorLog).toContain('no agent signal since');

    const snapshotId = `snap-${randomUUID()}`;
    await reply(fx, commandId, kind.result(snapshotId));
    await expectRecordedOnce(kind, jobId, snapshotId);
    // The same answer again changes nothing.
    await reply(fx, commandId, kind.result(snapshotId));
    await expectRecordedOnce(kind, jobId, snapshotId);
  }, TIMEOUT);

  runDb('records the same success once when it arrives twice', async () => {
    const { fx, jobId, commandId } = await start(kind);
    await progress(fx, commandId, 'starting');
    const snapshotId = `snap-${randomUUID()}`;
    await reply(fx, commandId, kind.result(snapshotId));
    await reply(fx, commandId, kind.result(snapshotId));
    await expectRecordedOnce(kind, jobId, snapshotId);
  }, TIMEOUT);

  runDb('keeps a late failure a failure', async () => {
    const { fx, jobId, commandId } = await start(kind);
    await progress(fx, commandId, 'starting');
    await elapse(jobId, commandId, HOUR);
    await reap();
    expect((await readJob(jobId)).status).toBe('failed');
    await deliver(fx, fx, { type: 'command_result', commandId, status: 'failed', error: 'disk full' });
    const { job, snapshots } = await recorded(jobId);
    expect(job.status).toBe('failed');
    expect(snapshots).toHaveLength(0);
  }, TIMEOUT);

  runDb('refuses a late success once the lease has run out, or when there is none', async () => {
    for (const lease of [sql`now() - interval '1 minute'`, sql`NULL`]) {
      const { fx, jobId, commandId } = await start(kind);
      await progress(fx, commandId, 'starting');
      await elapse(jobId, commandId, HOUR);
      await reap();
      await getTestDb().execute(sql`UPDATE backup_jobs SET publish_lease_expires_at = ${lease} WHERE id = ${jobId}`);
      await reply(fx, commandId, kind.result(`snap-${randomUUID()}`));
      const { job, snapshots } = await recorded(jobId);
      expect(job.status).toBe('failed');
      expect(job.errorLog).toContain('publish_lease_expired');
      expect(snapshots).toHaveLength(0);
    }
  }, TIMEOUT);

  runDb('ends after the absolute limit when the helper reports "executing" for ever', async () => {
    const { fx, jobId, commandId } = await start(kind);
    await progress(fx, commandId, 'starting');
    await elapse(jobId, commandId, 23 * HOUR);
    await progress(fx, commandId, 'executing');
    await reap();
    expect((await readJob(jobId)).status).toBe('running');
    await elapse(jobId, commandId, 61 * MINUTE);
    await progress(fx, commandId, 'executing');
    await reap();
    const job = await readJob(jobId);
    expect(job.status).toBe('failed');
    expect(job.errorLog).toContain('no completion after 24h');

    // It finished after all: recorded, as for any job the reaper gave up.
    const snapshotId = `snap-${randomUUID()}`;
    await reply(fx, commandId, kind.result(snapshotId));
    await expectRecordedOnce(kind, jobId, snapshotId);
  }, TIMEOUT);

  runDb('keeps running when only the reply to the command was lost', async () => {
    const { fx, jobId, commandId } = await start(kind);
    await getTestDb().update(backupJobs).set({ lastKeepaliveAt: null }).where(eq(backupJobs.id, jobId));
    await getTestDb().update(deviceCommands).set({ status: 'sent', result: null, completedAt: null, executedAt: new Date() })
      .where(eq(deviceCommands.id, commandId));
    await progress(fx, commandId, 'starting');
    await run(fx, jobId, commandId, 3 * HOUR);
    await withSystemDbAccessContext(() => reapStaleDeviceCommands());
    const [command] = await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, commandId));
    expect(command!.status).toBe('failed');
    const job = await readJob(jobId);
    expect(job.status, job.errorLog ?? '').toBe('running');

    const snapshotId = `snap-${randomUUID()}`;
    await reply(fx, commandId, kind.result(snapshotId));
    await expectRecordedOnce(kind, jobId, snapshotId);
  }, TIMEOUT);

  runDb('is not put back in the queue by a queued reply that arrives after the start', async () => {
    const { fx, jobId, commandId } = await start(kind);
    await getTestDb().update(backupJobs).set({ lastKeepaliveAt: null }).where(eq(backupJobs.id, jobId));
    await getTestDb().update(deviceCommands).set({ status: 'sent', result: null, completedAt: null })
      .where(eq(deviceCommands.id, commandId));
    await progress(fx, commandId, 'starting');
    const started = await readJob(jobId);
    await reply(fx, commandId, { queued: true });
    const job = await readJob(jobId);
    expect(job.status).toBe('running');
    expect(job.startedAt).toEqual(started.startedAt);
  }, TIMEOUT);

  runDb('is held to the no-transfer rule once a byte counter has advanced', async () => {
    const { fx, jobId, commandId } = await start(kind);
    await deliver(fx, fx, { type: 'backup_progress', commandId, progress: { phase: 'uploading', current: 10, total: 100 } });
    expect((await readJob(jobId)).transferredSize).toBe(10);
    await elapse(jobId, commandId, 3 * HOUR);
    await progress(fx, commandId, 'executing');
    await reap();
    const job = await readJob(jobId);
    expect(job.status).toBe('failed');
    expect(job.errorLog).toContain('no data transferred or verified');
  }, TIMEOUT);

  runDb('records an acknowledgement that arrives over HTTP', async () => {
    const { fx, jobId, commandId } = await start(kind);
    // As if nothing had come over the socket.
    await getTestDb().update(backupJobs).set({ lastKeepaliveAt: null }).where(eq(backupJobs.id, jobId));
    await getTestDb().update(deviceCommands).set({ status: 'sent', result: null, completedAt: null })
      .where(eq(deviceCommands.id, commandId));
    const app = httpAgentApp(fx);
    const res = await app.request(`/agents/${fx.agentId}/commands/${commandId}/result`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commandId, status: 'completed', exitCode: 0, durationMs: 1, result: { started: true } }),
    });
    expect(res.status, await res.text()).toBe(200);
    const job = await readJob(jobId);
    expect(job.status).toBe('running');
    expect(job.lastKeepaliveAt).not.toBeNull();
  }, TIMEOUT);

  runDb('keeps an acknowledgement over HTTP when recording it on the job fails in the database', async () => {
    const { fx, commandId } = await start(kind);
    await getTestDb().update(deviceCommands).set({ status: 'sent', result: null, completedAt: null })
      .where(eq(deviceCommands.id, commandId));
    ack.failInDatabase = true;
    const res = await httpAgentApp(fx).request(`/agents/${fx.agentId}/commands/${commandId}/result`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commandId, status: 'completed', exitCode: 0, durationMs: 1, result: { started: true } }),
    });
    expect(res.status, await res.text()).toBe(200);
    const [command] = await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, commandId));
    expect(command!.status).toBe('completed');
  }, TIMEOUT);

  runDb('is not touched by a command sent to an earlier installation of the device', async () => {
    const { fx, jobId, commandId } = await start(kind);
    await elapse(jobId, commandId, 5 * MINUTE);
    const before = await readJob(jobId);
    await sockets.get(fx.agentId)!.onClose({}, fakeWs);
    sockets.delete(fx.agentId);
    await getTestDb().update(devices).set({ installIncarnation: 2, incarnationStartedAt: new Date(), status: 'online' }).where(eq(devices.id, fx.deviceId));
    installs.set(fx.agentId, 2);
    await progress(fx, commandId, 'executing');
    expect(await readJob(jobId)).toEqual(before);
  }, TIMEOUT);

  runDb('waits in the queue until its lease runs out, and its result is refused after that', async () => {
    const { fx, jobId, commandId } = await start(kind);
    await elapse(jobId, commandId, BACKUP_BASE_LEASE_MS_DEFAULT - HOUR);
    await progress(fx, commandId, 'queued');
    await reap();
    expect((await readJob(jobId)).status).toBe('pending');
    await elapse(jobId, commandId, HOUR + MINUTE);
    await progress(fx, commandId, 'queued');
    await reap();
    const job = await readJob(jobId);
    expect(job.status).toBe('failed');
    expect(job.errorLog).toContain('Backup timed out: it was still waiting to start when the time for its result ran out (limit 168h)');
    await reply(fx, commandId, kind.result(`snap-${randomUUID()}`));
    const { job: after, snapshots } = await recorded(jobId);
    expect(after.status).toBe('failed');
    expect(after.errorLog).toContain('publish_lease_expired');
    expect(snapshots).toHaveLength(0);
  }, TIMEOUT);

  runDb('has its 24 hours from the start, not from the request', async () => {
    const { fx, jobId, commandId } = await start(kind);
    for (let day = 0; day < 4; day++) {
      await elapse(jobId, commandId, 24 * HOUR);
      await progress(fx, commandId, 'queued');
      await reap();
    }
    await progress(fx, commandId, 'starting');
    await elapse(jobId, commandId, 10 * HOUR);
    await progress(fx, commandId, 'executing');
    await reap();
    const running = await readJob(jobId);
    expect(running.status, running.errorLog ?? '').toBe('running');
    await elapse(jobId, commandId, 14 * HOUR + MINUTE);
    await progress(fx, commandId, 'executing');
    await reap();
    expect((await readJob(jobId)).errorLog).toContain('no completion after 24h');
  }, TIMEOUT);

  runDb.each([['with', true], ['without', false]] as const)('is not a run of the selection, %s a policy link', async (_name, linked) => {
    const fx = await seed();
    const orgId = fx.env.organization.id;
    let featureLinkId: string | null = null;
    if (linked) {
      const [policy] = await getTestDb().insert(configurationPolicies).values({ orgId, name: 'Backup', status: 'active' })
        .returning({ id: configurationPolicies.id });
      const [link] = await getTestDb().insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'backup' })
        .returning({ id: configPolicyFeatureLinks.id });
      featureLinkId = link!.id;
      config.linkByDevice.set(fx.deviceId, featureLinkId);
    }
    const { jobId, commandId } = await start(kind, { queued: true }, fx);
    expect((await readJob(jobId)).featureLinkId).toBe(featureLinkId);
    const selection = { deviceId: fx.deviceId, configId: config.byDevice.get(fx.deviceId)!, featureLinkId };
    const inSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));
    const nightly = (occurrenceKey: string, createdAt: Date) => inSystem(() => createScheduledBackupJobIfAbsent({
      ...selection, orgId, occurrenceKey, createdAt, dedupeWindowMinutes: 5, helperQueues: true,
    }));
    const runNow = () => inSystem(() => createManualBackupJobIfIdle({ ...selection, orgId, helperQueues: true }));
    const preview = () => inSystem(async () => (await loadActiveBackupSelections(orgId))(selection, true));

    // Queued on the device, then running.
    for (const [i, phase] of ['queued', 'starting'].entries()) {
      await progress(fx, commandId, phase);
      expect(await preview()).toBe(false);
      // An older helper would run the two side by side, so there it counts.
      const older = await inSystem(async () => (await loadActiveBackupSelections(orgId))(selection, false));
      expect(older).toBe(true);
      expect(await inSystem(() => createManualBackupJobIfIdle({ ...selection, orgId, helperQueues: false })))
        .toMatchObject({ created: false, job: { id: jobId } });
      const night = await nightly(`occ-${i}`, new Date(Date.now() - (2 - i) * HOUR));
      expect(night?.created, night?.job.errorLog ?? '').toBe(true);
      // That one IS a run of the selection.
      expect(await preview()).toBe(true);
      expect((await runNow())?.job.id).toBe(night!.job.id);
      await getTestDb().update(backupJobs).set({ status: 'completed' }).where(eq(backupJobs.id, night!.job.id));
      const manual = await runNow();
      expect(manual?.created).toBe(true);
      expect((await nightly(`occ-again-${i}`, new Date(Date.now() - (5 - i) * 24 * HOUR)))?.skippedFor?.id).toBe(manual!.job.id);
      await getTestDb().update(backupJobs).set({ status: 'completed' }).where(eq(backupJobs.id, manual!.job.id));
    }
  }, TIMEOUT);

  runDb('is not touched by another device, or by another command of the same device', async () => {
    const { fx, jobId, commandId } = await start(kind);
    const other = await addDevice(fx.env);
    await elapse(jobId, commandId, 5 * MINUTE);
    const before = await readJob(jobId);

    // Another device names this device's command.
    await progress(fx, commandId, 'executing', other);
    // Another device's own command names this device's job.
    const forged = await getTestDb().insert(deviceCommands).values({
      deviceId: other.deviceId, type: kind.type, targetRole: 'agent', status: 'sent',
      payload: { jobId, backupJobId: jobId },
    }).returning({ id: deviceCommands.id });
    await progress(fx, forged[0]!.id, 'executing', other);
    await deliver(fx, other, { type: 'command_result', commandId: forged[0]!.id, status: 'completed', result: { started: true } });
    // The same device: a command of another type, and one that names no job.
    const mine = await getTestDb().insert(deviceCommands).values([
      { deviceId: fx.deviceId, type: 'mssql_verify', targetRole: 'agent', status: 'sent', payload: { jobId } },
      { deviceId: fx.deviceId, type: kind.type, targetRole: 'agent', status: 'sent', payload: {} },
      { deviceId: fx.deviceId, type: kind.type, targetRole: 'watchdog', status: 'sent', payload: { jobId } },
      { deviceId: fx.deviceId, type: kind.type, targetRole: 'agent', status: 'sent', payload: { jobId: 'not-a-uuid' } },
    ]).returning({ id: deviceCommands.id });
    for (const command of mine) await progress(fx, command.id, 'executing');

    expect(await readJob(jobId)).toEqual(before);

    // A second backup of the same device keeps to its own job.
    const second = await start(kind, { queued: true }, fx);
    await progress(fx, second.commandId, 'executing');
    expect((await readJob(second.jobId)).status).toBe('running');
    expect(await readJob(jobId)).toEqual(before);
  }, TIMEOUT);

  runDb('ends within the dispatch limit when the device never took the command', async () => {
    const { jobId, commandId } = await start(kind);
    // As if the reply had never come.
    await getTestDb().update(backupJobs).set({ lastKeepaliveAt: null }).where(eq(backupJobs.id, jobId));
    await getTestDb().update(deviceCommands).set({ status: 'sent', result: null, completedAt: null })
      .where(eq(deviceCommands.id, commandId));
    await elapse(jobId, commandId, 59 * MINUTE);
    await reap();
    expect((await readJob(jobId)).status).toBe('pending');
    await elapse(jobId, commandId, 2 * MINUTE);
    await reap();
    const job = await readJob(jobId);
    expect(job.status).toBe('failed');
    expect(job.errorLog).toContain('Backup dispatch never completed');
  }, TIMEOUT);

  runDb('ends by the offline rule when the device goes offline in the middle', async () => {
    const { fx, jobId, commandId } = await start(kind);
    await progress(fx, commandId, 'starting');
    await run(fx, jobId, commandId, HOUR);
    await getTestDb().update(devices).set({ status: 'offline', lastSeenAt: new Date(Date.now() - 11 * MINUTE) })
      .where(eq(devices.id, fx.deviceId));
    await elapse(jobId, commandId, 11 * MINUTE);
    await reap();
    const job = await readJob(jobId);
    expect(job.status).toBe('failed');
    expect(job.errorLog).toContain('Device went offline during backup');
  }, TIMEOUT);

  runDb('stays cancelled when it is cancelled in the middle and succeeds afterwards', async () => {
    const { fx, jobId, commandId } = await start(kind);
    await progress(fx, commandId, 'starting');
    await run(fx, jobId, commandId, HOUR);
    const cancelled = await withSystemDbAccessContext(() => cancelBackupJob({
      orgId: fx.env.organization.id, jobId, permissions: undefined,
    }));
    if (!cancelled.ok || cancelled.alreadyCancelled) throw new Error('not cancelled');
    await stopCancelledBackupJob({ cancelled, userId: fx.env.user.id, audit: () => {} });
    await progress(fx, commandId, 'executing');
    await reply(fx, commandId, kind.result(`snap-${randomUUID()}`));
    const { job, snapshots, chains } = await recorded(jobId);
    expect(job.status).toBe('cancelled');
    expect(snapshots).toHaveLength(0);
    expect(chains).toHaveLength(0);
  }, TIMEOUT);

  runDb('started by an AI tool is recorded the same way', async () => {
    const fx = await seed();
    ws.frames = [];
    ws.replies = [];
    ws.helper = (_agentId, frame) => reply(fx, frame.id, { queued: true });
    const registry = new Map<string, AiTool>();
    registerMssqlTools(registry);
    registerHypervTools(registry);
    const orgId = fx.env.organization.id;
    const [session] = await getTestDb().insert(aiSessions).values({
      orgId, userId: fx.env.user.id, model: 'test',
    }).returning({ id: aiSessions.id });
    const auth = {
      principal: { kind: 'user_session' },
      user: { id: fx.env.user.id, email: fx.env.user.email, name: 'Op', isPlatformAdmin: false },
      token: { mfa: true },
      partnerId: fx.env.partner.id,
      orgId,
      scope: 'organization',
      accessibleOrgIds: [orgId],
      orgCondition: (col: never) => eq(col, orgId),
      canAccessOrg: (id: string) => id === orgId,
      canAccessSite: () => true,
      aiOrigin: { kind: 'ai_assistant', sessionId: session!.id },
    } as unknown as AuthContext;
    const ctx: DbAccessContext = {
      scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: fx.env.user.id,
    } as DbAccessContext;
    let input: Record<string, unknown> = { deviceId: fx.deviceId, instance: 'MSSQLSERVER', database: 'AppDb' };
    if (kind.type === 'hyperv_backup') {
      const [vm] = await getTestDb().insert(hypervVms).values({
        orgId, deviceId: fx.deviceId, vmId: randomUUID(), vmName: 'Accounting VM', state: 'Running',
      }).returning({ id: hypervVms.id });
      input = { vmId: vm!.id };
    }
    const tool = registry.get(kind.type === 'mssql_backup' ? 'trigger_mssql_backup' : 'trigger_hyperv_backup')!;
    const answer = JSON.parse(await withDbAccessContext(ctx, () => tool.handler(input, auth)) as string) as
      { backupJobId?: string; commandId?: string; error?: string };
    expect(answer.error).toBeUndefined();
    await vi.waitFor(() => expect(ws.frames).toHaveLength(1), { timeout: 5_000 });
    await Promise.all(ws.replies);

    const jobId = answer.backupJobId!;
    // The agent attests the snapshot only when the payload carries `jobId`.
    expect(ws.frames[0]!.payload.jobId).toBe(jobId);
    const commandId = answer.commandId!;
    const admitted = await readJob(jobId);
    expect(admitted.lastKeepaliveAt).not.toBeNull();
    expect(admitted.publishLeaseExpiresAt).not.toBeNull();
    // Marked as one database or machine, not a run of the policy.
    expect(admitted.modeTargets).toEqual(ON_DEMAND_BACKUP_TARGETS);
    await progress(fx, commandId, 'starting');
    await run(fx, jobId, commandId, 3 * HOUR);
    const snapshotId = `snap-${randomUUID()}`;
    await reply(fx, commandId, kind.result(snapshotId));
    await expectRecordedOnce(kind, jobId, snapshotId);
  }, TIMEOUT);
});

// Their helper does report counters, so silence about them means a wedge.
runDb.each([
  ['manual', 'file'], ['manual', 'system_image'], ['scheduled', 'file'], ['scheduled', 'system_image'],
] as const)('a %s %s job with no counter still falls under the no-transfer rule', async (type, backupType) => {
  const fx = await seed();
  const [job] = await getTestDb().insert(backupJobs).values({
    orgId: fx.env.organization.id, deviceId: fx.deviceId, configId: config.byDevice.get(fx.deviceId)!,
    type, status: 'running', backupType, backupMode: backupType,
    startedAt: new Date(Date.now() - 3 * HOUR), createdAt: new Date(Date.now() - 3 * HOUR), lastKeepaliveAt: new Date(),
  }).returning({ id: backupJobs.id });
  await reap();
  expect((await readJob(job!.id)).errorLog).toContain('no data transferred or verified');
}, TIMEOUT);
