/**
 * What one connection remembers of the commands it was asked about (#14948).
 * The database is a list here; the exchange itself runs on real Postgres and
 * Redis in commandReconcile.integration.test.ts.
 */
import { randomUUID } from 'node:crypto';
import { RECONCILE_LIMITS } from '@breeze/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  open: [] as Array<{ id: string; type: string; executedAt: Date; deliverBy: null }>,
  /** Whether the device still is the one the connection authenticated as. */
  sameDevice: true,
  limits: [] as number[],
  provable: new Set<string>(),
  mayAsk: true,
}));
vi.mock('../services/commandReconcile', () => ({
  selectReconcileRows: vi.fn(async (connections: Array<{ deviceId: string }>, { limit }: { limit: number }) => {
    db.limits.push(limit);
    const rows = [...db.open].sort((a, b) => a.executedAt.getTime() - b.executedAt.getTime()).slice(0, limit);
    return new Map(db.sameDevice && rows.length > 0 ? connections.map(({ deviceId }) => [deviceId, rows]) : []);
  }),
  worthAsking: () => true,
  beliefInNeverAccepted: ({ id }: { id: string }) => ({ kind: db.provable.has(id) ? 'proof' : 'unproven' }),
  connectionLease: () => ({}),
  failNotReceived: vi.fn(),
  resendOnce: vi.fn(),
}));
vi.mock('../services/commandReconcileBudget', () => ({
  reconcileAskBudget: { tryTake: () => db.mayAsk },
  RECONCILE_ASK_MAX_DEFER_MS: 1,
  RECONCILE_RECHECK_MIN_MS: 15_000,
  RECONCILE_RECHECK_MAX_MS: 600_000,
}));
vi.mock('../services/commandDeliveryRecord', () => ({ readDeliveryEvidence: async () => ({}) }));
vi.mock('../services/agentCommandOneShotGuard', () => ({ verifyOneShotLease: async () => 'holds' }));
vi.mock('../services/commandReconcileRollout', () => ({ commandReconcileEnabledForOrg: () => true }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../db/poolLane', () => ({ runWithPoolLane: (_lane: string, work: () => unknown) => work() }));

import { resendOnce } from '../services/commandReconcile';
import { AgentReconcile, sweepReconcileConnections } from './agentWsReconcile';

const SESSION = '6d1f8a34-52c7-4f0b-9a3e-0c4b7e21d905';
const STORE = '5b0f4c1e-9d2a-4c57-8e36-1f7a2b9c0d11';
const START = Date.parse('2027-03-01T00:00:00Z');

let connection: AgentReconcile;
let asked: string[];
let requests: string[];

/** An open command, claimed `second` seconds in. One that is not `provable` is looked at once and never asked about. */
function open(second: number, provable = false): string {
  const id = randomUUID();
  db.open.push({ id, type: 'refresh_inventory', executedAt: new Date(START + second * 1_000), deliverBy: null });
  if (provable) db.provable.add(id);
  return id;
}
const close = (...ids: string[]) => { db.open = db.open.filter(({ id }) => !ids.includes(id)); };

beforeEach(async ({ task }) => {
  vi.mocked(resendOnce).mockReset();
  Object.assign(db, { open: [], sameDevice: true, limits: [], provable: new Set(), mayAsk: true });
  asked = [];
  requests = [];
  connection = new AgentReconcile({
    agentId: 'agent', deviceId: 'device', orgId: 'org', installIncarnation: 1, connectionToken: 'token', sessionId: SESSION,
    epoch: () => 1,
    isCurrent: () => true,
    send: (frame) => {
      const { requestId, commands } = JSON.parse(frame);
      requests.push(requestId);
      asked.push(...commands.map(({ id }: { id: string }) => id));
    },
  });
  if (!task.name.startsWith('[no hello yet]')) await hello();
});

afterEach(() => {
  connection.closed();
  vi.restoreAllMocks();
});

const hello = (over: object = {}) => connection.onFrame({
  type: 'reconcile_hello', protocol: 1, storeId: STORE, sessionId: SESSION, lineage: [SESSION], degraded: false, ...over,
} as never);

/** Holds the `performance` clock, in whole milliseconds. */
function clock() {
  let now = Math.ceil(performance.now());
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  return { pass: (ms: number) => { now += ms; } };
}

describe('the limit of requests on a connection is for a window, not for its life (#15086)', () => {
  /** The sweep does not wait for the questions it leads to. */
  const swept = async () => {
    await sweepReconcileConnections();
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  };
  /** One more lost command, and the sweep that looks for it. */
  async function sweepWithOneMore(second: number): Promise<string> {
    const id = open(second, true);
    await swept();
    return id;
  }

  it('a command lost after the limit was reached is asked about once the window is over', async () => {
    const time = clock();
    for (let i = 0; i < RECONCILE_LIMITS.requestsPerWindow; i += 1) await sweepWithOneMore(i);
    expect(requests).toHaveLength(RECONCILE_LIMITS.requestsPerWindow);
    const late = await sweepWithOneMore(100);
    time.pass(RECONCILE_LIMITS.requestWindowMs - 1);
    await swept();
    expect(asked).not.toContain(late);
    time.pass(1);
    await sweepReconcileConnections();
    await vi.waitFor(() => expect(asked).toContain(late));
    expect(requests).toHaveLength(RECONCILE_LIMITS.requestsPerWindow + 1);
  });

  it('no window holds more than the limit, however many commands an agent leaves open', async () => {
    const time = clock();
    const step = RECONCILE_LIMITS.requestWindowMs / 20;
    const sentAt: number[] = [];
    for (let i = 0; i < 200; i += 1) {
      open(i, true);
      const before = requests.length;
      await connection.pass();
      if (requests.length > before) sentAt.push(i * step);
      time.pass(step);
    }
    expect(sentAt.length).toBeGreaterThan(RECONCILE_LIMITS.requestsPerWindow * 5);
    for (const at of sentAt) {
      const inWindow = sentAt.filter((other) => other >= at && other < at + RECONCILE_LIMITS.requestWindowMs);
      expect(inWindow.length).toBeLessThanOrEqual(RECONCILE_LIMITS.requestsPerWindow);
    }
  });
});

describe('a second hello, after one whose store could not write (#15086)', () => {
  const OTHER = '0e9d8c7b-6a5f-4e3d-8c2b-1a0f9e8d7c33';

  it('[no hello yet] brings the questions the first one did not', async () => {
    const id = open(0, true);
    connection.noteOpenCommands();
    await hello({ degraded: true });
    await sweepReconcileConnections();
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    expect(requests).toEqual([]);
    await hello();
    await vi.waitFor(() => expect(asked).toEqual([id]));
    const later = open(1, true);
    await sweepReconcileConnections(); // which now counts it
    await vi.waitFor(() => expect(asked).toEqual([id, later]));
  });

  it.each([
    ['names another store', { storeId: OTHER }],
    ['names another session', { sessionId: OTHER, lineage: [OTHER] }],
    ['is malformed', { lineage: 'x' }],
    ['says the same again', { degraded: true }],
  ])('[no hello yet] counts for nothing if it %s, and does not stand in the way of a good one', async (_name, over) => {
    const id = open(0, true);
    connection.noteOpenCommands();
    await hello({ degraded: true });
    await hello(over);
    await sweepReconcileConnections();
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    expect(requests).toEqual([]);
    await hello();
    await vi.waitFor(() => expect(asked).toEqual([id]));
  });

  it('after a good one is ignored: that stands for the connection', async () => {
    connection.noteOpenCommands();
    open(0, true);
    for (const over of [{}, { degraded: true }, { storeId: OTHER }]) await hello(over);
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    expect(requests).toEqual([]); // no new questions by saying hello
    await sweepReconcileConnections();
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    await connection.onFrame({
      type: 'reconcile_answer', requestId: requests[0], storeId: STORE, answers: [{ id: asked[0], state: 'never_accepted' }],
    } as never);
    expect(resendOnce).toHaveBeenCalled(); // the first store id is the one that counts
  });
});

describe('the commands a connection was asked about', () => {
  it('are forgotten once they are no longer open, so a long connection does not read ever more', async () => {
    for (let i = 0; i < 400; i += 1) {
      const id = open(i);
      await connection.pass();
      close(id);
    }
    open(400);
    await connection.pass();
    expect(db.limits.at(-1)).toBeLessThanOrEqual(RECONCILE_LIMITS.commandsPerRequest + 1);
    db.limits.length = 0;
    await sweepReconcileConnections();
    expect(db.limits[0]).toBeLessThanOrEqual(RECONCILE_LIMITS.commandsPerRequest + 1);
  });

  it('are forgotten also when there are more open ones than one read takes', async () => {
    const first = Array.from({ length: 100 }, (_, i) => open(i));
    await connection.pass();
    close(...first);
    for (let i = 100; i < 400; i += 1) open(i);
    await connection.pass(); // takes 200 of the 300, and settles 100 of them
    await connection.pass();
    expect(db.limits).toEqual([100, 200, 200]);
  });

  it('are not asked about again after a read that found nothing because the device was not this connection\'s for a moment', async () => {
    const id = open(0, true);
    await connection.pass();
    db.sameDevice = false;
    await connection.pass();
    db.sameDevice = true;
    await connection.pass();
    await sweepReconcileConnections();
    expect(asked).toEqual([id]);
  });

  it('are not asked about again after a read that ended before it came to them', async () => {
    // Claimed by a process whose clock is ahead, so older ones come after it.
    const id = open(10_000, true);
    await connection.pass();
    const older = Array.from({ length: 1_000 }, (_, i) => open(i));
    await connection.pass();
    close(...older);
    await connection.pass();
    expect(asked).toEqual([id]);
  });

  it('claimed at the same moment as the last one read count as not come to', async () => {
    const id = open(200, true);
    await connection.pass();
    const others = Array.from({ length: 1_000 }, () => open(200));
    db.open.push(db.open.shift()!); // the read may put it anywhere among them
    await connection.pass();
    close(...others);
    await connection.pass();
    expect(asked).toEqual([id]);
  });

  it('do not raise the read above what one connection can be asked about, and one request more', async () => {
    for (let i = 0; i < 1_500; i += 1) open(i);
    for (let i = 0; i < 20; i += 1) await connection.pass();
    await sweepReconcileConnections();
    expect(Math.max(...db.limits)).toBe(RECONCILE_LIMITS.commandsPerRequest * (RECONCILE_LIMITS.requestsPerWindow + 1));
  });
});

describe('a command that waits for another try, because whether it may be sent could not be read (#5137)', () => {
  const resend = vi.mocked(resendOnce);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(Math, 'random').mockReturnValue(0);
    resend.mockReset().mockResolvedValue('check_failed');
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Asked about, answered "never accepted", and not readable: waits. */
  async function waiting(second = 0): Promise<string> {
    const id = open(second, true);
    await connection.pass();
    await connection.onFrame({
      type: 'reconcile_answer', requestId: requests.at(-1), storeId: STORE, answers: [{ id, state: 'never_accepted' }],
    } as never);
    expect(resend).toHaveBeenCalledTimes(1);
    return id;
  }

  it('is not asked about again by a pass or the sweep, also when those around it end', async () => {
    const before = open(0);
    const id = await waiting(1);
    const after = open(2);
    await connection.pass();
    close(before, after);
    await connection.pass();
    await sweepReconcileConnections();
    expect(asked).toEqual([id]);
    // It is open, so a read makes room for it; the two that ended are forgotten.
    expect(db.limits.at(-1)).toBe(RECONCILE_LIMITS.commandsPerRequest + 1);
  });

  it('is tried under the answer it has, without a request or a place in the budget for asks', async () => {
    const id = await waiting();
    for (let i = 1; requests.length < RECONCILE_LIMITS.requestsPerWindow; i += 1) {
      open(i, true);
      await connection.pass();
    }
    db.mayAsk = false;
    resend.mockResolvedValue('resent');
    await vi.advanceTimersByTimeAsync(14_999);
    expect(resend).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(resend).toHaveBeenCalledTimes(2);
    expect(resend.mock.calls[1]![0].id).toBe(id);
    expect(resend.mock.calls[1]![2]).toMatchObject({ requestId: requests[0], storeId: STORE });
    expect(requests).toHaveLength(RECONCILE_LIMITS.requestsPerWindow);
  });

  it('is tried also when more older ones are open than one read takes', async () => {
    const id = await waiting(10_000);
    for (let i = 0; i < 1_000; i += 1) open(i);
    await connection.pass();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(resend).toHaveBeenCalledTimes(2);
    expect(resend.mock.calls[1]![0].id).toBe(id);
    expect(asked).toEqual([id]);
  });

  it('claimed again meanwhile: the new claim is a case of its own, and the wait stays with the old one', async () => {
    const id = await waiting(0);
    db.open[0] = { ...db.open[0]!, executedAt: new Date(START + 60_000) };
    await connection.pass();
    expect(asked).toEqual([id, id]);
    await vi.advanceTimersByTimeAsync(15_000);
    // `resendOnce` keeps to the claim it is given (commandRequesterOnDelivery.integration.test.ts).
    expect(resend.mock.calls.map(([row]) => row.executedAt.getTime())).toEqual([START, START]);
  });

  it('is dropped with the connection', async () => {
    await waiting();
    expect(vi.getTimerCount()).toBe(1);
    connection.closed();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(resend).toHaveBeenCalledTimes(1);
  });

  it('waits twice as long each time, up to half the maximum before the random part', async () => {
    await waiting();
    for (const [i, seconds] of [15, 30, 60, 120, 240, 300, 300].entries()) {
      await vi.advanceTimersByTimeAsync(seconds * 1_000 - 1);
      expect(resend).toHaveBeenCalledTimes(i + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(resend).toHaveBeenCalledTimes(i + 2);
    }
  });
});
