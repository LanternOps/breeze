/**
 * The deadline of a command as a time: stored as it was given, and compared by
 * the database in the statement that hands the command over. And the notes that
 * a command keeps when it is given back.
 *
 * Real Postgres and Redis, no guessed sleeps: a test that needs a deadline to
 * pass stops the path between its read and its update, and waits until the
 * clock of the database is past the deadline.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts --maxWorkers 1 \
 *     src/__tests__/integration/softwareInstallDeadline.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Where a test can stop a path: after a claim has checked the commands it read,
 * before a device's install is built, and after the reaper has closed a command.
 */
const stops = vi.hoisted(() => ({
  beforeHandover: undefined as (() => Promise<void>) | undefined,
  beforeDevice: undefined as (() => void) | undefined,
  afterClosed: undefined as ((commandId: string) => Promise<void>) | undefined,
}));
vi.mock('../../services/automationActionResults', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/automationActionResults')>();
  return {
    ...actual,
    applyAutomationActionTerminal: async (...args: Parameters<typeof actual.applyAutomationActionTerminal>) => {
      const answer = await actual.applyAutomationActionTerminal(...args);
      if (args[0].source === 'reaper') await stops.afterClosed?.(args[0].commandId!);
      return answer;
    },
  };
});
vi.mock('../../services/commandClaimEligibility', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/commandClaimEligibility')>();
  return {
    ...actual,
    partitionClaimable: async (...args: Parameters<typeof actual.partitionClaimable>) => {
      const answer = await actual.partitionClaimable(...args);
      await stops.beforeHandover?.();
      return answer;
    },
  };
});
vi.mock('../../services/restorePointRequest', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/restorePointRequest')>();
  return {
    ...actual,
    buildRestorePointRequest: async (...args: Parameters<typeof actual.buildRestorePointRequest>) => {
      stops.beforeDevice?.();
      return actual.buildRestorePointRequest(...args);
    },
  };
});

import { withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { deploymentResults, deviceCommands, devices } from '../../db/schema';
import { reapStaleDeviceCommands, reapStaleSoftwareInstallCommands } from '../../jobs/staleCommandReaper';
import { createAgentWsHandlers } from '../../routes/agentWs';
import { commandsRoutes } from '../../routes/agents/commands';
import {
  CommandDeliveryDeferredError, CommandDeliveryRefusedError, deliveryRefreshers,
} from '../../services/commandDelivery';
import {
  claimPendingCommandForDelivery, claimPendingCommandsForDevice, expireRefusedClaimedCommandDelivery,
  releaseClaimedCommandDelivery,
} from '../../services/commandDispatch';
import { deliveryTtlMs } from '../../services/commandOfflinePolicy';
import { dispatchDeviceCommand } from '../../services/dispatchDeviceCommand';
import { buildAndDispatchSoftwareInstalls } from '../../services/softwareDeployment';
import { connectAgent, lostCommand, seedDevice } from './commandReconcileFixtures';
import { deviceAgentId } from './db-utils';
import { commandOf, endOpenPaths, startUntilItWaits } from './helpers/heldLocks';
import {
  createPolicyWindowDeployment, seedWindowOrganizations, type PolicyWindowRow, type WindowOrganization,
} from './policyWindowDeployment.fixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const MINUTE = 60_000;

let partnerId: string;
let first: WindowOrganization;
const refreshInstall = deliveryRefreshers.software_install!;

beforeEach(async () => {
  if (!process.env.DATABASE_URL) return;
  ({ partnerId, first } = await seedWindowOrganizations());
});

afterEach(async () => {
  stops.beforeHandover = undefined;
  stops.beforeDevice = undefined;
  stops.afterClosed = undefined;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  deliveryRefreshers.software_install = refreshInstall;
  await endOpenPaths();
});

const command = async (id: string) => (await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, id)))[0]!;
const setCommand = (id: string, set: Partial<typeof deviceCommands.$inferInsert>) =>
  getTestDb().update(deviceCommands).set(set).where(eq(deviceCommands.id, id));

type Install = PolicyWindowRow & { commandId: string; deploymentId: string };
async function queued(): Promise<Install> {
  const { deploymentId, rows: [row] } = await createPolicyWindowDeployment({ org: first, rows: ['queued'] });
  return { ...row!, commandId: row!.commandId!, deploymentId };
}
const heartbeat = async (deviceId: string) => {
  const agentId = await deviceAgentId(deviceId);
  return withSystemDbAccessContext(() => claimPendingCommandsForDevice({ deviceId, agentId, installIncarnation: 1 }));
};

/** The command gets a deadline `ms` from now, on the clock of the database. */
const deadlineIn = (id: string, ms: number) => getTestDb().execute(sql`
  UPDATE device_commands SET deliver_by = clock_timestamp() + make_interval(secs => ${ms / 1000}) WHERE id = ${id}::uuid`);
/** Returns when the clock of the database is past the deadline of the command. */
const deadlinePasses = async (id: string): Promise<void> => {
  await expect.poll(async () => (await getTestDb().execute<{ over: boolean }>(sql`
    SELECT deliver_by < clock_timestamp() AS over FROM device_commands WHERE id = ${id}::uuid`))[0]!.over, { timeout: 10_000 }).toBe(true);
};

// ── A time goes through unchanged ───────────────────────────────────────────

describe('a deadline that is a time', () => {
  const managed = { id: randomUUID(), catalogId: randomUUID(), platform: 'windows', kind: 'winget', packageId: 'Vendor.App' };
  const uploaded = {
    downloadUrl: 'https://example.com/package.exe', s3Key: null, checksum: 'a'.repeat(64), originalFileName: 'package.exe',
    fileType: 'exe', silentInstallArgs: '/S', version: '1.0.0',
  };

  /** Runs the fan-out for two offline devices; ten minutes pass before each of them. */
  async function fanOut(method: 'package manager' | 'installer', deadlines?: (deviceIds: string[]) => Record<string, Date>) {
    const { deploymentId, rows } = await createPolicyWindowDeployment({ org: first, rows: ['waiting', 'waiting'] });
    const deviceIds = rows.map((row) => row.deviceId);
    const dispatchedAt: number[] = [];
    vi.useFakeTimers({ toFake: ['Date'] });
    stops.beforeDevice = () => {
      vi.setSystemTime(Date.now() + 10 * MINUTE);
      dispatchedAt.push(Date.now());
    };
    const result = await withSystemDbAccessContext(() => buildAndDispatchSoftwareInstalls({
      deploymentId, orgId: first.orgId, catalogItem: { name: 'window fixture', integrationProvider: null },
      ...(method === 'installer' ? { versionRecord: uploaded } : { installMethod: managed }),
      deviceIds, createdBy: null, markDispatched: false,
      ...(deadlines ? { deliverByForDevice: deadlines(deviceIds) } : {}),
    }));
    vi.useRealTimers();
    const stored = await getTestDb().select().from(deviceCommands)
      .innerJoin(deploymentResults, eq(deploymentResults.deviceCommandId, deviceCommands.id))
      .where(eq(deploymentResults.deploymentId, deploymentId));
    const deliverBy = new Map(stored.map((row) => [row.device_commands.deviceId, row.device_commands.deliverBy]));
    return { deploymentId, deviceIds, result, deliverBy, dispatchedAt };
  }

  for (const method of ['package manager', 'installer'] as const) {
    runDb(`a deliverBy is stored to the millisecond, however long the fan-out takes (${method})`, async () => {
      const times = [new Date(Date.now() + 25 * MINUTE + 1), new Date(Date.now() + 90 * MINUTE + 987)];
      const { deviceIds, deliverBy, dispatchedAt } = await fanOut(method, ([a, b]) => ({ [a!]: times[0]!, [b!]: times[1]! }));
      expect(dispatchedAt).toHaveLength(2);
      expect(deviceIds.map((id) => deliverBy.get(id))).toEqual(times);
    });

    runDb(`without times every device gets the standard length from its own dispatch (${method})`, async () => {
      const { deliverBy, dispatchedAt } = await fanOut(method);
      const lengths = [...deliverBy.values()].map((at) => at!.getTime() - deliveryTtlMs('standard')).sort();
      expect(lengths).toHaveLength(2);
      // The clock stands at the last value that was set plus what really passed since.
      lengths.forEach((at, i) => {
        expect(at).toBeGreaterThanOrEqual(dispatchedAt[i]!);
        expect(at).toBeLessThan(dispatchedAt[i]! + MINUTE);
      });
    });

    runDb(`a device that the times leave out gets no command and never the standard length (${method})`, async () => {
      const at = new Date(Date.now() + 25 * MINUTE);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { deploymentId, deviceIds, deliverBy, result } = await fanOut(method, ([a]) => ({ [a!]: at }));
      expect([...deliverBy]).toEqual([[deviceIds[0], at]]);
      expect(result.dispatchedDeviceIds).toEqual([deviceIds[0]]);
      expect(await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.deviceId, deviceIds[1]!))).toEqual([]);
      const rows = await getTestDb().select().from(deploymentResults).where(eq(deploymentResults.deploymentId, deploymentId));
      expect(rows.find((row) => row.deviceId === deviceIds[1])!.status).toBe('failed');
    });
  }

  runDb('a deliverBy in the past queues a command that no claim takes', async () => {
    const { deviceId } = await queued();
    await getTestDb().delete(deviceCommands).where(eq(deviceCommands.deviceId, deviceId));
    await getTestDb().update(devices).set({ status: 'online' }).where(eq(devices.id, deviceId));
    const deliverBy = new Date(Date.now() - MINUTE);
    const sent = await withSystemDbAccessContext(() => dispatchDeviceCommand({
      deviceId, type: 'software_install', payload: {}, offlinePolicy: { kind: 'queue', deliverBy },
    }));
    if (!sent.ok) throw new Error(sent.error);
    expect(sent).toMatchObject({ delivery: 'queued_live', deliverBy });
    expect(await claimPendingCommandForDelivery(sent.command.id)).toMatchObject({ status: 'not_claimable' });
    expect(await heartbeat(deviceId)).toEqual([]);
    expect(await command(sent.command.id)).toMatchObject({ status: 'pending', executedAt: null, deliverBy, result: null });
  });
});

// ── The handover asks the database ──────────────────────────────────────────

describe('a deadline that passes between the read and the update hands over nothing', () => {
  const PUSH = (install: Install) => claimPendingCommandForDelivery(install.commandId);
  const BEAT = (install: Install) => heartbeat(install.deviceId);

  /** The claim starts before the deadline; its transaction is open until after it. */
  async function acrossDeadline<T>(install: Install, claim: (install: Install) => Promise<T>): Promise<T> {
    let stopped = 0;
    stops.beforeHandover = async () => { stopped += 1; await deadlinePasses(install.commandId); };
    await deadlineIn(install.commandId, 3000);
    const answer = await claim(install);
    // It was read as a command that can still be handed over.
    expect(stopped).toBe(1);
    return answer;
  }

  runDb('in the push', async () => {
    const install = await queued();
    expect(await acrossDeadline(install, PUSH)).toEqual({ status: 'not_claimable', id: install.commandId });
    expect(await command(install.commandId)).toMatchObject({ status: 'pending', executedAt: null });
  });

  runDb('in the heartbeat', async () => {
    const install = await queued();
    expect(await acrossDeadline(install, BEAT)).toEqual([]);
    expect(await command(install.commandId)).toMatchObject({ status: 'pending', executedAt: null });
  });

  runDb('in the heartbeat, while another command of the same device is handed over', async () => {
    const install = await queued();
    const [other] = await getTestDb().insert(deviceCommands)
      .values({ deviceId: install.deviceId, type: 'refresh_inventory', payload: {}, status: 'pending' }).returning();
    expect((await acrossDeadline(install, BEAT)).map(({ id }) => id)).toEqual([other!.id]);
    expect((await command(install.commandId)).status).toBe('pending');
  });

  for (const [name, claim] of [['push', PUSH], ['heartbeat', BEAT]] as const) {
    for (const [what, deliverBy] of [['without a deadline', null], ['with time left', new Date(Date.now() + 60 * MINUTE)]] as const) {
      runDb(`a command ${what} is handed over (${name})`, async () => {
        const install = await queued();
        await setCommand(install.commandId, { deliverBy });
        await claim(install);
        expect(await command(install.commandId)).toMatchObject({ status: 'sent', executedAt: expect.any(Date) });
      });
    }

    // The clock of this process says that there is time, or that there is none; only the database's counts.
    for (const [clock, hoursOff, left, status] of [
      ['behind', -2, -60 * MINUTE, 'pending'], ['ahead', 2, 60 * MINUTE, 'sent'],
    ] as const) {
      runDb(`a server whose clock is ${clock} changes nothing (${name})`, async () => {
        const install = await queued();
        await deadlineIn(install.commandId, left);
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + hoursOff * 60 * MINUTE });
        await claim(install);
        vi.useRealTimers();
        expect((await command(install.commandId)).status).toBe(status);
      });
    }
  }

  /** The second delivery of a lost command waits for its row, which this connection holds until `before` is over. */
  async function redelivery(deadlineMs: number, before: (id: string) => Promise<void>) {
    vi.stubEnv('COMMAND_RECONCILE', 'on');
    vi.stubEnv('COMMAND_RECONCILE_ORG_IDS', '');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const device = await seedDevice();
    const session = randomUUID();
    const id = await lostCommand(device, session);
    const socket = await connectAgent(device, session);
    try {
      await socket.hello();
      const request = await socket.request();
      // Shorter than when the agent was asked: the deadline of the row counts, not the one read then.
      await deadlineIn(id, deadlineMs);
      let running!: Promise<unknown>;
      await getTestDb().transaction(async (tx) => {
        await tx.execute(sql`${commandOf(id)} FOR UPDATE`);
        [running] = await startUntilItWaits(() => Promise.resolve(socket.answer(request, 'never_accepted'))) as [Promise<unknown>];
        await before(id);
      });
      await running;
      return { id, sent: socket.commands().map((frame) => frame.id) };
    } finally {
      await socket.close();
    }
  }

  runDb('in the second delivery', async () => {
    const { id, sent } = await redelivery(3000, deadlinePasses);
    expect(sent).toEqual([]);
    expect(await command(id)).toMatchObject({ status: 'sent', redeliveredAt: null });
  });

  runDb('a second delivery that waits and still has time is made', async () => {
    const { id, sent } = await redelivery(60 * MINUTE, async () => {});
    expect(sent).toEqual([id]);
    expect((await command(id)).redeliveredAt).toBeInstanceOf(Date);
  });
});

// ── The notes of a command that was given back ──────────────────────────────

describe('a command that is given back', () => {
  async function claimed(): Promise<{ install: Install; at: Date }> {
    const install = await queued();
    return { install, at: await claimAgain(install) };
  }
  async function claimAgain(install: Install): Promise<Date> {
    const claim = await claimPendingCommandForDelivery(install.commandId);
    if (claim.status !== 'claimed') throw new Error(claim.status);
    return claim.executedAt;
  }
  /** A new install for a device that is online by its row and has no socket: the push finds nobody. */
  async function push(): Promise<string> {
    const { deviceId, deploymentId } = await queued();
    await getTestDb().delete(deviceCommands).where(eq(deviceCommands.deviceId, deviceId));
    await getTestDb().update(devices).set({ status: 'online' }).where(eq(devices.id, deviceId));
    const made = await withSystemDbAccessContext(() => dispatchDeviceCommand({
      deviceId, type: 'software_install', payload: { deploymentId, retryCount: 0 }, deferDelivery: true,
    }));
    if (!made.ok || !made.deliver) throw new Error(JSON.stringify(made));
    expect(await made.deliver()).toMatchObject({ ok: true, delivery: 'queued_live' });
    return made.command.id;
  }

  runDb('a failed push notes that it was sent once', async () => {
    expect(await command(await push())).toMatchObject({ status: 'pending', executedAt: null, result: { sentOnce: true } });
  });

  for (const [what, error, result] of [
    ['failed', () => new Error('storage is away'), { deliveryDeferred: expect.any(String) }],
    ['deferred', () => new CommandDeliveryDeferredError('not yet'), { deliveryDeferred: 'not yet' }],
    ['refused', () => new CommandDeliveryRefusedError('no'), { deliveryRefusal: 'no' }],
  ] as const) {
    runDb(`a ${what} preparation notes nothing about sending`, async () => {
      deliveryRefreshers.software_install = async () => { throw error(); };
      const row = await command(await push());
      expect(row).toMatchObject({ status: 'pending', executedAt: null });
      expect(row.result).toEqual(result);
    });
  }

  runDb('a second release keeps the first note and the deferral', async () => {
    const { install, at } = await claimed();
    await releaseClaimedCommandDelivery(install.commandId, at, 'later', { sentOnce: true });
    await releaseClaimedCommandDelivery(install.commandId, await claimAgain(install), 'later', 'not yet');
    expect((await command(install.commandId)).result).toEqual({ sentOnce: true, deliveryDeferred: 'not yet' });
    await releaseClaimedCommandDelivery(install.commandId, await claimAgain(install), 'later', 'still not');
    await releaseClaimedCommandDelivery(install.commandId, await claimAgain(install), 'later');
    await releaseClaimedCommandDelivery(install.commandId, await claimAgain(install), 'later', { sentOnce: true });
    expect((await command(install.commandId)).result).toEqual({ sentOnce: true, deliveryDeferred: 'still not' });
    await expireRefusedClaimedCommandDelivery(install.commandId, await claimAgain(install), 'later', 'no');
    expect((await command(install.commandId)).result).toEqual({ sentOnce: true, deliveryDeferred: 'still not', deliveryRefusal: 'no' });
  });

  for (const transport of ['websocket', 'rest'] as const) {
    runDb(`an answer replaces the notes (${transport})`, async () => {
      const { install, at } = await claimed();
      await releaseClaimedCommandDelivery(install.commandId, at, 'later', { sentOnce: true });
      await releaseClaimedCommandDelivery(install.commandId, await claimAgain(install), 'later', 'not yet');
      await claimAgain(install);
      const agentId = await deviceAgentId(install.deviceId);
      const agent = {
        agentId, siteId: first.siteIds[0], installIncarnation: 1, deviceId: install.deviceId, orgId: first.orgId, partnerId,
      };
      const answer = { commandId: install.commandId, status: 'completed', exitCode: 0, stdout: 'installed' };
      if (transport === 'websocket') {
        const socket = { send: () => {} } as never;
        const handlers = createAgentWsHandlers(agentId, agent);
        await handlers.onOpen({}, socket);
        await handlers.onMessage({ data: JSON.stringify({ type: 'command_result', ...answer }) } as MessageEvent, socket);
        await handlers.onClose({}, socket);
      } else {
        const app = new Hono();
        app.use('*', async (c, next) => {
          c.set('agent' as never, { ...agent, role: 'agent' } as never);
          await withDbAccessContext({
            scope: 'organization', orgId: first.orgId, accessibleOrgIds: [first.orgId], accessiblePartnerIds: [], currentPartnerId: null,
          }, next);
        });
        app.route('/agents', commandsRoutes);
        const res = await app.request(`/agents/${agentId}/commands/${install.commandId}/result`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(answer),
        });
        expect(res.status).toBe(200);
      }
      const row = await command(install.commandId);
      expect(row).toMatchObject({ status: 'completed', result: { status: 'completed', stdout: 'installed' } });
      expect(Object.keys(row.result as object)).not.toEqual(expect.arrayContaining(['sentOnce']));
      expect(Object.keys(row.result as object)).not.toEqual(expect.arrayContaining(['deliveryDeferred']));
    });
  }

  runDb('a refused command is past its deadline at once, on the clock of the database', async () => {
    const { install, at } = await claimed();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 120 * MINUTE });
    await expireRefusedClaimedCommandDelivery(install.commandId, at, 'later', 'no');
    vi.useRealTimers();
    expect(await heartbeat(install.deviceId)).toEqual([]);
    expect((await command(install.commandId)).status).toBe('pending');
  });

  runDb('a stale release changes no note', async () => {
    const { install, at } = await claimed();
    await releaseClaimedCommandDelivery(install.commandId, new Date(at.getTime() - 1), 'later', { sentOnce: true });
    expect(await command(install.commandId)).toMatchObject({ status: 'sent', result: null });
  });

  runDb('a value that is no object does not stop a release', async () => {
    for (const odd of ['text', [1], 7]) {
      const { install, at } = await claimed();
      await setCommand(install.commandId, { result: odd });
      await releaseClaimedCommandDelivery(install.commandId, at, 'later', { sentOnce: true });
      expect(await command(install.commandId)).toMatchObject({ status: 'pending', result: { sentOnce: true } });
    }
  });
});

// ── The reaper closes only what it read ─────────────────────────────────────

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
  return { promise, resolve, reject };
}

for (const [type, reapStale] of [
  ['software_install', reapStaleSoftwareInstallCommands], ['refresh_inventory', reapStaleDeviceCommands],
] as const) {
  describe(`the reaper and a waiting ${type}`, () => {
    const reap = () => withSystemDbAccessContext(() => reapStale());
    const waiting = async (): Promise<string> => {
      const { commandId, resultId } = await queued();
      await setCommand(commandId, { type });
      // `afterClosed` stops the run where it settles an automation action. An
      // install of a policy_window deployment settles none, so this is one of another schedule.
      await getTestDb().update(deploymentResults).set({ windowWaitUntil: null }).where(eq(deploymentResults.id, resultId));
      return commandId;
    };

    /**
     * A run reads the command while its claim is not committed: pending, its
     * deadline over, no note. Before the run comes to it, the claim commits and
     * `giveBack` gives the command back. An older command, closed first, is where
     * the run is stopped.
     */
    async function changedAfterTheRead(giveBack: (id: string, at: Date) => Promise<void>): Promise<string> {
      const older = await waiting();
      await setCommand(older, { createdAt: new Date(Date.now() - 60 * MINUTE), deliverBy: new Date(Date.now() - MINUTE) });
      const id = await waiting();
      await deadlineIn(id, 3000);

      const claimMayCommit = deferred<void>();
      const claimMade = deferred<Date>();
      const claiming = withSystemDbAccessContext(async () => {
        const claim = await claimPendingCommandForDelivery(id);
        if (claim.status !== 'claimed') throw new Error(claim.status);
        claimMade.resolve(claim.executedAt);
        await claimMayCommit.promise;
      });
      claiming.catch(claimMade.reject);

      const closed: string[] = [];
      const read = deferred<void>();
      const runMayGoOn = deferred<void>();
      stops.afterClosed = async (commandId) => {
        closed.push(commandId);
        if (commandId !== older) return;
        read.resolve();
        await runMayGoOn.promise;
      };
      let run: Promise<number> | undefined;
      try {
        const at = await claimMade.promise;
        await deadlinePasses(id);
        run = reap();
        run.then(() => read.reject(new Error('the run ended without closing the older command')), read.reject);
        await read.promise;
        claimMayCommit.resolve();
        await claiming;
        await giveBack(id, at);
      } finally {
        claimMayCommit.resolve();
        runMayGoOn.resolve();
      }
      await run;
      expect(closed).toEqual([older]);
      return id;
    }

    runDb('a refusal after the read is left for the next run, which reports it', async () => {
      const id = await changedAfterTheRead((commandId, at) => expireRefusedClaimedCommandDelivery(commandId, at, 'later', 'no'));
      expect(await command(id)).toMatchObject({ status: 'pending', result: { deliveryRefusal: 'no' } });
      expect(await reap()).toBe(1);
      expect(await command(id)).toMatchObject({
        status: 'failed', result: { reason: 'delivery_refused', error: 'Command was not delivered: no' },
      });
    });

    runDb('a deferral after the read is left for the next run, which reports it', async () => {
      const id = await changedAfterTheRead((commandId, at) => releaseClaimedCommandDelivery(commandId, at, 'later', 'not yet'));
      expect(await reap()).toBe(1);
      expect(await command(id)).toMatchObject({ status: 'failed', result: { reason: 'delivery_deferred' } });
    });

    // What is stored must equal itself, also where reading it into JavaScript loses something.
    for (const stored of [
      null, '{"sentOnce": true, "deliveryDeferred": "not yet"}', 'null', '"text"', '{"n": 12345678901234567890.10}',
    ]) {
      runDb(`one that nobody changed is closed at once (${stored})`, async () => {
        const id = await waiting();
        await setCommand(id, { deliverBy: new Date(Date.now() - MINUTE), result: sql`${stored}::text::jsonb` as never });
        expect(await reap()).toBe(1);
        expect((await command(id)).status).toBe('failed');
      });
    }
  });
}
