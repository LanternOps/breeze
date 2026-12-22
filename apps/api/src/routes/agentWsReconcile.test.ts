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
vi.mock('../services/commandReconcileBudget', () => ({ reconcileAskBudget: { tryTake: () => true }, RECONCILE_ASK_MAX_DEFER_MS: 1 }));
vi.mock('../services/commandDeliveryRecord', () => ({ readDeliveryEvidence: async () => ({}) }));
vi.mock('../services/agentCommandOneShotGuard', () => ({ verifyOneShotLease: async () => 'holds' }));
vi.mock('../services/commandReconcileRollout', () => ({ commandReconcileEnabledForOrg: () => true }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../db/poolLane', () => ({ runWithPoolLane: (_lane: string, work: () => unknown) => work() }));

import { AgentReconcile, sweepReconcileConnections } from './agentWsReconcile';

const SESSION = '6d1f8a34-52c7-4f0b-9a3e-0c4b7e21d905';
const START = Date.parse('2027-03-01T00:00:00Z');

let connection: AgentReconcile;
let asked: string[];

/** An open command, claimed `second` seconds in. One that is not `provable` is looked at once and never asked about. */
function open(second: number, provable = false): string {
  const id = randomUUID();
  db.open.push({ id, type: 'refresh_inventory', executedAt: new Date(START + second * 1_000), deliverBy: null });
  if (provable) db.provable.add(id);
  return id;
}
const close = (...ids: string[]) => { db.open = db.open.filter(({ id }) => !ids.includes(id)); };

beforeEach(async () => {
  Object.assign(db, { open: [], sameDevice: true, limits: [], provable: new Set() });
  asked = [];
  connection = new AgentReconcile({
    agentId: 'agent', deviceId: 'device', orgId: 'org', installIncarnation: 1, connectionToken: 'token', sessionId: SESSION,
    epoch: () => 1,
    isCurrent: () => true,
    send: (frame) => { asked.push(...JSON.parse(frame).commands.map(({ id }: { id: string }) => id)); },
  });
  await connection.onFrame({
    type: 'reconcile_hello', protocol: 1, storeId: '5b0f4c1e-9d2a-4c57-8e36-1f7a2b9c0d11', sessionId: SESSION, lineage: [SESSION], degraded: false,
  } as never);
});

afterEach(() => connection.closed());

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
    expect(Math.max(...db.limits)).toBe(RECONCILE_LIMITS.commandsPerRequest * (RECONCILE_LIMITS.requestsPerConnection + 1));
  });
});
