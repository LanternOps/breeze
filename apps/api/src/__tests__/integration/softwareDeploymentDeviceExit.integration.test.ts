/**
 * What happens to a device's installs when the device moves to another
 * organization, is decommissioned, is deleted, or gets a new install of the
 * agent: which rows end, and in which order the locks are taken (device, result
 * rows, commands).
 *
 * Real Postgres, real connections, no guessed sleeps. The two shapes are those
 * of softwareInstallLockOrderWaiting.integration.test.ts:
 *  - order: this connection holds a result row, the path must come to wait for
 *    it, and every command of the device must still be free while it waits;
 *  - both arrivals: this connection holds the command, so the first path stops
 *    with the row in its hands and before the command; the second one starts
 *    then. Both must end, in the state that one after the other gives.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts --maxWorkers 1 \
 *     src/__tests__/integration/softwareDeploymentDeviceExit.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq, ne, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies, deploymentResults, deviceCommands, devices, softwareDeployments,
} from '../../db/schema';
import { deviceRestorePointAttempts } from '../../db/schema/deviceRestorePointAttempts';
import type { AuthContext } from '../../middleware/auth';
import { createAgentWsHandlers } from '../../routes/agentWs';
import { commandsRoutes } from '../../routes/agents/commands';
import { claimPendingCommandForDelivery } from '../../services/commandDispatch';
import { deliveryRefreshers } from '../../services/commandDelivery';
import { decommissionDeviceInTransaction } from '../../services/deviceDecommission';
import { deleteDeviceCascade } from '../../services/deviceDeletion';
import { runInstallIncarnationBoundary } from '../../services/deviceInstallBoundary';
import { moveDeviceOrgInTransaction } from '../../services/deviceOrgMove/moveDeviceOrgInTransaction';
import { confirmRebindIntent } from '../../services/deviceReattach/confirm';
import { requestDeviceReattach } from '../../services/deviceReattach/requestIntent';
import { stageRebindIntent } from '../../services/deviceReattach/stage';
import { cancelSoftwareDeployment } from '../../services/softwareDeploymentLifecycle';
import { AGENT_INSTALLED_AGAIN } from '../../services/softwareDeploymentWaiting';
import { softwareDeploymentStatusSql } from '../../services/softwareDeploymentQueries';
import { pgErrorCode } from '../../utils/pgErrors';
import { createUser, deviceAgentId } from './db-utils';
import { seedAgentDevice, seedReattachTenant, silentTarget, stagedSet, targetVersionOf } from './deviceReattachFixtures';
import {
  backendPid, commandOf, endOpenPaths, endsWithoutWaiting, holdOpen, isHeld, onlyWaiterFor, rowOf, started, startUntilItWaits,
} from './helpers/heldLocks';
import {
  createPolicyWindowDeployment, createWindowOrganization, expectRowLockedBeforeCommand, seedWindowOrganizations, type PolicyWindowRow,
  type PolicyWindowRowState, type WindowOrganization,
} from './policyWindowDeployment.fixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

let partnerId: string;
let first: WindowOrganization;
let second: WindowOrganization;
let actorId: string;

beforeEach(async () => {
  if (!process.env.DATABASE_URL) return;
  ({ partnerId, first, second } = await seedWindowOrganizations());
  actorId = (await createUser({ partnerId, email: 'device-exit@example.com' })).id;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await endOpenPaths();
});

type Row = PolicyWindowRow & { deploymentId: string };
type Install = Row & { commandId: string };

const command = async (id: string) => (await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, id)))[0];
const result = async (id: string) => (await getTestDb().select().from(deploymentResults).where(eq(deploymentResults.id, id)))[0];
const device = async (id: string) => (await getTestDb().select().from(devices).where(eq(devices.id, id)))[0];
const deviceOf = (id: string) => sql`SELECT id FROM devices WHERE id = ${id}::uuid`;

/** One device with a row in each state, each in a deployment of its own. */
async function deviceWith(...states: PolicyWindowRowState[]): Promise<Row[]> {
  const rows: Row[] = [];
  for (const state of states) {
    const { deploymentId, rows: [row] } = await createPolicyWindowDeployment({ org: first, rows: [state] });
    rows.push({ ...row!, deploymentId });
  }
  const deviceId = rows[0]!.deviceId;
  for (const row of rows.slice(1)) {
    await getTestDb().update(deploymentResults).set({ deviceId }).where(eq(deploymentResults.id, row.resultId));
    if (row.commandId) await getTestDb().update(deviceCommands).set({ deviceId }).where(eq(deviceCommands.id, row.commandId));
    row.deviceId = deviceId;
  }
  return rows;
}
const oneInstall = async (state: 'queued' | 'handed_over' = 'queued'): Promise<Install> => (await deviceWith(state))[0] as Install;

// ── The four paths ──────────────────────────────────────────────────────────

const inTransaction = <T>(path: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<T>): Promise<T> =>
  withSystemDbAccessContext(() => db.transaction(path));
const PATHS = {
  move: (deviceId: string): Promise<unknown> => inTransaction((tx) => moveDeviceOrgInTransaction(tx, {
    deviceId, sourceOrgId: first.orgId, targetOrgId: second.orgId, targetSiteId: second.siteIds[0], targetOrgName: 'second',
    deviceLinkGroupId: null, acceptCurrencyMismatch: false, actor: { userId: actorId, allowedSiteIds: undefined },
    stepUp: null, via: 'generic_move',
  })),
  decommission: (deviceId: string): Promise<unknown> => inTransaction((tx) => decommissionDeviceInTransaction(tx, {
    deviceId, queueUninstall: true, actorUserId: actorId,
  })),
  deletion: (deviceId: string): Promise<unknown> => inTransaction((tx) => deleteDeviceCascade(tx, deviceId)),
  'new agent': (deviceId: string): Promise<unknown> => withSystemDbAccessContext(() => runInstallIncarnationBoundary({
    deviceId, expectedIncarnation: 1, actorUserId: actorId,
  })),
} as const;
type Path = keyof typeof PATHS;
const NAMES = Object.keys(PATHS) as Path[];
/** The reason each path leaves on a queued install. A deletion leaves nothing. */
const REASON: Record<Exclude<Path, 'deletion'>, string> = {
  move: 'device_moved_org', decommission: 'device_decommissioned', 'new agent': 'superseded_by_reattach',
};
const BEFORE_DELIVERY = 'Cancelled before the device received it';

/**
 * What the path leaves of an install. After a new install of the agent the
 * device waits for its next window again when nobody had taken the command; when
 * the old agent had it, nobody knows what became of it.
 */
async function expectEndedBy(path: Path, install: Install, was: 'queued' | 'handed_over' = 'queued'): Promise<void> {
  if (path === 'deletion') {
    expect(await device(install.deviceId)).toBeUndefined();
    expect(await command(install.commandId)).toBeUndefined();
    expect(await result(install.resultId)).toBeUndefined();
    return;
  }
  expect(await command(install.commandId)).toMatchObject({ status: 'cancelled', result: { reason: REASON[path] } });
  expect(await result(install.resultId)).toMatchObject(path !== 'new agent'
    ? { status: 'cancelled', errorMessage: BEFORE_DELIVERY }
    : was === 'queued'
      ? { status: 'pending', retryCount: 1, windowNextCheckAt: expect.any(Date), errorMessage: null, completedAt: null }
      : { status: 'failed', retryCount: 0, windowNextCheckAt: null, errorMessage: AGENT_INSTALLED_AGAIN });
}

/** A new install of the agent sent the device back to waiting, then the deployment was cancelled. */
async function expectWaitCancelled(install: Install): Promise<void> {
  expect(await command(install.commandId)).toMatchObject({ status: 'cancelled', result: { reason: REASON['new agent'] } });
  expect(await result(install.resultId)).toMatchObject({ status: 'cancelled', retryCount: 1, errorMessage: null });
}

// ── The other side of a pair ────────────────────────────────────────────────

const orgContext = (orgId: string): DbAccessContext => ({
  scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], currentPartnerId: null,
});
const noSocket = { send: () => {} } as never;
/** The routes of the agent, called as the device in the organization it is in now. */
async function agentRoutes(deviceId: string): Promise<{ app: Hono; agentId: string }> {
  const { agentId, orgId, siteId } = (await device(deviceId))!;
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('agent' as never, { installIncarnation: 1, deviceId, agentId, orgId, partnerId, siteId, role: 'agent' } as never);
    await withDbAccessContext(orgContext(orgId), next);
  });
  app.route('/agents', commandsRoutes);
  return { app, agentId };
}
type Answer = (install: Install) => Promise<() => Promise<unknown>>;
/** Each transport, made ready: what it returns is the answer alone. */
const ANSWERS: Record<'websocket' | 'rest', Answer> = {
  websocket: async (install) => {
    const agentId = await deviceAgentId(install.deviceId);
    const handlers = createAgentWsHandlers(agentId, {
      agentId, siteId: first.siteIds[0], installIncarnation: 1, deviceId: install.deviceId, orgId: first.orgId, partnerId,
    });
    await handlers.onOpen({}, noSocket);
    const data = JSON.stringify({ type: 'command_result', commandId: install.commandId, status: 'completed', exitCode: 0, stdout: 'done' });
    return async () => {
      try {
        await handlers.onMessage({ data } as MessageEvent, noSocket);
      } finally {
        await handlers.onClose({}, noSocket);
      }
    };
  },
  rest: async (install) => {
    const { app, agentId } = await agentRoutes(install.deviceId);
    return async () => (await app.request(`/agents/${agentId}/commands/${install.commandId}/result`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commandId: install.commandId, status: 'completed', exitCode: 0, stdout: 'done' }),
    })).status;
  },
};
const TRANSPORTS = ['websocket', 'rest'] as const;

const cancelDeployment = (install: Install) => (): Promise<{ status: number }> => withDbAccessContext(orgContext(first.orgId), () => cancelSoftwareDeployment({
  auth: { user: { id: actorId }, scope: 'organization', orgId: first.orgId } as unknown as AuthContext,
  permissions: undefined, orgId: first.orgId, deploymentId: install.deploymentId, payload: {}, audit: () => undefined,
}));
const claim = (install: Install) => () => claimPendingCommandForDelivery(install.commandId);

/**
 * `one` stops with the row in its hands because this connection holds the
 * command, `other` starts then and waits for `one`. Then both run on, and
 * neither may lose a lock on the way: the answers would try again and hide it.
 */
async function oneBeforeTheOther<A, B>(install: Install, one: () => Promise<A>, other: () => Promise<B>): Promise<[A, B]> {
  const warn = vi.spyOn(console, 'warn');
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
  const ended = await Promise.all([paths.running!, paths.behind]);
  expect(warn.mock.calls.map(([text]) => String(text)).filter((text) => text.includes('transient lock error'))).toEqual([]);
  for (const outcome of ended) if (typeof outcome === 'number') expect(outcome).toBeLessThan(500);
  return ended;
}

// ── Which rows end ──────────────────────────────────────────────────────────

const MOVED = 'The device moved to another organization. The software was not installed.';
const DECOMMISSIONED = 'The device was decommissioned. The software was not installed.';

describe('the rows of a device that leaves', () => {
  for (const [path, text] of [['move', MOVED], ['decommission', DECOMMISSIONED]] as const) {
    runDb(`${path}: a waiting device is cancelled with its reason`, async () => {
      const [waiting] = await deviceWith('waiting');
      const before = (await result(waiting!.resultId))!;
      await PATHS[path](waiting!.deviceId);
      expect(await result(waiting!.resultId)).toEqual({
        ...before, status: 'cancelled', errorMessage: text, windowNextCheckAt: null, completedAt: expect.any(Date),
      });
      const commands = await getTestDb().select().from(deviceCommands).where(and(
        eq(deviceCommands.deviceId, waiting!.deviceId), ne(deviceCommands.type, 'self_uninstall')));
      expect(commands).toEqual([]);
    });

    runDb(`${path}: a queued install is cancelled as today, and what has ended or is with the agent is not touched`, async () => {
      const [queued, ...others] = await deviceWith('queued', 'handed_over', 'completed', 'failed', 'cancelled');
      const before = await Promise.all(others.map((row) => result(row.resultId)));
      await PATHS[path](queued!.deviceId);
      await expectEndedBy(path, queued as Install);
      expect(await Promise.all(others.map((row) => result(row.resultId)))).toEqual(before);
      expect((await command(others[0]!.commandId!))!.status).toBe('sent');
    });
  }

  runDb('other devices of the same deployment go on waiting', async () => {
    const { rows } = await createPolicyWindowDeployment({ org: first, rows: ['waiting', 'waiting', 'waiting'] });
    await PATHS.move(rows[0]!.deviceId);
    await PATHS.decommission(rows[1]!.deviceId);
    expect((await result(rows[2]!.resultId))).toMatchObject({ status: 'pending', windowNextCheckAt: expect.any(Date) });
  });

  runDb('a device that leaves its organization takes no waiting row with it', async () => {
    const [waiting] = await deviceWith('waiting');
    await PATHS.move(waiting!.deviceId);
    const rowsSeenBy = (orgId: string) => withDbAccessContext(orgContext(orgId), () => db
      .select({ id: deploymentResults.id, status: deploymentResults.status }).from(deploymentResults));
    expect(await rowsSeenBy(first.orgId)).toEqual([]);
    expect(await rowsSeenBy(second.orgId)).toEqual([{ id: waiting!.resultId, status: 'cancelled' }]);
    expect(await getTestDb().select().from(deviceCommands)).toEqual([]);
  });

  runDb('a person of the organization decommissions a waiting device', async () => {
    const [waiting] = await deviceWith('waiting');
    await withDbAccessContext(orgContext(first.orgId), () => db.transaction((tx) => decommissionDeviceInTransaction(tx, {
      deviceId: waiting!.deviceId, queueUninstall: false, actorUserId: actorId,
    })));
    expect(await result(waiting!.resultId)).toMatchObject({ status: 'cancelled', errorMessage: DECOMMISSIONED });
  });

  runDb('deleting the last device leaves the deployment cancelled', async () => {
    const { deploymentId, rows } = await createPolicyWindowDeployment({ org: first, rows: ['waiting', 'waiting'] });
    const status = async () => (await getTestDb().select({ status: softwareDeploymentStatusSql() }).from(softwareDeployments)
      .where(eq(softwareDeployments.id, deploymentId)))[0]!.status;
    await PATHS.deletion(rows[0]!.deviceId);
    expect(await status()).toBe('pending');
    await PATHS.deletion(rows[1]!.deviceId);
    expect(await status()).toBe('cancelled');
  });

  runDb('a new agent leaves a waiting row as it is, a queued install waits again, and one that the old agent had fails', async () => {
    const [waiting, queued, sent] = await deviceWith('waiting', 'queued', 'handed_over');
    const before = await result(waiting!.resultId);
    await PATHS['new agent'](waiting!.deviceId);
    expect(await result(waiting!.resultId)).toEqual(before);
    await expectEndedBy('new agent', queued as Install);
    await expectEndedBy('new agent', sent as Install, 'handed_over');
  });
});

// ── Order ───────────────────────────────────────────────────────────────────

describe('device, then rows, then commands', () => {
  for (const path of NAMES) {
    for (const held of ['queued', 'waiting'] as const) {
      runDb(`${path}: waits for a ${held} row and holds no command`, async () => {
        const rows = await deviceWith('queued', 'queued', 'waiting');
        const { deviceId } = rows[0]!;
        const [other] = await getTestDb().insert(deviceCommands).values({ deviceId, type: 'refresh_inventory', status: 'pending' })
          .returning({ id: deviceCommands.id });
        const commandIds = [...rows.flatMap(({ commandId }) => commandId ?? []), other!.id];
        const resultId = [...rows].reverse().find(({ state }) => state === held)!.resultId;
        await expectRowLockedBeforeCommand({ resultId, commandIds }, () => PATHS[path](deviceId));
        await expectEndedBy(path, rows[0] as Install);
        await expectEndedBy(path, rows[1] as Install);
      });
    }

    runDb(`${path}: a heartbeat's update of the device waits for the path and for nothing else`, async () => {
      const install = await oneInstall();
      const [running, beat] = await getTestDb().transaction(async (tx) => {
        await tx.execute(sql`${rowOf(install.resultId)} FOR UPDATE`);
        const [waits] = await startUntilItWaits(() => PATHS[path](install.deviceId));
        const pathPid = await onlyWaiterFor(await backendPid(tx));
        expect(await isHeld(deviceOf(install.deviceId))).toBe(true);
        const update = withSystemDbAccessContext(() => db.update(devices).set({ lastSeenAt: new Date() })
          .where(eq(devices.id, install.deviceId)).returning({ id: devices.id }));
        started.push(update);
        await onlyWaiterFor(pathPid);
        return [waits!, update] as const;
      });
      await running;
      expect(await beat).toHaveLength(path === 'deletion' ? 0 : 1);
    });
  }

  runDb('a decommission keeps new work off the device from its first lock', async () => {
    const install = await oneInstall();
    const [running, queued] = await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`${rowOf(install.resultId)} FOR UPDATE`);
      const [waits] = await startUntilItWaits(() => PATHS.decommission(install.deviceId));
      const pathPid = await onlyWaiterFor(await backendPid(tx));
      // Queueing a command takes a key share of its device.
      const share = withSystemDbAccessContext(() => db.execute(sql`${deviceOf(install.deviceId)} FOR KEY SHARE`));
      started.push(share);
      await onlyWaiterFor(pathPid);
      return [waits!, share] as const;
    });
    await Promise.all([running, queued]);
  });

  runDb('two decommissions of one device finish', async () => {
    const [queued, waiting] = await deviceWith('queued', 'waiting');
    await oneBeforeTheOther(queued as Install, () => PATHS.decommission(queued!.deviceId), () => PATHS.decommission(queued!.deviceId));
    await expectEndedBy('decommission', queued as Install);
    expect(await result(waiting!.resultId)).toMatchObject({ status: 'cancelled', errorMessage: DECOMMISSIONED });
    const uninstalls = await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.type, 'self_uninstall'));
    expect(uninstalls.map(({ status }) => status)).toEqual(['pending']);
  });
});

// ── Two paths on the same install ───────────────────────────────────────────

describe('a path of the device beside another path on the same install', () => {
  for (const path of NAMES) {
    for (const transport of TRANSPORTS) {
      runDb(`${path} and an answer (${transport}), the ${path} first`, async () => {
        const install = await oneInstall();
        await oneBeforeTheOther(install, () => PATHS[path](install.deviceId), await ANSWERS[transport](install));
        await expectEndedBy(path, install);
      });

      runDb(`${path} and an answer (${transport}), the answer first`, async () => {
        const install = await oneInstall('handed_over');
        await oneBeforeTheOther(install, await ANSWERS[transport](install), () => PATHS[path](install.deviceId));
        if (path === 'deletion') return expectEndedBy(path, install);
        expect(await command(install.commandId)).toMatchObject({ status: 'completed', result: { stdout: 'done' } });
        expect(await result(install.resultId)).toMatchObject({ status: 'completed', output: 'done' });
      });
    }

    runDb(`${path} and a cancel of the deployment, the ${path} first`, async () => {
      const install = await oneInstall();
      const [, cancelled] = await oneBeforeTheOther(install, () => PATHS[path](install.deviceId), cancelDeployment(install));
      expect(cancelled.status).toBe(200);
      // The device waits again by then, and the cancel ends that wait.
      if (path === 'new agent') return expectWaitCancelled(install);
      await expectEndedBy(path, install);
    });

    runDb(`${path} and a cancel of the deployment, the cancel first`, async () => {
      const install = await oneInstall();
      const [cancelled] = await oneBeforeTheOther(install, cancelDeployment(install), () => PATHS[path](install.deviceId));
      expect(cancelled.status).toBe(200);
      if (path === 'deletion') return expectEndedBy(path, install);
      expect(await command(install.commandId)).toMatchObject({ status: 'cancelled', result: { error: 'Deployment cancelled before delivery' } });
      expect(await result(install.resultId)).toMatchObject({ status: 'cancelled', errorMessage: null });
    });

    runDb(`${path} and a claim, the ${path} first`, async () => {
      const install = await oneInstall();
      const exit = await holdOpen(() => PATHS[path](install.deviceId));
      expect(await endsWithoutWaiting(claim(install))).toEqual({ status: 'not_claimable', id: install.commandId });
      await exit.release();
      await expectEndedBy(path, install);
    });

    runDb(`${path} and a claim that hands the command over, the claim first`, async () => {
      const install = await oneInstall();
      const claimed = await holdOpen(claim(install));
      expect(claimed.value).toMatchObject({ status: 'claimed' });
      const [exit] = await startUntilItWaits(() => PATHS[path](install.deviceId));
      expect(await isHeld(rowOf(install.resultId))).toBe(true);
      await claimed.release();
      await exit;
      if (path === 'deletion' || path === 'new agent') return expectEndedBy(path, install, 'handed_over');
      // The agent has the command: neither path takes it back, and its row stays open.
      expect((await command(install.commandId))!.status).toBe('sent');
      expect(await result(install.resultId)).toMatchObject({ status: 'pending', errorMessage: null, completedAt: null });
    });

    runDb(`${path} and a claim that refuses the install, the claim first`, async () => {
      const install = await oneInstall();
      await getTestDb().update(deviceCommands).set({ submittedOrgId: second.orgId }).where(eq(deviceCommands.id, install.commandId));
      const refused = await holdOpen(claim(install));
      expect(refused.value).toMatchObject({ status: 'cancelled' });
      const [exit] = await startUntilItWaits(() => PATHS[path](install.deviceId));
      expect(await isHeld(deviceOf(install.deviceId))).toBe(true);
      await refused.release();
      await exit;
      if (path === 'deletion') return expectEndedBy(path, install);
      expect((await command(install.commandId))!.status).toBe('cancelled');
      expect((await result(install.resultId))!.status).toBe('cancelled');
    });
  }

  // The server gave up on the command and its row has failed. A late answer still locks the row, then the command.
  runDb('deletion and a late answer to an install that has ended finish in both arrivals', async () => {
    for (const answerFirst of [true, false]) {
      const install = (await deviceWith('failed'))[0] as Install;
      await getTestDb().update(deviceCommands).set({ result: { status: 'timeout', timedOutBy: 'server' } })
        .where(eq(deviceCommands.id, install.commandId));
      const answer = await ANSWERS.rest(install);
      const deletion = () => PATHS.deletion(install.deviceId);
      await (answerFirst ? oneBeforeTheOther(install, answer, deletion) : oneBeforeTheOther(install, deletion, answer));
      await expectEndedBy('deletion', install);
    }
  });
});

// ── A late success of an earlier attempt ────────────────────────────────────

describe('a path of the device beside a late success of attempt 1, which closes command 2', () => {
  /** The server gave up on command 1, and command 2 is queued. `install` is command 1, `next` command 2. */
  async function secondAttemptQueued(): Promise<{ install: Install; next: Install }> {
    const install = await oneInstall('handed_over');
    await getTestDb().update(deviceCommands)
      .set({ status: 'failed', completedAt: new Date(), result: { status: 'timeout', timedOutBy: 'server' } })
      .where(eq(deviceCommands.id, install.commandId));
    const [queued] = await getTestDb().insert(deviceCommands).values({
      deviceId: install.deviceId, type: 'software_install', status: 'pending', submittedOrgId: first.orgId,
      payload: { deploymentId: install.deploymentId, retryCount: 1, softwareName: 'window fixture' },
      deliverBy: new Date(Date.now() + 60 * 60_000),
    }).returning({ id: deviceCommands.id });
    await getTestDb().update(deploymentResults).set({ retryCount: 1, deviceCommandId: queued!.id })
      .where(eq(deploymentResults.id, install.resultId));
    return { install, next: { ...install, commandId: queued!.id } };
  }

  for (const path of NAMES) {
    for (const transport of TRANSPORTS) {
      // Both stop at command 2, with the row in their hands.
      runDb(`${path} (${transport}), the success first`, async () => {
        const { install, next } = await secondAttemptQueued();
        await oneBeforeTheOther(next, await ANSWERS[transport](install), () => PATHS[path](install.deviceId));
        if (path === 'deletion') {
          expect(await command(install.commandId)).toBeUndefined();
          return expectEndedBy(path, next);
        }
        expect(await command(install.commandId)).toMatchObject({ status: 'completed', result: { stdout: 'done' } });
        expect(await command(next.commandId)).toMatchObject({ status: 'cancelled', result: { reason: 'earlier_attempt_succeeded' } });
        expect(await result(install.resultId)).toMatchObject({
          status: 'completed', output: 'done', retryCount: 1, windowNextCheckAt: null, errorMessage: null,
        });
      });

      runDb(`${path} (${transport}), the ${path} first`, async () => {
        const { install, next } = await secondAttemptQueued();
        await oneBeforeTheOther(next, () => PATHS[path](install.deviceId), await ANSWERS[transport](install));
        if (path === 'deletion') {
          expect(await command(install.commandId)).toBeUndefined();
          return expectEndedBy(path, next);
        }
        expect(await command(next.commandId)).toMatchObject({ status: 'cancelled', result: { reason: REASON[path] } });
        const row = await result(install.resultId);
        if (path === 'new agent') {
          // No answer of the old agent is accepted any more.
          expect((await command(install.commandId))!.status).toBe('failed');
          expect(row).toMatchObject({ status: 'pending', retryCount: 2, windowNextCheckAt: expect.any(Date) });
        } else {
          if (path === 'move') {
            // An answer that the move overtook is not taken. One that the device sends after the move is.
            expect((await command(install.commandId))!.status).toBe('failed');
            expect(row).toMatchObject({ status: 'cancelled', errorMessage: BEFORE_DELIVERY, retryCount: 1 });
            expect(await (await ANSWERS.rest(install))()).toBe(200);
          }
          // The software is on the device.
          expect((await command(install.commandId))!.status).toBe('completed');
          expect(await result(install.resultId)).toMatchObject({ status: 'completed', output: 'done', retryCount: 1, windowNextCheckAt: null, errorMessage: null });
        }
      });
    }
  }
});

// ── An install that the agent has just taken ────────────────────────────────

describe('a claim in the middle', () => {
  for (const path of ['move', 'decommission'] as const) {
    runDb(`${path}: the claimed install stays open, the queued one ends`, async () => {
      const [claimed, queued] = (await deviceWith('queued', 'queued')) as [Install, Install];
      const open = await holdOpen(claim(claimed));
      expect(open.value).toMatchObject({ status: 'claimed' });
      const [exit] = await startUntilItWaits(() => PATHS[path](claimed.deviceId));
      await open.release();
      await exit;
      expect((await command(claimed.commandId))!.status).toBe('sent');
      expect(await result(claimed.resultId)).toMatchObject({ status: 'pending', errorMessage: null, completedAt: null });
      await expectEndedBy(path, queued);

      // The agent of a decommissioned device may only answer its uninstall.
      if (path === 'decommission') return;
      expect(await (await ANSWERS.rest(claimed))()).toBe(200);
      expect((await command(claimed.commandId))!.status).toBe('completed');
      expect(await result(claimed.resultId)).toMatchObject({ status: 'completed', output: 'done' });
    });
  }
});

// ── A poll that renews a restore point ──────────────────────────────────────

/** The organization asks for a restore point before every software install. */
async function askForRestorePoints(orgId: string): Promise<void> {
  const pg = getTestDb();
  const [policy] = await pg.insert(configurationPolicies).values({ orgId, name: 'restore points', status: 'active' })
    .returning({ id: configurationPolicies.id });
  await pg.insert(configPolicyFeatureLinks).values({
    configPolicyId: policy!.id, featureType: 'system_protection', inlineSettings: { beforeSoftwareInstall: true },
  });
  await pg.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level: 'organization', targetId: orgId, priority: 0 });
}

/** Gives the install a restore point request that has expired in the queue, with its row in the ledger. */
async function withExpiredRestorePoint(install: Install): Promise<void> {
  const requestId = randomUUID();
  await getTestDb().insert(deviceRestorePointAttempts).values({
    requestId, orgId: first.orgId, deviceId: install.deviceId, deviceCommandId: install.commandId, trigger: 'software_install', status: 'requested',
  });
  const block = {
    v: 1, requestId, enabled: true, label: 'expired', policyRevision: '', resolvedAt: '2020-01-01T00:00:00.000Z', validUntil: '2020-01-02T00:00:00.000Z',
  };
  await getTestDb().update(deviceCommands)
    .set({ payload: sql`jsonb_set(${deviceCommands.payload}, '{restorePoint}', ${JSON.stringify(block)}::jsonb)` })
    .where(eq(deviceCommands.id, install.commandId));
}

/** A wait that Postgres does not see lasts for ever. So it is ended here, and the test fails. */
async function endsInTime<T>(running: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const tooLate = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('the paths wait for each other'));
      void getTestDb().execute(sql`
        SELECT pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0`);
    }, 10_000);
  });
  try {
    return await Promise.race([running, tooLate]);
  } finally {
    clearTimeout(timer);
  }
}

describe('a poll that renews an expired restore point', () => {
  const shipped = deliveryRefreshers.software_install!;
  afterEach(() => { deliveryRefreshers.software_install = shipped; });

  /** A real poll that stops after its claim, before it renews the restore point of `install`. */
  async function pollThatStopsBeforeRenewing(install: Install) {
    let goOn!: () => void;
    const gate = new Promise<void>((resolve) => { goOn = resolve; });
    let stopped!: () => void;
    const claimed = new Promise<void>((resolve) => { stopped = resolve; });
    deliveryRefreshers.software_install = async (payload, ctx) => {
      if (ctx.commandId === install.commandId) {
        stopped();
        await gate;
      }
      return shipped(payload, ctx);
    };
    const { app, agentId } = await agentRoutes(install.deviceId);
    let failure: unknown;
    app.onError((err, c) => { failure = err; return c.text('failed', 500); });
    const answer = (async () => {
      const response = await app.request(`/agents/${agentId}/commands`);
      if (response.status !== 200) {
        // The only way to fail: to give a command back the poll needs the device, and Postgres ends the poll.
        expect(pgErrorCode(failure)).toBe('40P01');
        return [];
      }
      return ((await response.json()) as { commands: Array<{ id: string; payload: Record<string, unknown> }> }).commands;
    })();
    started.push(answer);
    answer.catch(() => undefined);
    await Promise.race([claimed, answer.then(() => { throw new Error('the poll did not renew the restore point'); })]);
    return { answer, goOn };
  }

  runDb('alone, it delivers the install with a new restore point', async () => {
    await askForRestorePoints(first.orgId);
    const install = await oneInstall();
    await withExpiredRestorePoint(install);
    const poll = await pollThatStopsBeforeRenewing(install);
    poll.goOn();
    const [delivered] = await poll.answer;
    expect(delivered).toMatchObject({ id: install.commandId, payload: { restorePoint: { enabled: true } } });
    const attempts = await getTestDb().select().from(deviceRestorePointAttempts);
    expect(attempts.map(({ status }) => status).sort()).toEqual(['failed', 'requested']);
  });

  for (const path of NAMES) {
    runDb(`${path}: neither waits for ever, and no command is sent with a cancelled row`, async () => {
      await askForRestorePoints(first.orgId);
      const [expired, sibling] = (await deviceWith('queued', 'queued')) as [Install, Install];
      await withExpiredRestorePoint(expired);
      const poll = await pollThatStopsBeforeRenewing(expired);
      const errors = vi.spyOn(console, 'error');
      let commands: Awaited<typeof poll.answer>;
      try {
        const [exit] = await startUntilItWaits(() => PATHS[path](expired.deviceId));
        expect(await isHeld(deviceOf(expired.deviceId))).toBe(true);
        poll.goOn();
        [commands] = await endsInTime(Promise.all([poll.answer, exit!]));
      } finally {
        poll.goOn();
      }
      // The refresh itself has failed, and only for the expired request.
      const refreshes = errors.mock.calls.filter(([text]) => String(text).includes('delivery refresher failed'));
      expect(refreshes[0]![1]).toMatchObject({ commandId: expired.commandId, error: expect.stringContaining('device_restore_point_attempts') });
      // An expired request is never delivered: the install was given back, and the path ended it.
      const delivered = commands.map(({ id }) => id);
      expect(delivered).not.toContain(expired.commandId);
      await expectEndedBy(path, expired);
      // The sibling is with the agent and waits for its answer, or the whole claim
      // was undone (Postgres can end the poll, which needs the device to give a
      // command back) and the path ended it too.
      if (!delivered.includes(sibling.commandId)) return expectEndedBy(path, sibling);
      if (path === 'deletion' || path === 'new agent') return expectEndedBy(path, sibling, 'handed_over');
      expect((await command(sibling.commandId))!.status).toBe('sent');
      expect(await result(sibling.resultId)).toMatchObject({ status: 'pending', errorMessage: null });
    });
  }
});

// ── Two devices in one transaction ──────────────────────────────────────────

describe('a re-attach beside a cancel of a deployment that holds both devices', () => {
  /** A staged re-attach, and one deployment with a row of the source and a queued install of the target. */
  async function reattachInDeployment(sourceState: 'queued' | 'waiting') {
    const tenant = await seedReattachTenant();
    const org = await createWindowOrganization(tenant.partnerId);
    const place = { orgId: org.orgId, siteId: org.siteIds[0] };
    const source = await seedAgentDevice(place, { rebindProtocolVersion: 1 });
    const target = await silentTarget(place);
    const { deploymentId, rows } = await createPolicyWindowDeployment({ org, rows: [sourceState, 'queued'] });
    // The source's row is the first one by id and in the table: a cancel takes it first.
    const moved = [[source.id, `00000000${randomUUID().slice(8)}`], [target.id, `ffffffff${randomUUID().slice(8)}`]] as const;
    const installs: Install[] = [];
    for (const [index, [deviceId, resultId]] of moved.entries()) {
      const row = rows[index]!;
      await getTestDb().update(deploymentResults).set({ id: resultId, deviceId }).where(eq(deploymentResults.id, row.resultId));
      if (row.commandId) await getTestDb().update(deviceCommands).set({ deviceId }).where(eq(deviceCommands.id, row.commandId));
      installs.push({ ...row, resultId, deviceId, deploymentId } as Install);
    }

    const requested = await requestDeviceReattach({
      actor: { userId: tenant.admin.id }, sourceDeviceId: source.id, targetDeviceId: target.id,
      expectedEvidenceLevel: 'hint', restoreDecommissioned: false, confirmTargetName: target.hostname,
      targetVersion: await targetVersionOf(target.id), stepUp: { kind: 'not_required' },
    });
    if (!requested.ok) throw new Error(`request refused: ${requested.code}`);
    const set = stagedSet();
    const stage = await stageRebindIntent({ caller: { deviceId: source.id, agentId: source.agentId }, intentId: requested.intent.id, ...set.hashes });
    if (!stage.ok) throw new Error(`stage refused: ${stage.code}`);
    const confirm = () => confirmRebindIntent({
      sourceAgentId: source.agentId, token: set.tokens.confirmationToken,
      assertion: { assertionTrusted: false, assertedVerified: false, assertedSerial: null },
    });
    const cancel = () => withDbAccessContext(orgContext(org.orgId), () => cancelSoftwareDeployment({
      auth: { user: { id: tenant.admin.id }, scope: 'organization', orgId: org.orgId } as unknown as AuthContext,
      permissions: undefined, orgId: org.orgId, deploymentId, payload: {}, audit: () => undefined,
    }));
    return { sourceRow: installs[0]!, targetRow: installs[1]!, confirm, cancel };
  }

  for (const sourceState of ['queued', 'waiting'] as const) {
    runDb(`the re-attach first, the source ${sourceState}`, async () => {
      const { sourceRow, targetRow, confirm, cancel } = await reattachInDeployment(sourceState);
      const [confirmed, cancelled] = await oneBeforeTheOther(targetRow, confirm, cancel);
      expect(confirmed).toMatchObject({ ok: true, replay: false });
      expect(cancelled.status).toBe(200);
      await expectWaitCancelled(targetRow);
      if (sourceState === 'queued') return expectEndedBy('decommission', sourceRow);
      expect(await result(sourceRow.resultId)).toMatchObject({ status: 'cancelled', errorMessage: DECOMMISSIONED });
    });

    runDb(`the cancel first, the source ${sourceState}`, async () => {
      const { sourceRow, targetRow, confirm, cancel } = await reattachInDeployment(sourceState);
      const [cancelled, confirmed] = await oneBeforeTheOther(targetRow, cancel, confirm);
      expect(cancelled.status).toBe(200);
      expect(confirmed).toMatchObject({ ok: true, replay: false });
      for (const row of [sourceRow, targetRow]) {
        expect(await result(row.resultId)).toMatchObject({ status: 'cancelled', errorMessage: null });
      }
    });
  }
});
