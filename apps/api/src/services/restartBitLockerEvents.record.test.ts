import { beforeEach, describe, expect, it, vi } from 'vitest';

// The heartbeat entry point acknowledges only after its context commits. A
// commit-time failure (the audit chain seal, a dropped connection) must leave
// every event with the agent. Real Postgres covers the rest
// (restartBitLockerEvents.integration.test.ts).

const state = vi.hoisted(() => ({ commitFails: false, inserted: 0, duplicate: false, calls: [] as string[], txDepth: 0 }));

vi.mock('../db', () => {
  const returning = vi.fn(async () => {
    if (state.duplicate) return [];
    state.inserted += 1;
    return [{ id: `receipt-${state.inserted}` }];
  });
  return {
    db: {
      insert: vi.fn(() => ({
        values: vi.fn(() => ({
          onConflictDoNothing: vi.fn(() => ({ returning })),
          then: (r: (v: unknown) => void) => { state.calls.push('audit-insert'); r(undefined); },
        })),
      })),
      execute: vi.fn(async () => []),
    },
    withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => {
      state.txDepth += 1;
      try { return await fn(); } finally { state.txDepth -= 1; }
    }),
    withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => {
      const result = await fn();
      if (state.commitFails) throw new Error('could not serialize access: audit chain seal');
      state.calls.push('commit');
      return result;
    }),
  };
});

vi.mock('./sentry', () => ({ captureException: vi.fn() }));
vi.mock('./auditRequestTracking', () => ({ markRequestAuditWritten: vi.fn(() => { state.calls.push('mark'); }) }));
vi.mock('./patchRestartHold', () => ({
  holdPatchRestartForFailedSuspend: vi.fn(async () => { state.calls.push(`hold@${state.txDepth}`); return true; }),
}));

const { recordRestartBitLockerEvents, ingestRestartBitLockerEvent, parseRestartBitLockerEvent } = await import('./restartBitLockerEvents');
const { withDbTransaction } = await import('../db');
const { requestLikeFromSnapshot } = await import('./auditEvents');
const { markRequestAuditWritten } = await import('./auditRequestTracking');
const { holdPatchRestartForFailedSuspend } = await import('./patchRestartHold');
const { captureException } = await import('./sentry');

const access = { scope: 'organization' as const, orgId: 'org-1', accessibleOrgIds: ['org-1'], accessiblePartnerIds: [], userId: null };
const ctx = { deviceId: '11111111-1111-4111-8111-111111111111', orgId: 'org-1', agentId: 'agent-1', c: requestLikeFromSnapshot({}) };
const event = (c: string) => ({ id: c.repeat(32), outcome: 'suspended', atUnixMs: 1 });

describe('recordRestartBitLockerEvents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.commitFails = false;
    state.inserted = 0;
    state.duplicate = false;
    state.calls = [];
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

  // #14163 review: the request counts as audited only once the audit rows
  // are committed, not while their transaction can still roll back.
  it('marks the request audited once, after the context commits', async () => {
    await recordRestartBitLockerEvents(access, ctx, [event('1'), event('2')]);
    expect(markRequestAuditWritten).toHaveBeenCalledTimes(1);
    expect(state.calls.filter((c) => c === 'audit-insert')).toHaveLength(2);
    expect(state.calls.at(-1)).toBe('mark');
    expect(state.calls.indexOf('mark')).toBeGreaterThan(state.calls.indexOf('commit'));
  });

  it('does not mark the request audited when the commit fails', async () => {
    state.commitFails = true;
    await recordRestartBitLockerEvents(access, ctx, [event('1')]);
    expect(markRequestAuditWritten).not.toHaveBeenCalled();
  });

  it('does not mark the request audited when no event wrote an audit row (resends)', async () => {
    state.duplicate = true;
    await expect(recordRestartBitLockerEvents(access, ctx, [event('1')])).resolves.toEqual(['1'.repeat(32)]);
    expect(markRequestAuditWritten).not.toHaveBeenCalled();
  });

  it('ingest itself never marks the request; it reports what it audited', async () => {
    await expect(ingestRestartBitLockerEvent(ctx, parseRestartBitLockerEvent(event('1'))))
      .resolves.toEqual({ ack: '1'.repeat(32), audited: true });
    state.duplicate = true;
    await expect(ingestRestartBitLockerEvent(ctx, parseRestartBitLockerEvent(event('1'))))
      .resolves.toEqual({ ack: '1'.repeat(32), audited: false });
    expect(markRequestAuditWritten).not.toHaveBeenCalled();
  });
});

// #13202 Task 3b.5: a failed suspend on a patch job's restart is recorded on
// the job, in its own savepoint inside the event's transaction.
describe('a failed suspend on a restart', () => {
  const owner = '9d0662ea-7fc2-4b77-a08b-b45b53acbd6a';

  beforeEach(() => {
    vi.clearAllMocks();
    state.commitFails = false;
    state.duplicate = false;
    state.calls = [];
  });

  it('holds the patch job restart the event names', async () => {
    await ingestRestartBitLockerEvent(ctx, parseRestartBitLockerEvent({ ...event('1'), outcome: 'failed', owner }));
    expect(holdPatchRestartForFailedSuspend).toHaveBeenCalledWith({ deviceId: ctx.deviceId, orgId: ctx.orgId }, owner);
  });

  it.each([
    ['another outcome', { outcome: 'suspended', owner }],
    ['a failed event with no owner', { outcome: 'failed' }],
    ['a failed switch-back', { outcome: 'resume_failed', owner }],
  ])('ignores %s', async (_name, overrides) => {
    await ingestRestartBitLockerEvent(ctx, parseRestartBitLockerEvent({ ...event('1'), ...overrides }));
    expect(holdPatchRestartForFailedSuspend).not.toHaveBeenCalled();
  });

  // #13202 review: the hold runs in its OWN savepoint with the catch outside
  // it, so a failing hold (lock timeout, RLS, a constraint) cannot roll back
  // the event's receipt and audit row and make the agent resend forever.
  it('runs the hold in its own savepoint, nested inside the event\'s', async () => {
    await withDbTransaction(() => ingestRestartBitLockerEvent(ctx, parseRestartBitLockerEvent({ ...event('1'), outcome: 'failed', owner })));
    expect(state.calls).toContain('hold@2');
  });

  it('a failing hold keeps the receipt and the audit row, and the event is still acknowledged', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(holdPatchRestartForFailedSuspend).mockRejectedValueOnce(new Error('lock timeout'));
    const failed = { ...event('1'), outcome: 'failed', owner };
    await expect(recordRestartBitLockerEvents(access, ctx, [failed])).resolves.toEqual([failed.id]);
    expect(state.calls).toContain('audit-insert');
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(markRequestAuditWritten).toHaveBeenCalledTimes(1);
  });

  it('ignores a resent event (no new receipt)', async () => {
    state.duplicate = true;
    await ingestRestartBitLockerEvent(ctx, parseRestartBitLockerEvent({ ...event('1'), outcome: 'failed', owner }));
    expect(holdPatchRestartForFailedSuspend).not.toHaveBeenCalled();
  });
});
