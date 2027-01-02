/**
 * Removal outcomes on real Postgres as `breeze_app` (#8959 W3b).
 *
 * A removal run is created through the real `POST /software-inventory/remove`
 * route; its targets then move through the real seams: the agent-socket result
 * handler, the push claim, the cancel propagation, the stale reaper's
 * propagation and the inventory ingest. The row summary is read through its
 * real route; the drawer projection has its own device-suite file
 * (deviceListSoftwareRemovalProjection.integration.test.ts).
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import postgres from 'postgres';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../db', async (importOriginal) =>
  (await import('./softwareRemovalPushes.fixtures')).trackPushes(await importOriginal()));

import { softwareRemovalTitleKey, type SoftwareRemovalSummary, type SoftwareInventoryObservationV2 } from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import {
  deviceCommands,
  devices,
  organizationUsers,
  softwareInventory,
  softwareInventoryObservations,
  softwareComplianceStatus,
  softwarePolicies,
  softwareRemovalRunTargets,
  softwareRemovalRuns,
} from '../../db/schema';
import { propagateTimedOutDeviceCommand } from '../../jobs/staleCommandReaper';
import { createAgentWsHandlers } from '../../routes/agentWs';
import { softwareInventoryRemovalRoutes } from '../../routes/softwareInventoryRemoval';
import { cancelDeviceCommands } from '../../services/commandCancelPropagation';
import { claimPendingCommandForDelivery, releaseClaimedCommandDelivery } from '../../services/commandDispatch';
import { clearPermissionCache } from '../../services/permissions';
import { ingestSoftwareInventoryReport } from '../../services/softwareInventoryObservations';
import { repairRemovalTargets, settleRemovalTarget, settleRemovalTargetsFromInventory } from '../../services/softwareRemoval/outcomes';
import { moveDeviceOrgInTransaction } from '../../services/deviceOrgMove/moveDeviceOrgInTransaction';
import { createDevice, createOrganization, createSite, deviceAgentId, setupTestEnvironment, type TestEnvironment } from './db-utils';
import { getTestDb } from './setup';
import { afterPushes } from './softwareRemovalPushes.fixtures';

const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

const permissions = [
  { resource: 'devices', action: 'execute' },
  { resource: 'devices', action: 'read' },
];

type Fixture = {
  env: TestEnvironment;
  orgId: string;
  title: string;
  vendor: string;
  one: string;
  two: string;
  other: string;
};

async function installs(orgId: string, rows: Array<{ deviceId: string; name: string; vendor?: string | null; version?: string | null }>) {
  await getTestDb().insert(softwareInventory).values(rows.map((r) => ({
    orgId, deviceId: r.deviceId, name: r.name, vendor: r.vendor ?? null, version: r.version ?? null,
  })));
}

async function seed(): Promise<Fixture> {
  const sfx = randomUUID().slice(0, 8);
  const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: permissions, sessionWithSecondFactor: true });
  const orgId = env.organization.id;
  const title = `Example App ${sfx}`;
  const vendor = 'Example';
  const one = (await createDevice({ orgId, siteId: env.site.id, hostname: `rm-one-${sfx}` })).id;
  const two = (await createDevice({ orgId, siteId: env.site.id, hostname: `rm-two-${sfx}` })).id;
  const other = (await createDevice({ orgId, siteId: env.site.id, hostname: `rm-other-${sfx}` })).id;
  await installs(orgId, [
    { deviceId: one, name: title, vendor, version: '1.0' },
    { deviceId: two, name: title, vendor, version: '1.0' },
    { deviceId: two, name: title, vendor, version: '2.0' },
    { deviceId: other, name: title, vendor, version: '1.0' },
  ]);
  return { env, orgId, title, vendor, one, two, other };
}

function call(env: TestEnvironment, method: 'GET' | 'POST', path: string, body?: unknown) {
  const app = new Hono().route('/software-inventory', softwareInventoryRemovalRoutes);
  return afterPushes(app.request(path, {
    method,
    headers: { Authorization: `Bearer ${env.token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

async function remove(f: Fixture, deviceIds: string[], title: { name: string; vendor?: string } = { name: f.title, vendor: f.vendor }): Promise<string> {
  const res = await call(f.env, 'POST', '/software-inventory/remove', { orgId: f.orgId, ...title, deviceIds });
  expect(res.status, await res.clone().text()).toBe(200);
  const body = await res.json() as { runs: Array<{ runId: string }> };
  return body.runs[0]!.runId;
}

async function run(runId: string) {
  const [row] = await getTestDb().select().from(softwareRemovalRuns).where(eq(softwareRemovalRuns.id, runId));
  return row!;
}

async function target(runId: string, deviceId: string) {
  const [row] = await getTestDb().select().from(softwareRemovalRunTargets).where(and(
    eq(softwareRemovalRunTargets.runId, runId),
    eq(softwareRemovalRunTargets.targetDeviceUuid, deviceId),
  ));
  return row!;
}

async function commandsOf(runId: string, deviceId: string) {
  return getTestDb().select().from(deviceCommands).where(and(
    eq(deviceCommands.deviceId, deviceId),
    eq(deviceCommands.type, 'software_uninstall'),
    sql`${deviceCommands.payload} ->> 'removalRunId' = ${runId}`,
  ));
}

/** Sent four seconds ago, as long as a real uninstall takes. */
async function markSent(commandIds: string[]) {
  await getTestDb().update(deviceCommands).set({ status: 'sent', executedAt: new Date(Date.now() - 4000) })
    .where(inArray(deviceCommands.id, commandIds));
}

/** Drive the real agent-socket handler with one command_result frame. */
async function sendWsResult(
  f: Fixture, deviceId: string, commandId: string, body: Record<string, unknown>,
  owner: { orgId: string; siteId: string } = { orgId: f.orgId, siteId: f.env.site.id },
): Promise<void> {
  const agentId = await deviceAgentId(deviceId);
  const ws = { send: () => {} } as unknown as Parameters<ReturnType<typeof createAgentWsHandlers>['onMessage']>[1];
  const handlers = createAgentWsHandlers(agentId, {
    agentId,
    siteId: owner.siteId,
    installIncarnation: 1,
    deviceId,
    orgId: owner.orgId,
    partnerId: f.env.partner.id,
  });
  await handlers.onOpen({}, ws);
  await handlers.onMessage({ data: JSON.stringify({ type: 'command_result', commandId, ...body }) } as MessageEvent, ws);
  await handlers.onClose({}, ws);
}

const completed = { status: 'completed', exitCode: 0, stdout: 'removed' };

/** Fail every UPDATE of this run's targets (or only to one status), to prove a caught write failure. */
async function breakTargetWrites(runId: string, toStatus?: 'removed'): Promise<() => Promise<void>> {
  const fn = `w3b_break_${runId.replace(/-/g, '')}`;
  await getTestDb().execute(sql.raw(`
    CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'target write broken by test'; END $$;
    CREATE TRIGGER ${fn} BEFORE UPDATE ON software_removal_run_targets
      FOR EACH ROW WHEN (OLD.run_id = '${runId}'::uuid${toStatus ? ` AND NEW.status = '${toStatus}'` : ''}) EXECUTE FUNCTION ${fn}();
  `));
  return async () => {
    await getTestDb().execute(sql.raw(`DROP TRIGGER IF EXISTS ${fn} ON software_removal_run_targets; DROP FUNCTION IF EXISTS ${fn}();`));
  };
}

let f: Fixture;

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  f = await seed();
});

describe('results settle targets (Task 1)', () => {
  it('a success over the WebSocket sets the target uninstalled and completes the run', async () => {
    const runId = await remove(f, [f.one]);
    const [command] = await commandsOf(runId, f.one);
    await markSent([command!.id]);

    await sendWsResult(f, f.one, command!.id, completed);

    expect(await target(runId, f.one)).toMatchObject({ status: 'uninstalled', deviceCommandId: command!.id });
    expect(await run(runId)).toMatchObject({ status: 'completed', devicesRemoved: 1, devicesFailed: 0 });
    expect((await run(runId)).completedAt).not.toBeNull();
  });

  it('a failure over the WebSocket sets failed with the redacted reason', async () => {
    const runId = await remove(f, [f.one]);
    const [command] = await commandsOf(runId, f.one);
    await markSent([command!.id]);

    await sendWsResult(f, f.one, command!.id, {
      status: 'failed', exitCode: 1603, error: 'uninstaller exited with 1603 AKIAIOSFODNN7EXAMPLE',
    });

    const settled = await target(runId, f.one);
    expect(settled.status).toBe('failed');
    expect(settled.resultSummary).toContain('1603');
    expect(settled.resultSummary).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(await run(runId)).toMatchObject({ status: 'completed', devicesRemoved: 0, devicesFailed: 1 });
  });

  it('a failure whose reason is longer than the stored one keeps the agent\'s conclusion (#14839)', async () => {
    const runId = await remove(f, [f.one]);
    const [command] = await commandsOf(runId, f.one);
    await markSent([command!.id]);
    const attempt = String.raw`C:\Program Files\WindowsApps\winget.exe [uninstall --name Lab Stuck Tool --silent]: exit status 0x8a150030 (Uninstall failed with exit code: 1); `;

    await sendWsResult(f, f.one, command!.id, {
      status: 'failed',
      exitCode: 1,
      error: `failed to uninstall "Lab Stuck Tool": ${attempt.repeat(5)}registry fallback: declares no QuietUninstallString; refusing to guess silent switches`,
    });

    const settled = await target(runId, f.one);
    expect(settled.status).toBe('failed');
    expect(settled.resultSummary!.length).toBeLessThanOrEqual(500);
    expect(settled.resultSummary).toMatch(/^failed to uninstall "Lab Stuck Tool"/);
    expect(settled.resultSummary).toMatch(/refusing to guess silent switches$/);
  });

  it('a repeated result never double-counts', async () => {
    const runId = await remove(f, [f.one, f.other]);
    const [command] = await commandsOf(runId, f.one);
    await markSent([command!.id]);

    await sendWsResult(f, f.one, command!.id, completed);
    await sendWsResult(f, f.one, command!.id, completed);
    await asSystem(() => settleRemovalTarget(db, { runId, deviceId: f.one }));
    await asSystem(() => settleRemovalTarget(db, { runId, deviceId: f.one }));

    expect(await run(runId)).toMatchObject({ status: 'running', devicesRemoved: 1, devicesFailed: 0, devicesCancelled: 0 });
  });

  it('a device with two versions stays open until both uninstalls report', async () => {
    const runId = await remove(f, [f.two]);
    const commands = await commandsOf(runId, f.two);
    expect(commands).toHaveLength(2);
    await markSent(commands.map((c) => c.id));

    await sendWsResult(f, f.two, commands[0]!.id, completed);
    expect((await target(runId, f.two)).status).toBe('running');
    expect((await run(runId)).status).toBe('running');

    await sendWsResult(f, f.two, commands[1]!.id, completed);
    expect((await target(runId, f.two)).status).toBe('uninstalled');
    expect(await run(runId)).toMatchObject({ status: 'completed', devicesRemoved: 1 });
  });

  it('a result for a stopped run still records the target', async () => {
    const runId = await remove(f, [f.one, f.other]);
    const [claimed] = await commandsOf(runId, f.one);
    await markSent([claimed!.id]);

    const stop = await call(f.env, 'POST', '/software-inventory/removals/stop', { runIds: [runId] });
    expect(stop.status, await stop.clone().text()).toBe(200);
    expect(await target(runId, f.other)).toMatchObject({ status: 'cancelled' });
    expect(await run(runId)).toMatchObject({ status: 'stopped', devicesCancelled: 1 });

    await sendWsResult(f, f.one, claimed!.id, completed);

    expect((await target(runId, f.one)).status).toBe('uninstalled');
    const after = await run(runId);
    expect(after).toMatchObject({ status: 'stopped', devicesRemoved: 1, devicesCancelled: 1 });
    expect(after.completedAt).not.toBeNull();
  });

  it('a failing target write is caught: the result is still recorded and the command is not parked', async () => {
    const runId = await remove(f, [f.one]);
    const [command] = await commandsOf(runId, f.one);
    await markSent([command!.id]);
    const restore = await breakTargetWrites(runId);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await sendWsResult(f, f.one, command!.id, completed);
    } finally {
      error.mockRestore();
      await restore();
    }

    const [stored] = await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, command!.id));
    expect(stored!.status).toBe('completed');
    expect((await target(runId, f.one)).status).toBe('queued');
    // The next event re-derives it.
    await asSystem(() => settleRemovalTarget(db, { runId, deviceId: f.one }));
    expect((await target(runId, f.one)).status).toBe('uninstalled');
  });
});

describe('cancel, expiry, running (Task 2)', () => {
  it('a claimed run command sets running', async () => {
    const runId = await remove(f, [f.one]);
    const [command] = await commandsOf(runId, f.one);

    const claim = await claimPendingCommandForDelivery(command!.id);

    expect(claim.status).toBe('claimed');
    expect((await target(runId, f.one)).status).toBe('running');
    expect((await run(runId)).status).toBe('running');
  });

  it('a claim released back to pending (the socket write failed) returns the target to queued', async () => {
    const runId = await remove(f, [f.one]);
    const [command] = await commandsOf(runId, f.one);
    const claim = await claimPendingCommandForDelivery(command!.id);
    expect(claim.status).toBe('claimed');
    expect((await target(runId, f.one)).status).toBe('running');

    await releaseClaimedCommandDelivery(command!.id, (claim as { executedAt: Date }).executedAt);

    expect((await target(runId, f.one)).status).toBe('queued');
  });

  it('a cancelled run command sets cancelled and closes the run', async () => {
    const runId = await remove(f, [f.one]);
    const [command] = await commandsOf(runId, f.one);

    await asSystem(() => cancelDeviceCommands({
      where: and(eq(deviceCommands.id, command!.id), eq(deviceCommands.status, 'pending'))!,
      result: { status: 'cancelled', error: 'cancelled by test' },
    }));

    expect(await target(runId, f.one)).toMatchObject({ status: 'cancelled', resultSummary: 'cancelled by test' });
    expect(await run(runId)).toMatchObject({ status: 'completed', devicesCancelled: 1 });
  });

  it('an expired run command sets expired', async () => {
    const runId = await remove(f, [f.one]);
    const [command] = await commandsOf(runId, f.one);
    const at = new Date();
    const result = { status: 'timeout', reason: 'not_delivered_before_deadline', clock: 'delivery', error: 'Device did not reconnect', timedOutBy: 'server' };
    await getTestDb().update(deviceCommands).set({ status: 'failed', completedAt: at, result }).where(eq(deviceCommands.id, command!.id));

    await asSystem(() => propagateTimedOutDeviceCommand({
      commandId: command!.id, payload: command!.payload as Record<string, unknown>, errorMsg: 'Device did not reconnect',
      completedAt: at, kind: 'expired', commandType: 'software_uninstall', deviceId: f.one,
    }));

    expect(await target(runId, f.one)).toMatchObject({ status: 'expired', resultSummary: 'Device did not reconnect' });
    expect(await run(runId)).toMatchObject({ status: 'completed', devicesFailed: 1 });
  });

  it('a timed-out run command is failed, and its late real result repairs it to uninstalled', async () => {
    const runId = await remove(f, [f.one]);
    const [command] = await commandsOf(runId, f.one);
    const at = new Date();
    await getTestDb().update(deviceCommands).set({
      status: 'failed', executedAt: at, completedAt: at,
      result: { status: 'timeout', error: 'Server-side timeout', timedOutBy: 'server' },
    }).where(eq(deviceCommands.id, command!.id));
    await asSystem(() => propagateTimedOutDeviceCommand({
      commandId: command!.id, payload: command!.payload as Record<string, unknown>, errorMsg: 'Server-side timeout',
      completedAt: at, kind: 'timeout', commandType: 'software_uninstall', deviceId: f.one,
    }));
    expect(await run(runId)).toMatchObject({ devicesFailed: 1, devicesRemoved: 0 });

    await sendWsResult(f, f.one, command!.id, completed);

    expect((await target(runId, f.one)).status).toBe('uninstalled');
    expect(await run(runId)).toMatchObject({ status: 'completed', devicesFailed: 0, devicesRemoved: 1 });
  });
});

function report(items: Array<{ name: string; vendor?: string; version?: string; scope?: 'user' }>, over: Partial<SoftwareInventoryObservationV2> = {}): SoftwareInventoryObservationV2 {
  return {
    schemaVersion: 2,
    observationId: randomUUID(),
    collectorVersion: '0.105.1',
    observedAt: new Date().toISOString(),
    completeness: 'complete',
    expectedSources: ['windows:registry:hklm64'],
    succeededSources: ['windows:registry:hklm64'],
    failedSources: [],
    truncated: false,
    itemCount: items.length,
    items,
    ...over,
  };
}

async function ingest(deviceId: string, r: SoftwareInventoryObservationV2, receivedAt = new Date()) {
  const [row] = await getTestDb().select({ orgId: devices.orgId, agentVersion: devices.agentVersion }).from(devices).where(eq(devices.id, deviceId));
  return ingestSoftwareInventoryReport({ device: { id: deviceId, orgId: row!.orgId, agentVersion: row!.agentVersion }, report: r, receivedAt });
}

/** A report the agent collects and sends well after the uninstall, so a title it still lists is a failed removal. */
async function ingestLater(deviceId: string, items: Parameters<typeof report>[0]) {
  const at = new Date(Date.now() + 2 * 60_000);
  return ingest(deviceId, report(items, { observedAt: at.toISOString() }), at);
}

async function uninstalledRun(deviceIds: string[]): Promise<string> {
  const runId = await remove(f, deviceIds);
  for (const deviceId of deviceIds) {
    const commands = await commandsOf(runId, deviceId);
    await markSent(commands.map((c) => c.id));
    for (const c of commands) await sendWsResult(f, deviceId, c.id, completed);
    expect((await target(runId, deviceId)).status).toBe('uninstalled');
  }
  return runId;
}

describe('removed or still present (Task 3)', () => {
  it('an absence-eligible report without the title moves uninstalled targets to removed', async () => {
    const runId = await uninstalledRun([f.one]);

    const outcome = await ingest(f.one, report([{ name: 'Something Else', version: '1' }]));

    expect(outcome.reasonCode).toBe('accepted_complete');
    expect((await target(runId, f.one)).status).toBe('removed');
    expect(await run(runId)).toMatchObject({ devicesRemoved: 1, devicesFailed: 0 });
  });

  it('one that lists the title only as a user\'s own installation moves them to removed (#15396)', async () => {
    const runId = await uninstalledRun([f.one]);

    await ingestLater(f.one, [{ name: f.title, vendor: f.vendor, version: '1.0', scope: 'user' }]);

    expect((await target(runId, f.one)).status).toBe('removed');
  });

  it('one that still lists the title moves them to still_present', async () => {
    const runId = await uninstalledRun([f.one]);

    await ingestLater(f.one, [{ name: f.title.toUpperCase(), vendor: 'EXAMPLE', version: '1.0' }]);

    expect((await target(runId, f.one)).status).toBe('still_present');
    expect(await run(runId)).toMatchObject({ devicesRemoved: 0, devicesFailed: 1 });
  });

  it('a partial or truncated report changes nothing', async () => {
    const runId = await uninstalledRun([f.one]);

    expect((await ingest(f.one, report([], { completeness: 'partial' }))).reasonCode).toBe('rejected_partial');
    expect((await ingest(f.one, report([], { truncated: true }))).reasonCode).toBe('rejected_truncated');

    expect((await target(runId, f.one)).status).toBe('uninstalled');
  });

  it('targets of another device are untouched', async () => {
    const runId = await uninstalledRun([f.one, f.other]);

    await ingest(f.one, report([{ name: 'Something Else' }]));

    expect((await target(runId, f.one)).status).toBe('removed');
    expect((await target(runId, f.other)).status).toBe('uninstalled');
  });

  it('a failing target write is caught: the report is still accepted', async () => {
    const runId = await uninstalledRun([f.one]);
    const restore = await breakTargetWrites(runId);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = report([{ name: 'Something Else' }]);
    try {
      expect((await ingest(f.one, r)).reasonCode).toBe('accepted_complete');
    } finally {
      error.mockRestore();
      await restore();
    }

    const [observation] = await getTestDb().select({ accepted: softwareInventoryObservations.acceptedForInventory })
      .from(softwareInventoryObservations).where(eq(softwareInventoryObservations.id, r.observationId));
    expect(observation?.accepted).toBe(true);
    expect((await target(runId, f.one)).status).toBe('uninstalled');
  });
});

async function setSiteCeiling(env: TestEnvironment, siteIds: string[] | null): Promise<void> {
  await getTestDb().update(organizationUsers).set({ siteIds })
    .where(and(eq(organizationUsers.userId, env.user.id), eq(organizationUsers.orgId, env.organization.id)));
  await clearPermissionCache(env.user.id);
}

async function summary(titles: Array<{ name: string; vendor?: string }>): Promise<SoftwareRemovalSummary> {
  const res = await call(f.env, 'POST', '/software-inventory/removals/summary', { orgId: f.orgId, titles });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json() as { data: SoftwareRemovalSummary }).data;
}

describe('summary (Task 4)', () => {
  it('POST /removals/summary returns active run counts by state, keep removing and recent failures', async () => {
    const runId = await remove(f, [f.one, f.two, f.other]);
    const [oneCommand] = await commandsOf(runId, f.one);
    await markSent([oneCommand!.id]);
    await sendWsResult(f, f.one, oneCommand!.id, { status: 'failed', exitCode: 1, error: 'exit code 1618' });
    await getTestDb().insert(softwarePolicies).values({
      orgId: f.orgId, name: 'Default Blocklist', mode: 'blocklist',
      // `autoRemove` is the keep-removing flag the blocklist rule type gains in a later wave.
      rules: { software: [{ name: f.title.toLowerCase(), vendor: f.vendor, autoRemove: true }] } as never,
    });

    const key = softwareRemovalTitleKey(f.title, f.vendor);
    const otherKey = softwareRemovalTitleKey('Nothing Here');
    const data = await summary([{ name: f.title, vendor: f.vendor }, { name: 'Nothing Here' }]);

    expect(data[key]).toEqual({ activeRunIds: [runId], counts: { failed: 1, queued: 2 }, stoppedCounts: {}, finishedCounts: {}, automatic: {}, keepRemoving: true, keepRemovingInactive: false, keepRemovingEnforced: false, keepRemovingGaveUp: 0, recentFailures: 1, refusal: null });
    expect(data[otherKey]).toEqual({ activeRunIds: [], counts: {}, stoppedCounts: {}, finishedCounts: {}, automatic: {}, keepRemoving: false, recentFailures: 0, refusal: null });
  });

  it('keep removing says whether the list enforces, and on how many devices with the title it gave up, in the caller\'s sites', async () => {
    const [policy] = await getTestDb().insert(softwarePolicies).values({
      orgId: f.orgId, name: 'Default Blocklist', mode: 'blocklist', enforceMode: true,
      rules: { software: [
        { name: f.title, vendor: f.vendor, autoRemove: true }, { name: 'Nothing Here', autoRemove: true },
      ] } as never,
    }).returning({ id: softwarePolicies.id });
    const lastChecked = new Date();
    await getTestDb().insert(softwareComplianceStatus).values([
      { deviceId: f.one, policyId: policy!.id, status: 'violation', lastChecked, remediationStatus: 'gave_up', uninstallRemediationAttempts: 5 },
      { deviceId: f.two, policyId: policy!.id, status: 'violation', lastChecked, remediationStatus: 'failed', uninstallRemediationAttempts: 2 },
      { deviceId: f.other, policyId: policy!.id, status: 'violation', lastChecked, remediationStatus: 'gave_up', uninstallRemediationAttempts: 5 },
    ]);
    const key = softwareRemovalTitleKey(f.title, f.vendor);
    const none = softwareRemovalTitleKey('Nothing Here');
    const read = () => summary([{ name: f.title, vendor: f.vendor }, { name: 'Nothing Here' }]);
    const both = await read();
    expect(both[key]).toMatchObject({ keepRemoving: true, keepRemovingEnforced: true, keepRemovingGaveUp: 2 });
    // The policy gave up on those devices, but not over a title they do not have.
    expect(both[none]).toMatchObject({ keepRemoving: true, keepRemovingEnforced: true, keepRemovingGaveUp: 0 });

    const siteB = await createSite({ orgId: f.orgId, name: `Gave up site B ${randomUUID().slice(0, 8)}` });
    await getTestDb().update(devices).set({ siteId: siteB.id }).where(eq(devices.id, f.other));
    await setSiteCeiling(f.env, [f.env.site.id]);
    expect((await read())[key]).toMatchObject({ keepRemovingGaveUp: 1 });
    await setSiteCeiling(f.env, []);
    expect((await read())[key]).toMatchObject({ keepRemoving: true, keepRemovingGaveUp: 0 });

    await setSiteCeiling(f.env, null);
    await getTestDb().update(softwarePolicies).set({ enforceMode: false }).where(eq(softwarePolicies.id, policy!.id));
    expect((await read())[key]).toMatchObject({ keepRemoving: true, keepRemovingInactive: false, keepRemovingEnforced: false, keepRemovingGaveUp: 0 });

    // Deactivated, the list removes nothing, but the title is still kept on it: it works again with the list.
    await getTestDb().update(softwarePolicies).set({ enforceMode: true, isActive: false }).where(eq(softwarePolicies.id, policy!.id));
    expect((await read())[key]).toMatchObject({ keepRemoving: true, keepRemovingInactive: true, keepRemovingEnforced: false, keepRemovingGaveUp: 0 });
  });

  it('a site-restricted caller is judged on each device\'s current site', async () => {
    const siteB = await createSite({ orgId: f.orgId, name: `Removal site B ${randomUUID().slice(0, 8)}` });
    const runId = await remove(f, [f.one, f.other]);
    const key = softwareRemovalTitleKey(f.title, f.vendor);

    await setSiteCeiling(f.env, [f.env.site.id]);
    expect((await summary([{ name: f.title, vendor: f.vendor }]))[key]).toMatchObject({ activeRunIds: [runId], counts: { queued: 2 } });

    // The device moved to a site the caller cannot manage after the run was
    // created: the snapshot still says the old site, the current site decides.
    await getTestDb().update(devices).set({ siteId: siteB.id }).where(eq(devices.id, f.other));
    expect((await target(runId, f.other)).siteIdSnapshot).toBe(f.env.site.id);
    expect((await summary([{ name: f.title, vendor: f.vendor }]))[key]).toEqual({
      activeRunIds: [], counts: { queued: 1 }, stoppedCounts: {}, finishedCounts: {}, automatic: {}, keepRemoving: false, recentFailures: 0, refusal: null,
    });

    await setSiteCeiling(f.env, []);
    expect((await summary([{ name: f.title, vendor: f.vendor }]))[key]).toEqual({
      activeRunIds: [], counts: {}, stoppedCounts: {}, finishedCounts: {}, automatic: {}, keepRemoving: false, recentFailures: 0, refusal: null,
    });
  });

  it('a target whose device row is gone counts as outside a caller\'s sites', async () => {
    const runId = await remove(f, [f.one, f.other]);
    await getTestDb().update(softwareRemovalRunTargets).set({ targetDeviceUuid: randomUUID() })
      .where(and(eq(softwareRemovalRunTargets.runId, runId), eq(softwareRemovalRunTargets.targetDeviceUuid, f.other)));
    await setSiteCeiling(f.env, [f.env.site.id]);

    expect((await summary([{ name: f.title, vendor: f.vendor }]))[softwareRemovalTitleKey(f.title, f.vendor)]).toMatchObject({
      activeRunIds: [], counts: { queued: 1 },
    });
  });
});

describe('review follow-ups', () => {
  it('a run with mixed outcomes recounts each counter exactly and closes when nothing can still run', async () => {
    const runId = await remove(f, [f.one, f.two, f.other]);
    const [oneCmd] = await commandsOf(runId, f.one);
    const twoCmds = await commandsOf(runId, f.two);
    const [otherCmd] = await commandsOf(runId, f.other);
    await markSent([oneCmd!.id, ...twoCmds.map((c) => c.id)]);

    await sendWsResult(f, f.one, oneCmd!.id, completed);
    await sendWsResult(f, f.two, twoCmds[0]!.id, { status: 'failed', exitCode: 1603, error: 'exit 1603' });
    expect((await run(runId)).status).toBe('running');
    await sendWsResult(f, f.two, twoCmds[1]!.id, completed);
    await asSystem(() => cancelDeviceCommands({
      where: and(eq(deviceCommands.id, otherCmd!.id), eq(deviceCommands.status, 'pending'))!,
      result: { status: 'cancelled', error: 'cancelled by test' },
    }));

    expect((await target(runId, f.two)).status).toBe('failed');
    expect(await run(runId)).toMatchObject({ status: 'completed', devicesRemoved: 1, devicesFailed: 1, devicesCancelled: 1 });
  });

  it('cancelling one version of a device while the other is claimed keeps the target running', async () => {
    const runId = await remove(f, [f.two]);
    const [claimed, pending] = await commandsOf(runId, f.two);
    await markSent([claimed!.id]);
    await asSystem(() => cancelDeviceCommands({
      where: and(eq(deviceCommands.id, pending!.id), eq(deviceCommands.status, 'pending'))!,
      result: { status: 'cancelled', error: 'cancelled by test' },
    }));
    expect((await target(runId, f.two)).status).toBe('running');
    expect((await run(runId)).status).toBe('running');
  });

  it('a lost settle is repaired by the reaper pass; a healthy open target is left alone', async () => {
    const runId = await remove(f, [f.one, f.other]);
    const [command] = await commandsOf(runId, f.one);
    await markSent([command!.id]);
    const restore = await breakTargetWrites(runId);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await sendWsResult(f, f.one, command!.id, completed);
    } finally {
      error.mockRestore();
      await restore();
    }
    expect((await target(runId, f.one)).status).toBe('queued');

    expect(await asSystem(() => repairRemovalTargets())).toBe(1);

    expect((await target(runId, f.one)).status).toBe('uninstalled');
    expect((await target(runId, f.other)).status).toBe('queued');
    expect(await run(runId)).toMatchObject({ status: 'running', devicesRemoved: 1 });
    expect(await asSystem(() => repairRemovalTargets())).toBe(0);
  });

  it('a timeout repaired by a late real result clears the timeout reason', async () => {
    const runId = await remove(f, [f.one]);
    const [command] = await commandsOf(runId, f.one);
    await markSent([command!.id]);
    await sendWsResult(f, f.one, command!.id, { status: 'failed', exitCode: 1, error: 'first failure' });
    expect((await target(runId, f.one)).resultSummary).toBe('first failure');
    await getTestDb().update(deviceCommands).set({ status: 'sent', completedAt: null, result: null }).where(eq(deviceCommands.id, command!.id));

    await sendWsResult(f, f.one, command!.id, completed);

    expect(await target(runId, f.one)).toMatchObject({ status: 'uninstalled', resultSummary: null });
  });

  it('stop locks its commands before its run: a holder of a command row that then takes the run lock does not deadlock with it', async () => {
    const runId = await remove(f, [f.one, f.other]);
    const [held] = await commandsOf(runId, f.one);
    const client = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
    let stop: Promise<Response> | Response | undefined;
    try {
      await client.begin(async (tx) => {
        // What an expiry or a claim-time cancel does: hold the command row ...
        await tx`UPDATE device_commands SET status = 'failed', completed_at = now(),
          result = '{"status":"timeout","clock":"delivery"}'::jsonb WHERE id = ${held!.id}`;
        stop = call(f.env, 'POST', '/software-inventory/removals/stop', { runIds: [runId] });
        // ... wait until stop is blocked on it ...
        for (let i = 0; i < 100; i++) {
          const [w] = await getTestDb().execute<{ n: number }>(sql`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE wait_event_type = 'Lock' AND query ILIKE '%device_commands%'`);
          if ((w?.n ?? 0) > 0) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        // ... then take the run lock, as settling the target does.
        await tx`SELECT id FROM software_removal_runs WHERE id = ${runId} FOR UPDATE`;
      });
      const res = await stop!;
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await res.json()).toEqual({ runs: [expect.objectContaining({ runId, cancelled: 1, stopped: true })] });
    } finally {
      await client.end();
    }
  });
});

describe('inventory judgement follow-ups', () => {
  it('a complete report collected before the uninstall finished leaves the target uninstalled; a newer one judges it', async () => {
    const runId = await uninstalledRun([f.one]);
    const before = new Date(Date.now() - 60 * 60 * 1000).toISOString();

    const later = new Date(Date.now() + 2 * 60_000);
    expect((await ingest(f.one, report([{ name: f.title, vendor: f.vendor }], { observedAt: before }), later)).reasonCode).toBe('accepted_complete');
    expect((await target(runId, f.one)).status).toBe('uninstalled');

    await ingest(f.one, report([{ name: 'Something Else' }]), new Date(later.getTime() + 1000));
    expect((await target(runId, f.one)).status).toBe('removed');
  });

  it('the same name from another vendor does not keep a vendor-named run present', async () => {
    const runId = await uninstalledRun([f.one]);
    await ingest(f.one, report([{ name: f.title, vendor: 'Other Vendor' }]));
    expect((await target(runId, f.one)).status).toBe('removed');
  });

  it('two runs for different titles on one device are judged each on its own title and recounted each', async () => {
    const other = `Second App ${randomUUID().slice(0, 8)}`;
    await installs(f.orgId, [{ deviceId: f.one, name: other, version: '3.0' }]);
    const first = await uninstalledRun([f.one]);
    const second = await remove(f, [f.one], { name: other });
    const [cmd] = await commandsOf(second, f.one);
    await markSent([cmd!.id]);
    await sendWsResult(f, f.one, cmd!.id, completed);

    await ingestLater(f.one, [{ name: f.title, vendor: f.vendor }]);

    expect((await target(first, f.one)).status).toBe('still_present');
    expect((await target(second, f.one)).status).toBe('removed');
    expect(await run(first)).toMatchObject({ devicesRemoved: 0, devicesFailed: 1 });
    expect(await run(second)).toMatchObject({ devicesRemoved: 1, devicesFailed: 0 });
  });
});

/**
 * #14839. The agent re-reports inventory right after an uninstall. The report
 * is stamped by the agent's clock (`observedAt`) and again when the server
 * receives it (`receivedAt`); the target is stamped `uninstalled` by the
 * server when the result is processed. Offsets are milliseconds from that
 * stamp; LAB is what a real Windows agent and server did.
 */
describe('the report an agent sends right after an uninstall (#14839)', () => {
  const LAB = { reported: -367, received: 25 };

  async function uninstalledAt(deviceId: string): Promise<{ runId: string; at: number }> {
    const runId = await uninstalledRun([deviceId]);
    return { runId, at: (await target(runId, deviceId)).completedAt!.getTime() };
  }

  const reportAt = (at: number, offsets: { reported: number; received: number }, items: Parameters<typeof report>[0]) =>
    ingest(f.one, report(items, { observedAt: new Date(at + offsets.reported).toISOString() }), new Date(at + offsets.received));

  const listed = () => [{ name: f.title, vendor: f.vendor, version: '1.0' }];

  it('settles the removal although it was collected 0.37 s before the server stamped the target', async () => {
    const { runId, at } = await uninstalledAt(f.one);

    expect((await reportAt(at, LAB, [{ name: 'Something Else' }])).reasonCode).toBe('accepted_complete');

    expect((await target(runId, f.one)).status).toBe('removed');
    expect(await run(runId)).toMatchObject({ status: 'completed', devicesRemoved: 1, devicesFailed: 0 });
  });

  it('a reinstall before the next report does not turn that removal into still present', async () => {
    const { runId, at } = await uninstalledAt(f.one);
    await reportAt(at, LAB, [{ name: 'Something Else' }]);

    // Reinstalled by hand; the next scheduled report lists the title again.
    expect((await reportAt(at, { reported: 15 * 60_000, received: 15 * 60_000 + 400 }, listed())).reasonCode).toBe('accepted_complete');

    expect((await target(runId, f.one)).status).toBe('removed');
    expect(await run(runId)).toMatchObject({ devicesRemoved: 1, devicesFailed: 0 });
    // The read side says the application came back (#14796); it is not a failure.
    expect((await summary([{ name: f.title, vendor: f.vendor }]))[softwareRemovalTitleKey(f.title, f.vendor)])
      .toMatchObject({ recentFailures: 0 });
  });

  it.each([
    ['the clocks agree', { reported: -500, received: 200 }],
    ['the agent clock is five minutes ahead', { reported: 5 * 60_000, received: 200 }],
    ['the agent clock is an hour behind', { reported: -60 * 60_000, received: 200 }],
    ['the computer slept while it was sending it', { reported: -500, received: 2 * 60 * 60_000 }],
  ])('a report collected before the uninstall finished never reads as still present: %s', async (_label, offsets) => {
    const { runId, at } = await uninstalledAt(f.one);

    expect((await reportAt(at, offsets, listed())).reasonCode).toBe('accepted_complete');

    expect((await target(runId, f.one)).status).toBe('uninstalled');
    expect(await run(runId)).toMatchObject({ devicesRemoved: 1, devicesFailed: 0 });
  });

  it.each([
    ['five minutes ahead', 5 * 60_000],
    ['an hour behind', -60 * 60_000],
  ])('an agent clock %s does not delay the removal', async (_label, skew) => {
    const { runId, at } = await uninstalledAt(f.one);

    await reportAt(at, { reported: LAB.reported + skew, received: LAB.received }, [{ name: 'Something Else' }]);

    expect((await target(runId, f.one)).status).toBe('removed');
  });

  it('the time zone of the database session does not delay the removal', async () => {
    const { runId, at } = await uninstalledAt(f.one);
    await getTestDb().delete(softwareInventory).where(eq(softwareInventory.deviceId, f.one));

    await asSystem(async () => {
      await db.execute(sql`SET LOCAL TIME ZONE 'America/New_York'`);
      await settleRemovalTargetsFromInventory(db, f.one, { observedAt: new Date(at + LAB.reported), receivedAt: new Date(at + LAB.received) });
    });

    expect((await target(runId, f.one)).status).toBe('removed');
  });

  it('a title the device still lists more than a minute after the uninstall is still present', async () => {
    const { runId, at } = await uninstalledAt(f.one);

    await reportAt(at, { reported: 59_000, received: 59_400 }, listed());
    expect((await target(runId, f.one)).status).toBe('uninstalled');

    await reportAt(at, { reported: 60_000, received: 60_400 }, listed());
    expect((await target(runId, f.one)).status).toBe('still_present');
    expect(await run(runId)).toMatchObject({ devicesRemoved: 0, devicesFailed: 1 });
  });

  it('settles when the report is processed before the uninstall result', async () => {
    const runId = await remove(f, [f.one]);
    const [command] = await commandsOf(runId, f.one);
    expect((await claimPendingCommandForDelivery(command!.id)).status).toBe('claimed');

    expect((await ingest(f.one, report([{ name: 'Something Else' }]))).reasonCode).toBe('accepted_complete');
    expect((await target(runId, f.one)).status).toBe('running');
    await sendWsResult(f, f.one, command!.id, completed);

    expect((await target(runId, f.one)).status).toBe('removed');
    expect(await run(runId)).toMatchObject({ status: 'completed', devicesRemoved: 1, devicesFailed: 0 });
  });

  it('a stored report that cannot be judged does not cost the uninstall result', async () => {
    const runId = await remove(f, [f.one]);
    const [command] = await commandsOf(runId, f.one);
    expect((await claimPendingCommandForDelivery(command!.id)).status).toBe('claimed');
    await ingest(f.one, report([{ name: 'Something Else' }]));
    const restore = await breakTargetWrites(runId, 'removed');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await sendWsResult(f, f.one, command!.id, completed);
    } finally {
      error.mockRestore();
      await restore();
    }

    expect((await target(runId, f.one)).status).toBe('uninstalled');
    expect(await run(runId)).toMatchObject({ status: 'completed', devicesRemoved: 1 });
    // The next report judges it.
    await ingest(f.one, report([{ name: 'Something Else' }]));
    expect((await target(runId, f.one)).status).toBe('removed');
  });

  it('a result reads the stored report for its own run only', async () => {
    const second = `Second App ${randomUUID().slice(0, 8)}`;
    await installs(f.orgId, [{ deviceId: f.one, name: second, version: '3.0' }]);
    const waiting = await uninstalledRun([f.one]);
    const runId = await remove(f, [f.one], { name: second });
    const [command] = await commandsOf(runId, f.one);
    expect((await claimPendingCommandForDelivery(command!.id)).status).toBe('claimed');
    const restore = await breakTargetWrites(waiting);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await ingest(f.one, report([{ name: 'Something Else' }]));
    } finally {
      error.mockRestore();
      await restore();
    }

    await sendWsResult(f, f.one, command!.id, completed);

    expect((await target(runId, f.one)).status).toBe('removed');
    // It holds its own run's lock, so it takes no other; the next report judges this one.
    expect((await target(waiting, f.one)).status).toBe('uninstalled');
  });

  it('a report received before the uninstall was sent does not settle it', async () => {
    const runId = await remove(f, [f.one]);
    const [command] = await commandsOf(runId, f.one);
    await ingest(f.one, report([{ name: 'Something Else' }]), new Date(Date.now() - 1000));
    expect((await claimPendingCommandForDelivery(command!.id)).status).toBe('claimed');

    await sendWsResult(f, f.one, command!.id, completed);

    expect((await target(runId, f.one)).status).toBe('uninstalled');
  });

  it('settles when the report and the result are processed at the same moment', async () => {
    const runId = await remove(f, [f.one]);
    const [command] = await commandsOf(runId, f.one);
    expect((await claimPendingCommandForDelivery(command!.id)).status).toBe('claimed');
    const client = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
    let ingested: ReturnType<typeof ingest> | undefined;
    let waited = false;
    try {
      await client.begin(async (tx) => {
        // The result's transaction, not yet committed: the report reads the
        // target as running until it is.
        await tx`UPDATE device_commands SET status = 'completed', completed_at = now(), result = '{"status":"completed"}'::jsonb
          WHERE id = ${command!.id}`;
        await tx`SELECT id FROM software_removal_runs WHERE id = ${runId} FOR UPDATE`;
        await tx`UPDATE software_removal_run_targets SET status = 'uninstalled', completed_at = now()
          WHERE run_id = ${runId} AND target_device_uuid = ${f.one}`;
        ingested = ingest(f.one, report([{ name: 'Something Else' }]));
        for (let i = 0; i < 200 && !waited; i++) {
          const [w] = await getTestDb().execute<{ n: number }>(sql`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE wait_event_type = 'Lock' AND query ILIKE '%software_removal_runs%'`);
          waited = (w?.n ?? 0) > 0;
          if (!waited) await new Promise((r) => setTimeout(r, 25));
        }
      });
      expect(waited).toBe(true);
      expect((await ingested!).reasonCode).toBe('accepted_complete');
    } finally {
      await client.end();
    }

    expect((await target(runId, f.one)).status).toBe('removed');
  });
});

describe('summary follow-ups', () => {
  it('recent failures of a finished run count for 24 hours and no longer', async () => {
    const runId = await remove(f, [f.one]);
    const [cmd] = await commandsOf(runId, f.one);
    await markSent([cmd!.id]);
    await sendWsResult(f, f.one, cmd!.id, { status: 'failed', exitCode: 1, error: 'exit 1' });
    const key = softwareRemovalTitleKey(f.title, f.vendor);

    expect((await summary([{ name: f.title, vendor: f.vendor }]))[key]).toEqual({
      activeRunIds: [], counts: {}, stoppedCounts: {}, finishedCounts: {}, automatic: {}, keepRemoving: false, recentFailures: 1, refusal: null,
    });

    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await getTestDb().update(softwareRemovalRunTargets).set({ completedAt: old }).where(eq(softwareRemovalRunTargets.runId, runId));
    await getTestDb().update(softwareRemovalRuns).set({ completedAt: old }).where(eq(softwareRemovalRuns.id, runId));
    expect((await summary([{ name: f.title, vendor: f.vendor }]))[key]!.recentFailures).toBe(0);
  });

  it('titles that differ only in case or spacing are one title, counted once', async () => {
    await remove(f, [f.one, f.two, f.other]);
    const data = await summary([{ name: f.title, vendor: f.vendor }, { name: ` ${f.title.toUpperCase()} `, vendor: 'EXAMPLE' }]);
    expect(Object.keys(data)).toHaveLength(1);
    expect(data[softwareRemovalTitleKey(f.title, f.vendor)]!.counts).toEqual({ queued: 3 });
  });

  it('a run is matched by name and vendor: another vendor or no vendor is another title', async () => {
    await remove(f, [f.one]);
    const data = await summary([{ name: f.title, vendor: 'Other Vendor' }, { name: f.title }]);
    expect(data[softwareRemovalTitleKey(f.title, 'Other Vendor')]!.counts).toEqual({});
    expect(data[softwareRemovalTitleKey(f.title)]!.counts).toEqual({});
  });

  it('keep removing needs an armed blocklist rule of the organization, and says when the list is not active', async () => {
    const key = softwareRemovalTitleKey(f.title, f.vendor);
    const rule = (autoRemove: unknown) => ({ software: [{ name: f.title, vendor: f.vendor, autoRemove }] }) as never;
    await getTestDb().insert(softwarePolicies).values([
      { orgId: f.orgId, name: 'Default Blocklist', mode: 'blocklist', rules: rule(false) },
    ]);
    expect((await summary([{ name: f.title, vendor: f.vendor }]))[key]!.keepRemoving).toBe(false);

    await getTestDb().update(softwarePolicies).set({ rules: rule(true), isActive: false })
      .where(eq(softwarePolicies.orgId, f.orgId));
    // Still on the list, so it can be stopped, but nothing is removed.
    expect((await summary([{ name: f.title, vendor: f.vendor }]))[key]).toMatchObject({ keepRemoving: true, keepRemovingInactive: true });

    await getTestDb().update(softwarePolicies).set({ isActive: true }).where(eq(softwarePolicies.orgId, f.orgId));
    expect((await summary([{ name: f.title, vendor: f.vendor }]))[key]).toMatchObject({ keepRemoving: true, keepRemovingInactive: false });
  });
});

describe('a device moved to another organization', () => {
  const MOVED = 'The device is no longer in this organization';

  async function moveAway(deviceId: string): Promise<{ orgId: string; siteId: string }> {
    const target = await createOrganization({ partnerId: f.env.partner.id, name: `Moved to ${randomUUID().slice(0, 8)}` });
    const site = await createSite({ orgId: target.id, name: 'Moved site' });
    await withSystemDbAccessContext(() => db.transaction((tx) => moveDeviceOrgInTransaction(tx, {
      deviceId, sourceOrgId: f.orgId, targetOrgId: target.id, targetSiteId: site.id,
      targetOrgName: 'Moved to', deviceLinkGroupId: null, acceptCurrencyMismatch: false,
      actor: { userId: f.env.user.id, allowedSiteIds: undefined }, stepUp: null, via: 'generic_move',
    })));
    return { orgId: target.id, siteId: site.id };
  }

  it('the new owner\'s complete inventory report does not judge the previous organization\'s run', async () => {
    const runId = await uninstalledRun([f.one]);
    const runBefore = await run(runId);
    const targetBefore = await target(runId, f.one);
    await moveAway(f.one);

    expect((await ingest(f.one, report([{ name: 'Something Else' }]))).reasonCode).toBe('accepted_complete');
    expect((await ingest(f.one, report([{ name: f.title, vendor: f.vendor }]))).reasonCode).toBe('accepted_complete');

    expect(await target(runId, f.one)).toEqual(targetBefore);
    expect(await run(runId)).toEqual(runBefore);
  });

  it('a queued target is closed by the move, with a plain reason', async () => {
    const runId = await remove(f, [f.one, f.other]);
    await moveAway(f.one);

    expect(await target(runId, f.one)).toMatchObject({ status: 'cancelled', resultSummary: MOVED });
    expect(await target(runId, f.other)).toMatchObject({ status: 'queued' });
    expect(await run(runId)).toMatchObject({ status: 'running', devicesCancelled: 1, devicesRemoved: 0 });
  });

  it('a result the moved device sends for a running target never settles it; the reaper closes it with a plain reason', async () => {
    const runId = await remove(f, [f.one]);
    const [command] = await commandsOf(runId, f.one);
    await markSent([command!.id]);
    const owner = await moveAway(f.one);

    const before = await target(runId, f.one);
    await sendWsResult(f, f.one, command!.id, completed, owner);
    expect(await target(runId, f.one)).toEqual(before);

    await asSystem(() => repairRemovalTargets());

    expect(await target(runId, f.one)).toMatchObject({ status: 'cancelled', resultSummary: MOVED });
    expect(await run(runId)).toMatchObject({ status: 'completed', devicesRemoved: 0, devicesCancelled: 1 });
  });
});
