import './setup';

import { randomUUID } from 'node:crypto';

import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';

import { withSystemDbAccessContext } from '../../db';
import {
  deploymentResults,
  deviceCommands,
  devicePatches,
  devices,
  patchApprovals,
  patchJobResults,
  patchJobs,
  patches,
  rolePermissions,
  scriptExecutionBatches,
  scriptExecutions,
  scripts,
  softwareCatalog,
  softwareDeployments,
  softwareVersions,
  users,
} from '../../db/schema';
import {
  reapStaleDeviceCommands,
  reapStaleScriptExecutions,
} from '../../jobs/staleCommandReaper';
import { __testOnly as patchExecutorTestOnly } from '../../jobs/patchJobExecutor';
import { propagateCancelledDeviceCommands } from '../../services/commandCancelPropagation';
import { commandResultHandlers } from '../../services/commandResultHandlers';
import { commandsRoutes } from '../../routes/devices/commands';
import { claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { deliveryTtlMs } from '../../services/commandOfflinePolicy';
import { dispatchDeviceCommand } from '../../services/dispatchDeviceCommand';
import { createAccessToken } from '../../services/jwt';
import { clearPermissionCache } from '../../services/permissions';
import { createOrganization, createPartner, createSite, setupTestEnvironment, deviceAgentId } from './db-utils';
import { getTestDb } from './setup';

/**
 * #5128 W1 — real-Postgres proof of the offline work queue's core contract.
 *
 * Every case here is one a mocked unit test cannot decide, because the thing
 * under test IS the SQL: which rows the reaper's two-clock WHERE selects, which
 * rows the claim's `deliver_by` predicate and eligibility filter exclude, and
 * whether a cancel/CAS actually matched a row in the database.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const AGENT_CAPS = {
  peripheralPolicyProtocolVersion: 2,
  rollbackProtocolVersion: 1,
  pamLifetimeProtocolVersion: 2,
} as const;

/**
 * These services are always invoked from inside a DB access context in the
 * running API (a request context, or the reaper worker's own system wrap).
 * Calling them bare here would hit the contextless-access guard, which DENIES
 * rather than bypasses — every query would return zero rows and the assertions
 * below would pass for entirely the wrong reason.
 */
function asSystem<T>(fn: () => Promise<T>): Promise<T> {
  return withSystemDbAccessContext(fn);
}

function claim(deviceId: string) {
  return asSystem(async () => claimPendingCommandsForDevice({ deviceId: deviceId, agentId: await deviceAgentId(deviceId), installIncarnation: 1 }, 10, 'agent', undefined, { ...AGENT_CAPS }));
}

type DeviceStatus = (typeof devices.$inferInsert)['status'];

async function makeDevice(orgId: string, siteId: string, status: DeviceStatus) {
  const [device] = await getTestDb()
    .insert(devices)
    .values({
      orgId,
      siteId,
      agentId: `offline-queue-${randomUUID()}`,
      hostname: `host-${randomUUID().slice(0, 8)}`,
      osType: 'linux',
      osVersion: 'test',
      architecture: 'x64',
      agentVersion: '0.0.0-test',
      status,
    })
    .returning();
  if (!device) throw new Error('device fixture insert failed');
  return device;
}

async function commandRow(id: string) {
  const [row] = await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, id)).limit(1);
  return row;
}

async function countCommandsFor(deviceId: string) {
  const rows = await getTestDb()
    .select({ id: deviceCommands.id })
    .from(deviceCommands)
    .where(eq(deviceCommands.deviceId, deviceId));
  return rows.length;
}

describe('device command offline queue — real PostgreSQL (#5128 W1)', () => {
  let env: Awaited<ReturnType<typeof setupTestEnvironment>>;

  beforeEach(async () => {
    env = await setupTestEnvironment({ scope: 'organization' });
  });

  it('queues against an offline device with a deliver_by and submitted_org_id', async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'offline');

    const before = Date.now();
    const res = await asSystem(() =>
      dispatchDeviceCommand({ deviceId: device.id, type: 'refresh_inventory', userId: env.user.id }),
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.delivery).toBe('queued_offline');

    const row = await commandRow(res.command.id);
    expect(row?.status).toBe('pending');
    expect(row?.submittedOrgId).toBe(env.organization.id);
    expect(row?.deliverBy).toBeInstanceOf(Date);
    // refresh_inventory is a `short` (24 h) TTL class.
    const ttl = row!.deliverBy!.getTime() - before;
    expect(ttl).toBeGreaterThan(deliveryTtlMs('short') - 60_000);
    expect(ttl).toBeLessThan(deliveryTtlMs('short') + 60_000);
  });

  it('a reject-policy dispatch against an offline device creates NO row', async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'offline');

    const res = await asSystem(() =>
      dispatchDeviceCommand({ deviceId: device.id, type: 'list_processes', userId: env.user.id }),
    );

    expect(res).toMatchObject({ ok: false, code: 'device_offline' });
    expect(await countCommandsFor(device.id)).toBe(0);
  });

  it('a queued row survives long past its EXECUTION timeout while deliver_by is in the future', async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'offline');

    // A script with a 300 s execution timeout, created two hours ago. Under the
    // pre-#5128 rule this was reaped as "agent never received the command".
    const [row] = await getTestDb()
      .insert(deviceCommands)
      .values({
        deviceId: device.id,
        type: 'script',
        payload: { timeoutSeconds: 300 },
        status: 'pending',
        createdAt: new Date(Date.now() - 2 * HOUR_MS),
        deliverBy: new Date(Date.now() + 6 * DAY_MS),
        submittedOrgId: env.organization.id,
      })
      .returning();

    expect(await asSystem(() => reapStaleDeviceCommands())).toBe(0);
    expect((await commandRow(row!.id))?.status).toBe('pending');
  });

  it('expires exactly at deliver_by, keeping the timeout acceptance marker', async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'offline');

    const [row] = await getTestDb()
      .insert(deviceCommands)
      .values({
        deviceId: device.id,
        type: 'script',
        payload: { timeoutSeconds: 300 },
        status: 'pending',
        createdAt: new Date(Date.now() - 2 * HOUR_MS),
        deliverBy: new Date(Date.now() - 1000),
        submittedOrgId: env.organization.id,
      })
      .returning();

    expect(await asSystem(() => reapStaleDeviceCommands())).toBeGreaterThanOrEqual(1);

    const after = await commandRow(row!.id);
    expect(after?.status).toBe('failed');
    // `status` STAYS 'timeout': that literal is the discriminator
    // `commandAcceptsAgentResultCondition` uses to let a genuinely late agent
    // result overwrite a server-side timeout. The delivery clock is recorded in
    // `reason`/`clock` instead.
    expect(after?.result).toMatchObject({
      status: 'timeout',
      reason: 'not_delivered_before_deadline',
      clock: 'delivery',
      timedOutBy: 'server',
    });
  });

  it('the script execution is failed only by propagation, never by its own reaper', async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'offline');
    const [script] = await getTestDb()
      .insert(scripts)
      .values({
        orgId: env.organization.id,
        name: 'Offline Queue Script',
        osTypes: ['linux'],
        language: 'bash',
        content: 'true',
        timeoutSeconds: 300,
      })
      .returning();

    async function seed(deliverBy: Date) {
      const [execution] = await getTestDb()
        .insert(scriptExecutions)
        .values({
          scriptId: script!.id,
          deviceId: device.id,
          orgId: env.organization.id,
          status: 'queued',
          createdAt: new Date(Date.now() - 2 * HOUR_MS),
        })
        .returning();
      const [command] = await getTestDb()
        .insert(deviceCommands)
        .values({
          deviceId: device.id,
          type: 'script',
          payload: { timeoutSeconds: 300, executionId: execution!.id },
          status: 'pending',
          createdAt: new Date(Date.now() - 2 * HOUR_MS),
          deliverBy,
          submittedOrgId: env.organization.id,
        })
        .returning();
      return { execution: execution!, command: command! };
    }

    // 1. Still waiting for the device: the SCRIPT reaper must not touch it. Its
    //    own 300 s execution timeout lapsed 2 h ago, so before #5128 this
    //    execution was failed under a command that was legitimately waiting.
    const waiting = await seed(new Date(Date.now() + 6 * DAY_MS));
    expect(await asSystem(() => reapStaleScriptExecutions())).toBe(0);
    const [waitingExec] = await getTestDb()
      .select()
      .from(scriptExecutions)
      .where(eq(scriptExecutions.id, waiting.execution.id))
      .limit(1);
    expect(waitingExec?.status).toBe('queued');

    // 2. Past its deadline: the COMMAND reaper expires it and propagates.
    const expired = await seed(new Date(Date.now() - 1000));
    await asSystem(() => reapStaleDeviceCommands());
    const [expiredExec] = await getTestDb()
      .select()
      .from(scriptExecutions)
      .where(eq(scriptExecutions.id, expired.execution.id))
      .limit(1);
    expect(expiredExec?.status).toBe('failed');
    expect(expiredExec?.errorMessage).toContain('did not reconnect');
  });

  it('a heartbeat claim after the device comes online delivers the row exactly once', async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'offline');
    const res = await asSystem(() =>
      dispatchDeviceCommand({ deviceId: device.id, type: 'refresh_inventory', userId: env.user.id }),
    );
    expect(res.ok).toBe(true);

    await getTestDb().update(devices).set({ status: 'online' }).where(eq(devices.id, device.id));

    const first = await claim(device.id);
    expect(first.map((c) => c.type)).toEqual(['refresh_inventory']);
    expect(first[0]?.status).toBe('sent');

    expect(await claim(device.id)).toEqual([]);
  });

  it('a row past its deliver_by is NOT claimed — the reaper owns it', async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'online');
    await getTestDb().insert(deviceCommands).values({
      deviceId: device.id,
      type: 'refresh_inventory',
      payload: {},
      status: 'pending',
      deliverBy: new Date(Date.now() - 1000),
      submittedOrgId: env.organization.id,
    });

    expect(await claim(device.id)).toEqual([]);
  });

  it('a device that moved org has its queued rows cancelled at claim, never delivered', async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'online');
    const res = await asSystem(() =>
      dispatchDeviceCommand({
        deviceId: device.id,
        type: 'refresh_inventory',
        userId: env.user.id,
        preferHeartbeat: true,
      }),
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const otherPartner = await createPartner({ name: `Other Partner ${randomUUID().slice(0, 8)}` });
    const otherOrg = await createOrganization({
      partnerId: otherPartner.id,
      name: `Other Org ${randomUUID().slice(0, 8)}`,
    });
    const otherSite = await createSite({ orgId: otherOrg.id });
    await getTestDb()
      .update(devices)
      .set({ orgId: otherOrg.id, siteId: otherSite.id })
      .where(eq(devices.id, device.id));

    expect(await claim(device.id)).toEqual([]);

    const after = await commandRow(res.command.id);
    expect(after?.status).toBe('cancelled');
    expect(after?.result).toMatchObject({ reason: 'device_moved_org' });
  });

  it('a reboot is held while other work is claimable, then claimed once the queue drains', async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'online');

    const [inventory] = await getTestDb()
      .insert(deviceCommands)
      .values({
        deviceId: device.id,
        type: 'refresh_inventory',
        payload: {},
        status: 'pending',
        createdAt: new Date(Date.now() - 60_000),
        deliverBy: new Date(Date.now() + HOUR_MS),
        submittedOrgId: env.organization.id,
      })
      .returning();
    const [reboot] = await getTestDb()
      .insert(deviceCommands)
      .values({
        deviceId: device.id,
        type: 'reboot',
        payload: {},
        status: 'pending',
        createdAt: new Date(Date.now() - 30_000),
        deliverBy: new Date(Date.now() + HOUR_MS),
        submittedOrgId: env.organization.id,
      })
      .returning();

    const first = await claim(device.id);
    expect(first.map((c) => c.id)).toEqual([inventory!.id]);
    expect((await commandRow(reboot!.id))?.status).toBe('pending');

    // While the inventory command is still in flight (`sent`), the barrier holds.
    expect(await claim(device.id)).toEqual([]);

    await getTestDb()
      .update(deviceCommands)
      .set({ status: 'completed', completedAt: new Date() })
      .where(eq(deviceCommands.id, inventory!.id));

    const third = await claim(device.id);
    expect(third.map((c) => c.id)).toEqual([reboot!.id]);
  });

  it('POST /devices/:id/commands/:commandId/cancel cancels once, then 409s', async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'offline');
    const res = await asSystem(() =>
      dispatchDeviceCommand({ deviceId: device.id, type: 'refresh_inventory', userId: env.user.id }),
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const app = new Hono();
    app.route('/devices', commandsRoutes);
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

    const url = `/devices/${device.id}/commands/${res.command.id}/cancel`;
    const first = await app.request(url, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ status: 'cancelled' });

    const after = await commandRow(res.command.id);
    expect(after?.status).toBe('cancelled');
    expect(after?.result).toMatchObject({ reason: 'user_cancelled' });

    const second = await app.request(url, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    expect(second.status).toBe(409);
  });

  // #14905: queued reboots each run at the next check-in.
  it('refuses a second reboot while one waits, and takes one again once none does', async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'offline');
    const other = await makeDevice(env.organization.id, env.site.id, 'offline');
    const elsewhere = await createOrganization({ partnerId: env.partner.id });
    const app = new Hono();
    app.route('/devices', commandsRoutes);
    const token = await createAccessToken({
      sub: env.user.id, email: env.user.email, roleId: env.role.id, orgId: env.organization.id,
      partnerId: env.partner.id, scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
    });
    const post = (path: string, body: unknown) => app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    const reboot = () => post(`/devices/${device.id}/commands`, { type: 'reboot' });
    const change = (id: string, values: Partial<typeof deviceCommands.$inferInsert>) =>
      getTestDb().update(deviceCommands).set(values).where(eq(deviceCommands.id, id));

    // Another waiting command does not count.
    expect((await post(`/devices/${device.id}/commands`, { type: 'shutdown' })).status).toBe(201);
    const first = await reboot();
    expect(first.status).toBe(201);
    const { id } = await first.json() as { id: string };

    const second = await reboot();
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ code: 'ALREADY_PENDING', commandId: id });

    const bulk = await post('/devices/bulk/commands', { deviceIds: [device.id, other.id], type: 'reboot' });
    expect(bulk.status).toBe(201);
    expect(await bulk.json()).toMatchObject({
      commands: [{ deviceId: other.id }],
      failed: [],
      skipped: [{ deviceId: device.id, code: 'ALREADY_PENDING', commandId: id }],
    });

    // Past its deadline, queued for another organization, or handed over: it waits no more.
    await change(id, { deliverBy: new Date(Date.now() - 1000) });
    const afterDeadline = await reboot();
    expect(afterDeadline.status).toBe(201);
    const { id: next } = await afterDeadline.json() as { id: string };
    await change(next, { submittedOrgId: elsewhere.id });
    const afterMove = await reboot();
    expect(afterMove.status).toBe(201);
    const { id: last } = await afterMove.json() as { id: string };
    expect((await reboot()).status).toBe(409);
    await change(last, { status: 'sent' });
    expect((await reboot()).status).toBe(201);
  });

  it('a cancelled row is never claimed afterwards', async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'online');
    const [row] = await getTestDb()
      .insert(deviceCommands)
      .values({
        deviceId: device.id,
        type: 'refresh_inventory',
        payload: {},
        status: 'cancelled',
        completedAt: new Date(),
        deliverBy: new Date(Date.now() + HOUR_MS),
        submittedOrgId: env.organization.id,
      })
      .returning();

    expect(await claim(device.id)).toEqual([]);
    expect((await commandRow(row!.id))?.status).toBe('cancelled');
  });

  it('legacy pending rows (deliver_by NULL) keep the old created_at + execution-timeout rule', async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'offline');
    const [row] = await getTestDb()
      .insert(deviceCommands)
      .values({
        deviceId: device.id,
        type: 'script',
        payload: { timeoutSeconds: 300 },
        status: 'pending',
        createdAt: new Date(Date.now() - 2 * HOUR_MS),
        deliverBy: null,
        submittedOrgId: null,
      })
      .returning();

    expect(await asSystem(() => reapStaleDeviceCommands())).toBeGreaterThanOrEqual(1);
    const after = await commandRow(row!.id);
    expect(after?.status).toBe('failed');
    expect(after?.result).toMatchObject({ status: 'timeout' });
  });

  it('a legacy row with a NULL submitted_org_id is still claimable (no false org-drift cancel)', async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'online');
    await getTestDb().insert(deviceCommands).values({
      deviceId: device.id,
      type: 'refresh_inventory',
      payload: {},
      status: 'pending',
      deliverBy: null,
      submittedOrgId: null,
    });

    const claimed = await claim(device.id);
    expect(claimed.map((c) => c.type)).toEqual(['refresh_inventory']);
  });

  it('a decommissioned device gets no new commands and its pending work is not delivered', async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'online');
    const res = await asSystem(() =>
      dispatchDeviceCommand({
        deviceId: device.id,
        type: 'refresh_inventory',
        userId: env.user.id,
        preferHeartbeat: true,
      }),
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    await getTestDb().update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, device.id));

    const refused = await asSystem(() =>
      dispatchDeviceCommand({ deviceId: device.id, type: 'refresh_inventory', userId: env.user.id }),
    );
    expect(refused).toMatchObject({ ok: false, code: 'device_decommissioned' });

    expect(await claim(device.id)).toEqual([]);
    const after = await commandRow(res.command.id);
    expect(after?.status).toBe('cancelled');
    expect(after?.result).toMatchObject({ reason: 'device_lifecycle' });
  });

  it('the partial deliver_by index exists, so the reaper scan never seq-scans device_commands', async () => {
    const rows = await getTestDb().execute(sql`
      SELECT indexdef FROM pg_indexes
      WHERE tablename = 'device_commands' AND indexname = 'idx_device_commands_deliver_by'
    `);
    const list = rows as unknown as Array<{ indexdef: string }>;
    expect(list).toHaveLength(1);
    expect(list[0]!.indexdef).toContain('deliver_by');
    // Partial: a full index over every row would defeat the point of keeping
    // 7-day rows out of the two-minute rescan.
    expect(list[0]!.indexdef).toContain('WHERE');
    expect(list[0]!.indexdef).toContain('pending');
  });

  it('device_commands still has NO org_id column — submitted_org_id must not reclassify the table', async () => {
    const rows = await getTestDb().execute(sql`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'device_commands' AND column_name = 'org_id'
    `);
    expect(rows as unknown as unknown[]).toHaveLength(0);
  });

  it('the seam refuses an unregistered command type before touching the database', async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'online');
    await expect(
      asSystem(() =>
        dispatchDeviceCommand({ deviceId: device.id, type: 'not_a_real_command_type', userId: env.user.id }),
      ),
    ).rejects.toThrow(/COMMAND_OFFLINE_POLICY_REGISTRY/);
    expect(await countCommandsFor(device.id)).toBe(0);
  });

  it('an inactive requester has their queued work cancelled at claim', async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'online');
    const res = await asSystem(() =>
      dispatchDeviceCommand({
        deviceId: device.id,
        type: 'refresh_inventory',
        userId: env.user.id,
        preferHeartbeat: true,
      }),
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // Positive control: without a recorded requester this test would pass for
    // the wrong reason (eligibility skips rows whose created_by is NULL).
    expect((await commandRow(res.command.id))?.createdBy).toBe(env.user.id);

    await getTestDb().update(users).set({ status: 'disabled' }).where(eq(users.id, env.user.id));

    expect(await claim(device.id)).toEqual([]);
    const after = await commandRow(res.command.id);
    expect(after?.status).toBe('cancelled');
    expect(after?.result).toMatchObject({ reason: 'requester_inactive' });
  });

  it('a queued script is cancelled at claim once its requester loses scripts:execute, without being disabled', async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'online');
    const [command] = await getTestDb()
      .insert(deviceCommands)
      .values({
        deviceId: device.id,
        type: 'script',
        payload: { timeoutSeconds: 300 },
        status: 'pending',
        submittedOrgId: env.organization.id,
        createdBy: env.user.id,
      })
      .returning();

    // Requester still active — this is a role downgrade, not an offboarding.
    // Revoking the wildcard grant simulates demotion to a read-only role.
    await getTestDb().delete(rolePermissions).where(eq(rolePermissions.roleId, env.role.id));
    await clearPermissionCache(env.user.id);

    expect(await claim(device.id)).toEqual([]);
    const after = await commandRow(command!.id);
    expect(after?.status).toBe('cancelled');
    expect(after?.result).toMatchObject({ reason: 'scope_changed' });
  });

  it('the cancel-on-event predicate spares in-flight work', async () => {
    // Mirrors the org-move / decommission cancel the routes write, exercised
    // directly so the SQL predicate (status='pending' only) is proven against a
    // real table rather than a chainable mock.
    const device = await makeDevice(env.organization.id, env.site.id, 'online');
    const [pending] = await getTestDb()
      .insert(deviceCommands)
      .values({
        deviceId: device.id,
        type: 'refresh_inventory',
        payload: {},
        status: 'pending',
        deliverBy: new Date(Date.now() + HOUR_MS),
        submittedOrgId: env.organization.id,
      })
      .returning();
    const [alreadySent] = await getTestDb()
      .insert(deviceCommands)
      .values({
        deviceId: device.id,
        type: 'script',
        payload: {},
        status: 'sent',
        executedAt: new Date(),
        deliverBy: new Date(Date.now() + HOUR_MS),
        submittedOrgId: env.organization.id,
      })
      .returning();

    await getTestDb()
      .update(deviceCommands)
      .set({
        status: 'cancelled',
        completedAt: new Date(),
        result: { status: 'cancelled', reason: 'device_moved_org' },
      })
      .where(and(eq(deviceCommands.deviceId, device.id), eq(deviceCommands.status, 'pending')));

    expect((await commandRow(pending!.id))?.status).toBe('cancelled');
    // An in-flight command is NOT cancelled — it is already on the machine.
    expect((await commandRow(alreadySent!.id))?.status).toBe('sent');
  });

  it('cancel-on-event terminalises the OWNING script execution, not just the command', async () => {
    // The regression this pins: the org-move / decommission sweeps cancel the
    // device_commands row directly. A cancelled command is terminal, so the
    // command reaper (which scans only pending/sent) never revisits it — if the
    // sweep does not propagate, the script_executions row hangs `queued`
    // forever with nothing left to resolve it. That is exactly the silent death
    // this feature exists to remove.
    const device = await makeDevice(env.organization.id, env.site.id, 'offline');
    const [script] = await getTestDb()
      .insert(scripts)
      .values({
        orgId: env.organization.id,
        name: 'Cancel Propagation Script',
        osTypes: ['linux'],
        language: 'bash',
        content: 'true',
        timeoutSeconds: 300,
      })
      .returning();
    const [execution] = await getTestDb()
      .insert(scriptExecutions)
      .values({
        scriptId: script!.id,
        deviceId: device.id,
        orgId: env.organization.id,
        status: 'queued',
      })
      .returning();
    const [command] = await getTestDb()
      .insert(deviceCommands)
      .values({
        deviceId: device.id,
        type: 'script',
        payload: { timeoutSeconds: 300, executionId: execution!.id },
        status: 'pending',
        deliverBy: new Date(Date.now() + HOUR_MS),
        submittedOrgId: env.organization.id,
      })
      .returning();

    const completedAt = new Date();
    await asSystem(async () => {
      await getTestDb()
        .update(deviceCommands)
        .set({
          status: 'cancelled',
          completedAt,
          result: { status: 'cancelled', reason: 'device_moved_org' },
        })
        .where(and(eq(deviceCommands.deviceId, device.id), eq(deviceCommands.status, 'pending')));
      await propagateCancelledDeviceCommands(
        [{ id: command!.id, type: 'script', payload: { executionId: execution!.id } }],
        completedAt,
      );
    });

    const [after] = await getTestDb()
      .select()
      .from(scriptExecutions)
      .where(eq(scriptExecutions.id, execution!.id))
      .limit(1);
    expect(after?.status).toBe('cancelled');
    expect(after?.errorMessage).toContain('Cancelled before the device received it');
  });

  it('the script reaper reports a cancelled command as cancelled, not as agent silence', async () => {
    // Downstream of the same defect: without the `cancelled` arm the reaper
    // stamped "no response from agent" on a command the agent was never asked
    // to run.
    const device = await makeDevice(env.organization.id, env.site.id, 'offline');
    const [script] = await getTestDb()
      .insert(scripts)
      .values({
        orgId: env.organization.id,
        name: 'Cancelled Diagnosis Script',
        osTypes: ['linux'],
        language: 'bash',
        content: 'true',
        timeoutSeconds: 300,
      })
      .returning();
    const [execution] = await getTestDb()
      .insert(scriptExecutions)
      .values({
        scriptId: script!.id,
        deviceId: device.id,
        orgId: env.organization.id,
        status: 'queued',
        createdAt: new Date(Date.now() - 2 * HOUR_MS),
      })
      .returning();
    await getTestDb().insert(deviceCommands).values({
      deviceId: device.id,
      type: 'script',
      payload: { timeoutSeconds: 300, executionId: execution!.id },
      status: 'cancelled',
      completedAt: new Date(),
      createdAt: new Date(Date.now() - 2 * HOUR_MS),
      submittedOrgId: env.organization.id,
    });

    await asSystem(() => reapStaleScriptExecutions());

    const [after] = await getTestDb()
      .select()
      .from(scriptExecutions)
      .where(eq(scriptExecutions.id, execution!.id))
      .limit(1);
    expect(after?.status).toBe('cancelled');
    expect(after?.errorMessage).not.toContain('no response from agent');
  });

  it("the script reaper recovers the outcome of its own device's command only", async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'offline');
    const otherDevice = await makeDevice(env.organization.id, env.site.id, 'online');
    const createdAt = new Date(Date.now() - 2 * HOUR_MS);

    const [script] = await getTestDb()
      .insert(scripts)
      .values({
        orgId: env.organization.id,
        name: 'Recovered Outcome Script',
        osTypes: ['linux'],
        language: 'bash',
        content: 'true',
        timeoutSeconds: 300,
      })
      .returning();

    async function reapedStatus(commandDeviceId: string) {
      const [execution] = await getTestDb()
        .insert(scriptExecutions)
        .values({
          scriptId: script!.id,
          deviceId: device.id,
          orgId: env.organization.id,
          status: 'queued',
          createdAt,
        })
        .returning();
      await getTestDb().insert(deviceCommands).values({
        deviceId: commandDeviceId,
        type: 'script',
        payload: { timeoutSeconds: 300, executionId: execution!.id },
        status: 'completed',
        result: { status: 'completed' },
        createdAt,
        completedAt: new Date(),
        submittedOrgId: env.organization.id,
      });
      await asSystem(() => reapStaleScriptExecutions());
      const [after] = await getTestDb()
        .select()
        .from(scriptExecutions)
        .where(eq(scriptExecutions.id, execution!.id))
        .limit(1);
      return after?.status;
    }

    expect(await reapedStatus(device.id)).toBe('completed');
    expect(await reapedStatus(otherDevice.id)).toBe('timeout');
  });

  it('a claim-time cancel terminalises the OWNING deployment_results row, not just the command', async () => {
    // The gap this pins: `partitionClaimable` cancels the device_commands row
    // directly. A cancelled command is TERMINAL, so the command reaper (which
    // scans only pending/sent) never revisits it — without propagation inside
    // the claim transaction the deployment_results row hangs `pending` forever
    // and the Software page shows an install that is neither running nor done.
    const device = await makeDevice(env.organization.id, env.site.id, 'offline');

    // `software_deployments_one_target_chk` requires EXACTLY one of
    // software_version_id / install_method_id, so the fixture needs a real
    // catalog + version behind it.
    const [catalog] = await getTestDb()
      .insert(softwareCatalog)
      .values({ orgId: env.organization.id, name: `Claim Cancel App ${randomUUID().slice(0, 8)}` })
      .returning();
    const [version] = await getTestDb()
      .insert(softwareVersions)
      .values({ catalogId: catalog!.id, version: '1.0.0', s3Key: 'installers/app.exe' })
      .returning();

    const [deployment] = await getTestDb()
      .insert(softwareDeployments)
      .values({
        orgId: env.organization.id,
        name: 'Claim Cancel Deployment',
        softwareVersionId: version!.id,
        deploymentType: 'install',
        targetType: 'device',
        targetIds: [device.id],
        scheduleType: 'immediate',
      })
      .returning();

    const [command] = await getTestDb()
      .insert(deviceCommands)
      .values({
        deviceId: device.id,
        type: 'software_install',
        payload: { deploymentId: deployment!.id, s3Key: 'installers/app.exe' },
        status: 'pending',
        deliverBy: new Date(Date.now() + DAY_MS),
        submittedOrgId: env.organization.id,
      })
      .returning();

    const [result] = await getTestDb()
      .insert(deploymentResults)
      .values({
        deploymentId: deployment!.id,
        deviceId: device.id,
        status: 'pending',
        deviceCommandId: command!.id,
      })
      .returning();

    // Move the device out from under the queued install.
    const otherPartner = await createPartner({ name: `Other Partner ${randomUUID().slice(0, 8)}` });
    const otherOrg = await createOrganization({
      partnerId: otherPartner.id,
      name: `Other Org ${randomUUID().slice(0, 8)}`,
    });
    const otherSite = await createSite({ orgId: otherOrg.id });
    await getTestDb()
      .update(devices)
      .set({ orgId: otherOrg.id, siteId: otherSite.id })
      .where(eq(devices.id, device.id));

    expect(await claim(device.id)).toEqual([]);

    const after = await commandRow(command!.id);
    expect(after?.status).toBe('cancelled');
    expect(after?.result).toMatchObject({ reason: 'device_moved_org' });

    const [resultAfter] = await getTestDb()
      .select()
      .from(deploymentResults)
      .where(eq(deploymentResults.id, result!.id))
      .limit(1);
    expect(resultAfter?.status).toBe('cancelled');
    expect(resultAfter?.errorMessage).toBe('Cancelled before the device received it');
  });

  it('a delivery expiry advances the owning script_execution_batches counters and terminalises the batch', async () => {
    // #5128 review round 2 (I). Only `reapStaleScriptExecutions` used to keep
    // these counters. Once a propagation path terminalised an execution, that
    // reaper's selector (`pending|queued|running`) never revisited it, so
    // `devicesCompleted + devicesFailed` could never reach `devicesTargeted`
    // and the batch stayed non-terminal FOREVER — a bulk run stuck at "running"
    // with nothing left able to finish it.
    const device = await makeDevice(env.organization.id, env.site.id, 'offline');
    const [script] = await getTestDb()
      .insert(scripts)
      .values({
        orgId: env.organization.id,
        name: 'Batch Expiry Script',
        osTypes: ['linux'],
        language: 'bash',
        content: 'true',
        timeoutSeconds: 300,
      })
      .returning();

    // Two-device batch whose OTHER device already succeeded, so this expiry is
    // the last outstanding one.
    const [batch] = await getTestDb()
      .insert(scriptExecutionBatches)
      .values({
        scriptId: script!.id,
        orgId: env.organization.id,
        devicesTargeted: 2,
        devicesCompleted: 1,
        devicesFailed: 0,
        status: 'running',
      })
      .returning();

    const [execution] = await getTestDb()
      .insert(scriptExecutions)
      .values({
        scriptId: script!.id,
        deviceId: device.id,
        orgId: env.organization.id,
        status: 'queued',
      })
      .returning();

    await getTestDb().insert(deviceCommands).values({
      deviceId: device.id,
      type: 'script',
      payload: { timeoutSeconds: 300, executionId: execution!.id, batchId: batch!.id },
      status: 'pending',
      createdAt: new Date(Date.now() - 2 * HOUR_MS),
      deliverBy: new Date(Date.now() - 1000),
      submittedOrgId: env.organization.id,
    });

    expect(await asSystem(() => reapStaleDeviceCommands())).toBeGreaterThanOrEqual(1);

    const [batchAfter] = await getTestDb()
      .select()
      .from(scriptExecutionBatches)
      .where(eq(scriptExecutionBatches.id, batch!.id))
      .limit(1);
    expect(batchAfter?.devicesFailed).toBe(1);
    expect(batchAfter?.devicesCompleted).toBe(1);
    // 1 + 1 >= devicesTargeted, and one failed, so the batch is terminal.
    expect(batchAfter?.status).toBe('failed');
    expect(batchAfter?.completedAt).toBeInstanceOf(Date);

    // Running the reaper again must NOT double-count: the execution is already
    // terminal, so the shared helper's CAS matches zero rows.
    await asSystem(() => reapStaleScriptExecutions());
    const [batchTwice] = await getTestDb()
      .select()
      .from(scriptExecutionBatches)
      .where(eq(scriptExecutionBatches.id, batch!.id))
      .limit(1);
    expect(batchTwice?.devicesFailed).toBe(1);
  });

});

/**
 * #5128 W3 — the patch half of the offline queue, against real Postgres.
 *
 * These are the parts a mocked-db test cannot decide: whether the `queued`
 * enum value exists, whether the counters actually move in the database, and
 * whether the job's completion guard really keeps a job open while a device is
 * still waiting to reconnect.
 */
describe('patch installs for offline devices — real PostgreSQL (#5128 W3)', () => {
  let env: Awaited<ReturnType<typeof setupTestEnvironment>>;

  beforeEach(async () => {
    env = await setupTestEnvironment({ scope: 'organization' });
  });

  async function makePatch(requiresReboot: boolean) {
    const [patch] = await getTestDb()
      .insert(patches)
      .values({
        source: 'microsoft',
        externalId: `KB${randomUUID().slice(0, 8)}`,
        title: 'W3 offline queue patch',
        requiresReboot,
      })
      .returning();
    if (!patch) throw new Error('patch fixture insert failed');
    return patch;
  }

  async function makeJob(deviceId: string) {
    const [job] = await getTestDb()
      .insert(patchJobs)
      .values({
        orgId: env.organization.id,
        name: 'W3 offline queue job',
        status: 'running',
        patches: { ringId: null, autoApprove: {} },
        targets: {
          deviceIds: [deviceId],
          deployment: { rebootPolicy: 'never', offlineBehavior: 'queue' },
          scheduleNextOccurrenceAt: new Date(Date.now() + 6 * HOUR_MS).toISOString(),
        },
        devicesTotal: 1,
        devicesPending: 1,
      })
      .returning();
    if (!job) throw new Error('patch job fixture insert failed');
    return job;
  }

  async function jobRow(jobId: string) {
    const [row] = await getTestDb().select().from(patchJobs).where(eq(patchJobs.id, jobId)).limit(1);
    return row;
  }

  async function resultRows(jobId: string) {
    return getTestDb()
      .select()
      .from(patchJobResults)
      .where(eq(patchJobResults.jobId, jobId));
  }

  /**
   * Approves the patch for the device's partner and records it as pending on the
   * device, which is what `resolveApprovedPatchesForDevice` reads.
   */
  async function approveForDevice(deviceId: string, patchId: string) {
    await getTestDb().insert(devicePatches).values({
      deviceId,
      patchId,
      orgId: env.organization.id,
      status: 'pending',
      // What an agent's scan always sends for a Windows update: its title and
      // a category. Without them the ring's feature-update policy holds the
      // row until the device reports.
      reportedTitle: 'W3 offline queue patch',
      reportedCategory: 'security',
    });
    await getTestDb().insert(patchApprovals).values({
      partnerId: env.partner.id,
      patchId,
      status: 'approved',
      approvedAt: new Date(),
    });
  }

  it('leaves an offline device queued and the job running', async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'offline');
    const patch = await makePatch(false);
    const job = await makeJob(device.id);
    await approveForDevice(device.id, patch.id);

    const outcome = (await asSystem(() =>
      patchExecutorTestOnly.processExecuteDevice({
        type: 'execute-patch-job-device',
        patchJobId: job.id,
        deviceId: device.id,
        orgId: env.organization.id,
      }),
    )) as { kind?: string; commandId?: string };

    // processExecuteDevice returns the discriminated union from
    // prepareDeviceExecution — the queued arm is `kind: 'queued'`.
    expect(outcome.kind).toBe('queued');
    expect(outcome.commandId).toBeTruthy();

    // The install is a real, persisted, deliverable row — not a skip.
    const [command] = await getTestDb()
      .select()
      .from(deviceCommands)
      .where(and(eq(deviceCommands.deviceId, device.id), eq(deviceCommands.type, 'install_patches')))
      .limit(1);
    expect(command?.status).toBe('pending');
    expect(command?.deliverBy).toBeInstanceOf(Date);
    // min(7d standard TTL, ~6h to the next occurrence) — the occurrence wins.
    expect(command!.deliverBy!.getTime()).toBeLessThan(Date.now() + DAY_MS);
    expect((command?.payload as { patchJobId?: string })?.patchJobId).toBe(job.id);

    const rows = await resultRows(job.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('queued');

    const after = await jobRow(job.id);
    expect(after?.devicesPending).toBe(0);
    expect(after?.devicesQueued).toBe(1);
    // The whole point of OD-9: unfinished patching is never reported as done.
    expect(after?.status).toBe('running');
  });

  // A device that starts after the 35-minute completion check (more devices than
  // the worker concurrency) was counted as failed there. Its install gets a row
  // for its result to land on, and the device is counted once.
  it('a device that starts after the completion check waits like the others, and is counted once', async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'offline');
    const patch = await makePatch(false);
    const job = await makeJob(device.id);
    await approveForDevice(device.id, patch.id);
    // What the completion check leaves while another device is still queued:
    // the pending device counted failed, devices_pending zeroed, job running.
    await getTestDb()
      .update(patchJobs)
      .set({ devicesTotal: 2, devicesPending: 0, devicesFailed: 1, devicesQueued: 1 })
      .where(eq(patchJobs.id, job.id));

    expect(await executeFor(job.id, device.id)).toMatchObject({ kind: 'queued' });

    expect((await installsOf(device.id)).map((row) => row.status)).toEqual(['pending']);
    expect((await resultRows(job.id)).map((row) => row.status)).toEqual(['queued']);
    expect(await jobRow(job.id)).toMatchObject({
      status: 'running',
      devicesPending: 0,
      devicesQueued: 2,
      devicesFailed: 0,
      devicesCompleted: 0,
    });
  });

  // #14042 review. A job that was cancelled while the device was prepared
  // refuses the offline hand-off. The install it just wrote in the same
  // transaction must not commit live, or the device installs on reconnect for a
  // job that no longer tracks it.
  it('a refused offline hand-off leaves no deliverable install behind', async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'offline');
    const patch = await makePatch(false);
    const job = await makeJob(device.id);
    await approveForDevice(device.id, patch.id);

    // The cancel lands between the write of the install and the hand-off.
    await getTestDb().execute(sql.raw(`
      CREATE OR REPLACE FUNCTION test_cancel_patch_job() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $f$
      BEGIN UPDATE patch_jobs SET status = 'cancelled' WHERE id = '${job.id}'; RETURN NEW; END $f$`));
    await getTestDb().execute(sql.raw(`
      CREATE TRIGGER test_cancel_patch_job AFTER INSERT ON device_commands
      FOR EACH ROW WHEN (NEW.type = 'install_patches') EXECUTE FUNCTION test_cancel_patch_job()`));
    try {
      expect(await executeFor(job.id, device.id)).toMatchObject({ kind: 'error', error: 'job_timed_out_device' });
    } finally {
      await getTestDb().execute(sql.raw('DROP TRIGGER test_cancel_patch_job ON device_commands'));
      await getTestDb().execute(sql.raw('DROP FUNCTION test_cancel_patch_job()'));
    }

    const commands = await installsOf(device.id);
    expect(commands).toHaveLength(1);
    expect(commands[0]?.status).toBe('cancelled');
    expect(commands[0]?.completedAt).toBeInstanceOf(Date);

    // Nothing for the device to claim when it reconnects.
    await getTestDb().update(devices).set({ status: 'online' }).where(eq(devices.id, device.id));
    const claimed = await claim(device.id);
    expect(claimed.filter((c) => c.type === 'install_patches')).toHaveLength(0);
    expect(await resultRows(job.id)).toHaveLength(0);
    expect(await jobRow(job.id)).toMatchObject({ status: 'cancelled', devicesQueued: 0 });
  });

  const executeFor = (patchJobId: string, deviceId: string) => asSystem(() =>
    patchExecutorTestOnly.processExecuteDevice({ type: 'execute-patch-job-device', patchJobId, deviceId, orgId: env.organization.id }),
  ) as Promise<{ kind?: string; error?: string }>;
  const installsOf = (deviceId: string) => getTestDb()
    .select()
    .from(deviceCommands)
    .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.type, 'install_patches')));

  it("records an offline device as skipped when the policy says 'skip'", async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'offline');
    const patch = await makePatch(false);
    const job = await makeJob(device.id);
    await getTestDb()
      .update(patchJobs)
      .set({
        targets: {
          deviceIds: [device.id],
          deployment: { rebootPolicy: 'never', offlineBehavior: 'skip' },
        },
      })
      .where(eq(patchJobs.id, job.id));
    await approveForDevice(device.id, patch.id);

    await asSystem(() =>
      patchExecutorTestOnly.processExecuteDevice({
        type: 'execute-patch-job-device',
        patchJobId: job.id,
        deviceId: device.id,
        orgId: env.organization.id,
      }),
    );

    expect(await countCommandsFor(device.id)).toBe(0);
    const rows = await resultRows(job.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('skipped');
    expect(rows[0]?.errorMessage).toBe('device_offline');

    const after = await jobRow(job.id);
    expect(after?.devicesQueued).toBe(0);
    expect(after?.status).toBe('completed');
  });

  it('finalises the device and completes the job when the agent result finally arrives', async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'offline');
    const patch = await makePatch(false);
    const job = await makeJob(device.id);
    await approveForDevice(device.id, patch.id);

    const outcome = (await asSystem(() =>
      patchExecutorTestOnly.processExecuteDevice({
        type: 'execute-patch-job-device',
        patchJobId: job.id,
        deviceId: device.id,
        orgId: env.organization.id,
      }),
    )) as { kind?: string; commandId?: string };
    const commandId = outcome.commandId!;

    // The device reconnects days later and reports through the shared registry —
    // the same entry both transports dispatch on.
    const handler = commandResultHandlers.install_patches;
    expect(handler).toBeDefined();
    const command = (await commandRow(commandId))!;
    await asSystem(() =>
      handler!({
        agentId: device.agentId!,
        command,
        commandId,
        result: { status: 'completed', exitCode: 0 } as never,
        resolvedDeviceId: device.id,
        stdout: JSON.stringify({
          success: true,
          installedCount: 1,
          failedCount: 0,
          rebootRequired: false,
          results: [{ id: patch.id, externalId: patch.externalId, status: 'installed' }],
        }),
      }),
    );

    const rows = await resultRows(job.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('completed');

    const after = await jobRow(job.id);
    expect(after?.devicesQueued).toBe(0);
    expect(after?.devicesCompleted).toBe(1);
    expect(after?.status).toBe('completed');
    expect(after?.completedAt).toBeInstanceOf(Date);
  });

  it('does not double-count when a second result arrives for the same device', async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'offline');
    const patch = await makePatch(false);
    const job = await makeJob(device.id);
    await approveForDevice(device.id, patch.id);

    const outcome = (await asSystem(() =>
      patchExecutorTestOnly.processExecuteDevice({
        type: 'execute-patch-job-device',
        patchJobId: job.id,
        deviceId: device.id,
        orgId: env.organization.id,
      }),
    )) as { commandId?: string };
    const commandId = outcome.commandId!;
    const command = (await commandRow(commandId))!;

    const send = () =>
      asSystem(() =>
        commandResultHandlers.install_patches!({
          agentId: device.agentId!,
          command,
          commandId,
          result: { status: 'completed', exitCode: 0 } as never,
          resolvedDeviceId: device.id,
          stdout: JSON.stringify({
            success: true,
            installedCount: 1,
            failedCount: 0,
            rebootRequired: false,
            results: [{ id: patch.id, externalId: patch.externalId, status: 'installed' }],
          }),
        }),
      );

    await send();
    await send();

    const after = await jobRow(job.id);
    // One device, one increment. A second decrement would drive devicesQueued
    // negative and strand the job.
    expect(after?.devicesCompleted).toBe(1);
    expect(after?.devicesQueued).toBe(0);
    expect(after?.devicesPending).toBe(0);
  });

  it('fails a queued device whose delivery deadline passes, through the reaper', async () => {
    const device = await makeDevice(env.organization.id, env.site.id, 'offline');
    const patch = await makePatch(false);
    const job = await makeJob(device.id);
    await approveForDevice(device.id, patch.id);

    const outcome = (await asSystem(() =>
      patchExecutorTestOnly.processExecuteDevice({
        type: 'execute-patch-job-device',
        patchJobId: job.id,
        deviceId: device.id,
        orgId: env.organization.id,
      }),
    )) as { commandId?: string };

    // Pull the delivery deadline into the past; the device never came back.
    await getTestDb()
      .update(deviceCommands)
      .set({ deliverBy: new Date(Date.now() - 1000) })
      .where(eq(deviceCommands.id, outcome.commandId!));

    expect(await asSystem(() => reapStaleDeviceCommands())).toBeGreaterThanOrEqual(1);

    const rows = await resultRows(job.id);
    expect(rows[0]?.status).toBe('failed');
    const after = await jobRow(job.id);
    expect(after?.devicesQueued).toBe(0);
    expect(after?.devicesFailed).toBe(1);
    expect(after?.status).toBe('failed');
  });
});
