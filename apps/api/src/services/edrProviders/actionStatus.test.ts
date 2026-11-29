import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const state = {
    held: null as null | 'system',
    selects: [] as unknown[][],
    updates: [] as { set: Record<string, unknown>; where: unknown }[],
    casMiss: new Set<string>(),
  };
  const chain = (result: unknown) => {
    const c: Record<string, unknown> = {};
    for (const m of ['from', 'where', 'limit', 'orderBy']) c[m] = vi.fn(() => c);
    (c as { then: unknown }).then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
      Promise.resolve(result).then(res, rej);
    return c;
  };
  return {
    state,
    db: {
      select: vi.fn(() => chain(state.selects.shift() ?? [])),
      update: vi.fn(() => ({
        set: vi.fn((set: Record<string, unknown>) => ({
          where: vi.fn((where: unknown) => ({
            returning: vi.fn(async () => {
              state.updates.push({ set, where });
              const id = JSON.stringify(where).match(/"act-[\w-]+"/)?.[0]?.replace(/"/g, '');
              return id && state.casMiss.has(id) ? [] : [{ id }];
            }),
          })),
        })),
      })),
    },
    withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => {
      state.held = 'system';
      try { return await fn(); } finally { state.held = null; }
    }),
    runOutsideDbContext: vi.fn(<T>(fn: () => T) => fn()),
    getActionStatus: vi.fn(),
    reconcileAction: vi.fn(),
    performAction: vi.fn(),
    createAuditLogAsync: vi.fn(async () => undefined),
  };
});

vi.mock('../../db', () => ({ db: h.db, withSystemDbAccessContext: h.withSystemDbAccessContext, runOutsideDbContext: h.runOutsideDbContext }));
vi.mock('drizzle-orm', () => ({
  and: (...a: unknown[]) => ({ and: a }),
  eq: (c: unknown, v: unknown) => ({ eq: [c, v] }),
  inArray: (c: unknown, v: unknown) => ({ in: [c, v] }),
  isNull: (c: unknown) => ({ isNull: c }),
  lt: (c: unknown, v: unknown) => ({ lt: [c, v] }),
  or: (...a: unknown[]) => ({ or: a }),
  asc: (c: unknown) => c,
}));
vi.mock('../../db/schema', () => ({
  edrActions: { id: 'id', status: 'status', connectionId: 'connection_id', detachedAt: 'detached_at', requestedAt: 'requested_at', updatedAt: 'updated_at' },
  edrConnections: { id: 'id' },
  edrEndpoints: { id: 'id', isolationState: 'isolation_state', connectionId: 'connection_id' },
  edrTenants: { id: 'id' },
}));
vi.mock('../auditService', () => ({ createAuditLogAsync: h.createAuditLogAsync }));
vi.mock('./credentials', () => ({ decryptEdrSecret: () => ({ apiKey: 'k' }) }));
vi.mock('./context', () => ({ buildEdrAdapterContext: () => ({ ctx: true }) }));
vi.mock('./registry', () => ({
  getEdrProvider: () => ({
    key: 'bitdefender',
    capabilities: { actions: ['isolate', 'unisolate', 'scan'] },
    getActionStatus: h.getActionStatus,
    reconcileAction: h.reconcileAction,
    performAction: h.performAction,
  }),
}));

import {
  EDR_ACTION_SUBMITTED_TIMEOUT_MS,
  EDR_ACTION_UNKNOWN_GIVEUP_MS,
  EDR_ACTION_UNKNOWN_GRACE_MS,
  pollEdrActionStatus,
  requestFromRow,
} from './actionStatus';
import { EdrProviderRequestError } from './types';

const NOW = new Date('2026-10-13T12:00:00Z');
const ago = (msAgo: number) => new Date(NOW.getTime() - msAgo);
const connection = { id: 'c1', provider: 'bitdefender', isActive: true, credentialsEncrypted: 'enc', baseUrl: null, region: null };
const tenant = { id: 't1', vendorTenantId: 'company-1', apiHost: null, lastInventorySyncAt: null as Date | null };
const row = (over: Record<string, unknown> = {}) => ({
  id: 'act-1', orgId: 'org-1', tenantId: 't1', action: 'isolate', status: 'queued', vendorActionId: null,
  payload: { target: { kind: 'endpoint', vendorEndpointId: 'ep-v' } }, requestedAt: ago(EDR_ACTION_UNKNOWN_GRACE_MS + 1000),
  submittedAt: null, requestedBy: 'u1', detachedAt: null, endpointId: 'ep-1', ...over,
});
function arrange(rows: unknown[]) {
  h.state.selects = [[connection], rows, rows.length ? [tenant] : []];
}

/** Status writes only (a checked-but-unsettled row also gets an updated_at stamp). */
const settles = () => h.state.updates.filter((u) => 'status' in u.set);

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(h.state, { held: null, selects: [], updates: [], casMiss: new Set() });
});
// The reconciler NEVER re-sends: checked after every single case.
afterEach(() => {
  expect(h.performAction).not.toHaveBeenCalled();
});

describe('pollEdrActionStatus — settle open actions, never re-send', () => {
  it.each(['queued', 'submitted'])('a %s row a remap detached gets only the give-up: no vendor read, failed/detached_unsettled', async (status) => {
    const detached = { status, tenantId: null, vendorActionId: status === 'submitted' ? 'task-1' : null, detachedAt: ago(60_000) };
    arrange([row({ ...detached, requestedAt: ago(EDR_ACTION_UNKNOWN_GIVEUP_MS - 1000) })]);
    expect(await pollEdrActionStatus('c1', NOW)).toEqual({ checked: 1, settled: 0 });
    arrange([row({ ...detached, requestedAt: ago(EDR_ACTION_UNKNOWN_GIVEUP_MS + 1000) })]);
    expect(await pollEdrActionStatus('c1', NOW)).toEqual({ checked: 1, settled: 1 });
    expect(settles().at(-1)).toMatchObject({ set: { status: 'failed', error: 'detached_unsettled' } });
    expect(h.reconcileAction).not.toHaveBeenCalled();
    expect(h.getActionStatus).not.toHaveBeenCalled();
  });

  it('a queued row inside the grace window is left alone (dispatch may still be in flight)', async () => {
    arrange([row({ requestedAt: ago(EDR_ACTION_UNKNOWN_GRACE_MS - 1000) })]);
    expect(await pollEdrActionStatus('c1', NOW)).toEqual({ checked: 1, settled: 0 });
    expect(h.reconcileAction).not.toHaveBeenCalled();
    expect(settles()).toHaveLength(0);
  });

  it.each([
    // applied settles as soon as the grace has passed…
    ['applied', 'succeeded', 'reconciled_applied', EDR_ACTION_UNKNOWN_GRACE_MS + 1000],
    // …but not_applied only after the give-up window: a pending vendor task or an
    // offline endpoint reads "not isolated yet" (review fix).
    ['not_applied', 'failed', 'not_sent_or_rejected', EDR_ACTION_UNKNOWN_GIVEUP_MS + 1000],
  ] as const)('queued + reconcile %s → %s/%s via CAS on the observed status', async (verdict, status, error, age) => {
    arrange([row({ requestedAt: ago(age) })]);
    h.reconcileAction.mockResolvedValue(verdict);
    expect(await pollEdrActionStatus('c1', NOW)).toEqual({ checked: 1, settled: 1 });
    expect(h.reconcileAction.mock.calls[0]!.slice(1)).toEqual([
      { vendorTenantId: 'company-1', apiHost: null },
      { action: 'isolate', target: { kind: 'endpoint', vendorEndpointId: 'ep-v' } },
    ]);
    expect(settles()[0]!.set).toMatchObject({ status, error });
    expect(JSON.stringify(settles()[0]!.where)).toContain('"queued"');
    expect(h.createAuditLogAsync).toHaveBeenCalledWith(expect.objectContaining({
      action: `edr.action.${status}`, details: expect.objectContaining({ reconciled: true }),
    }));
  });

  it('queued + not_applied inside the give-up window → unchanged (the task may still apply)', async () => {
    arrange([row({ requestedAt: ago(EDR_ACTION_UNKNOWN_GRACE_MS + 60_000) })]);
    h.reconcileAction.mockResolvedValue('not_applied');
    expect((await pollEdrActionStatus('c1', NOW)).settled).toBe(0);
    expect(settles()).toHaveLength(0);
  });

  it('vendor read failures are logged with the action id (not silently treated as pending)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    arrange([row()]);
    h.reconcileAction.mockRejectedValue(Object.assign(new Error('boom'), { code: 'http_error' }));
    await pollEdrActionStatus('c1', NOW);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('act-1'), expect.anything());
    warn.mockRestore();
  });

  it('queued + unknown verdict, young → unchanged; past the give-up window → failed for manual re-issue', async () => {
    arrange([row()]);
    h.reconcileAction.mockResolvedValue('unknown');
    expect((await pollEdrActionStatus('c1', NOW)).settled).toBe(0);

    arrange([row({ requestedAt: ago(EDR_ACTION_UNKNOWN_GIVEUP_MS + 1000) })]);
    expect((await pollEdrActionStatus('c1', NOW)).settled).toBe(1);
    expect(settles()[0]!.set).toMatchObject({ status: 'failed', error: 'outcome_unknown_reissue_manually' });
  });

  it('queued + reconcile throws (transient) → treated as unknown: unchanged while young', async () => {
    arrange([row()]);
    h.reconcileAction.mockRejectedValue(new Error('socket'));
    expect((await pollEdrActionStatus('c1', NOW)).settled).toBe(0);
  });

  it.each([
    [{ status: 'succeeded' }, 'succeeded', null],
    [{ status: 'failed', code: 'x', message: 'y' }, 'failed', 'vendor_task_failed'],
  ])('submitted + vendor %j → %s', async (result, status, error) => {
    arrange([row({ action: 'scan', status: 'submitted', vendorActionId: 'task-1', submittedAt: ago(60_000) })]);
    h.getActionStatus.mockResolvedValue(result);
    expect((await pollEdrActionStatus('c1', NOW)).settled).toBe(1);
    expect(h.getActionStatus.mock.calls[0]![2]).toBe('task-1');
    expect(settles()[0]!.set).toMatchObject({ status, error });
    expect(JSON.stringify(settles()[0]!.where)).toContain('"submitted"');
  });

  it('submitted + still pending → unchanged; past the 24 h timeout → failed/vendor_status_timeout', async () => {
    arrange([row({ action: 'scan', status: 'submitted', vendorActionId: 'task-1', submittedAt: ago(60_000) })]);
    h.getActionStatus.mockResolvedValue({ status: 'submitted' });
    expect((await pollEdrActionStatus('c1', NOW)).settled).toBe(0);

    arrange([row({ action: 'scan', status: 'submitted', vendorActionId: 'task-1', submittedAt: ago(EDR_ACTION_SUBMITTED_TIMEOUT_MS + 1) })]);
    expect((await pollEdrActionStatus('c1', NOW)).settled).toBe(1);
    expect(settles()[0]!.set).toMatchObject({ status: 'failed', error: 'vendor_status_timeout' });
  });

  it('submitted + transient getActionStatus failure → unchanged', async () => {
    arrange([row({ action: 'scan', status: 'submitted', vendorActionId: 'task-1', submittedAt: ago(60_000) })]);
    h.getActionStatus.mockRejectedValue(new Error('502'));
    expect((await pollEdrActionStatus('c1', NOW)).settled).toBe(0);
    expect(settles()).toHaveLength(0);
  });

  describe('#12789 item 5: an accepted isolate / un-isolate is confirmed only by a live vendor read', () => {
    const submitted = (action: 'isolate' | 'unisolate', over: Record<string, unknown> = {}) =>
      row({ action, status: 'submitted', vendorActionId: null, submittedAt: ago(10 * 60_000), ...over });
    // Inventory facts the reconciler must NOT use: a sync that "finished" after the
    // submission and shows the target state (its vendor read may predate the request).
    const arrangeWithInventory = (r: unknown, isolationState = 'isolated') => {
      h.state.selects = [
        [connection],
        [r],
        [{ ...tenant, lastInventorySyncAt: ago(60_000) }],
        [{ id: 'ep-1', isolationState }],
      ];
    };

    it.each([
      ['isolate'],
      ['unisolate'],
    ] as const)('%s + the live vendor read says applied → succeeded (CAS on submitted), audited as confirmed by the vendor read', async (action) => {
      arrange([submitted(action)]);
      h.reconcileAction.mockResolvedValue('applied');
      expect(await pollEdrActionStatus('c1', NOW)).toEqual({ checked: 1, settled: 1 });
      expect(h.reconcileAction.mock.calls[0]!.slice(1)).toEqual([
        { vendorTenantId: 'company-1', apiHost: null },
        { action, target: { kind: 'endpoint', vendorEndpointId: 'ep-v' } },
      ]);
      expect(settles()[0]!.set).toMatchObject({ status: 'succeeded', error: null });
      expect(JSON.stringify(settles()[0]!.where)).toContain('"submitted"');
      expect(h.createAuditLogAsync).toHaveBeenCalledWith(expect.objectContaining({
        action: 'edr.action.succeeded', details: expect.objectContaining({ reconciled: true, confirmedBy: 'vendor_read' }),
      }));
    });

    it('a sync that finished after the request and shows the endpoint isolated does NOT confirm it: its vendor read may predate the request', async () => {
      arrangeWithInventory(submitted('isolate'));
      h.reconcileAction.mockResolvedValue('unknown');
      expect((await pollEdrActionStatus('c1', NOW)).settled).toBe(0);
      expect(settles()).toHaveLength(0);
      // The live read is the evidence, not the stored inventory.
      expect(h.reconcileAction).toHaveBeenCalledTimes(1);
    });

    it.each(['not_applied', 'unknown'] as const)('the live read says %s → left awaiting confirmation', async (verdict) => {
      arrange([submitted('isolate')]);
      h.reconcileAction.mockResolvedValue(verdict);
      expect((await pollEdrActionStatus('c1', NOW)).settled).toBe(0);
      expect(settles()).toHaveLength(0);
    });

    it('a failed live read is logged and leaves the row waiting (never treated as confirmation)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      arrange([submitted('isolate')]);
      h.reconcileAction.mockRejectedValue(new Error('502'));
      expect((await pollEdrActionStatus('c1', NOW)).settled).toBe(0);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('act-1'), expect.anything());
      warn.mockRestore();
    });

    it('never confirmed within 24 h → failed/isolation_unconfirmed (not vendor_status_timeout)', async () => {
      arrange([submitted('isolate', { submittedAt: ago(EDR_ACTION_SUBMITTED_TIMEOUT_MS + 1) })]);
      h.reconcileAction.mockResolvedValue('not_applied');
      expect((await pollEdrActionStatus('c1', NOW)).settled).toBe(1);
      expect(settles()[0]!.set).toMatchObject({ status: 'failed', error: 'isolation_unconfirmed' });
    });

    it('a vendor task that reports success still waits for the endpoint state; a failed task fails the row', async () => {
      arrange([submitted('isolate', { vendorActionId: 'task-1' })]);
      h.reconcileAction.mockResolvedValue('not_applied');
      h.getActionStatus.mockResolvedValue({ status: 'succeeded' });
      expect((await pollEdrActionStatus('c1', NOW)).settled).toBe(0);

      arrange([submitted('isolate', { vendorActionId: 'task-1' })]);
      h.getActionStatus.mockResolvedValue({ status: 'failed', code: 'x', message: 'y' });
      expect((await pollEdrActionStatus('c1', NOW)).settled).toBe(1);
      expect(settles().at(-1)!.set).toMatchObject({ status: 'failed', error: 'vendor_task_failed' });
    });

    it('a detached submitted isolate is never read from the vendor; it only gets the give-up', async () => {
      arrange([submitted('isolate', { detachedAt: ago(60_000), tenantId: null, requestedAt: ago(EDR_ACTION_UNKNOWN_GIVEUP_MS - 1000) })]);
      h.reconcileAction.mockResolvedValue('applied');
      expect((await pollEdrActionStatus('c1', NOW)).settled).toBe(0);
      arrange([submitted('isolate', { detachedAt: ago(60_000), tenantId: null, requestedAt: ago(EDR_ACTION_UNKNOWN_GIVEUP_MS + 1000) })]);
      expect((await pollEdrActionStatus('c1', NOW)).settled).toBe(1);
      expect(settles().at(-1)!.set).toMatchObject({ status: 'failed', error: 'detached_unsettled' });
      expect(h.reconcileAction).not.toHaveBeenCalled();
    });

    it('a row without a stored target cannot be read back → waits, then times out', async () => {
      arrange([submitted('isolate', { payload: {} })]);
      expect((await pollEdrActionStatus('c1', NOW)).settled).toBe(0);
      expect(h.reconcileAction).not.toHaveBeenCalled();
    });
  });

  describe('#12789 review: every open row is checked, not only the oldest page', () => {
    const many = (n: number, from = 0) => Array.from({ length: n }, (_, i) => row({
      id: `act-${from + i}`, action: 'isolate', status: 'submitted', vendorActionId: null, submittedAt: ago(10 * 60_000),
      requestedAt: ago(10 * 60_000), endpointId: `ep-${from + i}`,
    }));

    it('more open rows than one page: every page is read and every row gets a live read in one run', async () => {
      h.state.selects = [[connection], many(50, 0), [tenant], many(50, 50), [tenant], many(20, 100), [tenant]];
      h.reconcileAction.mockResolvedValue('unknown');
      expect(await pollEdrActionStatus('c1', NOW)).toEqual({ checked: 120, settled: 0 });
      expect(h.reconcileAction).toHaveBeenCalledTimes(120);
    });

    it('rows are taken least recently checked first, and a checked row is stamped so the next page and run move past it', async () => {
      h.state.selects = [[connection], many(3), [tenant]];
      h.reconcileAction.mockResolvedValue('unknown');
      await pollEdrActionStatus('c1', NOW);
      const rowsQuery = h.db.select.mock.results[1]!.value as { orderBy: ReturnType<typeof vi.fn>; where: ReturnType<typeof vi.fn> };
      expect(rowsQuery.orderBy.mock.calls[0]![0]).toBe('updated_at');
      // Only rows not yet checked in this run are read.
      expect(JSON.stringify(rowsQuery.where.mock.calls[0]![0])).toContain('"lt":["updated_at"');
      const stamp = h.state.updates.find((u) => !('status' in u.set))!;
      expect(stamp.set).toEqual({ updatedAt: expect.any(Date) });
      expect(JSON.stringify(stamp.where)).toContain('"act-0"');
      expect(JSON.stringify(stamp.where)).toContain('"act-2"');
    });

    it('a page of rows already read this run (a stamp that did not land) ends the run: each row is read once', async () => {
      h.state.selects = [[connection], many(50, 0), [tenant], many(50, 0), [tenant], many(50, 0), [tenant]];
      h.reconcileAction.mockResolvedValue('unknown');
      expect(await pollEdrActionStatus('c1', NOW)).toEqual({ checked: 50, settled: 0 });
      expect(h.reconcileAction).toHaveBeenCalledTimes(50);
    });

    it('stops at the run budget; the rows it did not reach are the least recently checked next run', async () => {
      h.state.selects = [[connection], many(50, 0), [tenant], many(50, 50), [tenant]];
      h.reconcileAction.mockResolvedValue('unknown');
      // A spent budget still lets one row through, so every run makes progress.
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        expect((await pollEdrActionStatus('c1', NOW, { budgetMs: 0 })).checked).toBe(1);
        expect(h.reconcileAction).toHaveBeenCalledTimes(1);
        // Only the row read is stamped: the 49 others keep their place at the front.
        const stamps = h.state.updates.filter((u) => !('status' in u.set));
        expect(stamps).toHaveLength(1);
        expect(JSON.stringify(stamps[0]!.where)).toContain('"act-0"');
        expect(JSON.stringify(stamps[0]!.where)).not.toContain('"act-1"');
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('run budget spent after 1 rows'));
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe('#12809: the run budget is checked before each row, not only between pages', () => {
    const many = (n: number, from = 0) => Array.from({ length: n }, (_, i) => row({
      id: `act-${from + i}`, action: 'isolate', status: 'submitted', vendorActionId: null, submittedAt: ago(10 * 60_000),
      requestedAt: ago(10 * 60_000), endpointId: `ep-${from + i}`,
    }));
    let warn: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      h.reconcileAction.mockReset();
      warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });
    afterEach(() => {
      vi.useRealTimers();
      warn.mockRestore();
    });

    it('a budget that runs out on page 2 stops after the row in progress there (the first row of a later page gets no free pass)', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      h.state.selects = [[connection], many(50, 0), [tenant], many(50, 50), [tenant], many(50, 100), [tenant]];
      let calls = 0;
      h.reconcileAction.mockImplementation(async () => {
        calls += 1;
        if (calls === 51) vi.setSystemTime(Date.now() + 60_000); // the first read of page 2 is slow
        return 'unknown';
      });
      expect(await pollEdrActionStatus('c1', NOW, { budgetMs: 30_000 })).toEqual({ checked: 51, settled: 0 });
      expect(h.reconcileAction).toHaveBeenCalledTimes(51);
      const pageTwoStamp = JSON.stringify(h.state.updates.filter((u) => !('status' in u.set))[1]!.where);
      expect(pageTwoStamp).toContain('"act-50"');
      expect(pageTwoStamp).not.toContain('"act-51"');
      // connection + two pages with their tenants: page 3 is never loaded.
      expect(h.db.select).toHaveBeenCalledTimes(5);
    });

    it('a budget spent exactly between pages does not load the next page', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      h.state.selects = [[connection], many(50, 0), [tenant], many(50, 50), [tenant]];
      let calls = 0;
      h.reconcileAction.mockImplementation(async () => {
        calls += 1;
        if (calls === 50) vi.setSystemTime(Date.now() + 60_000);
        return 'unknown';
      });
      expect(await pollEdrActionStatus('c1', NOW, { budgetMs: 30_000 })).toEqual({ checked: 50, settled: 0 });
      expect(h.db.select).toHaveBeenCalledTimes(3);
    });

    it('a vendor read that outlasts the budget ends the run after that row; the rows not reached are not stamped, so they lead the next run', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      h.state.selects = [[connection], many(5), [tenant]];
      h.reconcileAction.mockImplementation(async () => {
        vi.setSystemTime(Date.now() + 60_000); // a slow vendor: this one read takes longer than the whole budget
        return 'unknown';
      });
      expect(await pollEdrActionStatus('c1', NOW, { budgetMs: 30_000 })).toEqual({ checked: 1, settled: 0 });
      expect(h.reconcileAction).toHaveBeenCalledTimes(1);
      const stamps = h.state.updates.filter((u) => !('status' in u.set));
      expect(stamps).toHaveLength(1);
      expect(JSON.stringify(stamps[0]!.where)).toContain('"act-0"');
      for (const id of ['act-1', 'act-2', 'act-3', 'act-4']) expect(JSON.stringify(stamps[0]!.where)).not.toContain(`"${id}"`);
    });

    it('the row in progress when the budget runs out is still settled', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      h.state.selects = [[connection], many(3), [tenant]];
      h.reconcileAction.mockImplementation(async () => {
        vi.setSystemTime(Date.now() + 60_000);
        return 'applied';
      });
      expect(await pollEdrActionStatus('c1', NOW, { budgetMs: 30_000 })).toEqual({ checked: 1, settled: 1 });
      expect(settles()).toHaveLength(1);
      expect(JSON.stringify(settles()[0]!.where)).toContain('"act-0"');
    });

    it('within budget every row of the page is read', async () => {
      h.state.selects = [[connection], many(5), [tenant]];
      h.reconcileAction.mockResolvedValue('unknown');
      expect(await pollEdrActionStatus('c1', NOW, { budgetMs: 60_000 })).toEqual({ checked: 5, settled: 0 });
    });
  });

  describe('#12809: a connection-wide vendor failure ends the run', () => {
    const connErr = (code: string, reauth = false) =>
      new EdrProviderRequestError(`GravityZone: ${code}`, { code, reauth, scope: 'connection' });
    const many = (n: number, from = 0, over: Record<string, unknown> = {}) => Array.from({ length: n }, (_, i) => row({
      id: `act-${from + i}`, endpointId: `ep-${from + i}`, ...over,
    }));
    const stamped = () => h.state.updates.filter((u) => !('status' in u.set)).map((u) => JSON.stringify(u.where)).join(' ');
    let warn: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      h.reconcileAction.mockReset();
      h.getActionStatus.mockReset();
      warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });
    afterEach(() => { warn.mockRestore(); });

    it.each([
      ['authentication rejected', connErr('auth', true)],
      ['rate limited', connErr('rate_limited')],
      ['local request budget spent', connErr('rate_budget_exhausted')],
    ])('%s on the first row → no further vendor calls; the rows behind it are untouched and lead the next run', async (_label, err) => {
      h.state.selects = [[connection], many(5), [tenant]];
      h.reconcileAction.mockRejectedValue(err);
      expect(await pollEdrActionStatus('c1', NOW)).toEqual({ checked: 1, settled: 0 });
      expect(h.reconcileAction).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('connection c1'), expect.objectContaining({ code: err.code }));
      // The row read is stamped; the four behind it keep their place at the front.
      expect(stamped()).toContain('"act-0"');
      for (const id of ['act-1', 'act-2', 'act-3', 'act-4']) expect(stamped()).not.toContain(`"${id}"`);
    });

    it('no row is given up on without a read of its own: rows past their give-up behind the failure stay open', async () => {
      h.state.selects = [[connection], [
        row({ id: 'act-0' }),
        row({ id: 'act-1', requestedAt: ago(EDR_ACTION_UNKNOWN_GIVEUP_MS + 1000) }),
        row({ id: 'act-2', action: 'scan', status: 'submitted', vendorActionId: 'task-2', submittedAt: ago(EDR_ACTION_SUBMITTED_TIMEOUT_MS + 1) }),
      ], [tenant]];
      h.reconcileAction.mockRejectedValue(connErr('rate_limited'));
      expect(await pollEdrActionStatus('c1', NOW)).toEqual({ checked: 1, settled: 0 });
      expect(h.getActionStatus).not.toHaveBeenCalled();
      expect(settles()).toHaveLength(0);
    });

    it('the row whose read failed still gets the outcome a failed read gets (its own give-up)', async () => {
      h.state.selects = [[connection], [row({ id: 'act-0', requestedAt: ago(EDR_ACTION_UNKNOWN_GIVEUP_MS + 1000) }), row({ id: 'act-1' })], [tenant]];
      h.reconcileAction.mockRejectedValue(connErr('auth', true));
      expect(await pollEdrActionStatus('c1', NOW)).toEqual({ checked: 1, settled: 1 });
      expect(settles()[0]!.set).toMatchObject({ status: 'failed', error: 'outcome_unknown_reissue_manually' });
      expect(JSON.stringify(settles()[0]!.where)).toContain('"act-0"');
    });

    it('a submitted isolate whose live read hit a connection-wide failure does not also query the task', async () => {
      h.state.selects = [[connection], [row({ status: 'submitted', vendorActionId: 'task-1', submittedAt: ago(60_000) })], [tenant]];
      h.reconcileAction.mockRejectedValue(connErr('auth', true));
      await pollEdrActionStatus('c1', NOW);
      expect(h.getActionStatus).not.toHaveBeenCalled();
    });

    it('a connection-wide failure from getActionStatus ends the run too', async () => {
      const scan = (id: string) => row({ id, action: 'scan', status: 'submitted', vendorActionId: `task-${id}`, submittedAt: ago(60_000) });
      h.state.selects = [[connection], [scan('act-0'), scan('act-1'), row({ id: 'act-2' })], [tenant]];
      h.getActionStatus.mockRejectedValue(connErr('auth', true));
      expect(await pollEdrActionStatus('c1', NOW)).toEqual({ checked: 1, settled: 0 });
      expect(h.getActionStatus).toHaveBeenCalledTimes(1);
      expect(h.reconcileAction).not.toHaveBeenCalled();
    });

    it('a full first page that hits the failure does not load the next page', async () => {
      h.state.selects = [[connection], many(50), [tenant], many(50, 50), [tenant]];
      h.reconcileAction.mockRejectedValueOnce(connErr('rate_limited')).mockResolvedValue('unknown');
      expect(await pollEdrActionStatus('c1', NOW)).toEqual({ checked: 1, settled: 0 });
      // connection + page 1 + its tenants: no second page query.
      expect(h.db.select).toHaveBeenCalledTimes(3);
    });

    it.each([
      ['tenant-scoped not_found', new EdrProviderRequestError('not found', { code: 'not_found', reauth: false, scope: 'tenant' })],
      ['operation-scoped upstream_error (5xx / network after retries)', new EdrProviderRequestError('HTTP 503', { code: 'upstream_error', reauth: false, scope: 'operation' })],
      ['a plain Error that carries a connection-like code', Object.assign(new Error('ETIMEDOUT'), { code: 'rate_limited' })],
    ])('a %s does not stop the other rows', async (_label, err) => {
      h.state.selects = [[connection], many(3), [tenant]];
      h.reconcileAction.mockRejectedValueOnce(err).mockResolvedValue('unknown');
      expect(await pollEdrActionStatus('c1', NOW)).toEqual({ checked: 3, settled: 0 });
      expect(h.reconcileAction).toHaveBeenCalledTimes(3);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('left unchanged'), expect.anything());
    });

    it('the breaker lasts one run: the next run reads the vendor again', async () => {
      h.state.selects = [[connection], many(2), [tenant]];
      h.reconcileAction.mockRejectedValueOnce(connErr('rate_limited'));
      await pollEdrActionStatus('c1', NOW);
      expect(h.reconcileAction).toHaveBeenCalledTimes(1);
      h.state.selects = [[connection], many(2), [tenant]];
      h.reconcileAction.mockResolvedValue('unknown');
      expect(await pollEdrActionStatus('c1', NOW)).toEqual({ checked: 2, settled: 0 });
      expect(h.reconcileAction).toHaveBeenCalledTimes(3);
    });
  });

  it('CAS miss (a concurrent dispatch outcome write won) → no audit for that row', async () => {
    arrange([row()]);
    h.reconcileAction.mockResolvedValue('applied');
    h.state.casMiss.add('act-1');
    expect((await pollEdrActionStatus('c1', NOW)).settled).toBe(0);
    expect(h.createAuditLogAsync).not.toHaveBeenCalled();
  });

  it('vendor reads run with no DB context held', async () => {
    arrange([row()]);
    h.reconcileAction.mockImplementation(async () => {
      expect(h.state.held).toBeNull();
      return 'applied';
    });
    await pollEdrActionStatus('c1', NOW);
    expect(h.reconcileAction).toHaveBeenCalledTimes(1);
  });

  it('an inactive or missing connection is a no-op', async () => {
    h.state.selects = [[{ ...connection, isActive: false }]];
    expect(await pollEdrActionStatus('c1', NOW)).toEqual({ checked: 0, settled: 0 });
    h.state.selects = [[]];
    expect(await pollEdrActionStatus('c1', NOW)).toEqual({ checked: 0, settled: 0 });
  });

  it('a row without a stored target cannot be reconciled → unknown (no vendor call)', async () => {
    expect(requestFromRow({ action: 'isolate', payload: null })).toBeNull();
    arrange([row({ payload: {} })]);
    await pollEdrActionStatus('c1', NOW);
    expect(h.reconcileAction).not.toHaveBeenCalled();
  });
});
