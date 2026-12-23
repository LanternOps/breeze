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
const ws = vi.hoisted(() => ({ frames: [] as Frame[] }));
const config = vi.hoisted(() => ({ byDevice: new Map<string, string>() }));

vi.mock('../../routes/agentWs', async (importOriginal) => {
  const send = vi.fn((_agentId: string, frame: Frame) => {
    ws.frames.push(frame);
    // The wait starts after the push; end it as eleven silent minutes would.
    const now = Date.now.bind(Date);
    setTimeout(() => { vi.spyOn(Date, 'now').mockImplementation(() => now() + 11 * 60_000); }, 100);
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
    process.env.PUBLIC_API_URL = 'https://api.breeze.example';
    return () => {
      if (previous === undefined) delete process.env.PUBLIC_API_URL;
      else process.env.PUBLIC_API_URL = previous;
    };
  });

  runDb('answers 503 with the job, leaves the job open, and a late result completes it', async () => {
    const { env, deviceId, agentId } = await seed();
    const res = await buildApp().request(route.path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(route.body(deviceId)),
    });
    vi.restoreAllMocks();
    const body = await res.json() as { backupJobId: string };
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
