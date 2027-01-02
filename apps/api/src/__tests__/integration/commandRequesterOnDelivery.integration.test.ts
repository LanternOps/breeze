/**
 * #5137, #14621: a command that is pushed, or sent again after a reconnect, is
 * checked against its captured requester like one the heartbeat claims.
 *
 * Real Postgres and Redis. The re-send goes through the real agent route, with
 * the reconcile switch on. Statements are counted with the postgres.js `debug`
 * hook, as in commandAuthorizationSubject.integration.test.ts.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { Counter } from 'prom-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const recorder = vi.hoisted(() => ({ recording: false, statements: [] as string[] }));
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (...args: unknown[]) => {
    const options = (typeof args[0] === 'string' ? args[1] : args[0]) as
      | { connection?: { application_name?: string } }
      | undefined;
    if (options?.connection?.application_name !== 'breeze-api') return original(...args);
    const instrumented = {
      ...options,
      debug: (_connection: number, query: string) => {
        if (recorder.recording) recorder.statements.push(query);
      },
    };
    return typeof args[0] === 'string' ? original(args[0], instrumented) : original(instrumented);
  };
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped };
});

import { withDbAccessContext, type DbAccessContext } from '../../db';
import {
  auditLogs, deviceCommands, devices, permissions, rolePermissions, sensitiveDataScans,
} from '../../db/schema';
import { authorizationSubjectFor } from '../../services/commandAuthorizationSubject';
import { claimPendingCommandForDelivery } from '../../services/commandDispatch';
import { reconcileResendQueue, RECONCILE_RECHECK_MAX_MS, RECONCILE_RECHECK_MIN_MS } from '../../services/commandReconcileBudget';
import { cancelledCommandError } from '../../services/commandCancelMessage';
import { dispatchDeviceCommand, type DispatchDeviceCommandInput } from '../../services/dispatchDeviceCommand';
import { metricsRegistry } from '../../services/metricsRegistry';
import { getRedis } from '../../services/redis';
import { connectAgent, lostCommand, rowOf, seedDevice, settle, type AgentSocket, type Seeded } from './commandReconcileFixtures';
import { assignUserToPartner, createRole, createUser, grantRolePermissions } from './db-utils';
import { getTestDb } from './setup';

const EXECUTE = { resource: 'devices', action: 'execute' };
const READ = { resource: 'devices', action: 'read' };

let device: Seeded;
let user: { id: string };
let roleId: string;

beforeEach(async () => {
  device = await seedDevice();
  user = await createUser({ partnerId: device.partnerId, orgId: null, email: `u-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'partner', partnerId: device.partnerId });
  roleId = role!.id;
  await grantRolePermissions(roleId, [READ, EXECUTE]);
  await assignUserToPartner(user.id, device.partnerId, roleId, 'all');
});

async function losePermission() {
  const [execute] = await getTestDb().select({ id: permissions.id }).from(permissions)
    .where(and(eq(permissions.resource, EXECUTE.resource), eq(permissions.action, EXECUTE.action))).limit(1);
  const gone = await getTestDb().delete(rolePermissions)
    .where(and(eq(rolePermissions.roleId, roleId), eq(rolePermissions.permissionId, execute!.id))).returning();
  expect(gone).toHaveLength(1);
}
const RESOLVER = sql`EXECUTE ON FUNCTION public.breeze_command_requester_memberships(uuid[], uuid)`;
const COMMANDS = sql`SELECT ON public.device_commands`;
/** A real SQL error: the role may not call the resolver, or not read the command itself. */
async function whileUnreadable<T>(work: () => Promise<T>, what = RESOLVER): Promise<T> {
  await getTestDb().execute(sql`REVOKE ${what} FROM breeze_app`);
  try {
    return await work();
  } finally {
    await getTestDb().execute(sql`GRANT ${what} TO breeze_app`);
  }
}
/**
 * What the process runs meanwhile. Audit rows are written behind the back of the caller, so
 * a test waits for those it causes (`audited`, `dispatched`): else they count in a later one.
 */
async function measured(work: () => Promise<unknown>): Promise<string[]> {
  recorder.statements = [];
  recorder.recording = true;
  try {
    await work();
    return [...recorder.statements];
  } finally {
    recorder.recording = false;
  }
}
const requesterReads = (statements: string[]) => statements.filter((q) => q.includes('breeze_command_requester_memberships')).length;
/**
 * What `one` ran on top of `none`. Transaction framing is
 * left out: the commit of an earlier transaction may be logged late, and a new one shows by its set_config.
 */
function added(none: string[], one: string[]): string[] {
  const left = none.map(normalized);
  return one.map(normalized).filter((q) => {
    if (/^(savepoint|release|rollback|begin|commit)\b/i.test(q)) return false;
    const at = left.indexOf(q);
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
}
const normalized = (query: string) => query.replace(/\s+/g, ' ').trim();
const auditsOf = (id: string) => getTestDb().select().from(auditLogs)
  .where(and(eq(auditLogs.resourceType, 'device_command'), eq(auditLogs.resourceId, id)));
/** The audit row of a cancel or a re-send is there. */
const audited = (id: string) => vi.waitFor(async () => expect(await auditsOf(id)).toHaveLength(1), { timeout: 5_000 });
/** The audit row of the dispatch is there. */
const dispatched = (id: string) => vi.waitFor(async () => expect(
  await getTestDb().select({ id: auditLogs.id }).from(auditLogs).where(sql`${auditLogs.details}->>'commandId' = ${id}`),
).toHaveLength(1), { timeout: 5_000 });

describe('the push', () => {
  const context = (): DbAccessContext => ({
    scope: 'partner', orgId: null, accessibleOrgIds: [device.orgId], accessiblePartnerIds: [device.partnerId],
    currentPartnerId: device.partnerId, userId: user.id,
  });
  const setDevice = (status: 'online' | 'offline') =>
    getTestDb().update(devices).set({ status }).where(eq(devices.id, device.deviceId));
  const dispatch = async (input: Partial<DispatchDeviceCommandInput> = {}) => {
    const res = await withDbAccessContext(context(), () => dispatchDeviceCommand({
      deviceId: device.deviceId, type: 'rollback_patches', payload: { patchIds: [] }, userId: user.id, ...input,
    }));
    if (!res.ok) throw new Error(`dispatch refused: ${res.code}`);
    await dispatched(res.command.id);
    return res;
  };
  /** Queued while the device is away, so that the test decides when it is claimed. */
  const queue = async (input: Partial<DispatchDeviceCommandInput> = {}) => {
    await setDevice('offline');
    const res = await dispatch(input);
    expect(res.delivery).toBe('queued_offline');
    await setDevice('online');
    return res.command.id;
  };

  it('the requester still holds the permission: claimed', async () => {
    const id = await queue();
    expect(await claimPendingCommandForDelivery(id)).toMatchObject({ status: 'claimed', id });
    expect((await rowOf(id)).status).toBe('sent');
  });

  it('the requester lost it after queueing: cancelled, on the audit log', async () => {
    const id = await queue();
    await losePermission();
    expect(await claimPendingCommandForDelivery(id)).toEqual({ status: 'cancelled', id, reason: 'authorization_revoked' });
    expect(await rowOf(id)).toMatchObject({
      status: 'cancelled', executedAt: null,
      result: { status: 'cancelled', reason: 'authorization_revoked', cancelledBy: 'claim_eligibility' },
    });
    await audited(id);
    expect((await auditsOf(id))[0]).toMatchObject({
      orgId: device.orgId, action: 'device_command.claim_cancelled', result: 'denied',
      details: { commandType: 'rollback_patches', deviceId: device.deviceId, requesterId: user.id, reason: 'authorization_revoked' },
    });
  });

  it('the record that owns the command ends with it', async () => {
    const [scan] = await getTestDb().insert(sensitiveDataScans).values({
      orgId: device.orgId, deviceId: device.deviceId, requestedBy: user.id, status: 'running', summary: { source: 'manual' },
    }).returning();
    const id = await queue({ type: 'sensitive_data_scan', payload: { scanId: scan!.id } });
    await losePermission();
    expect(await claimPendingCommandForDelivery(id)).toMatchObject({ status: 'cancelled', reason: 'authorization_revoked' });
    const [after] = await getTestDb().select().from(sensitiveDataScans).where(eq(sensitiveDataScans.id, scan!.id));
    expect(after).toMatchObject({
      status: 'failed', summary: { dispatch: { error: expect.stringContaining('(authorization_revoked)') } },
    });
    await audited(id);
  });

  it('the person who just clicked is told that it was cancelled, and why, and the agent gets nothing', async () => {
    const socket = await connectAgent(device, randomUUID());
    try {
      const sent = await dispatch();
      expect(sent.delivery).toBe('delivered');
      expect(socket.commands().map(({ id }) => id)).toEqual([sent.command.id]);
      await losePermission();
      const refused = await dispatch();
      expect(refused).toMatchObject({ delivery: 'cancelled', cancelReason: 'authorization_revoked', command: { status: 'cancelled' } });
      expect(cancelledCommandError(refused.cancelReason)).toContain('authorization_revoked');
      expect(socket.commands()).toHaveLength(1);
      await audited(refused.command.id);
    } finally {
      await socket.close();
    }
  });

  it('the check could not be read: left for the next claim, which answers it', async () => {
    const id = await queue();
    expect(await whileUnreadable(() => claimPendingCommandForDelivery(id)))
      .toEqual({ status: 'held', id, reason: 'eligibility_check_failed' });
    expect(await rowOf(id)).toMatchObject({ status: 'pending', result: null });
    expect(await claimPendingCommandForDelivery(id)).toMatchObject({ status: 'claimed' });
  });

  it('costs one read with a stored requester, and none without', async () => {
    const without = await queue({ requesterSession: false });
    expect((await rowOf(without)).authorizationSubject).toBeNull();
    const none = await measured(() => claimPendingCommandForDelivery(without));
    const withOne = await queue();
    expect((await rowOf(withOne)).authorizationSubject).not.toBeNull();
    const one = await measured(() => claimPendingCommandForDelivery(withOne));
    expect((await rowOf(without)).status).toBe('sent');
    expect((await rowOf(withOne)).status).toBe('sent');
    expect([requesterReads(none), requesterReads(one)]).toEqual([0, 1]);
    expect(added(none, one)).toEqual([expect.stringContaining('breeze_command_requester_memberships')]);
  });
});

describe('the re-send after a reconnect, with the switch on', () => {
  let sockets: AgentSocket[];
  let realSetTimeout: typeof setTimeout;

  beforeEach(() => {
    vi.stubEnv('COMMAND_RECONCILE', 'on');
    vi.stubEnv('COMMAND_RECONCILE_ORG_IDS', '');
    for (const level of ['warn', 'log', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
    sockets = [];
    realSetTimeout = globalThis.setTimeout;
  });
  afterEach(async () => {
    for (const socket of sockets) await socket.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  /** A lost command with (or without) its requester, and the request about it on a new connection. */
  async function asking(requester = true, type?: string) {
    const session = randomUUID();
    const id = await lostCommand(device, session, type);
    if (requester) {
      await getTestDb().update(deviceCommands)
        .set({ authorizationSubject: authorizationSubjectFor(user.id, { permission: EXECUTE, scope: 'partner' }) })
        .where(eq(deviceCommands.id, id));
    }
    const socket = await connectAgent(device, session);
    sockets.push(socket);
    await socket.hello();
    return { id, socket, request: await socket.request(), before: await rowOf(id) };
  }
  const outcomeCounts = async (): Promise<Record<string, number>> =>
    Object.fromEntries((await (metricsRegistry.getSingleMetric('breeze_command_reconcile_outcomes_total') as Counter).get())
      .values.map(({ labels, value }) => [String(labels.outcome), value]));
  const gained = (before: Record<string, number>, after: Record<string, number>) =>
    Object.fromEntries(Object.entries(after).map(([name, value]) => [name, value - (before[name] ?? 0)] as const).filter(([, n]) => n > 0));
  async function outcomesOf(act: () => Promise<unknown>): Promise<Record<string, number>> {
    const before = await outcomeCounts();
    await act();
    return gained(before, await outcomeCounts());
  }
  /** The waits for another try, held until `run`. */
  function holdRechecks() {
    const held: Array<() => void> = [];
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...args: unknown[]) => {
      if (ms !== undefined && ms >= RECONCILE_RECHECK_MIN_MS && ms <= RECONCILE_RECHECK_MAX_MS && String(fn).includes('timers.delete')) {
        held.push(fn);
        return realSetTimeout(() => {}, 0);
      }
      return (realSetTimeout as (...a: unknown[]) => unknown)(fn, ms, ...args);
    }) as never);
    return { waiting: () => held.length, run: () => { held.splice(0).forEach((fn) => fn()); } };
  }

  it('the requester still holds the permission: sent again', async () => {
    const { id, socket, request } = await asking();
    expect(await outcomesOf(() => socket.answer(request, 'never_accepted'))).toEqual({ resent: 1 });
    expect(socket.commands()).toMatchObject([{ id, redeliveryOf: request.requestId }]);
  });

  it('the requester lost it: not sent, and the row ends at its deadline', async () => {
    const { id, socket, request, before } = await asking();
    await losePermission();
    const rechecks = holdRechecks();
    expect(await outcomesOf(() => socket.answer(request, 'never_accepted'))).toEqual({ not_eligible: 1 });
    expect(rechecks.waiting()).toBe(0);
    expect(socket.commands()).toEqual([]);
    expect(await rowOf(id)).toEqual(before);
    expect(await auditsOf(id)).toEqual([]);
  });

  it.each([
    ['the check could not be read', 'still holds the permission: sent then', RESOLVER, async () => {}, 'resent', 1],
    ['the check could not be read', 'has lost the permission: not sent', RESOLVER, losePermission, 'not_eligible', 0],
    ['the command could not be read', 'still holds the permission: sent then', COMMANDS, async () => {}, 'resent', 1],
  ] as const)('%s: the row is left as it is and tried again; the requester %s', async (_what, _name, unreadable, change, outcome, sent) => {
    const { id, socket, request, before } = await asking();
    const rechecks = holdRechecks();
    await whileUnreadable(async () => {
      expect(await outcomesOf(() => socket.answer(request, 'never_accepted'))).toEqual({ check_failed: 1 });
      expect(rechecks.waiting()).toBe(1);
      // Still unreadable at the second try.
      expect(await outcomesOf(async () => {
        rechecks.run();
        await vi.waitFor(() => expect(rechecks.waiting()).toBe(1), { timeout: 5_000 });
      })).toEqual({ check_failed: 1 });
    }, unreadable);
    expect(socket.commands()).toEqual([]);
    expect(await rowOf(id)).toEqual(before);

    await change();
    const counted = await outcomeCounts();
    rechecks.run();
    await vi.waitFor(async () => expect(gained(counted, await outcomeCounts())).toEqual({ [outcome]: 1 }), { timeout: 5_000 });
    expect(socket.commands()).toHaveLength(sent);
    expect((await rowOf(id)).redeliveredAt !== null).toBe(sent === 1);
    if (sent === 1) await audited(id);
    expect(rechecks.waiting()).toBe(0);
  });

  it.each([
    ['it was given back and claimed again', undefined, (id: string) =>
      getTestDb().update(deviceCommands).set({ executedAt: new Date() }).where(eq(deviceCommands.id, id))],
    ['it was cancelled', undefined, (id: string) =>
      getTestDb().update(deviceCommands).set({ status: 'cancelled' }).where(eq(deviceCommands.id, id))],
    ['a newer setting was carried out', 'set_auto_update', () => getTestDb().insert(deviceCommands).values({
      deviceId: device.deviceId, type: 'set_auto_update', payload: {}, status: 'completed', executedAt: new Date(), completedAt: new Date(),
    })],
  ] as const)('%s while it waited for another try: left alone', async (_name, type, change) => {
    const { id, socket, request } = await asking(true, type);
    const rechecks = holdRechecks();
    await whileUnreadable(() => socket.answer(request, 'never_accepted'));
    expect(rechecks.waiting()).toBe(1);
    await change(id);
    const changed = await rowOf(id);
    const counted = await outcomeCounts();
    rechecks.run();
    await vi.waitFor(async () => expect(gained(counted, await outcomeCounts())).toEqual({ changed: 1 }), { timeout: 5_000 });
    expect(rechecks.waiting()).toBe(0);
    expect(socket.commands()).toEqual([]);
    expect(await rowOf(id)).toEqual(changed);
  });

  it('a connection that ended is not tried again', async () => {
    const { id, socket, request, before } = await asking();
    const rechecks = holdRechecks();
    await whileUnreadable(() => socket.answer(request, 'never_accepted'));
    expect(rechecks.waiting()).toBe(1);
    await socket.close();
    expect(await outcomesOf(async () => { rechecks.run(); await settle(300); })).toEqual({});
    expect(socket.commands()).toEqual([]);
    expect(await rowOf(id)).toEqual(before);
  });

  it('a connection that ends while the check is being read is not tried again', async () => {
    const { id, socket, request, before } = await asking();
    const rechecks = holdRechecks();
    let go!: () => void;
    const take = vi.spyOn(reconcileResendQueue, 'take').mockImplementation(() => new Promise((resolve) => { go = () => resolve(true); }));
    await whileUnreadable(async () => {
      const answered = socket.answer(request, 'never_accepted');
      await vi.waitFor(() => expect(take).toHaveBeenCalled(), { interval: 5 });
      await socket.close();
      expect(await outcomesOf(async () => { go(); await answered; })).toEqual({ check_failed: 1 });
    });
    expect(rechecks.waiting()).toBe(0);
    expect(await rowOf(id)).toEqual(before);
  });

  it('is not tried again once too little of the command\'s time is left', async () => {
    const { id, socket, request, before } = await asking();
    const rechecks = holdRechecks();
    vi.spyOn(Date, 'now').mockReturnValue(before.executedAt!.getTime() + 27 * 60_000 + 1_000); // of 30 minutes, a tenth must be left
    await whileUnreadable(async () => {
      expect(await outcomesOf(() => socket.answer(request, 'never_accepted'))).toEqual({ check_failed: 1 });
    });
    expect(rechecks.waiting()).toBe(0);
    expect(await rowOf(id)).toEqual(before);
  });

  it('the delivery records could not be read at the second try: tried once more', async () => {
    const { id, socket, request } = await asking();
    const rechecks = holdRechecks();
    await whileUnreadable(() => socket.answer(request, 'never_accepted'));
    const pipelines = vi.spyOn(getRedis()!, 'pipeline').mockImplementation(() => { throw new Error('injected Redis error'); });
    expect(rechecks.waiting()).toBe(1);
    rechecks.run();
    await vi.waitFor(() => expect(rechecks.waiting()).toBe(1), { timeout: 5_000 });
    pipelines.mockRestore();
    expect(socket.commands()).toEqual([]);
    rechecks.run();
    await vi.waitFor(() => expect(socket.commands()).toHaveLength(1), { timeout: 5_000 });
    await audited(id);
  });

  it('costs one read with a stored requester, and none without', async () => {
    const cost = async (requester: boolean) => {
      const { socket, request } = await asking(requester);
      const statements = await measured(() => socket.answer(request, 'never_accepted'));
      expect(socket.commands()).toHaveLength(1);
      return statements;
    };
    const none = await cost(false);
    device = await reseeded();
    const one = await cost(true);
    expect([requesterReads(none), requesterReads(one)]).toEqual([0, 1]);
    expect(added(none, one)).toEqual([expect.stringContaining('breeze_command_requester_memberships')]);
  });

  /** Another device of the same requester's partner would do; a fresh one keeps the two runs alike. */
  async function reseeded(): Promise<Seeded> {
    const next = await seedDevice();
    user = await createUser({ partnerId: next.partnerId, orgId: null, email: `u-${randomUUID()}@example.com` });
    const role = await createRole({ scope: 'partner', partnerId: next.partnerId });
    await grantRolePermissions(role!.id, [READ, EXECUTE]);
    await assignUserToPartner(user.id, next.partnerId, role!.id, 'all');
    return next;
  }
});
