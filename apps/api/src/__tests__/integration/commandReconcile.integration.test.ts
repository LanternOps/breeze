/**
 * The reconcile exchange (#14621, spec §5) on real Postgres and Redis, through
 * the real agent route: who is asked, about what, and which answers count. What
 * an answer leads to is commandReconcileResend.integration.test.ts.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/commandReconcile.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { COMMAND_RECONCILE_CAPABILITY, RECONCILE_LIMITS } from '@breeze/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The statements of the API's own pool, while a test records them.
const recorder = vi.hoisted(() => ({ statements: null as string[] | null }));
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<{ default: (...args: unknown[]) => unknown }>();
  const original = actual.default;
  const wrapped = (url: unknown, options?: { connection?: { application_name?: string } }) => original(url, {
    ...options,
    ...(options?.connection?.application_name === 'breeze-api'
      ? { debug: (_connection: number, query: string) => { recorder.statements?.push(query); } }
      : {}),
  });
  return { ...actual, default: Object.assign(wrapped, original) };
});

import { deviceCommands, devices } from '../../db/schema';
import { sweepReconcileConnections } from '../../routes/agentWsReconcile';
import { INSTANCE_ID } from '../../services/instanceIdentity';
import { AskBudget, reconcileAskBudget } from '../../services/commandReconcileBudget';
import {
  age, connectAgent, editDeliveries, heartbeat, isAsked, lostCommand, push, rowOf, seedDevice, settle, STORE, type AgentSocket, type Seeded,
} from './commandReconcileFixtures';
import { createOrganization, createSite } from './db-utils';
import { getTestDb, getTestRedis } from './setup';

let device: Seeded;
let session: string;
let sockets: AgentSocket[];

const connect = async (sessionId: string | null = session, of: Seeded = device) => {
  const socket = await connectAgent(of, sessionId);
  sockets.push(socket);
  return socket;
};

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
  for (const socket of sockets) await socket.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('capability and hello', () => {
  it('the welcome offers reconcile only to an enabled organization', async () => {
    expect((await connect()).welcome().capabilities).toContain(COMMAND_RECONCILE_CAPABILITY);
    vi.stubEnv('COMMAND_RECONCILE', 'off');
    expect((await connect()).welcome().capabilities).not.toContain(COMMAND_RECONCILE_CAPABILITY);
    vi.stubEnv('COMMAND_RECONCILE', 'canary');
    vi.stubEnv('COMMAND_RECONCILE_ORG_IDS', randomUUID());
    expect((await connect()).welcome().capabilities).not.toContain(COMMAND_RECONCILE_CAPABILITY);
    vi.stubEnv('COMMAND_RECONCILE_ORG_IDS', device.orgId);
    expect((await connect()).welcome().capabilities).toContain(COMMAND_RECONCILE_CAPABILITY);
  });

  it('an agent that sends no hello gets no reconcile frame, and its row is left to the reaper', async () => {
    const id = await lostCommand(device, session);
    await age(id, 120_000); // old enough for the sweep, too
    const before = await rowOf(id);
    const socket = await connect();
    await sweepReconcileConnections();
    await settle();
    expect(socket.frames.map(({ type }) => type)).toEqual(['connected']);
    expect(await rowOf(id)).toEqual(before);
  });

  it('a hello where reconcile is off is ignored without an error', async () => {
    const id = await lostCommand(device, session);
    vi.stubEnv('COMMAND_RECONCILE', 'off');
    const socket = await connect();
    await socket.hello();
    await socket.say({ type: 'reconcile_answer', requestId: randomUUID(), storeId: STORE, answers: [{ id, state: 'never_accepted' }] });
    await settle();
    expect(socket.frames.map(({ type }) => type)).toEqual(['connected']);
  });

  it.each([
    ['a lineage without the session', { lineage: [randomUUID()] }],
    ['a lineage that is no list', { lineage: 'x' as never }],
    ['an unknown protocol', { protocol: 2 as never }],
    ['a store that cannot write', { degraded: true }],
  ])('a hello with %s asks for nothing', async (_name, over) => {
    await lostCommand(device, session);
    const socket = await connect();
    await socket.hello(over);
    await settle();
    expect(socket.frames.map(({ type }) => type)).toEqual(['connected']);
  });

  it('a store that can write again says a second hello, and is asked then (#15086)', async () => {
    const id = await lostCommand(device, session);
    const next = randomUUID();
    const socket = await connect(next);
    await socket.hello({ lineage: [session, next], degraded: true });
    expect(await isAsked(socket, false)).toBe(false);
    await socket.hello({ lineage: [session, next] });
    const request = await socket.request();
    expect(request.commands.map((command) => command.id)).toEqual([id]);
    await socket.answer(request, 'never_accepted');
    expect(socket.commands()).toMatchObject([{ id, redeliveryOf: request.requestId }]);
    expect(socket.frames.filter(({ type }) => type === 'error')).toEqual([]);
  });

  it('a hello in the name of a session other than the one the upgrade named asks for nothing, whatever its lineage', async () => {
    await lostCommand(device, session); // has ended, so a store it opened could speak for it
    const [named, other] = [randomUUID(), randomUUID()];
    const socket = await connect(named);
    await socket.hello({ sessionId: other, lineage: [session, named, other] });
    expect(await isAsked(socket, false)).toBe(false);
    const honest = await connect(named);
    await honest.hello({ lineage: [session, named] });
    expect(await isAsked(honest, true)).toBe(true);
  });

  it('a connect with nothing outstanding is asked nothing', async () => {
    const socket = await connect();
    await socket.hello();
    await settle();
    expect(socket.requests()).toEqual([]);
  });

  it('no frame the server writes for reconcile has a field named id, save the re-send', async () => {
    const id = await lostCommand(device, session);
    const socket = await connect();
    await socket.hello();
    const request = await socket.request();
    expect(request.commands).toEqual([{ id, type: 'refresh_inventory' }]);
    expect(socket.frames.filter((frame) => 'id' in frame)).toEqual([]);
  });
});

describe('which commands are asked about', () => {
  const askedAfter = async (change: (id: string) => Promise<unknown>, expected = false) => {
    const id = await lostCommand(device, session);
    await change(id);
    const socket = await connect();
    await socket.hello();
    await isAsked(socket, expected);
    return socket.requests().flatMap(({ commands }) => commands.map((command) => command.id)).includes(id);
  };
  const update = (id: string, set: Partial<typeof deviceCommands.$inferInsert>) =>
    getTestDb().update(deviceCommands).set(set).where(eq(deviceCommands.id, id));

  it('a sent command of this device is', async () => {
    expect(await askedAfter(async () => {}, true)).toBe(true);
  });

  it.each([
    ['another device\'s', async (id: string) => update(id, { deviceId: (await seedDevice()).deviceId })],
    ['an answered one', (id: string) => update(id, { status: 'completed' })],
    ['a cancelled one', (id: string) => update(id, { status: 'cancelled' })],
    ['one that is waiting to be claimed', (id: string) => update(id, { status: 'pending', executedAt: null })],
    ['the watchdog\'s', (id: string) => update(id, { targetRole: 'watchdog' })],
    ['one that was already re-sent', (id: string) => update(id, { redeliveredAt: new Date() })],
    ['a type that is left alone', (id: string) => update(id, { type: 'script' })],
    ['one the previous organization queued', async (id: string) => update(id, { submittedOrgId: (await seedDevice()).orgId })],
    ['one with less than a minute left', (id: string) => age(id, 29 * 60_000 - 60_000 + 1_000)],
    ['one past its delivery deadline', (id: string) => update(id, { deliverBy: new Date(Date.now() - 1_000) })],
    ['a patch job\'s restart', (id: string) => update(id, { type: 'schedule_reboot', payload: { patchJobId: randomUUID() } })],
  ])('%s is not', async (_name, change) => {
    expect(await askedAfter(change)).toBe(false);
  });

  it.each(['agent id', 'install', 'organization'] as const)('nothing is once the device has another %s than the connection', async (what) => {
    const id = await lostCommand(device, session);
    const socket = await connect();
    const change = {
      'agent id': async () => ({ agentId: `other-${randomUUID()}` }),
      install: async () => ({ installIncarnation: 2, incarnationStartedAt: new Date() }),
      organization: async () => {
        const org = await createOrganization({ partnerId: device.partnerId });
        return { orgId: org.id, siteId: (await createSite({ orgId: org.id })).id };
      },
    }[what];
    // Nothing on the row says where it was queued: only the connection's own identity is left to compare.
    await update(id, { submittedOrgId: null });
    await getTestDb().update(devices).set(await change()).where(eq(devices.id, device.deviceId));
    await socket.hello();
    await settle();
    expect(socket.requests()).toEqual([]);
  });

  it('the oldest hundred come first, the rest once they are answered', async () => {
    const id = await lostCommand(device, session);
    const template = await rowOf(id);
    const entry = JSON.parse((await getTestRedis().lrange(`cmd-reconcile:delivery:${id}`, 0, -1))[0]!);
    const ids = [id];
    for (let i = 1; i <= 104; i += 1) {
      const executedAt = new Date(template.executedAt!.getTime() - i);
      const [row] = await getTestDb().insert(deviceCommands)
        .values({ deviceId: device.deviceId, type: 'refresh_inventory', payload: {}, status: 'sent', executedAt }).returning({ id: deviceCommands.id });
      ids.push(row!.id);
      await getTestRedis().rpush(`cmd-reconcile:delivery:${row!.id}`, JSON.stringify({ ...entry, claimedAtMs: executedAt.getTime() }));
    }
    const socket = await connect();
    await socket.hello();
    const first = await socket.request();
    expect(first.commands.map((command) => command.id)).toEqual(ids.slice(-RECONCILE_LIMITS.commandsPerRequest).reverse());
    await socket.answer(first, 'running');
    const second = await socket.request(1);
    expect(second.commands.map((command) => command.id)).toEqual(ids.slice(0, 5).reverse());
  });

  it('a young delivery is asked about in one later pass', async () => {
    const socket = await connect();
    const id = await push(device);
    await age(id, RECONCILE_LIMITS.inFlightWindowMs - 4_000);
    await socket.close();
    const again = await connect();
    await again.hello();
    await settle();
    expect(again.requests()).toEqual([]);
    expect((await again.request()).commands.map((command) => command.id)).toEqual([id]);
  });

  it('a claim whose record is only about to be written is not written off', async () => {
    const id = await lostCommand(device, session);
    await age(id, -20_000); // 40 s ago
    const key = `cmd-reconcile:delivery:${id}`;
    const entry = (await getTestRedis().lrange(key, 0, -1))[0]!;
    await getTestRedis().del(key);
    const socket = await connect();
    await socket.hello();
    await settle();
    expect(socket.requests()).toEqual([]);
    await getTestRedis().rpush(key, entry);
    await age(id, 100_000);
    await sweepReconcileConnections();
    expect((await socket.request()).commands[0]!.id).toBe(id);
  });

  it('is never more than five requests on one connection in five minutes, and goes on after them (#15086)', async () => {
    const socket = await connect();
    await socket.hello();
    vi.spyOn(reconcileAskBudget, 'tryTake').mockReturnValue(true);
    for (let i = 0; i <= RECONCILE_LIMITS.requestsPerWindow; i += 1) {
      await age(await push(device), 180_000);
      await sweepReconcileConnections();
      if (i < RECONCILE_LIMITS.requestsPerWindow) expect((await socket.request(i)).commands).toHaveLength(1);
    }
    await settle(300);
    expect(socket.requests()).toHaveLength(RECONCILE_LIMITS.requestsPerWindow);
    const later = performance.now() + RECONCILE_LIMITS.requestWindowMs;
    vi.spyOn(performance, 'now').mockReturnValue(later);
    await sweepReconcileConnections();
    expect((await socket.request(RECONCILE_LIMITS.requestsPerWindow)).commands).toHaveLength(1);
  });
});

describe('an unproven delivery is not even asked about: the ask alone would make the agent give the command up', () => {
  const earlier = '0e9d8c7b-6a5f-4e3d-8c2b-1a0f9e8d7c33';
  /** Connects again, and returns whether the command was asked about. */
  const asked = async (expected: boolean, lineage: string[] = [session]) => {
    const socket = await connect();
    await socket.hello({ lineage });
    return isAsked(socket, expected);
  };

  it('one session throughout, the API process having gone away: asked', async () => {
    await lostCommand(device, session);
    expect(await asked(true)).toBe(true);
  });

  it('no record', async () => {
    const id = await lostCommand(device, session);
    await getTestRedis().del(`cmd-reconcile:delivery:${id}`);
    expect(await asked(false)).toBe(false);
  });

  it('a record of an earlier claim only', async () => {
    const id = await lostCommand(device, session);
    await editDeliveries(id, (delivery) => ({ ...delivery, claimedAtMs: delivery.claimedAtMs - 1, atMs: delivery.atMs + 1 }));
    expect(await asked(false)).toBe(false);
  });

  it('a delivery to an unknown session', async () => {
    const id = await lostCommand(device, session);
    await editDeliveries(id, (delivery) => ({ ...delivery, sessionId: null }));
    expect(await asked(false)).toBe(false);
  });

  /** A command that went out while the agent's connection had the given switch; the claim is recorded either way. */
  const sentOn = async (offered: boolean) => {
    vi.stubEnv('COMMAND_RECONCILE', offered ? 'on' : 'off');
    const socket = await connect();
    expect(socket.welcome().capabilities.includes(COMMAND_RECONCILE_CAPABILITY)).toBe(offered);
    vi.stubEnv('COMMAND_RECONCILE', 'on');
    const id = await push(device);
    expect(socket.commands().map((frame) => frame.id)).toEqual([id]);
    await socket.close();
    await age(id, 60_000);
    return id;
  };

  it.each([
    ['whose welcome offered no reconcile: the agent need not have noted what it got', false],
    ['whose welcome offered it: asked, and sent once more', true],
  ])('a delivery on a connection %s', async (_name, offered) => {
    const id = await sentOn(offered);
    const [delivery] = (await getTestRedis().lrange(`cmd-reconcile:delivery:${id}`, 0, -1)).map((entry) => JSON.parse(entry));
    expect(delivery).toMatchObject({ sessionId: offered ? session : null, transport: 'ws' });
    const socket = await connect();
    await socket.hello();
    expect(await isAsked(socket, offered)).toBe(offered);
    if (offered) await socket.answer(await socket.request(), 'never_accepted');
    expect(socket.commands().map((frame) => frame.id)).toEqual(offered ? [id] : []);
    expect((await rowOf(id)).redeliveredAt !== null).toBe(offered);
  });

  it('a connection without the offer that got a command still counts as open for its session', async () => {
    // Its first connection got one command and closed: on that alone the session has ended.
    const lost = await lostCommand(device, earlier);
    vi.stubEnv('COMMAND_RECONCILE', 'off');
    await connect(earlier); // its next connection, which offers nothing and stays open
    vi.stubEnv('COMMAND_RECONCILE', 'on');
    await push(device);
    const markers = await getTestRedis().hgetall(`cmd-reconcile:session:${device.agentId}:${earlier}`);
    expect(Object.keys(markers).filter((field) => field.startsWith('open:'))).toHaveLength(2);
    expect(await asked(false, [earlier, session])).toBe(false);
    expect(await rowOf(lost)).toMatchObject({ status: 'sent', redeliveredAt: null });
  });

  it.each([
    ['named no session', false],
    ['named its session: asked', true],
  ])('a delivery by a heartbeat that %s', async (_name, expected) => {
    const id = await push(device); // nobody is connected
    expect((await heartbeat(device, expected ? session : null)).map((command) => command.id)).toEqual([id]);
    await age(id, 180_000);
    expect(await asked(expected)).toBe(expected);
  });

  it('a delivery to a session that never opened this store', async () => {
    await lostCommand(device, earlier);
    expect(await asked(false)).toBe(false);
  });

  it('an earlier session of this store that had ended: asked', async () => {
    await lostCommand(device, earlier);
    expect(await asked(true, [earlier, session])).toBe(true);
  });

  it('an earlier session whose connection this one replaced', async () => {
    const other = await connect(earlier);
    const id = await push(device);
    await age(id, 60_000);
    // Two agents with copies of one store: the newcomer takes the place of the other, which is running the command.
    const socket = await connect();
    expect(other.raw.close).toHaveBeenCalled();
    await other.close();
    await settle(50);
    await socket.hello({ lineage: [earlier, session] });
    await settle();
    expect(socket.requests()).toEqual([]);
  });

  it.each([
    ['whose heartbeat took the command after its last socket had closed', 60, false],
    ['whose heartbeat took it while the socket was still open: asked', 120, true],
  ] as const)('an earlier session %s', async (_name, takenSecondsAgo, expected) => {
    const id = await lostCommand(device, earlier);
    await getTestDb().update(deviceCommands).set({ status: 'pending', executedAt: null }).where(eq(deviceCommands.id, id));
    expect((await heartbeat(device, earlier)).map((command) => command.id)).toEqual([id]);
    await age(id, takenSecondsAgo * 1_000);
    // Its one socket closed 90 seconds ago. The first delivery is older than that either way.
    await editDeliveries(id, (delivery, i) => (i === 0 ? { ...delivery, atMs: delivery.atMs - 200_000 } : delivery));
    const key = `cmd-reconcile:session:${device.agentId}:${earlier}`;
    const closed = Object.keys(await getTestRedis().hgetall(key)).find((field) => field.startsWith('closed:'))!;
    await getTestRedis().hset(key, closed, String(Date.now() - 90_000));
    expect(await asked(expected, [earlier, session])).toBe(expected);
  });

  it('a command given back and claimed again for a new session: both sessions count', async () => {
    const claimAgain = async (first: string) => {
      const id = await lostCommand(device, first);
      await getTestDb().update(deviceCommands).set({ status: 'pending', executedAt: null }).where(eq(deviceCommands.id, id));
      await heartbeat(device, session);
      await age(id, 60_000);
    };
    await claimAgain(earlier);
    expect(await asked(false)).toBe(false); // the first one is not in the lineage
    device = await seedDevice();
    await claimAgain(earlier);
    expect(await asked(true, [earlier, session])).toBe(true);
  });
});

describe('which answers count (spec §5.3)', () => {
  /** A lost command, asked about on a new connection. */
  const asking = async () => {
    const id = await lostCommand(device, session);
    const socket = await connect();
    await socket.hello();
    return { id, socket, request: await socket.request() };
  };
  const untouched = async (id: string, socket: AgentSocket) => {
    await settle();
    expect(socket.commands()).toEqual([]);
    expect(await rowOf(id)).toMatchObject({ status: 'sent', redeliveredAt: null });
  };

  it('one that passes every check', async () => {
    const { id, socket, request } = await asking();
    await socket.answer(request, 'never_accepted');
    expect(socket.commands()).toMatchObject([{ id, redeliveryOf: request.requestId }]);
  });

  it('none on a connection that was replaced', async () => {
    const { id, socket, request } = await asking();
    const newer = await connect();
    await socket.answer(request, 'never_accepted');
    await untouched(id, socket);
    expect(newer.commands()).toEqual([]);
  });

  it('none to a request of an earlier connection', async () => {
    const { id, socket, request } = await asking();
    await socket.close();
    const newer = await connect();
    await newer.answer(request, 'never_accepted');
    await untouched(id, newer);
    // Not even after its own hello.
    await newer.hello();
    await newer.answer(request, 'never_accepted');
    await untouched(id, newer);
  });

  it('none from another store', async () => {
    const { id, socket, request } = await asking();
    await socket.answer(request, 'never_accepted', { storeId: randomUUID() });
    await untouched(id, socket);
    await socket.answer(request, 'never_accepted'); // the request was used up
    await untouched(id, socket);
  });

  it('none about a command that was not asked about', async () => {
    const { id, socket, request } = await asking();
    const other = await push(device);
    const pushed = socket.frames.length;
    await age(other, 60_000);
    await socket.answer(request, 'never_accepted', { answers: [{ id: other, state: 'never_accepted' }, { id: randomUUID(), state: 'never_accepted' }] });
    expect(socket.frames).toHaveLength(pushed);
    expect(await rowOf(other)).toMatchObject({ status: 'sent', redeliveredAt: null });
    expect(await rowOf(id)).toMatchObject({ status: 'sent', redeliveredAt: null });
  });

  it('none after 30 seconds', async () => {
    const { id, socket, request } = await asking();
    const now = performance.now();
    vi.spyOn(performance, 'now').mockReturnValue(now + RECONCILE_LIMITS.answerTtlMs + 1);
    await socket.answer(request, 'never_accepted');
    vi.mocked(performance.now).mockRestore();
    await untouched(id, socket);
  });

  it.each([
    ['names another process', { instanceId: 'another-process', connectionToken: 'token' }],
    ['names another connection of this process', { instanceId: INSTANCE_ID, connectionToken: 'token' }],
  ])('none while the agent\'s lease %s', async (_name, lease) => {
    const { id, socket, request } = await asking();
    await getTestRedis().set(`agent-presence:${device.agentId}`, JSON.stringify(lease));
    await socket.answer(request, 'never_accepted');
    await untouched(id, socket);
  });

  it('a malformed one is dropped without an error', async () => {
    const { id, socket, request } = await asking();
    await socket.answer(request, 'maybe' as never);
    await untouched(id, socket);
    expect(socket.frames.filter(({ type }) => type === 'error')).toEqual([]);
  });
});

describe('a lost heartbeat response, with the socket still up', () => {
  it('its command is asked about once it was quiet for two minutes, and once only', async () => {
    const socket = await connect();
    await socket.hello();
    const [row] = await getTestDb().insert(deviceCommands)
      .values({ deviceId: device.deviceId, type: 'refresh_inventory', payload: {}, status: 'pending', deviceIncarnation: 1 }).returning();
    await heartbeat(device, session);
    await age(row!.id, 100_000);
    await sweepReconcileConnections();
    await settle();
    expect(socket.requests()).toEqual([]);

    await age(row!.id, 30_000);
    await sweepReconcileConnections();
    const request = await socket.request();
    expect(request.commands).toEqual([{ id: row!.id, type: 'refresh_inventory' }]);
    await socket.answer(request, 'running');
    await sweepReconcileConnections();
    await settle();
    expect(socket.requests()).toHaveLength(1);
  });

  it('no ask goes out while the agent has no lease here: its answer could not count, and would cost the command', async () => {
    await lostCommand(device, session);
    const socket = await connect();
    const lease = (await getTestRedis().get(`agent-presence:${device.agentId}`))!;
    await getTestRedis().del(`agent-presence:${device.agentId}`);
    await socket.hello();
    await settle();
    expect(socket.requests()).toEqual([]);
    await getTestRedis().set(`agent-presence:${device.agentId}`, lease);
    await sweepReconcileConnections();
    expect(socket.requests()).toEqual([]); // it was sent a minute ago
  });

  it('one that reports progress is not', async () => {
    const socket = await connect();
    await socket.hello();
    const id = await push(device);
    await age(id, 180_000);
    await getTestDb().update(deviceCommands).set({ progressStage: 'running', progressAt: new Date() }).where(eq(deviceCommands.id, id));
    await sweepReconcileConnections();
    await settle();
    expect(socket.requests()).toEqual([]);
  });

  it('one read serves every connection, and only those that said hello', async () => {
    const others = [await seedDevice(), await seedDevice()];
    const quiet = await connect(session, others[1]!);
    for (const each of [device, others[0]!]) await (await connect(session, each)).hello();
    for (const each of [device, ...others]) await age(await push(each), 180_000);
    vi.spyOn(reconcileAskBudget, 'tryTake').mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValue(true);
    const statements: string[] = recorder.statements = [];
    await sweepReconcileConnections();
    recorder.statements = null;
    expect(statements.filter((statement) => /device_commands/.test(statement))).toHaveLength(1);
    // The two that said hello were each about to be asked; the third is not even tried.
    expect(vi.mocked(reconcileAskBudget.tryTake).mock.calls.map(([agentId]) => agentId).sort()).toEqual([device.agentId, others[0]!.agentId].sort());
    expect(await isAsked(quiet, false)).toBe(false);
  });
});

describe('the budget for asks', () => {
  it('an ask over it is put off and never holds up the connect', async () => {
    await lostCommand(device, session);
    vi.spyOn(reconcileAskBudget, 'tryTake').mockReturnValueOnce(false);
    vi.spyOn(Math, 'random').mockReturnValue(0.005); // 300 ms
    const socket = await connect();
    await socket.hello();
    expect(socket.welcome()).toBeDefined();
    await settle(100);
    expect(socket.requests()).toEqual([]);
    expect((await socket.request()).commands).toHaveLength(1);
  });

  it('an agent that keeps reconnecting stops at its own limit and leaves the rest to others', () => {
    let now = 0;
    const budget = new AskBudget(() => now);
    const flapping = Array.from({ length: 200 }, () => budget.tryTake('flapping'));
    expect(flapping.filter(Boolean)).toHaveLength(5);
    expect(Array.from({ length: 45 }, (_, i) => budget.tryTake(`agent-${i}`)).every(Boolean)).toBe(true);
    expect(budget.tryTake('one-more')).toBe(false); // the burst of 50 is used up
    now += 1_000;
    expect(Array.from({ length: 30 }, (_, i) => budget.tryTake(`later-${i}`)).filter(Boolean)).toHaveLength(20);
    now += 3_600_000;
    expect(budget.tryTake('flapping')).toBe(true);
    expect(budget.size).toBe(1); // nothing is kept about agents that were left alone for a while
  });

  it('an ask that the process has no room for does not count against the agent', () => {
    let now = 0;
    const budget = new AskBudget(() => now);
    for (let i = 0; i < 50; i += 1) budget.tryTake(`agent-${i}`);
    for (let i = 0; i < 100; i += 1) expect(budget.tryTake('unlucky')).toBe(false);
    now += 1_000;
    expect(Array.from({ length: 5 }, () => budget.tryTake('unlucky'))).toEqual([true, true, true, true, true]);
  });
});
