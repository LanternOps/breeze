/**
 * #12956 W02 Task 8 — the decisions and the compiled SQL of Wisp service
 * verification. The behaviour on real rows is `wispFixWatch.integration`;
 * this file pins the decision order and the statement shapes a reviewer
 * relies on (UTC conversion, the bound at due_at, the org pinned on both
 * sides, service rows only, the name rule).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const executed = vi.hoisted(() => ({ statements: [] as unknown[], rows: [] as unknown[][] }));
vi.mock('../../db', () => ({
  db: {
    execute: vi.fn(async (statement: unknown) => {
      executed.statements.push(statement);
      return executed.rows.shift() ?? [];
    }),
  },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
  getCurrentDbAccessContext: vi.fn(() => ({ scope: 'system' })),
}));

import {
  decideWispPhase1,
  decideWispPhase2,
  readWispPhase1Evidence,
  readWispPhase2Evidence,
  stampWispVerdict,
  wispVerdictForWatchState,
  type WispPhase1Evidence,
  type WispPhase2Evidence,
  type WispWatchTarget,
} from './serviceVerification';

const dialect = new PgDialect();
function compiled(i: number): { sql: string; params: unknown[] } {
  return dialect.sqlToQuery(executed.statements[i] as SQL);
}

const TARGET: WispWatchTarget = {
  watchId: '00000000-0000-4000-8000-0000000000a1',
  orgId: '00000000-0000-4000-8000-0000000000a2',
  intentId: '00000000-0000-4000-8000-0000000000a3',
  deviceId: '00000000-0000-4000-8000-0000000000a4',
  serviceName: ' Spooler ',
  rule: 'case_insensitive',
  opKey: 'manage_services:restart',
};

beforeEach(() => {
  executed.statements = [];
  executed.rows = [];
});

describe('decideWispPhase1', () => {
  const base: WispPhase1Evidence = { windowIntact: true, selfRecovered: false, recoveryAt: null, deadlinePassed: false };

  it('waits with no recovery row before the deadline', () => {
    expect(decideWispPhase1(base)).toEqual({ kind: 'wait' });
  });
  it('records the recovery row', () => {
    expect(decideWispPhase1({ ...base, recoveryAt: 'T' })).toEqual({ kind: 'recovered', recoveryAt: 'T' });
  });
  it('a touched window outranks a recovery row', () => {
    expect(decideWispPhase1({ ...base, windowIntact: false, recoveryAt: 'T' }))
      .toEqual({ kind: 'unknown', reason: 'window_touched' });
  });
  it('self-recovery outranks a recovery row', () => {
    expect(decideWispPhase1({ ...base, selfRecovered: true, recoveryAt: 'T' }))
      .toEqual({ kind: 'unknown', reason: 'self_recovered' });
  });
  it('a recovery row found late still counts (it lies inside the deadline by construction)', () => {
    expect(decideWispPhase1({ ...base, recoveryAt: 'T', deadlinePassed: true }))
      .toEqual({ kind: 'recovered', recoveryAt: 'T' });
  });
  it('no recovery by the deadline → timed out', () => {
    expect(decideWispPhase1({ ...base, deadlinePassed: true })).toEqual({ kind: 'timed_out' });
  });
  it('nothing to grade → unknown', () => {
    expect(decideWispPhase1(null)).toEqual({ kind: 'unknown', reason: 'ungradeable' });
  });
});

describe('decideWispPhase2', () => {
  const base: WispPhase2Evidence = { dueReached: true, windowIntact: true, stoppedInWindow: false, freshRunningEndpoint: true };

  it('held', () => expect(decideWispPhase2(base)).toEqual({ kind: 'held' }));
  it('a stopped row in the window → did_not_hold', () => {
    expect(decideWispPhase2({ ...base, stoppedInWindow: true })).toEqual({ kind: 'did_not_hold' });
  });
  it('nothing is decided before due_at', () => {
    expect(decideWispPhase2({ ...base, dueReached: false, stoppedInWindow: true })).toEqual({ kind: 'not_due' });
  });
  it('a touched window is unknown whatever the rows say', () => {
    expect(decideWispPhase2({ ...base, windowIntact: false })).toEqual({ kind: 'unknown', reason: 'window_touched' });
    expect(decideWispPhase2({ ...base, windowIntact: false, stoppedInWindow: true }))
      .toEqual({ kind: 'unknown', reason: 'window_touched' });
  });
  it('no fresh running endpoint → unknown', () => {
    expect(decideWispPhase2({ ...base, freshRunningEndpoint: false })).toEqual({ kind: 'unknown', reason: 'no_fresh_running' });
  });
  it('nothing to grade → unknown', () => {
    expect(decideWispPhase2(null)).toEqual({ kind: 'unknown', reason: 'ungradeable' });
  });
});

describe('wispVerdictForWatchState', () => {
  it('maps the three terminal watch states the trigger accepts', () => {
    expect(wispVerdictForWatchState('held_qualified')).toBe('held');
    expect(wispVerdictForWatchState('recurred')).toBe('did_not_hold');
    expect(wispVerdictForWatchState('inconclusive')).toBe('unknown');
  });
});

describe('the statements', () => {
  it('phase 1: service rows of one device, org pinned twice, UTC, the name lower-cased and trimmed on Windows', async () => {
    executed.rows.push([{ window_intact: true, self_recovered: false, recovery_at: null, deadline_passed: false }]);
    await readWispPhase1Evidence(TARGET, 24);
    const q = compiled(0);
    expect(q.sql).toContain(`r.watch_type = 'service'`);
    expect(q.sql).toMatch(/r\.org_id = \$\d+\s+AND d\.org_id = \$\d+/);
    expect(q.sql).toContain(`(r."timestamp" AT TIME ZONE 'UTC') AS at`);
    expect(q.sql).toContain('d.is_ephemeral = false');
    expect(q.sql).toContain('lower(r.name) = $');
    expect(q.params).toContain('spooler');
    // R2 comes from a later pass: more than 30 s after R1.
    expect(q.sql).toMatch(/ev\.at > r1\.at \+ make_interval\(secs => \$\d+::double precision\)/);
    expect(q.params).toContain(30);
  });

  it('phase 1 on an exact-rule device compares the name exactly', async () => {
    executed.rows.push([]);
    await readWispPhase1Evidence({ ...TARGET, rule: 'exact' }, 24);
    const q = compiled(0);
    expect(q.sql).toContain('r.name = $');
    expect(q.sql).not.toContain('lower(r.name)');
    expect(q.params).toContain(' Spooler ');
  });

  it('phase 2 never reads a row ingested after due_at', async () => {
    executed.rows.push([{ due_reached: true, window_intact: true, stopped_in_window: false, fresh_running_endpoint: true }]);
    await readWispPhase2Evidence(TARGET);
    const q = compiled(0);
    expect(q.sql).toContain(`(r."timestamp" AT TIME ZONE 'UTC') <= (SELECT a.due FROM a)`);
    expect(q.sql).toContain('now() >= a.due');
  });

  it('nothing is read for an attempt with no device or no name', async () => {
    await expect(readWispPhase1Evidence({ ...TARGET, deviceId: null }, 24)).resolves.toBeNull();
    await expect(readWispPhase2Evidence({ ...TARGET, serviceName: null })).resolves.toBeNull();
    expect(executed.statements).toHaveLength(0);
  });

  it('a stamp that writes no row throws (and so rolls back the watch CAS)', async () => {
    executed.rows.push([]);
    await expect(stampWispVerdict(TARGET, 'held')).rejects.toThrow(/was not stamped/);
  });
});
