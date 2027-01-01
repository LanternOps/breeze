/**
 * Row before command, for the paths that wait: the two answers of an agent, an
 * answer that cannot be processed, a push that failed or was refused, the
 * cancel of many commands, and "mark as failed". The claim and the reaper,
 * which never wait, are in softwareInstallLockOrder.integration.test.ts.
 *
 * Real Postgres, real connections, no guessed sleeps. Two shapes:
 *  - order: this connection holds the result row, the path must come to wait
 *    for it, and every command must still be free while it waits;
 *  - both arrivals: this connection holds the command, so the first path stops
 *    with the row in its hands and before the command; the second one starts
 *    then. Both must end, in the state that one after the other gives.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts --maxWorkers 1 \
 *     src/__tests__/integration/softwareInstallLockOrderWaiting.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Where a test can stop a path: after it locked the row, between its command and its row, and between the two reads of a cancel. */
const stops = vi.hoisted(() => ({
  rowLocked: undefined as (() => Promise<void>) | undefined,
  beforeRowIsWritten: undefined as (() => Promise<void>) | undefined,
  betweenTheReads: undefined as (() => Promise<void>) | undefined,
}));
vi.mock('../../services/softwareInstallRowLock', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/softwareInstallRowLock')>();
  return {
    ...actual,
    lockInstallRowOfCommand: async (...args: Parameters<typeof actual.lockInstallRowOfCommand>) => {
      const lock = await actual.lockInstallRowOfCommand(...args);
      await stops.rowLocked?.();
      return lock;
    },
    lockInstallRowsOfCommands: async (...args: Parameters<typeof actual.lockInstallRowsOfCommands>) => {
      const stop = stops.betweenTheReads;
      stops.betweenTheReads = undefined;
      await stop?.();
      return actual.lockInstallRowsOfCommands(...args);
    },
  };
});
vi.mock('../../services/softwareDeploymentResult', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/softwareDeploymentResult')>();
  return {
    ...actual,
    reconcileSoftwareInstallResult: async (...args: Parameters<typeof actual.reconcileSoftwareInstallResult>) => {
      await stops.beforeRowIsWritten?.();
      return actual.reconcileSoftwareInstallResult(...args);
    },
  };
});

import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  deploymentResults, deviceCommands, devices, organizations, partners, softwareDeployments, users,
} from '../../db/schema';
import { reapStaleSoftwareInstallCommands, runStaleCommandReaperCycle } from '../../jobs/staleCommandReaper';
import { authMiddleware } from '../../middleware/auth';
import { suspendPartnerForAbuse } from '../../routes/admin/abuse';
import { createAgentWsHandlers } from '../../routes/agentWs';
import { commandsRoutes } from '../../routes/agents/commands';
import { deviceRoutes } from '../../routes/devices';
import { cancelDeviceCommands } from '../../services/commandCancelPropagation';
import {
  CommandDeliveryDeferredError, CommandDeliveryRefusedError, deliveryRefreshers, prepareClaimedCommandsForDelivery,
  refreshClaimedPayloadForPush,
} from '../../services/commandDelivery';
import {
  claimPendingCommandForDelivery, claimPendingCommandsForDevice, expireRefusedClaimedCommandDelivery,
  releaseClaimedCommandDelivery,
} from '../../services/commandDispatch';
import { markCommandResultProcessingFailed } from '../../services/commandResultProcessingFailure';
import { dispatchDeviceCommand } from '../../services/dispatchDeviceCommand';
import { createAccessToken } from '../../services/jwt';
import { lockInstallRowOfCommand } from '../../services/softwareInstallRowLock';
import { queueOrganizationOffboardingDrain } from '../../services/tenantOffboarding';
import {
  assignUserToOrganization, createRole, createUser, deviceAgentId, grantRolePermissions,
} from './db-utils';
import {
  backendPid, commandOf, endOpenPaths, endsWhileHeld, endsWithoutWaiting, holdOpen, isHeld, onlyWaiterFor, rowOf, started,
  startUntilItWaits, waitersFor,
} from './helpers/heldLocks';
import { waitForLockWaiter } from './helpers/lockWaiters';
import {
  createPolicyWindowDeployment, expectRowLockedBeforeCommand, seedWindowOrganizations, type PolicyWindowRow,
  type WindowOrganization,
} from './policyWindowDeployment.fixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

let partnerId: string;
let first: WindowOrganization;
let second: WindowOrganization;
const refreshInstall = deliveryRefreshers.software_install!;

beforeEach(async () => {
  if (!process.env.DATABASE_URL) return;
  ({ partnerId, first, second } = await seedWindowOrganizations());
});

afterEach(async () => {
  stops.rowLocked = undefined;
  stops.beforeRowIsWritten = undefined;
  stops.betweenTheReads = undefined;
  await endOpenPaths();
  deliveryRefreshers.software_install = refreshInstall;
});

type Install = PolicyWindowRow & { commandId: string; deploymentId: string };

const command = async (id: string) => (await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, id)))[0]!;
const result = async (id: string) => (await getTestDb().select().from(deploymentResults).where(eq(deploymentResults.id, id)))[0]!;
const setCommand = (id: string, set: Partial<typeof deviceCommands.$inferInsert>) =>
  getTestDb().update(deviceCommands).set(set).where(eq(deviceCommands.id, id));

async function installs(state: 'queued' | 'handed_over', count = 1): Promise<Install[]> {
  const { deploymentId, rows } = await createPolicyWindowDeployment({ org: first, rows: Array.from({ length: count }, () => state) });
  return rows.map((row) => ({ ...row, commandId: row.commandId!, deploymentId }));
}
/** An install with the agent, handed over `ago` milliseconds before now. */
async function handedOver(ago = 2 * MINUTE): Promise<Install> {
  const [install] = await installs('handed_over');
  const executedAt = new Date(Date.now() - ago);
  await setCommand(install!.commandId, { createdAt: new Date(executedAt.getTime() - MINUTE), executedAt });
  await getTestDb().update(softwareDeployments).set({ dispatchedAt: new Date(executedAt.getTime() - MINUTE) })
    .where(eq(softwareDeployments.id, install!.deploymentId));
  return install!;
}
const claimedAt = async (install: Install): Promise<Date> => (await command(install.commandId)).executedAt!;

// ── The paths ───────────────────────────────────────────────────────────────

const noSocket = { send: () => {} } as never;
type Answer = (install: Install, stdout?: string) => Promise<() => Promise<unknown>>;
/** Each transport, made ready: what it returns is the answer alone. */
const ANSWERS: Record<'websocket' | 'rest', Answer> = {
  websocket: async (install, stdout = 'over the socket') => {
    const agentId = await deviceAgentId(install.deviceId);
    const handlers = createAgentWsHandlers(agentId, {
      agentId, siteId: first.siteIds[0], installIncarnation: 1, deviceId: install.deviceId, orgId: first.orgId, partnerId,
    });
    await handlers.onOpen({}, noSocket);
    const data = JSON.stringify({ type: 'command_result', commandId: install.commandId, status: 'completed', exitCode: 0, stdout });
    return async () => {
      try {
        await handlers.onMessage({ data } as MessageEvent, noSocket);
      } finally {
        await handlers.onClose({}, noSocket);
      }
    };
  },
  rest: async (install, stdout = 'over http') => {
    const agentId = await deviceAgentId(install.deviceId);
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('agent' as never, {
        installIncarnation: 1, deviceId: install.deviceId, agentId, orgId: first.orgId, partnerId, siteId: first.siteIds[0], role: 'agent',
      } as never);
      await withDbAccessContext({
        scope: 'organization', orgId: first.orgId, accessibleOrgIds: [first.orgId], accessiblePartnerIds: [], currentPartnerId: null,
      }, next);
    });
    app.route('/agents', commandsRoutes);
    return async () => {
      const res = await app.request(`/agents/${agentId}/commands/${install.commandId}/result`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ commandId: install.commandId, status: 'completed', exitCode: 0, stdout }),
      });
      expect(res.status).toBe(200);
    };
  },
};
const TRANSPORTS = ['websocket', 'rest'] as const;

async function markFailed(install: Install): Promise<() => Promise<number>> {
  const user = await createUser({ partnerId, orgId: first.orgId, email: `lock-order-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'organization', orgId: first.orgId, partnerId });
  await grantRolePermissions(role.id, [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'execute' }]);
  await assignUserToOrganization(user.id, first.orgId, role.id);
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId: first.orgId, partnerId, scope: 'organization',
    mfa: true, aep: 1, mep: 1, sid: `it-${randomUUID()}`,
  });
  const app = new Hono();
  app.use('*', authMiddleware);
  app.route('/devices', deviceRoutes);
  return async () => (await app.request(`/devices/${install.deviceId}/commands/${install.commandId}/mark-failed`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}',
  })).status;
}

/** A tenant's cancel: every open command of the devices, in one transaction. */
const cancelOf = (deviceIds: string[]): Promise<string[]> => withSystemDbAccessContext(async () => (await cancelDeviceCommands({
  where: and(inArray(deviceCommands.deviceId, deviceIds), inArray(deviceCommands.status, ['pending', 'sent']))!,
  result: { status: 'cancelled', reason: 'tenant_offboarding' },
  executor: db,
})).map(({ id }) => id));
const ofTenant = (orgId: string): SQL => sql`${deviceCommands.deviceId} IN (SELECT id FROM ${devices} WHERE org_id = ${orgId}::uuid)`;
const cancelTenant = (): Promise<string[]> => withSystemDbAccessContext(async () => (await cancelDeviceCommands({
  where: and(ofTenant(first.orgId), inArray(deviceCommands.status, ['pending', 'sent']))!,
  result: { status: 'cancelled', reason: 'tenant_offboarding' },
  executor: db,
})).map(({ id }) => id));

async function reaperRun(): Promise<void> {
  const counts = await runStaleCommandReaperCycle();
  expect(Object.entries(counts).filter(([, count]) => count < 0)).toEqual([]);
}
/** An online device without a socket, with the result row of an install and no command. */
async function notQueuedYet(): Promise<Install> {
  const [install] = await installs('queued');
  await getTestDb().delete(deviceCommands).where(eq(deviceCommands.id, install!.commandId));
  await getTestDb().update(devices).set({ status: 'online', lastSeenAt: new Date() }).where(eq(devices.id, install!.deviceId));
  return install!;
}
const pushOf = (install: Install) => ({
  deviceId: install.deviceId, type: 'software_install', payload: { deploymentId: install.deploymentId, retryCount: 0 },
  offlinePolicy: { kind: 'queue' as const, deliverWithinMs: DAY },
});
const failedPush = (install: Install, at: Date) => () => releaseClaimedCommandDelivery(install.commandId, at, 'later');
const push = (install: Install) => () => claimPendingCommandForDelivery(install.commandId);

/**
 * Both arrivals: `one` stops with the row in its hands because this connection
 * holds the command, `other` starts then and waits for `one`. Then both run on.
 */
async function oneBeforeTheOther<A, B>(install: Install, one: () => Promise<A>, other: () => Promise<B>): Promise<[A, B]> {
  const paths = await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`${commandOf(install.commandId)} FOR UPDATE`);
    const [running] = await startUntilItWaits(one);
    const firstPid = await onlyWaiterFor(await backendPid(tx));
    expect(await isHeld(rowOf(install.resultId))).toBe(true);
    const behind = other();
    started.push(behind);
    behind.catch(() => undefined);
    await onlyWaiterFor(firstPid);
    return { running, behind };
  });
  return Promise.all([paths.running!, paths.behind]);
}

/** The same for a second path that never waits: it ends while the first one still holds the row. */
async function oneWhileTheOtherEnds<A, B>(install: Install, one: () => Promise<A>, other: () => Promise<B>): Promise<[A, B]> {
  const paths = await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`${commandOf(install.commandId)} FOR UPDATE`);
    const [running] = await startUntilItWaits(one);
    const ownPid = await backendPid(tx);
    const firstPid = await onlyWaiterFor(ownPid);
    expect(await isHeld(rowOf(install.resultId))).toBe(true);
    const beside = other();
    started.push(beside);
    const ended = await beside;
    expect(await waitersFor(ownPid)).toEqual([firstPid]);
    return { running, ended };
  });
  return [await paths.running!, paths.ended];
}

const both = (install: Install) => ({ resultId: install.resultId, commandIds: [install.commandId] });
async function expectStored(install: Install, stdout: string): Promise<void> {
  expect(await command(install.commandId)).toMatchObject({ status: 'completed', result: { status: 'completed', stdout } });
  expect(await result(install.resultId)).toMatchObject({ status: 'completed', exitCode: 0, output: stdout });
}

// ── Order ───────────────────────────────────────────────────────────────────

describe('row before command', () => {
  for (const transport of TRANSPORTS) {
    runDb(`an answer waits for the row and holds no command (${transport})`, async () => {
      const install = await handedOver();
      await expectRowLockedBeforeCommand(both(install), await ANSWERS[transport](install, 'done'));
      await expectStored(install, 'done');
    });
  }

  runDb('an answer that cannot be processed waits for the row and holds no command', async () => {
    const install = await handedOver();
    await expectRowLockedBeforeCommand(both(install), () => withSystemDbAccessContext(() => markCommandResultProcessingFailed({
      commandId: install.commandId, deviceId: install.deviceId, targetRole: 'agent',
      caller: { installIncarnation: 1 } as never, storedResult: { status: 'completed', exitCode: 0 },
    })));
    expect(await command(install.commandId)).toMatchObject({ status: 'failed', result: { status: 'result_processing_failed' } });
    expect((await result(install.resultId)).status).toBe('pending');
  });

  for (const transport of TRANSPORTS) {
    runDb(`an answer whose storing fails is parked, and a second try stores it (${transport})`, async () => {
      const install = await handedOver();
      stops.beforeRowIsWritten = async () => { throw new Error('injected'); };
      const answer = await ANSWERS[transport](install);
      if (transport === 'rest') await expect(answer()).rejects.toThrow('500');
      else await answer();
      expect(await command(install.commandId)).toMatchObject({ status: 'failed', result: { status: 'result_processing_failed' } });
      expect((await result(install.resultId)).status).toBe('pending');
      stops.beforeRowIsWritten = undefined;
      await (await ANSWERS[transport](install, 'again'))();
      await expectStored(install, 'again');
    });
  }

  runDb('a failed push waits for the row and holds no command', async () => {
    const install = await handedOver();
    await expectRowLockedBeforeCommand(both(install), failedPush(install, await claimedAt(install)));
    expect(await command(install.commandId)).toMatchObject({ status: 'pending', executedAt: null, result: null });
    expect((await result(install.resultId)).status).toBe('pending');
  });

  runDb('a push to a device without a socket waits for the row and holds no command', async () => {
    const install = await notQueuedYet();
    const queued = await withSystemDbAccessContext(() => dispatchDeviceCommand({ ...pushOf(install), deferDelivery: true }));
    if (!queued.ok || !queued.deliver) throw new Error(`no push: ${JSON.stringify(queued)}`);
    const commandId = queued.command.id;
    await expectRowLockedBeforeCommand({ resultId: install.resultId, commandIds: [commandId] }, queued.deliver);
    expect(await command(commandId)).toMatchObject({ status: 'pending', executedAt: null });
  });

  runDb('a refused delivery waits for the row and holds no command', async () => {
    const install = await handedOver();
    const at = await claimedAt(install);
    await expectRowLockedBeforeCommand(both(install),
      () => expireRefusedClaimedCommandDelivery(install.commandId, at, 'later', 'refused'));
    expect(await command(install.commandId)).toMatchObject({ status: 'pending', executedAt: null, result: { deliveryRefusal: 'refused' } });
  });

  for (const [what, error, kept] of [
    ['refused', () => new CommandDeliveryRefusedError('no'), { deliveryRefusal: 'no' }],
    ['deferred', () => new CommandDeliveryDeferredError('not yet'), { deliveryDeferred: 'not yet' }],
    ['failed', () => new Error('storage is away'), { deliveryDeferred: expect.any(String) }],
  ] as const) {
    runDb(`a push whose payload is ${what} waits for the row and holds no command`, async () => {
      const install = await handedOver();
      const at = await claimedAt(install);
      deliveryRefreshers.software_install = async () => { throw error(); };
      await expectRowLockedBeforeCommand(both(install), () => refreshClaimedPayloadForPush('software_install', {}, {
        commandId: install.commandId, deviceId: install.deviceId, type: 'software_install', claimedAt: at,
      }));
      expect(await command(install.commandId)).toMatchObject({ status: 'pending', executedAt: null, result: kept });
    });
  }

  runDb('one cancelled install waits for its row and holds no command', async () => {
    const [install] = await installs('queued');
    await expectRowLockedBeforeCommand(both(install!), () => cancelOf([install!.deviceId]));
    expect(await command(install!.commandId)).toMatchObject({ status: 'cancelled', result: { reason: 'tenant_offboarding' } });
    expect((await result(install!.resultId)).status).toBe('cancelled');
  });

  runDb('a cancel of many installs holds no command while it waits for one row', async () => {
    const many = await installs('queued', 4);
    await expectRowLockedBeforeCommand(
      { resultId: many[2]!.resultId, commandIds: many.map(({ commandId }) => commandId) }, cancelTenant);
    for (const { commandId, resultId } of many) {
      expect((await command(commandId)).status).toBe('cancelled');
      expect((await result(resultId)).status).toBe('cancelled');
    }
  });

  runDb('mark as failed waits for the row and holds no command', async () => {
    const install = await handedOver(20 * MINUTE);
    const mark = await markFailed(install);
    let status = 0;
    await expectRowLockedBeforeCommand(both(install), async () => { status = await mark(); });
    expect(status).toBe(200);
    expect(await command(install.commandId)).toMatchObject({ status: 'failed', result: { reason: 'operator_marked_failed' } });
    expect((await result(install.resultId)).status).toBe('failed');
  });
});

// ── A lost lock race ────────────────────────────────────────────────────────

describe('a deadlock', () => {
  for (const transport of TRANSPORTS) {
    // The method of deadlockRetry.integration.test.ts: the competitor's own check never runs, and the
    // cycle is complete when the answer starts to wait, so the answer is always the one that loses.
    runDb(`an answer that loses a deadlock is stored (${transport})`, async () => {
      const install = await handedOver();
      let locks = 0;
      let reached!: () => void;
      const holdsRow = new Promise<void>((resolve) => { reached = resolve; });
      let goOn!: () => void;
      const gate = new Promise<void>((resolve) => { goOn = resolve; });
      stops.rowLocked = async () => { locks += 1; reached(); await gate; };
      const answer = await ANSWERS[transport](install, 'kept');

      let running!: Promise<unknown>;
      await getTestDb().transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL deadlock_timeout = '60s'`);
        await tx.execute(sql`${commandOf(install.commandId)} FOR UPDATE`);
        running = answer();
        started.push(running);
        const stop = new AbortController();
        const waitsForCommand = waitForLockWaiter('the answer', stop.signal).then(() => { throw new Error('the answer waits for the command without its row'); });
        waitsForCommand.catch(() => undefined);
        await Promise.race([holdsRow, waitsForCommand]).finally(() => stop.abort());
        const [wantsRow] = await startUntilItWaits(async () => { await tx.execute(sql`${rowOf(install.resultId)} FOR UPDATE`); });
        goOn();
        await wantsRow;
      }).finally(() => goOn());
      await running;
      expect(locks).toBe(2);
      await expectStored(install, 'kept');
    });

    runDb(`an answer that loses every time is parked after three tries (${transport})`, async () => {
      const install = await handedOver();
      let tries = 0;
      stops.beforeRowIsWritten = async () => {
        tries += 1;
        throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
      };
      const answer = await ANSWERS[transport](install);
      if (transport === 'rest') await expect(answer()).rejects.toThrow('500');
      else await answer();
      expect(tries).toBe(3);
      expect(await command(install.commandId)).toMatchObject({ status: 'failed', result: { status: 'result_processing_failed' } });
      expect((await result(install.resultId)).status).toBe('pending');
    });
  }
});

// ── Giving a command back in the claim's own transaction ────────────────────

describe('a heartbeat that gives a command back', () => {
  const heartbeat = (install: Install) => async (): Promise<string[]> => {
    const agentId = await deviceAgentId(install.deviceId);
    const claimed = await claimPendingCommandsForDevice({ deviceId: install.deviceId, agentId, installIncarnation: 1 }, 10, 'agent');
    expect(claimed.map(({ id }) => id)).toEqual([install.commandId]);
    return (await prepareClaimedCommandsForDelivery(claimed)).map(({ id }) => id);
  };
  const inOneTransaction = <T>(path: () => Promise<T>) => withDbAccessContext(
    { scope: 'organization', orgId: first.orgId, accessibleOrgIds: [first.orgId] }, path);

  for (const [what, error] of [
    ['refused', () => new CommandDeliveryRefusedError('no')],
    ['deferred', () => new CommandDeliveryDeferredError('not yet')],
    ['failed', () => new Error('storage is away')],
  ] as const) {
    runDb(`never asks for the row (payload ${what})`, async () => {
      const [install] = await installs('queued');
      deliveryRefreshers.software_install = async () => { throw error(); };
      expect(await endsWhileHeld(rowOf(install!.resultId), () => inOneTransaction(heartbeat(install!)))).toEqual([]);
      expect(await command(install!.commandId)).toMatchObject({ status: 'pending', executedAt: null });
    });
  }

  runDb('a cancel that waits for the claimed command finds it queued after the heartbeat commits', async () => {
    const [install] = await installs('queued');
    deliveryRefreshers.software_install = async () => { throw new CommandDeliveryDeferredError('not yet'); };
    const beat = await holdOpen(heartbeat(install!));
    const [cancel] = await startUntilItWaits(() => cancelOf([install!.deviceId]));
    await beat.release();
    expect(await cancel).toEqual([install!.commandId]);
    expect((await command(install!.commandId)).status).toBe('cancelled');
    expect((await result(install!.resultId)).status).toBe('cancelled');
  });
});

describe('a push inside the transaction that claimed the command', () => {
  runDb('gives it back without asking for the row', async () => {
    const install = await notQueuedYet();
    const sent = await endsWhileHeld(rowOf(install.resultId), () => withSystemDbAccessContext(() => dispatchDeviceCommand(pushOf(install))));
    if (!sent.ok) throw new Error(sent.error);
    expect(sent.delivery).toBe('queued_live');
    expect(await command(sent.command.id)).toMatchObject({ status: 'pending', executedAt: null });
  });

  runDb('gives it back without asking for the row when the payload fails', async () => {
    const install = await notQueuedYet();
    deliveryRefreshers.software_install = async () => { throw new Error('storage is away'); };
    const sent = await endsWhileHeld(rowOf(install.resultId), () => withSystemDbAccessContext(() => dispatchDeviceCommand(pushOf(install))));
    if (!sent.ok) throw new Error(sent.error);
    expect(await command(sent.command.id)).toMatchObject({ status: 'pending', executedAt: null, result: { deliveryDeferred: expect.any(String) } });
  });
});

// ── The cancel of many commands ─────────────────────────────────────────────

describe('cancelling many commands', () => {
  runDb('an install queued meanwhile never makes the function wait for a row while it holds a command', async () => {
    const [early] = await installs('queued');
    let late!: Install;
    let lateRow!: Awaited<ReturnType<typeof holdOpen>>;
    const [cancel] = await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`${rowOf(early!.resultId)} FOR UPDATE`);
      const running = await startUntilItWaits(cancelTenant);
      expect(await isHeld(commandOf(early!.commandId))).toBe(false);
      [late] = (await installs('queued')) as [Install];
      lateRow = await holdOpen(() => lockInstallRowOfCommand(db, late.commandId));
      return running;
    });
    expect(await endsWithoutWaiting(() => cancel!)).toEqual([early!.commandId]);
    expect((await command(early!.commandId)).status).toBe('cancelled');
    expect((await command(late.commandId))).toMatchObject({ status: 'pending', result: null });
    expect((await result(late.resultId)).status).toBe('pending');

    await lateRow.release();
    expect(await cancelTenant()).toEqual([late.commandId]);
    expect((await result(late.resultId)).status).toBe('cancelled');
  });

  runDb('an install queued meanwhile whose row is free is cancelled too', async () => {
    const [early] = await installs('queued');
    let late!: Install;
    const [cancel] = await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`${rowOf(early!.resultId)} FOR UPDATE`);
      const running = await startUntilItWaits(cancelTenant);
      expect(await isHeld(commandOf(early!.commandId))).toBe(false);
      [late] = (await installs('queued')) as [Install];
      return running;
    });
    expect((await cancel)!.sort()).toEqual([early!.commandId, late.commandId].sort());
    expect((await result(late.resultId)).status).toBe('cancelled');
  });

  /** Takes the command of an install away; what it returns queues the very same one again. */
  async function queuedLater(install: Install): Promise<() => Promise<void>> {
    const kept = await command(install.commandId);
    await getTestDb().delete(deviceCommands).where(eq(deviceCommands.id, install.commandId));
    return async () => {
      await getTestDb().insert(deviceCommands).values(kept);
      await getTestDb().update(deploymentResults).set({ deviceCommandId: kept.id }).where(eq(deploymentResults.id, install.resultId));
    };
  }

  runDb('the suspension of a partner also ends an install that was queued meanwhile and whose failed push holds its row', async () => {
    const [early] = await installs('queued');
    const late = await handedOver();
    const at = await claimedAt(late);
    const queueIt = await queuedLater(late);
    const admin = await createUser({ partnerId, email: `suspends-${randomUUID()}@example.com` });
    await getTestDb().update(users).set({ isPlatformAdmin: true }).where(eq(users.id, admin.id));

    let goOn!: () => void;
    const gate = new Promise<void>((resolve) => { goOn = resolve; });
    let pushed!: Promise<void>;
    let pushPid!: number;
    stops.betweenTheReads = async () => {
      await queueIt();
      await new Promise<void>((resolve, reject) => {
        stops.rowLocked = async () => { pushPid = await backendPid(db); resolve(); await gate; };
        // Another request's push: not in the transaction of the suspension.
        pushed = runOutsideDbContext(failedPush(late, at));
        started.push(pushed);
        pushed.catch(reject);
      });
    };

    const app = new Hono();
    app.post('/suspend', (c) => {
      c.set('auth' as never, { user: { id: admin.id, email: admin.email } } as never);
      return suspendPartnerForAbuse(c, partnerId, 'integration test suspend');
    });
    const suspended = Promise.resolve(app.request('/suspend', { method: 'POST' }));
    started.push(suspended);
    try {
      await expect.poll(async () => (await command(early!.commandId)).status, { timeout: 5000 }).toBe('cancelled');
      expect((await getTestDb().select().from(partners).where(eq(partners.id, partnerId)))[0]!.status).toBe('suspended');
      expect((await command(late.commandId)).status).toBe('sent');
      await onlyWaiterFor(pushPid);
    } finally {
      goOn();
    }
    await pushed;
    const res = await suspended;
    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty('commandCancelFailed');
    expect(await command(late.commandId)).toMatchObject({ status: 'cancelled', result: { reason: 'partner_suspended_for_abuse' } });
    expect((await result(late.resultId)).status).toBe('cancelled');
    const uninstalls = await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.type, 'self_uninstall'));
    expect(uninstalls.map(({ status }) => status)).toEqual(['pending', 'pending']);
  });

  runDb('no install can be queued between the two reads of an offboarding: it holds the devices', async () => {
    const [install] = await installs('queued');
    const queueIt = await queuedLater(install!);
    await getTestDb().update(organizations).set({ status: 'offboarding' }).where(eq(organizations.id, first.orgId));
    let queued!: Promise<void>;
    let sweptWhileItWaited = false;
    stops.betweenTheReads = async () => {
      queued = queueIt();
      started.push(queued);
      queued.catch(() => undefined);
      await onlyWaiterFor(await backendPid(db));
      sweptWhileItWaited = true;
    };
    expect(await queueOrganizationOffboardingDrain(first.orgId, null, {} as never)).toMatchObject({ uninstallsQueued: 1 });
    expect(sweptWhileItWaited).toBe(true);
    await queued;
  });

  runDb('an install without a result row is cancelled as before', async () => {
    const [install] = await installs('queued');
    await getTestDb().delete(deploymentResults).where(eq(deploymentResults.id, install!.resultId));
    expect(await cancelOf([install!.deviceId])).toEqual([install!.commandId]);
    expect((await command(install!.commandId)).status).toBe('cancelled');
  });

  runDb('other types take no row lock', async () => {
    const [install] = await installs('queued');
    await setCommand(install!.commandId, { type: 'software_update' });
    // The payload still names the deployment; only the link by command id would make the hook touch the row.
    await getTestDb().update(deploymentResults).set({ deviceCommandId: null }).where(eq(deploymentResults.id, install!.resultId));
    expect(await endsWhileHeld(rowOf(install!.resultId), () => cancelOf([install!.deviceId]))).toEqual([install!.commandId]);
    expect((await result(install!.resultId)).status).toBe('pending');
  });
});

// ── Two paths on the same install ───────────────────────────────────────────

describe('two paths on the same install', () => {
  for (const [one, other] of [['websocket', 'rest'], ['rest', 'websocket']] as const) {
    runDb(`the answer over both transports, ${one} first`, async () => {
      const install = await handedOver();
      await oneBeforeTheOther(install, await ANSWERS[one](install, 'the first'), await ANSWERS[other](install, 'the second'));
      await expectStored(install, 'the first');
    });
  }

  for (const transport of TRANSPORTS) {
    runDb(`answer (${transport}) and reaper, the answer first`, async () => {
      const install = await handedOver(2 * DAY);
      await oneWhileTheOtherEnds(install, await ANSWERS[transport](install, 'late'), reaperRun);
      await expectStored(install, 'late');
    });

    runDb(`answer (${transport}) and reaper, the reaper first`, async () => {
      const install = await handedOver(2 * DAY);
      const answer = await ANSWERS[transport](install, 'late');
      const reaper = await holdOpen(() => reapStaleSoftwareInstallCommands());
      expect(reaper.value).toBe(1);
      const [running] = await startUntilItWaits(answer);
      await reaper.release();
      await running;
      // A result after the server's timeout still opens the command again; its success completes the row.
      expect(await command(install.commandId)).toMatchObject({ status: 'completed', result: { stdout: 'late' } });
      expect(await result(install.resultId)).toMatchObject({ status: 'completed', output: 'late' });
    });

    runDb(`the reaper leaves a row whose success is being stored (${transport})`, async () => {
      const install = await handedOver(80 * MINUTE);
      let reached!: () => void;
      const commandWritten = new Promise<void>((resolve) => { reached = resolve; });
      let goOn!: () => void;
      const gate = new Promise<void>((resolve) => { goOn = resolve; });
      stops.beforeRowIsWritten = async () => { reached(); await gate; };
      const answer = (await ANSWERS[transport](install, 'success'))();
      started.push(answer);
      try {
        await commandWritten;
        expect(await isHeld(commandOf(install.commandId))).toBe(true);
        await endsWithoutWaiting(reaperRun);
        expect((await result(install.resultId)).status).toBe('pending');
      } finally {
        goOn();
      }
      await answer;
      await expectStored(install, 'success');
    });

    runDb(`answer (${transport}) and mark as failed, the answer first`, async () => {
      const install = await handedOver(20 * MINUTE);
      const [, status] = await oneBeforeTheOther(install, await ANSWERS[transport](install, 'just now'), await markFailed(install));
      expect(status).toBe(409);
      await expectStored(install, 'just now');
    });

    runDb(`answer (${transport}) and mark as failed, the mark first`, async () => {
      const install = await handedOver(20 * MINUTE);
      const [status] = await oneBeforeTheOther(install, await markFailed(install), await ANSWERS[transport](install, 'too late'));
      expect(status).toBe(200);
      expect(await command(install.commandId)).toMatchObject({ status: 'completed', result: { stdout: 'too late' } });
      // The software is on the device, so the success completes the row.
      expect(await result(install.resultId)).toMatchObject({ status: 'completed', output: 'too late' });
    });

    runDb(`cancelling all commands of a tenant and an agent's answer (${transport}) finish, the answer first`, async () => {
      const install = await handedOver();
      const [other] = await installs('queued');
      const [, cancelled] = await oneBeforeTheOther(install, await ANSWERS[transport](install, 'done'), cancelTenant);
      expect(cancelled).toEqual([other!.commandId]);
      await expectStored(install, 'done');
      expect((await result(other!.resultId)).status).toBe('cancelled');
    });

    runDb(`cancelling all commands of a tenant and an agent's answer (${transport}) finish, the cancel first`, async () => {
      const install = await handedOver();
      const [other] = await installs('queued');
      const [cancelled] = await oneBeforeTheOther(install, cancelTenant, await ANSWERS[transport](install, 'done'));
      expect(cancelled.sort()).toEqual([install.commandId, other!.commandId].sort());
      expect((await command(install.commandId)).status).toBe('cancelled');
      expect((await result(install.resultId)).status).toBe('cancelled');
    });

    runDb(`failed push and answer (${transport}), the push first`, async () => {
      const install = await handedOver();
      await oneBeforeTheOther(install, failedPush(install, await claimedAt(install)), await ANSWERS[transport](install, 'it got there'));
      await expectStored(install, 'it got there');
    });

    runDb(`failed push and answer (${transport}), the answer first`, async () => {
      const install = await handedOver();
      await oneBeforeTheOther(install, await ANSWERS[transport](install, 'it got there'), failedPush(install, await claimedAt(install)));
      await expectStored(install, 'it got there');
    });
  }

  // Another organization queued it, so the next claim refuses it: only then does a claim need the row.
  runDb('failed push and claim, the push first', async () => {
    const install = await handedOver();
    await setCommand(install.commandId, { submittedOrgId: second.orgId });
    const [, claim] = await oneWhileTheOtherEnds(install, failedPush(install, await claimedAt(install)), push(install));
    expect(claim).toEqual({ status: 'not_claimable', id: install.commandId });
    expect((await command(install.commandId)).status).toBe('pending');
    expect(await push(install)()).toMatchObject({ status: 'cancelled' });
    expect((await result(install.resultId)).status).toBe('cancelled');
  });

  runDb('failed push and claim, the claim first', async () => {
    const install = await handedOver();
    const at = await claimedAt(install);
    // Given back once already, and claimed again while the release of that push is still on its way.
    await setCommand(install.commandId, { status: 'pending', executedAt: null, submittedOrgId: second.orgId });
    const claim = await holdOpen(push(install));
    expect(claim.value).toMatchObject({ status: 'cancelled' });
    const [release] = await startUntilItWaits(failedPush(install, at));
    await claim.release();
    await release;
    expect(await command(install.commandId)).toMatchObject({ status: 'cancelled', result: { reason: 'device_moved_org' } });
    expect((await result(install.resultId)).status).toBe('cancelled');
  });
});
