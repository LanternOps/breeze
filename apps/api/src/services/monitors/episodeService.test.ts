import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryBuilder } from 'drizzle-orm/pg-core';

/**
 * #5290 — episode state machine unit tests.
 *
 * The fake `tx.select` proxies every chain call onto a REAL drizzle
 * `QueryBuilder`, so `capturedSelectSql` holds the genuinely compiled SQL. That
 * is what makes the `FOR UPDATE` assertion meaningful: a call-shape assertion
 * cannot tell a locking read from a plain one, and the lock is the whole
 * idempotency argument for this service.
 */

interface ChainRecord {
  method: string;
  args: unknown[];
}

const state = vi.hoisted(() => ({
  selectRows: [] as unknown[][],
  insertRows: [] as unknown[][],
  updateRows: [] as unknown[][],
  capturedSelectSql: [] as string[],
  inserts: [] as ChainRecord[][],
  updates: [] as ChainRecord[][],
  /** Date bound values passed to the window query's gte(), in call order. */
  windowCutoffs: [] as Date[],
  /** When set, the NEXT episode insert rejects with this error. */
  insertThrow: null as unknown,
  /**
   * #13815 — rows for the UNLOCKED pre-read of monitor_device_state (the
   * unchanged-evaluation fast path). Routed by compiled SQL, so the locked
   * path's queue (`selectRows`) and `capturedSelectSql` indices are unchanged.
   * Empty (the default) means "no row", which always takes the locked path.
   */
  fastReadRows: [] as unknown[][],
  fastReadSql: [] as string[],
}));

/** Every Date reachable inside a drizzle condition tree, depth-limited. */
function collectDates(node: unknown, depth = 0, seen = new Set<unknown>()): Date[] {
  if (depth > 20 || node === null || typeof node !== 'object') return [];
  if (node instanceof Date) return [node];
  if (seen.has(node)) return [];
  seen.add(node);
  const out: Date[] = [];
  for (const value of Object.values(node as Record<string, unknown>)) {
    out.push(...collectDates(value, depth + 1, seen));
  }
  return out;
}

function makeSelect() {
  return (fields?: unknown) => {
    const qb = new QueryBuilder();
    let real: unknown = fields ? qb.select(fields as never) : qb.select();
    const proxy: unknown = new Proxy(function () {} as unknown as object, {
      get(_t, prop: string) {
        if (prop === 'then') {
          try {
            const compiled = (real as { toSQL(): { sql: string; params: unknown[] } }).toSQL();
            const lowered = compiled.sql.toLowerCase();
            if (lowered.includes('from "monitor_device_state"') && !lowered.includes('for update')) {
              state.fastReadSql.push(lowered);
              const rows = state.fastReadRows.shift() ?? [];
              return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
                Promise.resolve(rows).then(res, rej);
            }
            state.capturedSelectSql.push(lowered);
            // Dates may already be serialised by the time the query compiles,
            // so the cutoff is captured from the `where` condition tree instead
            // (see collectDates below); params are scanned only as a fallback.
            for (const param of compiled.params) {
              if (param instanceof Date) state.windowCutoffs.push(param);
            }
          } catch {
            state.capturedSelectSql.push('');
          }
          const rows = state.selectRows.shift() ?? [];
          return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
            Promise.resolve(rows).then(res, rej);
        }
        return (...args: unknown[]) => {
          // The window query's only Date bound is its started_at cutoff, so
          // capturing it lets a test assert the cutoff VALUE rather than merely
          // that some cutoff exists.
          if (prop === 'where') for (const d of collectDates(args[0])) state.windowCutoffs.push(d);
          const target = real as Record<string, unknown>;
          if (typeof target?.[prop] === 'function') {
            try {
              real = (target[prop] as (...a: unknown[]) => unknown).apply(real, args);
            } catch {
              /* a step the standalone builder cannot model — SQL capture degrades, rows still flow */
            }
          }
          return proxy;
        };
      },
    });
    return proxy;
  };
}

function makeWriter(sink: ChainRecord[][], rowQueue: unknown[][], throwOnSecond = false) {
  return (..._args: unknown[]) => {
    const calls: ChainRecord[] = [];
    sink.push(calls);
    const isEpisodeInsert = throwOnSecond && sink.length === 2;
    const proxy: unknown = new Proxy(function () {} as unknown as object, {
      get(_t, prop: string) {
        if (prop === 'then') {
          if (isEpisodeInsert && state.insertThrow) {
            const err = state.insertThrow;
            state.insertThrow = null;
            return (_res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
              Promise.reject(err).catch(rej);
          }
          const rows = rowQueue.shift() ?? [];
          return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
            Promise.resolve(rows).then(res, rej);
        }
        return (...args: unknown[]) => {
          calls.push({ method: prop, args });
          return proxy;
        };
      },
    });
    return proxy;
  };
}

const { dbMock } = vi.hoisted(() => ({
  dbMock: {
    transaction: vi.fn(),
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
  },
}));

vi.mock('../../db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../db')>()),
  db: dbMock,
}));

import {
  UNCHANGED_EVALUATION_REFRESH_MS,
  recordMonitorEvaluation,
  recordRecoveryObservation,
  detachMonitorFromDevice,
  linkEpisodeAlert,
  recordEpisodeResponse,
} from './episodeService';
import { monitorEpisodes } from '../../db/schema';
import { trackAlertOutboxStaging } from '../alertOutboxStaging';

const MONITOR = '11111111-1111-4111-8111-111111111111';
const DEVICE = '22222222-2222-4222-8222-222222222222';
const ORG = '33333333-3333-4333-8333-333333333333';
const EPISODE = '44444444-4444-4444-8444-444444444444';

function tx() {
  return {
    select: makeSelect(),
    insert: makeWriter(state.inserts, state.insertRows, true),
    update: makeWriter(state.updates, state.updateRows),
  };
}

beforeEach(() => {
  state.selectRows = [];
  state.insertRows = [];
  state.updateRows = [];
  state.capturedSelectSql = [];
  state.inserts = [];
  state.updates = [];
  state.windowCutoffs = [];
  state.insertThrow = null;
  state.fastReadRows = [];
  state.fastReadSql = [];
  dbMock.transaction.mockReset();
  dbMock.transaction.mockImplementation(
    async (cb: (t: ReturnType<typeof tx>) => Promise<unknown>) => cb(tx()),
  );
  // Non-transactional helpers write through the same recorders.
  dbMock.select.mockReset();
  dbMock.insert.mockReset();
  dbMock.update.mockReset();
  dbMock.select.mockImplementation(makeSelect());
  dbMock.insert.mockImplementation(makeWriter(state.inserts, state.insertRows));
  dbMock.update.mockImplementation(makeWriter(state.updates, state.updateRows));
});

function stateRow(overrides: Record<string, unknown> = {}) {
  return {
    monitorId: MONITOR,
    deviceId: DEVICE,
    orgId: ORG,
    currentEpisodeId: null,
    episodesInWindow: 0,
    windowStartedAt: null,
    escalatedAt: null,
    escalationAlertId: null,
    responsesPaused: false,
    resetAt: null,
    resetBy: null,
    lastEvaluatedAt: null,
    lastState: 'unknown',
    ...overrides,
  };
}

function monitor(overrides: Record<string, unknown> = {}) {
  return {
    id: MONITOR,
    recurrenceThreshold: null,
    recurrenceWindowHours: null,
    pauseResponsesOnEscalation: true,
    ...overrides,
  } as never;
}

/** Every `update(...)` chain's `.set(...)` payload, flattened. */
function updateSets(): Record<string, unknown>[] {
  return state.updates
    .map((calls) => calls.find((c) => c.method === 'set')?.args[0])
    .filter((v): v is Record<string, unknown> => !!v);
}

/**
 * Compile the `n`th `update(...)` call's WHERE clause as real SQL, by replaying
 * the captured condition through a standalone `QueryBuilder` SELECT over the
 * same table (a bare builder cannot compile an UPDATE) — same trick as
 * episodeReset.test.ts, adapted for a call-recording (not SQL-compiling)
 * `update` mock.
 */
function compiledUpdateWhereSql(n = 0): string {
  const whereArgs = state.updates[n]?.find((c) => c.method === 'where')?.args[0];
  if (!whereArgs) return '';
  try {
    return new QueryBuilder()
      .select()
      .from(monitorEpisodes)
      .where(whereArgs as never)
      .toSQL()
      .sql.toLowerCase();
  } catch {
    return '';
  }
}

describe('recordMonitorEvaluation', () => {
  it('opens an episode on the first breach and reports episodeOpened', async () => {
    state.selectRows = [[stateRow()]];
    state.insertRows = [[], [{ id: EPISODE, startedAt: new Date() }]];

    const result = await recordMonitorEvaluation({
      monitor: monitor(),
      deviceId: DEVICE,
      orgId: ORG,
      observation: 'breach',
    });

    expect(result.episodeOpened).toBe(true);
    expect(result.episodeId).toBe(EPISODE);
    expect(result.episodeClosed).toBe(false);
  });

  it('does not open a second episode while one is open', async () => {
    state.selectRows = [[stateRow({ currentEpisodeId: EPISODE, lastState: 'breach' })]];
    state.insertRows = [[]];

    const result = await recordMonitorEvaluation({
      monitor: monitor(),
      deviceId: DEVICE,
      orgId: ORG,
      observation: 'breach',
    });

    expect(result.episodeOpened).toBe(false);
    expect(result.episodeId).toBe(EPISODE);
    // Only the upsert insert ran; no episode row was inserted.
    expect(state.inserts).toHaveLength(1);
  });

  it('closes the open episode with end_reason recovered on ok', async () => {
    state.selectRows = [[stateRow({ currentEpisodeId: EPISODE, lastState: 'breach' })]];
    state.insertRows = [[]];

    const result = await recordMonitorEvaluation({
      monitor: monitor(),
      deviceId: DEVICE,
      orgId: ORG,
      observation: 'ok',
    });

    expect(result.episodeClosed).toBe(true);
    expect(result.episodeId).toBeNull();
    const sets = updateSets();
    expect(sets.some((s) => s.endReason === 'recovered' && s.endedAt instanceof Date)).toBe(true);
    expect(sets.some((s) => s.currentEpisodeId === null && s.lastState === 'ok')).toBe(true);
  });

  it('does NOT close an open episode on unknown', async () => {
    state.selectRows = [[stateRow({ currentEpisodeId: EPISODE, lastState: 'breach' })]];
    state.insertRows = [[]];

    const result = await recordMonitorEvaluation({
      monitor: monitor(),
      deviceId: DEVICE,
      orgId: ORG,
      observation: 'unknown',
    });

    expect(result.episodeClosed).toBe(false);
    expect(result.episodeId).toBe(EPISODE);
    expect(updateSets().every((s) => s.endReason === undefined)).toBe(true);
  });

  it('does NOT open an episode on unknown', async () => {
    state.selectRows = [[stateRow()]];
    state.insertRows = [[]];

    const result = await recordMonitorEvaluation({
      monitor: monitor(),
      deviceId: DEVICE,
      orgId: ORG,
      observation: 'unknown',
    });

    expect(result.episodeOpened).toBe(false);
    expect(result.episodeId).toBeNull();
    expect(state.inserts).toHaveLength(1);
    expect(updateSets().some((s) => s.lastState === 'unknown')).toBe(true);
  });

  it('recomputes episodes_in_window from started_at, ignoring episodes older than the window', async () => {
    const now = new Date('2026-09-13T12:00:00Z');
    const oldest = new Date('2026-09-13T02:00:00Z');
    state.selectRows = [
      [stateRow()],
      // The window query is filtered in SQL; these are the rows inside it.
      [{ startedAt: oldest }, { startedAt: new Date('2026-09-13T09:00:00Z') }],
    ];
    state.insertRows = [[], [{ id: EPISODE, startedAt: now }]];

    const result = await recordMonitorEvaluation({
      monitor: monitor({ recurrenceThreshold: 3, recurrenceWindowHours: 24 }),
      deviceId: DEVICE,
      orgId: ORG,
      observation: 'breach',
      now,
    });

    expect(result.episodesInWindow).toBe(2);
    // The count must be bounded in SQL by started_at, not by a client-side filter.
    const windowSql = state.capturedSelectSql[1] ?? '';
    expect(windowSql).toContain('started_at');
    expect(windowSql).toMatch(/>=/);
    expect(updateSets().some((s) => s.windowStartedAt instanceof Date)).toBe(true);
  });

  it('latches when episodes_in_window reaches the threshold', async () => {
    state.selectRows = [
      [stateRow()],
      [{ startedAt: new Date() }, { startedAt: new Date() }, { startedAt: new Date() }],
    ];
    state.insertRows = [[], [{ id: EPISODE, startedAt: new Date() }]];

    const result = await recordMonitorEvaluation({
      monitor: monitor({ recurrenceThreshold: 3, recurrenceWindowHours: 24 }),
      deviceId: DEVICE,
      orgId: ORG,
      observation: 'breach',
    });

    expect(result.latched).toBe(true);
    expect(result.responsesPaused).toBe(true);
    expect(updateSets().some((s) => s.escalatedAt instanceof Date && s.responsesPaused === true)).toBe(true);
  });

  // #13616 — a latch leaves its escalation alert to the outbox drain, so the
  // evaluate-device job must know to drain.
  it('reports outbox staging when it latches, and not when it does not', async () => {
    state.selectRows = [
      [stateRow()],
      [{ startedAt: new Date() }, { startedAt: new Date() }, { startedAt: new Date() }],
    ];
    state.insertRows = [[], [{ id: EPISODE, startedAt: new Date() }]];
    const latching = await trackAlertOutboxStaging(() => recordMonitorEvaluation({
      monitor: monitor({ recurrenceThreshold: 3, recurrenceWindowHours: 24 }),
      deviceId: DEVICE,
      orgId: ORG,
      observation: 'breach',
    }));
    expect(latching.result.latched).toBe(true);
    expect(latching.staged).toBe(true);

    state.selectRows = [[stateRow()], [{ startedAt: new Date() }]];
    state.insertRows = [[], [{ id: EPISODE, startedAt: new Date() }]];
    const quiet = await trackAlertOutboxStaging(() => recordMonitorEvaluation({
      monitor: monitor({ recurrenceThreshold: 3, recurrenceWindowHours: 24 }),
      deviceId: DEVICE,
      orgId: ORG,
      observation: 'breach',
    }));
    expect(quiet.result.latched).toBe(false);
    expect(quiet.result.needsEscalationAlert).toBe(false);
    expect(quiet.staged).toBe(false);
  });

  it('does not re-latch when escalated_at is already set', async () => {
    state.selectRows = [
      [stateRow({ escalatedAt: new Date('2026-09-01T00:00:00Z'), responsesPaused: true })],
      [{ startedAt: new Date() }, { startedAt: new Date() }, { startedAt: new Date() }],
    ];
    state.insertRows = [[], [{ id: EPISODE, startedAt: new Date() }]];

    const result = await recordMonitorEvaluation({
      monitor: monitor({ recurrenceThreshold: 3, recurrenceWindowHours: 24 }),
      deviceId: DEVICE,
      orgId: ORG,
      observation: 'breach',
    });

    expect(result.latched).toBe(false);
    expect(result.responsesPaused).toBe(true);
    expect(updateSets().every((s) => s.escalatedAt === undefined)).toBe(true);
  });

  it('never latches when recurrenceThreshold is null', async () => {
    state.selectRows = [[stateRow()]];
    state.insertRows = [[], [{ id: EPISODE, startedAt: new Date() }]];

    const result = await recordMonitorEvaluation({
      monitor: monitor(),
      deviceId: DEVICE,
      orgId: ORG,
      observation: 'breach',
    });

    expect(result.latched).toBe(false);
    expect(result.episodesInWindow).toBe(0);
    // No window query ran: only the locking state read.
    expect(state.capturedSelectSql).toHaveLength(1);
  });

  it('leaves responsesPaused false when pauseResponsesOnEscalation is false', async () => {
    state.selectRows = [
      [stateRow()],
      [{ startedAt: new Date() }, { startedAt: new Date() }],
    ];
    state.insertRows = [[], [{ id: EPISODE, startedAt: new Date() }]];

    const result = await recordMonitorEvaluation({
      monitor: monitor({
        recurrenceThreshold: 2,
        recurrenceWindowHours: 12,
        pauseResponsesOnEscalation: false,
      }),
      deviceId: DEVICE,
      orgId: ORG,
      observation: 'breach',
    });

    expect(result.latched).toBe(true);
    expect(result.responsesPaused).toBe(false);
  });

  it('floors the recurrence window at reset_at, so a reset really does restart it', async () => {
    const now = new Date('2026-09-13T12:00:00Z');
    const resetAt = new Date('2026-09-13T11:00:00Z');
    state.selectRows = [
      [stateRow({ resetAt })],
      // Only the episodes started AFTER the reset come back; the SQL cutoff is
      // what must enforce that, so assert the compiled predicate too.
      [{ startedAt: new Date('2026-09-13T11:30:00Z') }],
    ];
    state.insertRows = [[], [{ id: EPISODE, startedAt: now }]];

    const result = await recordMonitorEvaluation({
      monitor: monitor({ recurrenceThreshold: 3, recurrenceWindowHours: 24 }),
      deviceId: DEVICE,
      orgId: ORG,
      observation: 'breach',
      now,
    });

    // Without the reset floor the 24h cutoff would be 2026-09-12T12:00:00Z and
    // every pre-reset episode would still be counted — re-latching on the very
    // next breach and making the human reset useless.
    expect(state.windowCutoffs[0]?.getTime()).toBe(resetAt.getTime());
    expect(result.episodesInWindow).toBe(1);
    expect(result.latched).toBe(false);
  });

  it('uses the plain window cutoff when the pair has never been reset', async () => {
    const now = new Date('2026-09-13T12:00:00Z');
    state.selectRows = [[stateRow()], [{ startedAt: now }]];
    state.insertRows = [[], [{ id: EPISODE, startedAt: now }]];

    await recordMonitorEvaluation({
      monitor: monitor({ recurrenceThreshold: 3, recurrenceWindowHours: 24 }),
      deviceId: DEVICE,
      orgId: ORG,
      observation: 'breach',
      now,
    });

    expect(state.windowCutoffs[0]?.getTime()).toBe(
      new Date('2026-09-12T12:00:00Z').getTime(),
    );
  });

  it('adopts the existing episode without recording an extra insertion', async () => {
    state.selectRows = [[stateRow()], [{ id: EPISODE }]];
    state.insertRows = [[], []];

    const result = await recordMonitorEvaluation({
      monitor: monitor(),
      deviceId: DEVICE,
      orgId: ORG,
      observation: 'breach',
    });

    expect(result.episodeId).toBe(EPISODE);
    expect(result.episodeOpened).toBe(false);
    expect(state.inserts[1]!.some(call => call.method === 'onConflictDoNothing')).toBe(true);
  });

  it('rethrows an insert error that is NOT a unique violation', async () => {
    state.selectRows = [[stateRow()]];
    state.insertRows = [[]];
    state.insertThrow = Object.assign(new Error('connection lost'), { code: '08006' });

    await expect(
      recordMonitorEvaluation({
        monitor: monitor(),
        deviceId: DEVICE,
        orgId: ORG,
        observation: 'breach',
      }),
    ).rejects.toThrow('connection lost');
  });

  it('reports that the latch needs its alert when escalated_at is set but the alert id is not', async () => {
    state.selectRows = [
      [stateRow({ escalatedAt: new Date('2026-09-13T11:00:00Z'), escalationAlertId: null, responsesPaused: true })],
      [{ startedAt: new Date() }, { startedAt: new Date() }, { startedAt: new Date() }],
    ];
    state.insertRows = [[], [{ id: EPISODE, startedAt: new Date() }]];

    const result = await recordMonitorEvaluation({
      monitor: monitor({ recurrenceThreshold: 3, recurrenceWindowHours: 24 }),
      deviceId: DEVICE,
      orgId: ORG,
      observation: 'breach',
    });

    // Not a re-latch — the state is untouched — but the requires-human alert
    // never got created, so the sweep must retry it.
    expect(result.latched).toBe(false);
    expect(result.needsEscalationAlert).toBe(true);
  });

  it('reports outbox staging when the latch still needs its alert (#13616)', async () => {
    state.selectRows = [
      [stateRow({ escalatedAt: new Date('2026-09-13T11:00:00Z'), escalationAlertId: null, responsesPaused: true })],
      [{ startedAt: new Date() }, { startedAt: new Date() }, { startedAt: new Date() }],
    ];
    state.insertRows = [[], [{ id: EPISODE, startedAt: new Date() }]];

    const { result, staged } = await trackAlertOutboxStaging(() => recordMonitorEvaluation({
      monitor: monitor({ recurrenceThreshold: 3, recurrenceWindowHours: 24 }),
      deviceId: DEVICE,
      orgId: ORG,
      observation: 'breach',
    }));

    expect(result.needsEscalationAlert).toBe(true);
    expect(staged).toBe(true);
  });

  it('asks for the escalation alert on a CONTINUING breach too, not just a new episode', async () => {
    // The latch fires as an episode OPENS, so the pair is left with an open
    // episode immediately afterwards. If only the new-episode branch reported
    // needsEscalationAlert, a device stuck in continuous breach whose alert
    // failed would wait for a recover + re-breach before anything retried it.
    state.selectRows = [
      [stateRow({
        currentEpisodeId: EPISODE,
        lastState: 'breach',
        escalatedAt: new Date('2026-09-13T11:00:00Z'),
        escalationAlertId: null,
        responsesPaused: true,
      })],
    ];
    state.insertRows = [[]];

    const result = await recordMonitorEvaluation({
      monitor: monitor({ recurrenceThreshold: 3, recurrenceWindowHours: 24 }),
      deviceId: DEVICE,
      orgId: ORG,
      observation: 'breach',
    });

    expect(result.episodeOpened).toBe(false);
    expect(result.episodeId).toBe(EPISODE);
    expect(result.needsEscalationAlert).toBe(true);
    // Still not a re-latch: the state is untouched.
    expect(result.latched).toBe(false);
    expect(updateSets().every((s) => s.escalatedAt === undefined)).toBe(true);
  });

  it('does not ask for an escalation alert on a continuing breach once one exists', async () => {
    state.selectRows = [
      [stateRow({
        currentEpisodeId: EPISODE,
        lastState: 'breach',
        escalatedAt: new Date(),
        escalationAlertId: 'alert-1',
        responsesPaused: true,
      })],
    ];
    state.insertRows = [[]];

    const result = await recordMonitorEvaluation({
      monitor: monitor({ recurrenceThreshold: 3, recurrenceWindowHours: 24 }),
      deviceId: DEVICE,
      orgId: ORG,
      observation: 'breach',
    });

    expect(result.needsEscalationAlert).toBe(false);
  });

  it('does not ask for an escalation alert once one exists', async () => {
    state.selectRows = [
      [stateRow({ escalatedAt: new Date(), escalationAlertId: 'alert-1', responsesPaused: true })],
      [{ startedAt: new Date() }, { startedAt: new Date() }, { startedAt: new Date() }],
    ];
    state.insertRows = [[], [{ id: EPISODE, startedAt: new Date() }]];

    const result = await recordMonitorEvaluation({
      monitor: monitor({ recurrenceThreshold: 3, recurrenceWindowHours: 24 }),
      deviceId: DEVICE,
      orgId: ORG,
      observation: 'breach',
    });

    expect(result.needsEscalationAlert).toBe(false);
  });

  it('takes FOR UPDATE on the state row before reading it', async () => {
    state.selectRows = [[stateRow()]];
    state.insertRows = [[]];

    await recordMonitorEvaluation({
      monitor: monitor(),
      deviceId: DEVICE,
      orgId: ORG,
      observation: 'ok',
    });

    expect(state.capturedSelectSql[0]).toMatch(/for update/i);
    expect(state.capturedSelectSql[0]).toContain('monitor_device_state');
  });

  it('always writes the DEVICE org onto the upserted state row', async () => {
    state.selectRows = [[stateRow()]];
    state.insertRows = [[]];

    await recordMonitorEvaluation({
      monitor: monitor(),
      deviceId: DEVICE,
      orgId: ORG,
      observation: 'ok',
    });

    const values = state.inserts[0]!.find((c) => c.method === 'values')?.args[0] as Record<
      string,
      unknown
    >;
    expect(values.orgId).toBe(ORG);
    expect(values.deviceId).toBe(DEVICE);
  });
});

describe('detachMonitorFromDevice', () => {
  it('closes the open episode with end_reason monitor_detached and clears current_episode_id', async () => {
    state.updateRows = [[{ id: EPISODE }], []];

    await detachMonitorFromDevice(MONITOR, DEVICE);

    const sets = updateSets();
    expect(sets.some((s) => s.endReason === 'monitor_detached')).toBe(true);
    expect(sets.some((s) => s.currentEpisodeId === null)).toBe(true);
  });

  it('is a no-op when no episode is open', async () => {
    state.updateRows = [[]];

    await detachMonitorFromDevice(MONITOR, DEVICE);

    // Only the episode-close attempt ran; no state write followed it.
    expect(state.updates).toHaveLength(1);
  });
});

describe('linkEpisodeAlert', () => {
  it('stamps the alert id onto the episode', async () => {
    state.updateRows = [[]];

    await linkEpisodeAlert(EPISODE, 'alert-1');

    expect(updateSets()[0]?.alertId).toBe('alert-1');
  });
});

describe('recordEpisodeResponse', () => {
  it('guards a queued write so it cannot walk a terminal outcome backwards', async () => {
    state.updateRows = [[]];

    await recordEpisodeResponse({ monitorId: MONITOR, deviceId: DEVICE, outcome: 'queued' });

    const sql = compiledUpdateWhereSql();
    expect(sql).toContain('response_outcome');
    expect(sql).toMatch(/response_outcome"? is null or .*response_outcome"? = 'queued'/);
  });

  it('does NOT guard a completed write', async () => {
    state.updateRows = [[]];

    await recordEpisodeResponse({ monitorId: MONITOR, deviceId: DEVICE, outcome: 'completed' });

    expect(compiledUpdateWhereSql()).not.toMatch(/is null or/);
  });

  it('does NOT guard a failed write', async () => {
    state.updateRows = [[]];

    await recordEpisodeResponse({ monitorId: MONITOR, deviceId: DEVICE, outcome: 'failed' });

    expect(compiledUpdateWhereSql()).not.toMatch(/is null or/);
  });

  it('writes response_run_id only when runId is provided', async () => {
    state.updateRows = [[]];

    await recordEpisodeResponse({
      monitorId: MONITOR,
      deviceId: DEVICE,
      outcome: 'completed',
      runId: 'run-1',
    });

    expect(updateSets()[0]?.responseRunId).toBe('run-1');
  });

  it('omits response_run_id when runId is not provided', async () => {
    state.updateRows = [[]];

    await recordEpisodeResponse({ monitorId: MONITOR, deviceId: DEVICE, outcome: 'completed' });

    expect(updateSets()[0]).not.toHaveProperty('responseRunId');
  });

  it('scopes the update to the OPEN episode for the (monitor, device) pair', async () => {
    state.updateRows = [[]];

    await recordEpisodeResponse({ monitorId: MONITOR, deviceId: DEVICE, outcome: 'completed' });

    const sql = compiledUpdateWhereSql();
    expect(sql).toMatch(/"monitor_id" = \$/);
    expect(sql).toMatch(/"device_id" = \$/);
    expect(sql).toMatch(/"ended_at" is null/);
  });
});

describe('recordRecoveryObservation', () => {
  it('loads the monitor and closes the breach episode with an ok observation for the device org', async () => {
    state.selectRows = [[monitor()], [stateRow({ currentEpisodeId: EPISODE, lastState: 'breach' })]];

    await recordRecoveryObservation(MONITOR, DEVICE, ORG);

    expect(state.capturedSelectSql[0]).toContain('"monitor_definitions"');
    expect(state.capturedSelectSql[0]).toContain('"monitor_definitions"."id" =');
    expect(updateSets()).toEqual(expect.arrayContaining([
      expect.objectContaining({ endReason: 'recovered', endedAt: expect.any(Date) }),
      expect.objectContaining({ lastState: 'ok', currentEpisodeId: null }),
    ]));
    expect(state.inserts[0]?.find(call => call.method === 'values')?.args[0]).toEqual({
      monitorId: MONITOR, deviceId: DEVICE, orgId: ORG,
    });
  });

  it('returns silently when the monitor is missing', async () => {
    state.selectRows = [[]];

    await expect(recordRecoveryObservation(MONITOR, DEVICE, ORG)).resolves.toBeUndefined();

    expect(dbMock.transaction).not.toHaveBeenCalled();
    expect(state.updates).toEqual([]);
  });
});

/**
 * #13815 — an evaluation that changes nothing must not take the row lock or
 * write the state row every minute. The pre-read runs without FOR UPDATE; only
 * a stale `last_evaluated_at` is refreshed, by one guarded UPDATE.
 */
describe('recordMonitorEvaluation — unchanged evaluation fast path (#13815)', () => {
  const NOW = new Date('2026-12-11T12:00:00Z');
  const FRESH = new Date(NOW.getTime() - 60 * 1000);
  const STALE = new Date(NOW.getTime() - UNCHANGED_EVALUATION_REFRESH_MS - 1000);
  const ALERT = '55555555-5555-4555-8555-555555555555';

  function evaluate(observation: 'ok' | 'breach' | 'unknown', over: Record<string, unknown> = {}) {
    return recordMonitorEvaluation({
      monitor: monitor(over),
      deviceId: DEVICE,
      orgId: ORG,
      observation,
      now: NOW,
    });
  }

  /** The locked path ran: the upsert insert and the FOR UPDATE read. */
  function lockedPathRan(): boolean {
    return state.inserts.length > 0 && state.capturedSelectSql.some((s) => s.includes('for update'));
  }

  it('sets the refresh interval to ten minutes', () => {
    expect(UNCHANGED_EVALUATION_REFRESH_MS).toBe(10 * 60 * 1000);
  });

  it('ok → ok with no open episode and a fresh last_evaluated_at writes nothing and takes no lock', async () => {
    state.fastReadRows = [[stateRow({ lastState: 'ok', lastEvaluatedAt: FRESH, episodesInWindow: 2, responsesPaused: true })]];

    const result = await evaluate('ok');

    expect(result).toEqual({
      episodeId: null,
      episodeOpened: false,
      episodeClosed: false,
      episodesInWindow: 2,
      latched: false,
      needsEscalationAlert: false,
      responsesPaused: true,
    });
    expect(state.inserts).toEqual([]);
    expect(state.updates).toEqual([]);
    expect(state.capturedSelectSql).toEqual([]);
    // The pre-read itself is unlocked and scoped to the pair.
    expect(state.fastReadSql).toHaveLength(1);
    expect(state.fastReadSql[0]).not.toContain('for update');
    expect(state.fastReadSql[0]).toContain('"monitor_device_state"."monitor_id" =');
    expect(state.fastReadSql[0]).toContain('"monitor_device_state"."device_id" =');
  });

  it('unknown → unknown with no open episode writes nothing and takes no lock', async () => {
    state.fastReadRows = [[stateRow({ lastState: 'unknown', lastEvaluatedAt: FRESH })]];

    const result = await evaluate('unknown');

    expect(result.episodeId).toBeNull();
    expect(result.episodeOpened).toBe(false);
    expect(result.episodeClosed).toBe(false);
    expect(state.inserts).toEqual([]);
    expect(state.updates).toEqual([]);
    expect(lockedPathRan()).toBe(false);
  });

  it('refreshes a stale last_evaluated_at with ONE guarded UPDATE and nothing else', async () => {
    state.fastReadRows = [[stateRow({ lastState: 'ok', lastEvaluatedAt: STALE })]];

    await evaluate('ok');

    expect(state.inserts).toEqual([]);
    expect(lockedPathRan()).toBe(false);
    expect(state.updates).toHaveLength(1);
    // Only the evaluation time moves: never the state, the episode or the latch.
    expect(updateSets()).toEqual([{ lastEvaluatedAt: NOW, updatedAt: NOW }]);
    const where = compiledUpdateWhereSql(0);
    expect(where).toContain('"monitor_device_state"."monitor_id" =');
    expect(where).toContain('"monitor_device_state"."device_id" =');
    // Guarded on the state it read, so a concurrent transition is never stamped.
    expect(where).toContain('"monitor_device_state"."last_state" =');
    expect(where).toContain('"monitor_device_state"."current_episode_id" is null');
    expect(where).toMatch(/"monitor_device_state"."last_evaluated_at" is null or "monitor_device_state"."last_evaluated_at" </);
  });

  it('refreshes when last_evaluated_at was never set', async () => {
    state.fastReadRows = [[stateRow({ lastState: 'unknown', lastEvaluatedAt: null })]];

    await evaluate('unknown');

    expect(updateSets()).toEqual([{ lastEvaluatedAt: NOW, updatedAt: NOW }]);
    expect(lockedPathRan()).toBe(false);
  });

  it('does not refresh at exactly the interval (strictly older only)', async () => {
    const exactly = new Date(NOW.getTime() - UNCHANGED_EVALUATION_REFRESH_MS);
    state.fastReadRows = [[stateRow({ lastState: 'ok', lastEvaluatedAt: exactly })]];

    await evaluate('ok');

    expect(state.updates).toEqual([]);
  });

  it('binds the refresh cutoff to now minus the interval', async () => {
    state.fastReadRows = [[stateRow({ lastState: 'ok', lastEvaluatedAt: STALE })]];

    await evaluate('ok');

    const whereArgs = state.updates[0]?.find((c) => c.method === 'where')?.args[0];
    expect(collectDates(whereArgs).map((d) => d.getTime())).toEqual([
      NOW.getTime() - UNCHANGED_EVALUATION_REFRESH_MS,
    ]);
  });

  it('does not refresh before the interval has passed', async () => {
    const justInside = new Date(NOW.getTime() - UNCHANGED_EVALUATION_REFRESH_MS + 1000);
    state.fastReadRows = [[stateRow({ lastState: 'ok', lastEvaluatedAt: justInside })]];

    await evaluate('ok');

    expect(state.updates).toEqual([]);
  });

  describe('takes the locked path whenever something can change', () => {
    const cases: Array<{ name: string; row: Record<string, unknown> | null; observation: 'ok' | 'breach' | 'unknown' }> = [
      { name: 'no state row yet', row: null, observation: 'ok' },
      { name: 'ok with an open episode (closes it)', row: { lastState: 'ok', currentEpisodeId: EPISODE }, observation: 'ok' },
      { name: 'breach → ok', row: { lastState: 'breach', currentEpisodeId: EPISODE }, observation: 'ok' },
      { name: 'unknown → ok', row: { lastState: 'unknown' }, observation: 'ok' },
      { name: 'ok → breach (opens an episode)', row: { lastState: 'ok' }, observation: 'breach' },
      { name: 'breach with no open episode (opens or adopts one)', row: { lastState: 'breach', currentEpisodeId: null }, observation: 'breach' },
      { name: 'unknown → breach with an open episode', row: { lastState: 'unknown', currentEpisodeId: EPISODE }, observation: 'breach' },
      { name: 'breach → unknown', row: { lastState: 'breach', currentEpisodeId: EPISODE }, observation: 'unknown' },
      { name: 'unknown → unknown with an open episode', row: { lastState: 'unknown', currentEpisodeId: EPISODE }, observation: 'unknown' },
      // Every breach locks, even a continuing one: an unlocked read could hand
      // the caller an episode a concurrent recovery is closing.
      { name: 'breach → breach with the episode already open', row: { lastState: 'breach', currentEpisodeId: EPISODE }, observation: 'breach' },
      {
        name: 'breach → breach on an escalated pair whose alert exists',
        row: { lastState: 'breach', currentEpisodeId: EPISODE, escalatedAt: new Date('2026-12-11T10:00:00Z'), escalationAlertId: ALERT },
        observation: 'breach',
      },
      {
        name: 'breach → breach with the escalation alert still owed',
        row: { lastState: 'breach', currentEpisodeId: EPISODE, escalatedAt: new Date('2026-12-11T10:00:00Z'), escalationAlertId: null },
        observation: 'breach',
      },
    ];

    for (const c of cases) {
      it(c.name, async () => {
        const row = c.row ? stateRow({ lastEvaluatedAt: FRESH, ...c.row }) : null;
        state.fastReadRows = [row ? [row] : []];
        state.selectRows = [[row ?? stateRow()], [{ id: EPISODE }]];
        state.insertRows = [[], [{ id: EPISODE, startedAt: NOW }]];

        await evaluate(c.observation);

        expect(lockedPathRan()).toBe(true);
      });
    }

    it('a breach does not even run the unlocked pre-read', async () => {
      state.selectRows = [[stateRow({ lastState: 'breach', currentEpisodeId: EPISODE })]];
      state.insertRows = [[]];

      await evaluate('breach');

      expect(state.fastReadSql).toEqual([]);
      expect(lockedPathRan()).toBe(true);
    });

    it('and reports the owed escalation alert from there', async () => {
      const row = stateRow({
        lastState: 'breach', currentEpisodeId: EPISODE, lastEvaluatedAt: FRESH,
        escalatedAt: new Date('2026-12-11T10:00:00Z'), escalationAlertId: null, responsesPaused: true,
      });
      state.fastReadRows = [[row]];
      state.selectRows = [[row]];
      state.insertRows = [[]];

      const { result, staged } = await trackAlertOutboxStaging(() => evaluate('breach'));

      expect(result.needsEscalationAlert).toBe(true);
      expect(staged).toBe(true);
    });
  });

  // The fast path must return EXACTLY what the locked path returns for the
  // same stored row and observation — field by field — or a caller would act
  // differently depending on which path ran.
  describe('returns the same result as the locked path', () => {
    const rows: Array<{ name: string; row: Record<string, unknown>; observation: 'ok' | 'breach' | 'unknown' }> = [
      { name: 'ok → ok', row: { lastState: 'ok', episodesInWindow: 1, responsesPaused: true }, observation: 'ok' },
      { name: 'unknown → unknown', row: { lastState: 'unknown', episodesInWindow: 2 }, observation: 'unknown' },
      {
        name: 'ok → ok on an escalated, paused pair',
        row: {
          lastState: 'ok', episodesInWindow: 3, responsesPaused: true,
          escalatedAt: new Date('2026-12-11T10:00:00Z'), escalationAlertId: ALERT,
        },
        observation: 'ok',
      },
      {
        name: 'unknown → unknown on an escalated pair whose alert is owed',
        row: { lastState: 'unknown', escalatedAt: new Date('2026-12-11T10:00:00Z'), escalationAlertId: null, responsesPaused: true },
        observation: 'unknown',
      },
    ];

    for (const r of rows) {
      it(r.name, async () => {
        const row = stateRow({ lastEvaluatedAt: FRESH, ...r.row });
        const over = { recurrenceThreshold: 3, recurrenceWindowHours: 24 };

        state.fastReadRows = [[row]];
        const fast = await evaluate(r.observation, over);
        expect(lockedPathRan()).toBe(false);

        // Same row, but the pre-read sees nothing: the locked path answers.
        state.inserts = [];
        state.capturedSelectSql = [];
        state.fastReadRows = [[]];
        state.selectRows = [[row]];
        state.insertRows = [[]];
        const locked = await evaluate(r.observation, over);
        expect(lockedPathRan()).toBe(true);

        expect(fast).toEqual(locked);
      });
    }
  });
});
