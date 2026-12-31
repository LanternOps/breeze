import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReconcileHello, ReconcileRequest } from '@breeze/shared';
import { describe, expect, it } from 'vitest';

import type { CommandDelivery, DeliveryEvidence } from './commandDeliveryRecord';
import { beliefInNeverAccepted, hasTimeForResend } from './commandReconcile';
import { getCommandTimeoutMs } from './commandTimeouts';

// The exchange itself, on real Postgres and Redis: __tests__/integration/commandReconcile*.integration.test.ts.

/** The cases the agent and the simulator are held to as well (see the README there). */
const CASES = join(__dirname, '../../../../agent/internal/websocket/testdata/reconcile/answers');
type Case = {
  why: string;
  store: { lineage: string[] };
  request: ReconcileRequest;
  server?: {
    deliveries: Record<string, Array<{ session: string | null; connectionEnded: boolean; secondsAgo: number }>>;
    believes: string[];
  };
};
const cases = readdirSync(CASES).filter((file) => file.endsWith('.json'))
  .map((file) => [file, JSON.parse(readFileSync(join(CASES, file), 'utf8')) as Case] as const)
  .filter((entry): entry is readonly [string, Case & { server: NonNullable<Case['server']> }] => entry[1].server !== undefined);

const NOW = 1_800_000_000_000;
const EPOCH = NOW * 1_000 - 2_000_000; // this connection was accepted two seconds ago
const CLAIM = new Date(NOW - 600_000);
const ID = '11111111-aaaa-4aaa-8aaa-111111111111';
const OWN = 'c2a7e8d4-3b16-4f09-9a5d-6e4c1b8f7022';
const EARLIER = '0e9d8c7b-6a5f-4e3d-8c2b-1a0f9e8d7c33';

const delivery = (sessionId: string | null, secondsAgo: number, over: Partial<CommandDelivery> = {}): CommandDelivery =>
  ({ sessionId, epoch: 1, transport: 'ws', claimedAtMs: CLAIM.getTime(), atMs: NOW - secondsAgo * 1_000, ...over });

const believes = (
  deliveries: CommandDelivery[],
  { lineage = [EARLIER, OWN], sessions = {}, executedAt = CLAIM, epoch = EPOCH }:
  { lineage?: string[]; sessions?: Record<string, Record<string, string>>; executedAt?: Date; epoch?: number | null } = {},
) => {
  const evidence: DeliveryEvidence = {
    nowMs: NOW, deliveries: new Map(deliveries.length > 0 ? [[ID, deliveries]] : []), sessions: new Map(Object.entries(sessions)),
  };
  return beliefInNeverAccepted({ id: ID, executedAt }, { sessionId: OWN, lineage } as ReconcileHello, epoch, evidence).kind;
};
const closed = (secondsAgo: number) => ({ 'open:1': '1', 'closed:1': String(NOW - secondsAgo * 1_000) });

describe('beliefInNeverAccepted (#14621, spec §4.3)', () => {
  it('there are cases for every rule', () => {
    expect(cases.length).toBeGreaterThanOrEqual(8);
  });

  it.each(cases)('the shared case %s', (_file, { store, request, server }) => {
    for (const { id } of request.commands) {
      const given = server.deliveries[id] ?? [];
      const sessions = Object.fromEntries(given.filter(({ session }) => session !== null)
        .map(({ session, connectionEnded }) => [session!, connectionEnded ? closed(5) : { 'open:1': '1' }]));
      const deliveries = given.map(({ session, secondsAgo }) => delivery(session, secondsAgo));
      const kind = beliefInNeverAccepted(
        { id, executedAt: CLAIM }, { sessionId: store.lineage.at(-1)!, lineage: store.lineage }, EPOCH,
        { nowMs: NOW, deliveries: new Map(deliveries.length > 0 ? [[id, deliveries]] : []), sessions: new Map(Object.entries(sessions)) },
      ).kind;
      expect(kind === 'proof').toBe(server.believes.includes(id));
    }
  });

  it('a record of another claim proves nothing, whatever its time', () => {
    const late = delivery(OWN, 60, { claimedAtMs: CLAIM.getTime() - 5_000 });
    expect(believes([late])).toBe('unproven');
    expect(believes([late, delivery(OWN, 50)])).toBe('proof');
  });

  it('a claim without a record is given the time in which one may still be written', () => {
    expect(believes([], { executedAt: new Date(NOW - 44_000) })).toBe('in_flight');
    expect(believes([], { executedAt: new Date(NOW - 46_000) })).toBe('unproven');
  });

  it('another session must have ended before this connection was accepted, after its last delivery', () => {
    const given = [delivery(EARLIER, 60)];
    expect(believes(given, { sessions: { [EARLIER]: closed(5) } })).toBe('proof');
    expect(believes(given, { sessions: { [EARLIER]: closed(1) } })).toBe('unproven'); // closed to make room for this one
    expect(believes(given, { sessions: { [EARLIER]: closed(90) } })).toBe('unproven'); // its heartbeats went on
    expect(believes(given, { sessions: { [EARLIER]: { ...closed(5), 'open:2': '1' } } })).toBe('unproven');
    expect(believes(given, { sessions: { [EARLIER]: { 'closed:1': closed(5)['closed:1'] } } })).toBe('unproven');
    expect(believes(given)).toBe('unproven'); // nothing known
    expect(believes(given, { sessions: { [EARLIER]: closed(5) }, epoch: null })).toBe('unproven');
  });

  it('compares sessions in lower case', () => {
    const { sessionId, lineage } = { sessionId: OWN.toUpperCase(), lineage: [OWN.toUpperCase()] };
    expect(beliefInNeverAccepted({ id: ID.toUpperCase(), executedAt: CLAIM }, { sessionId, lineage }, EPOCH, {
      nowMs: NOW, deliveries: new Map([[ID, [delivery(OWN, 60)]]]), sessions: new Map(),
    }).kind).toBe('proof');
  });
});

describe('hasTimeForResend', () => {
  const row = (type: string, leftMs: number, deliverBy: Date | null = null) =>
    ({ id: ID, type, executedAt: new Date(NOW + leftMs - getCommandTimeoutMs(type)), deliverBy });

  it('needs a tenth of the command\'s time, and a minute at least', () => {
    // 30 minutes: a tenth is three.
    expect(hasTimeForResend(row('refresh_inventory', 180_000), null, NOW)).toBe(true);
    expect(hasTimeForResend(row('refresh_inventory', 179_999), null, NOW)).toBe(false);
    // 5 minutes: a tenth is less than the minute.
    expect(hasTimeForResend(row('set_log_level', 60_000), null, NOW)).toBe(true);
    expect(hasTimeForResend(row('set_log_level', 59_999), null, NOW)).toBe(false);
  });

  it('keeps to the time by which the command was to be delivered', () => {
    expect(hasTimeForResend(row('refresh_inventory', 900_000, new Date(NOW + 1)), null, NOW)).toBe(true);
    expect(hasTimeForResend(row('refresh_inventory', 900_000, new Date(NOW)), null, NOW)).toBe(false);
  });
});
