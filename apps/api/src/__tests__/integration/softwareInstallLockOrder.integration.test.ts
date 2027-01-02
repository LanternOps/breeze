/**
 * Row before command: the order in which the paths of a `software_install`
 * take the deployment result row and the command. Real Postgres, real
 * connections, no guessed sleeps.
 *
 * The claim and the reaper hold the command first or many of them at once, so
 * they never wait for a row: they skip it and look again on the next beat or
 * run. A test holds one of the two rows on its own connection, and the path must
 * end while it is still held.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts --maxWorkers 1 \
 *     src/__tests__/integration/softwareInstallLockOrder.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq, inArray, sql, type SQL } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  deploymentResults, deviceCommands, scriptExecutions, scripts, softwareDeployments,
} from '../../db/schema';
import {
  reapStaleDeviceCommands, reapStaleSoftwareInstallCommands, runStaleCommandReaperCycle,
} from '../../jobs/staleCommandReaper';
import { cancelDeviceCommands } from '../../services/commandCancelPropagation';
import { claimPendingCommandForDelivery, claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { lockInstallRowOfCommand, lockInstallRowsOfCommands } from '../../services/softwareInstallRowLock';
import { pgErrorCode } from '../../utils/pgErrors';
import { deviceAgentId } from './db-utils';
import { waitForLockWaiter } from './helpers/lockWaiters';
import {
  createPolicyWindowDeployment, seedWindowOrganizations, type PolicyWindowRow, type WindowOrganization,
} from './policyWindowDeployment.fixtures';
import { getTestDb } from './setup';
import { seedHoldingOrg, seedParkedDevice } from './unassignedPoolFixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const AGENT_CAPS = { peripheralPolicyProtocolVersion: 2, rollbackProtocolVersion: 1, pamLifetimeProtocolVersion: 2 } as const;

let partnerId: string;
let first: WindowOrganization;
let second: WindowOrganization;

beforeEach(async () => {
  if (!process.env.DATABASE_URL) return;
  ({ partnerId, first, second } = await seedWindowOrganizations());
});

/** What a test has left open: the gates are opened first, then every path ends, whatever became of the test. */
const gates: Array<() => void> = [];
const started: Promise<unknown>[] = [];
afterEach(async () => {
  for (const open of gates.splice(0)) open();
  await Promise.allSettled(started.splice(0));
});

type Install = PolicyWindowRow & { commandId: string; deploymentId: string };

const command = async (id: string) => (await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, id)))[0]!;
const result = async (id: string) => (await getTestDb().select().from(deploymentResults).where(eq(deploymentResults.id, id)))[0]!;
const setCommand = (id: string, set: Partial<typeof deviceCommands.$inferInsert>) =>
  getTestDb().update(deviceCommands).set(set).where(eq(deviceCommands.id, id));

const rowOf = (id: string) => sql`SELECT id FROM deployment_results WHERE id = ${id}::uuid`;
const commandOf = (id: string) => sql`SELECT id FROM device_commands WHERE id = ${id}::uuid`;

async function installs(state: 'queued' | 'handed_over', count = 1): Promise<Install[]> {
  const { deploymentId, rows } = await createPolicyWindowDeployment({ org: first, rows: Array.from({ length: count }, () => state) });
  return rows.map((row) => ({ ...row, commandId: row.commandId!, deploymentId }));
}

/** An install that the claim refuses: another organization queued it. */
async function refusedInstall(set: Partial<typeof deviceCommands.$inferInsert> = {}): Promise<Install> {
  const [install] = await installs('queued');
  await setCommand(install!.commandId, { submittedOrgId: second.orgId, ...set });
  return install!;
}

/** An install that was handed over two days ago and never answered. */
async function silentInstall(): Promise<Install> {
  const [install] = await installs('handed_over');
  await setCommand(install!.commandId, { createdAt: new Date(Date.now() - 3 * DAY), executedAt: new Date(Date.now() - 2 * DAY) });
  return install!;
}

/** Another command that was sent two days ago and never answered. */
async function silentCommand(deviceId: string, set: Partial<typeof deviceCommands.$inferInsert> = {}): Promise<string> {
  const [row] = await getTestDb().insert(deviceCommands).values({
    deviceId, type: 'refresh_inventory', status: 'sent', submittedOrgId: first.orgId, payload: {},
    createdAt: new Date(Date.now() - 4 * DAY), executedAt: new Date(Date.now() - 2 * DAY), ...set,
  }).returning({ id: deviceCommands.id });
  return row!.id;
}

const push = (commandId: string) => claimPendingCommandForDelivery(commandId);
async function heartbeat(deviceId: string, typeAllowlist?: string[], orgId = first.orgId): Promise<string[]> {
  const agentId = await deviceAgentId(deviceId);
  const claimed = await withDbAccessContext(
    { scope: 'organization', orgId, accessibleOrgIds: [orgId] },
    () => claimPendingCommandsForDevice({ deviceId, agentId, installIncarnation: 1 }, 10, 'agent', typeAllowlist, { ...AGENT_CAPS }),
  );
  return claimed.map(({ id }) => id);
}
/** One run of the reaper over all its domains, none of which may fail. */
async function reaperRun(): Promise<Record<string, number>> {
  const counts = await runStaleCommandReaperCycle();
  expect(Object.entries(counts).filter(([, count]) => count < 0)).toEqual([]);
  return counts;
}

/**
 * The answer of `path`, which must end without waiting for a lock. On a wait it
 * throws at once; the path is then waited for at the end of the test, when every
 * lock has been given back.
 */
async function endsWithoutWaiting<T>(path: () => Promise<T>): Promise<T> {
  const stop = new AbortController();
  const running = path();
  started.push(running);
  running.catch(() => undefined);
  const waits = waitForLockWaiter('the path', stop.signal).then(async () => {
    const waiting = await getTestDb().execute<{ query: string }>(sql`
      SELECT query FROM pg_catalog.pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0`);
    throw new Error(`the path waits for a lock: ${waiting.map(({ query }) => query).join('; ')}`);
  });
  waits.catch(() => undefined);
  try {
    return await Promise.race([running, waits]);
  } finally {
    stop.abort();
  }
}

/** Starts `path` and returns when it waits for a lock. Throws when it ends before that. */
async function startUntilItWaits<T>(path: () => Promise<T>): Promise<Promise<T>[]> {
  const stop = new AbortController();
  const running = path();
  started.push(running);
  const waits = waitForLockWaiter('the path', stop.signal);
  waits.catch(() => undefined);
  try {
    await Promise.race([waits, running.then(() => { throw new Error('the path ended without waiting for a lock'); })]);
    return [running];
  } finally {
    stop.abort();
  }
}

/** {@link endsWithoutWaiting} while this connection holds what `held` selects. */
const endsWhileHeld = <T>(held: SQL, path: () => Promise<T>): Promise<T> =>
  getTestDb().transaction(async (tx) => {
    expect(await tx.execute(sql`${held} FOR UPDATE`)).toHaveLength(1);
    return endsWithoutWaiting(path);
  });

/** Runs `path` in a transaction that stays open, with all its locks, until `release` or the end of the test. */
async function holdOpen<T>(path: () => Promise<T>): Promise<{ value: T; release: () => Promise<void> }> {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  let done!: (value: T) => void;
  const reached = new Promise<T>((resolve) => { done = resolve; });
  const ended = withSystemDbAccessContext(async () => {
    done(await path());
    await gate;
  });
  const release = async () => { open(); await ended; };
  gates.push(open);
  started.push(ended);
  ended.catch(() => undefined);
  const value = await Promise.race([reached, ended.then((): never => { throw new Error('the transaction ended early'); })]);
  return { value, release };
}

/** Whether another connection holds what `row` selects. */
async function isHeld(row: SQL): Promise<boolean> {
  try {
    expect(await getTestDb().transaction((tx) => tx.execute(sql`${row} FOR UPDATE NOWAIT`))).toHaveLength(1);
    return false;
  } catch (err) {
    if (pgErrorCode(err) === '55P03') return true;
    throw err;
  }
}

describe('the row of an install', () => {
  runDb('locks the row of the install and not its deployment', async () => {
    const [install] = await installs('queued');
    const { value } = await holdOpen(() => lockInstallRowOfCommand(db, install!.commandId));
    const row = await result(install!.resultId);
    expect(value).toEqual({
      kind: 'locked',
      row: {
        id: install!.resultId, status: 'pending', retryCount: 0, deviceCommandId: install!.commandId,
        windowNextCheckAt: null, windowWaitUntil: row.windowWaitUntil, cancelRequestedAt: null,
      },
    });
    expect(row.windowWaitUntil).toBeInstanceOf(Date);
    expect(await isHeld(rowOf(install!.resultId))).toBe(true);
    expect(await isHeld(commandOf(install!.commandId))).toBe(false);
    expect(await isHeld(sql`SELECT id FROM software_deployments WHERE id = ${install!.deploymentId}::uuid`)).toBe(false);
    expect(await isHeld(sql`SELECT id FROM devices WHERE id = ${install!.deviceId}::uuid`)).toBe(false);
  });

  runDb('a command of another type locks nothing', async () => {
    const [install] = await installs('queued');
    await setCommand(install!.commandId, { type: 'software_update' });
    const { value } = await holdOpen(() => lockInstallRowOfCommand(db, install!.commandId));
    expect(value).toEqual({ kind: 'none' });
    expect(await isHeld(rowOf(install!.resultId))).toBe(false);
  });

  runDb('a command whose payload names a deployment of another device locks nothing', async () => {
    const [mine] = await installs('queued');
    const [other] = await installs('queued');
    await setCommand(mine!.commandId, { payload: { deploymentId: other!.deploymentId, retryCount: 0 } });
    const { value } = await holdOpen(() => lockInstallRowOfCommand(db, mine!.commandId));
    expect(value).toEqual({ kind: 'none' });
    expect(await isHeld(rowOf(mine!.resultId))).toBe(false);
    expect(await isHeld(rowOf(other!.resultId))).toBe(false);
  });

  runDb('a closed command still finds its row', async () => {
    const install = await silentInstall();
    await reaperRun();
    expect((await command(install.commandId)).status).toBe('failed');
    const lock = await withSystemDbAccessContext(() => lockInstallRowOfCommand(db, install.commandId));
    expect(lock).toMatchObject({ kind: 'locked', row: { id: install.resultId, status: 'failed' } });
  });

  runDb('many commands lock their rows in the order of the row ids', async () => {
    const many = await installs('queued', 6);
    // The one stored last gets the smallest id, so the order of storage is the wrong one.
    const ids = many.map(() => randomUUID()).sort().reverse();
    for (const [i, install] of many.entries()) {
      await getTestDb().update(deploymentResults).set({ id: ids[i]! }).where(eq(deploymentResults.id, install.resultId));
    }
    const [smallest, ...others] = [...ids].reverse();
    const [path] = await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`${rowOf(smallest!)} FOR UPDATE`);
      const running = await startUntilItWaits(() =>
        withSystemDbAccessContext(() => lockInstallRowsOfCommands(db, many.map(({ commandId }) => commandId))));
      for (const id of others) expect(await isHeld(rowOf(id))).toBe(false);
      return running;
    });
    const locks = await path!;
    expect(many.map(({ commandId }) => locks.get(commandId))).toEqual(ids.map((id) => expect.objectContaining({
      kind: 'locked', row: expect.objectContaining({ id }),
    })));
  });

  runDb('a lock that waited has the row as it was left', async () => {
    const [install] = await installs('queued');
    const [path] = await getTestDb().transaction(async (tx) => {
      await tx.update(deploymentResults).set({ status: 'cancelled', retryCount: 3 }).where(eq(deploymentResults.id, install!.resultId));
      return startUntilItWaits(() => withSystemDbAccessContext(() => lockInstallRowOfCommand(db, install!.commandId)));
    });
    expect(await path).toMatchObject({ kind: 'locked', row: { id: install!.resultId, status: 'cancelled', retryCount: 3 } });
  });

  runDb('with skip, a busy row is told apart from a free one and from none', async () => {
    const [busy, free, without] = await installs('queued', 3);
    await getTestDb().delete(deploymentResults).where(eq(deploymentResults.id, without!.resultId));
    const missing = randomUUID();
    const locks = await endsWhileHeld(rowOf(busy!.resultId), () => withSystemDbAccessContext(() =>
      lockInstallRowsOfCommands(db, [busy!.commandId, free!.commandId, without!.commandId, missing], { skipLocked: true })));
    expect(locks.get(busy!.commandId)).toEqual({ kind: 'busy' });
    expect(locks.get(free!.commandId)).toMatchObject({ kind: 'locked', row: { id: free!.resultId } });
    expect(locks.get(without!.commandId)).toEqual({ kind: 'none' });
    expect(locks.get(missing)).toEqual({ kind: 'none' });
  });
});

describe('the claim', () => {
  runDb('a refused install whose row is busy stays queued by the push; the same install is cancelled at the next claim', async () => {
    const install = await refusedInstall();
    expect(await endsWhileHeld(rowOf(install.resultId), () => push(install.commandId)))
      .toEqual({ status: 'held', id: install.commandId, reason: 'install_row_busy' });
    expect(await command(install.commandId)).toMatchObject({ status: 'pending', result: null, completedAt: null });
    expect((await result(install.resultId)).status).toBe('pending');

    expect(await push(install.commandId)).toEqual({ status: 'cancelled', id: install.commandId, reason: 'device_moved_org' });
    expect(await command(install.commandId)).toMatchObject({ status: 'cancelled', result: { reason: 'device_moved_org' } });
    expect((await result(install.resultId)).status).toBe('cancelled');
  });

  runDb('a refused install whose row is busy stays queued by the heartbeat; the same install is cancelled at the next claim', async () => {
    const install = await refusedInstall();
    expect(await endsWhileHeld(rowOf(install.resultId), () => heartbeat(install.deviceId))).toEqual([]);
    expect(await command(install.commandId)).toMatchObject({ status: 'pending', result: null, completedAt: null });

    expect(await heartbeat(install.deviceId)).toEqual([]);
    expect((await command(install.commandId)).status).toBe('cancelled');
    expect((await result(install.resultId)).status).toBe('cancelled');
  });

  runDb('other commands of the same heartbeat are delivered', async () => {
    const install = await refusedInstall();
    const other = await silentCommand(install.deviceId, { status: 'pending', executedAt: null, createdAt: new Date() });
    const refusedToo = await silentCommand(install.deviceId, {
      status: 'pending', executedAt: null, createdAt: new Date(), submittedOrgId: second.orgId,
    });
    expect(await endsWhileHeld(rowOf(install.resultId), () => heartbeat(install.deviceId))).toEqual([other]);
    expect((await command(install.commandId)).status).toBe('pending');
    expect((await command(other)).status).toBe('sent');
    expect((await command(refusedToo)).status).toBe('cancelled');
  });

  runDb('an install that may go out does not ask for its row', async () => {
    const [install] = await installs('queued');
    expect(await endsWhileHeld(rowOf(install!.resultId), () => heartbeat(install!.deviceId))).toEqual([install!.commandId]);
  });

  runDb('a busy install of a parked device stays queued', async () => {
    const pool = await seedHoldingOrg(partnerId);
    const device = await seedParkedDevice(pool.orgId, pool.siteId);
    // Its install came with it: the fixture's rows, for this device.
    const [install] = await installs('queued');
    await setCommand(install!.commandId, { deviceId: device.id, submittedOrgId: pool.orgId });
    await getTestDb().update(deploymentResults).set({ deviceId: device.id }).where(eq(deploymentResults.id, install!.resultId));
    const parkedBeat = () => heartbeat(device.id, ['self_uninstall'], pool.orgId);
    expect(await endsWhileHeld(rowOf(install!.resultId), parkedBeat)).toEqual([]);
    expect((await command(install!.commandId)).status).toBe('pending');
    await parkedBeat();
    expect((await command(install!.commandId)).status).toBe('cancelled');
    expect((await result(install!.resultId)).status).toBe('cancelled');
  });

  runDb('leaves an install whose command is held', async () => {
    const install = await refusedInstall();
    expect(await endsWhileHeld(commandOf(install.commandId), () => push(install.commandId)))
      .toEqual({ status: 'not_claimable', id: install.commandId });
    expect(await endsWhileHeld(commandOf(install.commandId), () => heartbeat(install.deviceId))).toEqual([]);
    expect((await command(install.commandId)).status).toBe('pending');
  });
});

describe('the reaper', () => {
  runDb('a timed-out install whose row is busy is left for the next run', async () => {
    const install = await silentInstall();
    await endsWhileHeld(rowOf(install.resultId), reaperRun);
    expect((await command(install.commandId)).status).toBe('sent');
    expect((await result(install.resultId)).status).toBe('pending');

    await reaperRun();
    expect(await command(install.commandId)).toMatchObject({ status: 'failed', result: { status: 'timeout', timedOutBy: 'server' } });
    expect(await result(install.resultId)).toMatchObject({
      status: 'failed', errorMessage: expect.stringMatching(/^Server-side timeout: no response from agent after/),
    });
  });

  runDb('a busy command is left too', async () => {
    const install = await silentInstall();
    await endsWhileHeld(commandOf(install.commandId), reaperRun);
    expect((await command(install.commandId)).status).toBe('sent');
    expect((await result(install.resultId)).status).toBe('pending');
    await reaperRun();
    expect((await command(install.commandId)).status).toBe('failed');
  });

  runDb('gives the row back when the command is busy, while the run goes on', async () => {
    const install = await silentInstall();
    const reaper = await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`${commandOf(install.commandId)} FOR UPDATE`);
      return holdOpen(() => reapStaleSoftwareInstallCommands());
    });
    expect(reaper.value).toBe(0);
    // The run's transaction is still open. It may wait for other things, so it must not hold this row.
    expect(await isHeld(rowOf(install.resultId))).toBe(false);
    await reaper.release();
  });

  runDb('one busy install does not keep the others of the run', async () => {
    const busy = await silentInstall();
    const other = await silentInstall();
    await endsWhileHeld(rowOf(busy.resultId), reaperRun);
    expect((await command(busy.commandId)).status).toBe('sent');
    expect((await command(other.commandId)).status).toBe('failed');
    expect((await result(other.resultId)).status).toBe('failed');
  });

  runDb('an install without a result row is closed as before', async () => {
    const install = await silentInstall();
    await getTestDb().delete(deploymentResults).where(eq(deploymentResults.id, install.resultId));
    await reaperRun();
    expect((await command(install.commandId)).status).toBe('failed');
  });

  runDb('installs and other commands are closed in two transactions', async () => {
    const install = await silentInstall();
    const other = await silentCommand(install.deviceId);
    await reaperRun();
    const closed = await getTestDb().select({ status: deviceCommands.status, xmin: sql<string>`xmin::text` })
      .from(deviceCommands).where(inArray(deviceCommands.id, [install.commandId, other]));
    expect(closed.map(({ status }) => status)).toEqual(['failed', 'failed']);
    expect(new Set(closed.map(({ xmin }) => xmin)).size).toBe(2);
  });

  runDb('each command is closed by one domain only', async () => {
    const install = await silentInstall();
    const other = await silentCommand(install.deviceId);
    expect(await withSystemDbAccessContext(() => reapStaleDeviceCommands())).toBe(1);
    expect((await command(other)).status).toBe('failed');
    expect((await command(install.commandId)).status).toBe('sent');
    const another = await silentCommand(install.deviceId);
    expect(await withSystemDbAccessContext(() => reapStaleSoftwareInstallCommands())).toBe(1);
    expect((await command(install.commandId)).status).toBe('failed');
    expect((await command(another)).status).toBe('sent');
  });

  runDb('a busy row does not hold up the run', async () => {
    // The command was answered, and the answer never reached the row.
    const lost = await installs('handed_over', 2);
    for (const { commandId } of lost) {
      await setCommand(commandId, { status: 'completed', executedAt: new Date(Date.now() - 2 * DAY), completedAt: new Date(Date.now() - 2 * DAY) });
    }
    await getTestDb().update(softwareDeployments).set({ dispatchedAt: new Date(Date.now() - 2 * DAY) })
      .where(eq(softwareDeployments.id, lost[0]!.deploymentId));
    await endsWhileHeld(rowOf(lost[0]!.resultId), reaperRun);
    expect((await result(lost[0]!.resultId)).status).toBe('pending');
    expect((await result(lost[1]!.resultId)).status).toBe('failed');
    await reaperRun();
    expect(await result(lost[0]!.resultId)).toMatchObject({ status: 'failed', errorMessage: 'Server-side timeout: no response from agent' });
  });
});

describe('two paths on the same install', () => {
  // Old enough for the reaper, without a deadline that would keep the claim from it, and refused by the claim.
  const both = () => refusedInstall({ deliverBy: null, createdAt: new Date(Date.now() - 8 * DAY) });

  runDb('claim and reaper, the claim first', async () => {
    const install = await both();
    const claim = await holdOpen(() => push(install.commandId));
    expect(claim.value.status).toBe('cancelled');
    await endsWithoutWaiting(reaperRun);
    await claim.release();
    expect(await command(install.commandId)).toMatchObject({ status: 'cancelled', result: { reason: 'device_moved_org' } });
    expect((await result(install.resultId)).status).toBe('cancelled');
  });

  runDb('claim and reaper, the reaper first', async () => {
    const install = await both();
    const reaper = await holdOpen(() => reapStaleSoftwareInstallCommands());
    expect(reaper.value).toBe(1);
    expect(await endsWithoutWaiting(() => push(install.commandId)))
      .toEqual({ status: 'not_claimable', id: install.commandId });
    await reaper.release();
    expect((await command(install.commandId)).status).toBe('failed');
    expect((await result(install.resultId)).status).toBe('failed');
  });
});

describe('the reaper beside the cancel of all commands of a tenant', () => {
  /** A script and an install, both out of time. The reaper takes the script first, the cancel the install. */
  async function silentPair() {
    const install = await silentInstall();
    const [script] = await getTestDb().insert(scripts)
      .values({ orgId: first.orgId, name: 'lock order', osTypes: ['windows'], language: 'powershell', content: 'exit 0' })
      .returning({ id: scripts.id });
    const [execution] = await getTestDb().insert(scriptExecutions)
      .values({ scriptId: script!.id, deviceId: install.deviceId, orgId: first.orgId, status: 'running' })
      .returning({ id: scriptExecutions.id });
    const [low, high] = [randomUUID(), randomUUID()].sort();
    await setCommand(install.commandId, { id: low });
    await getTestDb().update(deploymentResults).set({ deviceCommandId: low }).where(eq(deploymentResults.id, install.resultId));
    await silentCommand(install.deviceId, { id: high, type: 'script', payload: { executionId: execution!.id, timeoutSeconds: 300 } });
    const ids = [low!, high!];
    const cancelAll = () => withSystemDbAccessContext(async () => {
      // The cancel locks in whatever order Postgres reads the rows, so its transaction takes the install here.
      await db.execute(sql`${commandOf(low!)} FOR UPDATE`);
      return cancelDeviceCommands({
        where: sql`${inArray(deviceCommands.id, ids)} AND ${inArray(deviceCommands.status, ['pending', 'sent'])}`,
        result: { status: 'cancelled', reason: 'test' },
      });
    });
    return { install: { ...install, commandId: low! }, scriptCommandId: high!, executionId: execution!.id, cancelAll };
  }

  runDb('the reaper first', async () => {
    const { install, scriptCommandId, executionId, cancelAll } = await silentPair();
    const paths = await getTestDb().transaction(async (tx) => {
      // The reaper closes the script's command and then waits here for its execution.
      await tx.execute(sql`SELECT id FROM script_executions WHERE id = ${executionId}::uuid FOR UPDATE`);
      const reaper = await startUntilItWaits(reaperRun);
      expect(await isHeld(commandOf(scriptCommandId))).toBe(true);
      const cancel = cancelAll();
      started.push(cancel);
      // The cancel holds the install and waits for the script's command.
      await expect.poll(() => isHeld(commandOf(install.commandId))).toBe(true);
      return [...reaper, cancel];
    });
    await Promise.all(paths);
    expect((await command(scriptCommandId)).status).toBe('failed');
    const [ended, row] = [await command(install.commandId), await result(install.resultId)];
    expect(['cancelled', 'failed']).toContain(ended.status);
    expect(row.status).toBe(ended.status);
  });

  runDb('the cancel first', async () => {
    const { install, scriptCommandId, cancelAll } = await silentPair();
    const paths = await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`${commandOf(scriptCommandId)} FOR UPDATE`);
      const cancel = await startUntilItWaits(cancelAll);
      expect(await isHeld(commandOf(install.commandId))).toBe(true);
      // The run's first domain waits behind the cancel for the script's command.
      const reaper = reaperRun();
      started.push(reaper);
      await expect.poll(async () => (await getTestDb().execute(sql`
        SELECT pid FROM pg_catalog.pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0`)).length, { timeout: 5000 }).toBe(2);
      return [...cancel, reaper];
    });
    await Promise.all(paths);
    const ended = await command(install.commandId);
    expect(ended.status).toBe('cancelled');
    expect((await command(scriptCommandId)).status).toBe('cancelled');
    expect((await result(install.resultId)).status).toBe('cancelled');
  });
});
