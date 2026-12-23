/**
 * An on-demand SQL Server or Hyper-V backup whose device does not answer in
 * time, on real Postgres: the answer says so and names the job, the job stays
 * open, and the device's late result still completes it through the websocket
 * handler that takes every command result.
 *
 * Two things are stubbed: the socket, which takes the command and stays
 * silent, and the clock, which jumps past the ten minutes that the route waits.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { authMiddleware } from '../../middleware/auth';
import { hypervRoutes } from '../../routes/backup/hyperv';
import { mssqlRoutes } from '../../routes/backup/mssql';
import { WRITE_DESTINATION } from './backupWriteFixtures';
import { setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

type Frame = { id: string; type: string; payload: Record<string, unknown> };
type Socket = 'silent' | 'uncertain' | 'absent';
const ws = vi.hoisted(() => ({
  frames: [] as Frame[],
  socket: 'silent' as Socket,
  /** Runs before the clock jumps, while the route waits. */
  meanwhile: async (_frame: Frame) => {},
  jump: undefined as ReturnType<typeof setTimeout> | undefined,
}));
const config = vi.hoisted(() => ({ byDevice: new Map<string, string>() }));

vi.mock('../../routes/agentWs', async (importOriginal) => {
  const send = vi.fn((_agentId: string, frame: Frame) => {
    ws.frames.push(frame);
    // The wait starts after the last push; end it as eleven silent minutes would.
    clearTimeout(ws.jump);
    ws.jump = setTimeout(async () => {
      await ws.meanwhile(frame);
      const now = Date.now.bind(Date);
      vi.spyOn(Date, 'now').mockImplementation(() => now() + 11 * 60_000);
    }, ws.socket === 'absent' ? 900 : 100); // an absent socket is tried again
    return { silent: 'written', uncertain: 'write_failed', absent: 'not_connected' }[ws.socket];
  });
  return {
    ...(await importOriginal<typeof import('../../routes/agentWs')>()),
    isAgentConnected: vi.fn(() => true),
    sendCommandToAgent: (agentId: string, frame: Frame) => send(agentId, frame) === 'written',
    writeCommandToLocalSocket: send,
  };
});

vi.mock('../../services/featureConfigResolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/featureConfigResolver')>()),
  resolveBackupConfigForDevice: vi.fn(async (deviceId: string) => {
    const configId = config.byDevice.get(deviceId);
    return configId ? { configId, featureLinkId: null } : null;
  }),
}));

const runDb = it.runIf(!!process.env.DATABASE_URL);

function buildApp(): Hono {
  const app = new Hono();
  app.use('*', authMiddleware);
  app.route('/api/v1/backup', mssqlRoutes);
  app.route('/api/v1/backup/hyperv', hypervRoutes);
  return app;
}

async function seed() {
  const env = await setupTestEnvironment({ scope: 'organization', sessionWithSecondFactor: true });
  const deviceId = randomUUID();
  const agentId = `agent-${randomUUID()}`;
  const configId = randomUUID();
  await getTestDb().execute(sql`
    INSERT INTO devices (id, org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version,
                         status, backup_read_protocol_version, backup_write_protocol_version)
    VALUES (${deviceId}, ${env.organization.id}, ${env.site.id}, ${agentId}, 'host-1',
            'windows', '11', 'amd64', '2.0.0', 'online', 1, 1)
  `);
  await getTestDb().execute(sql`
    INSERT INTO backup_configs (id, org_id, name, type, provider, provider_config)
    VALUES (${configId}, ${env.organization.id}, 'Primary', 'file', 's3', ${JSON.stringify(WRITE_DESTINATION)}::jsonb)
  `);
  config.byDevice.set(deviceId, configId);
  return { env, deviceId, agentId };
}

async function one<T>(query: ReturnType<typeof sql>): Promise<T> {
  const rows = await getTestDb().execute(query) as unknown as T[];
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

const ROUTES = [
  {
    name: 'SQL Server',
    path: '/api/v1/backup/mssql/backup',
    body: (deviceId: string) => ({ deviceId, instance: 'MSSQLSERVER', database: 'AppDb' }),
    error: 'The device did not answer in time',
    action: 'mssql.backup',
    metadata: { backupKind: 'mssql_database', instance: 'MSSQLSERVER', database: 'AppDb', backupSubtype: 'full' },
    backupType: 'database',
  },
  {
    name: 'Hyper-V',
    path: '/api/v1/backup/hyperv/backup',
    body: (deviceId: string) => ({ deviceId, vmName: 'Accounting VM', consistencyType: 'application' }),
    error: 'The host did not answer in time',
    action: 'hyperv.backup',
    metadata: { backupKind: 'hyperv_export', vmName: 'Accounting VM' },
    backupType: 'application',
  },
] as const;

describe.each(ROUTES)('a $name backup that the device does not answer in time', (route) => {
  const previous = process.env.PUBLIC_API_URL;
  beforeEach(() => {
    ws.frames = [];
    ws.socket = 'silent';
    ws.meanwhile = async () => {};
    process.env.PUBLIC_API_URL = 'https://api.breeze.example';
    return () => {
      if (previous === undefined) delete process.env.PUBLIC_API_URL;
      else process.env.PUBLIC_API_URL = previous;
    };
  });

  async function start(token: string, deviceId: string) {
    const res = await buildApp().request(route.path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(route.body(deviceId)),
    });
    vi.restoreAllMocks();
    return { res, body: await res.json() as { backupJobId: string } };
  }

  runDb('fails the job at once when no frame left and no device took the command', async () => {
    const { env, deviceId } = await seed();
    ws.socket = 'absent';
    const { res, body } = await start(env.token, deviceId);
    expect(res.status, JSON.stringify(body)).toBe(503);
    expect(body).toMatchObject({ code: 'command_not_sent' });
    expect(await one<object>(sql`SELECT id, status, error_log FROM backup_jobs WHERE device_id = ${deviceId}`))
      .toMatchObject({ id: body.backupJobId, status: 'failed', error_log: expect.stringContaining('never sent') });
    // The row is closed, so no later heartbeat hands the backup out.
    expect(await one<object>(sql`SELECT status FROM device_commands WHERE id = ${ws.frames[0]!.id}`))
      .toMatchObject({ status: 'failed' });
  });

  runDb.each([
    ['the frame may have left', 'uncertain', async () => {}],
    ['a heartbeat took the command meanwhile', 'absent', async (frame: Frame) => {
      await getTestDb().execute(sql`UPDATE device_commands SET status = 'sent', executed_at = now() WHERE id = ${frame.id}`);
    }],
  ] as Array<[string, Socket, (frame: Frame) => Promise<void>]>)('leaves the job open when %s', async (_name, socket, meanwhile) => {
    const { env, deviceId } = await seed();
    ws.socket = socket;
    ws.meanwhile = meanwhile;
    const { res, body } = await start(env.token, deviceId);
    expect(res.status, JSON.stringify(body)).toBe(503);
    expect(body).toMatchObject({ code: 'command_timeout' });
    expect(await one<object>(sql`SELECT id, status FROM backup_jobs WHERE device_id = ${deviceId}`))
      .toMatchObject({ id: body.backupJobId, status: 'pending' });
  });

  runDb('answers 503 with the job, leaves the job open, and a late result completes it', async () => {
    const { env, deviceId, agentId } = await seed();
    const { res, body } = await start(env.token, deviceId);
    expect(res.status, JSON.stringify(body)).toBe(503);
    expect(ws.frames).toHaveLength(1);

    const job = await one<{ id: string; status: string; error_log: string | null; completed_at: Date | null }>(sql`
      SELECT id, status, error_log, completed_at FROM backup_jobs WHERE device_id = ${deviceId}
    `);
    expect(body).toEqual({ error: route.error, code: 'command_timeout', backupJobId: job.id });
    expect(job).toMatchObject({ status: 'pending', error_log: null, completed_at: null });
    const command = await one<{ status: string; result: { status: string } }>(sql`
      SELECT status, result FROM device_commands WHERE id = ${ws.frames[0]!.id}
    `);
    expect(command).toMatchObject({ status: 'failed', result: { status: 'timeout' } });

    // The audit entry is written after the answer; it neither says done nor failed.
    await vi.waitFor(async () => {
      expect(await one<object>(sql`
        SELECT result, details FROM audit_logs WHERE org_id = ${env.organization.id} AND action = ${route.action}
      `)).toMatchObject({ result: 'dispatched', details: { backupJobId: job.id, code: 'command_timeout' } });
    }, { timeout: 5000 });

    // The device answers after all. Imported here: a static import would load the
    // module before the command relay and leave the relay with the real socket.
    const { createAgentWsHandlers } = await import('../../routes/agentWs');
    const socket = { send: () => {} } as unknown as Parameters<ReturnType<typeof createAgentWsHandlers>['onMessage']>[1];
    const handlers = createAgentWsHandlers(agentId, {
      agentId, siteId: env.site.id, installIncarnation: 1, deviceId, orgId: env.organization.id, partnerId: env.partner.id,
    });
    const snapshotId = (ws.frames[0]!.payload.storageSession as { snapshotId: string }).snapshotId;
    await handlers.onOpen({}, socket);
    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: ws.frames[0]!.id,
        status: 'completed',
        // The agent sends its output as an object (toWSCommandResult in the agent).
        result: {
          snapshotId,
          filesBackedUp: 1,
          bytesBackedUp: 4096,
          backupType: route.backupType,
          metadata: route.metadata,
          snapshot: { id: snapshotId, timestamp: '2026-03-31T00:00:00.000Z', size: 4096, files: [] },
        },
      }),
    } as MessageEvent, socket);
    await handlers.onClose({}, socket);

    expect(await one<object>(sql`SELECT status, error_log FROM backup_jobs WHERE id = ${job.id}`))
      .toMatchObject({ status: 'completed', error_log: null });
    expect(await one<object>(sql`SELECT snapshot_id, device_id FROM backup_snapshots WHERE job_id = ${job.id}`))
      .toMatchObject({ snapshot_id: snapshotId, device_id: deviceId });
  });
});
