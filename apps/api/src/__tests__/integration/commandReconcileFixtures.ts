/**
 * A device, its connections through the real agent route and handlers, and an
 * agent that says what the test tells it to (#14621).
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  AGENT_SESSION_HEADER,
  reconcileRequestSchema,
  type ReconcileHello,
  type ReconcileRequest,
  type ReconcileState,
} from '@breeze/shared';
import { eq } from 'drizzle-orm';
import { expect, vi } from 'vitest';

import { withSystemDbAccessContext } from '../../db';
import { deviceCommands, devices } from '../../db/schema';
import * as agentWs from '../../routes/agentWs';
import { claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { dispatchDeviceCommandWithSystemPrecheck } from '../../services/dispatchDeviceCommand';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb, getTestRedis } from './setup';
import { insertDevice } from './unassignedPoolFixtures';

export const STORE = '5b0f4c1e-9d2a-4c57-8e36-1f7a2b9c0d11';
const deliveryKey = (id: string) => `cmd-reconcile:delivery:${id}`;

export type Seeded = Awaited<ReturnType<typeof seedDevice>>;
export async function seedDevice() {
  const partner = await createPartner({});
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const { id: deviceId } = await insertDevice(org.id, site.id);
  const token = `brz_${randomUUID()}`;
  const [device] = await getTestDb().update(devices)
    .set({ status: 'online', agentTokenHash: createHash('sha256').update(token).digest('hex') })
    .where(eq(devices.id, deviceId)).returning();
  return { partnerId: partner.id, orgId: org.id, siteId: site.id, deviceId, agentId: device!.agentId!, token, installIncarnation: device!.installIncarnation };
}

type Frame = Record<string, unknown> & { type: string; id?: string };

export type AgentSocket = Awaited<ReturnType<typeof connectAgent>>;
/** Connects through the real route; the stub upgrade hands the handlers back. */
export async function connectAgent(device: Seeded, sessionId: string | null, api: Pick<typeof agentWs, 'createAgentWsRoutes'> = agentWs) {
  let handlers!: ReturnType<typeof agentWs.createAgentWsHandlers>;
  const app = api.createAgentWsRoutes((factory: (c: unknown) => typeof handlers) => (c: unknown) => {
    handlers = factory(c);
    return new Response('ok');
  });
  const res = await app.request(`/${device.agentId}/ws`, {
    headers: { Authorization: `Bearer ${device.token}`, ...(sessionId === null ? {} : { [AGENT_SESSION_HEADER]: sessionId }) },
  });
  expect(res.status, await res.clone().text()).toBe(200);
  const frames: Frame[] = [];
  const raw = {
    readyState: 1,
    send: (data: string) => { frames.push(JSON.parse(data)); },
    close: vi.fn(() => { raw.readyState = 2; }),
  };
  const ws = raw as never;
  await handlers.onOpen({}, ws);
  const say = (frame: object) => handlers.onMessage({ data: JSON.stringify(frame) } as MessageEvent, ws);
  const socket = {
    frames,
    raw,
    say,
    welcome: () => frames.find(({ type }) => type === 'connected') as Frame & { capabilities: string[] },
    hello: (over: Partial<ReconcileHello> = {}) =>
      say({ type: 'reconcile_hello', protocol: 1, storeId: STORE, sessionId, lineage: [sessionId], degraded: false, ...over }),
    requests: () => frames.filter(({ type }) => type === 'reconcile_request').map((frame) => reconcileRequestSchema.parse(frame)),
    commands: () => frames.filter(({ id }) => id !== undefined) as Array<Frame & { id: string; redeliveryOf?: string }>,
    /** The next request, once it is there. */
    request: async (nth = 0): Promise<ReconcileRequest> => {
      await vi.waitFor(() => expect(socket.requests().length).toBeGreaterThan(nth), { timeout: 10_000, interval: 10 });
      return socket.requests()[nth]!;
    },
    /** Answers every command of the request alike, and resolves when the answer is settled. */
    answer: (request: ReconcileRequest, state: ReconcileState, over: object = {}) => say({
      type: 'reconcile_answer', requestId: request.requestId, storeId: STORE,
      answers: request.commands.map(({ id }) => ({ id, state })), ...over,
    }),
    close: async () => { raw.readyState = 3; await handlers.onClose({}, ws); },
  };
  return socket;
}

/** Queues a command as a route does and pushes it; returns its id. */
export async function push(device: Seeded, type = 'refresh_inventory', payload: Record<string, unknown> = {}): Promise<string> {
  const queued = await dispatchDeviceCommandWithSystemPrecheck({ deviceId: device.deviceId, expectedOrgId: device.orgId, type, payload });
  if (!queued.ok) throw new Error(queued.error);
  return queued.command.id;
}

/** What the agent's heartbeat takes away with it. */
export const heartbeat = (device: Seeded, sessionId: string | null) => withSystemDbAccessContext(() =>
  claimPendingCommandsForDevice(
    { deviceId: device.deviceId, agentId: device.agentId, installIncarnation: device.installIncarnation, agentSessionId: sessionId }, 10, 'agent',
  ));

export const rowOf = async (id: string) => {
  const [row] = await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, id));
  return row!;
};

/** Everything about the command happened `ms` earlier: its row's claim and the record of its deliveries. */
export async function age(id: string, ms: number): Promise<void> {
  const { executedAt, createdAt } = await rowOf(id);
  await getTestDb().update(deviceCommands)
    .set({ createdAt: new Date(createdAt.getTime() - ms), ...(executedAt ? { executedAt: new Date(executedAt.getTime() - ms) } : {}) })
    .where(eq(deviceCommands.id, id));
  await editDeliveries(id, (delivery) => ({ ...delivery, atMs: delivery.atMs - ms, claimedAtMs: delivery.claimedAtMs - ms }));
}

type Delivery = { sessionId: string | null; epoch: number | null; transport: string; claimedAtMs: number; atMs: number };
/** Rewrites the record of a command's deliveries; `null` drops one. */
export async function editDeliveries(id: string, edit: (delivery: Delivery, i: number) => Delivery | null): Promise<void> {
  const redis = getTestRedis();
  const entries = (await redis.lrange(deliveryKey(id), 0, -1)).map((entry, i) => edit(JSON.parse(entry), i)).filter((entry) => entry !== null);
  await redis.del(deliveryKey(id));
  if (entries.length > 0) await redis.rpush(deliveryKey(id), ...entries.map((entry) => JSON.stringify(entry)));
}

/**
 * A command that was written to `sessionId`'s socket a minute ago and never
 * arrived; that socket has closed since.
 */
export async function lostCommand(device: Seeded, sessionId: string, type?: string, payload?: Record<string, unknown>): Promise<string> {
  const socket = await connectAgent(device, sessionId);
  const id = await push(device, type, payload);
  expect(socket.commands().map((frame) => frame.id)).toEqual([id]);
  await socket.close();
  await age(id, 60_000);
  // Written after the close, without waiting for it.
  await vi.waitFor(async () => expect(
    Object.keys(await getTestRedis().hgetall(`cmd-reconcile:session:${device.agentId}:${sessionId}`)).some((field) => field.startsWith('closed:')),
  ).toBe(true));
  return id;
}

/** Whether the socket gets a request, as expected or not: a "yes" is waited for, a "no" is given a moment to be wrong. */
export async function isAsked(socket: AgentSocket, expected: boolean): Promise<boolean> {
  if (expected) await socket.request();
  else await settle(300);
  return socket.requests().length > 0;
}

export const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));
