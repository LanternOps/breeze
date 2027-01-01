/**
 * What the end of an install command does to its deployment result row: a
 * `policy_window` row goes back to waiting when nobody took the install, an
 * answer counts only for the attempt it belongs to, and no command reaches the
 * row of another attempt. The first part holds what the other schedules do.
 *
 * Real Postgres and Redis, real connections, no guessed sleeps. The pairs run in
 * both arrivals: one path is held still with the row in its hands, and the other
 * one starts then.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts --maxWorkers 1 \
 *     src/__tests__/integration/softwareDeploymentWaiting.integration.test.ts
 */
import './setup';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stops = vi.hoisted(() => ({
  /** Commands and rows whose automation actions were settled. */
  settled: [] as Array<string | undefined>,
  /** The return of this row fails in the database. */
  failReturnOf: undefined as string | undefined,
  /** With the row written and every lock still held. */
  afterRowIsWritten: undefined as (() => Promise<void>) | undefined,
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
vi.mock('../../services/softwareDeploymentResult', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/softwareDeploymentResult')>();
  return {
    ...actual,
    reconcileSoftwareInstallResult: async (...args: Parameters<typeof actual.reconcileSoftwareInstallResult>) => {
      const answer = await actual.reconcileSoftwareInstallResult(...args);
      await stops.afterRowIsWritten?.();
      return answer;
    },
  };
});
vi.mock('../../services/softwareDeploymentWaiting', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/softwareDeploymentWaiting')>();
  return {
    ...actual,
    returnRowToWaiting: async (...args: Parameters<typeof actual.returnRowToWaiting>) => {
      const answer = await actual.returnRowToWaiting(...args);
      // After the write, so that the test sees it undone.
      if (args[1].row.id === stops.failReturnOf) await (args[0] as typeof db).execute(sql`SELECT 1/0`);
      return answer;
    },
  };
});

import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { deploymentResults, deviceCommands, devices, softwareDeployments } from '../../db/schema';
import { propagateTimedOutDeviceCommand, reapStaleSoftwareInstallCommands } from '../../jobs/staleCommandReaper';
import { createAgentWsHandlers } from '../../routes/agentWs';
import { commandsRoutes } from '../../routes/agents/commands';
import { cancelDeviceCommands, propagateCancelledDeviceCommand } from '../../services/commandCancelPropagation';
import {
  claimPendingCommandForDelivery, claimPendingCommandsForDevice, releaseClaimedCommandDelivery,
} from '../../services/commandDispatch';
import { commandsHandler } from '../../services/deviceInstallBoundary/handlers/commands';
import { lockInstallRowOfCommand } from '../../services/softwareInstallRowLock';
import {
  AGENT_INSTALLED_AGAIN, NOT_STARTED_IN_ITS_WINDOWS, policyWindowRowOf, returnRowToWaiting,
} from '../../services/softwareDeploymentWaiting';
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
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

let partnerId: string;
let first: WindowOrganization;
let second: WindowOrganization;

beforeEach(async () => {
  if (!process.env.DATABASE_URL) return;
  ({ partnerId, first, second } = await seedWindowOrganizations());
  stops.settled = [];
});
afterEach(async () => {
  stops.failReturnOf = undefined;
  stops.afterRowIsWritten = undefined;
  await endOpenPaths();
});

// ── Rows and commands ───────────────────────────────────────────────────────

type Install = PolicyWindowRow & { commandId: string; deploymentId: string };
type Schedule = 'policy_window' | 'scheduled';

const command = async (id: string) => (await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, id)))[0]!;
const result = async (id: string) => (await getTestDb().select().from(deploymentResults).where(eq(deploymentResults.id, id)))[0]!;
const setCommand = (id: string, set: Partial<typeof deviceCommands.$inferInsert>) =>
  getTestDb().update(deviceCommands).set(set).where(eq(deviceCommands.id, id));
const setRow = (id: string, set: Partial<typeof deploymentResults.$inferInsert>) =>
  getTestDb().update(deploymentResults).set(set).where(eq(deploymentResults.id, id));

async function installs(states: PolicyWindowRowState[], schedule: Schedule = 'policy_window'): Promise<Install[]> {
  const { deploymentId, rows } = await createPolicyWindowDeployment({ org: first, rows: states });
  if (schedule !== 'policy_window') {
    await getTestDb().update(softwareDeployments).set({ scheduleType: schedule }).where(eq(softwareDeployments.id, deploymentId));
    await getTestDb().update(deploymentResults)
      .set({ windowNextCheckAt: null, windowOpensAt: null, windowClosesAt: null, windowWaitUntil: null, dispatchedAt: null })
      .where(eq(deploymentResults.deploymentId, deploymentId));
  }
  return rows.map((row) => ({ ...row, commandId: row.commandId!, deploymentId }));
}
const installOf = async (state: PolicyWindowRowState, schedule?: Schedule) => (await installs([state], schedule))[0]!;

/** What the server writes when it gives a command up; a late answer is still accepted. */
const SERVER_TIMEOUT = { status: 'timeout', error: 'no answer', timedOutBy: 'server' };
const givenUp = (id: string) => setCommand(id, { status: 'failed', completedAt: new Date(), result: SERVER_TIMEOUT });

/** The row waits for its second attempt, or has a second command. Command 1 stays as it is. */
async function toSecondAttempt(install: Install, state: 'waits' | 'queued' | 'handed_over' | 'sent_once'): Promise<string | null> {
  if (state === 'waits') {
    await setRow(install.resultId, { retryCount: 1, windowNextCheckAt: new Date() });
    return null;
  }
  const [next] = await getTestDb().insert(deviceCommands).values({
    deviceId: install.deviceId,
    type: 'software_install',
    status: state === 'handed_over' ? 'sent' : 'pending',
    submittedOrgId: first.orgId,
    payload: { deploymentId: install.deploymentId, retryCount: 1, softwareName: 'window fixture' },
    deliverBy: new Date(Date.now() + HOUR),
    ...(state === 'handed_over' ? { executedAt: new Date() } : {}),
    ...(state === 'sent_once' ? { result: { sentOnce: true } } : {}),
  }).returning({ id: deviceCommands.id });
  await setRow(install.resultId, { retryCount: 1, windowNextCheckAt: null, deviceCommandId: next!.id });
  return next!.id;
}

const COLUMNS = ['status', 'retryCount', 'deviceCommandId', 'windowNextCheckAt', 'errorMessage', 'completedAt'] as const;
const picked = async (id: string) => {
  const row = await result(id);
  return Object.fromEntries(COLUMNS.map((column) => [column, row[column]]));
};
/** `path` leaves the row exactly as it is. */
async function leavesRowAlone(install: Install, path: () => Promise<unknown>): Promise<void> {
  const before = await picked(install.resultId);
  await path();
  expect(await picked(install.resultId)).toEqual(before);
}
async function expectWaitsAgain(install: Install, attempt = 1): Promise<void> {
  const row = await result(install.resultId);
  expect(row).toMatchObject({ status: 'pending', retryCount: attempt, deviceCommandId: install.commandId, completedAt: null, errorMessage: null });
  expect(row.windowNextCheckAt).not.toBeNull();
  expect(Math.abs(row.windowNextCheckAt!.getTime() - Date.now())).toBeLessThan(MINUTE);
}

// ── The paths ───────────────────────────────────────────────────────────────

const TRANSPORTS = ['websocket', 'rest'] as const;
type Transport = (typeof TRANSPORTS)[number];
type Frame = { status: 'completed' | 'failed' | 'timeout'; exitCode?: number; stdout?: string; error?: string; errorCode?: string };
const SUCCESS: Frame = { status: 'completed', exitCode: 0, stdout: 'installed' };
const FAILURE: Frame = { status: 'failed', exitCode: 1603, error: 'installer failed' };
const WINDOW_PASSED: Frame = { status: 'failed', error: 'the window is over', errorCode: 'window_passed' };

const noSocket = { send: () => {} } as never;
async function answer(transport: Transport, install: { deviceId: string; commandId: string }, frame: Frame): Promise<void> {
  const agentId = await deviceAgentId(install.deviceId);
  const identity = { agentId, siteId: first.siteIds[0], installIncarnation: 1, deviceId: install.deviceId, orgId: first.orgId, partnerId };
  if (transport === 'websocket') {
    const handlers = createAgentWsHandlers(agentId, identity);
    await handlers.onOpen({}, noSocket);
    try {
      const data = JSON.stringify({ type: 'command_result', commandId: install.commandId, ...frame });
      await handlers.onMessage({ data } as MessageEvent, noSocket);
    } finally {
      await handlers.onClose({}, noSocket);
    }
    return;
  }
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('agent' as never, { ...identity, role: 'agent' } as never);
    await withDbAccessContext({
      scope: 'organization', orgId: first.orgId, accessibleOrgIds: [first.orgId], accessiblePartnerIds: [], currentPartnerId: null,
    }, next);
  });
  app.route('/agents', commandsRoutes);
  const res = await app.request(`/agents/${agentId}/commands/${install.commandId}/result`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ commandId: install.commandId, ...frame }),
  });
  expect(res.status).toBe(200);
}

const reap = () => withSystemDbAccessContext(() => reapStaleSoftwareInstallCommands());
/** Both clocks of the command are over: nobody took it, or nobody answered. */
const runOut = (id: string) => setCommand(id, {
  createdAt: new Date(Date.now() - 2 * DAY), deliverBy: new Date(Date.now() - MINUTE),
});
const handedOverLongAgo = (id: string) => setCommand(id, { createdAt: new Date(Date.now() - 2 * DAY), executedAt: new Date(Date.now() - DAY) });
const CANCEL = { status: 'cancelled', reason: 'cancelled_by_user', cancelledBy: 'a person' };
const cancelCommands = (ids: string[]) => cancelDeviceCommands({
  where: and(inArray(deviceCommands.id, ids), inArray(deviceCommands.status, ['pending', 'sent']))!, result: CANCEL, executor: db,
});
const cancel = (...ids: string[]) => withSystemDbAccessContext(() => cancelCommands(ids));
const push = (id: string) => withSystemDbAccessContext(() => claimPendingCommandForDelivery(id));
const heartbeat = async (deviceId: string) => {
  const agentId = await deviceAgentId(deviceId);
  return withSystemDbAccessContext(() => claimPendingCommandsForDevice({ deviceId, agentId, installIncarnation: 1 }));
};
/** The commands step of a new install of the agent. */
const newAgent = (deviceId: string) => withSystemDbAccessContext(async () => {
  await db.execute(sql`
    UPDATE ${devices} SET install_incarnation = 2, incarnation_started_at = now(), last_reattached_at = now() WHERE id = ${deviceId}::uuid`);
  return commandsHandler.run({ deviceId, orgId: first.orgId, newIncarnation: 2, at: new Date() } as Parameters<typeof commandsHandler.run>[0]);
});
const timedOut = (install: Install, endKind: 'refused' | 'deferred' | 'never_handed_over' | 'no_answer', errorMsg = 'text') =>
  withSystemDbAccessContext(async () => propagateTimedOutDeviceCommand({
    commandId: install.commandId,
    payload: (await command(install.commandId)).payload as Record<string, unknown>,
    errorMsg, completedAt: new Date(), kind: 'timeout', endKind, commandType: 'software_install', deviceId: install.deviceId,
  }));

// ── Today: the other schedules ──────────────────────────────────────────────

describe('another schedule ends as it always did', () => {
  for (const [name, state, notes, text] of [
    ['nobody took it', 'queued', null, /^Device did not reconnect before/],
    ['sent once and given back', 'sent_once', { sentOnce: true }, /^Device did not reconnect before/],
    ['refused', 'queued', { deliveryRefusal: 'no licence' }, /^Command was not delivered: no licence$/],
    ['deferred', 'queued', { deliveryDeferred: 'busy' }, /^Command was not delivered: busy$/],
  ] as const) {
    runDb(`its command runs out: ${name}`, async () => {
      const install = await installOf(state, 'scheduled');
      await runOut(install.commandId);
      await setCommand(install.commandId, { result: notes });
      expect(await reap()).toBe(1);
      expect(await result(install.resultId)).toMatchObject({ status: 'failed', retryCount: 0, windowNextCheckAt: null, errorMessage: expect.stringMatching(text) });
      expect(stops.settled).toContain(install.commandId);
    });
  }

  runDb('no answer fails the row', async () => {
    const install = await installOf('handed_over', 'scheduled');
    await handedOverLongAgo(install.commandId);
    expect(await reap()).toBe(1);
    expect(await result(install.resultId)).toMatchObject({ status: 'failed', errorMessage: expect.stringContaining('no response from agent') });
  });

  runDb('a cancel ends command and row, also one that was sent once', async () => {
    const [queued, sentOnce] = await installs(['queued', 'sent_once'], 'scheduled') as [Install, Install];
    expect(await cancel(queued.commandId, sentOnce.commandId)).toHaveLength(2);
    for (const install of [queued, sentOnce]) {
      expect(await command(install.commandId)).toMatchObject({ status: 'cancelled', result: CANCEL });
      expect(await result(install.resultId)).toMatchObject({ status: 'cancelled', errorMessage: 'Cancelled before the device received it' });
      expect(stops.settled).toContain(install.commandId);
    }
  });

  runDb('a refusal at the claim cancels command and row, also one that was sent once', async () => {
    const install = await installOf('sent_once', 'scheduled');
    await setCommand(install.commandId, { submittedOrgId: second.orgId });
    expect(await push(install.commandId)).toMatchObject({ status: 'cancelled' });
    expect(await command(install.commandId)).toMatchObject({ status: 'cancelled', result: { status: 'cancelled', reason: 'device_moved_org' } });
    expect((await result(install.resultId)).status).toBe('cancelled');
  });

  for (const transport of TRANSPORTS) {
    runDb(`the answer of the current attempt counts and settles its action (${transport})`, async () => {
      const [good, bad] = await installs(['handed_over', 'handed_over'], 'scheduled') as [Install, Install];
      await answer(transport, good, SUCCESS);
      await answer(transport, bad, FAILURE);
      expect(await result(good.resultId)).toMatchObject({ status: 'completed', exitCode: 0, output: 'installed' });
      expect(await result(bad.resultId)).toMatchObject({ status: 'failed', exitCode: 1603, errorMessage: 'installer failed' });
      for (const install of [good, bad]) expect(stops.settled).toEqual(expect.arrayContaining([install.commandId, install.resultId]));
    });

    runDb(`a late success does not change a row that has ended or has a newer attempt (${transport})`, async () => {
      const [ended, retried] = await installs(['handed_over', 'handed_over'], 'scheduled') as [Install, Install];
      for (const install of [ended, retried]) await givenUp(install.commandId);
      await setRow(ended.resultId, { status: 'failed', errorMessage: 'no answer' });
      await setRow(retried.resultId, { retryCount: 1 });
      for (const install of [ended, retried]) await leavesRowAlone(install, () => answer(transport, install, SUCCESS));
    });

    runDb(`window_passed is an ordinary failure (${transport})`, async () => {
      const install = await installOf('handed_over', 'scheduled');
      await answer(transport, install, WINDOW_PASSED);
      expect(await result(install.resultId)).toMatchObject({ status: 'failed', retryCount: 0, windowNextCheckAt: null, errorMessage: 'the window is over' });
    });
  }

  for (const state of ['queued', 'sent_once', 'handed_over'] as const) {
    runDb(`a new install of the agent: a scheduled deployment ends as today (${state})`, async () => {
      const install = await installOf(state, 'scheduled');
      expect(await newAgent(install.deviceId)).toEqual({ device_commands: 1 });
      expect(await command(install.commandId)).toMatchObject({ status: 'cancelled', result: { reason: 'superseded_by_reattach' } });
      expect(await result(install.resultId)).toMatchObject({ status: 'cancelled', errorMessage: 'Cancelled before the device received it' });
    });
  }
});

// ── The return ──────────────────────────────────────────────────────────────

describe('back to waiting', () => {
  const giveBack = (install: Install, now = new Date(), commandId = install.commandId) => withSystemDbAccessContext(async () => {
    const row = policyWindowRowOf(await lockInstallRowOfCommand(db, install.commandId));
    return returnRowToWaiting(db, { row: row!, commandId, now });
  });

  runDb('a never handed over install waits again with the next attempt number', async () => {
    const install = await installOf('queued');
    await runOut(install.commandId);
    const before = await result(install.resultId);
    expect(await reap()).toBe(1);
    expect(await command(install.commandId)).toMatchObject({ status: 'failed', result: { status: 'timeout', reason: 'not_delivered_before_deadline', timedOutBy: 'server' } });
    await expectWaitsAgain(install);
    const after = await result(install.resultId);
    for (const kept of ['dispatchedAt', 'windowWaitUntil', 'windowOpensAt', 'windowClosesAt'] as const) expect(after[kept]).toEqual(before[kept]);
  });

  runDb('a deferred one waits again, and so does one that was sent once', async () => {
    const [deferred, sentOnce] = await installs(['queued', 'sent_once']) as [Install, Install];
    await runOut(deferred.commandId);
    await runOut(sentOnce.commandId);
    await setCommand(deferred.commandId, { result: { deliveryDeferred: 'busy' } });
    expect(await reap()).toBe(2);
    await expectWaitsAgain(deferred);
    await expectWaitsAgain(sentOnce);
  });

  runDb('a refused one ends with its reason', async () => {
    const install = await installOf('queued');
    await runOut(install.commandId);
    await setCommand(install.commandId, { result: { sentOnce: true, deliveryDeferred: 'busy', deliveryRefusal: 'no licence' } });
    expect(await reap()).toBe(1);
    expect(await result(install.resultId)).toMatchObject({ status: 'failed', retryCount: 0, windowNextCheckAt: null, errorMessage: 'Command was not delivered: no licence' });
  });

  runDb('no answer until the timeout fails and does not wait', async () => {
    const install = await installOf('handed_over');
    await handedOverLongAgo(install.commandId);
    // The notes of an earlier release are still there.
    await setCommand(install.commandId, { result: { sentOnce: true, deliveryDeferred: 'busy' } });
    expect(await reap()).toBe(1);
    expect(await result(install.resultId)).toMatchObject({ status: 'failed', retryCount: 0, windowNextCheckAt: null, errorMessage: expect.stringContaining('no response from agent') });
  });

  for (const [endKind, waits] of [['refused', false], ['deferred', true], ['never_handed_over', true], ['no_answer', false]] as const) {
    runDb(`the kind decides, not the text: ${endKind}`, async () => {
      const install = await installOf('queued');
      await timedOut(install, endKind, 'Device did not reconnect: no response from agent, refused, deferred');
      if (waits) await expectWaitsAgain(install);
      else expect(await result(install.resultId)).toMatchObject({ status: 'failed', retryCount: 0, windowNextCheckAt: null });
    });
  }

  runDb('after the 35 days it ends', async () => {
    const install = await installOf('queued');
    await runOut(install.commandId);
    await setRow(install.resultId, { windowWaitUntil: new Date(Date.now() - 1000) });
    expect(await reap()).toBe(1);
    const row = await result(install.resultId);
    expect(row).toMatchObject({ status: 'failed', retryCount: 0, windowNextCheckAt: null, errorMessage: NOT_STARTED_IN_ITS_WINDOWS });
    expect(row.completedAt).not.toBeNull();
  });

  runDb('the end of the wait itself is over, one millisecond before is not', async () => {
    const [over, open] = await installs(['queued', 'queued']) as [Install, Install];
    const until = (await result(over.resultId)).windowWaitUntil!;
    await setRow(open.resultId, { windowWaitUntil: until });
    expect(await giveBack(over, until)).toBe('ended');
    expect(await giveBack(open, new Date(until.getTime() - 1))).toBe('waiting');
  });

  runDb('with a cancel request it is cancelled, also after the 35 days', async () => {
    const [install, late] = await installs(['queued', 'queued']) as [Install, Install];
    for (const { commandId, resultId } of [install, late]) {
      await runOut(commandId);
      await setRow(resultId, { cancelRequestedAt: new Date() });
    }
    await setRow(late.resultId, { windowWaitUntil: new Date(Date.now() - 1000) });
    expect(await reap()).toBe(2);
    for (const { resultId } of [install, late]) {
      const row = await result(resultId);
      expect(row).toMatchObject({ status: 'cancelled', retryCount: 0, windowNextCheckAt: null });
      expect(row.completedAt).not.toBeNull();
    }
  });

  runDb('a row that waits, has ended, or names another command is not current', async () => {
    const [waits, ended, other] = await installs(['queued', 'failed', 'queued']) as [Install, Install, Install];
    await toSecondAttempt(waits, 'waits');
    await toSecondAttempt(other, 'queued');
    for (const install of [waits, ended, other]) {
      await leavesRowAlone(install, async () => expect(await giveBack(install)).toBe('not_current'));
    }
  });

  runDb('a return that fails does not undo the other commands of the run', async () => {
    const all = await installs(['queued', 'queued', 'queued']) as [Install, Install, Install];
    for (const { commandId } of all) await runOut(commandId);
    const [before, broken, after] = all;
    stops.failReturnOf = broken.resultId;
    expect(await reap()).toBe(3);
    await expectWaitsAgain(before);
    await expectWaitsAgain(after);
    // Closed, and its row neither waits nor has ended: the sweep of rows takes it up.
    expect(await result(broken.resultId)).toMatchObject({ status: 'pending', retryCount: 0, windowNextCheckAt: null });
    expect((await command(broken.commandId)).status).toBe('failed');
  });
});

// ── The guard ───────────────────────────────────────────────────────────────

describe('command 1 leaves a row alone that waits or has command 2', () => {
  for (const state of ['waits', 'queued'] as const) {
    const label = state === 'waits' ? 'waits' : 'has command 2';
    for (const endKind of ['no_answer', 'never_handed_over', 'refused'] as const) {
      runDb(`a timeout (${endKind}), the row ${label}`, async () => {
        const install = await installOf('queued');
        await toSecondAttempt(install, state);
        await leavesRowAlone(install, () => timedOut(install, endKind));
      });
    }
    runDb(`a refusal at the claim, the row ${label}`, async () => {
      const install = await installOf('queued');
      await toSecondAttempt(install, state);
      await setCommand(install.commandId, { submittedOrgId: second.orgId });
      await leavesRowAlone(install, async () => expect(await push(install.commandId)).toMatchObject({ status: 'cancelled' }));
    });
    runDb(`a cancel, the row ${label}`, async () => {
      const install = await installOf('queued');
      await toSecondAttempt(install, state);
      await leavesRowAlone(install, async () => expect(await cancel(install.commandId)).toHaveLength(1));
    });
  }

  runDb('a command of another attempt that the row still names', async () => {
    const install = await installOf('queued');
    await setRow(install.resultId, { retryCount: 1 });
    await leavesRowAlone(install, () => cancel(install.commandId));
  });
});

// ── Which answer counts ─────────────────────────────────────────────────────

for (const transport of TRANSPORTS) {
  describe(`which answer counts (${transport})`, () => {
    const expectCompleted = async (install: Install, attempt = 0) =>
      expect(await result(install.resultId)).toMatchObject({
        status: 'completed', retryCount: attempt, exitCode: 0, output: 'installed', errorMessage: null, windowNextCheckAt: null,
      });

    runDb('a success of the current attempt completes a pending, a failed and a cancelled row', async () => {
      const all = await installs(['handed_over', 'handed_over', 'handed_over']) as [Install, Install, Install];
      await setRow(all[1].resultId, { status: 'failed', errorMessage: 'no answer', completedAt: new Date() });
      await setRow(all[2].resultId, { status: 'cancelled', errorMessage: 'cancelled', completedAt: new Date() });
      await givenUp(all[1].commandId);
      await givenUp(all[2].commandId);
      for (const install of all) {
        await answer(transport, install, SUCCESS);
        await expectCompleted(install);
        expect((await command(install.commandId)).status).toBe('completed');
      }
    });

    runDb('a success of an earlier attempt completes a waiting, a failed and a cancelled row', async () => {
      const all = await installs(['handed_over', 'handed_over', 'handed_over']) as [Install, Install, Install];
      for (const install of all) {
        await givenUp(install.commandId);
        await toSecondAttempt(install, 'waits');
      }
      await setRow(all[1].resultId, { status: 'failed', windowNextCheckAt: null, errorMessage: 'over' });
      await setRow(all[2].resultId, { status: 'cancelled', windowNextCheckAt: null, errorMessage: 'cancelled' });
      for (const install of all) {
        await answer(transport, install, SUCCESS);
        await expectCompleted(install, 1);
      }
    });

    for (const state of ['queued', 'sent_once', 'handed_over'] as const) {
      runDb(`a success of attempt 1 while attempt 2 is ${state} completes the row once`, async () => {
        const install = await installOf('handed_over');
        await givenUp(install.commandId);
        const next = (await toSecondAttempt(install, state))!;
        await answer(transport, install, SUCCESS);
        await expectCompleted(install, 1);
        const closed = await command(next);
        if (state === 'queued') expect(closed).toMatchObject({ status: 'cancelled', result: { status: 'cancelled', reason: 'earlier_attempt_succeeded' } });
        if (state === 'sent_once') expect(closed).toMatchObject({ status: 'failed', result: { status: 'timeout', reason: 'earlier_attempt_succeeded', timedOutBy: 'server' } });
        if (state === 'handed_over') {
          expect(closed).toMatchObject({ status: 'sent', completedAt: null });
          // Its delivery is over: neither a claim nor the re-send after a reconnect takes it.
          expect(closed.deliverBy!.getTime()).toBeLessThan(Date.now() + MINUTE);
        } else {
          expect(closed.completedAt).not.toBeNull();
          expect(await push(next)).toMatchObject({ status: 'not_claimable' });
          expect(await heartbeat(install.deviceId)).toEqual([]);
        }
        // Whatever the second answer is, the row stays completed.
        if (state !== 'queued') {
          await leavesRowAlone(install, () => answer(transport, { ...install, commandId: next }, state === 'sent_once' ? SUCCESS : FAILURE));
          expect(await result(install.resultId)).toMatchObject({ exitCode: 0, output: 'installed' });
        }
      });
    }

    runDb('an id in upper case is the same command: a success of an earlier attempt', async () => {
      const install = await installOf('handed_over');
      await givenUp(install.commandId);
      const next = (await toSecondAttempt(install, 'queued'))!;
      await answer(transport, { ...install, commandId: install.commandId.toUpperCase() }, SUCCESS);
      await expectCompleted(install, 1);
      expect(await command(next)).toMatchObject({ status: 'cancelled', result: { reason: 'earlier_attempt_succeeded' } });
      expect(stops.settled).toEqual([]);
    });
    runDb('an id in upper case is the same command: window_passed', async () => {
      const install = await installOf('handed_over');
      await answer(transport, { ...install, commandId: install.commandId.toUpperCase() }, WINDOW_PASSED);
      await expectWaitsAgain(install);
      expect(stops.settled).toEqual([]);
    });

    runDb('a second success changes nothing', async () => {
      const install = await installOf('completed');
      await givenUp(install.commandId);
      await leavesRowAlone(install, () => answer(transport, install, { ...SUCCESS, stdout: 'again' }));
      expect((await result(install.resultId)).output).toBeNull();
    });

    runDb('a failure of the current attempt fails the row, also with an exit code alone', async () => {
      const [failed, exit, queued] = await installs(['handed_over', 'handed_over', 'sent_once']) as [Install, Install, Install];
      await answer(transport, failed, FAILURE);
      await answer(transport, exit, { status: 'completed', exitCode: 3 });
      await answer(transport, queued, FAILURE);
      expect(await result(failed.resultId)).toMatchObject({ status: 'failed', exitCode: 1603, errorMessage: 'installer failed', windowNextCheckAt: null });
      expect(await result(exit.resultId)).toMatchObject({ status: 'failed', exitCode: 3 });
      expect((await result(queued.resultId)).status).toBe('failed');
    });

    runDb('a failure or window_passed of an earlier attempt stays on its command', async () => {
      for (const frame of [FAILURE, WINDOW_PASSED]) {
        for (const state of ['waits', 'queued', 'handed_over'] as const) {
          const install = await installOf('handed_over');
          await givenUp(install.commandId);
          const next = await toSecondAttempt(install, state);
          await leavesRowAlone(install, () => answer(transport, install, frame));
          expect(await command(install.commandId)).toMatchObject({ status: 'failed', result: { status: 'failed', error: frame.error } });
          if (next) expect((await command(next)).completedAt).toBeNull();
        }
      }
    });

    runDb('a failure or window_passed for a row that has ended stays on its command', async () => {
      for (const frame of [FAILURE, WINDOW_PASSED]) {
        for (const status of ['failed', 'cancelled', 'completed'] as const) {
          const install = await installOf('handed_over');
          await givenUp(install.commandId);
          await setRow(install.resultId, { status, errorMessage: 'ended before', completedAt: new Date() });
          await leavesRowAlone(install, () => answer(transport, install, frame));
        }
      }
    });

    runDb('window_passed of the current attempt goes back to waiting', async () => {
      const install = await installOf('handed_over');
      await answer(transport, install, WINDOW_PASSED);
      await expectWaitsAgain(install);
      expect(await command(install.commandId)).toMatchObject({ status: 'failed', result: { status: 'failed', error: 'the window is over' } });
    });

    runDb('window_passed is cancelled when a cancel was asked for, and ends after the 35 days', async () => {
      const [cancelled, over] = await installs(['handed_over', 'handed_over']) as [Install, Install];
      await setRow(cancelled.resultId, { cancelRequestedAt: new Date() });
      await setRow(over.resultId, { windowWaitUntil: new Date(Date.now() - 1000) });
      await answer(transport, cancelled, WINDOW_PASSED);
      await answer(transport, over, WINDOW_PASSED);
      expect(await result(cancelled.resultId)).toMatchObject({ status: 'cancelled', windowNextCheckAt: null });
      expect(await result(over.resultId)).toMatchObject({ status: 'failed', errorMessage: NOT_STARTED_IN_ITS_WINDOWS });
    });

    runDb('a success with that code is a success', async () => {
      const install = await installOf('handed_over');
      await answer(transport, install, { ...SUCCESS, errorCode: 'window_passed' });
      await expectCompleted(install);
    });

    runDb('an answer from a device never touches the row of another device of the same deployment', async () => {
      const [mine, other] = await installs(['handed_over', 'handed_over']) as [Install, Install];
      await leavesRowAlone(other, async () => {
        await answer(transport, mine, SUCCESS);
        // The other device's command, answered by this device: no such command.
        await answer(transport, { deviceId: mine.deviceId, commandId: other.commandId }, FAILURE).catch(() => undefined);
      });
      expect((await command(other.commandId)).status).toBe('sent');
      await expectCompleted(mine);
    });
  });
}

// ── A cancel of one command ─────────────────────────────────────────────────

describe('a cancel of an install that was sent once', () => {
  const PATHS = {
    'cancelDeviceCommands': async (install: Install) => expect(await cancel(install.commandId)).toMatchObject([{ id: install.commandId }]),
    'the claim': async (install: Install) => {
      await setCommand(install.commandId, { submittedOrgId: second.orgId });
      expect(await push(install.commandId)).toMatchObject({ status: 'cancelled' });
    },
    'the heartbeat': async (install: Install) => {
      await setCommand(install.commandId, { submittedOrgId: second.orgId });
      expect(await heartbeat(install.deviceId)).toEqual([]);
    },
  };
  for (const [name, path] of Object.entries(PATHS)) {
    runDb(`a late success after such a cancel completes the row (${name})`, async () => {
      const install = await installOf('sent_once');
      await path(install);
      expect(await command(install.commandId)).toMatchObject({
        status: 'failed', result: { status: 'timeout', timedOutBy: 'server', reason: name === 'cancelDeviceCommands' ? CANCEL.reason : 'device_moved_org' },
      });
      expect(await result(install.resultId)).toMatchObject({
        status: 'cancelled', errorMessage: 'Cancelled after it was sent to the device once. The device may have it all the same.',
      });
      await answer('websocket', install, SUCCESS);
      expect(await result(install.resultId)).toMatchObject({ status: 'completed', output: 'installed', errorMessage: null });
    });

    runDb(`without the note the command is cancelled as today (${name})`, async () => {
      const install = await installOf('queued');
      await path(install);
      expect(await command(install.commandId)).toMatchObject({ status: 'cancelled', result: { status: 'cancelled' } });
      expect(await result(install.resultId)).toMatchObject({ status: 'cancelled', errorMessage: 'Cancelled before the device received it' });
    });
  }

  for (const [state, text] of [
    ['queued', /^Cancelled before the device received it: the person who requested it .+ \(authorization_revoked\)$/],
    ['sent_once', /^Cancelled after it was sent to the device once: the person who requested it .+ \(authorization_revoked\)\. The device may have it all the same\.$/],
  ] as const) {
    runDb(`a refusal at the claim names its reason (${state})`, async () => {
      const install = await installOf(state);
      const stranger = await createUser({ partnerId, email: 'no-role@example.com' });
      await setCommand(install.commandId, {
        authorizationSubject: { v: 1, kind: 'user', userId: stranger.id, permission: { resource: 'devices', action: 'execute' } },
      });
      expect(await push(install.commandId)).toMatchObject({ status: 'cancelled' });
      expect(await result(install.resultId)).toMatchObject({ status: 'cancelled', errorMessage: expect.stringMatching(text) });
    });
  }

  runDb('another schedule keeps the text of today, also after a send', async () => {
    const install = await installOf('sent_once', 'scheduled');
    await cancel(install.commandId);
    expect(await command(install.commandId)).toMatchObject({ status: 'cancelled' });
    expect(await result(install.resultId)).toMatchObject({ status: 'cancelled', errorMessage: 'Cancelled before the device received it' });
  });

  runDb('a cancel of both kinds and of another type ends each in its way', async () => {
    const [queued, sentOnce] = await installs(['queued', 'sent_once']) as [Install, Install];
    const [other] = await getTestDb().insert(deviceCommands)
      .values({ deviceId: queued.deviceId, type: 'refresh_inventory', status: 'pending', result: { sentOnce: true } }).returning({ id: deviceCommands.id });
    const ended = await cancel(queued.commandId, sentOnce.commandId, other!.id);
    expect(ended.map(({ id }) => id).sort()).toEqual([queued.commandId, sentOnce.commandId, other!.id].sort());
    expect((await command(queued.commandId)).status).toBe('cancelled');
    expect((await command(sentOnce.commandId)).status).toBe('failed');
    expect((await command(other!.id)).status).toBe('cancelled');
  });
});

// ── Automation actions ──────────────────────────────────────────────────────

describe('a policy window row calls no settling', () => {
  for (const transport of TRANSPORTS) {
    runDb(`an answer (${transport})`, async () => {
      for (const frame of [SUCCESS, FAILURE, WINDOW_PASSED]) await answer(transport, await installOf('handed_over'), frame);
      expect(stops.settled).toEqual([]);
    });
  }
  runDb('the reaper, a cancel, the claim and a new agent', async () => {
    const [timeout, cancelled, refused, old] = await installs(['queued', 'queued', 'queued', 'queued']) as [Install, Install, Install, Install];
    await runOut(timeout.commandId);
    await reap();
    await cancel(cancelled.commandId);
    await setCommand(refused.commandId, { submittedOrgId: second.orgId });
    await push(refused.commandId);
    await newAgent(old.deviceId);
    expect(stops.settled).toEqual([]);
  });
  runDb('a cancel of a command that the row no longer names', async () => {
    const install = await installOf('queued');
    await toSecondAttempt(install, 'queued');
    await withSystemDbAccessContext(async () => propagateCancelledDeviceCommand({
      commandId: install.commandId, type: 'software_install', completedAt: new Date(), executor: db,
      payload: (await command(install.commandId)).payload as Record<string, unknown>,
    }));
    expect(stops.settled).toEqual([]);
  });
});

// ── A new install of the agent ──────────────────────────────────────────────

describe('a new install of the agent', () => {
  runDb('a waiting row stays', async () => {
    const [install] = await installs(['waiting']);
    await leavesRowAlone(install!, () => newAgent(install!.deviceId));
  });
  runDb('a row that waits beside an old open command stays', async () => {
    const install = await installOf('queued');
    await toSecondAttempt(install, 'waits');
    await leavesRowAlone(install, () => newAgent(install.deviceId));
  });
  runDb('a queued one that was never sent waits again', async () => {
    const install = await installOf('queued');
    expect(await newAgent(install.deviceId)).toEqual({ device_commands: 1 });
    await expectWaitsAgain(install);
    expect(await command(install.commandId)).toMatchObject({ status: 'cancelled', result: { reason: 'superseded_by_reattach' } });
  });
  for (const state of ['handed_over', 'sent_once'] as const) {
    runDb(`one that the old agent had, or may have had, is failed (${state})`, async () => {
      const install = await installOf(state);
      await newAgent(install.deviceId);
      const row = await result(install.resultId);
      expect(row).toMatchObject({ status: 'failed', retryCount: 0, windowNextCheckAt: null, errorMessage: AGENT_INSTALLED_AGAIN });
      expect(row.completedAt).not.toBeNull();
      expect((await command(install.commandId)).status).toBe('cancelled');
    });
  }
  for (const state of ['queued', 'handed_over', 'sent_once'] as const) {
    runDb(`a row at another attempt than the command it names stays (${state})`, async () => {
      const install = await installOf(state);
      await setRow(install.resultId, { retryCount: 1 });
      await leavesRowAlone(install, () => newAgent(install.deviceId));
      expect((await command(install.commandId)).status).toBe('cancelled');
    });
  }
  runDb('with a cancel request the queued one is cancelled', async () => {
    const install = await installOf('queued');
    await setRow(install.resultId, { cancelRequestedAt: new Date() });
    await newAgent(install.deviceId);
    expect(await result(install.resultId)).toMatchObject({ status: 'cancelled', windowNextCheckAt: null });
  });
  runDb('it waits for the row and holds no command', async () => {
    const install = await installOf('queued');
    await expectRowLockedBeforeCommand({ resultId: install.resultId, commandIds: [install.commandId] }, () => newAgent(install.deviceId));
    await expectWaitsAgain(install);
  });
});

// ── When the 35 days are over ───────────────────────────────────────────────

describe('the end of the wait is decided after the row lock was waited for', () => {
  const PATHS: Record<string, [PolicyWindowRowState, (install: Install) => Promise<unknown>]> = {
    'a new install of the agent': ['queued', (install) => newAgent(install.deviceId)],
    'an end that the caller timed before': ['queued', (install) => timedOut(install, 'never_handed_over')],
    'window_passed (websocket)': ['handed_over', (install) => answer('websocket', install, WINDOW_PASSED)],
    'window_passed (rest)': ['handed_over', (install) => answer('rest', install, WINDOW_PASSED)],
  };
  for (const [name, [state, path]] of Object.entries(PATHS)) {
    runDb(name, async () => {
      const install = await installOf(state);
      const running = await getTestDb().transaction(async (tx) => {
        await tx.execute(sql`${rowOf(install.resultId)} FOR UPDATE`);
        const [waits] = await startUntilItWaits(() => path(install));
        // Later than the start of the path, and over when it gets the row.
        await tx.update(deploymentResults).set({ windowWaitUntil: new Date() }).where(eq(deploymentResults.id, install.resultId));
        return { waits };
      });
      await running.waits;
      expect(await result(install.resultId)).toMatchObject({
        status: 'failed', retryCount: 0, windowNextCheckAt: null, errorMessage: NOT_STARTED_IN_ITS_WINDOWS,
      });
    });
  }
});

// ── Two paths on one row ────────────────────────────────────────────────────

describe('both arrivals', () => {
  /** An answer that has written everything and holds its locks until `release`. */
  async function answerHeldOpen(install: Install, frame: Frame): Promise<() => Promise<void>> {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const written = new Promise<void>((resolve) => {
      stops.afterRowIsWritten = async () => { resolve(); await gate; };
    });
    const running = answer('websocket', install, frame);
    started.push(running);
    await Promise.race([written, running.then(() => { throw new Error('the answer wrote no row'); })]);
    stops.afterRowIsWritten = undefined;
    return async () => { open(); await running; };
  }

  runDb('return and answer, the return first: a success completes the waiting row', async () => {
    const install = await installOf('sent_once');
    await runOut(install.commandId);
    const reaper = await holdOpen(() => reapStaleSoftwareInstallCommands());
    expect(reaper.value).toBe(1);
    const [running] = await startUntilItWaits(() => answer('websocket', install, SUCCESS));
    expect(await isHeld(rowOf(install.resultId))).toBe(true);
    await reaper.release();
    await running;
    expect(await result(install.resultId)).toMatchObject({ status: 'completed', retryCount: 1, windowNextCheckAt: null });
  });

  runDb('return and answer, the return first: a failure leaves the waiting row', async () => {
    const install = await installOf('sent_once');
    await runOut(install.commandId);
    const reaper = await holdOpen(() => reapStaleSoftwareInstallCommands());
    const [running] = await startUntilItWaits(() => answer('websocket', install, FAILURE));
    await reaper.release();
    await running;
    await expectWaitsAgain(install);
  });

  for (const [frame, status] of [[SUCCESS, 'completed'], [FAILURE, 'failed']] as const) {
    runDb(`return and answer, the answer first: ${status}`, async () => {
      const install = await installOf('sent_once');
      await runOut(install.commandId);
      const release = await answerHeldOpen(install, frame);
      expect(await endsWithoutWaiting(reap)).toBe(0);
      await release();
      expect(await reap()).toBe(0);
      expect(await result(install.resultId)).toMatchObject({ status, retryCount: 0, windowNextCheckAt: null });
    });
  }

  runDb('window_passed twice returns the row once', async () => {
    const install = await installOf('handed_over');
    const release = await answerHeldOpen(install, WINDOW_PASSED);
    const [again] = await startUntilItWaits(() => answer('rest', install, WINDOW_PASSED));
    await release();
    await again;
    await expectWaitsAgain(install);
  });

  runDb('return and cancel, the return first: the row waits', async () => {
    const install = await installOf('queued');
    await runOut(install.commandId);
    const reaper = await holdOpen(() => reapStaleSoftwareInstallCommands());
    const [cancelling] = await startUntilItWaits(() => cancel(install.commandId));
    await reaper.release();
    expect(await cancelling).toEqual([]);
    await expectWaitsAgain(install);
  });

  runDb('return and cancel, the cancel first: the row is cancelled', async () => {
    const install = await installOf('queued');
    await runOut(install.commandId);
    const cancelling = await holdOpen(() => cancelCommands([install.commandId]));
    expect(await endsWithoutWaiting(reap)).toBe(0);
    await cancelling.release();
    expect(await reap()).toBe(0);
    expect(await result(install.resultId)).toMatchObject({ status: 'cancelled', retryCount: 0, windowNextCheckAt: null });
  });

  async function firstGivenUpSecondQueued(): Promise<{ install: Install; next: string }> {
    const install = await installOf('handed_over');
    await givenUp(install.commandId);
    return { install, next: (await toSecondAttempt(install, 'queued'))! };
  }

  runDb('success of attempt 1 and claim of command 2, the claim first: it stays with the device', async () => {
    const { install, next } = await firstGivenUpSecondQueued();
    const claim = await holdOpen(() => claimPendingCommandForDelivery(next));
    expect(claim.value).toMatchObject({ status: 'claimed' });
    const [running] = await startUntilItWaits(() => answer('websocket', install, SUCCESS));
    await claim.release();
    await running;
    expect(await result(install.resultId)).toMatchObject({ status: 'completed', retryCount: 1 });
    expect(await command(next)).toMatchObject({ status: 'sent', completedAt: null });
    await leavesRowAlone(install, () => answer('websocket', { ...install, commandId: next }, FAILURE));
  });

  runDb('success of attempt 1 and a claim of command 2 that gives it back: it is closed', async () => {
    const { install, next } = await firstGivenUpSecondQueued();
    const claim = await holdOpen(async () => {
      const claimed = await claimPendingCommandForDelivery(next);
      await releaseClaimedCommandDelivery(next, (await db.select({ at: deviceCommands.executedAt }).from(deviceCommands).where(eq(deviceCommands.id, next)))[0]!.at!, 'same_transaction');
      return claimed;
    });
    expect(claim.value).toMatchObject({ status: 'claimed' });
    const [running] = await startUntilItWaits(() => answer('websocket', install, SUCCESS));
    await claim.release();
    await running;
    expect((await result(install.resultId)).status).toBe('completed');
    expect(await command(next)).toMatchObject({ status: 'cancelled' });
  });

  for (const transport of TRANSPORTS) {
    runDb(`success of attempt 1 while the push of command 2 is under way, which then fails: no second install (${transport})`, async () => {
      const { install, next } = await firstGivenUpSecondQueued();
      const claim = await push(next);
      if (claim.status !== 'claimed') throw new Error(claim.status);
      await answer(transport, install, SUCCESS);
      await withSystemDbAccessContext(() => releaseClaimedCommandDelivery(next, claim.executedAt, 'later', { sentOnce: true }));
      expect(await push(next)).toMatchObject({ status: 'not_claimable' });
      expect(await heartbeat(install.deviceId)).toEqual([]);
      await leavesRowAlone(install, reap);
      expect(await command(next)).toMatchObject({ status: 'failed', result: { status: 'timeout', timedOutBy: 'server' } });
      expect((await result(install.resultId)).status).toBe('completed');
    });

    runDb(`success of attempt 1 and a cancel of command 2, the cancel first (${transport})`, async () => {
      const { install, next } = await firstGivenUpSecondQueued();
      const cancelling = await holdOpen(() => cancelCommands([next]));
      const [running] = await startUntilItWaits(() => answer(transport, install, SUCCESS));
      await cancelling.release();
      await running;
      expect(await command(next)).toMatchObject({ status: 'cancelled', result: CANCEL });
      expect(await result(install.resultId)).toMatchObject({ status: 'completed', output: 'installed', errorMessage: null });
    });
  }

  runDb('success of attempt 1 and a cancel of command 2, the success first', async () => {
    const { install, next } = await firstGivenUpSecondQueued();
    const release = await answerHeldOpen(install, SUCCESS);
    const [cancelling] = await startUntilItWaits(() => cancel(next));
    await release();
    expect(await cancelling).toEqual([]);
    expect(await command(next)).toMatchObject({ status: 'cancelled', result: { reason: 'earlier_attempt_succeeded' } });
    expect((await result(install.resultId)).status).toBe('completed');
  });

  runDb('success of attempt 1 and claim of command 2, the success first: nothing is handed over', async () => {
    const { install, next } = await firstGivenUpSecondQueued();
    const release = await answerHeldOpen(install, SUCCESS);
    expect(await endsWithoutWaiting(() => push(next))).toMatchObject({ status: 'not_claimable' });
    expect(await endsWithoutWaiting(() => heartbeat(install.deviceId))).toEqual([]);
    await release();
    expect(await push(next)).toMatchObject({ status: 'not_claimable' });
    expect(await command(next)).toMatchObject({ status: 'cancelled', executedAt: null });
    expect((await result(install.resultId)).status).toBe('completed');
  });

  runDb('a new agent and an answer of the old one, the answer first', async () => {
    const install = await installOf('handed_over');
    // The answer stops before its command, with the row in its hands.
    const paths = await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`${commandOf(install.commandId)} FOR UPDATE`);
      const [answering] = await startUntilItWaits(() => answer('websocket', install, SUCCESS));
      const pid = await onlyWaiterFor(await backendPid(tx));
      const boundary = newAgent(install.deviceId);
      started.push(boundary);
      boundary.catch(() => undefined);
      await onlyWaiterFor(pid);
      return { answering, boundary };
    });
    await paths.answering;
    expect(await paths.boundary).toEqual({ device_commands: 0 });
    expect((await result(install.resultId)).status).toBe('completed');
  });

  runDb('a new agent and an answer of the old one, the new agent first', async () => {
    const install = await installOf('handed_over');
    const boundary = await holdOpen(() => newAgent(install.deviceId));
    const [answering] = await startUntilItWaits(() => answer('websocket', install, SUCCESS));
    await boundary.release();
    await answering;
    expect(await result(install.resultId)).toMatchObject({ status: 'failed', errorMessage: AGENT_INSTALLED_AGAIN });
  });
});
