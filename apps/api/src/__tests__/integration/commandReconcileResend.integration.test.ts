/**
 * What the server does with a believed or doubted answer (#14621, spec §6.2),
 * on real Postgres and Redis through the real agent route. Above all: a command
 * is delivered a second time at most once, and never after something else
 * happened to it.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/commandReconcileResend.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import type { ReconcileState } from '@breeze/shared';
import { and, eq } from 'drizzle-orm';
import type { Counter } from 'prom-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { withSystemDbAccessContext } from '../../db';
import { auditLogs, deviceCommands, devices } from '../../db/schema';
import * as reaper from '../../jobs/staleCommandReaper';
import * as agentWs from '../../routes/agentWs';
import * as automationActions from '../../services/automationActionResults';
import { ANONYMOUS_ACTOR_ID } from '../../services/auditEvents';
import { __resetDeliveryRefreshersForTests, registerDeliveryRefresher } from '../../services/commandDelivery';
import { readCommandDeliveries } from '../../services/commandDeliveryRecord';
import { expireRefusedClaimedCommandDelivery, releaseClaimedCommandDelivery } from '../../services/commandDispatch';
import { resendOnce, type ReconcileConnection } from '../../services/commandReconcile';
import { reconcileResendQueue, ResendQueue } from '../../services/commandReconcileBudget';
import { INSTANCE_ID } from '../../services/instanceIdentity';
import { followUpAfterCommit } from '../../services/commandResultFollowUp';
import { metricsRegistry } from '../../services/metricsRegistry';
import { getRedis } from '../../services/redis';
import { createOrganization, createSite } from './db-utils';
import {
  age, connectAgent, heartbeat, lostCommand, push, rowOf, seedDevice, settle, STORE, type AgentSocket, type Seeded,
} from './commandReconcileFixtures';
import { getTestDb, getTestRedis } from './setup';

let device: Seeded;
let session: string;
let sockets: AgentSocket[];

const connect = async (sessionId: string = session, api?: Parameters<typeof connectAgent>[2]) => {
  const socket = await connectAgent(device, sessionId, api);
  sockets.push(socket);
  return socket;
};

/** A lost command, and the request about it on a new connection. */
async function asking(type?: string, payload?: Record<string, unknown>) {
  const id = await lostCommand(device, session, type, payload);
  const socket = await connect();
  await socket.hello();
  return { id, socket, request: await socket.request(), before: await rowOf(id) };
}

/** Everything that waits for its turn to be re-sent, until `go`. */
function holdResends(): { reached: () => Promise<void>; go: () => void } {
  let go!: () => void;
  const gate = new Promise<void>((resolve) => { go = resolve; });
  const take = vi.spyOn(reconcileResendQueue, 'take').mockImplementation(async () => { await gate; return true; });
  return { reached: async () => { await vi.waitFor(() => expect(take).toHaveBeenCalled(), { interval: 5 }); }, go };
}

/** The delivery record of `commandId` waits for `go`, or fails. */
function onRecord(commandId: string, how: 'hold' | 'fail'): { reached: Promise<void>; go: () => void } {
  const client = getRedis()!;
  const evalScript = client.eval.bind(client) as (...args: unknown[]) => Promise<unknown>;
  let go!: () => void;
  let reach!: () => void;
  const gate = new Promise<void>((resolve) => { go = resolve; });
  const reached = new Promise<void>((resolve) => { reach = resolve; });
  vi.spyOn(client, 'eval').mockImplementation((async (...args: unknown[]) => {
    if (args.includes(`cmd-reconcile:delivery:${commandId}`)) {
      reach();
      if (how === 'fail') throw new Error('injected Redis error');
      await gate;
    }
    return evalScript(...args);
  }) as never);
  return { reached, go };
}

/** How often each outcome was counted while `act` ran. */
async function outcomesOf(act: () => Promise<unknown>): Promise<Record<string, number>> {
  const read = async () => Object.fromEntries((await (metricsRegistry.getSingleMetric('breeze_command_reconcile_outcomes_total') as Counter).get())
    .values.map(({ labels, value }) => [String(labels.outcome), value]));
  const before = await read();
  await act();
  return Object.fromEntries(Object.entries(await read()).map(([name, value]) => [name, value - (before[name] ?? 0)] as const).filter(([, n]) => n > 0));
}

const setStatus = (id: string, set: Partial<typeof deviceCommands.$inferInsert>) =>
  getTestDb().update(deviceCommands).set(set).where(eq(deviceCommands.id, id));
const auditsOf = (id: string) => getTestDb().select().from(auditLogs)
  .where(and(eq(auditLogs.resourceType, 'device_command'), eq(auditLogs.resourceId, id)));

beforeEach(async () => {
  vi.stubEnv('COMMAND_RECONCILE', 'on');
  vi.stubEnv('COMMAND_RECONCILE_ORG_IDS', '');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  device = await seedDevice();
  session = randomUUID();
  sockets = [];
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const socket of sockets) await socket.close();
  vi.unstubAllEnvs();
});

describe('a command the agent proves it never accepted', () => {
  it('is delivered once more: the same command, bound to the request, within its first deadline', async () => {
    const { id, socket, request, before } = await asking('hardware_profile', { sections: ['cpu'] });
    await socket.answer(request, 'never_accepted');

    expect(socket.commands()).toEqual([{ id, type: 'hardware_profile', payload: { sections: ['cpu'] }, redeliveryOf: request.requestId }]);
    const after = await rowOf(id);
    expect(after).toEqual({ ...before, redeliveredAt: expect.any(Date) });
    // On record like any delivery, under the claim it belongs to.
    const deliveries = (await readCommandDeliveries(id))!;
    expect(deliveries).toHaveLength(2);
    expect(deliveries[1]).toMatchObject({ sessionId: session, transport: 'ws', claimedAtMs: before.executedAt!.getTime() });
  });

  // The rule of the claim (#15086) would hold this one: an older setting was claimed a moment ago. A re-send is not a claim.
  it.each(['sent', 'pending'] as const)('is delivered once more while an older one of its type is open (%s)', async (status) => {
    const { id, socket, request, before } = await asking('set_auto_update');
    await getTestDb().insert(deviceCommands).values({
      deviceId: device.deviceId, type: 'set_auto_update', payload: {}, status,
      createdAt: new Date(before.createdAt.getTime() - 60_000), executedAt: status === 'sent' ? new Date() : null,
    });
    await socket.answer(request, 'never_accepted');
    expect(socket.commands().map((frame) => frame.id)).toEqual([id]);
  });

  it('is not asked about again, on this connection or the next, and a second "never accepted" changes nothing', async () => {
    const { id, socket, request } = await asking();
    await socket.answer(request, 'never_accepted');
    await socket.answer(request, 'never_accepted');
    await socket.close();
    await age(id, 60_000);
    const next = await connect();
    await next.hello();
    await next.answer(request, 'never_accepted');
    await settle();
    expect(next.requests()).toEqual([]);
    expect([...socket.commands(), ...next.commands()]).toHaveLength(1);
  });

  it('the result of the re-send ends the row, once', async () => {
    const { id, socket, request } = await asking();
    await socket.answer(request, 'never_accepted');
    await socket.say({ type: 'command_result', commandId: id, status: 'completed', exitCode: 0, stdout: 'first' });
    await socket.say({ type: 'command_result', commandId: id, status: 'failed', exitCode: 1, stdout: 'second' });
    expect(await rowOf(id)).toMatchObject({ status: 'completed', result: { stdout: 'first' } });
  });

  it('writes one audit entry, by the system', async () => {
    const { id, socket, request, before } = await asking();
    await socket.answer(request, 'never_accepted');
    await vi.waitFor(async () => expect(await auditsOf(id)).toHaveLength(1));
    expect((await auditsOf(id))[0]).toMatchObject({
      orgId: device.orgId, actorType: 'system', actorId: ANONYMOUS_ACTOR_ID, action: 'device_command.redelivered', result: 'success',
      details: {
        deviceId: device.deviceId, commandType: 'refresh_inventory', firstSentAt: before.executedAt!.toISOString(),
        reason: 'agent_never_accepted', storeId: STORE, delivered: 'yes',
      },
    });
  });

  it('goes out although the relay still remembers the first delivery as sent', async () => {
    const { id, socket, request } = await asking();
    await getTestRedis().set(`agent-relay-claim:${device.agentId}:${id}`, 'sent', 'PX', 600_000);
    await socket.answer(request, 'never_accepted');
    expect(socket.commands()).toHaveLength(1);
  });

  it('waits for a command the server owes the agent because of a result', async () => {
    const { socket, request } = await asking();
    let delivered!: () => void;
    const owed = followUpAfterCommit({
      label: 'test', agentId: device.agentId,
      deliver: () => new Promise((resolve) => { delivered = () => resolve({ ok: true } as never); }),
    })!;
    const running = owed.run();
    const answered = socket.answer(request, 'never_accepted');
    await settle(300);
    expect(socket.commands()).toEqual([]);
    delivered();
    await Promise.all([running, answered]);
    expect(socket.commands()).toHaveLength(1);
  });
});

describe('every other answer', () => {
  it.each<ReconcileState>(['running', 'finished', 'indeterminate'])('%s changes nothing', async (state) => {
    const { id, socket, request, before } = await asking();
    await socket.answer(request, state);
    await settle();
    expect(await rowOf(id)).toEqual(before);
    expect(socket.commands()).toEqual([]);
    expect(await auditsOf(id)).toEqual([]);
  });

  it('after finished, the replayed result ends the row on its own path', async () => {
    const { id, socket, request } = await asking();
    await socket.answer(request, 'finished');
    await socket.say({ type: 'command_result', commandId: id, status: 'completed', exitCode: 0, stdout: 'ok' });
    expect(await rowOf(id)).toMatchObject({ status: 'completed', redeliveredAt: null });
  });

  it.each([
    ['to a session nobody named', () => null, 60_000],
    ['to this very session, a moment ago', () => session, 0],
  ])('never accepted, with another delivery on record since the ask, %s: not believed', async (_name, sessionId, agoMs) => {
    const { id, socket, request, before } = await asking();
    await getTestRedis().rpush(`cmd-reconcile:delivery:${id}`, JSON.stringify({
      sessionId: sessionId(), epoch: null, transport: 'heartbeat', claimedAtMs: before.executedAt!.getTime(), atMs: Date.now() - agoMs,
    }));
    await socket.answer(request, 'never_accepted');
    expect(socket.commands()).toEqual([]);
    expect(await rowOf(id)).toEqual(before);
  });
});

describe('a command that must not run late', () => {
  it.each(['reboot', 'shutdown', 'reboot_safe_mode', 'schedule_reboot'])('%s fails at once as not received', async (type) => {
    const { id, socket, request } = await asking(type, type === 'schedule_reboot' ? { delayMinutes: 5 } : {});
    await socket.answer(request, 'never_accepted');
    expect(socket.commands()).toEqual([]);
    const row = await rowOf(id);
    expect(row).toMatchObject({ status: 'failed', redeliveredAt: null, result: { status: 'not_received', reason: 'agent_never_accepted' } });
    expect(row.completedAt).not.toBeNull();
    await vi.waitFor(async () => expect(await auditsOf(id)).toHaveLength(1));
    expect((await auditsOf(id))[0]).toMatchObject({ action: 'device_command.not_received', details: { delivered: 'no', storeId: STORE } });

    // Final: the agent gave the command up, so a result can only be a mistake.
    await socket.say({ type: 'command_result', commandId: id, status: 'completed', exitCode: 0 });
    expect(await rowOf(id)).toEqual(row);
  });

  it('one of the records that own it cannot be ended: the others still are, and it is said which', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const actions = vi.spyOn(automationActions, 'applyAutomationActionTerminal').mockRejectedValue(new Error('injected'));
    const others = vi.spyOn(reaper, 'propagateTimedOutDeviceCommand');
    const { id, socket, request } = await asking('reboot');
    await socket.answer(request, 'never_accepted');
    expect(actions).toHaveBeenCalledWith(expect.objectContaining({ commandId: id, terminalStatus: 'failed' }));
    expect(others).toHaveBeenCalledWith(expect.objectContaining({ commandId: id, kind: 'expired', endKind: 'no_answer' }));
    expect(errors.mock.calls.some(([message]) => String(message).includes(id) && String(message).includes('automation action'))).toBe(true);
    expect(await rowOf(id)).toMatchObject({ status: 'failed' });
  });

  it.each([
    ['cancelled', { status: 'cancelled' }],
    ['answered', { status: 'completed' }],
    ['given back to the heartbeat', { status: 'pending', executedAt: null }],
  ])('one that was %s since the ask is left as it is', async (_name, set) => {
    const { id, socket, request } = await asking('reboot');
    await setStatus(id, set);
    const before = await rowOf(id);
    await socket.answer(request, 'never_accepted');
    expect(await rowOf(id)).toEqual(before);
    expect(await auditsOf(id)).toEqual([]);
  });

  const elsewhere = async () => {
    const org = await createOrganization({ partnerId: device.partnerId });
    return { orgId: org.id, siteId: (await createSite({ orgId: org.id })).id };
  };
  it.each([
    ['has another agent id', async () => ({ agentId: `other-${randomUUID()}` })],
    ['is another install', async () => ({ installIncarnation: 2, incarnationStartedAt: new Date() })],
    ['is in another organization', elsewhere],
  ])('one whose device %s since the ask is left as it is, and so is one that could be sent again', async (_name, change) => {
    for (const type of ['reboot', 'refresh_inventory']) {
      device = await seedDevice();
      const { id, socket, request } = await asking(type);
      await setStatus(id, { submittedOrgId: null }); // the connection's own identity is all there is to compare
      const before = await rowOf(id);
      await getTestDb().update(devices).set(await change()).where(eq(devices.id, device.deviceId));
      await socket.answer(request, 'never_accepted');
      expect(await rowOf(id)).toEqual(before);
      expect(socket.commands()).toEqual([]);
    }
  });

  it.each([
    ['another process', { instanceId: 'another-process', connectionToken: 'x' }],
    ['another connection', { instanceId: INSTANCE_ID, connectionToken: 'x' }],
  ])('one is left as it is when the agent\'s lease names %s', async (_name, lease) => {
    const { id, socket, request, before } = await asking('reboot');
    await getTestRedis().set(`agent-presence:${device.agentId}`, JSON.stringify(lease));
    await socket.answer(request, 'never_accepted');
    expect(await rowOf(id)).toEqual(before);
  });

  it('a restart that became a patch job\'s own is left to its recovery', async () => {
    const { id, socket, request } = await asking('schedule_reboot', { delayMinutes: 5 });
    await setStatus(id, { payload: { delayMinutes: 5, patchJobId: randomUUID() } });
    await socket.answer(request, 'never_accepted');
    expect(await rowOf(id)).toMatchObject({ status: 'sent' });
  });
});

describe('a setting, where the newest command wins', () => {
  /** A lost older command, then `change`, then the agent's answer. */
  const resentAfter = async (type: string, change: (older: Awaited<ReturnType<typeof rowOf>>) => Promise<unknown>) => {
    const { id, socket, request, before } = await asking(type);
    await change(before);
    const written = socket.commands().length;
    await socket.answer(request, 'never_accepted');
    const resent = socket.commands().slice(written).some((frame) => frame.id === id);
    expect((await rowOf(id)).redeliveredAt !== null).toBe(resent);
    return resent;
  };
  const insert = (older: { createdAt: Date }, type: string, ms: number, set: Partial<typeof deviceCommands.$inferInsert>) =>
    getTestDb().insert(deviceCommands).values({
      deviceId: device.deviceId, type, payload: {}, createdAt: new Date(older.createdAt.getTime() + ms), ...set,
    });

  it('is sent again when nothing newer exists', async () => {
    expect(await resentAfter('set_auto_update', async () => {})).toBe(true);
  });

  it.each([
    ['the agent has', { status: 'sent', executedAt: new Date() }],
    ['the agent has carried out', { status: 'completed', executedAt: new Date(), completedAt: new Date() }],
    ['the agent could not carry out', { status: 'failed', executedAt: new Date(), completedAt: new Date() }],
    ['the agent never answered', { status: 'timeout', executedAt: new Date(), completedAt: new Date() }],
    ['was cancelled after it went out', { status: 'cancelled', executedAt: new Date(), completedAt: new Date() }],
    ['is about to go out', { status: 'pending' }],
  ])('is not when a newer one exists that %s', async (_name, set) => {
    expect(await resentAfter('set_log_level', (older) => insert(older, 'set_log_level', 1_000, set))).toBe(false);
  });

  it.each([
    ['peripheral_policy_sync', 'peripheral_policy_sync_v2'],
    ['peripheral_policy_sync_v2', 'peripheral_policy_sync'],
  ])('%s gives way to a newer %s: both drive the same enforcement', async (type, newer) => {
    expect(await resentAfter(type, (older) => insert(older, newer, 1_000, { status: 'completed', executedAt: new Date(), completedAt: new Date() }))).toBe(false);
  });

  it.each([
    ['an older one', 'set_log_level', -1_000, { status: 'completed', executedAt: new Date(), completedAt: new Date() }],
    ['a newer one that was cancelled before it went out', 'set_log_level', 1_000, { status: 'cancelled', completedAt: new Date() }],
    ['a newer command of another kind', 'set_auto_update', 1_000, { status: 'completed', executedAt: new Date(), completedAt: new Date() }],
  ])('is sent again in spite of %s', async (_name, type, ms, set) => {
    expect(await resentAfter('set_log_level', (older) => insert(older, type, ms, set))).toBe(true);
  });

  // #16022: two of one transaction have the same created_at. The one written later is the newer.
  it.each([
    ['the later one is lost: it is sent again', -1, true],
    ['the earlier one is lost: it is not', 1, false],
  ])('of two queued in one transaction, one finished, %s', async (_name, written, resent) => {
    const done = { status: 'completed', executedAt: new Date(), completedAt: new Date() };
    expect(await resentAfter('set_log_level', (lost) => insert(lost, 'set_log_level', 0, { ...done, queueSeq: lost.queueSeq! + written }))).toBe(resent);
  });

  it('a newer one queued while the older is on its way out is written after it', async () => {
    const { id, socket, request } = await asking('set_auto_update', { enabled: false });
    const record = onRecord(id, 'hold');
    const answered = socket.answer(request, 'never_accepted');
    await record.reached;
    const newer = push(device, 'set_auto_update', { enabled: true });
    await settle(200);
    expect(socket.commands()).toEqual([]);
    record.go();
    await Promise.all([answered, newer]);
    // Either the older one gave way, or it went first. Never the older one last.
    expect(socket.commands().at(-1)!.id).toBe(await newer);
  });
});

describe('something else happens to the command before it is sent again', () => {
  /** Runs `change` once the answer was believed, just before the re-send is prepared. */
  const beforeTheResend = async (change: (id: string) => Promise<unknown>, type?: string) => {
    const { id, socket, request } = await asking(type);
    const held = holdResends();
    const answered = socket.answer(request, 'never_accepted');
    await held.reached();
    await change(id);
    held.go();
    await answered;
    return { id, socket };
  };
  /** The latest moment: the re-send is recorded, the frame would be next. */
  const beforeTheWrite = async (change: (id: string, socket: AgentSocket) => Promise<unknown>) => {
    const { id, socket, request } = await asking();
    const record = onRecord(id, 'hold');
    const answered = socket.answer(request, 'never_accepted');
    await record.reached;
    await change(id, socket);
    record.go();
    await answered;
    return { id, socket };
  };

  const CHANGES: Array<[string, (id: string) => Promise<unknown>, Record<string, unknown>]> = [
    ['the reaper timed it out', async (id) => {
      await age(id, 30 * 60_000);
      expect(await withSystemDbAccessContext(() => reaper.reapStaleDeviceCommands())).toBe(1);
    }, { status: 'failed', result: { timedOutBy: 'server' } }],
    ['it was cancelled', (id) => setStatus(id, { status: 'cancelled' }), { status: 'cancelled' }],
    ['its result came after all', (id) => setStatus(id, { status: 'completed', result: { status: 'completed' } }), { status: 'completed' }],
    ['it was given back and claimed again', (id) => setStatus(id, { executedAt: new Date() }), { status: 'sent' }],
    ['another process sent it again', (id) => setStatus(id, { redeliveredAt: new Date('2027-01-01T00:00:00Z') }), { status: 'sent' }],
  ];
  it.each(CHANGES)('%s: nothing is sent', async (_name, change, expected) => {
    for (const run of [beforeTheResend, beforeTheWrite]) {
      device = await seedDevice();
      let id!: string;
      let socket!: AgentSocket;
      expect(await outcomesOf(async () => { ({ id, socket } = await run(change)); })).toEqual({ changed: 1 });
      expect(socket.commands()).toEqual([]);
      const row = await rowOf(id);
      expect(row).toMatchObject(expected);
      if (_name !== 'another process sent it again') expect(row.redeliveredAt).toBeNull();
      expect(await auditsOf(id)).toEqual([]);
    }
  });

  it('the device was decommissioned: nothing is sent, by the same check as a first delivery', async () => {
    const { id, socket } = await beforeTheResend(() =>
      getTestDb().update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, device.deviceId)));
    expect(socket.commands()).toEqual([]);
    expect(await rowOf(id)).toMatchObject({ status: 'sent', redeliveredAt: null });
  });

  it('too little of its time is left when its turn comes: nothing is sent', async () => {
    // The row does not change: only the clock does.
    const later = Date.now() + 26 * 60_000 + 1_000; // sent a minute ago, 30 minutes to run, a tenth of that must be left
    let id!: string;
    let socket!: AgentSocket;
    expect(await outcomesOf(async () => {
      ({ id, socket } = await beforeTheResend(async () => { vi.spyOn(Date, 'now').mockReturnValue(later); }));
    })).toEqual({ over_budget: 1 }); // it waited too long: nothing happened to the row
    expect(socket.commands()).toEqual([]);
    expect(await rowOf(id)).toMatchObject({ status: 'sent', redeliveredAt: null });
  });

  it('its delivery deadline passed: nothing is sent', async () => {
    const id = await lostCommand(device, session);
    const deliverBy = new Date(Date.now() + 5 * 60_000);
    await setStatus(id, { deliverBy });
    const socket = await connect();
    await socket.hello();
    const request = await socket.request();
    vi.spyOn(Date, 'now').mockReturnValue(deliverBy.getTime()); // plenty is left to run
    await socket.answer(request, 'never_accepted');
    expect(socket.commands()).toEqual([]);
    expect(await rowOf(id)).toMatchObject({ status: 'sent', redeliveredAt: null });
  });

  it('a newer connection took the agent over: written to neither', async () => {
    let newer!: AgentSocket;
    const { id, socket } = await beforeTheWrite(async () => { newer = await connect(); });
    expect([...socket.commands(), ...newer.commands()]).toEqual([]);
    expect(await rowOf(id)).toMatchObject({ status: 'sent', redeliveredAt: null });
  });

  it('the agent moved to another process, which this one has not noticed: nothing is sent', async () => {
    const { id, socket } = await beforeTheResend(() =>
      getTestRedis().set(`agent-presence:${device.agentId}`, JSON.stringify({ instanceId: 'another-process', connectionToken: 'x' })));
    expect(socket.commands()).toEqual([]);
    expect(await rowOf(id)).toMatchObject({ redeliveredAt: null });
  });

  it('the switch was turned off: nothing is sent', async () => {
    let id!: string;
    let socket!: AgentSocket;
    expect(await outcomesOf(async () => {
      ({ id, socket } = await beforeTheResend(async () => { vi.stubEnv('COMMAND_RECONCILE', 'off'); }));
    })).toEqual({ not_written: 1 });
    expect(socket.commands()).toEqual([]);
    expect(await rowOf(id)).toMatchObject({ redeliveredAt: null });
  });

  // Checked before the wait for the record too, so here only the last check can stop it.
  it.each([
    ['the switch was turned off', async () => { vi.stubEnv('COMMAND_RECONCILE', 'off'); }],
    ['its time ran out', async () => { vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 26 * 60_000 + 1_000); }],
  ])('%s while its delivery was being recorded: nothing is sent', async (_name, change) => {
    const { id, socket } = await beforeTheWrite(change);
    expect(await readCommandDeliveries(id)).toHaveLength(2); // the first delivery, and the one that was about to be
    expect(socket.commands()).toEqual([]);
    expect(await rowOf(id)).toMatchObject({ status: 'sent', redeliveredAt: null });
  });
});

describe('a re-send that cannot be made leaves the row as it is, never back in the queue', () => {
  const staysPut = async (id: string, socket: AgentSocket) => {
    expect(socket.commands()).toEqual([]);
    expect(await rowOf(id)).toMatchObject({ status: 'sent', redeliveredAt: null });
    expect(await heartbeat(device, session)).toEqual([]);
  };

  it('its payload could not be prepared', async () => {
    const { id, socket, request } = await asking();
    registerDeliveryRefresher('refresh_inventory', async () => { throw new Error('injected'); });
    try {
      await socket.answer(request, 'never_accepted');
    } finally {
      __resetDeliveryRefreshersForTests();
    }
    await staysPut(id, socket);
  });

  it('its delivery could not be recorded', async () => {
    const { id, socket, request } = await asking();
    onRecord(id, 'fail');
    await socket.answer(request, 'never_accepted');
    vi.mocked(getRedis()!.eval).mockRestore();
    await staysPut(id, socket);
  });

  it('the delivery records could not be read again', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { id, socket, request } = await asking();
    const pipelines = vi.spyOn(getRedis()!, 'pipeline').mockImplementation(() => { throw new Error('injected Redis error'); });
    await socket.answer(request, 'never_accepted');
    pipelines.mockRestore();
    expect(errors.mock.calls.some(([message]) => String(message).includes(id))).toBe(true);
    await staysPut(id, socket);
  });

  it('the budget has no place for it in time', async () => {
    const { id, socket, request } = await asking();
    vi.spyOn(reconcileResendQueue, 'take').mockResolvedValue(false);
    await socket.answer(request, 'never_accepted');
    await staysPut(id, socket);
  });

  it('a sender that only now learns that the first delivery failed does not put a re-sent command back', async () => {
    const { id, socket, request, before } = await asking();
    await socket.answer(request, 'never_accepted');
    const after = await rowOf(id);
    await releaseClaimedCommandDelivery(id, before.executedAt!, 'later');
    await expireRefusedClaimedCommandDelivery(id, before.executedAt!, 'later', 'refused');
    expect(await rowOf(id)).toEqual(after);
    expect(await heartbeat(device, session)).toEqual([]);
  });
});

describe('the budget for re-sends', () => {
  it('ten a second, in the order they asked, and none past its deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const queue = new ResendQueue();
      const order: number[] = [];
      for (let i = 0; i < 25; i += 1) void queue.take(60_000).then((go) => { if (go) order.push(i); });
      const late = queue.take(500);
      await vi.advanceTimersByTimeAsync(0);
      expect(order).toHaveLength(10);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(order).toHaveLength(20);
      await expect(late).resolves.toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(order).toEqual(Array.from({ length: 25 }, (_, i) => i));
    } finally {
      vi.useRealTimers();
    }
  });

  it('an agent that is owed many has one place in the queue, so another waits for one of them at most', async () => {
    const first = await connect();
    const ids = [await push(device), await push(device), await push(device)];
    for (const id of ids) await age(id, 60_000);
    await first.close();
    const socket = await connect();
    await socket.hello();
    const request = await socket.request();
    let waiting = 0;
    let most = 0;
    vi.spyOn(reconcileResendQueue, 'take').mockImplementation(async () => {
      most = Math.max(most, waiting += 1);
      await settle(20);
      waiting -= 1;
      return true;
    });
    await socket.answer(request, 'never_accepted');
    expect(most).toBe(1);
    expect(socket.commands().map((frame) => frame.id).sort()).toEqual([...ids].sort());
  });
});

describe('two at once', () => {
  it('two answers settled at the same time on one connection send one command', async () => {
    const id = await lostCommand(device, session);
    const socket = await connect();
    const { executedAt } = await rowOf(id);
    const lease = JSON.parse((await getTestRedis().get(`agent-presence:${device.agentId}`))!);
    const connection: ReconcileConnection = {
      agentId: device.agentId, deviceId: device.deviceId, orgId: device.orgId, installIncarnation: 1,
      connectionToken: lease.connectionToken, epoch: () => lease.epoch,
    };
    const outcomes = await Promise.all([1, 2, 3].map(() =>
      resendOnce({ id, type: 'refresh_inventory', executedAt: executedAt!, deliverBy: null }, connection, { requestId: randomUUID(), storeId: STORE })));
    expect(outcomes.filter((outcome) => outcome === 'resent')).toHaveLength(1);
    expect(socket.commands()).toHaveLength(1);
  });

  // Last: a second module graph stands in for the other process, and later dynamic imports would resolve to it.
  it('the agent moves to another API process in the middle of a re-send and claims there, too, that it never got the command', async () => {
    const { id, socket: here, request } = await asking();
    // This process is past every check but the row.
    const record = onRecord(id, 'hold');
    const answered = here.answer(request, 'never_accepted');
    await record.reached;

    vi.resetModules();
    const other = await import('../../routes/agentWs');
    expect(other).not.toBe(agentWs);
    const there = await connect(session, other);
    await there.hello();
    await there.answer(await there.request(), 'never_accepted');
    expect(there.commands()).toHaveLength(1);

    record.go();
    await answered;
    expect(here.commands()).toEqual([]);
    // Each recorded the delivery it was about to make; one of them made it.
    expect(await readCommandDeliveries(id)).toHaveLength(3);
    await (await import('../../services/redis')).closeRedis();
  });
});
