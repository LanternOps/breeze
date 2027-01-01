/**
 * Cancel and retry of a `policy_window` deployment: what each row and command
 * becomes, which numbers the answer names, and that neither can lead to an
 * install that nobody asked for. The first part holds what the other schedules
 * do.
 *
 * Real Postgres and Redis, real connections, no guessed sleeps. The pairs run in
 * both arrivals: one path is held still with its locks, and the other one starts
 * then.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts --maxWorkers 1 \
 *     src/__tests__/integration/softwareDeploymentCancelRetry.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stops = vi.hoisted(() => ({
  settled: [] as Array<string | undefined>,
  fanOuts: [] as Array<{ deviceIds: string[]; deviceRetryCounts?: Record<string, number> }>,
  /** Before the clean-up of Quick Support takes a device, with nothing of it held. */
  beforePurge: undefined as ((deviceId: string) => Promise<void>) | undefined,
  /** After the clean-up of Quick Support removed a device, with its locks still held. */
  afterPurge: undefined as ((deviceId: string) => Promise<void>) | undefined,
}));
vi.mock('../../services/automationActionResults', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/automationActionResults')>();
  return {
    ...actual,
    applyAutomationActionTerminal: async (...args: Parameters<typeof actual.applyAutomationActionTerminal>) => {
      stops.settled.push(args[0].commandId ?? args[0].deploymentResultId);
      return actual.applyAutomationActionTerminal(...args);
    },
  };
});
vi.mock('../../services/softwareDeployment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/softwareDeployment')>()),
  buildAndDispatchSoftwareInstalls: async (input: { deviceIds: string[]; deviceRetryCounts?: Record<string, number> }) => {
    stops.fanOuts.push(input);
    return { status: 'pending', dispatchedDeviceIds: input.deviceIds };
  },
}));
vi.mock('../../services/deviceLifecycle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/deviceLifecycle')>();
  return {
    ...actual,
    purgeEphemeralDevice: async (...args: Parameters<typeof actual.purgeEphemeralDevice>) => {
      await stops.beforePurge?.(args[1]);
      const outcome = await actual.purgeEphemeralDevice(...args);
      await stops.afterPurge?.(args[1]);
      return outcome;
    },
  };
});

import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  deploymentResults, deviceCommands, devices, softwareCatalog, softwareDeployments, softwareVersions, supportSessions,
} from '../../db/schema';
import { reapOnce } from '../../jobs/quickSupportReaper';
import { reapStaleSoftwareInstallCommands } from '../../jobs/staleCommandReaper';
import type { AuthContext } from '../../middleware/auth';
import { createAgentWsHandlers } from '../../routes/agentWs';
import {
  claimPendingCommandForDelivery, claimPendingCommandsForDevice, expireRefusedClaimedCommandDelivery, releaseClaimedCommandDelivery,
} from '../../services/commandDispatch';
import { decommissionDeviceInTransaction } from '../../services/deviceDecommission';
import { moveDeviceOrgInTransaction } from '../../services/deviceOrgMove/moveDeviceOrgInTransaction';
import { windowReasonOf } from '../../services/policyWindowStart';
import { fingerprintSoftwareVersionDependency } from '../../services/softwareDependencyIdentity';
import { cancelSoftwareDeployment, retrySoftwareDeployment } from '../../services/softwareDeploymentLifecycle';
import type { UserPermissions } from '../../services/permissions';
import { createUser, deviceAgentId } from './db-utils';
import {
  backendPid, commandOf, endOpenPaths, endsWithoutWaiting, holdOpen, isHeld, onlyWaiterFor, rowOf, started, startUntilItWaits,
} from './helpers/heldLocks';
import {
  createPolicyWindowDeployment, expectRowLockedBeforeCommand, seedWindowOrganizations, type PolicyWindowRow,
  type PolicyWindowRowState, type WindowOrganization,
} from './policyWindowDeployment.fixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

let partnerId: string;
let first: WindowOrganization;
let second: WindowOrganization;
let actorId: string;

beforeEach(async () => {
  if (!process.env.DATABASE_URL) return;
  ({ partnerId, first, second } = await seedWindowOrganizations());
  actorId = (await createUser({ partnerId, email: 'cancel-retry@example.com' })).id;
  stops.settled = [];
  stops.fanOuts = [];
});
afterEach(async () => {
  stops.beforePurge = undefined;
  stops.afterPurge = undefined;
  vi.restoreAllMocks();
  await endOpenPaths();
});

// ── Rows, commands and the two actions ──────────────────────────────────────

type Row = PolicyWindowRow & { deploymentId: string };
type Install = Row & { commandId: string };

const command = async (id: string) => (await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, id)))[0]!;
const result = async (id: string) => (await getTestDb().select().from(deploymentResults).where(eq(deploymentResults.id, id)))[0]!;
const setCommand = (id: string, set: Partial<typeof deviceCommands.$inferInsert>) =>
  getTestDb().update(deviceCommands).set(set).where(eq(deviceCommands.id, id));
const setRow = (id: string, set: Partial<typeof deploymentResults.$inferInsert>) =>
  getTestDb().update(deploymentResults).set(set).where(eq(deploymentResults.id, id));
const deviceOf = (id: string) => sql`SELECT id FROM devices WHERE id = ${id}::uuid`;
const deploymentOf = (id: string) => sql`SELECT id FROM software_deployments WHERE id = ${id}::uuid`;

async function deploy(...states: Array<PolicyWindowRowState | { state: PolicyWindowRowState; site: 0 | 1 }>): Promise<{ id: string; rows: Row[] }> {
  const { deploymentId, rows } = await createPolicyWindowDeployment({ org: first, rows: states });
  return { id: deploymentId, rows: rows.map((row) => ({ ...row, deploymentId })) };
}
const installOf = async (state: PolicyWindowRowState): Promise<Install> => (await deploy(state)).rows[0] as Install;
/** Today's retry asks whether the package is still the chosen one. */
async function fingerprintOfPackage(): Promise<string> {
  const [found] = await getTestDb().select({ version: softwareVersions, catalog: softwareCatalog }).from(softwareVersions)
    .innerJoin(softwareCatalog, eq(softwareCatalog.id, softwareVersions.catalogId)).where(eq(softwareVersions.id, first.versionId));
  return fingerprintSoftwareVersionDependency(found!.version, found!.catalog);
}
async function toSchedule(id: string, scheduleType: string, dispatched = true): Promise<void> {
  await getTestDb().update(softwareDeployments)
    .set({ scheduleType, dispatchedAt: dispatched ? new Date() : null, dependencyFingerprint: await fingerprintOfPackage() }).where(eq(softwareDeployments.id, id));
  await getTestDb().update(deploymentResults)
    .set({ windowNextCheckAt: null, windowOpensAt: null, windowClosesAt: null, windowWaitUntil: null, dispatchedAt: null })
    .where(eq(deploymentResults.deploymentId, id));
}

const orgContext = (orgId: string): DbAccessContext => ({
  scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], currentPartnerId: null,
});
const inOrg = <T>(fn: () => Promise<T>) => withDbAccessContext(orgContext(first.orgId), fn);
const audits: Array<{ action: string; details?: Record<string, unknown> }> = [];
const call = (deploymentId: string) => ({
  auth: { user: { id: actorId }, scope: 'organization', orgId: first.orgId } as unknown as AuthContext,
  permissions: undefined as UserPermissions | undefined,
  orgId: first.orgId,
  deploymentId,
  audit: (event: unknown) => { audits.push(event as (typeof audits)[number]); },
});
/** Inside the context that is open. */
const cancelHere = (id: string) => cancelSoftwareDeployment({ ...call(id), payload: {} });
const retryHere = (id: string, deviceIds?: string[]) => retrySoftwareDeployment({
  ...call(id), payload: deviceIds ? { deviceIds } : {}, createdBy: actorId, deliveries: [],
});
const cancel = (id: string) => inOrg(() => cancelHere(id));
const retry = (id: string, deviceIds?: string[]) => inOrg(() => retryHere(id, deviceIds));
const ACTIONS = { cancel: { run: cancel, here: cancelHere, state: 'queued' }, retry: { run: retry, here: retryHere, state: 'failed' } } as const;

const numbers = ({ body }: { body: Record<string, unknown> }) => ({
  waiting: body.cancelledWaiting, queued: body.cancelledQueued, late: body.alreadyHandedOver, commands: body.cancelledQueuedCommands,
});
const snapshot = async (rows: Row[]) => Promise.all(rows.map(async (row) => ({
  row: await result(row.resultId), command: row.commandId ? await command(row.commandId) : null,
})));

// ── What else happens to a command ──────────────────────────────────────────

const push = (id: string) => withSystemDbAccessContext(() => claimPendingCommandForDelivery(id));
async function pushed(id: string): Promise<Date> {
  const claim = await push(id);
  if (claim.status !== 'claimed') throw new Error(claim.status);
  return claim.executedAt;
}
const sendFails = (id: string, at: Date) => withSystemDbAccessContext(() => releaseClaimedCommandDelivery(id, at, 'later', { sentOnce: true }));
const heartbeat = async (deviceId: string) => {
  const agentId = await deviceAgentId(deviceId);
  return withSystemDbAccessContext(() => claimPendingCommandsForDevice({ deviceId, agentId, installIncarnation: 1 }));
};
const reap = () => withSystemDbAccessContext(() => reapStaleSoftwareInstallCommands());
const handedOverLongAgo = (id: string) => setCommand(id, { createdAt: new Date(Date.now() - 2 * DAY), executedAt: new Date(Date.now() - DAY) });
const neverAgain = async (install: Install) => {
  expect(await push(install.commandId)).toMatchObject({ status: 'not_claimable' });
  expect(await heartbeat(install.deviceId)).toEqual([]);
};

type Frame = { status: 'completed' | 'failed'; exitCode?: number; stdout?: string; error?: string; errorCode?: string };
const SUCCESS: Frame = { status: 'completed', exitCode: 0, stdout: 'installed' };
const FAILURE: Frame = { status: 'failed', exitCode: 1603, error: 'installer failed' };
const noSocket = { send: () => {} } as never;
async function answer(install: Install, frame: Frame): Promise<void> {
  const agentId = await deviceAgentId(install.deviceId);
  const handlers = createAgentWsHandlers(agentId, {
    agentId, siteId: first.siteIds[0], installIncarnation: 1, deviceId: install.deviceId, orgId: first.orgId, partnerId,
  });
  await handlers.onOpen({}, noSocket);
  try {
    await handlers.onMessage({ data: JSON.stringify({ type: 'command_result', commandId: install.commandId, ...frame }) } as MessageEvent, noSocket);
  } finally {
    await handlers.onClose({}, noSocket);
  }
}
const CANCELLED_AFTER_SENDING = { status: 'failed', result: { status: 'timeout', timedOutBy: 'server', reason: 'cancelled_after_sending' } };

// ── Today: the other schedules ──────────────────────────────────────────────

describe('the other schedules cancel and retry as today', () => {
  for (const [schedule, dispatched] of [['immediate', true], ['scheduled', true], ['scheduled', false], ['maintenance', false], ['maintenance_window', true]] as const) {
    runDb(`cancel, ${schedule}, ${dispatched ? 'started' : 'not started'}`, async () => {
      const { id, rows } = await deploy('queued', 'sent_once', 'handed_over', 'completed', 'failed');
      await toSchedule(id, schedule, dispatched);
      const answered = await cancel(id);
      expect(answered.status).toBe(200);
      // No new field: these numbers belong to policy windows.
      expect(Object.keys(answered.body).sort()).toEqual(['cancelledQueuedCommands', 'data']);
      expect(answered.body).toMatchObject({ cancelledQueuedCommands: 2, data: { id, counts: { cancelled: 3, completed: 1, failed: 1, pending: 0 } } });
      const after = await snapshot(rows);
      expect(after.map(({ row }) => row.status)).toEqual(['cancelled', 'cancelled', 'cancelled', 'completed', 'failed']);
      expect(after.every(({ row }) => row.cancelRequestedAt === null)).toBe(true);
      for (const { command: cmd } of after.slice(0, 2)) {
        expect(cmd).toMatchObject({ status: 'cancelled', result: { status: 'cancelled', error: 'Deployment cancelled before delivery', cancelledBy: actorId } });
      }
      expect(after[2]!.command!.status).toBe('sent');
      expect(stops.settled.sort()).toEqual(rows.slice(0, 3).map(({ resultId }) => resultId).sort());
    });
  }

  runDb('retry installs at once, with the next attempt number and no link', async () => {
    const { id, rows } = await deploy('failed', 'completed', 'cancelled');
    await toSchedule(id, 'scheduled');
    const answered = await retry(id, rows.map(({ deviceId }) => deviceId));
    expect(answered).toEqual({ status: 200, body: { retriedDeviceIds: [rows[0]!.deviceId], skippedDeviceIds: [rows[1]!.deviceId, rows[2]!.deviceId] } });
    expect(stops.fanOuts).toMatchObject([{ deviceIds: [rows[0]!.deviceId], deviceRetryCounts: { [rows[0]!.deviceId]: 1 } }]);
    expect(await result(rows[0]!.resultId)).toMatchObject({ status: 'pending', retryCount: 1, deviceCommandId: null, windowNextCheckAt: null, windowWaitUntil: null });
  });

  runDb('retry before the start is refused', async () => {
    const { id, rows } = await deploy('failed');
    await toSchedule(id, 'scheduled', false);
    const before = await snapshot(rows);
    expect(await retry(id)).toEqual({
      status: 409, body: { error: 'Deployment has not been dispatched yet — only deployments that already ran can be retried' },
    });
    expect(await snapshot(rows)).toEqual(before);
  });

  runDb('a failed push goes back to the queue, also when the row has ended', async () => {
    const { id, rows } = await deploy('queued');
    await toSchedule(id, 'immediate');
    const at = await pushed(rows[0]!.commandId!);
    await cancel(id);
    await sendFails(rows[0]!.commandId!, at);
    expect(await command(rows[0]!.commandId!)).toMatchObject({ status: 'pending', executedAt: null, result: { sentOnce: true } });
  });
});

// ── Cancel ──────────────────────────────────────────────────────────────────

describe('cancel of a policy window deployment', () => {
  runDb('a device that waits is cancelled, also after the first start', async () => {
    const { id, rows } = await deploy('waiting', 'completed');
    const answered = await cancel(id);
    expect(answered.status).toBe(200);
    expect(numbers(answered)).toEqual({ waiting: 1, queued: 0, late: 0, commands: 0 });
    const row = await result(rows[0]!.resultId);
    expect(row).toMatchObject({ status: 'cancelled', windowNextCheckAt: null, cancelRequestedAt: null, retryCount: 0 });
    expect(row.completedAt).not.toBeNull();
    expect(answered.body.data).toMatchObject({ status: 'completed_with_errors', counts: { waiting: 0, pending: 0, cancelled: 1, completed: 1 } });
  });

  runDb('a queued install is cancelled with its command', async () => {
    const install = await installOf('queued');
    expect(numbers(await cancel(install.deploymentId))).toEqual({ waiting: 0, queued: 1, late: 0, commands: 1 });
    expect(await result(install.resultId)).toMatchObject({ status: 'cancelled', cancelRequestedAt: null });
    expect(await command(install.commandId)).toMatchObject({
      status: 'cancelled', result: { status: 'cancelled', error: 'Deployment cancelled before delivery', cancelledBy: actorId },
    });
    await neverAgain(install);
  });

  runDb('a queued install that was sent once is closed as a server timeout, and a late success completes it', async () => {
    const install = await installOf('sent_once');
    expect(numbers(await cancel(install.deploymentId))).toEqual({ waiting: 0, queued: 1, late: 0, commands: 1 });
    expect((await result(install.resultId)).status).toBe('cancelled');
    expect(await command(install.commandId)).toMatchObject(CANCELLED_AFTER_SENDING);
    await neverAgain(install);
    await answer(install, SUCCESS);
    expect((await result(install.resultId)).status).toBe('completed');
  });

  runDb('an install that is with the device stays open and notes the cancel', async () => {
    const install = await installOf('handed_over');
    const before = await command(install.commandId);
    const answered = await cancel(install.deploymentId);
    expect(numbers(answered)).toEqual({ waiting: 0, queued: 0, late: 1, commands: 0 });
    expect(answered.body.data).toMatchObject({ status: 'in_progress', counts: { pending: 1 } });
    const row = await result(install.resultId);
    expect(row).toMatchObject({ status: 'pending', completedAt: null, windowNextCheckAt: null });
    expect(Math.abs(row.cancelRequestedAt!.getTime() - Date.now())).toBeLessThan(MINUTE);
    expect(await command(install.commandId)).toEqual(before);
  });

  runDb('every kind at once: each number counts its own, and a second cancel changes nothing', async () => {
    const { id, rows } = await deploy('waiting', 'waiting', 'waiting', 'queued', 'sent_once', 'handed_over', 'completed', 'failed', 'cancelled');
    audits.length = 0;
    expect(numbers(await cancel(id))).toEqual({ waiting: 3, queued: 2, late: 1, commands: 2 });
    expect(audits).toMatchObject([{
      action: 'software.deployment.cancel',
      details: { cancelledResultCount: 5, cancelledQueuedCommands: 2, cancelledWaiting: 3, cancelledQueued: 2, alreadyHandedOver: 1 },
    }]);
    const after = await snapshot(rows);
    expect(after.map(({ row }) => row.status))
      .toEqual(['cancelled', 'cancelled', 'cancelled', 'cancelled', 'cancelled', 'pending', 'completed', 'failed', 'cancelled']);
    expect(numbers(await cancel(id))).toEqual({ waiting: 0, queued: 0, late: 0, commands: 0 });
    expect(await snapshot(rows)).toEqual(after);
    // It would use a second connection while the deployment is locked.
    expect(stops.settled).toEqual([]);
  });

  runDb('a waiting device whose earlier command is open again: that one is closed too', async () => {
    const install = await installOf('queued');
    await setRow(install.resultId, { windowNextCheckAt: new Date(), retryCount: 1 });
    expect(numbers(await cancel(install.deploymentId))).toEqual({ waiting: 1, queued: 0, late: 0, commands: 1 });
    await neverAgain(install);
  });

  runDb('a row whose command has ended without it: cancelled only when nothing was handed over', async () => {
    const { id, rows } = await deploy('queued', 'handed_over', 'handed_over', 'queued', 'handed_over');
    const [never, silent, answered, answeredLate, missing] = rows as [Install, Install, Install, Install, Install];
    const TIMEOUT = { status: 'timeout', timedOutBy: 'server' };
    await setCommand(never.commandId, { status: 'failed', completedAt: new Date(), result: TIMEOUT });
    await setCommand(silent.commandId, { status: 'failed', completedAt: new Date(), result: TIMEOUT });
    await setCommand(answered.commandId, { status: 'completed', completedAt: new Date(), result: { status: 'completed' } });
    // Given back, and the agent had it all the same.
    await setCommand(answeredLate.commandId, { status: 'completed', completedAt: new Date(), result: { status: 'completed' } });
    await getTestDb().delete(deviceCommands).where(eq(deviceCommands.id, missing.commandId));
    expect(numbers(await cancel(id))).toEqual({ waiting: 0, queued: 1, late: 4, commands: 0 });
    expect((await result(never.resultId)).status).toBe('cancelled');
    for (const row of [silent, answered, answeredLate, missing]) {
      const stored = await result(row.resultId);
      expect(stored.status).toBe('pending');
      expect(stored.cancelRequestedAt).not.toBeNull();
    }
  });

  runDb('with no device left nothing changes', async () => {
    const { id, rows } = await deploy('waiting');
    await getTestDb().delete(deploymentResults).where(eq(deploymentResults.id, rows[0]!.resultId));
    const answered = await cancel(id);
    expect(answered).toMatchObject({ status: 200, body: { data: { status: 'cancelled' } } });
    expect(numbers(answered)).toEqual({ waiting: 0, queued: 0, late: 0, commands: 0 });
  });

  runDb('it waits for the row and holds no command', async () => {
    for (const held of [0, 1, 2]) {
      const { id, rows } = await deploy('queued', 'queued', 'handed_over');
      await expectRowLockedBeforeCommand({ resultId: rows[held]!.resultId, commandIds: rows.map(({ commandId }) => commandId!) }, () => cancel(id));
    }
  });
});

// ── A cancel while the install is being sent ────────────────────────────────

describe('cancel during a push', () => {
  async function cancelledDuringPush(): Promise<{ install: Install; at: Date }> {
    const install = await installOf('queued');
    const at = await pushed(install.commandId);
    expect(numbers(await cancel(install.deploymentId))).toMatchObject({ queued: 0, late: 1 });
    return { install, at };
  }

  runDb('the push failed: cancelled, and no claim finds the command again', async () => {
    const { install, at } = await cancelledDuringPush();
    await sendFails(install.commandId, at);
    const row = await result(install.resultId);
    expect(row).toMatchObject({ status: 'cancelled', errorMessage: null, windowNextCheckAt: null, retryCount: 0 });
    expect(row.completedAt).not.toBeNull();
    const closed = await command(install.commandId);
    expect(closed).toMatchObject(CANCELLED_AFTER_SENDING);
    expect(closed.completedAt).not.toBeNull();
    await neverAgain(install);
    await reap();
    expect((await result(install.resultId)).status).toBe('cancelled');
  });

  runDb('a push that arrived all the same and succeeds later completes the row', async () => {
    const { install, at } = await cancelledDuringPush();
    await sendFails(install.commandId, at);
    await answer(install, SUCCESS);
    expect(await result(install.resultId)).toMatchObject({ status: 'completed', output: 'installed' });
    expect((await command(install.commandId)).status).toBe('completed');
  });

  runDb('nothing was sent, because the preparation failed: cancelled, and the command says so', async () => {
    const { install, at } = await cancelledDuringPush();
    await withSystemDbAccessContext(() => releaseClaimedCommandDelivery(install.commandId, at, 'later', 'storage is busy'));
    expect((await result(install.resultId)).status).toBe('cancelled');
    expect(await command(install.commandId)).toMatchObject({ status: 'cancelled', executedAt: null, result: { status: 'cancelled', reason: 'deployment_cancelled' } });
    await neverAgain(install);
  });

  runDb('sent once before, and now the preparation failed: a late success still counts', async () => {
    const install = await installOf('sent_once');
    const at = await pushed(install.commandId);
    await cancel(install.deploymentId);
    await withSystemDbAccessContext(() => releaseClaimedCommandDelivery(install.commandId, at, 'later', 'storage is busy'));
    expect(await command(install.commandId)).toMatchObject(CANCELLED_AFTER_SENDING);
    await answer(install, SUCCESS);
    expect((await result(install.resultId)).status).toBe('completed');
  });

  runDb('the delivery is refused: failed with the refusal', async () => {
    const { install, at } = await cancelledDuringPush();
    await withSystemDbAccessContext(() => expireRefusedClaimedCommandDelivery(install.commandId, at, 'later', 'no licence'));
    await neverAgain(install);
    expect(await reap()).toBe(1);
    expect(await result(install.resultId)).toMatchObject({ status: 'failed', errorMessage: 'Command was not delivered: no licence' });
  });

  for (const [name, frame, want] of [
    ['window_passed', { status: 'failed', error: 'the window is over', errorCode: 'window_passed' }, { status: 'cancelled', windowNextCheckAt: null }],
    ['a success', SUCCESS, { status: 'completed', output: 'installed' }],
    ['a failure', FAILURE, { status: 'failed', errorMessage: 'installer failed' }],
  ] as const) {
    runDb(`the device answers: ${name}`, async () => {
      const { install } = await cancelledDuringPush();
      await answer(install, frame);
      expect(await result(install.resultId)).toMatchObject(want);
      await neverAgain(install);
    });
  }

  runDb('no answer until the timeout: failed, and a later success completes it', async () => {
    const { install } = await cancelledDuringPush();
    await handedOverLongAgo(install.commandId);
    expect(await reap()).toBe(1);
    expect((await result(install.resultId)).status).toBe('failed');
    await answer(install, SUCCESS);
    expect((await result(install.resultId)).status).toBe('completed');
  });
});

describe('a failed push looks at the row again', () => {
  runDb('without a cancel the command goes back to the queue, as before', async () => {
    const install = await installOf('queued');
    await sendFails(install.commandId, await pushed(install.commandId));
    expect(await command(install.commandId)).toMatchObject({ status: 'pending', executedAt: null, completedAt: null, result: { sentOnce: true } });
    expect(await result(install.resultId)).toMatchObject({ status: 'pending', cancelRequestedAt: null });
    expect((await push(install.commandId)).status).toBe('claimed');
  });

  for (const cancelled of [false, true]) {
    runDb(`the row does not name the command yet, ${cancelled ? 'and a person cancelled: it is closed' : 'and wants it: back to the queue'}`, async () => {
      const install = await installOf('queued');
      const at = await pushed(install.commandId);
      await setRow(install.resultId, { deviceCommandId: null });
      if (cancelled) expect(numbers(await cancel(install.deploymentId))).toMatchObject({ late: 1 });
      await sendFails(install.commandId, at);
      if (cancelled) await neverAgain(install);
      else expect(await command(install.commandId)).toMatchObject({ status: 'pending', executedAt: null });
    });
  }

  for (const status of ['completed', 'failed', 'cancelled'] as const) {
    runDb(`the row has ended meanwhile (${status}): the command is closed and the row stays`, async () => {
      const install = await installOf('queued');
      const at = await pushed(install.commandId);
      await setRow(install.resultId, { status, completedAt: new Date() });
      const before = await result(install.resultId);
      await sendFails(install.commandId, at);
      expect(await result(install.resultId)).toEqual(before);
      expect(await command(install.commandId)).toMatchObject({ status: 'failed', result: { status: 'timeout', timedOutBy: 'server', reason: 'attempt_ended' } });
      await neverAgain(install);
    });
  }

  runDb('the row was retried meanwhile: the old command is closed, and a late success of it completes the row', async () => {
    const install = await installOf('queued');
    const at = await pushed(install.commandId);
    await setRow(install.resultId, { status: 'failed', completedAt: new Date() });
    await retry(install.deploymentId);
    const waits = await result(install.resultId);
    await sendFails(install.commandId, at);
    expect(await result(install.resultId)).toEqual(waits);
    await neverAgain(install);
    // It may be with the device all the same, so the next start can still see when it was handed over.
    expect((await command(install.commandId)).executedAt).toEqual(at);
    await answer(install, SUCCESS);
    expect((await result(install.resultId)).status).toBe('completed');
  });

  runDb('a release that comes too late, or of another claim, writes nothing', async () => {
    const install = await installOf('queued');
    const at = await pushed(install.commandId);
    await cancel(install.deploymentId);
    const before = await snapshot([install]);
    await sendFails(install.commandId, new Date(at.getTime() - 1000));
    expect(await snapshot([install])).toEqual(before);
  });
});

// ── Retry ───────────────────────────────────────────────────────────────────

describe('retry of a policy window deployment', () => {
  runDb('a retry installs nothing itself: the failed device waits again', async () => {
    const { id, rows } = await deploy('failed');
    const install = rows[0] as Install;
    await setRow(install.resultId, { cancelRequestedAt: new Date(), windowWaitUntil: new Date(Date.now() - DAY), output: 'log' });
    audits.length = 0;
    expect(await retry(id)).toEqual({ status: 200, body: { retriedDeviceIds: [install.deviceId], skippedDeviceIds: [] } });
    const row = await result(install.resultId);
    expect(row).toMatchObject({
      status: 'pending', retryCount: 1, dispatchedAt: null, cancelRequestedAt: null, deviceCommandId: install.commandId,
      startedAt: null, completedAt: null, exitCode: null, output: null, errorMessage: null,
    });
    expect(Math.abs(row.windowNextCheckAt!.getTime() - Date.now())).toBeLessThan(MINUTE);
    expect(Math.abs(row.windowWaitUntil!.getTime() - Date.now() - 35 * DAY)).toBeLessThan(MINUTE);
    expect(stops.fanOuts).toEqual([]);
    const commands = await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.deviceId, install.deviceId));
    expect(commands.map((cmd) => cmd.id)).toEqual([install.commandId]);
    expect(audits).toMatchObject([{ action: 'software.deployment.retry', details: { retriedCount: 1, skippedCount: 0 } }]);
  });

  const LAST_CHECK = [
    ['no window', { windowOpensAt: null, windowClosesAt: new Date(Date.now() - MINUTE) }],
    ['opens too late', { windowOpensAt: new Date(Date.now() + DAY), windowClosesAt: null }],
  ] as const;
  for (const [found, columns] of LAST_CHECK) {
    runDb(`a retry forgets what the last check found (${found}): the device was not looked up yet`, async () => {
      const { id, rows } = await deploy('waiting');
      const row = rows[0]!;
      const ended = { windowWaitUntil: new Date(Date.now() - MINUTE), ...columns };
      await setRow(row.resultId, { ...ended, status: 'failed', windowNextCheckAt: null, completedAt: new Date() });
      expect((await retry(id)).body).toMatchObject({ retriedDeviceIds: [row.deviceId] });
      const after = await result(row.resultId);
      expect(after).toMatchObject({ status: 'pending', windowNextCheckAt: expect.any(Date), windowOpensAt: null, windowClosesAt: null });
      expect(windowReasonOf(after, null, new Date())).toBeNull();
    });
  }

  runDb('a device that waits or is on its way is skipped, and cancelled devices stay cancelled', async () => {
    const { id, rows } = await deploy('waiting', 'queued', 'handed_over', 'sent_once', 'completed', 'cancelled', 'failed');
    const others = rows.slice(0, 6);
    const before = await snapshot(others);
    const ids = rows.map(({ deviceId }) => deviceId);
    expect((await retry(id, ids)).body).toEqual({ retriedDeviceIds: [ids[6]], skippedDeviceIds: ids.slice(0, 6) });
    expect(await snapshot(others)).toEqual(before);
  });

  runDb('only the named devices, and all failed ones when none is named', async () => {
    const { id, rows } = await deploy('failed', 'failed', 'failed');
    expect((await retry(id, [rows[1]!.deviceId])).body).toMatchObject({ retriedDeviceIds: [rows[1]!.deviceId] });
    expect((await result(rows[0]!.resultId)).status).toBe('failed');
    expect(((await retry(id, [])).body.retriedDeviceIds as string[]).sort()).toEqual([rows[0]!.deviceId, rows[2]!.deviceId].sort());
  });

  /** A failed row whose command is still queued. Nothing makes one on purpose. */
  async function failedWithQueuedCommand(state: 'queued' | 'sent_once'): Promise<Install> {
    const install = await installOf(state);
    await setRow(install.resultId, { status: 'failed', completedAt: new Date() });
    return install;
  }

  runDb('a command that is still queued is closed, so it never starts while the device waits', async () => {
    const install = await failedWithQueuedCommand('queued');
    expect((await retry(install.deploymentId)).body.retriedDeviceIds).toEqual([install.deviceId]);
    expect(await command(install.commandId)).toMatchObject({
      status: 'cancelled', executedAt: null, completedAt: expect.any(Date), result: { status: 'cancelled', reason: 'attempt_ended' },
    });
    expect(await result(install.resultId)).toMatchObject({ status: 'pending', retryCount: 1, windowNextCheckAt: expect.any(Date), deviceCommandId: install.commandId });
    await neverAgain(install);
  });

  runDb('a queued command that was sent once is closed as a server timeout, and a late success completes the row', async () => {
    const install = await failedWithQueuedCommand('sent_once');
    await retry(install.deploymentId);
    expect(await command(install.commandId)).toMatchObject({ status: 'failed', result: { status: 'timeout', timedOutBy: 'server', reason: 'attempt_ended' } });
    await neverAgain(install);
    await answer(install, SUCCESS);
    expect((await result(install.resultId)).status).toBe('completed');
  });

  runDb('a command that is with the device or has ended stays as it is', async () => {
    const { id, rows } = await deploy('handed_over', 'failed');
    await setRow(rows[0]!.resultId, { status: 'failed', completedAt: new Date() });
    const before = await Promise.all(rows.map(({ commandId }) => command(commandId!)));
    expect((await retry(id)).body.retriedDeviceIds).toHaveLength(2);
    expect(await Promise.all(rows.map(({ commandId }) => command(commandId!)))).toEqual(before);
  });

  runDb('it waits for the row and holds no command', async () => {
    for (const held of [0, 1]) {
      const { id, rows } = await deploy('queued', 'queued');
      for (const { resultId } of rows) await setRow(resultId, { status: 'failed', completedAt: new Date() });
      await expectRowLockedBeforeCommand({ resultId: rows[held]!.resultId, commandIds: rows.map(({ commandId }) => commandId!) }, () => retry(id));
    }
  });

  runDb('a claim of the queued command first: it is with the device and stays', async () => {
    const install = await failedWithQueuedCommand('queued');
    const [claim, retried] = await oneAfterTheOther(() => claimPendingCommandForDelivery(install.commandId), () => retry(install.deploymentId));
    expect(claim.status).toBe('claimed');
    expect(retried.body.retriedDeviceIds).toEqual([install.deviceId]);
    expect(await command(install.commandId)).toMatchObject({ status: 'sent', executedAt: expect.any(Date) });
  });

  runDb('the retry first: no claim hands the queued command over', async () => {
    const install = await failedWithQueuedCommand('queued');
    const one = await holdOpen(() => retryHere(install.deploymentId));
    expect(await endsWithoutWaiting(() => push(install.commandId))).toMatchObject({ status: 'not_claimable' });
    expect(await endsWithoutWaiting(() => heartbeat(install.deviceId))).toEqual([]);
    await one.release();
    await neverAgain(install);
  });

  runDb('the organization is compared as the database writes it', async () => {
    const { id, rows } = await deploy('failed');
    const retried = await inOrg(() => retrySoftwareDeployment({
      ...call(id), orgId: first.orgId.toUpperCase(), payload: {}, createdBy: actorId, deliveries: [],
    }));
    expect(retried.body).toEqual({ retriedDeviceIds: [rows[0]!.deviceId], skippedDeviceIds: [] });
  });

  runDb('an id in capitals or named twice counts once', async () => {
    const { id, rows } = await deploy('failed', 'waiting');
    const [failed, waiting] = rows.map(({ deviceId }) => deviceId) as [string, string];
    expect((await retry(id, [failed.toUpperCase(), failed, waiting, waiting.toUpperCase()])).body)
      .toEqual({ retriedDeviceIds: [failed], skippedDeviceIds: [waiting] });
  });

  runDb('possible before any device started', async () => {
    const { id, rows } = await deploy('waiting', 'waiting');
    await setRow(rows[0]!.resultId, { status: 'failed', windowNextCheckAt: null, completedAt: new Date() });
    expect(await retry(id)).toMatchObject({ status: 200, body: { retriedDeviceIds: [rows[0]!.deviceId] } });
  });

  runDb('a device that was decommissioned or is in another organization is left out', async () => {
    const { id, rows } = await deploy('failed', 'failed', 'failed');
    await getTestDb().update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, rows[0]!.deviceId));
    await getTestDb().update(devices).set({ orgId: second.orgId, siteId: second.siteIds[0] }).where(eq(devices.id, rows[1]!.deviceId));
    const before = await snapshot(rows.slice(0, 2));
    // Someone who can open both organizations.
    const both = await withDbAccessContext(
      { ...orgContext(first.orgId), accessibleOrgIds: [first.orgId, second.orgId] },
      () => retryHere(id, rows.map(({ deviceId }) => deviceId)),
    );
    expect(both.body).toEqual({ retriedDeviceIds: [rows[2]!.deviceId], skippedDeviceIds: [rows[0]!.deviceId, rows[1]!.deviceId] });
    expect(await snapshot(rows.slice(0, 2))).toEqual(before);
  });
});

// ── Many devices ────────────────────────────────────────────────────────────

describe('a deployment with many devices', () => {
  /** The most parameters that one statement of `action` has. */
  async function mostParameters(action: () => Promise<unknown>): Promise<number> {
    const build = vi.spyOn(PgDialect.prototype, 'sqlToQuery');
    await action();
    const most = Math.max(...build.mock.results.map(({ value }) => (value as { params: unknown[] }).params.length));
    build.mockRestore();
    return most;
  }

  for (const name of ['cancel', 'retry'] as const) {
    runDb(`${name}: no statement grows with the number of devices`, async () => {
      const states = name === 'cancel' ? ['waiting', 'queued', 'sent_once', 'handed_over'] as const : ['failed', 'failed'] as const;
      const most = [];
      for (const times of [1, 15]) {
        const { id, rows } = await deploy(...Array.from({ length: times }, () => states).flat());
        most.push(await mostParameters(() => (name === 'cancel' ? cancel(id) : retry(id, rows.map(({ deviceId }) => deviceId)))));
      }
      expect(most[1]).toBe(most[0]);
    });
  }

  runDb('a retry that names more devices than a statement has parameters', async () => {
    const { id, rows } = await deploy('failed');
    const others = Array.from({ length: 66_000 }, () => randomUUID());
    const { body } = await retry(id, [...others, rows[0]!.deviceId]);
    expect(body.retriedDeviceIds).toEqual([rows[0]!.deviceId]);
    expect(body.skippedDeviceIds).toHaveLength(others.length);
  });
});

// ── Two paths on one row ────────────────────────────────────────────────────

/** `second` starts while `held` keeps its locks, waits, and runs when they are given back. */
async function oneAfterTheOther<A, B>(held: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
  const one = await holdOpen(held);
  const [running] = await startUntilItWaits(second);
  await one.release();
  return [one.value, await running!];
}

describe('both arrivals', () => {
  runDb('cancel and claim, the claim first: it is with the device', async () => {
    const install = await installOf('queued');
    const [claim, cancelled] = await oneAfterTheOther(() => claimPendingCommandForDelivery(install.commandId), () => cancel(install.deploymentId));
    expect(claim.status).toBe('claimed');
    expect(numbers(cancelled)).toEqual({ waiting: 0, queued: 0, late: 1, commands: 0 });
  });

  runDb('cancel and a claim that gives it back in its own transaction: cancelled', async () => {
    const install = await installOf('queued');
    const [, cancelled] = await oneAfterTheOther(async () => {
      const claim = await claimPendingCommandForDelivery(install.commandId);
      if (claim.status !== 'claimed') throw new Error(claim.status);
      await releaseClaimedCommandDelivery(install.commandId, claim.executedAt, 'same_transaction');
    }, () => cancel(install.deploymentId));
    expect(numbers(cancelled)).toEqual({ waiting: 0, queued: 1, late: 0, commands: 1 });
    await neverAgain(install);
  });

  runDb('cancel and claim, the cancel first: nothing is handed over', async () => {
    const install = await installOf('queued');
    const one = await holdOpen(() => cancelHere(install.deploymentId));
    expect(await endsWithoutWaiting(() => push(install.commandId))).toMatchObject({ status: 'not_claimable' });
    expect(await endsWithoutWaiting(() => heartbeat(install.deviceId))).toEqual([]);
    await one.release();
    await neverAgain(install);
    expect((await result(install.resultId)).status).toBe('cancelled');
  });

  runDb('cancel and failed push, the cancel first', async () => {
    const install = await installOf('queued');
    const at = await pushed(install.commandId);
    await oneAfterTheOther(() => cancelHere(install.deploymentId), () => sendFails(install.commandId, at));
    expect((await result(install.resultId)).status).toBe('cancelled');
    expect(await command(install.commandId)).toMatchObject(CANCELLED_AFTER_SENDING);
  });

  runDb('cancel and failed push, the push first', async () => {
    const install = await installOf('queued');
    const at = await pushed(install.commandId);
    const [, cancelled] = await oneAfterTheOther(
      () => releaseClaimedCommandDelivery(install.commandId, at, 'later', { sentOnce: true }), () => cancel(install.deploymentId),
    );
    expect(numbers(cancelled)).toEqual({ waiting: 0, queued: 1, late: 0, commands: 1 });
    expect(await command(install.commandId)).toMatchObject(CANCELLED_AFTER_SENDING);
  });

  /** The answer stops before the command, with the row in its hands; `other` starts then. */
  async function answerFirst<T>(install: Install, frame: Frame, other: () => Promise<T>): Promise<T> {
    const paths = await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`${commandOf(install.commandId)} FOR UPDATE`);
      const [answering] = await startUntilItWaits(() => answer(install, frame));
      const pid = await onlyWaiterFor(await backendPid(tx));
      expect(await isHeld(rowOf(install.resultId))).toBe(true);
      const behind = other();
      started.push(behind);
      behind.catch(() => undefined);
      await onlyWaiterFor(pid);
      return { answering, behind };
    });
    await paths.answering;
    return paths.behind;
  }

  for (const [frame, status] of [[SUCCESS, 'completed'], [FAILURE, 'failed']] as const) {
    runDb(`cancel and answer, the cancel first: ${status}`, async () => {
      const install = await installOf('handed_over');
      const [cancelled] = await oneAfterTheOther(() => cancelHere(install.deploymentId), () => answer(install, frame));
      expect(numbers(cancelled)).toMatchObject({ late: 1 });
      expect((await result(install.resultId)).status).toBe(status);
    });

    runDb(`cancel and answer, the answer first: ${status}`, async () => {
      const install = await installOf('handed_over');
      const cancelled = await answerFirst(install, frame, () => cancel(install.deploymentId));
      expect(numbers(cancelled)).toEqual({ waiting: 0, queued: 0, late: 0, commands: 0 });
      expect(await result(install.resultId)).toMatchObject({ status, cancelRequestedAt: null });
    });
  }

  runDb('cancel and retry, the cancel first: failed waits, cancelled stays', async () => {
    const { id, rows } = await deploy('waiting', 'failed');
    const [cancelled, retried] = await oneAfterTheOther(() => cancelHere(id), () => retry(id));
    expect(numbers(cancelled)).toMatchObject({ waiting: 1 });
    expect(retried.body).toMatchObject({ retriedDeviceIds: [rows[1]!.deviceId] });
    expect((await result(rows[0]!.resultId)).status).toBe('cancelled');
    expect(await result(rows[1]!.resultId)).toMatchObject({ status: 'pending', retryCount: 1 });
  });

  runDb('cancel and retry, the retry first: everything is cancelled', async () => {
    const { id, rows } = await deploy('waiting', 'failed');
    const [retried, cancelled] = await oneAfterTheOther(() => retryHere(id), () => cancel(id));
    expect(retried.body).toMatchObject({ retriedDeviceIds: [rows[1]!.deviceId] });
    expect(numbers(cancelled)).toEqual({ waiting: 2, queued: 0, late: 0, commands: 0 });
    for (const { resultId } of rows) expect((await result(resultId)).status).toBe('cancelled');
  });

  /** Failed because nobody answered, so a late answer is still accepted. */
  async function gaveUp(): Promise<Install> {
    const install = await installOf('handed_over');
    await setCommand(install.commandId, { status: 'failed', completedAt: new Date(), result: { status: 'timeout', timedOutBy: 'server' } });
    await setRow(install.resultId, { status: 'failed', completedAt: new Date(), errorMessage: 'no answer' });
    return install;
  }
  for (const [frame, name] of [[SUCCESS, 'a success'], [FAILURE, 'a failure']] as const) {
    runDb(`retry and answer, the retry first: ${name}`, async () => {
      const install = await gaveUp();
      const [retried] = await oneAfterTheOther(() => retryHere(install.deploymentId), () => answer(install, frame));
      expect(retried.body).toMatchObject({ retriedDeviceIds: [install.deviceId] });
      const row = await result(install.resultId);
      expect(row).toMatchObject({ status: frame === SUCCESS ? 'completed' : 'pending', retryCount: 1 });
      expect(row.windowNextCheckAt === null).toBe(frame === SUCCESS);
    });

    runDb(`retry and answer, the answer first: ${name}`, async () => {
      const install = await gaveUp();
      const retried = await answerFirst(install, frame, () => retry(install.deploymentId));
      expect(retried.body.retriedDeviceIds).toEqual(frame === SUCCESS ? [] : [install.deviceId]);
      expect((await result(install.resultId)).status).toBe(frame === SUCCESS ? 'completed' : 'pending');
    });
  }

  runDb('two retries: one attempt more, not two', async () => {
    const { id, rows } = await deploy('failed', 'failed');
    const [one, two] = await oneAfterTheOther(() => retryHere(id), () => retry(id, rows.map(({ deviceId }) => deviceId)));
    expect(one.body.retriedDeviceIds).toHaveLength(2);
    expect(two.body).toEqual({ retriedDeviceIds: [], skippedDeviceIds: rows.map(({ deviceId }) => deviceId) });
    for (const { resultId } of rows) expect((await result(resultId)).retryCount).toBe(1);
  });

  runDb('two cancels: the second one counts nothing', async () => {
    const { id } = await deploy('waiting', 'queued', 'handed_over');
    const [one, two] = await oneAfterTheOther(() => cancelHere(id), () => cancel(id));
    expect(numbers(one)).toEqual({ waiting: 1, queued: 1, late: 1, commands: 1 });
    expect(numbers(two)).toEqual({ waiting: 0, queued: 0, late: 0, commands: 0 });
  });

  runDb('cancel and the reaper, the reaper first: the device waits again and is cancelled', async () => {
    const install = await installOf('queued');
    await setCommand(install.commandId, { createdAt: new Date(Date.now() - 2 * DAY), deliverBy: new Date(Date.now() - MINUTE) });
    const [reaped, cancelled] = await oneAfterTheOther(() => reapStaleSoftwareInstallCommands(), () => cancel(install.deploymentId));
    expect(reaped).toBe(1);
    expect(numbers(cancelled)).toEqual({ waiting: 1, queued: 0, late: 0, commands: 0 });
  });

  runDb('cancel and the reaper, the cancel first: the reaper does not wait and finds nothing', async () => {
    const install = await installOf('queued');
    await setCommand(install.commandId, { createdAt: new Date(Date.now() - 2 * DAY), deliverBy: new Date(Date.now() - MINUTE) });
    const one = await holdOpen(() => cancelHere(install.deploymentId));
    expect(await endsWithoutWaiting(reap)).toBe(0);
    await one.release();
    expect(await reap()).toBe(0);
    expect((await result(install.resultId)).status).toBe('cancelled');
  });
});

// ── Devices that leave ──────────────────────────────────────────────────────

describe('a device that another path holds', () => {
  for (const [name, { run, state }] of Object.entries(ACTIONS)) {
    runDb(`${name} waits for it and holds nothing`, async () => {
      const { id, rows } = await deploy(state, state, state);
      const running = await getTestDb().transaction(async (tx) => {
        await tx.execute(sql`${deviceOf(rows[1]!.deviceId)} FOR UPDATE`);
        const [waiting] = await startUntilItWaits(() => run(id));
        // The path that holds the device goes on, in whatever order it likes.
        await tx.execute(sql`${deploymentOf(id)} FOR UPDATE NOWAIT`);
        for (const row of rows) {
          await tx.execute(sql`${deviceOf(row.deviceId)} FOR UPDATE NOWAIT`);
          await tx.execute(sql`${rowOf(row.resultId)} FOR UPDATE NOWAIT`);
          await tx.execute(sql`${commandOf(row.commandId!)} FOR UPDATE NOWAIT`);
        }
        // Not the promise itself: this transaction would wait for it.
        return { waiting };
      });
      const answered = await running.waiting!;
      if (name === 'cancel') expect(numbers(answered)).toMatchObject({ queued: 3 });
      else expect(answered.body.retriedDeviceIds).toHaveLength(3);
    });

    runDb(`${name} gives up after a while with a 409 that undoes everything`, async () => {
      const { id, rows } = await deploy(state, state);
      const before = await snapshot(rows);
      await getTestDb().transaction(async (tx) => {
        await tx.execute(sql`${deviceOf(rows[1]!.deviceId)} FOR UPDATE`);
        await inOrg(async () => {
          expect(await ACTIONS[name as keyof typeof ACTIONS].here(id)).toEqual({
            status: 409, body: { error: 'A device of this deployment is being changed. Try again in a moment.' },
          });
          // Still inside the request: nothing is held, and its transaction goes on.
          for (const held of [deploymentOf(id), deviceOf(rows[0]!.deviceId), ...rows.map((row) => rowOf(row.resultId))]) expect(await isHeld(held)).toBe(false);
          expect(await db.execute(sql`SELECT 1 AS alive`)).toHaveLength(1);
          const [{ timeout } = { timeout: '' }] = await db.execute<{ timeout: string }>(sql`SELECT current_setting('lock_timeout') AS timeout`);
          expect(timeout).not.toBe('3s');
        });
      });
      expect(await snapshot(rows)).toEqual(before);
    }, 20_000);
  }

  const leave: Record<string, (deviceId: string) => Promise<unknown>> = {
    move: (deviceId: string) => db.transaction((tx) => moveDeviceOrgInTransaction(tx, {
      deviceId, sourceOrgId: first.orgId, targetOrgId: second.orgId, targetSiteId: second.siteIds[0], targetOrgName: 'second',
      deviceLinkGroupId: null, acceptCurrencyMismatch: false, actor: { userId: actorId, allowedSiteIds: undefined }, stepUp: null, via: 'generic_move',
    })),
    decommission: (deviceId: string) => db.transaction((tx) => decommissionDeviceInTransaction(tx, { deviceId, queueUninstall: false, actorUserId: actorId })),
  };
  for (const [name, path] of Object.entries(leave)) {
    runDb(`${name} first, then retry: the device is left out`, async () => {
      const { id, rows } = await deploy('failed', 'failed');
      const [, retried] = await oneAfterTheOther(() => path(rows[0]!.deviceId), () => retry(id, rows.map(({ deviceId }) => deviceId)));
      expect(retried.body).toEqual({ retriedDeviceIds: [rows[1]!.deviceId], skippedDeviceIds: [rows[0]!.deviceId] });
      expect((await result(rows[0]!.resultId)).status).toBe('failed');
    });

    runDb(`retry first, then ${name}: the waiting device ends`, async () => {
      const { id, rows } = await deploy('failed', 'failed');
      const [retried] = await oneAfterTheOther(() => retryHere(id), () => withSystemDbAccessContext(() => path(rows[0]!.deviceId)));
      expect(retried.body.retriedDeviceIds).toHaveLength(2);
      expect(await result(rows[0]!.resultId)).toMatchObject({ status: 'cancelled', windowNextCheckAt: null });
      expect((await result(rows[1]!.resultId)).status).toBe('pending');
    });
  }

  for (const [name, path] of Object.entries(leave)) {
    runDb(`${name} first, then cancel: both devices are cancelled, one by each`, async () => {
      const { id, rows } = await deploy('waiting', 'waiting');
      const [, cancelled] = await oneAfterTheOther(() => path(rows[0]!.deviceId), () => cancel(id));
      expect(numbers(cancelled)).toMatchObject({ waiting: 1, queued: 0, late: 0 });
      for (const { resultId } of rows) expect((await result(resultId)).status).toBe('cancelled');
    });

    runDb(`cancel first, then ${name}: both end and everything is cancelled`, async () => {
      const { id, rows } = await deploy('waiting', 'queued');
      const [cancelled] = await oneAfterTheOther(() => ACTIONS.cancel.here(id), () => withSystemDbAccessContext(() => path(rows[0]!.deviceId)));
      expect(numbers(cancelled)).toMatchObject({ waiting: 1, queued: 1, late: 0 });
      for (const { resultId } of rows) expect((await result(resultId)).status).toBe('cancelled');
    });
  }

  // The clean-up of Quick Support removes many devices in one transaction: a
  // device and its rows, then the next device and its rows, in no fixed order.
  describe('the clean-up of Quick Support', () => {
    async function endedSessions(state: PolicyWindowRowState) {
      const { id, rows } = await deploy(state, state, state);
      const [one, two, stays] = rows as [Row, Row, Row];
      // The clean-up has no fixed order. The one that it takes first gets the
      // greater row id, so whoever locks by row id takes the other one first.
      const ids = ['ffffffff-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001'];
      stops.beforePurge = async (deviceId) => {
        stops.beforePurge = undefined;
        for (const row of deviceId === one.deviceId ? [one, two] : [two, one]) {
          await setRow(row.resultId, { id: ids.shift()! });
        }
      };
      for (const row of [one, two]) {
        await getTestDb().update(devices).set({ isEphemeral: true }).where(eq(devices.id, row.deviceId));
        await getTestDb().insert(supportSessions).values({
          orgId: first.orgId, createdByUserId: actorId, codeHash: row.resultId, codeExpiresAt: new Date(), hardExpiresAt: new Date(),
          status: 'ended', deviceId: row.deviceId, endedAt: new Date(Date.now() - DAY), endedReason: 'tech',
        });
      }
      return { id, one, two, stays };
    }
    const gone = async (rows: Row[]) =>
      expect(await getTestDb().select().from(devices).where(inArray(devices.id, rows.map(({ deviceId }) => deviceId)))).toEqual([]);

    for (const [name, { run, here, state }] of Object.entries(ACTIONS)) {
      runDb(`between two devices, then ${name}: both end`, async () => {
        const { id, one, two, stays } = await endedSessions(state);
        const errors = vi.spyOn(console, 'error');
        const removed: string[] = [];
        let open!: () => void;
        const gate = new Promise<void>((resolve) => { open = resolve; });
        const reached = new Promise<void>((resolve) => {
          stops.afterPurge = async (deviceId) => {
            removed.push(deviceId);
            if (removed.length === 1) { resolve(); await gate; }
          };
        });
        const cleaning = reapOnce();
        started.push(cleaning);
        await reached;
        const [running] = await startUntilItWaits(() => run(id));
        open();
        await cleaning;
        const answered = await running!;
        expect(answered.status).toBe(200);
        expect(errors.mock.calls.filter(([text]) => String(text).includes('QuickSupportReaper'))).toEqual([]);
        await gone([one, two]);
        expect([...removed].sort()).toEqual([one.deviceId, two.deviceId].sort());
        if (name === 'cancel') expect(numbers(answered)).toEqual({ waiting: 0, queued: 1, late: 0, commands: 1 });
        else expect(answered.body).toEqual({ retriedDeviceIds: [stays.deviceId], skippedDeviceIds: [] });
      });

      runDb(`${name}, then the clean-up: both end`, async () => {
        const { id, one, two } = await endedSessions(state);
        stops.beforePurge = undefined; // The action holds the rows then.
        const errors = vi.spyOn(console, 'error');
        const [answered] = await oneAfterTheOther(() => here(id), () => reapOnce());
        expect(answered.status).toBe(200);
        expect(errors.mock.calls.filter(([text]) => String(text).includes('QuickSupportReaper'))).toEqual([]);
        await gone([one, two]);
      });
    }
  });
});
