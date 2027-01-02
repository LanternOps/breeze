// A step of a DR run sends each device its restore once, wherever a worker
// stops: before the tick commits, after it, while it sends, or beside a second
// worker. And a run that waited too long starts nothing more. Real Postgres and
// the real worker function; the socket is the only thing replaced.
import './setup';

import { randomUUID } from 'node:crypto';
import { DelayedError } from 'bullmq';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const wire = vi.hoisted(() => ({ send: vi.fn(), offered: [] as string[] }));
vi.mock('../../services/agentCommandRelay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/agentCommandRelay')>()),
  dispatchCommandToAgent: wire.send,
}));
vi.mock('../../services/recoveryAuthorizationSubject', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/recoveryAuthorizationSubject')>()),
  authorizeQueuedRecoveryWork: vi.fn(async () => undefined),
}));
vi.mock('../../services/commandDelivery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/commandDelivery')>()),
  refreshPayloadForDelivery: vi.fn(async (_type: string, payload: Record<string, unknown>) => payload),
}));

import { withSystemDbAccessContext } from '../../db';
import { auditLogs, backupConfigs, backupJobs, backupSnapshots, bareMetalRecoveries, deviceCommands, devices, drExecutions, drPlanGroups, drPlans } from '../../db/schema';
import { processDrExecutionReconcileJob } from '../../jobs/drExecutionWorker';
import { runStaleCommandReaperCycle } from '../../jobs/staleCommandReaper';
import { cancelBareMetalRecovery } from '../../services/bareMetalRecoveryService';
import { reconcileDrExecution } from '../../services/drExecutionService';
import { cancelWaitingDrWork } from '../../services/drRunStop';
import { clearStatementFaults, failWritesOn } from './caughtQueryFaults';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const dbCase = it.runIf(!!process.env.DATABASE_URL);
const MINUTE = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);

type Entry = Record<string, unknown>;
type RunSeed = {
  status?: string;
  startedAt?: Date;
  createdAt?: Date;
  authorizationCheckedAt?: Date;
  results?: (groups: Array<typeof drPlanGroups.$inferSelect>) => Entry;
};

describe('a step of a DR run is sent once', () => {
  let orgId: string;
  let deviceIds: string[];

  beforeEach(async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'backup_vm_restore_new');
    wire.send.mockReset().mockResolvedValue({ status: 'delivered' });
    if (!process.env.DATABASE_URL) return;
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    orgId = org.id;
    const rows = await getTestDb().insert(devices).values([1, 2].map((n) => ({
      orgId, siteId: site.id, agentId: `dr-once-${n}-${randomUUID().slice(0, 8)}`, hostname: `dr-once-${n}`,
      osType: 'windows' as const, osVersion: '11', architecture: 'x86_64', agentVersion: 'test', status: 'online' as const,
      backupReadProtocolVersion: 99, backupIntegrityProtocolVersion: 99,
    }))).returning({ id: devices.id });
    deviceIds = rows.map((row) => row.id);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  async function seedRun(
    seed: RunSeed = {}, steps = 1, restoreConfig: Record<string, unknown> = { commandType: 'vm_restore_from_backup', sourceSnapshotId: randomUUID() },
    targets = deviceIds,
  ) {
    const testDb = getTestDb();
    const [plan] = await testDb.insert(drPlans).values({ orgId, name: `DR ${randomUUID()}`, status: 'active' }).returning({ id: drPlans.id });
    const groups = await testDb.insert(drPlanGroups).values(Array.from({ length: steps }, (_, sequence) => ({
      planId: plan!.id, orgId, name: `Step ${sequence + 1}`, sequence, devices: targets,
      restoreConfig,
    }))).returning();
    groups.sort((a, b) => a.sequence - b.sequence);
    const [run] = await testDb.insert(drExecutions).values({
      planId: plan!.id, orgId, executionType: 'failover', status: seed.status ?? 'pending', startedAt: seed.startedAt ?? new Date(),
      createdAt: seed.createdAt ?? new Date(),
      results: { definition: { version: 1, planId: plan!.id, orgId, groups }, ...seed.results?.(groups) },
      authorizationPrincipalKind: 'api_key', authorizationPrincipalId: randomUUID(), authorizationGrantRevision: 'grant',
      authorizationState: 'authorized', authorizationCheckedAt: seed.authorizationCheckedAt ?? new Date(),
    }).returning({ id: drExecutions.id });
    return { id: run!.id, groups };
  }

  /** One turn of the worker. A run that goes on ends in BullMQ's DelayedError. */
  async function turn(executionId: string): Promise<void> {
    await processDrExecutionReconcileJob({
      id: `dr-execution-${executionId}`, name: 'reconcile-execution', token: 'token',
      data: { type: 'reconcile-execution', executionId, meta: { actorType: 'system', actorId: null, source: 'test' } },
      moveToDelayed: async () => undefined, updateData: async () => undefined,
    } as never).catch((error: unknown) => { if (!(error instanceof DelayedError)) throw error; });
  }
  const run = async (id: string) => (await getTestDb().select().from(drExecutions).where(eq(drExecutions.id, id)))[0]!;
  const commandsOf = async (id: string) => getTestDb().select().from(deviceCommands)
    .where(sql`${deviceCommands.payload}->>'drExecutionId' = ${id}`);
  const perDevice = async (id: string) => {
    const count = new Map(deviceIds.map((deviceId) => [deviceId, 0]));
    for (const command of await commandsOf(id)) count.set(command.deviceId, (count.get(command.deviceId) ?? 0) + 1);
    return [...count.values()];
  };
  const recordedIds = async (id: string) =>
    ((await run(id)).results as { queuedCommands: Array<{ commandId: string }> }).queuedCommands.map((entry) => entry.commandId).sort();

  dbCase('sends each device one command and stores its id with the step', async () => {
    const { id } = await seedRun();
    await turn(id);
    const commands = await commandsOf(id);
    expect(await perDevice(id)).toEqual([1, 1]);
    expect(await recordedIds(id)).toEqual(commands.map((command) => command.id).sort());
    expect(wire.send).toHaveBeenCalledTimes(2);
    expect(await run(id)).toMatchObject({ status: 'running' });
  });

  // The page shows a stopped run by its stored results: a device that was sent its restore was under way.
  dbCase('stores every device it sent as running, so a run stopped right after it does not read as never begun', async () => {
    const { id, groups } = await seedRun({}, 2);
    await turn(id);
    await getTestDb().update(drExecutions).set({ status: 'aborted', completedAt: new Date() }).where(eq(drExecutions.id, id));
    await withSystemDbAccessContext(async () => cancelWaitingDrWork(await run(id), randomUUID()));
    await turn(id);
    const { groupResults } = (await run(id)).results as { groupResults: Array<{ groupId: string; status: string; devices: Array<{ id: string; status: string }> }> };
    expect(groupResults.map(({ groupId, status, devices: list }) => ({ groupId, status, devices: list.map((device) => device.status) }))).toEqual([
      { groupId: groups[0]!.id, status: 'running', devices: ['running', 'running'] },
      { groupId: groups[1]!.id, status: 'pending', devices: ['pending', 'pending'] },
    ]);
    expect(await perDevice(id)).toEqual([1, 1]);
  });

  dbCase('a worker that dies before its transaction ends leaves nothing, and the next turn sends once', async () => {
    const { id } = await seedRun();
    await expect(withSystemDbAccessContext(async () => {
      await reconcileDrExecution(id);
      throw new Error('worker killed before commit');
    })).rejects.toThrow('worker killed');
    expect(await commandsOf(id)).toHaveLength(0);
    expect(wire.send).not.toHaveBeenCalled();

    await turn(id);
    expect(await perDevice(id)).toEqual([1, 1]);
  });

  dbCase('a worker that dies after its transaction and before it sends leaves one waiting command', async () => {
    const { id } = await seedRun();
    await withSystemDbAccessContext(() => reconcileDrExecution(id));
    expect(await perDevice(id)).toEqual([1, 1]);
    // They wait for the next contact of the device, and not for long.
    for (const command of await commandsOf(id)) {
      expect(command.status).toBe('pending');
      expect(command.deliverBy!.getTime() - Date.now()).toBeGreaterThan(0);
      expect(command.deliverBy!.getTime() - Date.now()).toBeLessThanOrEqual(15 * MINUTE);
    }
    for (let i = 0; i < 3; i += 1) await turn(id);
    expect(await perDevice(id)).toEqual([1, 1]);
  });

  dbCase('waits 15 minutes at most for its device, whatever the setting for other commands says', async () => {
    vi.stubEnv('DEVICE_COMMAND_QUEUE_LIVE_ONLY_TTL_MINUTES', '240');
    const { id } = await seedRun();
    await withSystemDbAccessContext(() => reconcileDrExecution(id));
    const commands = await commandsOf(id);
    expect(commands).toHaveLength(2);
    for (const command of commands) expect(command.deliverBy!.getTime() - command.createdAt.getTime()).toBeLessThanOrEqual(15 * MINUTE + 5_000);
  });

  dbCase('a turn that fails after it wrote a command leaves no audit of it', async () => {
    const audits = async () => getTestDb().select().from(auditLogs).where(eq(auditLogs.action, 'agent.command.vm_restore_from_backup'));
    const { id } = await seedRun();
    await expect(withSystemDbAccessContext(async () => {
      await reconcileDrExecution(id);
      throw new Error('worker killed before commit');
    })).rejects.toThrow('worker killed');
    await turn(id);
    await vi.waitFor(async () => expect(await audits()).toHaveLength(2));
    const written = (await commandsOf(id)).map((command) => command.id).sort();
    expect((await audits()).map((row) => (row.details as { commandId: string }).commandId).sort()).toEqual(written);
  });

  dbCase('a worker that dies between two sends sends neither again', async () => {
    const { id } = await seedRun();
    wire.send.mockResolvedValueOnce({ status: 'delivered' }).mockRejectedValueOnce(new Error('worker killed while sending'));
    await turn(id).catch(() => undefined);
    for (let i = 0; i < 3; i += 1) await turn(id);
    expect(await perDevice(id)).toEqual([1, 1]);
    expect(wire.send).toHaveBeenCalledTimes(2);
  });

  dbCase('two workers on one run at the same time send once', async () => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const { id } = await seedRun();
      await Promise.all([turn(id), turn(id), turn(id)]);
      expect(await perDevice(id)).toEqual([1, 1]);
      expect(await recordedIds(id)).toHaveLength(2);
    }
  });

  dbCase('a stop that meets a turn leaves no command that can still go out', async () => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const { id } = await seedRun();
      // As the stop route does it (routes/dr.ts): the row it ends says what to cancel.
      const stop = async () => {
        const [stopped] = await getTestDb().update(drExecutions).set({ status: 'aborted', completedAt: new Date() })
          .where(eq(drExecutions.id, id)).returning();
        await withSystemDbAccessContext(() => cancelWaitingDrWork(stopped!, randomUUID()));
      };
      const reconcile = () => withSystemDbAccessContext(() => reconcileDrExecution(id));
      // The first round has a fixed order, so that there is something to cancel.
      if (attempt === 0) { await reconcile(); await stop(); } else await Promise.all([reconcile(), stop()]);
      expect(await run(id)).toMatchObject({ status: 'aborted' });
      const commands = await commandsOf(id);
      if (attempt === 0) expect(commands).toHaveLength(2);
      expect(commands.filter((command) => command.status !== 'cancelled')).toEqual([]);
    }
  });

  describe('a run that an earlier version started', () => {
    // It sent after its transaction and stored each id in a second one.
    async function sentButNotStored(createdAt: Date, sent: string[]) {
      const seeded = await seedRun({
        status: 'running', startedAt: createdAt, authorizationCheckedAt: createdAt,
        results: ([group]) => ({ dispatchStatus: 'running', activeGroupId: group!.id, queuedCommands: [], failedDispatches: [] }),
      });
      for (const deviceId of sent) {
        await getTestDb().insert(deviceCommands).values({
          deviceId, type: 'vm_restore_from_backup', status: 'sent', executedAt: createdAt, createdAt, submittedOrgId: orgId,
          payload: { drExecutionId: seeded.id, drGroupId: seeded.groups[0]!.id, executionType: 'failover' },
        });
      }
      return seeded;
    }

    dbCase('takes over the commands that were sent and never stored', async () => {
      const { id } = await sentButNotStored(ago(2 * MINUTE), deviceIds);
      for (let i = 0; i < 3; i += 1) await turn(id);
      expect(await perDevice(id)).toEqual([1, 1]);
      expect(await recordedIds(id)).toHaveLength(2);
      expect(wire.send).not.toHaveBeenCalled();
      expect(await run(id)).toMatchObject({ status: 'running' });
    });

    dbCase('waits while the earlier version may still be sending, then ends the devices it never reached', async () => {
      const { id } = await sentButNotStored(ago(MINUTE), [deviceIds[0]!]);
      await turn(id);
      expect(await perDevice(id)).toEqual([1, 0]);
      expect(await run(id)).toMatchObject({ status: 'running', results: { failedDispatches: [] } });

      const late = await sentButNotStored(ago(6 * MINUTE), [deviceIds[0]!]);
      await turn(late.id);
      expect(await perDevice(late.id)).toEqual([1, 0]);
      expect(await run(late.id)).toMatchObject({ results: { failedDispatches: [{ deviceId: deviceIds[1], error: expect.stringContaining('was not sent') }] } });

      // Its one real command answers; the run then ends instead of turning for ever.
      await getTestDb().update(deviceCommands).set({ status: 'completed', completedAt: new Date(), result: { status: 'completed' } })
        .where(sql`${deviceCommands.payload}->>'drExecutionId' = ${late.id}`);
      await turn(late.id);
      expect(await run(late.id)).toMatchObject({ status: 'failed' });
      expect(wire.send).not.toHaveBeenCalled();
    });

    dbCase('does not start a step again that was started and left without any command', async () => {
      const { id } = await sentButNotStored(ago(6 * MINUTE), []);
      for (let i = 0; i < 3; i += 1) await turn(id);
      expect(await commandsOf(id)).toHaveLength(0);
      expect(await run(id)).toMatchObject({ status: 'failed' });
    });
  });

  describe('a command that an earlier version wrote and nobody has collected', () => {
    // It has no deadline. An API of that version would still give it out a day later.
    async function waiting(values: Partial<typeof deviceCommands.$inferInsert>) {
      const [row] = await getTestDb().insert(deviceCommands).values({
        deviceId: deviceIds[0]!, type: 'vm_restore_from_backup', status: 'pending', createdAt: ago(5 * MINUTE), ...values,
      }).returning({ id: deviceCommands.id });
      return async () => (await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, row!.id)))[0]!;
    }

    dbCase('gets the deadline and the organization of its run from the sweep, and expires by it', async () => {
      const { id, groups } = await seedRun({ status: 'running' });
      const [recovery] = await getTestDb().insert(bareMetalRecoveries).values({
        orgId, deviceId: deviceIds[1]!, executingDeviceId: deviceIds[0]!, drExecutionId: id, drGroupId: groups[0]!.id, identity: 'new', status: 'created',
        codeHash: randomUUID(), codeExpiresAt: new Date(), nonceHash: randomUUID(),
      }).returning({ id: bareMetalRecoveries.id });
      const payload = { drExecutionId: id, drGroupId: groups[0]!.id, executionType: 'failover' };
      const restore = await waiting({ payload });
      const rebuild = await waiting({ type: 'bare_metal_rebuild', payload: { recoveryId: recovery!.id }, submittedOrgId: orgId });
      const old = await waiting({ payload, createdAt: ago(3 * 60 * MINUTE) });
      const sent = await waiting({ payload, status: 'sent', executedAt: ago(4 * MINUTE) });
      const byHand = await waiting({ payload: { snapshotId: 'x' } });
      const other = await waiting({ type: 'script', payload: { drExecutionId: id } });

      await runStaleCommandReaperCycle();
      for (const read of [restore, rebuild]) {
        const row = await read();
        expect(row).toMatchObject({ status: 'pending', submittedOrgId: orgId });
        expect(row.deliverBy!.getTime() - row.createdAt.getTime()).toBe(15 * MINUTE);
      }
      for (const read of [sent, byHand, other]) expect(await read()).toMatchObject({ deliverBy: null, submittedOrgId: null });

      await runStaleCommandReaperCycle();
      expect((await old()).status).not.toBe('pending');
      expect(await restore()).toMatchObject({ status: 'pending' });
    });
  });

  dbCase('a run that a person stops while the sweep gives its old command a deadline: the person does not wait for the sweep', async () => {
    const { id, groups } = await seedRun({ status: 'running', createdAt: ago(15 * 24 * 60 * MINUTE), startedAt: ago(15 * 24 * 60 * MINUTE) });
    const [command] = await getTestDb().insert(deviceCommands).values({
      deviceId: deviceIds[0]!, type: 'vm_restore_from_backup', status: 'pending', createdAt: ago(MINUTE),
      payload: { drExecutionId: id, drGroupId: groups[0]!.id, executionType: 'failover' },
    }).returning({ id: deviceCommands.id });
    let sweep!: Promise<unknown>;
    // The order of the abort: the run, then its commands (routes/dr.ts).
    await getTestDb().transaction(async (tx) => {
      // Shorter than the deadlock check of Postgres, which would end one of the two.
      await tx.execute(sql`SET LOCAL lock_timeout = '500ms'`);
      await tx.update(drExecutions).set({ status: 'aborted', completedAt: new Date() }).where(eq(drExecutions.id, id));
      sweep = runStaleCommandReaperCycle();
      await vi.waitFor(async () => {
        const [waiting] = await getTestDb().execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE 'update "dr_executions"%'`);
        expect(waiting!.n).toBe(1);
      }, { timeout: 10_000 });
      await tx.update(deviceCommands).set({ status: 'cancelled' }).where(eq(deviceCommands.id, command!.id));
    });
    expect(await sweep).toMatchObject({ drExecutions: 0 });
    expect(await run(id)).toMatchObject({ status: 'aborted' });
    expect((await commandsOf(id))[0]).toMatchObject({ status: 'cancelled', deliverBy: expect.any(Date) });
  });

  describe('a rebuild that an earlier version prepared and did not send', () => {
    // It created the recovery in its transaction and sent the host's command after it.
    dbCase.each(['created', 'failed'] as const)('ends the device when its recovery is %s', async (status) => {
      const { id, groups } = await seedRun({
        status: 'running', startedAt: ago(6 * MINUTE), authorizationCheckedAt: ago(6 * MINUTE),
        results: ([group]) => ({ dispatchStatus: 'running', activeGroupId: group!.id, queuedCommands: [], failedDispatches: [] }),
      }, 1, { commandType: 'bare_metal_rebuild' });
      const [target, host] = deviceIds;
      const [recovery] = await getTestDb().insert(bareMetalRecoveries).values({
        orgId, deviceId: target!, executingDeviceId: host!, drExecutionId: id, drGroupId: groups[0]!.id, identity: 'new', status,
        codeHash: randomUUID(), codeExpiresAt: new Date(), nonceHash: randomUUID(), createdAt: ago(6 * MINUTE),
      }).returning({ id: bareMetalRecoveries.id });
      await turn(id);
      expect(await run(id)).toMatchObject({ results: { failedDispatches: expect.arrayContaining([expect.objectContaining({ deviceId: target })]) } });
      const [after] = await getTestDb().select().from(bareMetalRecoveries).where(eq(bareMetalRecoveries.id, recovery!.id));
      expect(after!.status).toBe('failed');
      expect(wire.send).not.toHaveBeenCalled();
    });
  });

  describe('a device whose command ends without an answer', () => {
    type Ended = { status: 'failed' | 'cancelled'; result: Record<string, unknown> } | null;
    const cases: Array<[string, Ended, RegExp]> = [
      ['was not collected in time', { status: 'failed', result: { status: 'failed', error: 'Device did not collect the command in time' } }, /did not collect/],
      ['was cancelled at delivery', { status: 'cancelled', result: { status: 'cancelled', reason: 'requester_inactive' } }, /requester_inactive/],
      ['is gone from the table', null, /no longer there/],
    ];

    async function endCommand(id: string, ended: Ended) {
      if (ended) await getTestDb().update(deviceCommands).set({ ...ended, completedAt: new Date() }).where(eq(deviceCommands.id, id));
      else await getTestDb().delete(deviceCommands).where(eq(deviceCommands.id, id));
    }

    dbCase.each(cases)('a restore that %s ends the device and the run', async (_name, ended, text) => {
      const { id } = await seedRun();
      await turn(id);
      for (const command of await commandsOf(id)) await endCommand(command.id, ended);
      await turn(id);
      const row = await run(id);
      expect(row.status).toBe('failed');
      expect(JSON.stringify((row.results as { groupResults: unknown }).groupResults)).toMatch(text);
      expect(wire.send).toHaveBeenCalledTimes(2);
    });

    /** A step whose rebuild command went to a host 16 minutes ago; its recovery stands at `status`. */
    async function sentRebuild(status: 'created' | 'restoring') {
      const [target, host] = deviceIds;
      const commandId = randomUUID(); const recoveryId = randomUUID();
      const [config] = await getTestDb().insert(backupConfigs).values({
        orgId, name: 'Destination', type: 'file', provider: 'local', providerConfig: { path: '/dr' },
      }).returning({ id: backupConfigs.id });
      const [job] = await getTestDb().insert(backupJobs).values({
        orgId, configId: config!.id, deviceId: target!, status: 'completed', completedAt: new Date(),
      }).returning({ id: backupJobs.id });
      await getTestDb().insert(backupSnapshots).values({
        orgId, jobId: job!.id, deviceId: target!, configId: config!.id, snapshotId: `snap-${randomUUID()}`, timestamp: new Date(), bareMetalRestorable: true,
      });
      const { id, groups } = await seedRun({
        status: 'running', startedAt: ago(16 * MINUTE),
        results: ([group]) => ({
          dispatchStatus: 'running', activeGroupId: group!.id, queuedCommands: [], failedDispatches: [],
          queuedRecoveries: [{
            groupId: group!.id, groupName: group!.name, deviceId: target, recoveryId, executingDeviceId: host, commandId,
            createdAt: ago(16 * MINUTE).toISOString(),
          }],
        }),
      }, 1, { commandType: 'bare_metal_rebuild' }, [target!]);
      await getTestDb().insert(bareMetalRecoveries).values({
        id: recoveryId, orgId, deviceId: target!, executingDeviceId: host!, drExecutionId: id, drGroupId: groups[0]!.id, identity: 'new', status,
        codeHash: randomUUID(), codeExpiresAt: new Date(), nonceHash: randomUUID(), createdAt: ago(16 * MINUTE),
      });
      await getTestDb().insert(deviceCommands).values({
        id: commandId, deviceId: host!, type: 'bare_metal_rebuild', status: 'pending', createdAt: ago(16 * MINUTE), submittedOrgId: orgId,
        payload: { recoveryId },
      });
      return { id, commandId, recoveryId };
    }
    const recoveryOf = async (id: string) => (await getTestDb().select().from(bareMetalRecoveries).where(eq(bareMetalRecoveries.id, id)))[0]!;

    dbCase.each(cases)('a rebuild command that %s ends its recovery, the device and the run', async (_name, ended, text) => {
      const { id, commandId, recoveryId } = await sentRebuild('created');
      await turn(id);
      expect(await run(id)).toMatchObject({ status: 'running' });

      await endCommand(commandId, ended);
      await turn(id);
      const row = await run(id);
      expect(row.status).toBe('failed');
      expect(JSON.stringify((row.results as { groupResults: unknown }).groupResults)).toMatch(text);
      expect((await recoveryOf(recoveryId)).status).toBe('failed');
      expect(wire.send).not.toHaveBeenCalled();
    });

    dbCase('a cancellation meant for a rebuild that has not begun leaves one alone that has', async () => {
      const { recoveryId } = await sentRebuild('restoring');
      await expect(withSystemDbAccessContext(() => cancelBareMetalRecovery({ recoveryId, orgId, userId: null, onlyIfNotBegun: true })))
        .rejects.toMatchObject({ code: 'invalid_state' });
      expect((await recoveryOf(recoveryId)).status).toBe('restoring');
    });

    dbCase('leaves a rebuild alone that has begun, whatever became of its command', async () => {
      const { id, commandId, recoveryId } = await sentRebuild('restoring');
      for (const [, ended] of cases) {
        await endCommand(commandId, ended);
        await turn(id);
        expect(await run(id)).toMatchObject({ status: 'running' });
        expect((await recoveryOf(recoveryId)).status).toBe('restoring');
      }
    });

    dbCase('a run of 14 days ends together with its rebuild, or stays open, and keeps no other run from being ended', async () => {
      const age = { startedAt: ago(15 * 24 * 60 * MINUTE), createdAt: ago(15 * 24 * 60 * MINUTE) };
      const { id: stuck, recoveryId } = await sentRebuild('created');
      await getTestDb().update(drExecutions).set(age).where(eq(drExecutions.id, stuck));
      const old = await seedRun({ status: 'running', ...age });
      const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
      await failWritesOn('bare_metal_recoveries', { ops: 'UPDATE', when: `OLD.id = '${recoveryId}'` });
      try {
        expect((await runStaleCommandReaperCycle()).drExecutions).toBe(1);
        expect(reported).toHaveBeenCalledWith(expect.stringContaining(stuck), expect.anything());
      } finally {
        await clearStatementFaults();
        reported.mockRestore();
      }
      expect(await run(old.id)).toMatchObject({ status: 'failed' });
      expect(await run(stuck)).toMatchObject({ status: 'running' });
      expect((await recoveryOf(recoveryId)).status).toBe('created');

      expect((await runStaleCommandReaperCycle()).drExecutions).toBe(1);
      expect(await run(stuck)).toMatchObject({ status: 'failed' });
      expect((await recoveryOf(recoveryId)).status).not.toBe('created');
    });
  });

  dbCase('a run that is open for 14 days is ended with a text, and no command is written or changed', async () => {
    const old = await seedRun({ status: 'running', startedAt: ago(15 * 24 * 60 * MINUTE), createdAt: ago(15 * 24 * 60 * MINUTE) });
    const quarantined = await seedRun({ status: 'running', startedAt: ago(15 * 24 * 60 * MINUTE), createdAt: ago(15 * 24 * 60 * MINUTE) });
    await getTestDb().update(drExecutions).set({ authorizationState: 'quarantined_authorization_unknown' }).where(eq(drExecutions.id, quarantined.id));
    const young = await seedRun({ status: 'running', startedAt: ago(13 * 24 * 60 * MINUTE), createdAt: ago(13 * 24 * 60 * MINUTE) });
    const before = await getTestDb().select().from(deviceCommands);
    await runStaleCommandReaperCycle();
    for (const { id } of [old, quarantined]) {
      const row = await run(id);
      expect(row).toMatchObject({ status: 'failed', completedAt: expect.any(Date) });
      expect((row.results as { haltReason: string; definition: unknown })).toMatchObject({ haltReason: expect.stringMatching(/14 days.*Nothing more is sent/), definition: expect.anything() });
    }
    expect(await run(young.id)).toMatchObject({ status: 'running' });
    expect(await getTestDb().select().from(deviceCommands)).toEqual(before);
    expect(wire.send).not.toHaveBeenCalled();
  });

  describe('a run that waited too long', () => {
    dbCase('is not started, and says so', async () => {
      const { id } = await seedRun({ startedAt: ago(11 * MINUTE) });
      await turn(id);
      expect(await commandsOf(id)).toHaveLength(0);
      const row = await run(id);
      expect(row.status).toBe('failed');
      expect((row.results as { haltReason: string }).haltReason).toMatch(/did not start within 10 minutes/);
    });

    async function firstStepEnded(completedAt: Date) {
      const commandIds = deviceIds.map(() => randomUUID());
      const seeded = await seedRun({
        status: 'running', startedAt: ago(5 * 60 * MINUTE),
        results: ([first]) => ({
          queuedCommands: deviceIds.map((deviceId, i) => ({
            groupId: first!.id, groupName: first!.name, deviceId, commandId: commandIds[i], commandType: 'vm_restore_from_backup', status: 'sent',
          })),
        }),
      }, 2);
      await getTestDb().insert(deviceCommands).values(deviceIds.map((deviceId, i) => ({
        id: commandIds[i]!, deviceId, type: 'vm_restore_from_backup', status: 'completed', completedAt, executedAt: completedAt, createdAt: completedAt,
        submittedOrgId: orgId, payload: { drExecutionId: seeded.id, drGroupId: seeded.groups[0]!.id }, result: { status: 'completed' },
      })));
      return seeded;
    }

    dbCase('starts its next step soon after the one before', async () => {
      const { id } = await firstStepEnded(ago(5 * MINUTE));
      await turn(id);
      expect(await perDevice(id)).toEqual([2, 2]);
      expect(await run(id)).toMatchObject({ status: 'running' });
    });

    dbCase('does not start its next step more than 30 minutes after the one before', async () => {
      const { id } = await firstStepEnded(ago(31 * MINUTE));
      await turn(id);
      expect(await perDevice(id)).toEqual([1, 1]);
      const row = await run(id);
      expect(row.status).toBe('failed');
      expect((row.results as { haltReason: string }).haltReason).toMatch(/Step 2 was not started/);
    });
  });
});
