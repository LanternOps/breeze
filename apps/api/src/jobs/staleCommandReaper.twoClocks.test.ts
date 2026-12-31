import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * #5128 — the reaper's TWO CLOCKS.
 *
 * `pending` rows carrying a `deliver_by` are on the DELIVERY clock and expire
 * at that instant, no matter what their execution timeout says. Legacy
 * `pending` rows (`deliver_by IS NULL`) and every `sent` row stay on the
 * EXECUTION clock exactly as before. Every terminal UPDATE is a CAS on the
 * OBSERVED `(status, executed_at)`, never `status IN ('pending','sent')`.
 *
 * Kept in its own file so the mock surface can stay small and the CAS/clock
 * assertions read without the 1,000-line fixture set of staleCommandReaper.test.ts.
 */

const {
  selectMock,
  updateMock,
  deviceCommandsTable,
  applyAutomationActionTerminalMock,
  captureExceptionMock,
} = vi.hoisted(() => ({
  selectMock: vi.fn(),
  updateMock: vi.fn(),
  deviceCommandsTable: {
    id: 'device_commands.id',
    type: 'device_commands.type',
    status: 'device_commands.status',
    payload: 'device_commands.payload',
    createdAt: 'device_commands.created_at',
    executedAt: 'device_commands.executed_at',
    completedAt: 'device_commands.completed_at',
    deliverBy: 'device_commands.deliver_by',
    submittedOrgId: 'device_commands.submitted_org_id',
    result: 'device_commands.result',
    deviceId: 'device_commands.device_id',
    uninstallReasons: 'device_commands.uninstall_reasons',
    deviceRemoveExpiresAt: 'device_commands.device_remove_expires_at',
  },
  applyAutomationActionTerminalMock: vi.fn().mockResolvedValue(true),
  captureExceptionMock: vi.fn(),
}));

vi.mock('bullmq', () => ({ Queue: class {}, Worker: class {}, Job: class {} }));

vi.mock('../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db')>();
  return {
    ...actual,
    db: {
      ...actual.db,
      select: (...args: unknown[]) => selectMock(...(args as [])),
      update: (...args: unknown[]) => updateMock(...(args as [])),
    },
  };
});

vi.mock('../db/schema', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db/schema')>();
  return { ...actual, deviceCommands: deviceCommandsTable };
});

vi.mock('../services/redis', () => ({
  getRedisConnection: vi.fn(() => ({})),
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
  isBullMQAvailable: vi.fn(() => true),
}));

vi.mock('../services/sentry', () => ({
  captureException: (...args: unknown[]) => captureExceptionMock(...(args as [])),
}));

vi.mock('../services/automationActionResults', () => ({
  applyAutomationActionTerminal: (...args: unknown[]) =>
    applyAutomationActionTerminalMock(...(args as [])),
}));

import { PgDialect } from 'drizzle-orm/pg-core';
import { fixOutcomes, scriptExecutions } from '../db/schema';
import { endKindOf, propagateTimedOutDeviceCommand, reapStaleDeviceCommands } from './staleCommandReaper';

/**
 * The mocked `deviceCommands` columns are plain strings, not Drizzle Column
 * instances, so they compile to BOUND PARAMETERS. That is what makes the exact
 * shape of a WHERE clause assertable here (the same technique the sibling
 * staleCommandReaper.test.ts uses for the device-remove drain arm).
 */
function compile(whereArg: unknown) {
  return new PgDialect().sqlToQuery(whereArg as never);
}

function selectChain(resolvedValue: unknown) {
  const chain: Record<string, unknown> = {};
  for (const method of ['from', 'innerJoin', 'leftJoin', 'where', 'orderBy', 'limit']) {
    chain[method] = vi.fn(() => Object.assign(Promise.resolve(resolvedValue), chain));
  }
  return Object.assign(Promise.resolve(resolvedValue), chain);
}

type UpdateChain = {
  set: ReturnType<typeof vi.fn>;
  where: ReturnType<typeof vi.fn>;
  returning: ReturnType<typeof vi.fn>;
};

function updateChain(returning: unknown): UpdateChain {
  const chain = {} as UpdateChain;
  chain.set = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.returning = vi.fn(async () => returning);
  return chain;
}

/**
 * Routes `db.update(...)` by TABLE. Only the `device_commands` writes belong to
 * the reaper's own terminal CAS; `propagateTimedOutDeviceCommand` issues
 * further UPDATEs (script_executions, deployment_results, restore_jobs) that
 * would otherwise land on the same spy and make the counts meaningless.
 */
function routeUpdates(returning: unknown): { command: UpdateChain; other: UpdateChain } {
  const command = updateChain(returning);
  const other = updateChain([]);
  updateMock.mockImplementation((table: unknown) => (table === deviceCommandsTable ? command : other));
  return { command, other };
}

const NOW = Date.now();
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** A script command whose EXECUTION timeout (300 s + 5 min grace) lapsed an hour ago. */
const scriptRow = (over: Record<string, unknown> = {}) => ({
  id: 'c1',
  type: 'script',
  payload: { timeoutSeconds: 300 },
  status: 'pending',
  createdAt: new Date(NOW - HOUR),
  executedAt: null,
  deliverBy: null,
  ...over,
});

describe('reapStaleDeviceCommands — two clocks (#5128)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    applyAutomationActionTerminalMock.mockResolvedValue(true);
  });

  it('a pending row with a FUTURE deliver_by is not reaped even though its execution timeout lapsed', async () => {
    selectMock.mockReturnValue(selectChain([scriptRow({ deliverBy: new Date(NOW + 6 * DAY) })]));
    const reaped = await reapStaleDeviceCommands();
    expect(reaped).toBe(0);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('a pending row past deliver_by is failed with the timeout marker + not_delivered_before_deadline', async () => {
    const deliverBy = new Date(NOW - 1000);
    selectMock.mockReturnValue(selectChain([scriptRow({ deliverBy })]));
    const { command: update } = routeUpdates([{ id: 'c1' }]);

    const reaped = await reapStaleDeviceCommands();

    expect(reaped).toBe(1);
    expect(update.set).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        result: expect.objectContaining({
          // `status` STAYS 'timeout' — it is the marker
          // `commandAcceptsAgentResultCondition` keys on to let a genuinely
          // late agent result overwrite a server-side timeout. The clock lives
          // in `reason`/`clock`.
          status: 'timeout',
          reason: 'not_delivered_before_deadline',
          clock: 'delivery',
          timedOutBy: 'server',
        }),
      })
    );
    const setArg = update.set.mock.calls[0]![0] as { result: { error: string } };
    expect(setArg.result.error).toContain(deliverBy.toISOString());
    expect(setArg.result.error).toContain('never delivered');
  });

  it('a lock past its 15-minute deadline is recorded as expired and never sent (#14375)', async () => {
    const deliverBy = new Date(NOW - 1000);
    selectMock.mockReturnValue(selectChain([scriptRow({ type: 'lock', payload: {}, createdAt: new Date(NOW - 16 * 60 * 1000), deliverBy })]));
    const { command: update } = routeUpdates([{ id: 'c1' }]);

    expect(await reapStaleDeviceCommands()).toBe(1);
    const setArg = update.set.mock.calls[0]![0] as { status: string; result: Record<string, unknown> };
    expect(setArg.status).toBe('failed');
    expect(setArg.result).toMatchObject({ status: 'timeout', reason: 'not_delivered_before_deadline', clock: 'delivery' });
    expect(setArg.result.error).toBe(
      `Lock expired: the device did not reconnect before ${deliverBy.toISOString()}, so the lock was never sent`,
    );
  });

  it('a row expired because its delivery was refused reports the refusal, not a reconnect deadline', async () => {
    const deliverBy = new Date(NOW - 1000);
    selectMock.mockReturnValue(selectChain([scriptRow({
      type: 'backup_restore',
      payload: { restoreJobId: 'rj-1' },
      deliverBy,
      result: { deliveryRefusal: 'the storage destination no longer resolves' },
    })]));
    const { command: update } = routeUpdates([{ id: 'c1' }]);

    expect(await reapStaleDeviceCommands()).toBe(1);
    const setArg = update.set.mock.calls[0]![0] as {
      result: { status: string; reason: string; clock: string; error: string };
    };
    expect(setArg.result.status).toBe('timeout');
    expect(setArg.result.clock).toBe('delivery');
    expect(setArg.result.reason).toBe('delivery_refused');
    expect(setArg.result.error).toContain('the storage destination no longer resolves');
    expect(setArg.result.error).not.toContain('did not reconnect');
  });

  it('a legacy pending row whose delivery kept being deferred reports why it was never delivered', async () => {
    selectMock.mockReturnValue(selectChain([scriptRow({
      type: 'backup_restore',
      payload: { restoreJobId: 'rj-1' },
      deliverBy: null,
      result: { deliveryDeferred: "the backup's file list was still being prepared" },
    })]));
    const { command: update } = routeUpdates([{ id: 'c1' }]);

    expect(await reapStaleDeviceCommands()).toBe(1);
    const setArg = update.set.mock.calls[0]![0] as { result: { status: string; reason?: string; error: string } };
    expect(setArg.result.status).toBe('timeout');
    expect(setArg.result.reason).toBe('delivery_deferred');
    expect(setArg.result.error).toContain("the backup's file list was still being prepared");
    expect(setArg.result.error).not.toContain('agent never received');
  });

  it('a legacy pending row (deliver_by NULL) keeps the created_at + execution-timeout rule', async () => {
    selectMock.mockReturnValue(selectChain([scriptRow({ deliverBy: null })]));
    const { command: update } = routeUpdates([{ id: 'c1' }]);

    expect(await reapStaleDeviceCommands()).toBe(1);
    expect(update.set).toHaveBeenCalledWith(
      expect.objectContaining({ result: expect.objectContaining({ status: 'timeout' }) })
    );
    const setArg = update.set.mock.calls[0]![0] as { result: { error: string; reason?: string } };
    expect(setArg.result.error).toContain('agent never received the command');
    expect(setArg.result.reason).toBeUndefined();
  });

  it('a legacy pending row still inside its execution timeout is left alone', async () => {
    selectMock.mockReturnValue(
      selectChain([scriptRow({ deliverBy: null, createdAt: new Date(NOW - 60_000) })])
    );
    expect(await reapStaleDeviceCommands()).toBe(0);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('a sent row still measures from executed_at, and a deliver_by does not shorten it', async () => {
    // The delivery clock stops at the claim: once a row is `sent`, only the
    // execution timeout applies, even though deliver_by has since passed.
    selectMock.mockReturnValue(
      selectChain([
        scriptRow({
          status: 'sent',
          executedAt: new Date(NOW - 60_000),
          deliverBy: new Date(NOW - 30 * 60 * 1000),
        }),
      ])
    );
    expect(await reapStaleDeviceCommands()).toBe(0);
    expect(updateMock).not.toHaveBeenCalled();
  });

  // #9162: the agent takes the restore-point checkpoint on its own 5-minute
  // budget before the script starts, so a stamped (enabled) block extends the
  // execution deadline by that much. 60 s script, sent 8 min ago: past
  // 60 s + 5 min grace, but inside 60 s + 5 min + 5 min.
  it('a sent script with an enabled restore-point block gets the checkpoint budget on top', async () => {
    const executedAt = new Date(NOW - 8 * 60 * 1000);
    selectMock.mockReturnValue(selectChain([scriptRow({
      status: 'sent',
      executedAt,
      payload: { timeoutSeconds: 60, restorePoint: { v: 1, enabled: true } },
    })]));
    expect(await reapStaleDeviceCommands()).toBe(0);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('a sent script with a DISABLED restore-point block keeps the plain deadline', async () => {
    const executedAt = new Date(NOW - 8 * 60 * 1000);
    selectMock.mockReturnValue(selectChain([scriptRow({
      status: 'sent',
      executedAt,
      payload: { timeoutSeconds: 60, restorePoint: { v: 1, enabled: false } },
    })]));
    routeUpdates([{ id: 'c1' }]);
    expect(await reapStaleDeviceCommands()).toBe(1);
  });

  it('a sent row past its execution timeout is failed as timeout, not expired', async () => {
    const executedAt = new Date(NOW - HOUR);
    selectMock.mockReturnValue(
      selectChain([scriptRow({ status: 'sent', executedAt, deliverBy: new Date(NOW - 2 * HOUR) })])
    );
    const { command: update } = routeUpdates([{ id: 'c1' }]);

    expect(await reapStaleDeviceCommands()).toBe(1);
    expect(update.set).toHaveBeenCalledWith(
      expect.objectContaining({ result: expect.objectContaining({ status: 'timeout' }) })
    );
    const setArg = update.set.mock.calls[0]![0] as { result: { error: string } };
    expect(setArg.result.error).toContain('no response from agent');
  });

  // Verify / test restore: the execution budget scales with the snapshot
  // (payload.timeBudgetSeconds, up to 12 h) and runs from executed_at, but
  // these rows carry no deliver_by, so the UNDELIVERED limit stays the 2 h base.
  describe.each(['backup_verify', 'backup_test_restore'])('%s', (type) => {
    const verifyRow = (over: Record<string, unknown> = {}) =>
      scriptRow({ type, payload: { snapshotId: 's1', timeBudgetSeconds: 6 * 3600 }, ...over });

    it('a sent row inside its scaled budget is left alone past the 2h base', async () => {
      selectMock.mockReturnValue(selectChain([verifyRow({
        status: 'sent',
        createdAt: new Date(NOW - 5 * HOUR),
        executedAt: new Date(NOW - 4 * HOUR),
      })]));
      expect(await reapStaleDeviceCommands()).toBe(0);
      expect(updateMock).not.toHaveBeenCalled();
    });

    it('a sent row past its scaled budget is failed as timeout', async () => {
      selectMock.mockReturnValue(selectChain([verifyRow({
        status: 'sent',
        createdAt: new Date(NOW - 7 * HOUR),
        executedAt: new Date(NOW - 6 * HOUR - 60_000),
      })]));
      const { command: update } = routeUpdates([{ id: 'c1' }]);
      expect(await reapStaleDeviceCommands()).toBe(1);
      const setArg = update.set.mock.calls[0]![0] as { result: { error: string } };
      expect(setArg.result.error).toContain('360 minutes');
    });

    it('a sent row without a budget keeps the 2h execution clock', async () => {
      selectMock.mockReturnValue(selectChain([verifyRow({
        payload: { snapshotId: 's1' },
        status: 'sent',
        createdAt: new Date(NOW - 3 * HOUR),
        executedAt: new Date(NOW - 2 * HOUR - 60_000),
      })]));
      routeUpdates([{ id: 'c1' }]);
      expect(await reapStaleDeviceCommands()).toBe(1);
    });

    it('a legacy pending row expires at created_at + 2h even with a 6h budget', async () => {
      selectMock.mockReturnValue(selectChain([verifyRow({
        createdAt: new Date(NOW - 2 * HOUR - 60_000),
      })]));
      const { command: update } = routeUpdates([{ id: 'c1' }]);
      expect(await reapStaleDeviceCommands()).toBe(1);
      const setArg = update.set.mock.calls[0]![0] as { result: { error: string } };
      expect(setArg.result.error).toContain('120 min timeout');
    });

    it('a legacy pending row inside 2h is left alone', async () => {
      selectMock.mockReturnValue(selectChain([verifyRow({
        createdAt: new Date(NOW - HOUR),
      })]));
      expect(await reapStaleDeviceCommands()).toBe(0);
      expect(updateMock).not.toHaveBeenCalled();
    });
  });

  it('the terminal UPDATE is a CAS on the observed pending status, never IN (pending, sent)', async () => {
    selectMock.mockReturnValue(selectChain([scriptRow({ deliverBy: new Date(NOW - 1000) })]));
    const { command: update } = routeUpdates([{ id: 'c1' }]);

    await reapStaleDeviceCommands();

    const { sql: sqlText, params } = compile(update.where.mock.calls[0]![0]);
    // `result` as it was read (here null): a note written since then is left for the next run.
    expect(params).toEqual(['device_commands.id', 'c1', 'device_commands.status', 'pending', 'device_commands.result', null]);
    expect(sqlText).toContain('and');
    expect(sqlText).toMatch(/is not distinct from \$\d+::jsonb/i);
    // The old guard. If this ever comes back, a row claimed between the SELECT
    // and the UPDATE gets failed the instant it was delivered.
    expect(sqlText).not.toMatch(/ in \(/i);
  });

  it('the terminal UPDATE for a sent row fences on the observed executed_at', async () => {
    const executedAt = new Date(NOW - HOUR);
    selectMock.mockReturnValue(selectChain([scriptRow({ status: 'sent', executedAt })]));
    const { command: update } = routeUpdates([{ id: 'c1' }]);

    await reapStaleDeviceCommands();

    const { sql: sqlText, params } = compile(update.where.mock.calls[0]![0]);
    expect(params).toEqual([
      'device_commands.id',
      'c1',
      'device_commands.status',
      'sent',
      'device_commands.executed_at',
      executedAt,
    ]);
    expect(sqlText).not.toMatch(/ in \(/i);
  });

  it('a CAS that matches zero rows (claimed under us) is not counted and does not propagate', async () => {
    selectMock.mockReturnValue(selectChain([scriptRow({ deliverBy: new Date(NOW - 1000) })]));
    routeUpdates([]);

    expect(await reapStaleDeviceCommands()).toBe(0);
    expect(applyAutomationActionTerminalMock).not.toHaveBeenCalled();
  });

  it('mixes the two clocks in one batch: only the genuinely due rows are reaped', async () => {
    selectMock.mockReturnValue(
      selectChain([
        scriptRow({ id: 'due-delivery', deliverBy: new Date(NOW - 1000) }),
        scriptRow({ id: 'waiting', deliverBy: new Date(NOW + 6 * DAY) }),
        scriptRow({ id: 'due-legacy', deliverBy: null }),
        scriptRow({
          id: 'sent-fresh',
          status: 'sent',
          executedAt: new Date(NOW - 60_000),
          deliverBy: null,
        }),
      ])
    );
    const { command: update } = routeUpdates([{ id: 'x' }]);

    expect(await reapStaleDeviceCommands()).toBe(2);
    expect(update.set).toHaveBeenCalledTimes(2);
    // Both carry the `timeout` acceptance marker; `clock` is what separates the
    // delivery expiry from the execution timeout.
    const results = update.set.mock.calls.map(
      (c) => (c[0] as { result: { status: string; clock?: string } }).result
    );
    expect(results.map((r) => r.status)).toEqual(['timeout', 'timeout']);
    expect(results.map((r) => r.clock)).toEqual(['delivery', undefined]);
  });

  it('propagates the delivery expiry with kind="expired" so owning records can distinguish it', async () => {
    selectMock.mockReturnValue(
      selectChain([
        scriptRow({ deliverBy: new Date(NOW - 1000), payload: { executionId: 'exec-1' } }),
      ])
    );
    // One update chain serves the terminal command UPDATE and every propagation
    // UPDATE; only the first is asserted here.
    const { command: update } = routeUpdates([{ id: 'c1' }]);

    expect(await reapStaleDeviceCommands()).toBe(1);
    expect(applyAutomationActionTerminalMock).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'reaper', commandId: 'c1', terminalStatus: 'timed_out' })
    );
  });
  // ── Legacy software_install keeps its retired 7-day queue wait ──────────
  //
  // #5128 folded `software_install` into the 2-hour LONG_TIMEOUT_TYPES tier
  // because its queue wait is now a `deliver_by` deadline. Rows written before
  // the 2026-10-13 migration have no deadline and fall into the legacy branch,
  // where the EXECUTION timeout doubles as the queue wait — so without the
  // carve-out the first reaper pass after deploy would fail a week's worth of
  // legitimately-waiting installs as "agent never received the command".

  const legacyInstall = (over: Record<string, unknown> = {}) => ({
    id: 'si-1',
    type: 'software_install',
    payload: {},
    status: 'pending',
    createdAt: new Date(NOW - 3 * HOUR),
    executedAt: null,
    deliverBy: null,
    ...over,
  });

  it('a legacy pending software_install 3 hours old is NOT reaped, despite the 2 h execution timeout', async () => {
    selectMock.mockReturnValue(selectChain([legacyInstall()]));
    expect(await reapStaleDeviceCommands()).toBe(0);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('a legacy pending software_install 8 days old IS reaped, as a timeout', async () => {
    selectMock.mockReturnValue(selectChain([legacyInstall({ createdAt: new Date(NOW - 8 * DAY) })]));
    const { command: update } = routeUpdates([{ id: 'si-1' }]);

    expect(await reapStaleDeviceCommands()).toBe(1);
    expect(update.set).toHaveBeenCalledWith(
      expect.objectContaining({ result: expect.objectContaining({ status: 'timeout' }) })
    );
    const setArg = update.set.mock.calls[0]![0] as { result: { error: string } };
    expect(setArg.result.error).toContain('agent never received the command');
    // The message reports the clock that was actually applied (7 days), not the
    // 2-hour execution timeout that would have been used without the carve-out.
    expect(setArg.result.error).toContain(`${7 * 24 * 60} min`);
  });

  it('the 7-day carve-out applies ONLY to the legacy branch: a software_install with a deliver_by still expires on it', async () => {
    const deliverBy = new Date(NOW - 1000);
    selectMock.mockReturnValue(selectChain([legacyInstall({ deliverBy, createdAt: new Date(NOW - HOUR) })]));
    const { command: update } = routeUpdates([{ id: 'si-1' }]);

    expect(await reapStaleDeviceCommands()).toBe(1);
    expect(update.set).toHaveBeenCalledWith(
      expect.objectContaining({
        result: expect.objectContaining({ reason: 'not_delivered_before_deadline' }),
      })
    );
  });

  it('the carve-out does not leak to other types: a legacy script row still uses its own timeout', async () => {
    selectMock.mockReturnValue(selectChain([scriptRow({ deliverBy: null })]));
    routeUpdates([{ id: 'c1' }]);
    expect(await reapStaleDeviceCommands()).toBe(1);
  });
});

describe('propagateTimedOutDeviceCommand — fix outcomes learn which clock expired (AI Suggested Fixes I2)', () => {
  beforeEach(() => vi.clearAllMocks());

  /** Routes the script_executions CAS to a winner and captures the fix_outcomes write the inline hook makes. */
  function routeForFixOutcome(): Array<Record<string, unknown>> {
    const outcomeSets: Array<Record<string, unknown>> = [];
    updateMock.mockImplementation((table: unknown) => {
      if (table === scriptExecutions) return updateChain([{ id: 'exec-1' }]);
      if (table === fixOutcomes) {
        const chain = updateChain([{ id: 'o-1' }]);
        chain.set = vi.fn((set: Record<string, unknown>) => { outcomeSets.push(set); return chain; });
        return chain;
      }
      return updateChain([]);
    });
    return outcomeSets;
  }

  it('a delivery-clock expiry (kind=expired) records the attempt as inconclusive script_never_delivered', async () => {
    const outcomeSets = routeForFixOutcome();
    await propagateTimedOutDeviceCommand({
      commandId: 'c1', payload: { executionId: 'exec-1' }, errorMsg: 'never delivered', completedAt: new Date(), kind: 'expired', endKind: 'never_handed_over',
    });
    expect(outcomeSets).toHaveLength(1);
    expect(outcomeSets[0]).toMatchObject({ state: 'inconclusive', stateReason: 'script_never_delivered' });
  });

  it('an execution-clock timeout (delivered, never answered) still counts as a failed attempt', async () => {
    const outcomeSets = routeForFixOutcome();
    await propagateTimedOutDeviceCommand({
      commandId: 'c1', payload: { executionId: 'exec-1' }, errorMsg: 'no response', completedAt: new Date(), kind: 'timeout', endKind: 'no_answer',
    });
    expect(outcomeSets).toHaveLength(1);
    expect(outcomeSets[0]).toMatchObject({ state: 'failed', stateReason: 'script_failed' });
  });
});

describe('the kind of the end of a command', () => {
  // Each text says something else than the kind: no rule may read it.
  it.each([
    ['refused', 'pending', { deliveryRefusal: 'not yet ready, try again' }],
    ['refused', 'pending', { deliveryRefusal: 'no answer', deliveryDeferred: 'first deferred', sentOnce: true }],
    ['deferred', 'pending', { deliveryDeferred: 'refused' }],
    ['deferred', 'pending', { deliveryDeferred: 'Command was never delivered', sentOnce: true }],
    ['never_handed_over', 'pending', null],
    ['never_handed_over', 'pending', { sentOnce: true }],
    ['never_handed_over', 'pending', { error: 'Command was not delivered: refused' }],
    ['no_answer', 'sent', null],
    // Notes of an earlier try stay on a command that was handed over after it.
    ['no_answer', 'sent', { deliveryDeferred: 'never delivered', sentOnce: true }],
    ['no_answer', 'sent', { deliveryRefusal: 'refused' }],
  ])('is %s for a %s command with %j', (kind, status, result) => {
    expect(endKindOf({ status, result })).toBe(kind);
  });
});
