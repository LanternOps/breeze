/**
 * A CIS fix whose command ends without an answer is closed (#15470).
 *
 * `processRemediationAction` queues `apply_cis_remediation` and leaves the
 * action `in_progress`; only an agent result used to move it on. Here the
 * command expires undelivered, is delivered and never answered, or is
 * cancelled, and the action has to say which.
 *
 * Why integration, not unit: each case is decided by SQL (the reaper's two
 * clocks, the claim's requester re-check, the compare-and-set on the action,
 * the repair pass's join). Dispatch, reaper, cancel, claim and the agent
 * socket handler are the real ones.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { cisRemediationActions, deviceCommands } from '../../db/schema';
import { __testOnly as cisJobs } from '../../jobs/cisJobs';
import { REAPER_DOMAINS, propagateTimedOutDeviceCommand, reapStaleDeviceCommands } from '../../jobs/staleCommandReaper';
import { createAgentWsHandlers } from '../../routes/agentWs';
import { cancelDeviceCommands } from '../../services/commandCancelPropagation';
import { claimPendingCommandForDelivery, claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { moveDeviceOrgInTransaction } from '../../services/deviceOrgMove/moveDeviceOrgInTransaction';
import {
  assignUserToOrganization,
  createDevice,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  deviceAgentId,
  grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const NEVER_DELIVERED = 'The device did not check in in time. Nothing was changed.';
const NO_ANSWER = 'The device did not report a result. The change may have been applied; run a scan to check.';
const NOT_RECORDED = 'The device answered, but the result was not recorded. Run a scan to check.';

const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));
const ago = (ms: number) => new Date(Date.now() - ms);

type Fixture = {
  partnerId: string;
  orgId: string;
  siteId: string;
  deviceId: string;
  agentId: string;
  requesterId: string;
  requesterRoleId: string;
  approverId: string;
};

let f: Fixture;

async function executor(partnerId: string, orgId: string) {
  const user = await createUser({ partnerId, orgId, email: `cis-${randomUUID()}@example.com` });
  const role = (await createRole({ scope: 'organization', orgId, partnerId, name: `cis-${randomUUID()}` }))!;
  await grantRolePermissions(role.id, [{ resource: 'devices', action: 'execute' }]);
  await assignUserToOrganization(user.id, orgId, role.id);
  return { userId: user.id, roleId: role.id };
}

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const partnerId = (await createPartner()).id;
  const orgId = (await createOrganization({ partnerId }))!.id;
  const siteId = (await createSite({ orgId }))!.id;
  const deviceId = (await createDevice({ orgId, siteId })).id;
  const requester = await executor(partnerId, orgId);
  const approver = await executor(partnerId, orgId);
  f = {
    partnerId, orgId, siteId, deviceId,
    agentId: await deviceAgentId(deviceId),
    requesterId: requester.userId,
    requesterRoleId: requester.roleId,
    approverId: approver.userId,
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** An approved action, as the approve route leaves it for the job. */
async function approvedAction(over: Partial<typeof cisRemediationActions.$inferInsert> = {}) {
  const [row] = await getTestDb().insert(cisRemediationActions).values({
    orgId: f.orgId,
    deviceId: f.deviceId,
    checkId: '1.1.1',
    action: 'apply',
    status: 'queued',
    approvalStatus: 'approved',
    requestedBy: f.requesterId,
    approvedBy: f.approverId,
    approvedAt: new Date(),
    beforeState: { MinimumPasswordLength: 8 },
    details: { source: 'api', reason: 'hardening pass' },
    ...over,
  }).returning({ id: cisRemediationActions.id });
  return row!.id;
}

/** Dispatch through the real job; the action is `in_progress` on its command. */
async function dispatch(over: Partial<typeof cisRemediationActions.$inferInsert> = {}) {
  const actionId = await approvedAction(over);
  const result = await cisJobs.processRemediationAction({ type: 'remediate-action', actionId });
  expect(result).toMatchObject({ queued: true, commandId: expect.any(String) });
  expect((await action(actionId)).status).toBe('in_progress');
  return { actionId, commandId: result.commandId! };
}

async function action(id: string) {
  const [row] = await getTestDb().select().from(cisRemediationActions).where(eq(cisRemediationActions.id, id));
  return row!;
}

async function command(id: string) {
  const [row] = await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, id));
  return row!;
}

const setCommand = (id: string, set: Partial<typeof deviceCommands.$inferInsert>) =>
  getTestDb().update(deviceCommands).set(set).where(eq(deviceCommands.id, id));
const setAction = (id: string, set: Partial<typeof cisRemediationActions.$inferInsert>) =>
  getTestDb().update(cisRemediationActions).set(set).where(eq(cisRemediationActions.id, id));

const reap = () => asSystem(() => reapStaleDeviceCommands());

/** The registered reaper domain, so an unregistered pass fails here too. */
async function repair() {
  const domain = (REAPER_DOMAINS as readonly (readonly [string, () => Promise<number>])[])
    .find(([name]) => name === 'cisRemediations');
  expect(domain, 'the cisRemediations reaper domain is registered').toBeDefined();
  return asSystem(domain![1]);
}

const serverTimeout = { status: 'timeout', error: 'Server-side timeout', timedOutBy: 'server' };

/** The command finished `finishedAgo` ago and nothing told the action. */
async function strand(set: Partial<typeof deviceCommands.$inferInsert>, finishedAgo = HOUR) {
  const ids = await dispatch();
  await setCommand(ids.commandId, { completedAt: ago(finishedAgo), ...set });
  return ids;
}

/** Drive the real agent-socket handler with one command_result frame. */
async function sendWsResult(commandId: string, body: Record<string, unknown>) {
  const ws = { send: () => {} } as unknown as Parameters<ReturnType<typeof createAgentWsHandlers>['onMessage']>[1];
  const handlers = createAgentWsHandlers(f.agentId, {
    agentId: f.agentId, siteId: f.siteId, installIncarnation: 1,
    deviceId: f.deviceId, orgId: f.orgId, partnerId: f.partnerId,
  });
  await handlers.onOpen({}, ws);
  await handlers.onMessage({ data: JSON.stringify({ type: 'command_result', commandId, ...body }) } as MessageEvent, ws);
  await handlers.onClose({}, ws);
}

describe('a CIS fix whose command ends without an answer (#15470)', () => {
  it('expired undelivered: failed, and it says nothing was changed', async () => {
    const { actionId, commandId } = await dispatch();
    await setCommand(commandId, { deliverBy: ago(MINUTE) });

    await reap();

    expect((await command(commandId)).status).toBe('failed');
    const row = await action(actionId);
    expect(row.status).toBe('failed');
    expect(row.details).toMatchObject({
      // What the action already carried stays.
      source: 'api', reason: 'hardening pass', queuedAt: expect.any(String),
      commandId, commandStatus: 'timeout', error: NEVER_DELIVERED, completedAt: expect.any(String),
    });
    expect(Date.parse(row.details!.completedAt as string)).not.toBeNaN();
    expect(row.executedAt).toBeNull();
    expect(row.beforeState).toEqual({ MinimumPasswordLength: 8 });
    expect(row.afterState).toBeNull();
  });

  it('a command queued before it had a delivery deadline, never claimed: the same text', async () => {
    const { actionId, commandId } = await dispatch();
    // The reaper puts this row on the execution clock and calls it a timeout.
    await setCommand(commandId, { deliverBy: null, createdAt: ago(2 * HOUR) });

    await reap();

    const row = await action(actionId);
    expect(row.status).toBe('failed');
    expect(row.details).toMatchObject({ error: NEVER_DELIVERED });
  });

  it('delivered and silent: failed, and it says the change may have been applied', async () => {
    const { actionId, commandId } = await dispatch();
    await setCommand(commandId, { status: 'sent', createdAt: ago(3 * HOUR), executedAt: ago(2 * HOUR) });

    await reap();

    const row = await action(actionId);
    expect(row.status).toBe('failed');
    expect(row.details).toMatchObject({ commandId, commandStatus: 'timeout', error: NO_ANSWER });
    expect(row.executedAt).toBeNull();
  });

  it('cancelled: cancelled, with the reason of the cancel', async () => {
    const { actionId, commandId } = await dispatch();

    await asSystem(() => cancelDeviceCommands({
      where: eq(deviceCommands.id, commandId),
      result: { status: 'cancelled', reason: 'user_cancelled' },
    }));

    const row = await action(actionId);
    expect(row.status).toBe('cancelled');
    expect(row.details).toMatchObject({
      source: 'api', commandId, commandStatus: 'cancelled',
      error: 'Cancelled before the device received it (user_cancelled)',
      completedAt: expect.any(String),
    });
    expect(row.executedAt).toBeNull();
  });

  // A suspension or an offboarding cancels commands the device already has.
  it('cancelled after delivery: it does not claim that the device never got it', async () => {
    const { actionId, commandId } = await dispatch();
    await setCommand(commandId, { status: 'sent', executedAt: ago(MINUTE) });

    await asSystem(() => cancelDeviceCommands({
      where: eq(deviceCommands.id, commandId),
      result: { status: 'cancelled', reason: 'tenant_offboarding' },
    }));

    const row = await action(actionId);
    expect(row.status).toBe('cancelled');
    expect(row.details).toMatchObject({
      error: 'Cancelled after the device received it (tenant_offboarding). The change may have been applied; run a scan to check.',
    });
  });

  it('cancelled because the device moved to another organization: closed in the move itself', async () => {
    const { actionId, commandId } = await dispatch();
    const target = (await createOrganization({ partnerId: f.partnerId }))!.id;
    const targetSite = (await createSite({ orgId: target }))!.id;

    await asSystem(() => db.transaction((tx) => moveDeviceOrgInTransaction(tx, {
      deviceId: f.deviceId, sourceOrgId: f.orgId, targetOrgId: target, targetSiteId: targetSite,
      targetOrgName: 'Moved to', deviceLinkGroupId: null, acceptCurrencyMismatch: false,
      actor: { userId: f.approverId, allowedSiteIds: undefined }, stepUp: null, via: 'generic_move',
    })));

    expect((await command(commandId)).status).toBe('cancelled');
    const row = await action(actionId);
    expect(row).toMatchObject({ orgId: target, status: 'cancelled' });
    expect(row.details).toMatchObject({ error: 'Cancelled before the device received it (device_moved_org)' });
  });

  it('a real answer after the timeout wins', async () => {
    const { actionId, commandId } = await dispatch();
    await setCommand(commandId, { status: 'sent', createdAt: ago(3 * HOUR), executedAt: ago(2 * HOUR) });
    await reap();
    expect((await action(actionId)).status).toBe('failed');

    await sendWsResult(commandId, {
      status: 'completed', exitCode: 0,
      stdout: JSON.stringify({ success: true, afterState: { MinimumPasswordLength: 14 } }),
    });

    const row = await action(actionId);
    expect(row.status).toBe('completed');
    expect(row.details).toMatchObject({ commandId, commandStatus: 'completed', error: null });
    expect(row.afterState).toEqual({ MinimumPasswordLength: 14 });
    expect(row.executedAt).toBeInstanceOf(Date);
  });

  it.each(['completed', 'failed', 'cancelled'] as const)('leaves an action that is already %s alone', async (status) => {
    const { actionId, commandId } = await dispatch();
    await setAction(actionId, { status, details: { error: 'the first outcome' } });
    const before = await action(actionId);
    await setCommand(commandId, { deliverBy: ago(MINUTE) });

    await reap();
    expect((await command(commandId)).status).toBe('failed');
    expect(await action(actionId)).toEqual(before);

    await setCommand(commandId, { status: 'pending', deliverBy: new Date(Date.now() + DAY), completedAt: null });
    await asSystem(() => cancelDeviceCommands({ where: eq(deviceCommands.id, commandId), result: { status: 'cancelled' } }));
    expect((await command(commandId)).status).toBe('cancelled');
    expect(await action(actionId)).toEqual(before);
  });

  it('leaves the action of another command alone', async () => {
    const ended = await dispatch();
    const waiting = await dispatch({ checkId: '2.2.2' });
    const before = await action(waiting.actionId);
    await setCommand(ended.commandId, { deliverBy: ago(MINUTE) });

    await reap();

    expect((await action(ended.actionId)).status).toBe('failed');
    expect(await action(waiting.actionId)).toEqual(before);
  });

  it('settles from an operator\'s mark-failed inside the caller\'s own transaction', async () => {
    const { actionId, commandId } = await dispatch();
    await setCommand(commandId, { status: 'failed', executedAt: ago(HOUR), completedAt: new Date(), result: serverTimeout });

    await withDbAccessContext(
      { scope: 'organization', orgId: f.orgId, accessibleOrgIds: [f.orgId], accessiblePartnerIds: [], currentPartnerId: f.partnerId },
      () => propagateTimedOutDeviceCommand({
        commandId, payload: {}, errorMsg: 'Marked failed by an operator', completedAt: new Date(),
        kind: 'timeout', commandType: 'apply_cis_remediation', deviceId: f.deviceId,
      }),
    );

    const row = await action(actionId);
    expect(row.status).toBe('failed');
    expect(row.details).toMatchObject({ error: NO_ANSWER });
  });
});

describe('how long a CIS fix waits for its device', () => {
  it('waits for the window of its class', async () => {
    vi.stubEnv('DEVICE_COMMAND_QUEUE_TTL_HOURS', '48');
    const from = Date.now();
    const { commandId } = await dispatch();
    const deliverBy = (await command(commandId)).deliverBy!.getTime();
    expect(deliverBy).toBeGreaterThanOrEqual(from + 48 * HOUR);
    expect(deliverBy).toBeLessThanOrEqual(Date.now() + 48 * HOUR);
  });

  it('but never past the age limit of its approval', async () => {
    const approvedAt = ago(6 * DAY);
    const { commandId } = await dispatch({ approvedAt });
    expect((await command(commandId)).deliverBy).toEqual(new Date(approvedAt.getTime() + 7 * DAY));
  });

  it('is still claimable by a device that comes back after three days', async () => {
    const { actionId, commandId } = await dispatch();
    await setCommand(commandId, { createdAt: ago(3 * DAY) });
    await reap();
    expect((await command(commandId)).status).toBe('pending');
    expect((await action(actionId)).status).toBe('in_progress');
    expect((await claimPendingCommandForDelivery(commandId)).status).toBe('claimed');
  });
});

describe('the claim checks the requester of a CIS fix again', () => {
  const claimAsAgent = () => withDbAccessContext(
    { scope: 'organization', orgId: f.orgId, accessibleOrgIds: [f.orgId], accessiblePartnerIds: [], currentPartnerId: f.partnerId },
    () => claimPendingCommandsForDevice(
      { deviceId: f.deviceId, agentId: f.agentId, installIncarnation: 1 }, 10, 'agent', undefined,
      { peripheralPolicyProtocolVersion: 2, rollbackProtocolVersion: 1, pamLifetimeProtocolVersion: 2 },
    ),
  );
  const demoteRequester = () => getTestDb().execute(sql`DELETE FROM role_permissions WHERE role_id = ${f.requesterRoleId}::uuid`);

  it('delivers it while the requester holds devices:execute', async () => {
    const { actionId, commandId } = await dispatch();
    expect((await claimAsAgent()).map((c) => c.id)).toEqual([commandId]);
    expect((await action(actionId)).status).toBe('in_progress');
  });

  it('heartbeat claim: cancels it once the requester lost the permission, and closes the action', async () => {
    const { actionId, commandId } = await dispatch();
    await demoteRequester();

    expect(await claimAsAgent()).toHaveLength(0);

    expect((await command(commandId)).status).toBe('cancelled');
    const row = await action(actionId);
    expect(row.status).toBe('cancelled');
    expect(row.details).toMatchObject({ commandId, commandStatus: 'cancelled' });
    expect(row.details!.error).toMatch(/^Cancelled before the device received it: the person it runs as no longer holds devices:execute .+\(scope_changed\)$/);
  });

  it('push claim: the same', async () => {
    const { actionId, commandId } = await dispatch();
    await demoteRequester();
    expect((await claimPendingCommandForDelivery(commandId)).status).toBe('cancelled');
    expect((await action(actionId)).status).toBe('cancelled');
  });

  it('a request the assistant made for a person (requester and approver are one) is delivered', async () => {
    const { commandId } = await dispatch({ approvedBy: f.requesterId, details: { source: 'ai_tool' } });
    expect((await claimAsAgent()).map((c) => c.id)).toEqual([commandId]);
  });

  it('a command with no requester is left alone', async () => {
    const { commandId } = await dispatch({ requestedBy: null });
    expect((await claimAsAgent()).map((c) => c.id)).toEqual([commandId]);
  });
});

describe('the repair pass (cisRemediations)', () => {
  it.each([
    ['expired undelivered', { status: 'failed', result: { ...serverTimeout, clock: 'delivery' } }, 'failed', 'timeout', NEVER_DELIVERED],
    ['delivered and silent', { status: 'failed', executedAt: ago(2 * HOUR), result: serverTimeout }, 'failed', 'timeout', NO_ANSWER],
    ['answered with success', { status: 'completed', executedAt: ago(2 * HOUR), result: { status: 'completed' } }, 'failed', 'completed', NOT_RECORDED],
    ['answered with a failure', { status: 'failed', executedAt: ago(2 * HOUR), result: { status: 'failed', error: 'x' } }, 'failed', 'failed', NOT_RECORDED],
    ['cancelled', { status: 'cancelled', result: { status: 'cancelled', reason: 'device_moved_org' } }, 'cancelled', 'cancelled', 'Cancelled before the device received it (device_moved_org)'],
    ['cancelled after delivery', { status: 'cancelled', executedAt: ago(2 * HOUR), result: { status: 'cancelled', reason: 'tenant_offboarding' } }, 'cancelled', 'cancelled', 'Cancelled after the device received it (tenant_offboarding). The change may have been applied; run a scan to check.'],
  ] as const)('closes an old row whose command was %s', async (_name, set, status, commandStatus, error) => {
    const { actionId, commandId } = await strand(set);

    expect(await repair()).toBe(1);

    const row = await action(actionId);
    expect(row.status).toBe(status);
    expect(row.details).toMatchObject({ source: 'api', commandId, commandStatus, error });
    // When the command ended, not when the pass found it.
    expect(row.details!.completedAt).toBe((await command(commandId)).completedAt!.toISOString());
    expect(row.executedAt).toBeNull();
    expect(await repair()).toBe(0);
  });

  it('closes a row whose command no longer exists', async () => {
    const { actionId, commandId } = await dispatch();
    await getTestDb().delete(deviceCommands).where(eq(deviceCommands.id, commandId));

    expect(await repair()).toBe(1);

    const row = await action(actionId);
    expect(row.status).toBe('failed');
    expect(row.details).toMatchObject({ commandId, error: NO_ANSWER });
  });

  it('waits 15 minutes after the command finished', async () => {
    const { actionId, commandId } = await strand({ status: 'completed', result: { status: 'completed' } }, 14 * MINUTE);
    expect(await repair()).toBe(0);
    expect((await action(actionId)).status).toBe('in_progress');

    await setCommand(commandId, { completedAt: ago(16 * MINUTE) });
    expect(await repair()).toBe(1);
    expect((await action(actionId)).status).toBe('failed');
  });

  it('leaves an action alone while its command is waiting or running', async () => {
    const waiting = await dispatch();
    const running = await dispatch({ checkId: '2.2.2' });
    await setCommand(waiting.commandId, { createdAt: ago(3 * DAY) });
    await setCommand(running.commandId, { status: 'sent', createdAt: ago(3 * DAY), executedAt: ago(DAY) });
    expect(await repair()).toBe(0);
    expect((await action(waiting.actionId)).status).toBe('in_progress');
    expect((await action(running.actionId)).status).toBe('in_progress');
  });

  it('takes the oldest first, up to its limit', async () => {
    const { repairCisRemediations } = await import('../../services/cisRemediationSettle');
    const ids: string[] = [];
    // Newest inserted first, so insertion order is not the answer.
    for (const days of [1, 3, 2]) {
      const { actionId } = await strand({ status: 'completed', result: { status: 'completed' } });
      await setAction(actionId, { createdAt: ago(days * DAY) });
      ids.push(actionId);
    }
    expect(await asSystem(() => repairCisRemediations(2))).toBe(2);
    expect(await Promise.all(ids.map(async (id) => (await action(id)).status))).toEqual(['in_progress', 'failed', 'failed']);
  });

  it('a failed action does not stop a new request for the same check', async () => {
    const { actionId } = await strand({ status: 'failed', result: serverTimeout });
    await repair();
    const again = await dispatch();
    expect(again.actionId).not.toBe(actionId);
    expect((await action(actionId)).status).toBe('failed');
  });
});
