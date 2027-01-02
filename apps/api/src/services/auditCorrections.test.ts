/**
 * An entry whose request did not save its changes gets a correcting entry
 * (#14783). Real transaction scope and real writer; only the insert is faked.
 * The end of the transaction is given by hand: `db/afterContextExit.test.ts`
 * proves how the openers report it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, any>;
const { rows, insert } = vi.hoisted(() => ({ rows: [] as Row[], insert: vi.fn(async (_row: Row): Promise<void> => undefined) }));
vi.mock('../db', () => ({
  db: { insert: () => ({ values: (row: Row) => { rows.push(row); return insert(row); } }) },
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
}));
vi.mock('../db/schema', () => ({ auditLogs: {} }));
vi.mock('./sentry', () => ({ captureException: vi.fn() }));

import { createTransactionScope, currentFrame, runInSavepointFrame, runInScope, type NotSaved } from '../db/transactionScope';
import {
  AUDIT_CORRECTION_ACTION,
  CORRECTION_SCOPE_KEYS,
  MAX_REMEMBERED_ENTRIES,
  _overCapGroupsForTest,
  correctionIdFor,
  waitForRunningCorrections,
} from './auditCorrections';
import {
  _resetRetryQueueForTest,
  createAuditLog,
  createAuditLogAsync,
  runWithAuditRequestTracking,
  type CreateAuditLogParams,
} from './auditService';
import { metricsRegistry } from './metricsRegistry';

const ORG = '22222222-2222-4222-8222-222222222222';
const PARTNER = '11111111-1111-4111-8111-111111111111';
const base: CreateAuditLogParams = {
  orgId: ORG,
  actorType: 'user',
  actorId: '33333333-3333-4333-8333-333333333333',
  actorEmail: 'tech@example.test',
  action: 'device.update',
  resourceType: 'device',
  resourceId: '44444444-4444-4444-8444-444444444444',
  resourceName: 'secret-hostname',
  ipAddress: '198.51.100.7',
  userAgent: 'probe/1.0',
  initiatedBy: 'manual',
  result: 'success',
};

/** Runs `work` inside a transaction that then ends as `how`, and waits for the corrections. */
async function transaction(how: 'committed' | NotSaved, work: () => Promise<unknown>) {
  const scope = createTransactionScope();
  await runInScope(scope, async () => { await work(); });
  scope.state = 'settled';
  const run = scope.onEnd?.(how);
  await run?.();
  return { scope, started: run !== undefined };
}
const corrections = () => rows.filter((row) => row.action === AUDIT_CORRECTION_ACTION);
async function counter(name: string): Promise<Array<{ value: number; labels: Record<string, unknown> }>> {
  return (await metricsRegistry.getSingleMetric(name)!.get()).values as never;
}

let warn: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  rows.length = 0;
  insert.mockReset();
  insert.mockResolvedValue(undefined);
  _resetRetryQueueForTest();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  error = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('which entries are corrected', () => {
  it('writes nothing after a commit, and forgets the list', async () => {
    const { started, scope } = await transaction('committed', () => createAuditLogAsync(base));
    expect(started).toBe(false);
    expect(scope.remembered).toBe(1);
    expect(rows).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('corrects only success entries', async () => {
    await transaction('not_saved', async () => {
      for (const result of ['failure', 'denied', 'dispatched', 'success'] as const) await createAuditLogAsync({ ...base, result });
    });
    expect(rows).toHaveLength(5);
    expect(corrections().map((row) => row.details.correctsEntryId)).toEqual([rows[3]!.id]);
  });

  it('remembers nothing outside a transaction or after it ended', async () => {
    await createAuditLogAsync(base);
    let late!: () => Promise<void>;
    await transaction('not_saved', async () => {
      const { AsyncResource } = await import('node:async_hooks');
      late = AsyncResource.bind(() => createAuditLogAsync(base));
    });
    await late();
    expect(corrections()).toEqual([]);
  });

  it('includes the strict writer, once its row is stored', async () => {
    insert.mockRejectedValueOnce(new Error('refused'));
    await transaction('not_saved', async () => {
      await expect(createAuditLog(base)).rejects.toThrow('refused');
      await createAuditLog(base);
    });
    expect(corrections().map((row) => row.details.correctsEntryId)).toEqual([rows[1]!.id]);
  });

  it('never remembers a correction itself and never marks the request as audited', async () => {
    const marked = await runWithAuditRequestTracking(async () => {
      const scope = createTransactionScope();
      await runInScope(scope, async () => {
        const { AsyncLocalStorage } = await import('node:async_hooks');
        // The entry of another request, so that only the correction could mark this one.
        await AsyncLocalStorage.snapshot()(() => runWithAuditRequestTracking(() => createAuditLogAsync(base)));
      });
      const outer = createTransactionScope();
      await runInScope(outer, async () => { await scope.onEnd!('not_saved')!(); });
      expect(outer.remembered).toBe(0);
      expect(outer.onEnd).toBeUndefined();
    });
    expect(corrections()).toHaveLength(1);
    expect(marked).toBe(false);
  });
});

describe('the correcting entry', () => {
  it('carries every field of the first entry that names who, where and what', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-27T10:00:00.000Z'), toFake: ['Date'] });
    await transaction('not_saved', () => createAuditLogAsync({ ...base, details: { note: 'free text' } }));
    const [first, correction] = rows as [Row, Row];
    expect(correction).toEqual({
      id: correctionIdFor(first.id),
      orgId: ORG,
      partnerId: null,
      actorType: 'user',
      actorId: base.actorId,
      actorEmail: base.actorEmail,
      action: 'audit.entry.corrected',
      resourceType: 'device',
      resourceId: base.resourceId,
      resourceName: base.resourceName,
      ipAddress: base.ipAddress,
      userAgent: base.userAgent,
      initiatedBy: 'manual',
      result: 'failure',
      errorMessage: `Corrects device.update (${first.id}): the request that recorded this did not save its database changes.`,
      details: {
        correctsEntryId: first.id,
        correctsAction: 'device.update',
        recordedAt: '2026-12-27T10:00:00.000Z',
        outcome: 'not_saved',
        part: 'request',
        firstEntry: 'stored',
      },
    });
  });

  it('keeps the partner of a partner entry, and never puts one on an organization entry', async () => {
    await transaction('not_saved', async () => {
      await createAuditLogAsync({ ...base, orgId: null, partnerId: PARTNER });
      await createAuditLogAsync({ ...base, partnerId: PARTNER });
    });
    expect(corrections().map((row) => [row.orgId, row.partnerId])).toEqual([[null, PARTNER], [ORG, null]]);
  });

  it('copies the scope keys and nothing else from details', async () => {
    const scoped: Record<string, unknown> = {
      deviceId: 'd1', linkedDeviceId: 'd2', deviceIds: ['d1', 'd3'], rawActorId: 'agent-1', sessionId: 's1', agentId: 'a1',
      partnerServicePrincipalId: 'p1', partnerServicePrincipalName: 'Sync',
    };
    expect([...CORRECTION_SCOPE_KEYS].sort()).toEqual(Object.keys(scoped).sort());
    await transaction('not_saved', () =>
      createAuditLogAsync({ ...base, details: { ...scoped, executionId: 'e1', commandId: 'c1', password: 'x' } }));
    expect(corrections()[0]!.details).toEqual({
      ...scoped,
      correctsEntryId: rows[0]!.id, correctsAction: 'device.update', recordedAt: expect.any(String),
      outcome: 'not_saved', part: 'request', firstEntry: 'stored',
    });
  });

  it('names the action as it was stored', async () => {
    await transaction('not_saved', () => createAuditLogAsync({ ...base, action: 'a'.repeat(300) }));
    expect(corrections()[0]!.details.correctsAction).toBe(rows[0]!.action);
  });

  it('says that the outcome is unknown when it is', async () => {
    await transaction('unknown', () => createAuditLogAsync(base));
    expect(corrections()[0]).toMatchObject({
      errorMessage: `Corrects device.update (${rows[0]!.id}): it is not known whether the request that recorded this saved its database changes.`,
      details: { outcome: 'unknown', part: 'request' },
    });
  });
});

describe('savepoints', () => {
  /** Entries before, inside, and (through the ended savepoint) after a savepoint that rolled back. */
  async function withFailedSavepoint(how: 'committed' | NotSaved) {
    await transaction(how, async () => {
      await createAuditLogAsync({ ...base, action: 'before' });
      const { AsyncResource } = await import('node:async_hooks');
      let sibling!: () => Promise<void>;
      await runInSavepointFrame(async () => {
        await createAuditLogAsync({ ...base, action: 'inside' });
        await runInSavepointFrame(() => createAuditLogAsync({ ...base, action: 'nested' }));
        sibling = AsyncResource.bind(() => createAuditLogAsync({ ...base, action: 'late' }));
        throw new Error('rolled back');
      }).catch(() => undefined);
      await sibling();
      await createAuditLogAsync({ ...base, action: 'after' });
    });
    return Object.fromEntries(corrections().map((row) => [row.details.correctsAction, [row.details.outcome, row.details.part]]));
  }

  it('corrects only what the savepoint held when the request commits', async () => {
    expect(await withFailedSavepoint('committed')).toEqual({
      inside: ['not_saved', 'savepoint'],
      nested: ['not_saved', 'savepoint'],
      late: ['unknown', 'savepoint'],
    });
    expect(corrections()[0]!.errorMessage).toBe(
      `Corrects inside (${rows[1]!.id}): the part of the request that recorded this did not save its database changes.`,
    );
  });

  it('corrects each entry once when the transaction rolls back too', async () => {
    expect(await withFailedSavepoint('not_saved')).toEqual(Object.fromEntries(
      ['before', 'inside', 'nested', 'late', 'after'].map((action) => [action, ['not_saved', 'request']]),
    ));
    expect(corrections()).toHaveLength(5);
  });

  it('lets not_saved win over unknown for the entries of the savepoint', async () => {
    expect(await withFailedSavepoint('unknown')).toEqual({
      before: ['unknown', 'request'],
      inside: ['not_saved', 'savepoint'],
      nested: ['not_saved', 'savepoint'],
      late: ['unknown', 'request'],
      after: ['unknown', 'request'],
    });
  });
});

describe('what became of the first entry', () => {
  it('says queued or dropped, as the first attempt reported it', async () => {
    insert.mockRejectedValueOnce(new Error('timeout'));
    insert.mockRejectedValueOnce(Object.assign(new Error('too long'), { code: '22001' }));
    await transaction('not_saved', async () => {
      await createAuditLogAsync(base);
      await createAuditLogAsync(base);
    });
    expect(corrections().map((row) => row.details.firstEntry)).toEqual(['queued', 'dropped']);
  });

  it('waits 30 seconds for all entries together, then says pending', async () => {
    vi.useFakeTimers();
    insert.mockReturnValueOnce(new Promise(() => {})).mockReturnValueOnce(new Promise(() => {}));
    const done = transaction('not_saved', async () => {
      void createAuditLogAsync({ ...base, action: 'hung.1' });
      void createAuditLogAsync({ ...base, action: 'hung.2' });
      await createAuditLogAsync({ ...base, action: 'landed' });
    });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(corrections()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(corrections().map((row) => [row.details.correctsAction, row.details.firstEntry])).toEqual([
      ['hung.1', 'pending'], ['hung.2', 'pending'], ['landed', 'stored'],
    ]);
  });
});

describe('cap, log lines, counters, shutdown', () => {
  it('corrects the first entries up to the cap and logs the number of the rest per tenant', async () => {
    const overBefore = (await counter('breeze_audit_corrections_over_cap_total'))[0]?.value ?? 0;
    await transaction('not_saved', async () => {
      for (let i = 0; i < MAX_REMEMBERED_ENTRIES; i += 1) await createAuditLogAsync(base);
      for (let i = 0; i < 3; i += 1) await createAuditLogAsync(base);
      await createAuditLogAsync({ ...base, orgId: null, partnerId: PARTNER });
    });
    expect(MAX_REMEMBERED_ENTRIES).toBe(2_000);
    expect(rows).toHaveLength(MAX_REMEMBERED_ENTRIES * 2 + 4);
    expect(corrections()).toHaveLength(MAX_REMEMBERED_ENTRIES);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]![1]).toEqual({ notCorrected: 4, byTenant: { [`org:${ORG}`]: 3, [`partner:${PARTNER}`]: 1 } });
    expect((await counter('breeze_audit_corrections_over_cap_total'))[0]!.value - overBefore).toBe(4);
  });

  it('reports entries over the cap when nothing else needs a correction', async () => {
    const { started } = await transaction('committed', async () => {
      for (let i = 0; i < MAX_REMEMBERED_ENTRIES; i += 1) await createAuditLogAsync(base);
      await runInSavepointFrame(async () => {
        await createAuditLogAsync(base);
        throw new Error('rolled back');
      }).catch(() => undefined);
    });
    expect(started).toBe(false);
    expect(error.mock.calls.map((call: unknown[]) => call[1])).toEqual([{ notCorrected: 1, byTenant: { [`org:${ORG}`]: 1 } }]);
  });

  it('counts entries over the cap by how their savepoint ended, in one place per transaction', async () => {
    const other = '55555555-5555-4555-8555-555555555555';
    let groups = -1;
    const work = async () => {
      for (let i = 0; i < MAX_REMEMBERED_ENTRIES; i += 1) await createAuditLogAsync(base);
      const { AsyncResource } = await import('node:async_hooks');
      let late!: () => Promise<void>;
      for (let i = 0; i < 50; i += 1) {
        // Saved: 50 of ORG. Rolled back: 50 of `other`, half of them in a savepoint that itself was released.
        await runInSavepointFrame(() => createAuditLogAsync(base));
        await runInSavepointFrame(async () => {
          if (i % 2) await createAuditLogAsync({ ...base, orgId: other });
          else await runInSavepointFrame(() => createAuditLogAsync({ ...base, orgId: other }));
          late = AsyncResource.bind(() => createAuditLogAsync({ ...base, orgId: null, partnerId: PARTNER }));
          throw new Error('rolled back');
        }).catch(() => undefined);
      }
      await late(); // through a savepoint that had already rolled back: nobody can tell
      groups = _overCapGroupsForTest(currentFrame()!.scope);
    };
    await transaction('committed', work);
    expect(error.mock.calls.map((call: unknown[]) => call[1])).toEqual([
      { notCorrected: 51, byTenant: { [`org:${other}`]: 50, [`partner:${PARTNER}`]: 1 } },
    ]);
    expect(groups).toBeLessThanOrEqual(3); // one per tenant, not one per savepoint

    error.mockClear();
    await transaction('not_saved', work);
    expect(error.mock.calls.map((call: unknown[]) => call[1])).toEqual([
      { notCorrected: 101, byTenant: { [`org:${ORG}`]: 50, [`org:${other}`]: 50, [`partner:${PARTNER}`]: 1 } },
    ]);
  });

  it('says nothing about entries over the cap when the request commits', async () => {
    const { started } = await transaction('committed', async () => {
      for (let i = 0; i < MAX_REMEMBERED_ENTRIES + 1; i += 1) await createAuditLogAsync(base);
    });
    expect(started).toBe(false);
    expect(error).not.toHaveBeenCalled();
  });

  it('logs one line per transaction before any write, with at most 20 ids and nothing free-text', async () => {
    const scope = createTransactionScope();
    await runInScope(scope, async () => {
      for (let i = 0; i < 25; i += 1) await createAuditLogAsync({ ...base, details: { note: 'free text' }, errorMessage: 'quoted row' });
    });
    const run = scope.onEnd!('not_saved')!;
    expect(warn).toHaveBeenCalledTimes(1);
    expect(corrections()).toEqual([]);
    const [, fields] = warn.mock.calls[0] as [string, Row];
    expect(fields).toEqual({ outcomes: { not_saved: 25 }, entries: 25, ids: rows.slice(0, 20).map((row) => row.id) });
    const text = JSON.stringify(warn.mock.calls);
    for (const secret of ['secret-hostname', 'tech@example.test', 'free text', 'quoted row']) expect(text).not.toContain(secret);
    await run();
  });

  it('counts corrections by outcome, but not one that was dropped', async () => {
    const value = async (outcome: string) =>
      (await counter('breeze_audit_entries_corrected_total')).find((entry) => entry.labels.outcome === outcome)?.value ?? 0;
    const before = [await value('not_saved'), await value('unknown')];
    await transaction('not_saved', () => createAuditLogAsync(base));
    await transaction('unknown', () => createAuditLogAsync(base));
    insert.mockResolvedValueOnce(undefined).mockRejectedValueOnce(Object.assign(new Error('x'), { code: '23514' }));
    await transaction('not_saved', () => createAuditLogAsync(base));
    expect([await value('not_saved') - before[0]!, await value('unknown') - before[1]!]).toEqual([1, 1]);
  });

  it('lets a shutdown wait for a running correction, within its limit', async () => {
    await waitForRunningCorrections(1_000); // none running: returns at once
    let land!: () => void;
    insert.mockResolvedValueOnce(undefined).mockReturnValueOnce(new Promise<void>((resolve) => { land = resolve; }));
    const running = transaction('not_saved', () => createAuditLogAsync(base));
    await vi.waitFor(() => expect(corrections()).toHaveLength(1));
    let waited = false;
    const wait = waitForRunningCorrections(60_000).then(() => { waited = true; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(waited).toBe(false);
    await waitForRunningCorrections(5); // gives up while the correction still runs
    expect(waited).toBe(false);
    land();
    await Promise.all([wait, running]);
    expect(waited).toBe(true);
  });
});

describe('correctionIdFor', () => {
  it('replaces the version digit of a v4 id, and is null for any other id', () => {
    expect(correctionIdFor('3f0c1b52-7a7e-4c5e-9a53-0d7f7a1f2b11')).toBe('3f0c1b52-7a7e-8c5e-9a53-0d7f7a1f2b11');
    expect(correctionIdFor('3F0C1B52-7A7E-4C5E-9A53-0D7F7A1F2B11')).toBe('3f0c1b52-7a7e-8c5e-9a53-0d7f7a1f2b11');
    for (const id of ['3f0c1b52-7a7e-8c5e-9a53-0d7f7a1f2b11', '3f0c1b52-7a7e-5c5e-9a53-0d7f7a1f2b11',
      '00000000-0000-0000-0000-000000000000', '3f0c1b52-7a7e-4c5e-1a53-0d7f7a1f2b11', 'not-a-uuid', '']) {
      expect(correctionIdFor(id), id).toBeNull();
    }
  });
});
