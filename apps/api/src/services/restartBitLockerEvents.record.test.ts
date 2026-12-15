import { beforeEach, describe, expect, it, vi } from 'vitest';

// The heartbeat entry point acknowledges only after its context commits. A
// commit-time failure (the audit chain seal, a dropped connection) must leave
// every event with the agent. Real Postgres covers the rest
// (restartBitLockerEvents.integration.test.ts).

const state = vi.hoisted(() => ({ commitFails: false, inserted: 0 }));

vi.mock('../db', () => {
  const returning = vi.fn(async () => {
    state.inserted += 1;
    return [{ id: `receipt-${state.inserted}` }];
  });
  return {
    db: {
      insert: vi.fn(() => ({ values: vi.fn(() => ({ onConflictDoNothing: vi.fn(() => ({ returning })), then: (r: (v: unknown) => void) => r(undefined) })) })),
      execute: vi.fn(async () => []),
    },
    withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => {
      const result = await fn();
      if (state.commitFails) throw new Error('could not serialize access: audit chain seal');
      return result;
    }),
  };
});

vi.mock('./sentry', () => ({ captureException: vi.fn() }));
vi.mock('./auditRequestTracking', () => ({ markRequestAuditWritten: vi.fn() }));

const { recordRestartBitLockerEvents } = await import('./restartBitLockerEvents');
const { requestLikeFromSnapshot } = await import('./auditEvents');

const access = { scope: 'organization' as const, orgId: 'org-1', accessibleOrgIds: ['org-1'], accessiblePartnerIds: [], userId: null };
const ctx = { deviceId: '11111111-1111-4111-8111-111111111111', orgId: 'org-1', agentId: 'agent-1', c: requestLikeFromSnapshot({}) };
const event = (c: string) => ({ id: c.repeat(32), outcome: 'suspended', atUnixMs: 1 });

describe('recordRestartBitLockerEvents', () => {
  beforeEach(() => {
    state.commitFails = false;
    state.inserted = 0;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('acknowledges the recorded events once the context commits', async () => {
    await expect(recordRestartBitLockerEvents(access, ctx, [event('1'), event('2')]))
      .resolves.toEqual(['1'.repeat(32), '2'.repeat(32)]);
  });

  it('acknowledges nothing when the commit fails', async () => {
    state.commitFails = true;
    await expect(recordRestartBitLockerEvents(access, ctx, [event('1'), event('2')])).resolves.toEqual([]);
  });

  it('opens no context for a beat with only unreadable events', async () => {
    const { withDbAccessContext } = await import('../db');
    vi.mocked(withDbAccessContext).mockClear();
    await expect(recordRestartBitLockerEvents(access, ctx, ['junk', { outcome: 'x' }])).resolves.toEqual([]);
    expect(withDbAccessContext).not.toHaveBeenCalled();
  });
});
