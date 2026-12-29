/**
 * Requests that wait for a device hold no database transaction meanwhile, on
 * real Postgres with the setting that ends a session whose transaction is idle:
 * every connection of the API's own pool carries a one second
 * `idle_in_transaction_session_timeout`, and the device answers after more than
 * twice that. A route that still held its transaction would lose the connection
 * and answer with a plain 500 for something the device has done.
 *
 * Only the agent's socket is replaced: it takes the command, and the test then
 * completes the `device_commands` row as the agent result handler does. The
 * auth middleware, its list of self-managed routes, the row policies and the
 * wait itself are real.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { sql, type SQL } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createOrganization, createSite, setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const IDLE_TIMEOUT_MS = 1_000;
const DEVICE_TAKES_MS = 2_500;
const LEFT_OPEN_MS = 300;

type Frame = { id: string; type: string; payload: Record<string, unknown> };
const ws = vi.hoisted(() => ({
  frames: [] as Frame[],
  /** What the device does with a command it was sent. */
  device: (_frame: Frame): Promise<void> => Promise.resolve(),
  work: [] as Array<Promise<void>>,
}));

vi.mock('../../routes/agentWs', async (importOriginal) => {
  const send = vi.fn((_agentId: string, frame: Frame) => {
    ws.frames.push(frame);
    ws.work.push(ws.device(frame));
    return 'written';
  });
  return {
    ...(await importOriginal<typeof import('../../routes/agentWs')>()),
    isAgentConnected: vi.fn(() => true),
    sendCommandToAgent: (agentId: string, frame: Frame) => send(agentId, frame) === 'written',
    writeCommandToLocalSocket: send,
  };
});

const runDb = it.runIf(!!process.env.DATABASE_URL);
const previousAppUrl = process.env.DATABASE_URL_APP;
let app: Hono;
let appDb: typeof import('../../db');

beforeAll(async () => {
  if (!process.env.DATABASE_URL) return;
  // The pool opens with the module, so this suite loads the API again with its
  // own connection setting. It is a session setting: nothing else is changed.
  const url = new URL(process.env.DATABASE_URL_APP!);
  url.searchParams.set('idle_in_transaction_session_timeout', String(IDLE_TIMEOUT_MS));
  process.env.DATABASE_URL_APP = url.toString();
  vi.resetModules();
  appDb = await import('../../db');
  const { authMiddleware } = await import('../../middleware/auth');
  const { hypervRoutes } = await import('../../routes/backup/hyperv');
  const { mssqlRoutes } = await import('../../routes/backup/mssql');
  const { systemToolsRoutes } = await import('../../routes/systemTools');
  app = new Hono();
  app.use('/api/v1/backup/*', authMiddleware);
  app.route('/api/v1/backup', mssqlRoutes);
  app.route('/api/v1/backup/hyperv', hypervRoutes);
  app.route('/api/v1/system-tools', systemToolsRoutes);
}, 120_000);

afterAll(async () => {
  if (previousAppUrl === undefined) delete process.env.DATABASE_URL_APP;
  else process.env.DATABASE_URL_APP = previousAppUrl;
  await appDb?.closeDb?.();
});

afterEach(async () => {
  await Promise.allSettled(ws.work);
  ws.frames = [];
  ws.work = [];
  ws.device = () => Promise.resolve();
  vi.restoreAllMocks();
});

async function rows<T = Record<string, unknown>>(query: SQL): Promise<T[]> {
  return await getTestDb().execute(query) as unknown as T[];
}

async function seed(scope: 'organization' | 'partner' = 'organization') {
  const env = await setupTestEnvironment({ scope, sessionWithSecondFactor: true });
  const deviceId = randomUUID();
  const vmId = randomUUID();
  await rows(sql`
    INSERT INTO devices (id, org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version, status)
    VALUES (${deviceId}, ${env.organization.id}, ${env.site.id}, ${`agent-${randomUUID()}`}, 'host-1',
            'windows', '11', 'amd64', '2.0.0', 'online')`);
  await rows(sql`
    INSERT INTO hyperv_vms (id, org_id, device_id, vm_id, vm_name, generation, state)
    VALUES (${vmId}, ${env.organization.id}, ${deviceId}, 'vm-guid-0', 'App VM', 2, 'running')`);
  return { env, orgId: env.organization.id, token: env.token, deviceId, vmId };
}
type Seeded = Awaited<ReturnType<typeof seed>>;

/**
 * Transactions of the API's pool that were left open. A healthy one waits for its
 * client too, for less than a millisecond between two statements, and one look can
 * hit that: the audit entry after a stored result has its own transaction. So only
 * one that has been open for LEFT_OPEN_MS counts. Postgres ends an idle one after
 * IDLE_TIMEOUT_MS, so waiting alone would hide it: the first look finds the old ones,
 * the second those that were open already, the third one that opened just after.
 */
async function transactionsLeftOpen(): Promise<number> {
  const look = async () => {
    const [row] = await rows<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND application_name = 'breeze-api' AND state LIKE 'idle in transaction%'
        AND clock_timestamp() - xact_start >= ${LEFT_OPEN_MS} * interval '1 millisecond'`);
    return row!.n;
  };
  let found = await look();
  for (let again = 0; again < 2 && found === 0; again++) {
    await pause(LEFT_OPEN_MS);
    found = await look();
  }
  return found;
}

const complete = (frame: Frame, stdout: unknown) => rows(sql`
  UPDATE device_commands
  SET status = 'completed', completed_at = now(),
      result = ${JSON.stringify({ status: 'completed', exitCode: 0, stdout: JSON.stringify(stdout), stderr: '' })}::jsonb
  WHERE id = ${frame.id}`);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The device answers with `stdout` after longer than an idle transaction may last. */
function answersLate(stdout: unknown, meanwhile: (frame: Frame) => Promise<unknown> = async () => {}) {
  const seen: { idle?: number; command?: Record<string, unknown>; audit?: Array<Record<string, unknown>> } = {};
  ws.device = async (frame) => {
    await pause(DEVICE_TAKES_MS - 2 * LEFT_OPEN_MS);
    seen.idle = await transactionsLeftOpen();
    [seen.command] = await rows(sql`SELECT type, status, created_by FROM device_commands WHERE id = ${frame.id}`);
    seen.audit = await rows(sql`
      SELECT action, result, org_id FROM audit_logs WHERE details->>'commandId' = ${frame.id}`);
    await meanwhile(frame);
    await complete(frame, stdout);
  };
  return seen;
}

function request(token: string, method: string, path: string, body?: object) {
  return app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

const VM = { id: 'vm-guid-1', name: 'Found VM', generation: 2, state: 'running' };
const storedVms = (deviceId: string) =>
  rows(sql`SELECT vm_name, org_id FROM hyperv_vms WHERE device_id = ${deviceId} AND vm_id = 'vm-guid-1'`);
const storedInstances = (deviceId: string) =>
  rows(sql`SELECT instance_name, org_id FROM sql_instances WHERE device_id = ${deviceId}`);

/** The device leaves for another organization, with the locks in the order that the triggers ask for. */
async function move(
  tx: { execute: (query: SQL) => Promise<unknown> }, s: Seeded, to: { orgId: string; siteId: string },
): Promise<void> {
  await tx.execute(sql`SELECT breeze_partner_export_lock_orgs_exclusive(ARRAY[${s.orgId}, ${to.orgId}]::uuid[])`);
  await tx.execute(sql`DELETE FROM hyperv_vms WHERE device_id = ${s.deviceId}`);
  await tx.execute(sql`UPDATE devices SET org_id = ${to.orgId}, site_id = ${to.siteId} WHERE id = ${s.deviceId}`);
}

/** The device is removed for good: like services/deviceDeletion.ts, its row first and everything in one transaction. */
async function remove(tx: { execute: (query: SQL) => Promise<unknown> }, s: Seeded): Promise<void> {
  await tx.execute(sql`SELECT id FROM devices WHERE id = ${s.deviceId} FOR UPDATE`);
  await tx.execute(sql`UPDATE devices SET status = 'decommissioned' WHERE id = ${s.deviceId}`);
  await tx.execute(sql`DELETE FROM hyperv_vms WHERE device_id = ${s.deviceId}`);
  await tx.execute(sql`DELETE FROM device_commands WHERE device_id = ${s.deviceId}`);
  await tx.execute(sql`DELETE FROM devices WHERE id = ${s.deviceId}`);
}

/** Resolves once the route has the answer and waits for the device row that a test holds: no guess about its speed. */
const routeWaitsForDevice = () => vi.waitFor(async () => {
  const [row] = await rows<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE datname = current_database() AND application_name = 'breeze-api'
      AND wait_event_type = 'Lock' AND query ILIKE '%for key share%'`);
  expect(row!.n).toBe(1);
}, { timeout: 10_000, interval: 50 });

const HYPERV_DISCOVER = {
  name: 'Hyper-V discovery', method: 'POST',
  path: (s: Seeded) => `/api/v1/backup/hyperv/discover/${s.deviceId}`,
  stdout: [VM], stored: storedVms, audit: 'agent.command.hyperv_discover',
  answer: { total: 1, discovery: { outcome: 'stored', found: 1 } },
};
const MSSQL_DISCOVER = {
  name: 'SQL Server discovery', method: 'POST',
  path: (s: Seeded) => `/api/v1/backup/mssql/discover/${s.deviceId}`,
  stdout: [{ name: 'SQLEXPRESS' }], stored: storedInstances, audit: 'agent.command.mssql_discover',
  answer: { discovery: { outcome: 'stored', found: 1 } },
};
const DISCOVERIES = [HYPERV_DISCOVER, MSSQL_DISCOVER];

describe('a request that waits for a device', () => {
  runDb('runs with the short timeout on the connections of the API', async () => {
    const [row] = await appDb.withSystemDbAccessContext(async () =>
      await appDb.db.execute(sql`SHOW idle_in_transaction_session_timeout`)) as unknown as Array<Record<string, string>>;
    expect(row).toEqual({ idle_in_transaction_session_timeout: '1s' });
  });

  // It depends on real time, so a stalled runner gets another try; a wrong check fails each of them.
  runDb('is checked for a transaction left open, not for one between two statements', { retry: 2, timeout: 30_000 }, async () => {
    /** Looks when a transaction has been open for `age`, and leaves it open until `closed`. */
    const lookAt = async (age: number, closed: (looked: Promise<unknown>) => Promise<unknown>) => {
      let looked!: Promise<number>;
      await appDb.withSystemDbAccessContext(async () => {
        await appDb.db.execute(sql`SELECT 1`);
        await pause(age);
        looked = transactionsLeftOpen();
        await closed(looked);
      });
      return looked;
    };
    const soon = () => pause(LEFT_OPEN_MS / 3);
    expect(await lookAt(0, soon)).toBe(0);
    expect(await lookAt(0, (looked) => looked)).toBe(1);
    expect(await lookAt(2 * LEFT_OPEN_MS, soon)).toBe(1); // gone before the second look
  });

  runDb.each([
    ...DISCOVERIES.map((route) => ({ ...route, body: undefined })),
    {
      name: 'Hyper-V checkpoint', method: 'POST',
      path: (s: Seeded) => `/api/v1/backup/hyperv/checkpoints/${s.deviceId}/${s.vmId}`,
      body: { action: 'create', checkpointName: 'before-update' },
      stdout: { created: true }, audit: 'agent.command.hyperv_checkpoint',
      answer: { data: { created: true } },
    },
    {
      name: 'process list', method: 'GET',
      path: (s: Seeded) => `/api/v1/system-tools/devices/${s.deviceId}/processes`,
      body: undefined, audit: null,
      stdout: { processes: [{ pid: 4, name: 'System' }], total: 1, page: 1, limit: 50, totalPages: 1 },
      answer: { data: [{ pid: 4, name: 'System' }], meta: { total: 1 } },
    },
    {
      name: 'file copy', method: 'POST',
      path: (s: Seeded) => `/api/v1/system-tools/devices/${s.deviceId}/files/copy`,
      body: { items: [{ sourcePath: 'C:\\data\\a.txt', destPath: 'C:\\data\\b.txt' }] },
      stdout: { copied: true }, audit: 'agent.command.file_copy',
      answer: { results: [{ destPath: 'C:\\data\\b.txt', status: 'success' }] },
    },
  ])('gives the true answer of a $name that took longer than an idle transaction may last', async (route) => {
    const s = await seed();
    const seen = answersLate(route.stdout);
    const res = await request(s.token, route.method, route.path(s), route.body);
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body).toMatchObject(route.answer);
    expect(ws.frames).toHaveLength(1);
    // While the device worked: no open transaction, and what was sent is on record.
    expect(seen.idle).toBe(0);
    expect(seen.command).toMatchObject({ status: 'sent', created_by: s.env.user.id });
    expect(seen.audit).toEqual(route.audit ? [{ action: route.audit, result: 'dispatched', org_id: s.orgId }] : []);
  }, 30_000);

  runDb('says that it is not known when a device stays silent', async () => {
    const s = await seed();
    ws.device = async () => {
      await pause(DEVICE_TAKES_MS);
      const now = Date.now.bind(Date);
      vi.spyOn(Date, 'now').mockImplementation(() => now() + 3 * 60_000);
    };
    const res = await request(s.token, 'POST', `/api/v1/backup/hyperv/vm-state/${s.deviceId}/${s.vmId}`, { state: 'stop' });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'command_timeout' });
  }, 30_000);
});

describe.each(DISCOVERIES)('a $name reads the device again after the wait', (route) => {
  runDb('and stores the result under the organization of the device', async () => {
    const s = await seed();
    answersLate(route.stdout);
    expect((await request(s.token, 'POST', route.path(s))).status).toBe(200);
    expect(await route.stored(s.deviceId)).toEqual([expect.objectContaining({ org_id: s.orgId })]);
  }, 30_000);

  runDb('and stores nothing when the device moved to another organization', async () => {
    const s = await seed();
    const other = await createOrganization({ partnerId: s.env.partner.id });
    const otherSite = await createSite({ orgId: other.id });
    answersLate(route.stdout, () => getTestDb().transaction(async (tx) => {
      await move(tx, s, { orgId: other.id, siteId: otherSite!.id });
    }));
    const res = await request(s.token, 'POST', route.path(s));
    const text = await res.text();
    expect(res.status, text).toBe(404);
    expect(text).not.toContain('Found VM');
    expect(text).not.toContain('SQLEXPRESS');
    expect(await route.stored(s.deviceId)).toEqual([]);
  }, 30_000);

  runDb('and stores nothing when it moved to an organization that the caller may see too', async () => {
    const s = await seed('partner');
    const other = await createOrganization({ partnerId: s.env.partner.id });
    const otherSite = await createSite({ orgId: other.id });
    const path = `${route.path(s)}?orgId=${s.orgId}`;
    answersLate(route.stdout);
    expect((await request(s.token, 'POST', path)).status).toBe(200);
    const before = await route.stored(s.deviceId);
    expect(before).toHaveLength(1);
    await rows(sql`DELETE FROM sql_instances WHERE device_id = ${s.deviceId}`);

    answersLate(route.stdout, () => getTestDb().transaction((tx) => move(tx, s, { orgId: other.id, siteId: otherSite!.id })));
    const res = await request(s.token, 'POST', path);
    expect(res.status, await res.text()).toBe(404);
    expect(await route.stored(s.deviceId)).toEqual([]);
  }, 30_000);

  runDb('and waits for a move that is under way, then stores nothing', async () => {
    const s = await seed();
    const other = await createOrganization({ partnerId: s.env.partner.id });
    const otherSite = await createSite({ orgId: other.id });
    let moved: Promise<void> | undefined;
    // The answer is there before the move commits. The move locks the row as the real one does.
    answersLate(route.stdout, async () => {
      let locked!: () => void;
      const hasLock = new Promise<void>((resolve) => { locked = resolve; });
      moved = getTestDb().transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM devices WHERE id = ${s.deviceId} FOR UPDATE`);
        locked();
        await routeWaitsForDevice();
        await move(tx, s, { orgId: other.id, siteId: otherSite!.id });
      });
      ws.work.push(moved);
      await hasLock;
    });
    const res = await request(s.token, 'POST', route.path(s));
    await moved;
    expect(res.status, await res.text()).toBe(404);
    expect(await route.stored(s.deviceId)).toEqual([]);
  }, 30_000);

  runDb('and stores nothing when the device was removed before the answer was read', async () => {
    const s = await seed();
    ws.device = async () => {
      await pause(DEVICE_TAKES_MS);
      await getTestDb().transaction((tx) => remove(tx, s));
    };
    const res = await request(s.token, 'POST', route.path(s));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'command_timeout' });
    expect(await route.stored(s.deviceId)).toEqual([]);
  }, 30_000);

  runDb('and waits for a removal that is under way, then stores nothing', async () => {
    const s = await seed();
    ws.device = async (frame) => {
      await pause(DEVICE_TAKES_MS);
      await getTestDb().transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM devices WHERE id = ${s.deviceId} FOR UPDATE`);
        // On another connection: the answer is there, and the removal is not over.
        await complete(frame, route.stdout);
        await routeWaitsForDevice();
        await remove(tx, s);
      });
    };
    const res = await request(s.token, 'POST', route.path(s));
    const text = await res.text();
    expect(res.status, text).toBe(404);
    expect(text).not.toContain('Found VM');
    expect(text).not.toContain('SQLEXPRESS');
    expect(await route.stored(s.deviceId)).toEqual([]);
  }, 30_000);

  runDb('and stores nothing when its organization is no longer active', async () => {
    const s = await seed();
    answersLate(route.stdout, () => rows(sql`UPDATE organizations SET status = 'suspended' WHERE id = ${s.orgId}`));
    const res = await request(s.token, 'POST', route.path(s));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
    expect(await route.stored(s.deviceId)).toEqual([]);
  }, 30_000);
});

describe('the checks before the wait are those of the caller', () => {
  const paths = (s: Seeded): Array<[string, string, object?]> => [
    ['POST', HYPERV_DISCOVER.path(s)],
    ['POST', MSSQL_DISCOVER.path(s)],
    ['POST', `/api/v1/backup/hyperv/checkpoints/${s.deviceId}/${s.vmId}`, { action: 'create' }],
    ['POST', `/api/v1/backup/hyperv/vm-state/${s.deviceId}/${s.vmId}`, { state: 'stop' }],
    ['GET', `/api/v1/system-tools/devices/${s.deviceId}/processes`],
    ['GET', `/api/v1/system-tools/devices/${s.deviceId}/files?path=C%3A%5C`],
    ['POST', `/api/v1/system-tools/devices/${s.deviceId}/files/delete`, { paths: ['C:\\a.txt'] }],
  ];
  const answers = async (s: Seeded, token: string) => {
    const statuses: number[] = [];
    for (const [method, path, body] of paths(s)) statuses.push((await request(token, method, path, body)).status);
    return statuses;
  };

  runDb('a caller of another organization gets "not found", and no command is written', async () => {
    const target = await seed();
    const stranger = await seed();
    expect(await answers(target, stranger.token)).toEqual([404, 404, 404, 404, 404, 404, 404]);
    expect(await rows(sql`SELECT id FROM device_commands WHERE device_id = ${target.deviceId}`)).toEqual([]);
  }, 30_000);

  runDb('a caller limited to another site is refused, and no command is written', async () => {
    const s = await seed();
    const elsewhere = await createSite({ orgId: s.orgId });
    await rows(sql`
      UPDATE organization_users SET site_ids = ARRAY[${elsewhere!.id}]::uuid[] WHERE user_id = ${s.env.user.id}`);
    for (const status of await answers(s, s.token)) expect([403, 404]).toContain(status);
    expect(await rows(sql`SELECT id FROM device_commands WHERE device_id = ${s.deviceId}`)).toEqual([]);
  }, 30_000);

  runDb('a caller without the permission is refused, and no command is written', async () => {
    const s = await seed();
    await rows(sql`DELETE FROM role_permissions WHERE role_id = ${s.env.role.id}`);
    for (const status of await answers(s, s.token)) expect(status).toBe(403);
    expect(await rows(sql`SELECT id FROM device_commands WHERE device_id = ${s.deviceId}`)).toEqual([]);
  }, 30_000);
});

describe('a client that goes away during the wait', () => {
  runDb.each(DISCOVERIES)('leaves no open transaction and no unhandled rejection ($name)', async (route) => {
    const s = await seed();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    try {
      await vi.waitFor(() => expect(server.address()).toBeTruthy());
      const client = new AbortController();
      const seen = answersLate(route.stdout);
      const answer = fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${route.path(s)}`, {
        method: 'POST', headers: { Authorization: `Bearer ${s.token}` }, signal: client.signal,
      });
      const aborted = expect(answer).rejects.toThrow();
      await vi.waitFor(() => expect(ws.frames).toHaveLength(1), { timeout: 10_000 });
      client.abort();
      await aborted;
      // The device answers all the same, and its result is stored.
      await vi.waitFor(async () => expect(await route.stored(s.deviceId)).toHaveLength(1), { timeout: 10_000 });
      expect(seen.idle).toBe(0);
      expect(await transactionsLeftOpen()).toBe(0);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await new Promise((resolve) => server.close(resolve));
    }
  }, 30_000);
});
