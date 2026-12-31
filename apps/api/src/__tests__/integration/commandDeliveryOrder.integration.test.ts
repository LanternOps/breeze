/**
 * The order in which an agent gets its commands while delivery records fail
 * (#14621), and while an older one is on its way (#15086). An agent keeps the last
 * restart schedule it receives, so an older one must never arrive after a newer one.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/commandDeliveryOrder.integration.test.ts
 */
import './setup';

import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { withSystemDbAccessContext } from '../../db';
import { deviceCommands, devices } from '../../db/schema';
import * as agentWs from '../../routes/agentWs';
import { COMMAND_DELIVERY_RECORD_WAIT_MS } from '../../services/commandDeliveryRecord';
import { claimPendingCommandForDelivery, claimPendingCommandsForDevice, releaseClaimedCommandDelivery } from '../../services/commandDispatch';
import { dispatchDeviceCommand } from '../../services/dispatchDeviceCommand';
import { executeCommand } from '../../services/commandQueue';
import * as orderCheck from '../../services/commandOrderCheck';
import { getRedis } from '../../services/redis';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb, getTestRedis } from './setup';
import { insertDevice } from './unassignedPoolFixtures';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let agentId: string;
let deviceId: string;
let installIncarnation: number;
/** Opens the agent's socket; one that is open already is replaced, as by a reconnect. */
let connect: (connectionToken: string) => { readyState: number };
/** What reached the agent, in order: over the socket, then by heartbeat. */
let received: string[];

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const partner = await createPartner({});
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  deviceId = (await insertDevice(org.id, site.id)).id;
  const [row] = await getTestDb().update(devices).set({ status: 'online' }).where(eq(devices.id, deviceId)).returning();
  agentId = row!.agentId!;
  installIncarnation = row!.installIncarnation;
  received = [];
  connect = (connectionToken) => {
    const socket = {
      readyState: 1,
      send: (frame: string) => { received.push(JSON.parse(frame).payload.n); },
      close: vi.fn(),
    };
    agentWs.registerConnection(agentId, socket as never, {
      partnerId: partner.id, trustState: 'trusted', connectionToken, presenceEpoch: 5,
      identity: { deviceId, orgId: org.id, siteId: site.id, partnerId: partner.id } as never,
    });
    return socket;
  };
  connect('token-1');
  await getRedis()!.ping();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** As a route does it: the row commits, then the push goes out. */
async function send(type: string, n: string, delayMinutes = 15): Promise<{ id: string; delivery: string }> {
  const queued = await withSystemDbAccessContext(() => dispatchDeviceCommand({ deviceId, type, payload: { n, delayMinutes }, deferDelivery: true }));
  if (!queued.ok) throw new Error(queued.error);
  const delivered = queued.deliver ? await queued.deliver() : queued;
  if (!delivered.ok) throw new Error(delivered.error);
  return { id: delivered.command.id, delivery: delivered.delivery };
}
const scheduleRestart = async (n: string) => (await send('schedule_reboot', n)).delivery;

/** The claim of a heartbeat. The agent gets the commands when its HTTP response arrives. */
async function heartbeatClaims(): Promise<{ claimed: string[]; arrive: () => void }> {
  const rows = await withSystemDbAccessContext(() =>
    claimPendingCommandsForDevice({ deviceId, agentId, installIncarnation }, 10, 'agent', undefined, { peripheralPolicyProtocolVersion: 2 }));
  const claimed = rows.map(({ payload }) => (payload as { n: string }).n);
  return { claimed, arrive: () => { received.push(...claimed); } };
}

async function heartbeat(): Promise<void> {
  (await heartbeatClaims()).arrive();
}

/** The first record to be written waits for `go`. `begun`: how many writes have asked for theirs. */
function holdFirstRecord(): { reached: Promise<void>; go: () => void; begun: () => number } {
  const client = getRedis()!;
  const evalScript = client.eval.bind(client) as (...args: unknown[]) => Promise<unknown>;
  let go!: () => void;
  let reach!: () => void;
  const gate = new Promise<void>((resolve) => { go = resolve; });
  const reached = new Promise<void>((resolve) => { reach = resolve; });
  let records = 0;
  vi.spyOn(client, 'eval').mockImplementation((async (...args: unknown[]) => {
    if (args.some((arg) => typeof arg === 'string' && arg.startsWith('cmd-reconcile:delivery:')) && ++records === 1) {
      reach();
      await gate;
    }
    return evalScript(...args);
  }) as never);
  return { reached, go, begun: () => records };
}

/**
 * A stop and the newer start: a change whose order only this process keeps
 * (services/commandDeliveryOrder.ts). A newer restart schedule is not claimed
 * at all while an older one is on its way.
 */
const TYPE_OF = { older: 'stop_service', newer: 'start_service' } as const;
const sendChange = async (n: keyof typeof TYPE_OF) => (await send(TYPE_OF[n], n)).delivery;

/** Queued and claimed; `write` sends it on the socket, and gives the claim back when nothing was sent, as a relay does. */
async function claimChange(n: keyof typeof TYPE_OF) {
  const type = TYPE_OF[n];
  const queued = await withSystemDbAccessContext(() => dispatchDeviceCommand({ deviceId, type, payload: { n }, deferDelivery: true }));
  if (!queued.ok) throw new Error(queued.error);
  const { id } = queued.command;
  const claim = await withSystemDbAccessContext(() => claimPendingCommandForDelivery(id));
  if (claim.status !== 'claimed') throw new Error(claim.status);
  return async (stillWanted?: () => boolean, beforeRelease?: () => Promise<void>) => {
    const written = await agentWs.writeCommandToLocalSocket(
      agentId, { id, type, payload: { n } }, { recordUnder: claim.recordUnder, stillWanted });
    await beforeRelease?.();
    if (written !== 'written') await withSystemDbAccessContext(() => releaseClaimedCommandDelivery(id, claim.executedAt, 'later'));
    return written;
  };
}

describe('two restart schedules while Redis stalls longer than a record waits', () => {
  it.each(['off', 'on'])('the agent gets the older one first, switch %s', async (stage) => {
    vi.stubEnv('COMMAND_RECONCILE', stage);
    await getTestRedis().call('CLIENT', 'PAUSE', String(COMMAND_DELIVERY_RECORD_WAIT_MS + 200), 'ALL');
    const older = scheduleRestart('older');
    await sleep(COMMAND_DELIVERY_RECORD_WAIT_MS - 150); // its record would be back in time
    const newer = scheduleRestart('newer');
    await Promise.all([older, newer]);
    await sleep(300);
    if (received.length > 0) await end('older', 'completed'); // off: it needed no record, and was answered
    await heartbeat();
    expect(received).toEqual(['older', 'newer']);
  });

  it('one queued just after the older record failed, before its claim was given back, waits too', async () => {
    vi.stubEnv('COMMAND_RECONCILE', 'on');
    const client = getRedis()!;
    const evalScript = client.eval.bind(client);
    let failOnce = true;
    vi.spyOn(client, 'eval').mockImplementation(((...args: unknown[]) => {
      if (failOnce && args.some((arg) => typeof arg === 'string' && arg.startsWith('cmd-reconcile:delivery:'))) {
        failOnce = false;
        return Promise.reject(new Error('injected Redis error'));
      }
      return (evalScript as (...a: unknown[]) => unknown)(...args);
    }) as never);
    // The newer one is written straight to the socket: its device read and claim
    // ran while the older row was still claimed.
    const older = scheduleRestart('older');
    await vi.waitFor(() => expect(failOnce).toBe(false), { interval: 1 });
    const newer = await agentWs.writeCommandToLocalSocket(agentId, {
      id: '11111111-1111-4111-8111-111111111111', type: 'schedule_reboot', payload: { n: 'newer' },
    }, { recordUnder: new Date() });
    expect(newer).toBe('not_recorded');
    await older;
    await heartbeat();
    expect(received).toEqual(['older']);
  });
});

describe('a change whose deadline passes while its record is written', () => {
  beforeEach(() => { vi.stubEnv('COMMAND_RECONCILE', 'on'); });

  it('one that was already waiting behind it goes with it to the heartbeat', async () => {
    const [writeOlder, writeNewer] = [await claimChange('older'), await claimChange('newer')];
    const record = holdFirstRecord();
    let inTime = true;
    const older = writeOlder(() => inTime);
    await record.reached;
    const newer = writeNewer();
    inTime = false;
    record.go();
    expect(await Promise.all([older, newer])).toEqual(['withdrawn', 'not_recorded']);
    await heartbeat();
    expect(received).toEqual(['older', 'newer']);
  });

  it('one that comes before its claim was given back does too', async () => {
    const [writeOlder, writeNewer] = [await claimChange('older'), await claimChange('newer')];
    let newer: string | undefined;
    const older = await writeOlder(() => false, async () => { newer = await writeNewer(); });
    expect([older, newer]).toEqual(['withdrawn', 'not_recorded']);
    await heartbeat();
    expect(received).toEqual(['older', 'newer']);
  });
});

describe('two changes when the socket is replaced while the older one waits for its record', () => {
  beforeEach(() => { vi.stubEnv('COMMAND_RECONCILE', 'on'); });

  it('the newer one, sent meanwhile on the new socket, goes with the older one to the heartbeat', async () => {
    const record = holdFirstRecord();
    const older = sendChange('older');
    await record.reached;
    connect('token-2');
    const newer = sendChange('newer');
    await vi.waitFor(() => expect(record.begun()).toBe(2), { interval: 1 }); // it has reached the new socket
    record.go();
    expect(await Promise.all([older, newer])).toEqual(['queued_live', 'queued_live']);
    await heartbeat();
    expect(received).toEqual(['older', 'newer']);
  });

  it('so does one that comes before the claim of the older one was given back', async () => {
    const [writeOlder, writeNewer] = [await claimChange('older'), await claimChange('newer')];
    const record = holdFirstRecord();
    let newer: string | undefined;
    const older = writeOlder(undefined, async () => { newer = await writeNewer(); });
    await record.reached;
    connect('token-2');
    record.go();
    expect([await older, newer]).toEqual(['not_connected', 'not_recorded']);
    await heartbeat();
    expect(received).toEqual(['older', 'newer']);
  });
});

describe('a setting queued while the agent was away, and a newer one sent after it came back', () => {
  const setStatus = (status: 'online' | 'offline') => getTestDb().update(devices).set({ status }).where(eq(devices.id, deviceId));
  const queueWhileAway = async (type: string) => {
    await setStatus('offline');
    const older = await send(type, 'older');
    expect(older.delivery).toBe('queued_offline');
    await setStatus('online');
    return older.id;
  };
  const change = (id: string, values: Partial<typeof deviceCommands.$inferInsert>) =>
    getTestDb().update(deviceCommands).set(values).where(eq(deviceCommands.id, id));

  it.each([
    ['schedule_reboot', 'schedule_reboot'],
    ['set_auto_update', 'set_auto_update'],
    ['apply_browser_policy', 'apply_browser_policy'],
    ['peripheral_policy_sync', 'peripheral_policy_sync_v2'],
    ['peripheral_policy_sync_v2', 'peripheral_policy_sync'],
  ].flatMap(([older, newer]) => ['off', 'on'].map((stage) => [older!, newer!, stage] as const)))('%s, then %s, switch %s: the agent gets the older one first', async (olderType, newerType, stage) => {
    vi.stubEnv('COMMAND_RECONCILE', stage);
    await queueWhileAway(olderType);
    expect((await send(newerType, 'newer')).delivery).toBe('queued_live');
    await heartbeat();
    expect(received).toEqual(['older', 'newer']);
  });

  it('one of another type, or of another device, holds nothing back', async () => {
    await queueWhileAway('apply_browser_policy');
    const [self] = await getTestDb().select().from(devices).where(eq(devices.id, deviceId));
    const other = await insertDevice(self!.orgId, self!.siteId);
    await getTestDb().insert(deviceCommands).values({ deviceId: other.id, type: 'set_auto_update', payload: {}, status: 'pending', createdAt: new Date(Date.now() - 60_000) });
    expect((await send('set_auto_update', 'newer')).delivery).toBe('delivered');
    expect((await send('refresh_inventory', 'also')).delivery).toBe('delivered');
    expect(received).toEqual(['newer', 'also']);
  });

  const past = () => new Date(Date.now() - 1_000);
  it.each([
    ['expired', () => ({ deliverBy: past() })],
    ['was cancelled', () => ({ status: 'cancelled' as const, completedAt: new Date() })],
    ['was reaped', () => ({ status: 'failed' as const, completedAt: new Date() })],
  ])('the newer one goes out at once when the older one %s', async (_name, ended) => {
    await change(await queueWhileAway('set_auto_update'), ended());
    expect((await send('set_auto_update', 'newer')).delivery).toBe('delivered');
    expect(received).toEqual(['newer']);
  });

  it.each([
    ['expired', () => ({ deliverBy: past() })],
    ['was cancelled', () => ({ status: 'cancelled' as const, completedAt: new Date() })],
    ['was reaped', () => ({ status: 'failed' as const, completedAt: new Date() })],
  ])('the newer one, already waiting, goes with the next heartbeat when the older one %s', async (_name, ended) => {
    const older = await queueWhileAway('set_auto_update');
    expect((await send('set_auto_update', 'newer')).delivery).toBe('queued_live');
    await change(older, ended());
    await heartbeat();
    expect(received).toEqual(['newer']);
  });
});

/** The AI tool sends a log level this way: it waits for the answer, and a device that is away is refused. */
describe('a log level that could not be sent, and a newer one after the agent came back', () => {
  const setLevel = (n: string, timeoutMs: number) => withSystemDbAccessContext(() => executeCommand(deviceId, 'set_log_level', { n }, { timeoutMs }));
  const rows = () => getTestDb().select().from(deviceCommands).where(eq(deviceCommands.deviceId, deviceId)).orderBy(deviceCommands.createdAt);

  // Ends the callers that still wait, also when a test failed.
  afterEach(async () => {
    await getTestDb().update(deviceCommands).set({ status: 'completed', completedAt: new Date() }).where(eq(deviceCommands.deviceId, deviceId));
    await sleep(600);
  });

  /** Its push was tried and given up; its caller still waits. */
  async function olderWaits() {
    const socket = connect('token-gone');
    socket.readyState = 3;
    const given = vi.spyOn(console, 'warn');
    const answered = setLevel('older', 8_000);
    await vi.waitFor(() => expect(given.mock.calls.some(([message]) => String(message).includes('claim released'))).toBe(true), { timeout: 5_000 });
    expect((await rows()).map(({ status }) => status)).toEqual(['pending']);
    connect('token-back');
    return { answered };
  }

  it.each(['off', 'on'])('the agent gets the older one first, and the answer of the newer one is awaited, switch %s', async (stage) => {
    vi.stubEnv('COMMAND_RECONCILE', stage);
    const older = await olderWaits();
    const newer = setLevel('newer', 5_000);
    await vi.waitFor(async () => expect(await rows()).toHaveLength(2));
    await sleep(300); // it would be out by now
    await heartbeat();
    expect(received).toEqual(['older', 'newer']);
    await getTestDb().update(deviceCommands).set({ status: 'completed', completedAt: new Date(), result: { status: 'completed', stdout: 'ok' } }).where(eq(deviceCommands.deviceId, deviceId));
    expect(await Promise.all([older.answered, newer])).toMatchObject([{ status: 'completed' }, { status: 'completed' }]);
  }, 20_000);

  describe('once the older one has ended', () => {
    const end = async (n: string, status: 'cancelled' | 'failed' | 'sent' | 'completed') => {
      const row = (await rows()).find(({ payload }) => (payload as { n: string }).n === n)!;
      await getTestDb().update(deviceCommands)
        .set(status === 'sent' ? { status, executedAt: new Date() } : { status, completedAt: new Date(), result: { status } })
        .where(eq(deviceCommands.id, row.id));
      return row.id;
    };
    const answer = async (n: string) => end(n, 'completed');

    it.each(['off', 'on'].flatMap((stage) => (['cancelled', 'failed'] as const).map((ended) => [ended, stage] as const)))('(%s) the newer one goes out without a heartbeat, and is answered, switch %s', async (ended, stage) => {
      vi.stubEnv('COMMAND_RECONCILE', stage);
      const older = await olderWaits();
      const newer = setLevel('newer', 9_000);
      await vi.waitFor(async () => expect(await rows()).toHaveLength(2));
      await sleep(300);
      expect(received).toEqual([]);
      await end('older', ended);
      await vi.waitFor(() => expect(received).toEqual(['newer']), { timeout: 5_000 });
      await answer('newer');
      expect(await newer).toMatchObject({ status: 'completed' });
      await older.answered;
    }, 20_000);

    it('it is claimed before it is pushed, so a heartbeat at the same time does not take it too', async () => {
      vi.stubEnv('COMMAND_RECONCILE', 'on');
      await olderWaits();
      void setLevel('newer', 9_000);
      await vi.waitFor(async () => expect(await rows()).toHaveLength(2));
      const record = holdFirstRecord(); // the push is under way until `go`
      await end('older', 'cancelled');
      await record.reached;
      await heartbeat();
      expect(received).toEqual([]);
      record.go();
      await vi.waitFor(() => expect(received).toEqual(['newer']));
    }, 20_000);

    it('one that a heartbeat took first is not pushed', async () => {
      await olderWaits();
      void setLevel('newer', 9_000);
      await vi.waitFor(async () => expect(await rows()).toHaveLength(2));
      await end('older', 'cancelled');
      await heartbeat();
      await sleep(2_500);
      expect(received).toEqual(['newer']);
    }, 20_000);

    it('it is not pushed a second time when its one push failed', async () => {
      await olderWaits();
      void setLevel('newer', 12_000);
      await vi.waitFor(async () => expect(await rows()).toHaveLength(2));
      const gone = connect('token-gone-again');
      gone.readyState = 3;
      const given = vi.mocked(console.warn);
      given.mockClear();
      await end('older', 'cancelled');
      const givenUp = () => given.mock.calls.filter(([message]) => String(message).includes('claim released')).length;
      await vi.waitFor(() => expect(givenUp()).toBe(1), { timeout: 6_000 });
      connect('token-back-again');
      await sleep(3_000);
      expect([received, givenUp()]).toEqual([[], 1]);
      await heartbeat();
      expect(received).toEqual(['newer']);
    }, 25_000);

    it('one that a heartbeat has just taken still counts as waiting until it is answered', async () => {
      await olderWaits();
      void setLevel('newer', 12_000);
      await vi.waitFor(async () => expect(await rows()).toHaveLength(2));
      await end('older', 'sent'); // claimed; its response is still on the way
      await sleep(3_000);
      expect(received).toEqual([]);
      await answer('older');
      await vi.waitFor(() => expect(received).toEqual(['newer']), { timeout: 5_000 });
    }, 25_000);
  });

  it('one that only its claim finds behind an older one goes out without a heartbeat too, once that has ended', async () => {
    const look = orderCheck.mustWaitBehindOlder;
    vi.spyOn(orderCheck, 'mustWaitBehindOlder').mockImplementationOnce(async (command) => {
      const waits = await look(command);
      // Committed after the look and before the claim.
      await insertCommand('set_log_level', 'older', { status: 'sent', executedAt: new Date(), createdAt: new Date(Date.now() - 1_000) });
      return waits;
    });
    const newer = setLevel('newer', 9_000);
    await vi.waitFor(async () => expect(await rows()).toHaveLength(2));
    await sleep(500);
    expect(received).toEqual([]);
    await end('older', 'completed');
    await vi.waitFor(() => expect(received).toEqual(['newer']), { timeout: 6_000 });
    await end('newer', 'completed');
    expect(await newer).toMatchObject({ status: 'completed' });
  }, 20_000);

  it('goes out at once when nothing older waits', async () => {
    await setLevel('only', 1);
    expect(received).toEqual(['only']);
  });
});

/**
 * #15086. A claim commits `sent` before the command is written, so an older one
 * between the two is not `pending` any more and not at the agent yet. Each of
 * these reached the agent newer one first, with one API process too.
 */
describe.each(['off', 'on'])('a newer command while an older one is on its way, switch %s', (stage) => {
  beforeEach(() => { vi.stubEnv('COMMAND_RECONCILE', stage); });

  const ORDERED = [
    ['schedule_reboot', 'schedule_reboot'],
    ['set_auto_update', 'set_auto_update'],
    ['set_log_level', 'set_log_level'],
    ['apply_browser_policy', 'apply_browser_policy'],
    ['peripheral_policy_sync', 'peripheral_policy_sync_v2'],
    ['peripheral_policy_sync_v2', 'peripheral_policy_sync'],
  ] as const;

  it.each(ORDERED)('%s taken by a heartbeat whose response has not arrived, then %s: it is not pushed past it', async (olderType, newerType) => {
    await insertCommand(olderType, 'older');
    const response = await heartbeatClaims();
    expect(response.claimed).toEqual(['older']);
    expect((await send(newerType, 'newer')).delivery).toBe('queued_live');
    response.arrive();
    await end('older', 'completed');
    await heartbeat();
    expect(received).toEqual(['older', 'newer']);
  });

  // Ends the callers that still wait, also when a test failed.
  afterEach(async () => {
    if (await endAll() > 0) await sleep(600);
  });

  it('a log level whose push is retried while the agent reconnects: the newer one is not sent before it', async () => {
    const setLevel = (n: string) => withSystemDbAccessContext(() => executeCommand(deviceId, 'set_log_level', { n }, { timeoutMs: 9_000 }));
    connect('token-gone').readyState = 3;
    const older = setLevel('older');
    await vi.waitFor(() => expect(vi.mocked(console.warn).mock.calls.some(([message]) => String(message).includes('will retry'))).toBe(true), { interval: 5 });
    connect('token-back');
    const newer = setLevel('newer'); // 500 ms are left until the older one is tried again
    await vi.waitFor(() => expect(received[0]).toBe('older'), { timeout: 3_000 });
    await end('older', 'completed');
    await vi.waitFor(() => expect(received).toEqual(['older', 'newer']), { timeout: 5_000 });
    await end('newer', 'completed');
    expect(await Promise.all([older, newer])).toMatchObject([{ status: 'completed' }, { status: 'completed' }]);
  }, 20_000);

  // The agent took the older schedule and its answer was lost. Held, the newer one would come with the first heartbeat
  // after that restart, and restart the device again.
  it('a restart is due in a minute and its answer was lost: a newer schedule goes out at once and replaces it, and none is left for the next heartbeat', async () => {
    expect((await send('schedule_reboot', 'in a minute', 1)).delivery).toBe('delivered');
    expect((await send('schedule_reboot', 'in an hour', 60)).delivery).toBe('delivered');
    expect(received).toEqual(['in a minute', 'in an hour']);
    await getTestDb().update(deviceCommands).set({ executedAt: new Date(Date.now() - 90_000) }).where(eq(deviceCommands.deviceId, deviceId)); // restarted meanwhile
    expect((await heartbeatClaims()).claimed).toEqual([]);
  });

  it('a push has claimed the older one: a heartbeat does not take the newer one', async () => {
    const older = await insertCommand('schedule_reboot', 'older');
    await insertCommand('schedule_reboot', 'newer');
    const push = await claimPendingCommandForDelivery(older);
    expect(push.status).toBe('claimed');
    await heartbeat();
    expect(received).toEqual([]);
    received.push('older'); // the push is written
    await end('older', 'completed');
    await heartbeat();
    expect(received).toEqual(['older', 'newer']);
  });
});

/** A command row as its sender committed it; the oldest of a test first unless `createdAt` says otherwise. */
async function insertCommand(type: string, n: string, values: Partial<typeof deviceCommands.$inferInsert> = {}): Promise<string> {
  const [row] = await getTestDb().insert(deviceCommands)
    .values({ deviceId, type, payload: { n, delayMinutes: 15 }, status: 'pending', ...values })
    .returning({ id: deviceCommands.id });
  return row!.id;
}

/** Ends what is still open, and says how many were. */
async function endAll(): Promise<number> {
  const ended = await getTestDb().update(deviceCommands).set({ status: 'completed', completedAt: new Date() })
    .where(and(eq(deviceCommands.deviceId, deviceId), inArray(deviceCommands.status, ['pending', 'sent'])))
    .returning({ id: deviceCommands.id });
  return ended.length;
}

/** The agent's answer, or another end. */
async function end(n: string, status: 'completed' | 'failed' | 'cancelled'): Promise<void> {
  await getTestDb().update(deviceCommands).set({ status, completedAt: new Date(), result: { status } })
    .where(and(eq(deviceCommands.deviceId, deviceId), sql`${deviceCommands.payload}->>'n' = ${n}`));
}
