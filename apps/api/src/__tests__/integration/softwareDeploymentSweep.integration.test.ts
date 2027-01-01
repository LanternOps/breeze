/**
 * Every wait of a `policy_window` row ends: what the reaper does with a row
 * whose command was handed over and never answered, whose command has ended or
 * is gone, and that is still open a day after its 35 days. The first part holds
 * what the other schedules do.
 *
 * Real Postgres and Redis, real connections, no guessed sleeps. Time passes by
 * moving every stored time back, because the database's own clock decides.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts --maxWorkers 1 \
 *     src/__tests__/integration/softwareDeploymentSweep.integration.test.ts
 */
import './setup';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stops = vi.hoisted(() => ({
  /** Commands and rows whose automation actions were settled. */
  settled: [] as Array<string | undefined>,
  /** Every return of these rows fails in the database, after the write. */
  failReturnOf: new Set<string>(),
  /** With the row written and every lock still held. */
  afterRowIsWritten: undefined as (() => Promise<void>) | undefined,
  /** An answer writes no row, as if its processing had stopped there. */
  answersWriteNoRow: false,
  /** Once, after a path chose a row and before it locks it without waiting. */
  beforeRowIsTaken: undefined as (() => Promise<void>) | undefined,
  /** Each time after a path tried to lock a row without waiting: its id, or undefined when the row was busy or had ended. */
  afterRowIsTried: undefined as ((id: string | undefined) => Promise<void>) | undefined,
}));
vi.mock('../../services/softwareInstallRowLock', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/softwareInstallRowLock')>();
  return {
    ...actual,
    lockInstallRowsWhere: async (...args: Parameters<typeof actual.lockInstallRowsWhere>) => {
      const before = args[2]?.skipLocked ? stops.beforeRowIsTaken : undefined;
      if (before) {
        stops.beforeRowIsTaken = undefined;
        // On connections of its own, as another process would.
        await runOutsideDbContext(before);
      }
      const rows = await actual.lockInstallRowsWhere(...args);
      const after = args[2]?.skipLocked ? stops.afterRowIsTried : undefined;
      if (after) await runOutsideDbContext(() => after(rows[0]?.id));
      return rows;
    },
  };
});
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
      if (stops.answersWriteNoRow) return;
      await actual.reconcileSoftwareInstallResult(...args);
      await stops.afterRowIsWritten?.();
    },
  };
});
vi.mock('../../services/softwareDeploymentWaiting', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/softwareDeploymentWaiting')>();
  return {
    ...actual,
    returnRowToWaiting: async (...args: Parameters<typeof actual.returnRowToWaiting>) => {
      const answer = await actual.returnRowToWaiting(...args);
      if (stops.failReturnOf.has(args[1].row.id)) await (args[0] as typeof db).execute(sql`SELECT 1/0`);
      return answer;
    },
  };
});

import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { deploymentResults, deviceCommands, softwareDeployments } from '../../db/schema';
import { DEVICE_DID_NOT_ANSWER, OUTCOME_UNKNOWN, ANSWER_NOT_PROCESSED, CANCELLED_TOO_LATE, rowsToSweep, sweepPolicyWindowRows } from '../../jobs/policyWindowRowSweep';
import { REAPER_DOMAINS, runStaleCommandReaperCycle } from '../../jobs/staleCommandReaper';
import { createAgentWsHandlers } from '../../routes/agentWs';
import { commandsRoutes } from '../../routes/agents/commands';
import { cancelDeviceCommands } from '../../services/commandCancelPropagation';
import { claimPendingCommandForDelivery, releaseClaimedCommandDelivery } from '../../services/commandDispatch';
import { metricsRegistry } from '../../services/metricsRegistry';
import { AGENT_INSTALLED_AGAIN, NOT_STARTED_IN_ITS_WINDOWS, cancelledAfterSending } from '../../services/softwareDeploymentWaiting';
import { deviceAgentId } from './db-utils';
import { commandOf, endOpenPaths, endsWhileHeld, endsWithoutWaiting, holdOpen, isHeld, rowOf, started, startUntilItWaits } from './helpers/heldLocks';
import {
  createPolicyWindowDeployment, seedWindowOrganizations, type PolicyWindowRow, type PolicyWindowRowState, type WindowOrganization,
} from './policyWindowDeployment.fixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Longer than the install timeout of a row, shorter than the one of its command. */
const TIMEOUT = 80 * MINUTE;

let partnerId: string;
let org: WindowOrganization;

beforeEach(async () => {
  if (!process.env.DATABASE_URL) return;
  ({ partnerId, first: org } = await seedWindowOrganizations());
  stops.settled = [];
});
afterEach(async () => {
  stops.failReturnOf.clear();
  stops.afterRowIsWritten = undefined;
  stops.answersWriteNoRow = false;
  stops.beforeRowIsTaken = undefined;
  stops.afterRowIsTried = undefined;
  await endOpenPaths();
});

// ── Rows, commands and time ─────────────────────────────────────────────────

type Install = PolicyWindowRow & { commandId: string; deploymentId: string };
type Schedule = 'policy_window' | 'scheduled';

const command = async (id: string) => (await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, id)))[0]!;
const result = async (id: string) => (await getTestDb().select().from(deploymentResults).where(eq(deploymentResults.id, id)))[0]!;
const setCommand = (id: string, set: Partial<typeof deviceCommands.$inferInsert>) =>
  getTestDb().update(deviceCommands).set(set).where(eq(deviceCommands.id, id));
const setRow = (id: string, set: Partial<typeof deploymentResults.$inferInsert>) =>
  getTestDb().update(deploymentResults).set(set).where(eq(deploymentResults.id, id));
const dropCommand = (id: string) => getTestDb().delete(deviceCommands).where(eq(deviceCommands.id, id));

async function installs(states: PolicyWindowRowState[], schedule: Schedule = 'policy_window', owner = org): Promise<Install[]> {
  const { deploymentId, rows } = await createPolicyWindowDeployment({ org: owner, rows: states });
  if (schedule !== 'policy_window') {
    await getTestDb().update(softwareDeployments).set({ scheduleType: schedule }).where(eq(softwareDeployments.id, deploymentId));
    await getTestDb().update(deploymentResults)
      .set({ windowNextCheckAt: null, windowOpensAt: null, windowClosesAt: null, windowWaitUntil: null, dispatchedAt: null })
      .where(eq(deploymentResults.deploymentId, deploymentId));
  }
  return rows.map((row) => ({ ...row, commandId: row.commandId!, deploymentId }));
}
const installOf = async (state: PolicyWindowRowState, schedule?: Schedule) => (await installs([state], schedule))[0]!;

/** `ms` go by for every row, command and deployment. */
async function pass(ms: number): Promise<void> {
  const by = sql`make_interval(secs => ${ms / 1000})`;
  await getTestDb().execute(sql`
    UPDATE deployment_results SET started_at = started_at - ${by}, completed_at = completed_at - ${by},
      window_next_check_at = window_next_check_at - ${by}, window_opens_at = window_opens_at - ${by},
      window_closes_at = window_closes_at - ${by}, window_wait_until = window_wait_until - ${by},
      dispatched_at = dispatched_at - ${by}, cancel_requested_at = cancel_requested_at - ${by}`);
  await getTestDb().execute(sql`
    UPDATE device_commands SET created_at = created_at - ${by}, executed_at = executed_at - ${by},
      completed_at = completed_at - ${by}, deliver_by = deliver_by - ${by}`);
  await getTestDb().execute(sql`UPDATE software_deployments SET created_at = created_at - ${by}, dispatched_at = dispatched_at - ${by}`);
}

const SWEEP = 'policyWindowRows';
const domain = (name: string) => {
  const found = (REAPER_DOMAINS as readonly (readonly [string, () => Promise<number>])[]).find(([each]) => each === name);
  if (!found) throw new Error(`no reaper domain ${name}`);
  // The sweep opens its own transactions, as the reaper's cycle lets it.
  return () => (name === SWEEP ? found[1]() : withSystemDbAccessContext(found[1]));
};
/** The domains that write a deployment result, in the order of the reaper. What each one counted. */
async function reapRows(): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const [name] of REAPER_DOMAINS as readonly (readonly [string, unknown])[]) {
    if (['softwareInstallCommands', 'softwareDeploymentResults', SWEEP].includes(name)) counts[name] = await domain(name)();
  }
  return counts;
}

const NO_ANSWER = 'Server-side timeout: no response from agent';

// ── Today: the other schedules ──────────────────────────────────────────────

describe('another schedule ends as it always did', () => {
  runDb('handed over and silent: the timeout counts from the handover', async () => {
    const [silent, fresh] = await installs(['handed_over', 'handed_over'], 'scheduled') as [Install, Install];
    await pass(TIMEOUT);
    await setCommand(fresh.commandId, { executedAt: new Date(Date.now() - 60 * MINUTE) });
    expect(await reapRows()).toMatchObject({ softwareInstallCommands: 0, softwareDeploymentResults: 1 });
    expect(await result(silent.resultId)).toMatchObject({ status: 'failed', retryCount: 0, errorMessage: NO_ANSWER });
    expect(stops.settled).toEqual([silent.resultId]);
    expect((await command(silent.commandId)).status).toBe('sent');
    expect((await result(fresh.resultId)).status).toBe('pending');
  });

  runDb('without a handover time: from the first start of the deployment', async () => {
    const install = await installOf('handed_over', 'scheduled');
    await setCommand(install.commandId, { executedAt: null });
    expect(await reapRows()).toMatchObject({ softwareDeploymentResults: 0 });
    await pass(TIMEOUT);
    expect(await reapRows()).toMatchObject({ softwareDeploymentResults: 1 });
    expect(await result(install.resultId)).toMatchObject({ status: 'failed', errorMessage: NO_ANSWER });
  });

  runDb('an answer without a row update, a missing command and no command end after the timeout, each with its text', async () => {
    const [answered, missing, none] = await installs(['handed_over', 'handed_over', 'handed_over'], 'scheduled') as [Install, Install, Install];
    await setCommand(answered.commandId, { status: 'completed', completedAt: new Date(), result: { status: 'completed', exitCode: 0 } });
    await dropCommand(missing.commandId);
    await setRow(none.resultId, { deviceCommandId: null });
    expect(await reapRows()).toMatchObject({ softwareDeploymentResults: 0 });
    await pass(TIMEOUT);
    expect(await reapRows()).toMatchObject({ softwareDeploymentResults: 3 });
    expect(await result(answered.resultId)).toMatchObject({ status: 'failed', errorMessage: NO_ANSWER });
    expect(await result(missing.resultId)).toMatchObject({ status: 'failed', errorMessage: 'Command row missing — install outcome unknown' });
    expect(await result(none.resultId)).toMatchObject({ status: 'failed', errorMessage: NO_ANSWER });
    expect([...stops.settled].sort()).toEqual([answered.resultId, missing.resultId, none.resultId].sort());
  });

  runDb('a command that failed or was cancelled leaves its row open, for ever', async () => {
    const [failed, cancelled] = await installs(['handed_over', 'queued'], 'scheduled') as [Install, Install];
    await setCommand(failed.commandId, { status: 'failed', completedAt: new Date(), result: { status: 'failed', exitCode: 1 } });
    await setCommand(cancelled.commandId, { status: 'cancelled', completedAt: new Date(), result: { status: 'cancelled' } });
    await pass(37 * DAY);
    const counts = await reapRows();
    expect(Object.values(counts).every((count) => count === 0)).toBe(true);
    for (const install of [failed, cancelled]) expect((await result(install.resultId)).status).toBe('pending');
  });

  runDb('a deployment that has not started is never touched', async () => {
    const install = await installOf('waiting', 'scheduled');
    await pass(37 * DAY);
    await reapRows();
    expect(await result(install.resultId)).toMatchObject({ status: 'pending', completedAt: null });
  });
});

// ── The paths beside the sweep ──────────────────────────────────────────────

const sweep = () => sweepPolicyWindowRows();
const TRANSPORTS = ['websocket', 'rest'] as const;
type Frame = { status: 'completed' | 'failed'; exitCode?: number; stdout?: string; error?: string; errorCode?: string; durationMs?: number };
const SUCCESS: Frame = { status: 'completed', exitCode: 0, stdout: 'installed' };
const FAILURE: Frame = { status: 'failed', exitCode: 1603, error: 'installer failed' };
const WINDOW_PASSED: Frame = { status: 'failed', error: 'the window is over', errorCode: 'window_passed' };

const noSocket = { send: () => {} } as never;
async function answer(install: { deviceId: string; commandId: string }, frame: Frame, transport: (typeof TRANSPORTS)[number] = 'websocket'): Promise<void> {
  const agentId = await deviceAgentId(install.deviceId);
  const identity = { agentId, siteId: org.siteIds[0], installIncarnation: 1, deviceId: install.deviceId, orgId: org.orgId, partnerId };
  if (transport === 'websocket') {
    const handlers = createAgentWsHandlers(agentId, identity);
    await handlers.onOpen({}, noSocket);
    try {
      await handlers.onMessage({ data: JSON.stringify({ type: 'command_result', commandId: install.commandId, ...frame }) } as MessageEvent, noSocket);
    } finally {
      await handlers.onClose({}, noSocket);
    }
    return;
  }
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('agent' as never, { ...identity, role: 'agent' } as never);
    await withDbAccessContext({
      scope: 'organization', orgId: org.orgId, accessibleOrgIds: [org.orgId], accessiblePartnerIds: [], currentPartnerId: null,
    }, next);
  });
  app.route('/agents', commandsRoutes);
  const res = await app.request(`/agents/${agentId}/commands/${install.commandId}/result`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ commandId: install.commandId, ...frame }),
  });
  expect(res.status).toBe(200);
}
/** The answer closes its command, and its row is not written. */
async function answerWithoutRow(install: Install, frame: Frame, transport?: (typeof TRANSPORTS)[number]): Promise<void> {
  stops.answersWriteNoRow = true;
  await answer(install, frame, transport);
  stops.answersWriteNoRow = false;
  expect((await command(install.commandId)).completedAt).not.toBeNull();
  expect((await result(install.resultId)).status).toBe('pending');
}
const push = (id: string) => withSystemDbAccessContext(() => claimPendingCommandForDelivery(id));
const CANCEL = { status: 'cancelled', reason: 'cancelled_by_user', cancelledBy: 'a person' };
const cancelCommand = (id: string) => cancelDeviceCommands({
  where: and(eq(deviceCommands.id, id), inArray(deviceCommands.status, ['pending', 'sent']))!, result: CANCEL, executor: db,
});
/** Nobody took the install in time. The reaper closes the command, and the return of the row fails. */
async function closedWithoutReturn(...rows: Install[]): Promise<void> {
  for (const { resultId, commandId } of rows) {
    stops.failReturnOf.add(resultId);
    await setCommand(commandId, { deliverBy: new Date(Date.now() - MINUTE) });
  }
  expect(await domain('softwareInstallCommands')()).toBe(rows.length);
  for (const { resultId, commandId } of rows) {
    expect((await command(commandId)).status).toBe('failed');
    expect(await result(resultId)).toMatchObject({ status: 'pending', retryCount: 0, windowNextCheckAt: null });
  }
}
async function expectWaitsAgain(install: Install): Promise<void> {
  const row = await result(install.resultId);
  expect(row).toMatchObject({ status: 'pending', retryCount: 1, completedAt: null, errorMessage: null });
  expect(Math.abs(row.windowNextCheckAt!.getTime() - Date.now())).toBeLessThan(MINUTE);
}
async function expectEnds(install: Install, status: 'failed' | 'cancelled' | 'completed', errorMessage: unknown): Promise<void> {
  expect(await result(install.resultId)).toMatchObject({ status, retryCount: 0, windowNextCheckAt: null, errorMessage });
  expect((await result(install.resultId)).completedAt).not.toBeNull();
}
/** No pass of the reaper changes the row. */
async function expectStays(install: Install): Promise<void> {
  const before = await result(install.resultId);
  await reapRows();
  await reapRows();
  expect(await result(install.resultId)).toEqual(before);
}
const SERVER_TIMEOUT = { status: 'timeout', error: 'no answer', timedOutBy: 'server' };
const close = (install: Install, status: string, stored: Record<string, unknown> | null, more: Partial<typeof deviceCommands.$inferInsert> = {}) =>
  setCommand(install.commandId, { status, completedAt: new Date(), result: stored, ...more });

// ── The rows' timeout ───────────────────────────────────────────────────────

describe('the timeout of a device that got the install', () => {
  const startedLongAgo = (install: Install) => getTestDb().update(softwareDeployments)
    .set({ dispatchedAt: new Date(Date.now() - 21 * DAY) }).where(eq(softwareDeployments.id, install.deploymentId));

  runDb('a deployment that started 3 weeks ago does not end its waiting devices', async () => {
    const [waiting] = await installs(['waiting', 'completed']) as [Install, Install];
    await startedLongAgo(waiting);
    await expectStays(waiting);
  });

  runDb('a device that started now is not measured by the first start of the deployment', async () => {
    const [handedOver, missing, none] = await installs(['handed_over', 'handed_over', 'handed_over']) as [Install, Install, Install];
    await startedLongAgo(handedOver);
    await setCommand(handedOver.commandId, { executedAt: null });
    await dropCommand(missing.commandId);
    await setRow(none.resultId, { deviceCommandId: null });
    for (const install of [handedOver, missing, none]) await expectStays(install);
  });

  runDb('the clock is the handover, else the start of the device, else the one of the deployment', async () => {
    const [byHandover, byRow, byDeployment] = await installs(['handed_over', 'handed_over', 'handed_over']) as [Install, Install, Install];
    const long = new Date(Date.now() - TIMEOUT);
    await setCommand(byHandover.commandId, { executedAt: long });
    await setCommand(byRow.commandId, { executedAt: null });
    await setRow(byRow.resultId, { dispatchedAt: long });
    await setCommand(byDeployment.commandId, { executedAt: null });
    await setRow(byDeployment.resultId, { dispatchedAt: null });
    await reapRows();
    await expectEnds(byHandover, 'failed', DEVICE_DID_NOT_ANSWER);
    await expectEnds(byRow, 'failed', DEVICE_DID_NOT_ANSWER);
    await expectStays(byDeployment);
    await startedLongAgo(byDeployment);
    await reapRows();
    await expectEnds(byDeployment, 'failed', DEVICE_DID_NOT_ANSWER);
    expect(stops.settled).toEqual([]);
  });

  runDb('a send that fails after the timeout is not tried again: the row has ended', async () => {
    const install = await installOf('queued');
    const claim = await push(install.commandId);
    if (claim.status !== 'claimed') throw new Error(claim.status);
    await setRow(install.resultId, { dispatchedAt: new Date(Date.now() - TIMEOUT) });
    const handedOver = new Date(Date.now() - TIMEOUT);
    await setCommand(install.commandId, { executedAt: handedOver });
    await reapRows();
    await expectEnds(install, 'failed', DEVICE_DID_NOT_ANSWER);
    expect((await command(install.commandId)).status).toBe('sent');
    await withSystemDbAccessContext(() => releaseClaimedCommandDelivery(install.commandId, handedOver, 'later', { sentOnce: true }));
    // Closed at once, not put back: no row waits for it any more.
    expect(await command(install.commandId)).toMatchObject({ status: 'failed', result: { reason: 'attempt_ended' } });
    expect(await push(install.commandId)).toMatchObject({ status: 'not_claimable' });
  });

  runDb('a success that comes after the timeout still completes the row', async () => {
    const install = await installOf('handed_over');
    await pass(TIMEOUT);
    await reapRows();
    await expectEnds(install, 'failed', DEVICE_DID_NOT_ANSWER);
    await answer(install, SUCCESS);
    expect(await result(install.resultId)).toMatchObject({ status: 'completed', errorMessage: null });
  });

  runDb('the clock of this process does not count', async () => {
    const [handedOver, waiting] = await installs(['handed_over', 'waiting']) as [Install, Install];
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 40 * DAY });
    try {
      expect(await sweep()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    for (const install of [handedOver, waiting]) expect((await result(install.resultId)).status).toBe('pending');
  });
});

// ── What the sweep finds ────────────────────────────────────────────────────

describe('a row whose command has ended or is gone', () => {
  for (const [name, notes] of [['nobody took it', null], ['its delivery was deferred', { deliveryDeferred: 'busy' }]] as const) {
    runDb(`the command was never handed over (${name}): the row waits again`, async () => {
      const install = await installOf('queued');
      await setCommand(install.commandId, { result: notes });
      await closedWithoutReturn(install);
      stops.failReturnOf.clear();
      expect(await reapRows()).toMatchObject({ [SWEEP]: 1 });
      await expectWaitsAgain(install);
      expect(await reapRows()).toMatchObject({ [SWEEP]: 0 });
    });
  }

  runDb('the command was never handed over: cancelled when a cancel was asked for, ended when the 35 days are over', async () => {
    const [cancelled, over] = await installs(['queued', 'queued']) as [Install, Install];
    await closedWithoutReturn(cancelled, over);
    stops.failReturnOf.clear();
    await setRow(cancelled.resultId, { cancelRequestedAt: new Date() });
    await setRow(over.resultId, { windowWaitUntil: new Date(Date.now() - MINUTE) });
    await reapRows();
    await expectEnds(cancelled, 'cancelled', null);
    await expectEnds(over, 'failed', NOT_STARTED_IN_ITS_WINDOWS);
  });

  runDb('the command was sent once and given back: the device may have it, so the row does not wait again', async () => {
    const [unknown, cancelled] = await installs(['sent_once', 'sent_once']) as [Install, Install];
    await closedWithoutReturn(unknown, cancelled);
    stops.failReturnOf.clear();
    await setRow(cancelled.resultId, { cancelRequestedAt: new Date() });
    await reapRows();
    await expectEnds(unknown, 'failed', OUTCOME_UNKNOWN);
    await expectEnds(cancelled, 'cancelled', null);
    await answer(unknown, SUCCESS);
    expect((await result(unknown.resultId)).status).toBe('completed');
  });

  runDb('refused or cancelled: the row ends with that reason, or as cancelled', async () => {
    const [refused, cancelled, revoked, afterSending] = await installs(['queued', 'queued', 'queued', 'sent_once']) as [Install, Install, Install, Install];
    await close(refused, 'failed', { ...SERVER_TIMEOUT, reason: 'delivery_refused', clock: 'delivery', error: 'Command was not delivered: no licence' });
    await close(cancelled, 'cancelled', CANCEL);
    await close(revoked, 'cancelled', { status: 'cancelled', reason: 'requester_inactive', cancelledBy: 'claim_eligibility' });
    await close(afterSending, 'failed', { ...SERVER_TIMEOUT, ...CANCEL, status: 'timeout' });
    await reapRows();
    await expectEnds(refused, 'failed', 'Command was not delivered: no licence');
    await expectEnds(cancelled, 'cancelled', 'Cancelled before the device received it');
    await expectEnds(revoked, 'cancelled', expect.stringContaining('(requester_inactive)'));
    await expectEnds(afterSending, 'cancelled', cancelledAfterSending());
  });

  runDb('a command that was cancelled when the device had it: nobody can know, so the row does not read as cancelled', async () => {
    const [handedOver, oldAgent] = await installs(['handed_over', 'queued']) as [Install, Install];
    await close(handedOver, 'cancelled', CANCEL);
    await close(oldAgent, 'cancelled', { status: 'cancelled', reason: 'superseded_by_reattach' });
    await reapRows();
    await expectEnds(handedOver, 'failed', OUTCOME_UNKNOWN);
    await expectEnds(oldAgent, 'failed', AGENT_INSTALLED_AGAIN);
  });

  runDb('a command that the server gave up after the handover: the row fails with its text', async () => {
    const [timedOut, marked] = await installs(['handed_over', 'handed_over']) as [Install, Install];
    await close(timedOut, 'failed', SERVER_TIMEOUT);
    await close(marked, 'failed', { ...SERVER_TIMEOUT, reason: 'operator_marked_failed', error: 'Marked failed by an operator' });
    await reapRows();
    await expectEnds(timedOut, 'failed', 'no answer');
    await expectEnds(marked, 'failed', 'Marked failed by an operator');
  });

  runDb('an end that says nothing that is known: outcome unknown, never a new wait', async () => {
    const rows = await installs(['queued', 'queued', 'queued', 'queued']);
    await close(rows[0]!, 'failed', {});
    await close(rows[1]!, 'failed', SERVER_TIMEOUT);
    await close(rows[2]!, 'failed', { ...SERVER_TIMEOUT, clock: 'delivery', reason: 'a_later_reason' });
    await close(rows[3]!, 'failed', { ...SERVER_TIMEOUT, clock: 'delivery', reason: 'not_delivered_before_deadline' }, { executedAt: new Date() });
    await reapRows();
    for (const row of rows) await expectEnds(row, 'failed', OUTCOME_UNKNOWN);
  });

  runDb('an end with nothing stored: no answer, as soon as the timeout is over', async () => {
    const install = await installOf('handed_over');
    await close(install, 'completed', null);
    const chosen = async () => Array.from(await withSystemDbAccessContext(() => db.execute<{ id: string }>(rowsToSweep(null, 10))), ({ id }) => id);
    // Not even read, so it does not use up a run.
    expect(await chosen()).toEqual([]);
    await expectStays(install);
    await pass(TIMEOUT);
    expect(await chosen()).toEqual([install.resultId]);
    await reapRows();
    await expectEnds(install, 'failed', DEVICE_DID_NOT_ANSWER);
  });

  const parked = (install: Install) => close(install, 'failed', {
    status: 'result_processing_failed', agentStatus: 'completed', processingFailedAt: new Date().toISOString(), error: 'not recorded', exitCode: 0,
  });
  runDb('an answer that could not be processed: one timeout long the row waits for it, then it fails', async () => {
    const [silent, again] = await installs(['handed_over', 'handed_over']) as [Install, Install];
    await pass(70 * MINUTE);
    await parked(silent);
    await parked(again);
    await pass(70 * MINUTE);
    await expectStays(silent);
    await answer(again, SUCCESS);
    expect((await result(again.resultId)).status).toBe('completed');
    await pass(10 * MINUTE);
    await reapRows();
    await expectEnds(silent, 'failed', ANSWER_NOT_PROCESSED);
    await answer(silent, SUCCESS);
    expect((await result(silent.resultId)).status).toBe('completed');
  });

  for (const transport of TRANSPORTS) {
    runDb(`an answer without a row update: the row takes it (${transport})`, async () => {
      const [good, bad, exit] = await installs(['handed_over', 'handed_over', 'handed_over']) as [Install, Install, Install];
      await answerWithoutRow(good, SUCCESS, transport);
      await answerWithoutRow(bad, FAILURE, transport);
      await answerWithoutRow(exit, { status: 'completed', exitCode: 5 }, transport);
      expect(await reapRows()).toMatchObject({ [SWEEP]: 3 });
      expect(await result(good.resultId)).toMatchObject({ status: 'completed', exitCode: 0, output: 'installed', errorMessage: null });
      expect(await result(bad.resultId)).toMatchObject({ status: 'failed', exitCode: 1603, errorMessage: 'installer failed' });
      expect(await result(exit.resultId)).toMatchObject({ status: 'failed', exitCode: 5 });
      expect(stops.settled).not.toContain(good.resultId);
    });

    runDb(`an answer without a row update ends the row at the time of the answer (${transport})`, async () => {
      const [install, givenBack] = await installs(['handed_over', 'sent_once']) as [Install, Install];
      // The send of the second one was reported as failed, and the device has it all the same.
      for (const each of [install, givenBack]) await answerWithoutRow(each, { ...FAILURE, durationMs: MINUTE }, transport);
      await pass(HOUR);
      await reapRows();
      for (const each of [install, givenBack]) {
        const answeredAt = (await command(each.commandId)).completedAt!.getTime();
        const row = await result(each.resultId);
        expect(row.completedAt!.getTime()).toBe(answeredAt);
        expect(row.startedAt!.getTime()).toBeLessThanOrEqual(answeredAt);
      }
    });

    runDb(`a stored window_passed says that the device changed nothing: the row waits again (${transport})`, async () => {
      const [passed, withoutCode] = await installs(['handed_over', 'handed_over']) as [Install, Install];
      await answerWithoutRow(passed, WINDOW_PASSED, transport);
      await answerWithoutRow(withoutCode, { ...WINDOW_PASSED, errorCode: undefined }, transport);
      await reapRows();
      await expectWaitsAgain(passed);
      await expectEnds(withoutCode, 'failed', 'the window is over');
    });
  }

  for (const days of [-40, 40]) {
    runDb(`a stored window_passed is measured by the clock of the database, not by this process (${days} days)`, async () => {
      const [passed, over] = await installs(['handed_over', 'handed_over']) as [Install, Install];
      for (const install of [passed, over]) await answerWithoutRow(install, WINDOW_PASSED);
      await setRow(over.resultId, { windowWaitUntil: new Date(Date.now() - MINUTE) });
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + days * DAY });
      try {
        expect(await sweep()).toBe(2);
      } finally {
        vi.useRealTimers();
      }
      await expectWaitsAgain(passed);
      await expectEnds(over, 'failed', NOT_STARTED_IN_ITS_WINDOWS);
    });
  }

  runDb('the command is missing: the row fails after the timeout', async () => {
    const [deleted, none] = await installs(['handed_over', 'queued']) as [Install, Install];
    await dropCommand(deleted.commandId);
    await setRow(none.resultId, { deviceCommandId: null });
    for (const install of [deleted, none]) await expectStays(install);
    await pass(TIMEOUT);
    await reapRows();
    for (const install of [deleted, none]) await expectEnds(install, 'failed', OUTCOME_UNKNOWN);
  });

  runDb('the row names the command of an earlier attempt that did not succeed: that one says nothing about this attempt', async () => {
    const rows = await installs(['queued', 'queued', 'queued', 'queued', 'queued']) as [Install, Install, Install, Install, Install];
    const [open, failed, exit, passed, unprocessed] = rows;
    await close(failed, 'failed', { status: 'failed', exitCode: 1603 });
    await close(exit, 'completed', { status: 'completed', exitCode: 5 });
    await close(passed, 'failed', { status: 'failed', errorCode: 'window_passed' });
    await close(unprocessed, 'failed', { status: 'result_processing_failed', agentStatus: 'completed', exitCode: 0 });
    for (const install of rows) await setRow(install.resultId, { retryCount: 1 });
    for (const install of rows) await expectStays(install);
    for (const install of rows) await setRow(install.resultId, { dispatchedAt: new Date(Date.now() - TIMEOUT) });
    await reapRows();
    for (const install of rows) expect(await result(install.resultId)).toMatchObject({ status: 'failed', retryCount: 1, errorMessage: OUTCOME_UNKNOWN });
    expect((await command(open.commandId)).status).toBe('cancelled');
  });

  runDb('a success of an earlier attempt without an exit code, and one whose command names no attempt', async () => {
    const rows = await installs(['handed_over', 'handed_over']) as [Install, Install];
    await close(rows[0], 'completed', { status: 'completed' });
    await close(rows[1], 'completed', { status: 'completed', exitCode: null }, { payload: { deploymentId: rows[1].deploymentId } });
    for (const install of rows) await setRow(install.resultId, { retryCount: 1 });
    await reapRows();
    for (const install of rows) expect(await result(install.resultId)).toMatchObject({ status: 'completed', retryCount: 1 });
  });

  for (const transport of TRANSPORTS) {
    runDb(`the row names the command of an earlier attempt that succeeded: the software is there, so the row is completed (${transport})`, async () => {
      const [started, waiting, later] = await installs(['handed_over', 'handed_over', 'handed_over']) as [Install, Install, Install];
      for (const install of [started, waiting, later]) await answerWithoutRow(install, SUCCESS, transport);
      await setRow(started.resultId, { retryCount: 2 });
      // Without this it would be installed a second time in its next window.
      await setRow(waiting.resultId, { retryCount: 1, windowNextCheckAt: new Date(Date.now() + HOUR) });
      // Not an earlier attempt: a command that is ahead of its row proves nothing.
      await setCommand(later.commandId, { payload: { ...(await command(later.commandId)).payload as object, retryCount: 7 } });
      expect(await reapRows()).toMatchObject({ [SWEEP]: 2 });
      for (const [install, retryCount] of [[started, 2], [waiting, 1]] as const) {
        expect(await result(install.resultId)).toMatchObject({
          status: 'completed', retryCount, exitCode: 0, output: 'installed', errorMessage: null, windowNextCheckAt: null,
          completedAt: (await command(install.commandId)).completedAt,
        });
      }
      expect((await result(later.resultId)).status).toBe('pending');
    });
  }

  runDb('a row whose end fails does not stop the others, and keeps what it had', async () => {
    const rows = (await installs(Array<PolicyWindowRowState>(4).fill('queued'))).sort((a, b) => (a.resultId < b.resultId ? -1 : 1));
    await closedWithoutReturn(...rows);
    const failing = [rows[0]!, rows[2]!];
    stops.failReturnOf = new Set(failing.map(({ resultId }) => resultId));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await sweep()).toBe(2);
    const lines = logged.mock.calls.filter(([line]) => String(line).includes('[PolicyWindowRowSweep]'));
    logged.mockRestore();
    // One line for the run, with the code of the database (division by zero) and never its statement.
    expect(lines).toEqual([[
      `[PolicyWindowRowSweep] Could not end 2 deployment results (22012): ${failing.map(({ resultId }) => resultId).join(', ')}`,
    ]]);
    for (const install of [rows[1]!, rows[3]!]) await expectWaitsAgain(install);
    for (const { resultId } of failing) {
      expect(await result(resultId)).toMatchObject({ status: 'pending', retryCount: 0, windowNextCheckAt: null });
    }
    stops.failReturnOf.clear();
    expect(await sweep()).toBe(2);
    for (const install of failing) await expectWaitsAgain(install);
  });

  runDb('each row ends by its own state, in every organization, and a deployment of another schedule stays as it is', async () => {
    const { second } = await seedWindowOrganizations();
    const mine = await installs(['handed_over', 'waiting']);
    const theirs = await installs(['handed_over', 'waiting'], 'policy_window', second);
    const [other] = await installs(['handed_over'], 'scheduled', second) as [Install];
    await pass(TIMEOUT);
    expect(await sweep()).toBe(2);
    for (const [silent, waiting] of [mine, theirs] as [Install, Install][]) {
      await expectEnds(silent, 'failed', DEVICE_DID_NOT_ANSWER);
      expect(await result(waiting.resultId)).toMatchObject({ status: 'pending', retryCount: 0, completedAt: null });
    }
    expect(await result(other.resultId)).toMatchObject({ status: 'pending', completedAt: null });
    expect((await command(other.commandId)).status).toBe('sent');
  });

  runDb('a run looks at a bounded number of rows, and rows that always fail do not block the ones behind them', async () => {
    const rows = (await installs(Array<PolicyWindowRowState>(5).fill('queued'))).sort((a, b) => (a.resultId < b.resultId ? -1 : 1));
    await closedWithoutReturn(...rows);
    stops.failReturnOf = new Set(rows.slice(0, 3).map(({ resultId }) => resultId));
    const run = () => sweepPolicyWindowRows({ limit: 2 });
    expect([await run(), await run(), await run()]).toEqual([0, 1, 1]);
    for (const install of rows.slice(3)) await expectWaitsAgain(install);
    // The next round starts again at the first one.
    stops.failReturnOf.clear();
    expect([await run(), await run()]).toEqual([2, 1]);
  });
});

/** What the counter of the last limit holds, by state. */
const pastLimitCounts = async (): Promise<Record<string, number>> => {
  const metric = metricsRegistry.getSingleMetric('breeze_policy_window_rows_past_limit_total');
  const { values } = await metric!.get();
  return Object.fromEntries(values.map(({ labels, value }) => [labels.state, value]));
};

// ── The last limit ──────────────────────────────────────────────────────────

describe('a day after the end of the wait', () => {
  const overSince = (ms: number) => ({ windowWaitUntil: new Date(Date.now() - ms) });

  for (const [name, state, label, prepare] of [
    ['it waits', 'waiting', 'waiting', async () => {}],
    ['its command is queued', 'queued', 'queued', async () => {}],
    ['its command was sent once and is queued', 'sent_once', 'queued', async () => {}],
    ['its command was handed over just now', 'handed_over', 'handed_over', async () => {}],
    ['its answer could not be processed just now', 'handed_over', 'ended',
      (install: Install) => close(install, 'failed', { status: 'result_processing_failed', processingFailedAt: new Date().toISOString() })],
    ['its command went missing just now', 'handed_over', 'missing', (install: Install) => dropCommand(install.commandId)],
  ] as const) {
    runDb(`a row ends as unknown: ${name}`, async () => {
      const install = await installOf(state);
      await prepare(install);
      await setRow(install.resultId, overSince(23 * HOUR));
      await expectStays(install);
      await setRow(install.resultId, overSince(25 * HOUR));
      const before = await pastLimitCounts();
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      await reapRows();
      const lines = warned.mock.calls.map((line) => line.join(' ')).filter((line) => line.includes('[PolicyWindowRowSweep]'));
      warned.mockRestore();
      await expectEnds(install, 'failed', OUTCOME_UNKNOWN);
      expect((await pastLimitCounts())[label]).toBe((before[label] ?? 0) + 1);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(`${label}=1`);
      for (const secret of [install.deviceId, org.orgId, install.deploymentId, 'window fixture']) expect(lines[0]).not.toContain(secret);
    });
  }

  runDb('a queued command is closed first, one that was sent once so that a late success still counts', async () => {
    const [queued, sentOnce] = await installs(['queued', 'sent_once']) as [Install, Install];
    for (const install of [queued, sentOnce]) await setRow(install.resultId, overSince(25 * HOUR));
    await reapRows();
    expect(await command(queued.commandId)).toMatchObject({ status: 'cancelled', result: { status: 'cancelled' } });
    expect(await command(sentOnce.commandId)).toMatchObject({ status: 'failed', result: { status: 'timeout', timedOutBy: 'server' } });
    for (const install of [queued, sentOnce]) expect(await push(install.commandId)).toMatchObject({ status: 'not_claimable' });
    await answer(sentOnce, SUCCESS);
    expect((await result(sentOnce.resultId)).status).toBe('completed');
  });

  runDb('a row whose own end always fails is ended too', async () => {
    const install = await installOf('queued');
    await closedWithoutReturn(install);
    await setRow(install.resultId, overSince(25 * HOUR));
    await reapRows();
    await expectEnds(install, 'failed', OUTCOME_UNKNOWN);
  });

  runDb('a row that was busy is left, also when its command is answered a moment later: the next run takes the answer', async () => {
    const install = await installOf('handed_over');
    await setRow(install.resultId, overSince(25 * HOUR));
    const busy = await holdOpen(() => db.execute(sql`${rowOf(install.resultId)} FOR UPDATE`));
    const tries: Array<string | undefined> = [];
    stops.afterRowIsTried = async (id) => {
      tries.push(id);
      if (tries.length > 1) return;
      await busy.release();
      await answerWithoutRow(install, SUCCESS);
    };
    expect(await sweep()).toBe(0);
    expect(tries).toEqual([undefined]);
    expect((await result(install.resultId)).status).toBe('pending');
    stops.afterRowIsTried = undefined;
    expect(await sweep()).toBe(1);
    await expectEnds(install, 'completed', null);
  });

  runDb('both rules are decided under one lock', async () => {
    const install = await installOf('handed_over');
    await setRow(install.resultId, overSince(25 * HOUR));
    const tries: Array<string | undefined> = [];
    stops.afterRowIsTried = async (id) => { tries.push(id); };
    expect(await sweep()).toBe(1);
    expect(tries).toEqual([install.resultId]);
    await expectEnds(install, 'failed', OUTCOME_UNKNOWN);
  });

  runDb('its own rule failed and the command was answered before the second try: the next run takes the answer', async () => {
    const install = await installOf('sent_once');
    await setRow(install.resultId, { cancelRequestedAt: new Date() });
    await closedWithoutReturn(install);
    await setRow(install.resultId, overSince(25 * HOUR));
    const tries: Array<string | undefined> = [];
    stops.afterRowIsTried = async (id) => {
      tries.push(id);
      if (tries.length === 1) stops.beforeRowIsTaken = () => answerWithoutRow(install, SUCCESS);
    };
    expect(await sweep()).toBe(0);
    expect(tries).toEqual([install.resultId, install.resultId]);
    expect((await result(install.resultId)).status).toBe('pending');
    stops.afterRowIsTried = undefined;
    expect(await sweep()).toBe(1);
    await expectEnds(install, 'completed', null);
  });
});

// ── A cancel that came too late ─────────────────────────────────────────────

describe('a cancel that came too late', () => {
  for (const [name, elapsed] of [['the timeout of the row', TIMEOUT], ['the timeout of the command', 3 * HOUR]] as const) {
    runDb(`no answer until ${name}`, async () => {
      const install = await installOf('handed_over');
      await setRow(install.resultId, { cancelRequestedAt: new Date() });
      await pass(elapsed);
      await reapRows();
      await expectEnds(install, 'failed', CANCELLED_TOO_LATE);
    });
  }

  runDb('the command was given up and its row was not written', async () => {
    const install = await installOf('handed_over');
    await setRow(install.resultId, { cancelRequestedAt: new Date() });
    await close(install, 'failed', SERVER_TIMEOUT);
    await reapRows();
    await expectEnds(install, 'failed', CANCELLED_TOO_LATE);
  });
});

// ── Two paths on one row ────────────────────────────────────────────────────

describe('both arrivals', () => {
  /** With one row: the transaction of that row stays open. */
  const heldSweep = () => holdOpen(() => sweepPolicyWindowRows());
  const silentInstall = async () => {
    const install = await installOf('handed_over');
    await pass(TIMEOUT);
    return install;
  };
  const neverTaken = async () => {
    const install = await installOf('queued');
    await closedWithoutReturn(install);
    stops.failReturnOf.clear();
    return install;
  };

  for (const [name, held] of [
    ['row', (install: Install) => rowOf(install.resultId)], ['command', (install: Install) => commandOf(install.commandId)],
  ] as const) {
    runDb(`the sweep never waits: a busy ${name} is left for the next run`, async () => {
      const [busy, free] = await installs(['handed_over', 'handed_over']) as [Install, Install];
      await pass(TIMEOUT);
      expect(await endsWhileHeld(held(busy), sweep)).toBe(1);
      expect((await result(busy.resultId)).status).toBe('pending');
      await expectEnds(free, 'failed', DEVICE_DID_NOT_ANSWER);
      expect(await sweep()).toBe(1);
      await expectEnds(busy, 'failed', DEVICE_DID_NOT_ANSWER);
    });
  }

  runDb('each row has its own transaction: while the run works on one, the others can be locked', async () => {
    const rows = (await installs(['handed_over', 'handed_over', 'handed_over'])).sort((a, b) => (a.resultId < b.resultId ? -1 : 1)) as [Install, Install, Install];
    const [ended, busy, last] = rows;
    await pass(TIMEOUT);
    const seen: unknown[] = [];
    stops.afterRowIsTried = async (id) => {
      if (id !== last.resultId) return;
      for (const install of rows) seen.push([(await result(install.resultId)).status, await isHeld(rowOf(install.resultId))]);
    };
    // From the cycle of the reaper, which must not hold a transaction around the run.
    let counts: Record<string, number> = {};
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`${commandOf(busy.commandId)} FOR UPDATE`);
      counts = await runStaleCommandReaperCycle();
    });
    expect(seen).toEqual([['failed', false], ['pending', false], ['pending', true]]);
    expect(counts[SWEEP]).toBe(2);
    await expectEnds(ended, 'failed', DEVICE_DID_NOT_ANSWER);
  });

  runDb('a run that cannot even read a row stops there, says so, and the next one goes on behind it', async () => {
    const rows = (await installs(['handed_over', 'handed_over', 'handed_over'])).sort((a, b) => (a.resultId < b.resultId ? -1 : 1));
    await pass(TIMEOUT);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    stops.beforeRowIsTaken = async () => { throw new TypeError('no connection'); };
    // The reaper counts the domain as failed.
    expect((await runStaleCommandReaperCycle())[SWEEP]).toBe(-1);
    expect(logged.mock.calls).toEqual([[
      '[StaleCommandReaper] Error reaping policyWindowRows:',
      expect.objectContaining({ message: 'The sweep stopped at a row that it could not read (TypeError), after 0 that it ended' }),
    ], [expect.stringMatching(/^\[StaleCommandReaper\] 1\/\d+ domains failed:$/), SWEEP]]);
    logged.mockRestore();
    for (const { resultId } of rows) expect((await result(resultId)).status).toBe('pending');
    expect(await sweep()).toBe(2);
    expect(await sweep()).toBe(1);
  });

  /** An answer that has written everything and holds its locks until the returned function runs. */
  async function answerHeldOpen(install: Install, frame: Frame): Promise<() => Promise<void>> {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const written = new Promise<void>((resolve) => { stops.afterRowIsWritten = async () => { resolve(); await gate; }; });
    const running = answer(install, frame);
    started.push(running);
    await Promise.race([written, running.then(() => { throw new Error('the answer wrote no row'); })]);
    stops.afterRowIsWritten = undefined;
    return async () => { open(); await running; };
  }

  for (const [frame, before, after] of [[SUCCESS, 'completed', 'completed'], [FAILURE, 'failed', 'failed']] as const) {
    runDb(`sweep and answer, the sweep first: ${after}`, async () => {
      const install = await silentInstall();
      const held = await heldSweep();
      expect(held.value).toBe(1);
      const [answering] = await startUntilItWaits(() => answer(install, frame));
      await held.release();
      await answering;
      await expectEnds(install, after, frame === SUCCESS ? null : DEVICE_DID_NOT_ANSWER);
    });

    runDb(`sweep and answer, the answer first: ${before}`, async () => {
      const install = await silentInstall();
      const release = await answerHeldOpen(install, frame);
      expect(await endsWithoutWaiting(sweep)).toBe(0);
      await release();
      expect(await sweep()).toBe(0);
      await expectEnds(install, before, frame.error ?? null);
    });
  }

  runDb('sweep and cancel, the sweep first: the cancel finds nothing to do', async () => {
    const install = await installOf('queued');
    await setRow(install.resultId, { windowWaitUntil: new Date(Date.now() - 25 * HOUR) });
    const held = await heldSweep();
    expect(held.value).toBe(1);
    const [cancelling] = await startUntilItWaits(() => withSystemDbAccessContext(() => cancelCommand(install.commandId)));
    await held.release();
    expect(await cancelling).toEqual([]);
    await expectEnds(install, 'failed', OUTCOME_UNKNOWN);
  });

  runDb('sweep and cancel, the cancel first: the row is cancelled', async () => {
    const install = await installOf('queued');
    await setRow(install.resultId, { windowWaitUntil: new Date(Date.now() - 25 * HOUR) });
    const cancelling = await holdOpen(() => cancelCommand(install.commandId));
    expect(await endsWithoutWaiting(sweep)).toBe(0);
    await cancelling.release();
    expect(await sweep()).toBe(0);
    expect(await command(install.commandId)).toMatchObject({ status: 'cancelled', result: CANCEL });
    await expectEnds(install, 'cancelled', 'Cancelled before the device received it');
  });

  /** The statements of a start as the spec has them (§2.3): deployment, waiting row, then a new command that the row names. */
  const start = async (install: Install): Promise<string | null> => {
    await db.execute(sql`SELECT id FROM software_deployments WHERE id = ${install.deploymentId}::uuid FOR NO KEY UPDATE`);
    const [row] = await db.select().from(deploymentResults).where(and(
      eq(deploymentResults.id, install.resultId), eq(deploymentResults.status, 'pending'), sql`${deploymentResults.windowNextCheckAt} IS NOT NULL`,
    )).for('update');
    if (!row) return null;
    const [next] = await db.insert(deviceCommands).values({
      deviceId: install.deviceId, type: 'software_install', status: 'pending', submittedOrgId: org.orgId,
      payload: { deploymentId: install.deploymentId, retryCount: row.retryCount }, deliverBy: new Date(Date.now() + HOUR),
    }).returning({ id: deviceCommands.id });
    await db.update(deploymentResults)
      .set({ windowNextCheckAt: null, dispatchedAt: new Date(), deviceCommandId: next!.id }).where(eq(deploymentResults.id, install.resultId));
    return next!.id;
  };
  const commandsOf = (install: Install) => getTestDb().select().from(deviceCommands).where(eq(deviceCommands.deviceId, install.deviceId));

  runDb('sweep and start, the sweep first: the start waits for the row and starts it once', async () => {
    const install = await neverTaken();
    const held = await heldSweep();
    expect(held.value).toBe(1);
    const [starting] = await startUntilItWaits(() => withSystemDbAccessContext(async () => {
      // A due row of an earlier look; the row itself is read again under its lock.
      await db.execute(rowOf(install.resultId));
      await db.execute(sql`${rowOf(install.resultId)} FOR UPDATE`);
      return start(install);
    }));
    await held.release();
    const next = await starting;
    expect(next).not.toBeNull();
    expect(await sweep()).toBe(0);
    expect(await result(install.resultId)).toMatchObject({ status: 'pending', retryCount: 1, deviceCommandId: next, windowNextCheckAt: null });
    expect(await commandsOf(install)).toHaveLength(2);
  });

  runDb('sweep and start, the start first: the sweep leaves the new install alone', async () => {
    const install = await neverTaken();
    expect(await sweep()).toBe(1);
    const starting = await holdOpen(() => start(install));
    expect(await endsWithoutWaiting(sweep)).toBe(0);
    await starting.release();
    expect(await sweep()).toBe(0);
    expect(await result(install.resultId)).toMatchObject({ status: 'pending', retryCount: 1, deviceCommandId: starting.value });
    expect(await command(starting.value!)).toMatchObject({ status: 'pending' });
  });

  runDb('another process returned and started the row after the sweep chose it: the sweep reads it again and does nothing', async () => {
    const install = await neverTaken();
    stops.beforeRowIsTaken = async () => {
      await setRow(install.resultId, { retryCount: 1, windowNextCheckAt: new Date() });
      await holdOpen(() => start(install)).then(({ release }) => release());
    };
    expect(await sweep()).toBe(0);
    expect(stops.beforeRowIsTaken).toBeUndefined();
    expect(await result(install.resultId)).toMatchObject({ status: 'pending', retryCount: 1, windowNextCheckAt: null });
    expect(await commandsOf(install)).toHaveLength(2);
  });

  runDb('the row was answered after the sweep chose it: the answer stays', async () => {
    const install = await silentInstall();
    stops.beforeRowIsTaken = () => answer(install, SUCCESS);
    expect(await sweep()).toBe(0);
    expect((await result(install.resultId)).status).toBe('completed');
  });

  runDb('two sweeps: each row is ended once', async () => {
    const install = await neverTaken();
    const held = await heldSweep();
    expect(held.value).toBe(1);
    expect(await endsWithoutWaiting(sweep)).toBe(0);
    await held.release();
    await expectWaitsAgain(install);
  });
});

// ── Every state ─────────────────────────────────────────────────────────────

type End = [status: 'completed' | 'failed' | 'cancelled', message: unknown];
const NOT_STARTED: End = ['failed', NOT_STARTED_IN_ITS_WINDOWS];
const UNKNOWN: End = ['failed', OUTCOME_UNKNOWN];
const CANCELLED: End = ['cancelled', null];
const TOO_LATE: End = ['failed', CANCELLED_TOO_LATE];
const BEFORE_RECEIPT: End = ['cancelled', 'Cancelled before the device received it'];
const NEVER_TAKEN = { ...SERVER_TIMEOUT, clock: 'delivery', reason: 'not_delivered_before_deadline' };

/** Every state that an open row can be in, and its end 37 days later: without a cancel, and when one was asked for. */
const OPEN_STATES: Array<[name: string, state: PolicyWindowRowState, prepare: (install: Install) => Promise<unknown>, end: End, afterCancel?: End]> = [
  ['waits, no command yet', 'waiting', async () => {}, UNKNOWN],
  ['waits after an install that nobody took', 'queued', async (install) => {
    await close(install, 'failed', NEVER_TAKEN);
    await setRow(install.resultId, { retryCount: 1, windowNextCheckAt: new Date() });
  }, UNKNOWN],
  ['queued', 'queued', async () => {}, NOT_STARTED, CANCELLED],
  ['queued, deferred', 'queued', (install) => setCommand(install.commandId, { result: { deliveryDeferred: 'busy' } }), NOT_STARTED, CANCELLED],
  ['queued, refused', 'queued', (install) => setCommand(install.commandId, { result: { deliveryRefusal: 'no licence' }, deliverBy: new Date() }),
    ['failed', 'Command was not delivered: no licence']],
  ['sent once and given back', 'sent_once', async () => {}, NOT_STARTED, CANCELLED],
  ['handed over', 'handed_over', async () => {}, ['failed', expect.stringMatching(/^Server-side timeout: no response from agent/)], TOO_LATE],
  ['handed over, without a time', 'handed_over', (install) => setCommand(install.commandId, { executedAt: null }),
    ['failed', expect.stringMatching(/^Command expired: agent never received/)], TOO_LATE],
  ['no command linked', 'queued', (install) => setRow(install.resultId, { deviceCommandId: null }), UNKNOWN],
  ['command missing', 'handed_over', (install) => dropCommand(install.commandId), UNKNOWN],
  ['names the queued command of an earlier attempt', 'queued', (install) => setRow(install.resultId, { retryCount: 1 }), UNKNOWN],
  ['names the command of an earlier attempt that succeeded', 'handed_over', async (install) => {
    await close(install, 'completed', { status: 'completed', exitCode: 0 });
    await setRow(install.resultId, { retryCount: 1 });
  }, ['completed', null]],
  ['waits, and the earlier attempt succeeded after all', 'handed_over', async (install) => {
    await close(install, 'completed', { status: 'completed', exitCode: 0 });
    await setRow(install.resultId, { retryCount: 1, windowNextCheckAt: new Date() });
  }, ['completed', null]],
  ['closed: completed', 'handed_over', (install) => close(install, 'completed', { status: 'completed', exitCode: 0 }), ['completed', null]],
  ['closed: failed', 'handed_over', (install) => close(install, 'failed', { status: 'failed', exitCode: 1, error: 'installer failed' }), ['failed', 'installer failed']],
  ['closed: window_passed', 'handed_over', (install) => close(install, 'failed', { status: 'failed', errorCode: 'window_passed' }), NOT_STARTED, CANCELLED],
  ['closed: not processed', 'handed_over', (install) => close(install, 'failed', { status: 'result_processing_failed', processingFailedAt: 'x' }), ['failed', ANSWER_NOT_PROCESSED]],
  ['closed: no answer', 'handed_over', (install) => close(install, 'failed', SERVER_TIMEOUT), ['failed', 'no answer'], TOO_LATE],
  ['closed: never taken', 'queued', (install) => close(install, 'failed', NEVER_TAKEN), NOT_STARTED, CANCELLED],
  ['closed: sent once, never taken', 'queued', (install) => close(install, 'failed', { ...NEVER_TAKEN, sentOnce: true }), UNKNOWN, CANCELLED],
  ['closed: refused', 'queued', (install) => close(install, 'failed', { ...NEVER_TAKEN, reason: 'delivery_refused' }), ['failed', 'no answer']],
  ['closed: cancelled', 'queued', (install) => close(install, 'cancelled', CANCEL), BEFORE_RECEIPT],
  ['closed: cancelled after it was sent once', 'queued', (install) => close(install, 'failed', { ...SERVER_TIMEOUT, reason: 'cancelled_by_user' }), ['cancelled', cancelledAfterSending()]],
  ['closed: cancelled while the device had it', 'handed_over', (install) => close(install, 'cancelled', CANCEL), UNKNOWN],
  ['closed: nothing stored', 'handed_over', (install) => close(install, 'failed', null), ['failed', DEVICE_DID_NOT_ANSWER], TOO_LATE],
  ['closed: a state of a later version', 'handed_over', (install) => close(install, 'a_later_state', { status: 'later' }), UNKNOWN],
];

describe('every wait ends', () => {
  runDb('a row in every state, 37 days later, has ended after two runs of the reaper, each with its own text', async () => {
    const wanted = OPEN_STATES.flatMap((state) => [[state, false], [state, true]] as const);
    const rows = await installs(wanted.map(([[, state]]) => state));
    for (const [index, [[, , prepare], cancelRequested]] of wanted.entries()) {
      await prepare(rows[index]!);
      if (cancelRequested) await setRow(rows[index]!.resultId, { cancelRequestedAt: new Date() });
    }
    const all = async () => {
      const found = new Map((await getTestDb().select().from(deploymentResults)).map((row) => [row.id, row]));
      return Object.fromEntries(wanted.map(([[name], cancelRequested], index) => {
        const row = found.get(rows[index]!.resultId)!;
        return [`${name}${cancelRequested ? ', cancel asked for' : ''}`, [row.status, row.errorMessage, row.completedAt !== null]];
      }));
    };
    expect(Object.values(await all()).filter(([status]) => status === 'pending')).toHaveLength(wanted.length);
    await pass(37 * DAY);
    const before = await pastLimitCounts();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await runStaleCommandReaperCycle();
    await runStaleCommandReaperCycle();
    vi.restoreAllMocks();
    expect(await all()).toEqual(Object.fromEntries(wanted.map(([[name, , , end, afterCancel], cancelRequested]) =>
      [`${name}${cancelRequested ? ', cancel asked for' : ''}`, [...(cancelRequested ? afterCancel ?? end : end), true]])));
    // Every other state has an end of its own, also when its last limit is over as well.
    const after = await pastLimitCounts();
    expect(Object.fromEntries(Object.entries(after).map(([state, count]) => [state, count - (before[state] ?? 0)]).filter(([, rise]) => rise !== 0)))
      .toEqual({ waiting: 4 });
    // Nothing is left that a device could still be given.
    const left = await getTestDb().select({ id: deviceCommands.id }).from(deviceCommands).where(eq(deviceCommands.status, 'pending'));
    expect(left).toEqual([]);
  }, 60_000);
});

// ── The cost of a run ───────────────────────────────────────────────────────

describe('the read of a run', () => {
  runDb('with 10,000 deployments of other schedules it reads through indexes only', async () => {
    const [waiting] = await installs(['waiting', 'handed_over', 'queued']) as [Install, Install, Install];
    const pg = getTestDb();
    await pg.execute(sql`
      INSERT INTO software_deployments (org_id, name, software_version_id, deployment_type, target_type, schedule_type, dispatched_at)
      SELECT ${org.orgId}::uuid, 'other', ${org.versionId}::uuid, 'install', 'devices', 'immediate', now() FROM generate_series(1, 10000)`);
    await pg.execute(sql`
      INSERT INTO deployment_results (deployment_id, device_id, status)
      SELECT id, ${waiting.deviceId}::uuid, (CASE WHEN copy = 1 THEN 'pending' ELSE 'completed' END)::deployment_status
        FROM software_deployments, generate_series(1, 5) AS copy WHERE name = 'other'`);
    await pg.execute(sql`ANALYZE software_deployments, deployment_results, device_commands`);
    const plan: string[] = [];
    await withSystemDbAccessContext(async () => {
      for (const row of await db.execute<Record<string, string>>(sql`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF) ${rowsToSweep(null, 500)}`)) plan.push(Object.values(row)[0]!);
    });
    const text = plan.join('\n');
    expect(text).toContain('deployment_results_window_next_check_idx');
    expect(text).not.toMatch(/Seq Scan on (deployment_results|software_deployments)/);
    // None of the 10,000 pending rows of the other schedules is read to be thrown away.
    const thrownAway = [...text.matchAll(/Rows Removed by [A-Za-z ]+: (\d+)/g)].map(([, count]) => Number(count));
    expect(Math.max(0, ...thrownAway)).toBeLessThan(100);
  }, 60_000);
});
