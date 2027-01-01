/**
 * The scheduler's step for `policy_window` deployments and the start of their
 * devices: which rows are looked at, what becomes of each, and that nothing that
 * runs at the same time can start a device twice or leave it waiting for ever.
 * The first part holds what the tick does for the other schedules.
 *
 * Real Postgres and Redis, real connections, no guessed sleeps. The pairs run in
 * both arrivals: one path is held still with its locks, and the other one starts
 * then.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts --maxWorkers 1 \
 *     src/__tests__/integration/softwareDeploymentPolicyWindowStart.integration.test.ts
 */
import './setup';
import { asc, eq, inArray, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Where a test steps in. Each runs with the locks that the code holds there. */
const stops = vi.hoisted(() => ({
  /** The windows were read, in a transaction of the step or of a start. */
  windowsRead: undefined as ((deviceIds: readonly string[]) => Promise<void>) | undefined,
  /** The step has read the batch, and nothing is held: the next call is the start. */
  beforeStart: undefined as ((deploymentId: string, deviceIds: string[]) => Promise<void>) | undefined,
  /** The installs of a start are queued, and its transaction is open. */
  queued: undefined as (() => Promise<void>) | undefined,
  /** The command of one device is queued, inside the part that its own error undoes. */
  commandQueued: undefined as ((deviceId: string) => Promise<void>) | undefined,
  /** A push finds no connection. */
  agentIsGone: false,
  starts: [] as string[],
  /** What each start answered. */
  reports: [] as unknown[],
  /** What was pushed, and whether the code that pushes had a database context open. */
  pushed: [] as Array<{ commandId: string; visible: boolean; inContext: boolean }>,
}));
vi.mock('../../services/deviceWindows', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/deviceWindows')>();
  return {
    ...actual,
    readDeviceWindows: async (...args: Parameters<typeof actual.readDeviceWindows>) => {
      const windows = await actual.readDeviceWindows(...args);
      await stops.windowsRead?.(args[0]);
      return windows;
    },
  };
});
vi.mock('../../services/policyWindowStart', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/policyWindowStart')>();
  return {
    ...actual,
    startDueDevices: async (...args: Parameters<typeof actual.startDueDevices>) => {
      stops.starts.push(args[0]);
      await stops.beforeStart?.(args[0], args[1].map(({ deviceId }) => deviceId));
      const report = await actual.startDueDevices(...args);
      stops.reports.push(report);
      return report;
    },
  };
});
vi.mock('../../services/softwareDeployment', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/softwareDeployment')>();
  return {
    ...actual,
    buildAndDispatchSoftwareInstalls: async (...args: Parameters<typeof actual.buildAndDispatchSoftwareInstalls>) => {
      const answer = await actual.buildAndDispatchSoftwareInstalls(...args);
      await stops.queued?.();
      return answer;
    },
  };
});
vi.mock('../../services/dispatchDeviceCommand', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/dispatchDeviceCommand')>();
  return {
    ...actual,
    dispatchDeviceCommand: async (...args: Parameters<typeof actual.dispatchDeviceCommand>) => {
      const answer = await actual.dispatchDeviceCommand(...args);
      await stops.commandQueued?.(args[0].deviceId);
      return answer;
    },
  };
});

vi.mock('../../services/agentCommandRelay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/agentCommandRelay')>()),
  dispatchCommandToAgent: async (_agentId: string, frame: { id: string }) => {
    const { getCurrentDbAccessContext } = await import('../../db');
    const inContext = getCurrentDbAccessContext() !== undefined;
    stops.pushed.push({ commandId: frame.id, visible: (await command(frame.id)) !== undefined, inContext });
    return { status: stops.agentIsGone ? 'offline' : 'sent' };
  },
}));

import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  auditLogs, configPolicyFeatureLinks, configPolicyMaintenanceSettings, configurationPolicies, deploymentResults, deviceCommands, devices,
  maintenanceWindows, organizations, partnerUsers, softwareCatalog, softwareDeployments, softwareInstallMethods, softwareVersions, users,
} from '../../db/schema';
import { rowsToSweep, sweepPolicyWindowRows } from '../../jobs/policyWindowRowSweep';
import { dueRows, NO_WINDOW_REACHED, OPENS_AFTER_THE_WAIT, runPolicyWindowStep } from '../../jobs/policyWindowStarts';
import { resetDueCursorForTests, runSoftwareDeploymentSchedulerTick } from '../../jobs/softwareDeploymentScheduler';
import { reapStaleSoftwareInstallCommands } from '../../jobs/staleCommandReaper';
import type { AuthContext } from '../../middleware/auth';
import { createAgentWsHandlers } from '../../routes/agentWs';
import '../../services/deviceActionCommandRevalidation';
import {
  claimPendingCommandForDelivery, claimPendingCommandsForDevice, releaseClaimedCommandDelivery,
} from '../../services/commandDispatch';
import { cancelledMessage } from '../../services/commandCancelPropagation';
import { decommissionDeviceInTransaction } from '../../services/deviceDecommission';
import { purgeEphemeralDevice } from '../../services/deviceLifecycle';
import { moveDeviceOrgInTransaction } from '../../services/deviceOrgMove/moveDeviceOrgInTransaction';
import { metricsRegistry } from '../../services/metricsRegistry';
import { executeOrgMerge } from '../../services/orgMerge';
import { clearPermissionCache } from '../../services/permissions';
import { windowReasonOf } from '../../services/policyWindowStart';
import { fingerprintSoftwareInstallMethodDependency, fingerprintSoftwareVersionDependency } from '../../services/softwareDependencyIdentity';
import { ENDED_BECAUSE } from '../../services/softwareDeploymentDeviceExit';
import { cancelSoftwareDeployment, retrySoftwareDeployment } from '../../services/softwareDeploymentLifecycle';
import { NOT_STARTED_IN_ITS_WINDOWS } from '../../services/softwareDeploymentWaiting';
import { createRole, createUser, deviceAgentId, grantRolePermissions } from './db-utils';
import { endOpenPaths, endsWithoutWaiting, holdOpen, started, startUntilItWaits } from './helpers/heldLocks';
import {
  createPolicyWindowDeployment, createWindowPolicy, openWindowSettings, seedWindowOrganizations, type PolicyWindowRow,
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
let actorId: string;

beforeEach(async () => {
  if (!process.env.DATABASE_URL) return;
  ({ partnerId, first, second } = await seedWindowOrganizations());
  actorId = (await createUser({ partnerId, email: 'window-start@example.com' })).id;
  resetDueCursorForTests();
  stops.starts = [];
  stops.reports = [];
  stops.agentIsGone = false;
  stops.pushed = [];
});
afterEach(async () => {
  stops.windowsRead = stops.beforeStart = stops.queued = stops.commandQueued = undefined;
  vi.restoreAllMocks();
  await endOpenPaths();
});

// ── Rows, windows and what else happens ─────────────────────────────────────

type ResultSet = Partial<typeof deploymentResults.$inferInsert>;
type CommandSet = Partial<typeof deviceCommands.$inferInsert>;
type Row = PolicyWindowRow & { deploymentId: string };

const ago = (ms: number) => new Date(Date.now() - ms);
const ahead = (ms: number) => new Date(Date.now() + ms);
const result = async (id: string) => (await getTestDb().select().from(deploymentResults).where(eq(deploymentResults.id, id)))[0]!;
const command = async (id: string) => (await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, id)))[0]!;
const deployment = async (id: string) => (await getTestDb().select().from(softwareDeployments).where(eq(softwareDeployments.id, id)))[0]!;
const commandsOf = (deviceId: string) =>
  getTestDb().select().from(deviceCommands).where(eq(deviceCommands.deviceId, deviceId)).orderBy(asc(deviceCommands.createdAt));
const setRow = (id: string, set: ResultSet) => getTestDb().update(deploymentResults).set(set).where(eq(deploymentResults.id, id));
const setCommand = (id: string, set: CommandSet) => getTestDb().update(deviceCommands).set(set).where(eq(deviceCommands.id, id));
async function fingerprintOfPackage(): Promise<string> {
  const [found] = await getTestDb().select({ version: softwareVersions, catalog: softwareCatalog }).from(softwareVersions)
    .innerJoin(softwareCatalog, eq(softwareCatalog.id, softwareVersions.catalogId)).where(eq(softwareVersions.id, first.versionId));
  return fingerprintSoftwareVersionDependency(found!.version, found!.catalog);
}

/** A deployment as its create makes it. The waiting rows are due since a minute and were never looked up. */
async function deploy(...states: Array<PolicyWindowRowState | { state: PolicyWindowRowState; site: 0 | 1 }>): Promise<{ id: string; rows: Row[] }> {
  const { deploymentId, rows } = await createPolicyWindowDeployment({ org: first, rows: states });
  await getTestDb().update(softwareDeployments).set({ dependencyFingerprint: await fingerprintOfPackage() }).where(eq(softwareDeployments.id, deploymentId));
  for (const { state, resultId } of rows) {
    if (state === 'waiting') await setRow(resultId, { windowNextCheckAt: ago(MINUTE), windowOpensAt: null, windowClosesAt: null });
  }
  return { id: deploymentId, rows: rows.map((row) => ({ ...row, deploymentId })) };
}
async function waiting(set: ResultSet = {}): Promise<Row> {
  const { rows } = await deploy('waiting');
  if (Object.keys(set).length > 0) await setRow(rows[0]!.resultId, set);
  return rows[0]!;
}
const due = (row: Row) => setRow(row.resultId, { windowNextCheckAt: ago(1000) });

/** `YYYY-MM-DDTHH:MM:SS`, in UTC, as the settings keep it. */
const wall = (at: Date) => at.toISOString().slice(0, 19);
type Settings = NonNullable<Parameters<typeof createWindowPolicy>[0]['settings']>;
const once = (from: Date, hours: number): Settings => ({ recurrence: 'once', durationHours: hours, timezone: 'UTC', windowStart: wall(from) });
const daily = (from: Date, hours: number): Settings => ({ ...once(from, hours), recurrence: 'daily' });
/** The window of the whole organization from now on. */
const setWindow = (settings: Settings) => getTestDb().update(configPolicyMaintenanceSettings).set(settings).where(inArray(
  configPolicyMaintenanceSettings.featureLinkId,
  getTestDb().select({ id: configPolicyFeatureLinks.id }).from(configPolicyFeatureLinks).where(eq(configPolicyFeatureLinks.configPolicyId, first.policyId)),
));
const noWindow = () => getTestDb().update(configurationPolicies).set({ status: 'inactive' }).where(eq(configurationPolicies.id, first.policyId));
const closedWindow = () => setWindow(daily(ahead(3 * HOUR), 2));

/** Minutes from now, for a comparison that allows a little for the run of the test. */
const inMinutes = (at: Date | null) => (at!.getTime() - Date.now()) / MINUTE;
const expectMinutes = (at: Date | null, from: number, to = from) => {
  expect(inMinutes(at)).toBeGreaterThan(from - 0.5);
  expect(inMinutes(at)).toBeLessThan(to + 0.1);
};
const reasonOf = async (row: Row) => {
  const stored = await result(row.resultId);
  return windowReasonOf(stored, stored.deviceCommandId ? await command(stored.deviceCommandId) : null, new Date());
};
/** One new command, linked, and the row at it. */
async function expectStarted(row: Row, attempt = 0) {
  const stored = await result(row.resultId);
  const sent = (await commandsOf(row.deviceId)).filter((cmd) => (cmd.payload as { retryCount: number }).retryCount === attempt);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ type: 'software_install', payload: { deploymentId: row.deploymentId, retryCount: attempt } });
  expect(stored).toMatchObject({
    status: 'pending', deviceCommandId: sent[0]!.id, retryCount: attempt, windowNextCheckAt: null, dispatchedAt: expect.any(Date), errorMessage: null,
  });
  return { stored, command: sent[0]! };
}
const expectNoCommand = async (row: Row) => expect(await commandsOf(row.deviceId)).toEqual([]);

const actor = (deploymentId: string) => ({
  auth: { user: { id: actorId }, scope: 'organization', orgId: first.orgId } as unknown as AuthContext,
  permissions: undefined, orgId: first.orgId, deploymentId, audit: () => {},
});
const inOrg = <T>(fn: () => Promise<T>) => withDbAccessContext({
  scope: 'organization', orgId: first.orgId, accessibleOrgIds: [first.orgId], accessiblePartnerIds: [], currentPartnerId: null,
}, fn);
const cancelHere = (id: string) => cancelSoftwareDeployment({ ...actor(id), payload: {} });
const retryHere = (id: string) => retrySoftwareDeployment({ ...actor(id), payload: {}, createdBy: actorId, deliveries: [] });
const moveHere = (deviceId: string) => db.transaction((tx) => moveDeviceOrgInTransaction(tx, {
  deviceId, sourceOrgId: first.orgId, targetOrgId: second.orgId, targetSiteId: second.siteIds[0], targetOrgName: 'second',
  deviceLinkGroupId: null, acceptCurrencyMismatch: false, actor: { userId: actorId, allowedSiteIds: undefined }, stepUp: null, via: 'generic_move',
}));
const decommissionHere = (deviceId: string) =>
  db.transaction((tx) => decommissionDeviceInTransaction(tx, { deviceId, queueUninstall: false, actorUserId: actorId }));
const deleteHere = async (deviceId: string) => {
  await getTestDb().update(devices).set({ isEphemeral: true }).where(eq(devices.id, deviceId));
  return db.transaction((tx) => purgeEphemeralDevice(tx, deviceId));
};
const heartbeat = async (deviceId: string) => {
  const agentId = await deviceAgentId(deviceId);
  return withSystemDbAccessContext(() => claimPendingCommandsForDevice({ deviceId, agentId, installIncarnation: 1 }));
};
const reap = () => withSystemDbAccessContext(() => reapStaleSoftwareInstallCommands());
async function answers(row: Row, commandId: string, frame: Record<string, unknown>): Promise<void> {
  const agentId = await deviceAgentId(row.deviceId);
  const handlers = createAgentWsHandlers(agentId, {
    agentId, siteId: first.siteIds[0], installIncarnation: 1, deviceId: row.deviceId, orgId: first.orgId, partnerId,
  });
  const socket = { send: () => {} } as never;
  await handlers.onOpen({}, socket);
  try {
    await handlers.onMessage({ data: JSON.stringify({ type: 'command_result', commandId, ...frame }) } as MessageEvent, socket);
  } finally {
    await handlers.onClose({}, socket);
  }
}

/** The step, held still with the installs of its first start queued and all the locks of the start. */
async function startHeldOpen() {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => { reach = resolve; });
  stops.queued = async () => { stops.queued = undefined; reach(); await gate; };
  const running = runPolicyWindowStep();
  started.push(running);
  running.catch(() => undefined);
  try {
    await Promise.race([reached, running.then(() => { throw new Error('the step queued nothing'); })]);
  } catch (err) { open(); throw err; }
  return { finish: () => { open(); return running; }, open };
}

// ── Today: the other schedules ──────────────────────────────────────────────

describe('the other schedules keep what the tick does for them', () => {
  /** A deployment of another schedule with two devices, as its create makes it. */
  async function deployAs(name: string, set: Partial<typeof softwareDeployments.$inferInsert>) {
    const { deploymentId, rows } = await createPolicyWindowDeployment({ org: first, rows: ['waiting', 'waiting'], name });
    await getTestDb().update(softwareDeployments).set({ dependencyFingerprint: await fingerprintOfPackage(), ...set })
      .where(eq(softwareDeployments.id, deploymentId));
    await getTestDb().update(deploymentResults)
      .set({ windowNextCheckAt: null, windowOpensAt: null, windowClosesAt: null, windowWaitUntil: null })
      .where(eq(deploymentResults.deploymentId, deploymentId));
    return { deploymentId, rows };
  }

  runDb('due ones start all their devices at once, the oldest first, with the standard deadline; the others stay', async () => {
    const [window] = await getTestDb().insert(maintenanceWindows).values({
      orgId: first.orgId, name: 'Window', targetType: 'all', status: 'scheduled',
      startTime: new Date(Date.now() - HOUR), endTime: new Date(Date.now() + HOUR),
    }).returning({ id: maintenanceWindows.id });
    const later = await deployAs('later', { scheduleType: 'scheduled', scheduledAt: new Date(Date.now() + DAY) });
    const young = await deployAs('young', { scheduleType: 'scheduled', scheduledAt: new Date(Date.now() - MINUTE) });
    const inWindow = await deployAs('in window', { scheduleType: 'maintenance', maintenanceWindowId: window!.id });
    const changed = await deployAs('changed', { scheduleType: 'scheduled', scheduledAt: new Date(Date.now() - 2 * MINUTE), dependencyFingerprint: 'f'.repeat(64) });
    const order: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      const started = /Dispatched deployment (\S+)/.exec(String(line));
      if (started) order.push(started[1]!);
    });

    expect(await runSoftwareDeploymentSchedulerTick()).toEqual({ claimed: 3, skipped: 0, errors: 0 });
    expect(order).toEqual([inWindow.deploymentId, young.deploymentId]);
    for (const { rows } of [inWindow, young]) {
      for (const row of rows) {
        const [command, ...more] = await commandsOf(row.deviceId);
        expect(more).toEqual([]);
        expect(command).toMatchObject({ status: 'pending', type: 'software_install', payload: { retryCount: 0 } });
        expect(command!.deliverBy!.getTime() - Date.now()).toBeGreaterThan(160 * HOUR);
        expect(await result(row.resultId)).toMatchObject({
          status: 'pending', deviceCommandId: command!.id, retryCount: 0, errorMessage: null,
          dispatchedAt: null, windowNextCheckAt: null, windowOpensAt: null, windowClosesAt: null, windowWaitUntil: null,
        });
      }
    }
    for (const row of changed.rows) {
      expect(await result(row.resultId)).toMatchObject({ status: 'failed', errorMessage: expect.stringMatching(/changed/i), deviceCommandId: null });
    }
    const untouched = await getTestDb().select().from(deploymentResults)
      .where(inArray(deploymentResults.id, later.rows.map((row) => row.resultId))).orderBy(asc(deploymentResults.id));
    expect(untouched).toMatchObject([{ status: 'pending', deviceCommandId: null }, { status: 'pending', deviceCommandId: null }]);

    expect(await runSoftwareDeploymentSchedulerTick()).toEqual({ claimed: 0, skipped: 0, errors: 0 });
  });
});

// ── The step ────────────────────────────────────────────────────────────────

describe('the step', () => {
  runDb('reads the oldest first, at most four rounds, and the rest in the next minute', async () => {
    const rows: Row[] = [];
    for (const minutes of [3, 5, 1, 4, 2]) rows.push(await waiting({ windowNextCheckAt: ago(minutes * MINUTE) }));
    expect(await runPolicyWindowStep({ limit: 1 })).toEqual({ read: 4, started: 4, ended: 0 });
    expect(stops.starts).toEqual([rows[1], rows[3], rows[0], rows[4]].map((row) => row!.deploymentId));
    await expectNoCommand(rows[2]!);
    expect(await runPolicyWindowStep({ limit: 1 })).toEqual({ read: 1, started: 1, ended: 0 });
  });

  runDb('the tick of the scheduler runs it, and its counts stay those of the other schedules', async () => {
    const row = await waiting();
    expect(await runSoftwareDeploymentSchedulerTick()).toEqual({ claimed: 0, skipped: 0, errors: 0 });
    await expectStarted(row);
  });

  runDb('a row that is not due, has ended or is on its way is not read', async () => {
    const { rows } = await deploy('waiting', 'queued', 'handed_over', 'sent_once', 'completed', 'failed', 'cancelled');
    await setRow(rows[0]!.resultId, { windowNextCheckAt: ahead(MINUTE) });
    const before = await Promise.all(rows.map((row) => result(row.resultId)));
    expect(await runPolicyWindowStep()).toEqual({ read: 0, started: 0, ended: 0 });
    expect(await Promise.all(rows.map((row) => result(row.resultId)))).toEqual(before);
  });

  for (const [name, change] of [
    ['was retried', sql`retry_count = retry_count + 1`],
    ['got another check time, a microsecond later,', sql`window_next_check_at = window_next_check_at + interval '1 microsecond'`],
    ['waits for a new 35 days', sql`window_wait_until = window_wait_until + interval '1 microsecond'`],
  ] as const) {
    for (const open of [false, true]) {
      runDb(`a row that ${name} in between keeps its new check time (${open ? 'open' : 'closed'} window)`, async () => {
        if (!open) await closedWindow();
        const row = await waiting();
        stops.windowsRead = async () => {
          stops.windowsRead = undefined;
          await getTestDb().execute(sql`UPDATE deployment_results SET ${change} WHERE id = ${row.resultId}::uuid`);
        };
        await runPolicyWindowStep();
        const after = await result(row.resultId);
        expect(after).toMatchObject({ status: 'pending', windowOpensAt: null, windowClosesAt: null, deviceCommandId: null });
        expect(inMinutes(after.windowNextCheckAt)).toBeLessThan(-0.9);
        await expectNoCommand(row);
        // And it is due: the next minute takes it.
        await runPolicyWindowStep();
        expect((await result(row.resultId)).windowOpensAt).not.toBeNull();
      });
    }
  }

  runDb('the next check is the earliest of opening, 10 to 15 minutes and the end of the wait, and never in the past', async () => {
    // Whole seconds: the settings of a window have no smaller part.
    const opening = (minutes: number) => new Date(Math.ceil(ahead(minutes * MINUTE).getTime() / 1000) * 1000);
    const soon = opening(4);
    await setWindow(once(soon, 2));
    const atOpening = await waiting();
    await runPolicyWindowStep();
    expect(await result(atOpening.resultId)).toMatchObject({
      windowNextCheckAt: soon, windowOpensAt: soon, windowClosesAt: new Date(soon.getTime() + 2 * HOUR), status: 'pending',
    });

    const later = opening(200);
    await setWindow(once(later, 2));
    const [far, ending] = [await waiting(), await waiting({ windowWaitUntil: ahead(3 * MINUTE) })];
    await runPolicyWindowStep();
    const checked = await result(far.resultId);
    expect(checked.windowOpensAt).toEqual(later);
    expectMinutes(checked.windowNextCheckAt, 10, 15);
    const last = await result(ending.resultId);
    expect(last.windowNextCheckAt).toEqual(last.windowWaitUntil);

    // The wait ends while the windows are read: the check is now, not in the past.
    const ended = await waiting({ windowWaitUntil: ahead(DAY) });
    stops.windowsRead = async () => {
      stops.windowsRead = undefined;
      await getTestDb().execute(sql`SELECT pg_sleep(1.2)`);
    };
    await getTestDb().execute(sql`UPDATE deployment_results SET window_wait_until = clock_timestamp() + interval '1 second' WHERE id = ${ended.resultId}::uuid`);
    await runPolicyWindowStep();
    const now = await result(ended.resultId);
    expect(now.windowNextCheckAt! > now.windowWaitUntil!).toBe(true);
    expect(now.status).toBe('pending');
  });

  runDb('less than 15 minutes left counts as over', async () => {
    await setWindow(daily(ago(2 * HOUR - 14 * MINUTE), 2));
    const row = await waiting();
    await runPolicyWindowStep();
    await expectNoCommand(row);
    const after = await result(row.resultId);
    // Tomorrow's opening, not the one that is nearly over.
    expect(inMinutes(after.windowOpensAt)).toBeGreaterThan(20 * 60);
    expectMinutes(after.windowNextCheckAt, 10, 15);

    await setWindow(daily(ago(2 * HOUR - 16 * MINUTE), 2));
    await due(row);
    await runPolicyWindowStep();
    await expectStarted(row);
  });

  runDb('no opening in reach is stored as too late, not as none, and the mark is never a next check', async () => {
    await setWindow(once(ahead(500 * DAY), 2));
    const row = await waiting();
    await runPolicyWindowStep();
    const after = await result(row.resultId);
    expect(after.windowOpensAt!.getTime() - after.windowWaitUntil!.getTime()).toBe(DAY);
    expect(after.windowClosesAt).toBeNull();
    expectMinutes(after.windowNextCheckAt, 10, 15);
    expect(await reasonOf(row)).toBe('opens_too_late');
  });

  runDb('a device that no policy gives a window is stored as none, which differs from not looked up', async () => {
    await noWindow();
    const row = await waiting();
    expect(await reasonOf(row)).toBeNull();
    await runPolicyWindowStep();
    const after = await result(row.resultId);
    expect(after.windowOpensAt).toBeNull();
    expectMinutes(after.windowNextCheckAt, 10, 15);
    expect(await reasonOf(row)).toBe('none');
    await expectNoCommand(row);
    // The mark goes with the next finding.
    await getTestDb().update(configurationPolicies).set({ status: 'active' }).where(eq(configurationPolicies.id, first.policyId));
    await closedWindow();
    await due(row);
    await runPolicyWindowStep();
    expect(await reasonOf(row)).toBeNull();
    expect((await result(row.resultId)).windowOpensAt).not.toBeNull();
  });

  runDb('a read error moves the batch 5 minutes and sends nothing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const rows = [await waiting(), await waiting()];
    stops.windowsRead = async () => { await db.execute(sql`SELECT 'value-from-the-database'::int`); };
    expect(await runPolicyWindowStep()).toEqual({ read: 2, started: 0, ended: 0 });
    for (const row of rows) {
      await expectNoCommand(row);
      const after = await result(row.resultId);
      expect(after).toMatchObject({ status: 'pending', windowOpensAt: null });
      expectMinutes(after.windowNextCheckAt, 5);
    }
    expect(vi.mocked(console.error).mock.calls.flat().join(' ')).not.toContain('value-from-the-database');
  });

  runDb('a read error of one deployment does not hold up another organization', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const bad = await waiting();
    const { rows } = await createPolicyWindowDeployment({ org: second, rows: ['waiting'] });
    stops.windowsRead = async (deviceIds) => { if (deviceIds.includes(bad.deviceId)) await db.execute(sql`SELECT 'x'::int`); };
    await setRow(rows[0]!.resultId, { windowNextCheckAt: ago(MINUTE) });
    await getTestDb().update(configPolicyMaintenanceSettings).set(daily(ahead(3 * HOUR), 2));
    expect(await runPolicyWindowStep()).toEqual({ read: 2, started: 0, ended: 0 });
    expectMinutes((await result(bad.resultId)).windowNextCheckAt, 5);
    expectMinutes((await result(rows[0]!.resultId)).windowNextCheckAt, 10, 15);
  });

  runDb('a row that somebody holds is not waited for, and the others go on', async () => {
    const [held, free] = [await waiting(), await waiting()];
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM deployment_results WHERE id = ${held.resultId}::uuid FOR UPDATE`);
      expect(await endsWithoutWaiting(() => runPolicyWindowStep())).toEqual({ read: 2, started: 1, ended: 0 });
    });
    await expectStarted(free);
    await expectNoCommand(held);
    expect(await runPolicyWindowStep()).toEqual({ read: 1, started: 1, ended: 0 });
  });
});

// ── Ends ────────────────────────────────────────────────────────────────────

describe('the end of a wait', () => {
  const over = { windowWaitUntil: ago(MINUTE) };
  for (const [name, set, text] of [
    ['its install was queued once', { ...over, dispatchedAt: ago(DAY), windowOpensAt: null }, NOT_STARTED_IN_ITS_WINDOWS],
    ['no window reached it', { ...over, windowClosesAt: ago(5 * MINUTE) }, NO_WINDOW_REACHED],
    ['it was never looked up', over, NO_WINDOW_REACHED],
    ['its window opens later', { ...over, windowOpensAt: ahead(DAY), windowClosesAt: ahead(DAY + HOUR) }, OPENS_AFTER_THE_WAIT],
    ['no opening is in reach', { ...over, windowOpensAt: ahead(DAY) }, OPENS_AFTER_THE_WAIT],
    ['its window was there and was not used', { ...over, windowOpensAt: ago(DAY), windowClosesAt: ago(HOUR) }, NOT_STARTED_IN_ITS_WINDOWS],
  ] as const) {
    runDb(`after the 35 days the device ends as failed and says why: ${name}`, async () => {
      // An open window at that moment changes nothing.
      const row = await waiting(set);
      expect(await runPolicyWindowStep()).toEqual({ read: 1, started: 0, ended: 1 });
      const after = await result(row.resultId);
      expect(after).toMatchObject({ status: 'failed', errorMessage: text, windowNextCheckAt: null });
      expect(Math.abs(inMinutes(after.completedAt))).toBeLessThan(1);
      await expectNoCommand(row);
    });
  }

  runDb('a device decommissioned by the offline detector is cancelled at its next check', async () => {
    const row = await waiting();
    await getTestDb().update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, row.deviceId));
    expect(await runPolicyWindowStep()).toEqual({ read: 1, started: 0, ended: 1 });
    expect(await result(row.resultId)).toMatchObject({ status: 'cancelled', errorMessage: ENDED_BECAUSE.decommissioned, windowNextCheckAt: null });
    await expectNoCommand(row);
  });

  runDb('a device that is in another organization is cancelled, and that organization gets nothing', async () => {
    const row = await waiting();
    await getTestDb().update(devices).set({ orgId: second.orgId, siteId: second.siteIds[0] }).where(eq(devices.id, row.deviceId));
    expect(await runPolicyWindowStep()).toEqual({ read: 1, started: 0, ended: 1 });
    expect(await result(row.resultId)).toMatchObject({ status: 'cancelled', errorMessage: ENDED_BECAUSE.moved_org });
    await expectNoCommand(row);
  });

  runDb('one row that cannot be ended moves 5 minutes, and the others end', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const rows = [await waiting(over), await waiting(over), await waiting(over)];
    const bad = rows[1]!;
    await getTestDb().execute(sql.raw(`
      CREATE OR REPLACE FUNCTION pg_temp_refuse_end() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.id = '${bad.resultId}' AND NEW.status <> 'pending' THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER test_refuse_end BEFORE UPDATE ON deployment_results FOR EACH ROW EXECUTE FUNCTION pg_temp_refuse_end()`));
    try {
      expect(await runPolicyWindowStep()).toEqual({ read: 3, started: 0, ended: 2 });
    } finally {
      await getTestDb().execute(sql.raw('DROP TRIGGER test_refuse_end ON deployment_results; DROP FUNCTION pg_temp_refuse_end()'));
    }
    const after = await result(bad.resultId);
    expect(after.status).toBe('pending');
    expectMinutes(after.windowNextCheckAt, 5);
  });
});

// ── The start ───────────────────────────────────────────────────────────────

describe('a start', () => {
  runDb('queues one install with the deadline of the window, and writes the row in the same transaction', async () => {
    const { id, rows } = await deploy('waiting', 'waiting');
    const seen: unknown[] = [];
    stops.queued = async () => { seen.push(...await Promise.all(rows.map((row) => commandsOf(row.deviceId)))); };
    expect(await runPolicyWindowStep()).toEqual({ read: 2, started: 2, ended: 0 });
    expect(seen).toEqual([[], []]); // Nobody else sees a command before the commit.
    for (const row of rows) {
      const { stored, command: sent } = await expectStarted(row);
      expect(sent).toMatchObject({ status: 'pending', submittedOrgId: first.orgId });
      expect(sent.deliverBy!.getTime()).toBe(stored.windowClosesAt!.getTime() - 5 * MINUTE);
      expect(stored.windowOpensAt! < new Date()).toBe(true);
      expect(Math.abs(inMinutes(stored.dispatchedAt))).toBeLessThan(1);
    }
    expect((await deployment(id)).dispatchedAt).not.toBeNull();
  });

  runDb('a device that is online gets its install pushed once, after the commit and outside every database context', async () => {
    const { rows } = await deploy('waiting', 'waiting');
    await getTestDb().update(devices).set({ status: 'online' }).where(eq(devices.id, rows[0]!.deviceId));
    stops.queued = async () => { expect(stops.pushed).toEqual([]); };
    expect(await runPolicyWindowStep()).toEqual({ read: 2, started: 2, ended: 0 });
    const { command: sent } = await expectStarted(rows[0]!);
    expect(stops.pushed).toEqual([{ commandId: sent.id, visible: true, inContext: false }]);
    expect(sent).toMatchObject({ status: 'sent', executedAt: expect.any(Date) });
    expect((await expectStarted(rows[1]!)).command.status).toBe('pending');
  });

  runDb('a push that fails after the commit gives the install back, and the next heartbeat gets it once', async () => {
    const row = await waiting();
    await getTestDb().update(devices).set({ status: 'online' }).where(eq(devices.id, row.deviceId));
    stops.agentIsGone = true;
    expect(await runPolicyWindowStep()).toEqual({ read: 1, started: 1, ended: 0 });
    const { command: queued } = await expectStarted(row);
    expect(stops.pushed).toEqual([{ commandId: queued.id, visible: true, inContext: false }]);
    expect(queued).toMatchObject({ status: 'pending', executedAt: null });
    expect((await heartbeat(row.deviceId)).map((claimed) => claimed.id)).toEqual([queued.id]);
    expect(await command(queued.id)).toMatchObject({ status: 'sent', executedAt: expect.any(Date) });
    expect(await heartbeat(row.deviceId)).toEqual([]);
    await runPolicyWindowStep();
    await expectStarted(row);
  });

  runDb('a package manager deployment installs the version that was asked for, and ends when its method changed or is gone', async () => {
    const [found] = await getTestDb().select({ catalog: softwareCatalog }).from(softwareCatalog)
      .innerJoin(softwareVersions, eq(softwareVersions.catalogId, softwareCatalog.id)).where(eq(softwareVersions.id, first.versionId));
    const [method] = await getTestDb().insert(softwareInstallMethods)
      .values({ catalogId: found!.catalog.id, platform: 'windows', kind: 'winget', packageId: 'Vendor.App' }).returning();
    const byMethod = async (options: Record<string, unknown>) => {
      const row = await waiting();
      await getTestDb().update(softwareDeployments).set({
        softwareVersionId: null, installMethodId: method!.id, options,
        dependencyFingerprint: fingerprintSoftwareInstallMethodDependency(method!, found!.catalog),
      }).where(eq(softwareDeployments.id, row.deploymentId));
      return row;
    };
    const [exact, latest] = [await byMethod({ versionMode: 'exact', requestedVersion: '2.1' }), await byMethod({ versionMode: 'latest' })];
    await runPolicyWindowStep();
    expect((await expectStarted(exact)).command.payload).toMatchObject({ versionMode: 'exact', requestedVersion: '2.1' });
    const { payload } = (await expectStarted(latest)).command;
    expect(payload).toMatchObject({ versionMode: 'latest' });
    expect(payload).not.toHaveProperty('requestedVersion');

    const changed = await byMethod({});
    await getTestDb().update(softwareInstallMethods).set({ packageId: 'Vendor.Other' }).where(eq(softwareInstallMethods.id, method!.id));
    expect(await runPolicyWindowStep()).toEqual({ read: 1, started: 0, ended: 1 });
    expect(await result(changed.resultId)).toMatchObject({ status: 'failed', errorMessage: expect.stringMatching(/changed/i) });
    await expectNoCommand(changed);
  });

  runDb('the deadline is 5 minutes before the end of the open part, or the end of the wait when that is earlier', async () => {
    const row = await waiting({ windowWaitUntil: ahead(40 * MINUTE) });
    await runPolicyWindowStep();
    const { stored, command: sent } = await expectStarted(row);
    expect(sent.deliverBy).toEqual(stored.windowWaitUntil);
  });

  runDb('a start needs 15 minutes, in the window and until the end of the wait', async () => {
    const row = await waiting({ windowWaitUntil: ahead(14 * MINUTE) });
    await runPolicyWindowStep();
    await expectNoCommand(row);
    const after = await result(row.resultId);
    expect(after.status).toBe('pending');
    expectMinutes(after.windowNextCheckAt, 10, 15);
    expect(after.windowNextCheckAt! <= after.windowWaitUntil!).toBe(true);
  });

  runDb('a window that closed after the batch read gives no command and a new check', async () => {
    const row = await waiting();
    stops.beforeStart = async () => { await closedWindow(); };
    expect(await runPolicyWindowStep()).toEqual({ read: 1, started: 0, ended: 0 });
    await expectNoCommand(row);
    const after = await result(row.resultId);
    expectMinutes(after.windowNextCheckAt, 10, 15);
    expect(inMinutes(after.windowOpensAt)).toBeGreaterThan(170);
  });

  runDb('two runs at the same time start each device once', async () => {
    const { rows } = await deploy('waiting', 'waiting', 'waiting');
    const one = await startHeldOpen();
    const [other] = await startUntilItWaits(() => runPolicyWindowStep());
    await one.finish();
    expect(await other!).toEqual({ read: 3, started: 0, ended: 0 });
    for (const row of rows) await expectStarted(row);
  });

  runDb('a deployment that stays locked moves its devices 5 minutes, and another deployment starts', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const held = await waiting({ windowNextCheckAt: ago(2 * MINUTE) });
    const free = await waiting();
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM software_deployments WHERE id = ${held.deploymentId}::uuid FOR UPDATE`);
      expect(await runPolicyWindowStep()).toEqual({ read: 2, started: 1, ended: 0 });
    });
    await expectNoCommand(held);
    expectMinutes((await result(held.resultId)).windowNextCheckAt, 5);
    await expectStarted(free);
  }, 20_000);

  runDb('a device that another path holds, before that one comes to the row, is left and not waited for', async () => {
    const { rows } = await deploy('waiting', 'waiting');
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM devices WHERE id = ${rows[0]!.deviceId}::uuid FOR UPDATE`);
      expect(await endsWithoutWaiting(() => runPolicyWindowStep())).toEqual({ read: 2, started: 1, ended: 0 });
    });
    await expectNoCommand(rows[0]!);
    await expectStarted(rows[1]!);
    await runPolicyWindowStep();
    await expectStarted(rows[0]!);
  });

  runDb('while the organization is being merged its devices are checked again in 5 minutes', async () => {
    const row = await waiting();
    await getTestDb().update(organizations).set({ status: 'merging' }).where(eq(organizations.id, first.orgId));
    await runPolicyWindowStep();
    await expectNoCommand(row);
    expectMinutes((await result(row.resultId)).windowNextCheckAt, 5);
    await getTestDb().update(organizations).set({ status: 'active' }).where(eq(organizations.id, first.orgId));
    await due(row);
    await runPolicyWindowStep();
    await expectStarted(row);
  });

  runDb('while another path holds the person who made the deployment, nothing waits for it and the devices are checked again in 5 minutes', async () => {
    const { id, rows } = await deploy('waiting', 'waiting');
    await getTestDb().update(softwareDeployments).set({ createdBy: actorId }).where(eq(softwareDeployments.id, id));
    await getTestDb().transaction(async (tx) => {
      // As a sign-out or a new token does.
      await tx.execute(sql`SELECT id FROM users WHERE id = ${actorId}::uuid FOR UPDATE`);
      expect(await endsWithoutWaiting(() => runPolicyWindowStep())).toEqual({ read: 2, started: 0, ended: 0 });
    });
    expect(stops.reports).toEqual([{ started: 0, ended: 0, waiting: 2 }]);
    for (const row of rows) {
      await expectNoCommand(row);
      expectMinutes((await result(row.resultId)).windowNextCheckAt, 5);
      await due(row);
    }
    await runPolicyWindowStep();
    for (const row of rows) expect((await expectStarted(row)).command.createdBy).toBe(actorId);
  });

  runDb('only the devices of its own organization and with an open window start; each site has its own', async () => {
    const { rows } = await deploy({ state: 'waiting', site: 0 }, { state: 'waiting', site: 1 });
    await createWindowPolicy({ owner: { orgId: first.orgId }, target: { level: 'site', id: first.siteIds[1] }, settings: daily(ahead(5 * HOUR), 1) });
    expect(await runPolicyWindowStep()).toEqual({ read: 2, started: 1, ended: 0 });
    await expectStarted(rows[0]!);
    await expectNoCommand(rows[1]!);
  });
});

describe('an earlier install', () => {
  const again = { retryCount: 1, windowNextCheckAt: ago(MINUTE) };

  runDb('the retry after mark as failed waits twice the timeout, and the page\'s reason is kept', async () => {
    const { rows } = await deploy('handed_over');
    const row = rows[0]!;
    await setCommand(row.commandId!, { status: 'failed', completedAt: new Date(), result: { status: 'timeout', timedOutBy: 'operator', reason: 'operator_marked_failed' }, executedAt: ago(HOUR) });
    await setRow(row.resultId, again);
    const { earliestSafeStart } = await import('../../services/softwareDeploymentLifecycle');
    const safe = earliestSafeStart(await result(row.resultId), await command(row.commandId!))!;
    expect(safe.getTime()).toBeGreaterThan(Date.now() + 15 * MINUTE);
    await runPolicyWindowStep();
    expect(await commandsOf(row.deviceId)).toHaveLength(1);
    const after = await result(row.resultId);
    expect(after.windowNextCheckAt).toEqual(safe);
    expect(after.windowClosesAt! > new Date()).toBe(true);
    expect(await reasonOf(row)).toBe('earlier_install_may_run');

    await setCommand(row.commandId!, { executedAt: ago(2 * DAY) });
    await due(row);
    await runPolicyWindowStep();
    await expectStarted(row, 1);
  });

  runDb('when its window ends before the install may start, the check at the end finds the next opening and starts nothing', async () => {
    const { rows } = await deploy('handed_over');
    const row = rows[0]!;
    await setCommand(row.commandId!, { status: 'failed', completedAt: new Date(), result: { status: 'timeout', timedOutBy: 'operator', reason: 'operator_marked_failed' }, executedAt: ago(MINUTE) });
    await setRow(row.resultId, again);
    const { earliestSafeStart } = await import('../../services/softwareDeploymentLifecycle');
    const safe = earliestSafeStart(await result(row.resultId), await command(row.commandId!))!;
    // Open for 30 minutes more, every day; the earlier install may run for longer. A window begins at a whole minute.
    await setWindow(daily(ago(30 * MINUTE), 1));
    await runPolicyWindowStep();
    const held = await result(row.resultId);
    expectMinutes(held.windowClosesAt, 29, 30);
    expect(held.windowClosesAt! < safe).toBe(true);
    expect(held.windowNextCheckAt).toEqual(held.windowClosesAt);
    expect(await reasonOf(row)).toBe('earlier_install_may_run');

    // That check, with the window over since a minute.
    await setWindow(daily(ago(HOUR + MINUTE), 1));
    await due(row);
    expect(await runPolicyWindowStep()).toEqual({ read: 1, started: 0, ended: 0 });
    expect(await commandsOf(row.deviceId)).toHaveLength(1);
    const next = await result(row.resultId);
    expect(next).toMatchObject({ status: 'pending', retryCount: 1 });
    expectMinutes(next.windowOpensAt, 23 * 60 - 2, 23 * 60 - 1);
    expectMinutes(next.windowNextCheckAt, 10, 15);
    expect(await reasonOf(row)).toBeNull();

    // A window that opens before the safe start still starts nothing.
    await setWindow(daily(ago(MINUTE), 3));
    await due(row);
    expect(await runPolicyWindowStep()).toEqual({ read: 1, started: 0, ended: 0 });
    expect(await commandsOf(row.deviceId)).toHaveLength(1);
    expect((await result(row.resultId)).windowNextCheckAt).toEqual(safe);
  });

  runDb('a success of it is never followed by a second install: the sweep completes the row', async () => {
    const { rows } = await deploy('completed');
    const row = rows[0]!;
    await setRow(row.resultId, { ...again, status: 'pending', completedAt: null, exitCode: null });
    await runPolicyWindowStep();
    expect(await commandsOf(row.deviceId)).toHaveLength(1);
    expectMinutes((await result(row.resultId)).windowNextCheckAt, 5);
    await sweepPolicyWindowRows();
    expect(await result(row.resultId)).toMatchObject({ status: 'completed', windowNextCheckAt: null });
  });

  // The accepted rare case (§2.5): nobody knows whether the device has the first one, so a second can follow at once.
  runDb('one that was sent once and given back does not hold a retry up', async () => {
    const { id, rows } = await deploy('sent_once');
    const row = rows[0]!;
    await setRow(row.resultId, { status: 'failed', completedAt: new Date() });
    await inOrg(() => retryHere(id));
    expect(await command(row.commandId!)).toMatchObject({ status: 'failed', result: { status: 'timeout', reason: 'attempt_ended' } });
    await runPolicyWindowStep();
    await expectStarted(row, 1);
  });
});

describe('errors and refusals', () => {
  runDb('a device that comes back with an error is checked again in 5 minutes, and the others start', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { rows } = await deploy('waiting', 'waiting', 'waiting');
    const bad = rows[1]!;
    stops.commandQueued = async (deviceId) => { if (deviceId === bad.deviceId) await db.execute(sql`SELECT 'x'::int`); };
    expect(await runPolicyWindowStep()).toEqual({ read: 3, started: 2, ended: 0 });
    await expectNoCommand(bad);
    const after = await result(bad.resultId);
    expect(after).toMatchObject({ status: 'pending', deviceCommandId: null, dispatchedAt: null, errorMessage: null, retryCount: 0 });
    expectMinutes(after.windowNextCheckAt, 5);
    await expectStarted(rows[0]!);
    await expectStarted(rows[2]!);

    stops.commandQueued = undefined;
    await due(bad);
    await runPolicyWindowStep();
    await expectStarted(bad);
  });

  runDb('an error of the whole start sends nothing and moves its devices 5 minutes', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const row = await waiting();
    stops.queued = async () => { throw new Error('the fan-out broke'); };
    expect(await runPolicyWindowStep()).toEqual({ read: 1, started: 0, ended: 0 });
    await expectNoCommand(row);
    const after = await result(row.resultId);
    expect(after).toMatchObject({ status: 'pending', deviceCommandId: null, dispatchedAt: null });
    expectMinutes(after.windowNextCheckAt, 5);
  });

  runDb('a refusal ends the row with its reason', async () => {
    const row = await waiting();
    // The download address is refused for every device.
    await getTestDb().update(softwareVersions).set({ downloadUrl: null, s3Key: null }).where(eq(softwareVersions.id, first.versionId));
    await getTestDb().update(softwareDeployments).set({ dependencyFingerprint: await fingerprintOfPackage() }).where(eq(softwareDeployments.id, row.deploymentId));
    expect(await runPolicyWindowStep()).toEqual({ read: 1, started: 0, ended: 1 });
    const after = await result(row.resultId);
    expect(after).toMatchObject({ status: 'failed', windowNextCheckAt: null, errorMessage: expect.stringMatching(/\w/), dispatchedAt: null });
    await expectNoCommand(row);
  });

  runDb('when the package changed, the started and the waiting devices end and an install on its way goes on', async () => {
    const { id, rows } = await deploy('waiting', 'waiting', 'handed_over', 'completed');
    await setRow(rows[1]!.resultId, { windowNextCheckAt: ahead(DAY) });
    await getTestDb().update(softwareVersions).set({ downloadUrl: 'https://example.invalid/other.exe' }).where(eq(softwareVersions.id, first.versionId));
    const other = (await deploy('waiting')).rows[0]!;
    expect(await runPolicyWindowStep()).toEqual({ read: 2, started: 1, ended: 2 });
    for (const row of rows.slice(0, 2)) {
      expect(await result(row.resultId)).toMatchObject({
        status: 'failed', errorMessage: expect.stringMatching(/changed/i), windowNextCheckAt: null, completedAt: expect.any(Date),
      });
      await expectNoCommand(row);
    }
    expect((await result(rows[2]!.resultId)).status).toBe('pending');
    expect((await command(rows[2]!.commandId!)).status).toBe('sent');
    expect((await result(rows[3]!.resultId)).status).toBe('completed');
    expect((await deployment(id)).dispatchedAt).not.toBeNull();
    await expectStarted(other);
  });
});

describe('when the package changed and somebody holds a waiting device', () => {
  runDb('the rest ends in the next minute', async () => {
    const { rows } = await deploy('waiting', 'waiting', 'waiting');
    const held = rows[2]!;
    await setRow(held.resultId, { windowNextCheckAt: ahead(DAY) });
    await getTestDb().update(softwareVersions).set({ downloadUrl: 'https://example.invalid/other.exe' }).where(eq(softwareVersions.id, first.versionId));
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM deployment_results WHERE id = ${held.resultId}::uuid FOR UPDATE`);
      expect(await endsWithoutWaiting(() => runPolicyWindowStep())).toEqual({ read: 2, started: 0, ended: 1 });
    });
    expect(await runPolicyWindowStep()).toEqual({ read: 1, started: 0, ended: 2 });
    for (const row of rows) {
      expect((await result(row.resultId)).status).toBe('failed');
      await expectNoCommand(row);
    }
  });
});

describe('when the package changed and an earlier install succeeded', () => {
  runDb('that device does not end as failed: it waits for the sweep, which completes it', async () => {
    const { id, rows } = await deploy('handed_over', 'waiting');
    const [installed, other] = [rows[0]!, rows[1]!];
    // Marked as failed by a person, retried, and then the first attempt answers after all.
    await setCommand(installed.commandId!, { status: 'failed', completedAt: new Date(), result: { status: 'timeout', timedOutBy: 'operator', reason: 'operator_marked_failed' } });
    await setRow(installed.resultId, { status: 'failed', completedAt: new Date() });
    await inOrg(() => retryHere(id));
    await setCommand(installed.commandId!, { status: 'completed', result: { status: 'completed', exitCode: 0 } });
    await setRow(installed.resultId, { windowNextCheckAt: ahead(DAY) });
    await getTestDb().update(softwareVersions).set({ downloadUrl: 'https://example.invalid/other.exe' }).where(eq(softwareVersions.id, first.versionId));

    expect(await runPolicyWindowStep()).toEqual({ read: 1, started: 0, ended: 1 });
    expect(stops.reports).toEqual([{ started: 0, ended: 1, waiting: 1 }]);
    expect(await result(other.resultId)).toMatchObject({ status: 'failed', errorMessage: expect.stringMatching(/changed/i) });
    const left = await result(installed.resultId);
    expect(left).toMatchObject({ status: 'pending', retryCount: 1, errorMessage: null, completedAt: null });
    expectMinutes(left.windowNextCheckAt, 5);
    await sweepPolicyWindowRows();
    expect(await result(installed.resultId)).toMatchObject({ status: 'completed', windowNextCheckAt: null });
    expect(await commandsOf(installed.deviceId)).toHaveLength(1);
  });
});

// ── Both arrivals ───────────────────────────────────────────────────────────

describe('both arrivals', () => {
  /** The other path first, held open with its locks. The start waits for the deployment until that one commits. */
  async function otherFirst(path: () => Promise<unknown>) {
    const one = await holdOpen(path);
    const [running] = await startUntilItWaits(() => runPolicyWindowStep());
    await one.release();
    return running!;
  }

  runDb('start and cancel, the start first: the cancel takes the queued command', async () => {
    const row = await waiting();
    const one = await startHeldOpen();
    const [cancelled] = await startUntilItWaits(() => inOrg(() => cancelHere(row.deploymentId)));
    await one.finish();
    expect((await cancelled!).body).toMatchObject({ cancelledWaiting: 0, cancelledQueued: 1, alreadyHandedOver: 0 });
    expect((await result(row.resultId)).status).toBe('cancelled');
    expect((await commandsOf(row.deviceId)).map(({ status }) => status)).toEqual(['cancelled']);
    expect(await heartbeat(row.deviceId)).toEqual([]);
  });

  runDb('start and cancel, the cancel first: nothing is queued', async () => {
    const row = await waiting();
    await otherFirst(() => cancelHere(row.deploymentId));
    expect((await result(row.resultId)).status).toBe('cancelled');
    await expectNoCommand(row);
  });

  runDb('start and retry, the start first: the failed device waits behind it and starts alone', async () => {
    const { id, rows } = await deploy('waiting', 'failed');
    const one = await startHeldOpen();
    const [retried] = await startUntilItWaits(() => inOrg(() => retryHere(id)));
    await one.finish();
    expect((await retried!).body).toEqual({ retriedDeviceIds: [rows[1]!.deviceId], skippedDeviceIds: [] });
    await expectStarted(rows[0]!);
    await runPolicyWindowStep();
    await expectStarted(rows[1]!, 1);
    await expectStarted(rows[0]!);
  });

  runDb('start and retry, the retry first: each device starts once', async () => {
    const { id, rows } = await deploy('waiting', 'failed');
    await otherFirst(() => retryHere(id));
    await runPolicyWindowStep();
    await expectStarted(rows[0]!);
    await expectStarted(rows[1]!, 1);
  });

  const LEAVE: Record<string, { path: (deviceId: string) => Promise<unknown>; text: string | null }> = {
    move: { path: moveHere, text: ENDED_BECAUSE.moved_org },
    decommission: { path: decommissionHere, text: ENDED_BECAUSE.decommissioned },
    delete: { path: deleteHere, text: null },
  };
  for (const [name, { path, text }] of Object.entries(LEAVE)) {
    runDb(`start and ${name}, the start first: it waits, and ends the queued install`, async () => {
      const { rows } = await deploy('waiting', 'waiting');
      const one = await startHeldOpen();
      const [leaving] = await startUntilItWaits(() => withSystemDbAccessContext(() => path(rows[0]!.deviceId)));
      expect(await one.finish()).toEqual({ read: 2, started: 2, ended: 0 });
      await leaving!;
      if (text === null) expect(await result(rows[0]!.resultId)).toBeUndefined();
      else expect((await result(rows[0]!.resultId)).status).toBe('cancelled');
      expect((await commandsOf(rows[0]!.deviceId)).filter(({ status, type }) => type === 'software_install' && status === 'pending')).toEqual([]);
      await expectStarted(rows[1]!);
    });

    runDb(`start and ${name}, the ${name} first: that device gets no command, and the other one starts without waiting`, async () => {
      const { rows } = await deploy('waiting', 'waiting');
      const leaving = await holdOpen(() => path(rows[0]!.deviceId));
      expect(await endsWithoutWaiting(() => runPolicyWindowStep())).toEqual({ read: 2, started: 1, ended: 0 });
      await leaving.release();
      await runPolicyWindowStep();
      expect((await commandsOf(rows[0]!.deviceId)).filter(({ type }) => type === 'software_install')).toEqual([]);
      if (text === null) expect(await result(rows[0]!.resultId)).toBeUndefined();
      else expect(await result(rows[0]!.resultId)).toMatchObject({ status: 'cancelled', errorMessage: text });
      await expectStarted(rows[1]!);
    });
  }

  runDb('a device that changed its organization between the read and the start gets no command', async () => {
    const { rows } = await deploy('waiting', 'waiting');
    stops.beforeStart = async () => { await withSystemDbAccessContext(() => moveHere(rows[0]!.deviceId)); };
    expect(await runPolicyWindowStep()).toEqual({ read: 2, started: 1, ended: 0 });
    await expectNoCommand(rows[0]!);
    expect(await result(rows[0]!.resultId)).toMatchObject({ status: 'cancelled', errorMessage: ENDED_BECAUSE.moved_org });
    await expectStarted(rows[1]!);
  });

  runDb('the start queues only for devices of the deployment\'s organization', async () => {
    const { rows } = await deploy('waiting', 'waiting');
    // The row still waits, as when the move had left it.
    stops.beforeStart = async () => {
      await getTestDb().update(devices).set({ orgId: second.orgId, siteId: second.siteIds[0] }).where(eq(devices.id, rows[0]!.deviceId));
    };
    expect(await runPolicyWindowStep()).toEqual({ read: 2, started: 1, ended: 0 });
    await expectNoCommand(rows[0]!);
    expect((await expectStarted(rows[1]!)).command.submittedOrgId).toBe(first.orgId);
    stops.beforeStart = undefined;
    await runPolicyWindowStep();
    expect(await result(rows[0]!.resultId)).toMatchObject({ status: 'cancelled', errorMessage: ENDED_BECAUSE.moved_org });
  });

  /** A queued install whose deadline has passed: the reaper gives the device back to waiting. */
  async function lateInstall() {
    const { id, rows } = await deploy('waiting', 'queued');
    await setCommand(rows[1]!.commandId!, { deliverBy: ago(MINUTE), createdAt: ago(DAY) });
    return { id, waits: rows[0]!, late: rows[1]! };
  }
  runDb('start and the reaper\'s return, the start first: neither waits for the other', async () => {
    const { waits, late } = await lateInstall();
    const one = await startHeldOpen();
    await endsWithoutWaiting(reap);
    await one.finish();
    await expectStarted(waits);
    expect(await result(late.resultId)).toMatchObject({ status: 'pending', retryCount: 1, windowNextCheckAt: expect.any(Date) });
    await runPolicyWindowStep();
    await expectStarted(late, 1);
    await expectStarted(waits);
  });

  runDb('start and the reaper\'s return, the reaper first: the device starts once, in the next minute', async () => {
    const { waits, late } = await lateInstall();
    const reaping = await holdOpen(() => reapStaleSoftwareInstallCommands());
    await endsWithoutWaiting(() => runPolicyWindowStep());
    await reaping.release();
    await runPolicyWindowStep();
    await expectStarted(waits);
    await expectStarted(late, 1);
  });

  runDb('start and the sweep, the start first: the sweep does not wait and leaves the row', async () => {
    const row = await waiting();
    const one = await startHeldOpen();
    await endsWithoutWaiting(() => sweepPolicyWindowRows());
    await one.finish();
    await expectStarted(row);
    await sweepPolicyWindowRows();
    await expectStarted(row);
  });

  runDb('start and the sweep, the sweep first: a row that it completes gets no second install', async () => {
    const { rows } = await deploy('completed');
    await setRow(rows[0]!.resultId, { status: 'pending', completedAt: null, retryCount: 1, windowNextCheckAt: ago(MINUTE) });
    // Between the read and the start, which then finds the row done.
    stops.beforeStart = async () => { await sweepPolicyWindowRows(); };
    expect(await runPolicyWindowStep()).toEqual({ read: 1, started: 0, ended: 0 });
    expect((await result(rows[0]!.resultId)).status).toBe('completed');
    expect(await commandsOf(rows[0]!.deviceId)).toHaveLength(1);
  });

  runDb('a heartbeat of the device is not held up by an open start, and holds none up', async () => {
    const row = await waiting();
    const one = await startHeldOpen();
    const beat = () => getTestDb().update(devices).set({ lastSeenAt: new Date() }).where(eq(devices.id, row.deviceId));
    await endsWithoutWaiting(beat);
    expect(await endsWithoutWaiting(() => heartbeat(row.deviceId))).toEqual([]);
    await one.finish();
    expect((await heartbeat(row.deviceId)).map(({ id }) => id)).toEqual([(await expectStarted(row)).command.id]);

    const next = await waiting();
    await getTestDb().transaction(async (tx) => {
      await tx.update(devices).set({ lastSeenAt: new Date() }).where(eq(devices.id, next.deviceId));
      await endsWithoutWaiting(() => runPolicyWindowStep());
    });
    await expectStarted(next);
  });
});

describe('a merge of the organization beside a start: neither is aborted', () => {
  let drain: string | undefined;
  beforeEach(() => { drain = process.env.ORG_MERGE_FENCE_DRAIN_MS; process.env.ORG_MERGE_FENCE_DRAIN_MS = '0'; });
  afterEach(() => {
    if (drain === undefined) delete process.env.ORG_MERGE_FENCE_DRAIN_MS;
    else process.env.ORG_MERGE_FENCE_DRAIN_MS = drain;
  });
  const merge = () => executeOrgMerge({
    loserOrgId: first.orgId, survivorOrgId: second.orgId, partnerId, performedBy: actorId, performedByEmail: 'window-start@example.com',
  });

  runDb('the start first: the merge waits for it and moves the deployment with its command', async () => {
    const { id, rows } = await deploy('waiting', 'waiting');
    const one = await startHeldOpen();
    const [merging] = await startUntilItWaits(merge);
    expect(await one.finish()).toEqual({ read: 2, started: 2, ended: 0 });
    await merging!;
    for (const row of rows) await expectStarted(row);
    expect((await deployment(id)).orgId).toBe(second.orgId);
  }, 60_000);

  runDb('the start first: no merge can fence the organization before the start ends', async () => {
    const row = await waiting();
    const one = await startHeldOpen();
    const fence = () => getTestDb().update(organizations).set({ status: 'merging' }).where(eq(organizations.id, first.orgId)).returning();
    const [fencing] = await startUntilItWaits(fence);
    await one.finish();
    expect(await fencing!).toHaveLength(1);
    await expectStarted(row);
  });

  runDb('the merge first: nothing is queued while it runs, and the device starts afterwards in the other organization', async () => {
    const { id, rows } = await deploy('waiting');
    const row = rows[0]!;
    // It holds both organizations, as its second part does.
    const fence = await holdOpen(async () => {
      await db.update(organizations).set({ status: 'merging' }).where(eq(organizations.id, first.orgId));
    });
    expect(await endsWithoutWaiting(() => runPolicyWindowStep())).toEqual({ read: 1, started: 0, ended: 0 });
    await expectNoCommand(row);
    expectMinutes((await result(row.resultId)).windowNextCheckAt, 5);
    await fence.release();
    await getTestDb().update(organizations).set({ status: 'active' }).where(eq(organizations.id, first.orgId));
    await merge();
    expect((await deployment(id)).orgId).toBe(second.orgId);
    await due(row);
    await runPolicyWindowStep();
    expect((await expectStarted(row)).command.submittedOrgId).toBe(second.orgId);
  }, 60_000);
});

// ── Many devices ────────────────────────────────────────────────────────────

describe('with many waiting devices', () => {
  runDb('neither the step nor the sweep reads the rows of the other schedules', async () => {
    const MANY = 2000;
    const { id, rows } = await deploy('waiting');
    const model = rows[0]!.deviceId;
    await getTestDb().transaction(async (tx) => {
      // Devices without what their triggers make of them: only their number matters here.
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.execute(sql`
        INSERT INTO devices SELECT copy.* FROM devices d CROSS JOIN generate_series(1, ${MANY}) n
          CROSS JOIN LATERAL jsonb_populate_record(d, jsonb_build_object('id', gen_random_uuid(), 'hostname', 'many-' || n,
            'agent_id', md5('a' || n) || md5('b' || n), 'agent_token_hash', md5('t' || n))) copy
         WHERE d.id = ${model}::uuid`);
      await tx.execute(sql`
        WITH other AS (
          INSERT INTO software_deployments (org_id, name, software_version_id, deployment_type, target_type, schedule_type)
          SELECT org_id, 'other', software_version_id, deployment_type, target_type, 'scheduled' FROM software_deployments WHERE id = ${id}::uuid RETURNING id)
        INSERT INTO deployment_results (deployment_id, device_id, status)
        SELECT other.id, devices.id, 'pending' FROM other, devices WHERE devices.id <> ${model}::uuid`);
      await tx.execute(sql`
        INSERT INTO deployment_results (deployment_id, device_id, status, window_next_check_at, window_wait_until)
        SELECT ${id}::uuid, id, 'pending', now() + interval '9 minutes', now() + interval '35 days' FROM devices WHERE id <> ${model}::uuid`);
    });
    for (const table of ['deployment_results', 'devices', 'software_deployments']) await getTestDb().execute(sql.raw(`ANALYZE ${table}`));
    for (const [read, most] of [[dueRows(null, 500), 10], [rowsToSweep(null, 500), MANY + 1]] as const) {
      const plan = Array.from(await withSystemDbAccessContext(() => db.execute<Record<string, string>>(sql`EXPLAIN (ANALYZE, TIMING OFF) ${read}`)))
        .map((line) => Object.values(line)[0]!).join('\n');
      expect(plan).not.toContain('Seq Scan on deployment_results');
      expect(Math.max(0, ...[...plan.matchAll(/Rows Removed by Filter: (\d+)/g)].map(([, count]) => Number(count))), plan).toBeLessThanOrEqual(most);
    }
  }, 60_000);
});

// ── The connections ─────────────────────────────────────────────────────────

describe('the connections of a start', () => {
  const env = { ...process.env };
  let fresh: typeof import('../../db') | null = null;
  afterEach(async () => {
    if (fresh) await Promise.race([fresh.closeDb(), new Promise((resolve) => { setTimeout(resolve, 3000); })]);
    fresh = null;
    process.env = { ...env };
    vi.resetModules();
  });

  for (const refused of [false, true]) {
    runDb(`a start finishes with a pool of its own connection plus one${refused ? ', also when the partner may not install' : ''}`, async () => {
      const { rows } = await deploy('waiting', 'waiting', 'waiting');
      await getTestDb().update(softwareDeployments).set({ createdBy: actorId }).where(eq(softwareDeployments.id, rows[0]!.deploymentId));
      if (refused) await getTestDb().execute(sql`UPDATE partners SET trust_state = 'restricted' WHERE id = ${partnerId}::uuid`);
      // A mock keeps the modules of the shared pool.
      for (const module of ['deviceWindows', 'policyWindowStart', 'softwareDeployment', 'dispatchDeviceCommand', 'agentCommandRelay']) vi.doUnmock(`../../services/${module}`);
      vi.resetModules();
      Object.assign(process.env, { DB_POOL_MAX: '2', DB_POOL_ACQUIRE_TIMEOUT_MS: '2000', DB_POOL_INTERACTIVE_RESERVE: '0', IS_HOSTED: 'true', PARTNER_TRUST_MODE: refused ? 'enforce' : 'off' });
      fresh = await import('../../db');
      const { runPolicyWindowStep: step } = await import('../../jobs/policyWindowStarts');
      const audits = () => getTestDb().$count(auditLogs);
      const before = await audits();
      expect(await step()).toEqual(refused ? { read: 3, started: 0, ended: 3 } : { read: 3, started: 3, ended: 0 });
      for (const row of rows) {
        if (refused) expect(await result(row.resultId)).toMatchObject({ status: 'failed', errorMessage: expect.stringMatching(/\w/), windowNextCheckAt: null });
        else await expectStarted(row);
      }
      // One audit entry for each device, written beside the start or after it. The pool closes only then.
      await expect.poll(async () => (await audits()) - before, { timeout: 10_000 }).toBeGreaterThanOrEqual(3);
    }, 60_000);
  }
});

// ── The person who started it ───────────────────────────────────────────────

describe('the person who started the deployment', () => {
  runDb('loses only the permission, and stays an active member: the later device ends as cancelled, and says why', async () => {
    const person = await createUser({
      partnerId, email: 'member@example.com', withMembership: true, membershipPermissions: [{ resource: 'devices', action: 'execute' }],
    });
    const { id, rows } = await deploy('waiting', 'waiting');
    await getTestDb().update(softwareDeployments).set({ createdBy: person.id }).where(eq(softwareDeployments.id, id));
    await setRow(rows[1]!.resultId, { windowNextCheckAt: ahead(HOUR) });
    await runPolicyWindowStep();
    expect(await heartbeat(rows[0]!.deviceId)).toHaveLength(1);

    const reader = await createRole({ scope: 'partner', partnerId });
    await grantRolePermissions(reader.id, [{ resource: 'devices', action: 'read' }]);
    await getTestDb().update(partnerUsers).set({ roleId: reader.id }).where(eq(partnerUsers.userId, person.id));
    await clearPermissionCache(person.id);
    await due(rows[1]!);
    await runPolicyWindowStep();
    await expectStarted(rows[1]!);
    expect(await heartbeat(rows[1]!.deviceId)).toEqual([]);
    expect(await result(rows[1]!.resultId)).toMatchObject({
      status: 'cancelled', errorMessage: cancelledMessage('scope_changed'), windowNextCheckAt: null,
    });
    expect((await getTestDb().select().from(users).where(eq(users.id, person.id)))[0]!.status).toBe('active');
  });

  runDb('lost the permission: each later device ends as cancelled, and says why; no install runs', async () => {
    const person = await createUser({
      partnerId, email: 'installer@example.com', withMembership: true, membershipPermissions: [{ resource: 'devices', action: 'execute' }],
    });
    const { id, rows } = await deploy('waiting', 'waiting');
    await getTestDb().update(softwareDeployments).set({ createdBy: person.id }).where(eq(softwareDeployments.id, id));
    await setRow(rows[1]!.resultId, { windowNextCheckAt: ahead(HOUR) });
    await runPolicyWindowStep();
    const firstCommand = (await expectStarted(rows[0]!)).command;
    expect(firstCommand.createdBy).toBe(person.id);
    expect((await heartbeat(rows[0]!.deviceId)).map((claimed) => claimed.id)).toEqual([firstCommand.id]);

    await getTestDb().delete(partnerUsers).where(eq(partnerUsers.userId, person.id));
    await getTestDb().update(users).set({ status: 'disabled' }).where(eq(users.id, person.id));
    await due(rows[1]!);
    await runPolicyWindowStep();
    expect(await heartbeat(rows[1]!.deviceId)).toEqual([]);
    expect(await result(rows[1]!.resultId)).toMatchObject({
      status: 'cancelled', errorMessage: expect.stringMatching(/the person/), windowNextCheckAt: null,
    });
    await runPolicyWindowStep();
    expect(await commandsOf(rows[1]!.deviceId)).toHaveLength(1);
    expect((await result(rows[0]!.resultId)).status).toBe('pending');
  });
});

// ── From waiting to finished ────────────────────────────────────────────────

describe('a whole deployment', () => {
  const pastLimit = async () => {
    const metric = await metricsRegistry.getSingleMetric('breeze_policy_window_rows_past_limit_total')!.get();
    return metric.values.reduce((sum, { value }) => sum + value, 0);
  };

  runDb('runs from waiting to finished over two windows, with a device that is offline in the first', async () => {
    const before = await pastLimit();
    const { id, rows } = await deploy('waiting', 'waiting');
    const [online, offline] = rows as [Row, Row];
    await setWindow(daily(ahead(2 * HOUR), 3));
    await runSoftwareDeploymentSchedulerTick();
    for (const row of rows) await expectNoCommand(row);

    // The first window: one device takes its install, the other one is not there.
    await setWindow(daily(ago(HOUR), 3));
    for (const row of rows) await due(row);
    await runSoftwareDeploymentSchedulerTick();
    const one = (await expectStarted(online)).command;
    const missed = (await expectStarted(offline)).command;
    expect((await heartbeat(online.deviceId)).map((claimed) => claimed.id)).toEqual([one.id]);
    await answers(online, one.id, { status: 'completed', exitCode: 0, stdout: 'installed' });
    expect((await result(online.resultId)).status).toBe('completed');

    // It closes: nothing starts, and the deadline gives the device back.
    await setWindow(daily(ahead(20 * HOUR), 3));
    await setCommand(missed.id, { deliverBy: ago(MINUTE) });
    await reap();
    await sweepPolicyWindowRows();
    expect(await result(offline.resultId)).toMatchObject({ status: 'pending', retryCount: 1, windowNextCheckAt: expect.any(Date) });
    await runSoftwareDeploymentSchedulerTick();
    expect(await commandsOf(offline.deviceId)).toHaveLength(1);
    expect(await heartbeat(offline.deviceId)).toEqual([]);

    // The second window.
    await setWindow(daily(ago(HOUR), 3));
    await due(offline);
    await runSoftwareDeploymentSchedulerTick();
    const two = (await expectStarted(offline, 1)).command;
    expect((await heartbeat(offline.deviceId)).map((claimed) => claimed.id)).toEqual([two.id]);
    await answers(offline, two.id, { status: 'completed', exitCode: 0, stdout: 'installed' });
    expect(await result(offline.resultId)).toMatchObject({ status: 'completed', retryCount: 1, windowNextCheckAt: null });

    await reap();
    await sweepPolicyWindowRows();
    expect(await runSoftwareDeploymentSchedulerTick()).toEqual({ claimed: 0, skipped: 0, errors: 0 });
    expect((await commandsOf(online.deviceId)).length + (await commandsOf(offline.deviceId)).length).toBe(3);
    expect((await deployment(id)).dispatchedAt).not.toBeNull();
    expect(await pastLimit()).toBe(before);
    expect(before).toBe(0);
  });
});
