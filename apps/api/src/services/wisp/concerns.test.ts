/**
 * Wisp W05a Task 3 — the concern service. Drizzle is mocked with queue-fed
 * chains (selects / inserts / updates / executes resolve from FIFO queues);
 * the memory broker, Sentry and `resolveGrantCeiling` are mocked;
 * `GrantInactiveError` / `CeilingViolationError` are the real W02 classes,
 * with only `inSystemContext` replaced by a pass-through recorder.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const h = vi.hoisted(() => ({
  calls: [] as string[],
  selectRows: [] as unknown[][],
  insertReturning: [] as Array<unknown[] | Error>,
  updateReturning: [] as Array<unknown[] | Error>,
  executeRows: [] as unknown[][],
  inserts: [] as Array<{ values: Record<string, unknown>; conflict: 'nothing' | 'update'; opts: Record<string, unknown> }>,
  updates: [] as Array<{ set: Record<string, unknown>; where: unknown }>,
  executes: [] as unknown[],
  selectWheres: [] as unknown[],
  selectJoins: [] as unknown[],
  rememberForGrant: vi.fn(),
  resolveGrantCeiling: vi.fn(),
  captureException: vi.fn(),
  notifyNudgeResolved: vi.fn(),
}));

vi.mock('../../db', () => {
  const select = vi.fn((..._args: unknown[]) => {
    h.calls.push('select');
    const chain: Record<string, unknown> = {};
    for (const m of ['from', 'innerJoin', 'orderBy', 'limit']) chain[m] = () => chain;
    chain.leftJoin = (_table: unknown, on: unknown) => { h.selectJoins.push(on); return chain; };
    chain.where = (w: unknown) => { h.selectWheres.push(w); return chain; };
    chain.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
      Promise.resolve(h.selectRows.shift() ?? []).then(res, rej);
    return chain;
  });
  const insert = vi.fn(() => ({
    values: (values: Record<string, unknown>) => {
      const run = (conflict: 'nothing' | 'update', opts: Record<string, unknown>) => {
        h.calls.push(`insert:${conflict}`);
        h.inserts.push({ values, conflict, opts });
        const next = async () => {
          const r = h.insertReturning.shift() ?? [];
          if (r instanceof Error) throw r;
          return r;
        };
        return {
          returning: next,
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => next().then(res, rej),
        };
      };
      return {
        onConflictDoNothing: (opts: Record<string, unknown> = {}) => run('nothing', opts),
        onConflictDoUpdate: (opts: Record<string, unknown> = {}) => run('update', opts),
      };
    },
  }));
  const update = vi.fn(() => ({
    set: (set: Record<string, unknown>) => ({
      where: (where: unknown) => {
        h.calls.push('update');
        h.updates.push({ set, where });
        return Object.assign(Promise.resolve(undefined), {
          returning: async () => {
            const r = h.updateReturning.shift() ?? [];
            if (r instanceof Error) throw r;
            return r;
          },
        });
      },
    }),
  }));
  const execute = vi.fn(async (q: unknown) => { h.calls.push('execute'); h.executes.push(q); return h.executeRows.shift() ?? []; });
  // DISTINCT ON reads resolve from the same queue as plain selects.
  const selectDistinctOn = vi.fn((..._args: unknown[]) => select());
  return {
    db: { select, selectDistinctOn, insert, update, execute },
    withDbTransaction: vi.fn((fn: () => Promise<unknown>) => fn()),
    getCurrentDbAccessContext: vi.fn(() => undefined),
    runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
    withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
  };
});

vi.mock('./grantAuthority', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./grantAuthority')>();
  return {
    ...actual,
    inSystemContext: vi.fn((fn: () => Promise<unknown>) => { h.calls.push('system'); return fn(); }),
    resolveGrantCeiling: h.resolveGrantCeiling,
  };
});
vi.mock('./memoryBroker', () => ({ rememberForGrant: h.rememberForGrant }));
vi.mock('../sentry', () => ({ captureException: h.captureException }));
vi.mock('./nudgeResolved', () => ({ notifyNudgeResolved: h.notifyNudgeResolved }));

import { deriveConcernProposalState } from '@breeze/shared';
import { actionIntentStatusEnum } from '../../db/schema/actionIntents';
import { getCurrentDbAccessContext, runOutsideDbContext } from '../../db';
import { CeilingViolationError, GrantInactiveError, type GrantCeiling } from './grantAuthority';
import {
  ConcernNotFoundError,
  ConcernSubjectHeldError,
  isDigestOnly,
  isLiveConcernRaisedByGrant,
  listConcernsForCeiling,
  nextBackoff,
  recordNudge,
  resolveConcern,
  resolveConcernBySignature,
  resolveConcernsForAlert,
  storedIntentOpKey,
  upsertConcern,
} from './concerns';
import { canonicalPolicyKey } from '../actionIntents/canonicalPolicyKey';

const P1 = '11111111-1111-4111-8111-111111111111';
const O1 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const O2 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const C1 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const G1 = '99999999-9999-4999-8999-999999999999';
const R1 = '88888888-8888-4888-8888-888888888888';
const S1 = '77777777-7777-4777-8777-777777777777';
const I1 = '55555555-5555-4555-8555-555555555555';
const U1 = '44444444-4444-4444-8444-444444444444';
const D1 = '6eae0f70-1111-4111-8111-111111111111';
const AT = new Date('2026-10-24T10:00:00Z');
const CHANGED = new Date('2026-10-24T11:00:00Z');

/** An `action_intents` row as `selectWithRecipient`'s proposal read returns it. */
const intentRow = (over: Record<string, unknown> = {}) => ({
  id: I1, orgId: O1, status: 'pending_approval', errorCode: null, decidedVia: null, decidedByUserId: null,
  actionName: 'manage_services', targetSummary: 'KIOSK-01', statusChangedAt: CHANGED, createdAt: AT,
  wispVerification: null, wispOpKey: null, ...over,
});
/** W03b (D11): the label read's rows for `intentId`: one person's request, live (pending, unexpired) unless said otherwise. */
const requestRows = (intentId: string, live = true, actionLabel = 'Restart the print spooler on KIOSK-01') => [{ intentId, actionLabel, live }];
/** The stored arguments, read only for a shown intent with no approval label (#12978). */
const SPOOLER_ARGS = { deviceId: D1, action: 'restart', serviceName: 'Spooler' };

const ceiling = (over: Partial<GrantCeiling> = {}): GrantCeiling => ({
  assessmentAutonomy: { pinned: null, live: 'ask' },
  grantId: G1, revisionId: R1, partnerId: P1, grantorUserId: 'u', scopeOrgId: null, partnerWide: false,
  orgIds: new Set([O1]), siteIds: null, permissionKeys: new Set(), toolAllowlist: null,
  deniedTools: new Set(), orgTerms: new Map(), status: 'active', ...over,
});

const baseInput = {
  partnerId: P1, orgId: O1, subject: { kind: 'ticket' as const, id: S1 },
  summary: '  Ticket waiting 3 days  ', severity: 'medium' as const, evidence: { waitingDays: 3 },
};

const resolvedRow = { id: C1, orgId: O1, subjectKind: 'ticket', subjectId: S1, summary: 'waiting', severity: 'medium' };

beforeEach(() => {
  h.calls.length = 0;
  h.selectRows.length = 0;
  h.insertReturning.length = 0;
  h.updateReturning.length = 0;
  h.executeRows.length = 0;
  h.inserts.length = 0;
  h.updates.length = 0;
  h.executes.length = 0;
  h.selectWheres.length = 0;
  h.selectJoins.length = 0;
  h.rememberForGrant.mockReset().mockResolvedValue({ id: 'block' });
  h.resolveGrantCeiling.mockReset().mockResolvedValue(ceiling());
  h.captureException.mockReset();
  h.notifyNudgeResolved.mockReset().mockResolvedValue(undefined);
});

describe('nextBackoff', () => {
  it.each([[0, 30], [1, 60], [2, 120], [3, 1440], [9, 1440]])('nudgeCount %i → %i minutes', (n, minutes) => {
    expect(nextBackoff(n)).toBe(minutes);
  });
});

describe('isDigestOnly', () => {
  const t0 = new Date('2026-10-24T10:00:00Z');
  const t1 = new Date('2026-10-24T11:00:00Z');
  it('false after one unanswered nudge, true after two', () => {
    expect(isDigestOnly({ nudgeCount: 1, answeredAt: null, lastNudgedAt: t0 })).toBe(false);
    expect(isDigestOnly({ nudgeCount: 2, answeredAt: null, lastNudgedAt: t1 })).toBe(true);
  });
  it('false when answered after the last nudge', () => {
    expect(isDigestOnly({ nudgeCount: 2, answeredAt: t1, lastNudgedAt: t0 })).toBe(false);
    expect(isDigestOnly({ nudgeCount: 2, answeredAt: t0, lastNudgedAt: t1 })).toBe(true);
  });
});

describe('upsertConcern', () => {
  it('returns created:true on insert and created:false with the existing id when the live row exists', async () => {
    h.insertReturning.push([{ id: C1 }]);
    await expect(upsertConcern(baseInput)).resolves.toEqual({ id: C1, created: true });
    expect(h.inserts[0]!.values.summary).toBe('Ticket waiting 3 days');
    expect(h.inserts[0]!.conflict).toBe('nothing');

    h.insertReturning.push([]);
    h.selectRows.push([{ id: 'existing' }]);
    await expect(upsertConcern(baseInput)).resolves.toEqual({ id: 'existing', created: false });
  });

  it('never writes status (no update) on the created:false path', async () => {
    h.insertReturning.push([]);
    h.selectRows.push([{ id: 'existing' }]);
    await upsertConcern({ ...baseInput, signature: 'sig' });
    expect(h.calls).not.toContain('update');
    expect(h.updates).toEqual([]);
  });

  // #10386: a signature-keyed insert that collides on the SUBJECT index with a
  // different concern is not "the same concern" — returning that row's id let
  // the readiness note overwrite a model-raised HIGH concern.
  it('a signature insert blocked by a different live concern on the subject throws ConcernSubjectHeldError', async () => {
    const err = Object.assign(new Error('duplicate key'), { code: '23505', constraint_name: 'wisp_concerns_live_subject_uq' });
    h.insertReturning.push(err);
    h.selectRows.push([]); // no live row by signature
    h.selectRows.push([{ id: 'by-subject' }]);
    const thrown = await upsertConcern({ ...baseInput, signature: 'readiness:x' }).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(ConcernSubjectHeldError);
    expect(thrown).toMatchObject({ code: 'concern_subject_held', heldByConcernId: 'by-subject', signature: 'readiness:x' });
    expect(h.updates).toEqual([]);
  });

  it('a subject-index violation whose signature row turned up meanwhile is that row (created:false)', async () => {
    const err = Object.assign(new Error('duplicate key'), { code: '23505', constraint_name: 'wisp_concerns_live_subject_uq' });
    h.insertReturning.push(err);
    h.selectRows.push([{ id: 'by-signature' }]);
    await expect(upsertConcern({ ...baseInput, signature: 'readiness:x' })).resolves.toEqual({ id: 'by-signature', created: false });
  });

  it('a subject-index violation whose holder vanished before the read retries the insert', async () => {
    const err = Object.assign(new Error('duplicate key'), { code: '23505', constraint_name: 'wisp_concerns_live_subject_uq' });
    h.insertReturning.push(err, [{ id: C1 }]);
    h.selectRows.push([], []); // neither by signature nor by subject
    await expect(upsertConcern({ ...baseInput, signature: 'readiness:x' })).resolves.toEqual({ id: C1, created: true });
    expect(h.inserts).toHaveLength(2);
  });

  it('a non-unique error escapes', async () => {
    h.insertReturning.push(Object.assign(new Error('boom'), { code: '23503' }));
    await expect(upsertConcern(baseInput)).rejects.toThrow('boom');
  });
});

describe('resolveConcern', () => {
  it('calls rememberForGrant with blockType concern_outcome and the org owner when grantId is present', async () => {
    h.updateReturning.push([resolvedRow]);
    h.selectRows.push([{ currentRevisionId: R1 }]);
    await resolveConcern(C1, { grantId: G1, userId: 'u1' }, 'customer replied');
    expect(h.resolveGrantCeiling).toHaveBeenCalledWith(G1, R1);
    expect(h.rememberForGrant).toHaveBeenCalledTimes(1);
    const [, block] = h.rememberForGrant.mock.calls[0]!;
    expect(block).toMatchObject({
      owner: { kind: 'org', orgId: O1 },
      blockType: 'concern_outcome',
      subjectKey: `concern:ticket:${S1}`,
      content: { summary: 'waiting', outcome: 'customer replied', severity: 'medium', resolvedBy: 'wisp' },
      confidence: 'medium',
    });
    expect(h.updates[0]!.set).toMatchObject({ status: 'resolved', outcome: 'customer replied', resolvedByUserId: 'u1' });
  });

  it('uses the partner owner for a partner-level concern', async () => {
    h.updateReturning.push([{ ...resolvedRow, orgId: null, subjectKind: 'incident' }]);
    h.selectRows.push([{ currentRevisionId: R1 }]);
    await resolveConcern(C1, { grantId: G1 }, 'auto_closed');
    expect(h.rememberForGrant.mock.calls[0]![1]).toMatchObject({ owner: { kind: 'partner' } });
  });

  it('writes no memory block when only userId is given', async () => {
    h.updateReturning.push([resolvedRow]);
    await resolveConcern(C1, { userId: 'u1' }, 'fixed');
    expect(h.rememberForGrant).not.toHaveBeenCalled();
    expect(h.resolveGrantCeiling).not.toHaveBeenCalled();
  });

  it('is a no-op (no memory write) when the concern is not live', async () => {
    h.updateReturning.push([]);
    await resolveConcern(C1, { grantId: G1 }, 'fixed');
    expect(h.rememberForGrant).not.toHaveBeenCalled();
  });

  it('a GrantInactiveError from the ceiling does not throw out of resolveConcern', async () => {
    h.updateReturning.push([resolvedRow]);
    h.selectRows.push([{ currentRevisionId: R1 }]);
    h.resolveGrantCeiling.mockRejectedValueOnce(new GrantInactiveError(G1, 'paused'));
    await expect(resolveConcern(C1, { grantId: G1 }, 'fixed')).resolves.toEqual({ resolved: true, remembered: false });
    expect(h.rememberForGrant).not.toHaveBeenCalled();
    expect(h.captureException).not.toHaveBeenCalled();
  });

  it('a CeilingViolationError from the broker is skipped; any other error is captured, never thrown', async () => {
    h.updateReturning.push([resolvedRow]);
    h.selectRows.push([{ currentRevisionId: R1 }]);
    h.rememberForGrant.mockRejectedValueOnce(new CeilingViolationError('org', 'out'));
    await expect(resolveConcern(C1, { grantId: G1 }, 'fixed')).resolves.toEqual({ resolved: true, remembered: false });
    expect(h.captureException).not.toHaveBeenCalled();

    h.updateReturning.push([resolvedRow]);
    h.selectRows.push([{ currentRevisionId: R1 }]);
    h.rememberForGrant.mockRejectedValueOnce(new Error('db down'));
    await expect(resolveConcern(C1, { grantId: G1 }, 'fixed')).resolves.toEqual({ resolved: true, remembered: false });
    expect(h.captureException).toHaveBeenCalledTimes(1);
  });
});

// #11427: a concern Wisp nudged about that closes by any path (assessment,
// alert, person, reaper) tells the person, once, that no action is needed —
// when the resolution is committed.
describe('resolveConcern → resolved-nudge follow-up (#11427)', () => {
  it('a real transition hands the concern to the follow-up once, outside any DB context', async () => {
    h.updateReturning.push([resolvedRow]);
    await expect(resolveConcern(C1, { userId: 'u1' }, 'fixed')).resolves.toEqual({ resolved: true, remembered: false });
    expect(h.notifyNudgeResolved).toHaveBeenCalledTimes(1);
    expect(h.notifyNudgeResolved).toHaveBeenCalledWith(C1);
    expect(vi.mocked(runOutsideDbContext)).toHaveBeenCalled();
  });

  it("inside a caller's system transaction (resolution not committed) it is skipped with a trace; the resolve stands", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(getCurrentDbAccessContext).mockReturnValue({ scope: 'system' } as never);
    try {
      h.updateReturning.push([resolvedRow]);
      await expect(resolveConcern(C1, {}, 'superseded_no_effective_agent')).resolves.toEqual({ resolved: true, remembered: false });
      expect(h.notifyNudgeResolved).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('no resolved-nudge follow-up'), { concernId: C1 });
    } finally {
      vi.mocked(getCurrentDbAccessContext).mockReturnValue(undefined);
      warn.mockRestore();
    }
  });

  it('runs on the grant path too (after the memory write)', async () => {
    h.updateReturning.push([resolvedRow]);
    h.selectRows.push([{ currentRevisionId: R1 }]);
    await expect(resolveConcern(C1, { grantId: G1 }, 'customer replied')).resolves.toEqual({ resolved: true, remembered: true });
    expect(h.notifyNudgeResolved).toHaveBeenCalledWith(C1);
  });

  it('a second resolve of the same concern (already closed) sends no follow-up', async () => {
    h.updateReturning.push([resolvedRow]);
    await resolveConcern(C1, {}, 'fixed');
    h.updateReturning.push([]);
    await expect(resolveConcern(C1, {}, 'fixed')).resolves.toEqual({ resolved: false, remembered: false });
    expect(h.notifyNudgeResolved).toHaveBeenCalledTimes(1);
  });

  it('a failing follow-up never fails the resolve: it is captured and the result stands', async () => {
    h.updateReturning.push([resolvedRow]);
    h.notifyNudgeResolved.mockRejectedValueOnce(new Error('notify down'));
    await expect(resolveConcern(C1, {}, 'fixed')).resolves.toEqual({ resolved: true, remembered: false });
    expect(h.captureException).toHaveBeenCalledTimes(1);
    expect(h.captureException.mock.calls[0]![2]).toMatchObject({ concernId: C1, op: 'wisp.concerns.resolve.nudgeResolved' });
  });
});

describe('resolveConcernsForAlert (#11427)', () => {
  const ALERT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const C2 = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const render = (w: unknown) => new PgDialect().sqlToQuery(w as SQL);

  it("resolves every live concern of the alert's org whose evidence names the alert (alertId or rebootAlertId), outcome alert_resolved", async () => {
    h.selectRows.push([{ id: C1 }, { id: C2 }]);
    h.updateReturning.push([resolvedRow], [{ ...resolvedRow, id: C2 }]);
    await expect(resolveConcernsForAlert(ALERT, O1)).resolves.toEqual({ resolved: 2 });
    expect(h.updates.map((u) => u.set)).toEqual([
      expect.objectContaining({ status: 'resolved', outcome: 'alert_resolved', resolvedByUserId: null }),
      expect.objectContaining({ status: 'resolved', outcome: 'alert_resolved', resolvedByUserId: null }),
    ]);
    // No grant: nothing is remembered as Wisp-authored memory.
    expect(h.rememberForGrant).not.toHaveBeenCalled();
    expect(h.notifyNudgeResolved).toHaveBeenCalledTimes(2);
  });

  it("is scoped to the alert's org and live statuses, and matches both evidence keys", async () => {
    h.selectRows.push([]);
    await resolveConcernsForAlert(ALERT, O1);
    expect(h.calls).toEqual(['system', 'select']);
    const { sql: text, params } = render(h.selectWheres[0]);
    expect(text).toContain('"wisp_concerns"."org_id" = $');
    expect(text).toContain('"wisp_concerns"."status" in');
    expect(text).toContain(`->>'alertId'`);
    expect(text).toContain(`->>'rebootAlertId'`);
    expect(params).toEqual(expect.arrayContaining([O1, 'open', 'snoozed', ALERT]));
    // Another org's id is never part of the query.
    expect(params).not.toContain(O2);
  });

  it('nothing matching → no write; a concern closed meanwhile is not counted (idempotent)', async () => {
    h.selectRows.push([]);
    await expect(resolveConcernsForAlert(ALERT, O1)).resolves.toEqual({ resolved: 0 });
    expect(h.updates).toHaveLength(0);

    h.selectRows.push([{ id: C1 }]);
    h.updateReturning.push([]);
    await expect(resolveConcernsForAlert(ALERT, O1)).resolves.toEqual({ resolved: 0 });
    expect(h.notifyNudgeResolved).not.toHaveBeenCalled();
  });

  it('one concern that fails to resolve is reported and never stops the rest', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.selectRows.push([{ id: C1 }, { id: C2 }]);
    h.updateReturning.push(new Error('deadlock'), [{ ...resolvedRow, id: C2 }]);
    await expect(resolveConcernsForAlert(ALERT, O1)).resolves.toEqual({ resolved: 1 });
    expect(h.captureException).toHaveBeenCalledTimes(1);
    expect(h.captureException.mock.calls[0]![2]).toMatchObject({ concernId: C1, alertId: ALERT, op: 'wisp.concerns.resolveForAlert' });
    expect(h.notifyNudgeResolved).toHaveBeenCalledWith(C2);
    err.mockRestore();
  });

  it('a non-uuid alert or org id queries nothing', async () => {
    await expect(resolveConcernsForAlert('not-a-uuid', O1)).resolves.toEqual({ resolved: 0 });
    await expect(resolveConcernsForAlert(ALERT, 'nope')).resolves.toEqual({ resolved: 0 });
    expect(h.calls).toEqual([]);
  });
});

describe('resolveConcernBySignature (#10143)', () => {
  it('resolves the live concern holding the signature, without a memory write', async () => {
    h.selectRows.push([{ id: C1 }]);
    h.updateReturning.push([resolvedRow]);
    await expect(resolveConcernBySignature('p1', 'sig-1', 'ai_agent_configured')).resolves.toEqual({ resolved: true });
    expect(h.updates[0]!.set).toMatchObject({ status: 'resolved', outcome: 'ai_agent_configured' });
    expect(h.rememberForGrant).not.toHaveBeenCalled();
  });

  it('is a no-op when nothing live holds the signature', async () => {
    h.selectRows.push([]);
    await expect(resolveConcernBySignature('p1', 'sig-1', 'x')).resolves.toEqual({ resolved: false });
    expect(h.updates).toHaveLength(0);
  });
});

describe('listConcernsForCeiling', () => {
  it('returns [] without querying for an orgId outside the ceiling', async () => {
    await expect(listConcernsForCeiling(ceiling(), { orgId: O2 })).resolves.toEqual([]);
    expect(h.calls).not.toContain('select');
  });

  it('returns [] without querying for an empty, non-partner-wide ceiling', async () => {
    await expect(listConcernsForCeiling(ceiling({ orgIds: new Set() }))).resolves.toEqual([]);
    expect(h.calls).not.toContain('select');
  });

  it('maps rows to the Concern DTO with recipient state and approvalIntentId', async () => {
    const at = new Date('2026-10-24T10:00:00Z');
    h.selectRows.push([
      {
        c: {
          id: C1, partnerId: P1, orgId: O1, subjectKind: 'ticket', subjectId: S1, summary: 's', severity: 'high',
          status: 'open', evidence: { approvalIntentId: I1 }, outcome: null, signature: null,
          childConcernIds: [], createdAt: at, updatedAt: at, resolvedAt: null,
        },
        r: {
          nudgeCount: 2, lastNudgedAt: at, nextEligibleNudgeAt: at, snoozedUntil: null, dismissedAt: null,
          answeredAt: null, feedback: null,
        },
      },
      {
        c: {
          id: 'c2', partnerId: P1, orgId: O1, subjectKind: 'device', subjectId: S1, summary: 's', severity: 'low',
          status: 'open', evidence: { approvalIntentId: 7 }, outcome: null, signature: null,
          childConcernIds: [], createdAt: at, updatedAt: at, resolvedAt: null,
        },
        r: null,
      },
    ]);
    h.selectRows.push([intentRow({ status: 'pending_approval' })]);
    h.selectRows.push(requestRows(I1));
    const out = await listConcernsForCeiling(ceiling());
    expect(out[0]).toMatchObject({
      id: C1, subject: { kind: 'ticket', id: S1 }, approvalIntentId: I1, createdAt: at.toISOString(),
      recipient: { nudgeCount: 2, digestOnly: true, lastNudgedAt: at.toISOString() },
    });
    expect(out[1]!.approvalIntentId).toBeNull();
    expect(out[1]!.proposal).toBeNull();
    expect(out[1]).not.toHaveProperty('recipient');
  });
});

// #12945 (wave map C8): a concern reads its linked proposal's state, and the
// approval link is set only while that intent waits for a person.
describe('listConcernsForCeiling — the linked proposal', () => {
  const render = (w: unknown) => new PgDialect().sqlToQuery(w as SQL);
  const concernRow = (evidence: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
    c: {
      id: C1, partnerId: P1, orgId: O1, subjectKind: 'device', subjectId: S1, summary: 's', severity: 'medium',
      status: 'open', evidence, outcome: null, signature: null,
      childConcernIds: [], createdAt: AT, updatedAt: AT, resolvedAt: null, ...over,
    },
    r: null,
  });

  it.each([
    ['pending_approval', null, 'awaiting_approval', true],
    ['rejected', null, 'declined', false],
    ['expired', null, 'expired', false],
    ['approved', null, 'accepted', false],
    ['completed', null, 'done', false],
    ['cancelled', 'wisp_record_only', 'would_do', false],
    ['cancelled', 'wisp_refused:target_not_in_org', 'refused', false],
    ['executing', null, 'accepted', false],
    ['failed', null, 'failed', false],
    ['cancelled', null, 'withdrawn', false],
    ['cancelled', 'no_eligible_approvers', 'withdrawn', false],
  ] as const)('a %s intent (error %s) → state %s; approval link only while pending (%s)', async (status, errorCode, state, linked) => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 })]);
    h.selectRows.push([intentRow({ status, errorCode })]);
    // A live request in every case: only a pending intent is linked.
    h.selectRows.push(requestRows(I1));
    const [c] = await listConcernsForCeiling(ceiling());
    expect(c!.proposal?.state).toBe(state);
    expect(c!.approvalIntentId).toBe(linked ? I1 : null);
    // The stored evidence keeps the raw link in every state.
    expect(c!.evidence.approvalIntentId).toBe(I1);
  });

  it('fills every proposal field from the intent row', async () => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 })]);
    h.selectRows.push([intentRow({ status: 'cancelled', errorCode: 'wisp_refused:target_not_in_org' })]);
    h.selectRows.push([]); // no approval label
    h.selectRows.push([{ id: I1, arguments: SPOOLER_ARGS }]);
    const [c] = await listConcernsForCeiling(ceiling());
    expect(c!.proposal).toEqual({
      intentId: I1, state: 'refused', actionName: 'manage_services', targetSummary: 'KIOSK-01',
      actionLabel: 'Manage services: restart Spooler',
      decidedBy: null, refusal: 'target_not_in_org', at: CHANGED.toISOString(),
      verification: null, notRun: null, attempt: null,
    });
  });

  it.each([
    ['policy', null, 'policy'],
    // The other automated lanes: no person decided (decided_by_user_id null).
    ['ticket_autonomy', null, 'policy'],
    ['script_reviewer', null, 'policy'],
    [null, U1, 'person'],
    ['person', U1, 'person'],
    // A person's decision channel still reads as a person after that user is
    // deleted (decided_by_user_id is ON DELETE SET NULL).
    ['session_tap', null, 'person'],
    ['webauthn_platform', null, 'person'],
    ['mobile_hw_key', null, 'person'],
    ['plan_approval', null, 'person'],
    ['a_future_channel', null, 'person'],
    [null, null, null],
  ] as const)('decided_via %s, decided_by_user_id %s → decidedBy %s', async (decidedVia, decidedByUserId, decidedBy) => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 })]);
    h.selectRows.push([intentRow({ status: 'approved', decidedVia, decidedByUserId })]);
    const [c] = await listConcernsForCeiling(ceiling());
    expect(c!.proposal?.decidedBy).toBe(decidedBy);
    expect(c!.proposal?.refusal).toBeNull();
  });

  it('at falls back to created_at when status_changed_at is null', async () => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 })]);
    h.selectRows.push([intentRow({ statusChangedAt: null })]);
    const [c] = await listConcernsForCeiling(ceiling());
    expect(c!.proposal?.at).toBe(AT.toISOString());
  });

  it('an intent in another org is never shown', async () => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 })]);
    h.selectRows.push([intentRow({ orgId: O2, status: 'pending_approval' })]);
    const [c] = await listConcernsForCeiling(ceiling());
    expect(c!.proposal).toBeNull();
    expect(c!.approvalIntentId).toBeNull();
  });

  it('a partner-level concern never matches an intent (an intent always has an org)', async () => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 }, { orgId: null })]);
    h.selectRows.push([intentRow({ status: 'pending_approval' })]);
    const [c] = await listConcernsForCeiling(ceiling({ partnerWide: true }));
    expect(c!.proposal).toBeNull();
    expect(c!.approvalIntentId).toBeNull();
  });

  it('a missing intent gives no proposal and no approval link', async () => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 })]);
    h.selectRows.push([]);
    const [c] = await listConcernsForCeiling(ceiling());
    expect(c!.proposal).toBeNull();
    expect(c!.approvalIntentId).toBeNull();
  });

  it.each([
    ['not-a-uuid'],
    ['ABCDEF12-3456-4789-8abc-def012345678'],
    [`${I1} `],
  ])('a malformed evidence id (%s) is ignored without an intent query', async (raw) => {
    h.selectRows.push([concernRow({ approvalIntentId: raw })]);
    const [c] = await listConcernsForCeiling(ceiling());
    expect(c!.proposal).toBeNull();
    expect(c!.approvalIntentId).toBeNull();
    expect(h.calls).toEqual(['system', 'select']);
  });

  it('a pending intent nobody can review any more (deadline passed or no live request, database time) offers no approval link', async () => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 })]);
    h.selectRows.push([intentRow({ status: 'pending_approval' })]);
    h.selectRows.push(requestRows(I1, false));
    const [c] = await listConcernsForCeiling(ceiling());
    expect(c!.approvalIntentId).toBeNull();
  });

  it('reads every linked intent in ONE query inside the same system context', async () => {
    const I2 = '66666666-6666-4666-8666-666666666666';
    h.selectRows.push([concernRow({ approvalIntentId: I1 }), concernRow({ approvalIntentId: I2 }, { id: 'c2' })]);
    h.selectRows.push([intentRow({ status: 'pending_approval' }), intentRow({ id: I2, status: 'rejected' })]);
    h.selectRows.push(requestRows(I1));
    const out = await listConcernsForCeiling(ceiling());
    // Then the approval labels of the shown intents (with whether a request
    // is live), and the arguments of those with none (#12978).
    expect(h.calls).toEqual(['system', 'select', 'select', 'select', 'select']);
    const { sql: text, params } = render(h.selectWheres[1]);
    expect(text).toContain('"action_intents"."id" in');
    expect(params).toEqual(expect.arrayContaining([I1, I2]));
    expect(out.map((c) => c.approvalIntentId)).toEqual([I1, null]);
    expect(out.map((c) => c.proposal?.state)).toEqual(['awaiting_approval', 'declined']);
  });
});

// #12978 (wave map C8): the card describes the proposal in a person's words,
// with the label the approvals page shows (the approval request's own label)
// and otherwise the label buildActionLabel gives the stored intent.
describe('listConcernsForCeiling — the proposal\'s action label (#12978)', () => {
  const render = (w: unknown) => new PgDialect().sqlToQuery(w as SQL);
  const concernRow = (evidence: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
    c: {
      id: C1, partnerId: P1, orgId: O1, subjectKind: 'device', subjectId: S1, summary: 's', severity: 'medium',
      status: 'open', evidence, outcome: null, signature: null,
      childConcernIds: [], createdAt: AT, updatedAt: AT, resolvedAt: null, ...over,
    },
    r: null,
  });

  it('a proposal with an approval request shows that request\'s label, never the audit signature', async () => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 })]);
    h.selectRows.push([intentRow({ status: 'pending_approval', targetSummary: `manage_services(deviceId=${D1}, action=restart, serviceName=Spooler)` })]);
    h.selectRows.push([{ intentId: I1, actionLabel: 'Restart service "Spooler" on KIOSK-01' }]);
    const [c] = await listConcernsForCeiling(ceiling());
    expect(c!.proposal?.actionLabel).toBe('Restart service "Spooler" on KIOSK-01');
    // The audit signature stays on the wire for other readers.
    expect(c!.proposal?.targetSummary).toBe(`manage_services(deviceId=${D1}, action=restart, serviceName=Spooler)`);
    // The label read is pinned to the shown intent.
    const { sql: text, params } = render(h.selectWheres[2]);
    expect(text).toContain('"approval_requests"."intent_id" in');
    expect(params).toEqual([I1]);
    // A labelled intent's arguments are never read.
    expect(h.calls).toEqual(['system', 'select', 'select', 'select']);
  });

  it.each([
    ['cancelled', 'wisp_record_only', { deviceId: D1, action: 'restart', serviceName: 'Spooler' }, 'Manage services: restart Spooler'],
    // A refused row keeps only `{ action }` (closedProposal.ts).
    ['cancelled', 'wisp_refused:unknown_arguments', { action: 'restart' }, 'Manage services: restart'],
    ['cancelled', 'wisp_refused:target_unresolved', {}, 'Manage services'],
  ] as const)('a %s (%s) proposal with no approval request is described by buildActionLabel', async (status, errorCode, args, label) => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 })]);
    h.selectRows.push([intentRow({ status, errorCode, targetSummary: 'Target not resolved' })]);
    h.selectRows.push([]);
    h.selectRows.push([{ id: I1, arguments: args }]);
    const [c] = await listConcernsForCeiling(ceiling());
    expect(c!.proposal?.actionLabel).toBe(label);
    expect(c!.proposal?.actionLabel).not.toContain('Target not resolved');
  });

  it('an unrecognised tool gets the approvals page\'s fallback, never its raw arguments', async () => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 })]);
    h.selectRows.push([intentRow({ status: 'cancelled', errorCode: 'wisp_record_only', actionName: 'some_future_tool' })]);
    h.selectRows.push([]);
    h.selectRows.push([{ id: I1, arguments: { token: 'hunter2', deviceId: D1, payload: { secret: 's3cr3t' } } }]);
    const [c] = await listConcernsForCeiling(ceiling());
    expect(c!.proposal?.actionLabel).toBe('Some future tool');
  });

  it('arguments that are not an object read as none', async () => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 })]);
    h.selectRows.push([intentRow({ status: 'cancelled', errorCode: 'wisp_record_only' })]);
    h.selectRows.push([]);
    h.selectRows.push([{ id: I1, arguments: ['restart'] }]);
    const [c] = await listConcernsForCeiling(ceiling());
    expect(c!.proposal?.actionLabel).toBe('Manage services');
  });

  it('reads labels and arguments only for the shown intents when some linked intents are in another org', async () => {
    const I2 = '66666666-6666-4666-8666-666666666666';
    h.selectRows.push([concernRow({ approvalIntentId: I1 }), concernRow({ approvalIntentId: I2 }, { id: 'c2' })]);
    h.selectRows.push([intentRow({ status: 'cancelled', errorCode: 'wisp_record_only' }), intentRow({ id: I2, orgId: O2 })]);
    h.selectRows.push([]);
    h.selectRows.push([{ id: I1, arguments: SPOOLER_ARGS }]);
    const out = await listConcernsForCeiling(ceiling());
    expect(render(h.selectWheres[2]).params).toEqual([I1]);
    expect(render(h.selectWheres[3]).params).toEqual([I1]);
    expect(out.map((c) => c.proposal?.actionLabel ?? null)).toEqual(['Manage services: restart Spooler', null]);
  });

  it('two concerns linked to one intent both carry its label, read once', async () => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 }), concernRow({ approvalIntentId: I1 }, { id: 'c2' })]);
    h.selectRows.push([intentRow({ status: 'approved' })]);
    h.selectRows.push([{ intentId: I1, actionLabel: 'Restart service "Spooler" on KIOSK-01' }]);
    const out = await listConcernsForCeiling(ceiling());
    expect(render(h.selectWheres[2]).params).toEqual([I1]);
    expect(out.map((c) => c.proposal?.actionLabel)).toEqual(['Restart service "Spooler" on KIOSK-01', 'Restart service "Spooler" on KIOSK-01']);
  });

  it('never reads the approval label of an intent in another org', async () => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 })]);
    h.selectRows.push([intentRow({ orgId: O2, status: 'pending_approval' })]);
    const [c] = await listConcernsForCeiling(ceiling());
    expect(c!.proposal).toBeNull();
    // No label read at all: the only linked intent is not shown.
    expect(h.calls).toEqual(['system', 'select', 'select']);
  });
});

// W02 (wave map C8): a done card says whether the fix held; a card whose
// approved restart was refused at release says why it was not run. Both are
// read beside the label, in one read per kind for every shown intent.
describe('listConcernsForCeiling — verification and the not-run reason (W02)', () => {
  const render = (w: unknown) => new PgDialect().sqlToQuery(w as SQL);
  const I2 = '66666666-6666-4666-8666-666666666666';
  const concernRow = (evidence: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
    c: {
      id: C1, partnerId: P1, orgId: O1, subjectKind: 'device', subjectId: S1, summary: 's', severity: 'medium',
      status: 'open', evidence, outcome: null, signature: null,
      childConcernIds: [], createdAt: AT, updatedAt: AT, resolvedAt: null, ...over,
    },
    r: null,
  });
  /** A completed, keyed Wisp restart. */
  const done = (over: Record<string, unknown> = {}) =>
    intentRow({ status: 'completed', wispOpKey: 'manage_services:restart', ...over });
  const label = (intentId = I1) => ({ intentId, actionLabel: 'Restart service "Spooler" on KIOSK-01', live: true });

  it.each(['held', 'did_not_hold', 'unknown'] as const)('a written verdict (%s) wins over a running watch', async (verdict) => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 })]);
    h.selectRows.push([done({ wispVerification: verdict, watchState: 'watching' })]);
    h.selectRows.push([label()]);
    const [c] = await listConcernsForCeiling(ceiling());
    expect(c!.proposal?.state).toBe('done');
    expect(c!.proposal?.verification).toBe(verdict);
    expect(c!.proposal?.notRun).toBeNull();
  });

  // W03a (A8, wave map C8 "W03a changes no card field"): a recorded proof is
  // credit evidence only. The same intent, with and without the proof columns
  // on its watch, reads as the same card, field for field.
  it.each([
    ['a held verdict', { wispVerification: 'held', watchState: 'held_qualified' }],
    ['no verdict yet, a held watch', { wispVerification: null, watchState: 'held_qualified' }],
    ['a verdict of unknown', { wispVerification: 'unknown', watchState: 'inconclusive' }],
  ] as const)('proof changes no card field (%s)', async (_label, over) => {
    const proof = {
      wispProofReservedAt: new Date('2026-10-24T12:00:00Z'),
      wispProofOwnershipEpoch: 3,
      wispProofCommandId: '77777777-7777-4777-8777-000000000001',
    };
    h.selectRows.push([concernRow({ approvalIntentId: I1 })]);
    h.selectRows.push([done(over)]);
    h.selectRows.push([label()]);
    const [without] = await listConcernsForCeiling(ceiling());

    h.selectRows.push([concernRow({ approvalIntentId: I1 })]);
    h.selectRows.push([done({ ...over, ...proof })]);
    h.selectRows.push([label()]);
    const [withProof] = await listConcernsForCeiling(ceiling());

    expect(withProof!.proposal).not.toBeNull();
    expect(withProof!.proposal).toEqual(without!.proposal);
    expect(withProof!.proposal!.verification).toBe(without!.proposal!.verification);
    expect(withProof).toEqual(without);
  });

  it('the card\'s intent read selects no proof column (A8)', async () => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 })]);
    h.selectRows.push([done({ wispVerification: 'held', watchState: 'held_qualified' })]);
    h.selectRows.push([label()]);
    const select = vi.mocked((await import('../../db')).db.select);
    select.mockClear();
    await listConcernsForCeiling(ceiling());
    const selected = select.mock.calls.flatMap(([fields]) => Object.keys((fields ?? {}) as Record<string, unknown>));
    expect(selected).toContain('watchState');
    expect(selected.filter((name) => /proof/i.test(name))).toEqual([]);
  });

  it('a verdict this build does not know reads as unknown, never held', async () => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 })]);
    h.selectRows.push([done({ wispVerification: 'probably_held', watchState: 'held_qualified' })]);
    h.selectRows.push([label()]);
    const [c] = await listConcernsForCeiling(ceiling());
    expect(c!.proposal?.verification).toBe('unknown');
  });

  it.each([
    ['pending', 'checking'],
    ['watching', 'checking'],
    // A watch that ended without a written verdict proves nothing.
    ['held_qualified', 'unknown'],
    ['recurred', 'unknown'],
    ['inconclusive', 'unknown'],
    ['cancelled', 'unknown'],
  ] as const)('with no verdict, a %s watch reads %s', async (state, verification) => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 })]);
    h.selectRows.push([done({ watchState: state })]);
    h.selectRows.push([label()]);
    const [c] = await listConcernsForCeiling(ceiling());
    expect(c!.proposal?.verification).toBe(verification);
  });

  it.each([
    ['manage_services:restart', 'unknown'],
    ['manage_services:stop', 'not_checked'],
  ] as const)('with no verdict and no watch, op %s reads %s', async (wispOpKey, verification) => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 })]);
    h.selectRows.push([done({ wispOpKey, watchState: null })]);
    h.selectRows.push([label()]);
    const [c] = await listConcernsForCeiling(ceiling());
    expect(c!.proposal?.verification).toBe(verification);
  });

  it.each([
    [{ deviceId: D1, action: 'restart', serviceName: 'Spooler' }, 'unknown'],
    [{ deviceId: D1, action: 'stop', serviceName: 'Spooler' }, 'not_checked'],
  ] as const)('a keyless legacy row reads its operation from its stored arguments (%o → %s)', async (args, verification) => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 })]);
    h.selectRows.push([done({ wispOpKey: null, watchState: null })]);
    h.selectRows.push([label()]);
    h.selectRows.push([{ id: I1, arguments: args }]);
    const [c] = await listConcernsForCeiling(ceiling());
    expect(c!.proposal?.verification).toBe(verification);
    // The label still comes from the approval request; the arguments are read
    // only for the operation key, and only for the shown intent.
    expect(c!.proposal?.actionLabel).toBe('Restart service "Spooler" on KIOSK-01');
    expect(render(h.selectWheres[3]).params).toEqual([I1]);
  });

  // storedIntentOpKey is canonicalPolicyKey over the same leaf resolver (an
  // import of canonicalPolicyKey here would close an import cycle).
  it.each([
    ['manage_services', { action: 'restart', serviceName: 'Spooler' }],
    ['manage_services', { action: 'stop' }],
    ['manage_services', {}],
    ['manage_services', { action: 42 }],
    ['execute_command', { commandType: 'run_script', action: 'restart' }],
    ['launch_specialist', { kind: 'network' }],
    ['m365.mailbox.disable', { mailbox: 'user@example.com' }],
  ] as const)('the legacy operation key of %s %o is canonicalPolicyKey\'s', (actionName, args) => {
    expect(storedIntentOpKey(actionName, args)).toBe(canonicalPolicyKey(actionName, { ...args }));
  });

  it('stored arguments that are not an object read as none for the operation key', () => {
    expect(storedIntentOpKey('manage_services', ['restart'])).toBe('manage_services');
    expect(storedIntentOpKey('manage_services', null)).toBe('manage_services');
  });

  it('a watch is joined only within the intent\'s org; no joined watch reads as none', async () => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 })]);
    // What the join returns when the only watch row belongs to another org.
    h.selectRows.push([done({ watchState: null })]);
    h.selectRows.push([label()]);
    const [c] = await listConcernsForCeiling(ceiling());
    // As if there were no watch: a watchable restart with none is unknown.
    expect(c!.proposal?.verification).toBe('unknown');
    const watchJoins = h.selectJoins.map((j) => render(j).sql).filter((on) => on.includes('ai_agent_fix_watches'));
    expect(watchJoins).toHaveLength(1);
    const on = watchJoins[0]!;
    expect(on).toContain('"ai_agent_fix_watches"."intent_id" = "action_intents"."id"');
    expect(on).toContain('"ai_agent_fix_watches"."org_id" = "action_intents"."org_id"');
  });

  it('reads every shown intent\'s watch in the SAME statement as the intent', async () => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 }), concernRow({ approvalIntentId: I2 }, { id: 'c2' })]);
    h.selectRows.push([done({ watchState: 'watching' }), done({ id: I2, watchState: 'inconclusive' })]);
    h.selectRows.push([label(), label(I2)]);
    const out = await listConcernsForCeiling(ceiling());
    expect(out.map((c) => c.proposal?.verification)).toEqual(['checking', 'unknown']);
    // The proposals and their watches come from ONE statement (one snapshot):
    // no separate watch read follows the label read.
    expect(h.calls).toEqual(['system', 'select', 'select', 'select']);
    expect(h.selectJoins.map((j) => render(j).sql).filter((on) => on.includes('ai_agent_fix_watches'))).toHaveLength(1);
  });

  it.each([
    ['pending_approval', null],
    ['approved', null],
    ['executing', null],
    ['failed', 'tool_returned_error'],
    ['failed', 'wisp_service_running'],
    ['rejected', null],
    ['expired', null],
    ['cancelled', 'wisp_record_only'],
  ] as const)('a %s intent (error %s) carries no verification, and no watch is read', async (status, errorCode) => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 })]);
    h.selectRows.push([intentRow({ status, errorCode, wispOpKey: 'manage_services:restart', wispVerification: 'held' })]);
    h.selectRows.push([label()]);
    const [c] = await listConcernsForCeiling(ceiling());
    expect(c!.proposal?.verification).toBeNull();
    expect(h.calls).toEqual(['system', 'select', 'select', 'select']);
  });

  it.each([
    ['wisp_service_running', 'service_running'],
    ['wisp_service_unconfirmed', 'unconfirmed'],
  ] as const)('a failed intent with %s is not_run with the reason %s', async (errorCode, notRun) => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 })]);
    h.selectRows.push([intentRow({ status: 'failed', errorCode, decidedByUserId: U1, wispOpKey: 'manage_services:restart' })]);
    h.selectRows.push([label()]);
    const [c] = await listConcernsForCeiling(ceiling());
    expect(c!.proposal).toMatchObject({ state: 'not_run', notRun, verification: null });
  });

  it.each([
    ['failed', 'tool_returned_error', 'failed'],
    ['completed', null, 'done'],
    ['pending_approval', null, 'awaiting_approval'],
    // A not-run code on any status but failed names no reason.
    ['cancelled', 'wisp_service_running', 'withdrawn'],
  ] as const)('a %s intent (error %s) is %s with no not-run reason', async (status, errorCode, state) => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 })]);
    h.selectRows.push([intentRow({ status, errorCode, wispOpKey: 'manage_services:restart' })]);
    h.selectRows.push([label()]);
    h.selectRows.push([]);
    const [c] = await listConcernsForCeiling(ceiling());
    expect(c!.proposal?.state).toBe(state);
    expect(c!.proposal?.notRun).toBeNull();
  });
});

// W03b (#12956, wave map C8): the card's `attempt` says where a policy-decided
// Wisp attempt stands; Approve (`approvalIntentId`) is offered only while pending.
describe('listConcernsForCeiling — proposal.attempt (W03b)', () => {
  const concernRow = (evidence: Record<string, unknown>) => ({
    c: {
      id: C1, partnerId: P1, orgId: O1, subjectKind: 'device', subjectId: S1, summary: 's', severity: 'medium',
      status: 'open', evidence, outcome: null, signature: null,
      childConcernIds: [], createdAt: AT, updatedAt: AT, resolvedAt: null,
    },
    r: null,
  });
  const label = (intentId = I1) => ({ intentId, actionLabel: 'Restart service "Spooler" on KIOSK-01', live: true });
  const policy = (over: Record<string, unknown> = {}) => intentRow({
    decidedVia: 'policy', triggerKind: 'wisp_assessment', wispUnattendedReason: 'authorized',
    wispDispatch: null, wispCommandId: null, wispOpKey: 'manage_services:restart', ...over,
  });
  const card = async (row: Record<string, unknown>) => {
    h.selectRows.push([concernRow({ approvalIntentId: I1 })]);
    h.selectRows.push([row]);
    h.selectRows.push([label()]);
    h.selectRows.push([]);
    const [c] = await listConcernsForCeiling(ceiling());
    return c!;
  };

  it.each([
    ['approved', null, null, null, { phase: 'authorized', reason: null }],
    ['executing', null, 'pending', 'c0ffee00-0000-4000-8000-000000000001', { phase: 'sent', reason: null }],
    ['cancelled', 'wisp_withdrawn:kill:engaged', null, null, { phase: 'withdrawn', reason: 'kill:engaged' }],
    ['failed', 'wisp_not_delivered', 'not_sent', null, { phase: 'not_sent', reason: null }],
    ['failed', 'execution_error', 'indeterminate', 'c0ffee00-0000-4000-8000-000000000001', { phase: 'unconfirmed', reason: null }],
  ] as const)('a policy-decided %s row (error %s, dispatch %s, command %s) has attempt %j and offers no Approve', async (status, errorCode, wispDispatch, wispCommandId, attempt) => {
    const c = await card(policy({ status, errorCode, wispDispatch, wispCommandId }));
    expect(c.proposal?.attempt).toEqual(attempt);
    expect(c.approvalIntentId).toBeNull();
  });

  it('a pending row has no attempt and offers Approve', async () => {
    const pending = await card(intentRow({ status: 'pending_approval', triggerKind: 'wisp_assessment' }));
    expect(pending.proposal?.attempt).toBeNull();
    expect(pending.approvalIntentId).toBe(I1);
  });

  it('a person-decided row has no attempt', async () => {
    const person = await card(intentRow({ status: 'approved', decidedVia: 'person', decidedByUserId: U1, triggerKind: 'wisp_assessment' }));
    expect(person.proposal?.attempt).toBeNull();
    expect(person.approvalIntentId).toBeNull();
  });

  it('the one intent read selects the columns the attempt reads', async () => {
    const select = vi.mocked((await import('../../db')).db.select);
    select.mockClear();
    await card(policy({ status: 'approved' }));
    const selected = select.mock.calls.flatMap(([fields]) => Object.keys((fields ?? {}) as Record<string, unknown>));
    expect(selected).toEqual(expect.arrayContaining(['decidedVia', 'triggerKind', 'wispDispatch', 'wispCommandId', 'wispUnattendedReason']));
  });
});

describe('recordNudge', () => {
  it('runs one statement and returns the new count + next eligible', async () => {
    h.executeRows.push([{ nudge_count: 1, next_eligible_nudge_at: '2026-10-24T10:30:00.000Z' }]);
    const out = await recordNudge(C1, G1, new Date('2026-10-24T10:00:00Z'));
    expect(out).toEqual({ nudgeCount: 1, nextEligibleNudgeAt: new Date('2026-10-24T10:30:00Z') });
    expect(h.calls.filter((c) => c === 'execute')).toHaveLength(1);
  });

  it('the SQL backoff CASE mirrors nextBackoff (both the insert and the conflict branch)', async () => {
    h.executeRows.push([{ nudge_count: 1, next_eligible_nudge_at: new Date() }]);
    await recordNudge(C1, G1, new Date());
    const text = new PgDialect().sqlToQuery(h.executes[0] as SQL).sql;
    const cases = [...text.matchAll(/\(CASE GREATEST\(([^,]+), 0\) ((?:WHEN \d+ THEN \d+ ?)+)ELSE (\d+) END\)/g)];
    expect(cases.map((m) => m[1])).toEqual(['0', 'wisp_concern_recipients.nudge_count']);
    for (const m of cases) {
      const table = new Map([...m[2]!.matchAll(/WHEN (\d+) THEN (\d+)/g)].map((w) => [Number(w[1]), Number(w[2])]));
      const evalCase = (n: number) => table.get(Math.max(n, 0)) ?? Number(m[3]);
      for (let n = 0; n <= 9; n++) expect(evalCase(n)).toBe(nextBackoff(n));
    }
  });

  it('throws ConcernNotFoundError when the concern does not exist', async () => {
    h.executeRows.push([]);
    await expect(recordNudge(C1, G1, new Date())).rejects.toBeInstanceOf(ConcernNotFoundError);
  });
});

// --- W07 Task 8: metrics call sites ---
const wm = vi.hoisted(() => ({
  incWispAssessment: vi.fn(), incWispNudge: vi.fn(), incWispConcern: vi.fn(),
  incWispGrantPause: vi.fn(), incWispBudgetExhausted: vi.fn(), setWispGrantsActive: vi.fn(),
}));
vi.mock('../wispMetrics', () => wm);

describe('concern transition metrics', () => {
  it('upsertConcern counts opened vs updated; resolveConcern counts resolved only on a real transition', async () => {
    wm.incWispConcern.mockClear();
    h.insertReturning.push([{ id: C1 }]);
    await upsertConcern(baseInput);
    expect(wm.incWispConcern).toHaveBeenLastCalledWith('opened');
    h.insertReturning.push([]);
    h.selectRows.push([{ id: 'existing' }]);
    await upsertConcern(baseInput);
    expect(wm.incWispConcern).toHaveBeenLastCalledWith('updated');

    wm.incWispConcern.mockClear();
    h.updateReturning.push([]);
    await resolveConcern(C1, {}, 'nothing live');
    expect(wm.incWispConcern).not.toHaveBeenCalled();
    h.updateReturning.push([resolvedRow]);
    await resolveConcern(C1, {}, 'done');
    expect(wm.incWispConcern).toHaveBeenCalledExactlyOnceWith('resolved');
  });
});

// #10392: the gate's own-concern check behind card-less snooze/resolve in chat.
describe('isLiveConcernRaisedByGrant', () => {
  const render = (w: unknown) => new PgDialect().sqlToQuery(w as SQL);

  it('is true only for a row matching visibility AND id AND raised_by_grant_id = this grant AND a live status', async () => {
    h.selectRows.push([{ id: C1 }]);

    expect(await isLiveConcernRaisedByGrant(ceiling(), C1)).toBe(true);

    expect(h.calls).toEqual(['system', 'select']);
    const { sql: text, params } = render(h.selectWheres[0]);
    expect(text).toContain('"wisp_concerns"."partner_id" = $');
    expect(text).toContain('"wisp_concerns"."org_id" in');
    expect(text).toContain('"wisp_concerns"."id" = $');
    expect(text).toContain('"wisp_concerns"."raised_by_grant_id" = $');
    expect(text).toContain('"wisp_concerns"."status" in');
    expect(params).toEqual(expect.arrayContaining([P1, O1, C1, G1, 'open', 'snoozed']));
  });

  it('is false when no row matches (raised by another grant, a person, closed, or not visible)', async () => {
    h.selectRows.push([]);
    expect(await isLiveConcernRaisedByGrant(ceiling(), C1)).toBe(false);
  });

  it('is false WITHOUT a query when the ceiling can see no concerns', async () => {
    expect(await isLiveConcernRaisedByGrant(ceiling({ orgIds: new Set() }), C1)).toBe(false);
    expect(h.calls).toEqual([]);
  });
});

// A new action_intents status must not silently read as "withdrawn" on a
// concern card: only `cancelled` (without a closed-proposal code) may.
describe('deriveConcernProposalState over every action_intents status', () => {
  it('maps every status but cancelled to a state other than withdrawn', () => {
    expect(actionIntentStatusEnum.length).toBeGreaterThanOrEqual(8);
    const withdrawn = actionIntentStatusEnum.filter(
      (status) => status !== 'cancelled' && deriveConcernProposalState({ status, errorCode: null }) === 'withdrawn',
    );
    expect(withdrawn).toEqual([]);
    expect(deriveConcernProposalState({ status: 'cancelled', errorCode: null })).toBe('withdrawn');
  });
});
