/**
 * The order rule at the claim (#15086, services/commandOlderInFlight.ts) on real
 * Postgres: what it holds, for how long, and that it holds when two claims run at
 * the same moment. The order in which an agent gets its commands because of it is
 * commandDeliveryOrder.integration.test.ts.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/commandOlderInFlight.integration.test.ts
 */
import './setup';

import { DEFAULT_HEARTBEAT_INTERVAL, RECONCILE_LIMITS } from '@breeze/shared';
import { and, asc, eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { withSystemDbAccessContext } from '../../db';
import { deviceCommands, devices } from '../../db/schema';
import { hasRecentRebootCommand, lockRebootDecision, processRebootCandidate, rebootWarranted, decideRebootCommand } from '../../jobs/maintenanceRebootWorker';
import { __resetTypeHoldsForTests, registerTypeHold, typeHolds } from '../../services/commandClaimEligibility';
import { claimPendingCommandForDelivery, claimPendingCommandsForDevice, releaseClaimedCommandDelivery } from '../../services/commandDispatch';
import { mustWaitBehindOlder } from '../../services/commandOrderCheck';
import { queueCommand, queueCommandForExecution } from '../../services/commandQueue';
import { executeReboot } from '../../services/patchRebootHandler';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';
import { insertDevice } from './unassignedPoolFixtures';

const WINDOW_MS = RECONCILE_LIMITS.inFlightWindowMs;
const ago = (ms: number) => new Date(Date.now() - ms);

let orgId: string;
let siteId: string;
let deviceId: string;
let agentId: string;
let installIncarnation: number;

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const partner = await createPartner({});
  orgId = (await createOrganization({ partnerId: partner.id })).id;
  siteId = (await createSite({ orgId })).id;
  deviceId = (await insertDevice(orgId, siteId)).id;
  const [row] = await getTestDb().update(devices).set({ status: 'online' }).where(eq(devices.id, deviceId)).returning();
  agentId = row!.agentId!;
  installIncarnation = row!.installIncarnation;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

type Row = typeof deviceCommands.$inferInsert;
/** The delay is the default one of a restart schedule; other types do not read it. */
async function insert(type: string, n: string, values: Partial<Row> = {}): Promise<string> {
  const [row] = await getTestDb().insert(deviceCommands).values({ deviceId, type, payload: { n, delayMinutes: 15 }, ...values }).returning({ id: deviceCommands.id });
  return row!.id;
}
const change = (id: string, values: Partial<Row>) => getTestDb().update(deviceCommands).set(values).where(eq(deviceCommands.id, id));
const rowOf = async (id: string) => (await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, id)))[0]!;

const push = (id: string) => withSystemDbAccessContext(() => claimPendingCommandForDelivery(id));
const heartbeat = async (limit = 10): Promise<string[]> => (await withSystemDbAccessContext(() => claimPendingCommandsForDevice(
  { deviceId, agentId, installIncarnation }, limit, 'agent', undefined, { peripheralPolicyProtocolVersion: 2 },
))).map(({ payload }) => (payload as { n: string }).n);

describe.each(['off', 'on'])('how long a command waits, switch %s', (stage) => {
  beforeEach(() => { vi.stubEnv('COMMAND_RECONCILE', stage); });

  it('until the older one is answered', async () => {
    const older = await insert('set_auto_update', 'older', { status: 'sent', executedAt: new Date() });
    const newer = await insert('set_auto_update', 'newer');
    expect(await push(newer)).toEqual({ status: 'held', id: newer, reason: 'behind_older_command' });
    expect(await heartbeat()).toEqual([]);
    await change(older, { status: 'completed', completedAt: new Date() });
    expect(await push(newer)).toMatchObject({ status: 'claimed' });
  });

  it.each([['push', async (id: string) => (await push(id)).status === 'claimed'], ['heartbeat', async () => (await heartbeat()).includes('newer')]] as const)(
    '%s: no longer than a delivery can be on its way when the older one never answers', async (_name, claims) => {
      const older = await insert('set_auto_update', 'older', { status: 'sent', executedAt: ago(WINDOW_MS - 5_000) });
      const newer = await insert('set_auto_update', 'newer');
      expect(await claims(newer)).toBe(false);
      await change(older, { executedAt: ago(WINDOW_MS + 1) });
      expect(await claims(newer)).toBe(true);
    });

  it('it stays pending with its deadline, and is not delivered after it', async () => {
    const deliverBy = new Date(Date.now() + 60_000);
    const older = await insert('schedule_reboot', 'older', { status: 'sent', executedAt: new Date() });
    const newer = await insert('schedule_reboot', 'newer', { deliverBy, submittedOrgId: orgId });
    const before = await rowOf(newer);
    await push(newer);
    await heartbeat();
    expect(await rowOf(newer)).toEqual(before);
    expect(before).toMatchObject({ status: 'pending', deliverBy, executedAt: null });

    await change(newer, { deliverBy: ago(1_000) });
    await change(older, { status: 'completed', completedAt: new Date() });
    expect(await push(newer)).toMatchObject({ status: 'not_claimable' });
    expect(await heartbeat()).toEqual([]);
  });
});

describe('the deadline of an older one that waits, by the clock of the database', () => {
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    ['ahead', 'still has time', 2, 1, true],
    ['behind', 'is past its deadline', -2, -1, false],
  ] as const)('a server whose clock is %s: an older one that %s', async (_clock, _what, hoursOff, hoursLeft, waits) => {
    const older = await insert('set_log_level', 'older', { deliverBy: new Date(Date.now() + hoursLeft * 3_600_000) });
    const newer = await insert('set_log_level', 'newer');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + hoursOff * 3_600_000 });
    expect(await mustWaitBehindOlder({ id: newer, type: 'set_log_level', agentId })).toBe(waits);
    expect(await push(newer)).toMatchObject({ status: waits ? 'held' : 'claimed' });
    vi.useRealTimers();
    expect((await rowOf(older)).status).toBe('pending');
  });
});

describe('what never holds a command back', () => {
  it.each([
    ['a waiting one past its deadline', { deliverBy: ago(1_000) }],
    ['one that was claimed by a clock that ran an hour ahead', { status: 'sent', executedAt: new Date(Date.now() + 3_600_000) }],
    ['one that is sent without the time of its claim', { status: 'sent', executedAt: null }],
    ['one that has ended', { status: 'timeout', executedAt: new Date(), completedAt: new Date() }],
    ['one for the watchdog', { status: 'sent', executedAt: new Date(), targetRole: 'watchdog' }],
  ] as const)('%s', async (_name, older) => {
    await insert('set_log_level', 'older', { ...older });
    const newer = await insert('set_log_level', 'newer');
    expect(await push(newer)).toMatchObject({ status: 'claimed' });
  });

  it('one of another type, in its own group or in none, and one of another device', async () => {
    const other = (await insertDevice(orgId, siteId)).id;
    await insert('schedule_reboot', 'other type', { status: 'sent', executedAt: new Date() });
    await insert('set_auto_update', 'other device', { deviceId: other, status: 'sent', executedAt: new Date() });
    expect(await push(await insert('set_auto_update', 'newer'))).toMatchObject({ status: 'claimed' });
    expect(await push(await insert('refresh_inventory', 'one'))).toMatchObject({ status: 'claimed' });
    expect(await push(await insert('refresh_inventory', 'two'))).toMatchObject({ status: 'claimed' });
  });

  it('a newer one', async () => {
    const older = await insert('set_auto_update', 'older');
    await insert('set_auto_update', 'newer', { status: 'sent', executedAt: new Date() });
    expect(await push(older)).toMatchObject({ status: 'claimed' });
  });
});

/** An older schedule that the agent took, and whose answer was lost, restarts the device after its delay. */
describe('a restart schedule that is sent and not answered', () => {
  const holds = async (type: string, older: Partial<Row>): Promise<boolean> => {
    await insert(type, 'older', { status: 'sent', executedAt: new Date(), ...older });
    const newer = await insert(type, 'newer');
    const asked = await mustWaitBehindOlder({ id: newer, type, agentId });
    // The check before a push and both claims must agree.
    if (asked) {
      expect(await push(newer)).toMatchObject({ status: 'held', reason: 'behind_older_command' });
      expect(await heartbeat()).not.toContain('newer');
      return true;
    }
    const claim = await push(newer);
    expect(claim).toMatchObject({ status: 'claimed' });
    await withSystemDbAccessContext(() => releaseClaimedCommandDelivery(newer, (claim as { executedAt: Date }).executedAt, 'later'));
    expect(await heartbeat()).toContain('newer');
    return false;
  };

  it.each([10, 15, 60, 10_080])('with a delay of %s minutes it holds a newer one', async (delayMinutes) => {
    expect(await holds('schedule_reboot', { payload: { n: 'older', delayMinutes } })).toBe(true);
  });

  it.each([1, 9, 9.99, 0, -5])('with a delay of %s minutes it does not: the newer one has to replace it in time', async (delayMinutes) => {
    expect(await holds('schedule_reboot', { payload: { n: 'older', delayMinutes } })).toBe(false);
  });

  it.each([
    ['no delay', {}],
    ['a null delay', { delayMinutes: null }],
    ['a delay that is no number', { delayMinutes: 'soon' }],
    ['a delay that is a string', { delayMinutes: '15' }],
    ['a delay that is an object', { delayMinutes: { minutes: 15 } }],
    ['a delay that is a list', { delayMinutes: [15] }],
    ['a delay that is true', { delayMinutes: true }],
    ['no payload', null],
    ['a payload that is a list', [15]],
    ['a payload that is a string', 'delayMinutes'],
  ])('with %s it counts as short, and nothing fails', async (_name, payload) => {
    expect(await holds('schedule_reboot', { payload })).toBe(false);
  });

  it('one that still waits holds a newer one whatever its delay', async () => {
    const older = await insert('schedule_reboot', 'older', { payload: { n: 'older', delayMinutes: 1 } });
    const newer = await insert('schedule_reboot', 'newer');
    expect(await mustWaitBehindOlder({ id: newer, type: 'schedule_reboot', agentId })).toBe(true);
    expect(await push(newer)).toMatchObject({ status: 'held' });
    expect(await push(older)).toMatchObject({ status: 'claimed' });
    expect(await push(newer)).toMatchObject({ status: 'claimed' });
  });

  it('a setting has no such exception', async () => {
    expect(await holds('set_auto_update', { payload: { n: 'older', delayMinutes: 1 } })).toBe(true);
  });
});

/** Commands queued in one transaction have the same time to the microsecond. */
describe('commands of other types queued in one transaction', () => {
  it.each([
    ['two', ['stop_service', 'start_service']],
    ['many, with a setting and a restart schedule among them',
      ['stop_service', 'registry_set', 'set_log_level', 'script_cancel', 'schedule_reboot', 'start_service', 'file_write', 'restart_service', 'registry_delete']],
  ])('%s: a heartbeat takes them in the order they were queued', async (_name, types) => {
    const ordered = new Set(['set_log_level', 'schedule_reboot']);
    const others = types.filter((type) => !ordered.has(type));
    const taken: string[][] = [];
    for (let round = 0; round < 20; round++) {
      await withSystemDbAccessContext(async () => { for (const type of types) await queueCommand(deviceId, type, { n: type }); });
      const claimed = await heartbeat();
      expect([...claimed].sort()).toEqual([...types].sort());
      taken.push(claimed.filter((type) => !ordered.has(type)));
      await getTestDb().delete(deviceCommands).where(eq(deviceCommands.deviceId, deviceId));
    }
    expect(taken.filter((order) => order.join() !== others.join())).toEqual([]);
  }, 60_000);
});

describe('commands created at the same time, from before the order of writing was kept', () => {
  const createdAt = ago(10_000);
  const [first, second, third] = [1, 2, 3].map((n) => `00000000-0000-4000-8000-00000000000${n}`) as [string, string, string];
  beforeEach(async () => {
    // Written in another order than their ids.
    await insert('schedule_reboot', 'second', { id: second, createdAt, queueSeq: null });
    await insert('schedule_reboot', 'third', { id: third, createdAt, queueSeq: null });
    await insert('schedule_reboot', 'first', { id: first, createdAt, queueSeq: null });
  });

  it('a heartbeat takes all of them, by id', async () => {
    expect(await heartbeat()).toEqual(['first', 'second', 'third']);
  });

  it('pushed, they do not wait for each other: the first goes, then the next', async () => {
    for (const waiting of [second, third]) expect(await push(waiting)).toMatchObject({ status: 'held' });
    expect(await push(first)).toMatchObject({ status: 'claimed' });
    await change(first, { status: 'completed', completedAt: new Date() });
    expect(await push(third)).toMatchObject({ status: 'held' });
    expect(await push(second)).toMatchObject({ status: 'claimed' });
  });

  it('one microsecond apart, the time decides and not the id', async () => {
    await getTestDb().execute(sql`UPDATE device_commands SET created_at = created_at + interval '1 microsecond' WHERE id = ${first}::uuid`);
    expect(await push(first)).toMatchObject({ status: 'held' });
    expect(await heartbeat()).toEqual(['second', 'third', 'first']);
  });
});

describe('the other commands of the heartbeat', () => {
  it('one that is held keeps nothing of another type waiting', async () => {
    await insert('schedule_reboot', 'older', { status: 'sent', executedAt: new Date() });
    await insert('schedule_reboot', 'newer');
    await insert('refresh_inventory', 'inventory');
    await insert('set_auto_update', 'update 1');
    await insert('set_auto_update', 'update 2');
    expect(await heartbeat()).toEqual(['inventory', 'update 1', 'update 2']);
  });

  describe('when the older one itself is held', () => {
    const saved = { ...typeHolds };
    beforeEach(() => {
      for (const type of ['set_auto_update', 'peripheral_policy_sync']) {
        registerTypeHold(type, async ({ payload }) => (payload as { n: string }).n === 'older');
      }
    });
    afterEach(() => { __resetTypeHoldsForTests(); Object.assign(typeHolds, saved); });

    it('the newer one waits with it, and a restart does not wait for either', async () => {
      await insert('set_auto_update', 'older');
      await insert('set_auto_update', 'newer');
      await insert('reboot', 'reboot');
      expect(await heartbeat()).toEqual(['reboot']);
    });

    it('so does a newer one of the other type of its group', async () => {
      await insert('peripheral_policy_sync', 'older');
      await insert('peripheral_policy_sync_v2', 'newer');
      await insert('set_auto_update', 'other group');
      expect(await heartbeat()).toEqual(['other group']);
    });
  });

  it('an older one that this heartbeat cancels holds nothing back', async () => {
    const elsewhere = await createOrganization({ partnerId: (await createPartner({})).id });
    const older = await insert('set_auto_update', 'older', { submittedOrgId: elsewhere.id });
    await insert('set_auto_update', 'newer');
    expect(await heartbeat()).toEqual(['newer']);
    expect(await rowOf(older)).toMatchObject({ status: 'cancelled' });
  });
});

describe.each(['off', 'on'])('claims at the same moment, switch %s', (stage) => {
  beforeEach(() => { vi.stubEnv('COMMAND_RECONCILE', stage); });

  const open: Array<() => Promise<void>> = [];
  afterEach(async () => { for (const commit of open.splice(0)) await commit(); }); // a failed test must not keep its locks

  /** Runs `claim` and keeps its transaction open until `commit`. */
  async function uncommitted<T>(claim: () => Promise<T>) {
    let commit!: () => void;
    const gate = new Promise<void>((resolve) => { commit = resolve; });
    let done!: (value: T) => void;
    const claimed = new Promise<T>((resolve) => { done = resolve; });
    const ended = withSystemDbAccessContext(async () => { done(await claim()); await gate; });
    const handle = { commit: async () => { commit(); await ended; } };
    open.push(handle.commit);
    return { ...handle, claimed: await Promise.race([claimed, ended.then((): never => { throw new Error('ended early'); })]) };
  }

  it('a heartbeat while the push of the older one has not committed its claim takes neither', async () => {
    const older = await insert('schedule_reboot', 'older');
    await insert('schedule_reboot', 'newer');
    const pushing = await uncommitted(() => claimPendingCommandForDelivery(older));
    expect(pushing.claimed.status).toBe('claimed');
    expect(await heartbeat()).toEqual([]);
    await pushing.commit();
    expect(await heartbeat()).toEqual([]);
  });

  it('the push of the newer one while a heartbeat has not committed its claim of the older one is held', async () => {
    await insert('schedule_reboot', 'older');
    const beating = await uncommitted(() => claimPendingCommandsForDevice({ deviceId, agentId, installIncarnation }));
    expect(beating.claimed).toHaveLength(1);
    const newer = await insert('schedule_reboot', 'newer');
    expect(await push(newer)).toMatchObject({ status: 'held', reason: 'behind_older_command' });
    await beating.commit();
    expect(await push(newer)).toMatchObject({ status: 'held', reason: 'behind_older_command' });
  });

  it('pushes and heartbeats that race for both never let the newer one out while the older one is open, and none waits for a lock', async () => {
    for (let round = 0; round < 25; round++) {
      const older = await insert('schedule_reboot', 'older');
      const newer = await insert('schedule_reboot', 'newer');
      const pushOlder = async () => {
        const claim = await push(older);
        // Every third delivery fails and gives its claim back.
        if (claim.status === 'claimed' && round % 3 === 0) await withSystemDbAccessContext(() => releaseClaimedCommandDelivery(older, claim.executedAt, 'later'));
      };
      const [newerPush, ...beats] = await Promise.all([push(newer), heartbeat(), heartbeat(), pushOlder()]);
      const together = beats.filter((beat) => Array.isArray(beat) && beat.includes('newer'));
      expect(newerPush.status).not.toBe('claimed');
      for (const beat of together) expect(beat).toEqual(['older', 'newer']);
      await getTestDb().delete(deviceCommands).where(eq(deviceCommands.deviceId, deviceId));
    }
  }, 60_000);
});

/**
 * A restart schedule counts its delay from its arrival, so one that is held starts
 * later by as long as it was held. Its senders and that:
 *
 * - The maintenance sweep sends none within 60 minutes of another restart command.
 * - A patch job's restart and the sweep's carry `deadline`, which bounds postponements
 *   only: the agent restarts late rather than not at all, as with every schedule a
 *   heartbeat delivers. Nothing in the payload changes while it waits.
 * - The overnight restart after vendor updates must begin before its deadline. It is
 *   planned with a margin for the delivery: rebootPlanner.test.ts.
 */
describe('restart schedules that are held', () => {
  const NO_DEFERRAL = { allowDeferral: false, maxDeferrals: 0, deferralMinutes: 0 };
  const restarts = () => getTestDb().select().from(deviceCommands)
    .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.type, 'schedule_reboot'))).orderBy(asc(deviceCommands.createdAt));

  /** The sweep's step for this device, in a window that is open for another hour; its policy lookups answered here. */
  const sweep = () => withSystemDbAccessContext(() => processRebootCandidate(
    { id: deviceId, orgId, osType: 'windows', hostname: null, uptimeSeconds: 1 },
    {
      resolveMaintenanceConfigForDevice: async () => ({ rebootIfPending: true }) as never,
      isInMaintenanceWindow: () => ({ active: true, windowEndsAt: new Date(Date.now() + 3_600_000) }) as never,
      resolveRebootPlan: async () => ({ delayMinutes: 15, deferral: NO_DEFERRAL, promptText: {} }) as never,
      lockRebootDecision, hasRecentRebootCommand, queueCommandForExecution, rebootWarranted, decideRebootCommand,
      runAfterCommit: () => {},
    },
  ));

  it.each(['sent', 'completed'] as const)('the maintenance sweep queues none behind one of the last hour (%s)', async (status) => {
    await insert('schedule_reboot', 'older', { status, executedAt: new Date(), createdAt: ago(59 * 60_000) });
    expect(await sweep()).toEqual({ issued: false, reason: 'recent-reboot-command' });
    expect(await restarts()).toHaveLength(1);
  });

  it('one of the maintenance sweep behind an older one that a device back online has just taken: sent once, as it was queued', async () => {
    const older = await insert('schedule_reboot', 'older', { status: 'sent', executedAt: new Date(), createdAt: ago(3 * 3_600_000) });
    expect(await sweep()).toMatchObject({ issued: true });
    const queued = (await restarts())[1]!;
    expect(await push(queued.id)).toMatchObject({ status: 'held', reason: 'behind_older_command' });
    // It counts as a restart that was asked for, so the next sweep sends no second one.
    expect(await sweep()).toEqual({ issued: false, reason: 'recent-reboot-command' });

    await change(older, { executedAt: ago(WINDOW_MS + 1) });
    await heartbeat();
    const delivered = await rowOf(queued.id);
    expect(delivered.status).toBe('sent');
    expect(delivered.payload).toEqual(queued.payload);
  });

  it('two patch jobs that finish together: the later schedule waits for the earlier one, has time left for that, and arrives as it was queued', async () => {
    const queue = (reason: string) => withSystemDbAccessContext(() => executeReboot(deviceId, reason, {
      delayMinutes: 15, deferral: NO_DEFERRAL, promptText: {}, expectedOrgId: orgId, deferDelivery: true,
    }));
    await queue('job one');
    const [one] = await restarts();
    expect(await push(one!.id)).toMatchObject({ status: 'claimed' });
    await queue('job two');
    const two = (await restarts())[1]!;
    expect(await push(two.id)).toMatchObject({ status: 'held' });
    expect(two.deliverBy!.getTime() - Date.now()).toBeGreaterThan(WINDOW_MS + DEFAULT_HEARTBEAT_INTERVAL * 1_000);

    // Job one's schedule is lost. The first heartbeat after the window has job two's.
    await change(one!.id, { executedAt: ago(WINDOW_MS + 1) });
    await heartbeat();
    const delivered = await rowOf(two.id);
    expect(delivered.status).toBe('sent');
    expect(delivered.payload).toEqual(two.payload);
  });
});
