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
  WISP_VERDICT_SETTLE_SECONDS,
  wispVerdictForWatchState,
  type WispPhase1Evidence,
  type WispPhase2Evidence,
  type WispWatchTarget,
} from './serviceVerification';
import { WISP_ZONE_SHIFT_MARGIN_SECONDS } from './serviceChecks';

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
  const base: WispPhase1Evidence = { windowIntact: true, zoneSteady: true, selfRecovered: false, recoveryAt: null, deadlinePassed: false };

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
  it('an offset change across the window outranks a recovery row and ends the wait', () => {
    expect(decideWispPhase1({ ...base, zoneSteady: false, recoveryAt: 'T' }))
      .toEqual({ kind: 'unknown', reason: 'zone_offset_changed' });
    expect(decideWispPhase1({ ...base, zoneSteady: false }))
      .toEqual({ kind: 'unknown', reason: 'zone_offset_changed' });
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
  const base: WispPhase2Evidence = { dueReached: true, windowIntact: true, zoneSteady: true, stoppedInWindow: false, freshRunningEndpoint: true };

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
  it('an offset change across the window is unknown whatever the rows say, once due', () => {
    expect(decideWispPhase2({ ...base, zoneSteady: false })).toEqual({ kind: 'unknown', reason: 'zone_offset_changed' });
    expect(decideWispPhase2({ ...base, zoneSteady: false, stoppedInWindow: true }))
      .toEqual({ kind: 'unknown', reason: 'zone_offset_changed' });
    expect(decideWispPhase2({ ...base, zoneSteady: false, dueReached: false })).toEqual({ kind: 'not_due' });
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
  /** Every row read: one evidence subquery per `FROM wisp_names n` (see `evidenceRows`). */
  function evidenceReads(text: string): string[] {
    return text.split('FROM wisp_names n').slice(1);
  }

  it('phase 1: service rows of one device, org pinned twice, the session frame, the name lower-cased and trimmed on Windows', async () => {
    executed.rows.push([{ window_intact: true, self_recovered: false, recovery_at: null, deadline_passed: false }]);
    await readWispPhase1Evidence(TARGET, 24);
    const q = compiled(0);
    expect(q.sql).toContain(`r.watch_type = 'service'`);
    expect(q.sql).toMatch(/r\.org_id = \$\d+\s+AND d\.org_id = \$\d+/);
    // The column holds the writing session's wall clock: read in that frame, never as UTC.
    expect(q.sql).toContain(`CAST(r."timestamp" AS timestamptz) AS at`);
    expect(q.sql).toContain(`CAST(i.execution_started_at AS timestamp) AS claim_ts`);
    expect(q.sql).not.toContain('AT TIME ZONE');
    // A row stamped after the read's clock (plus the skew) is never recovery.
    expect(q.sql).toMatch(/least\(w\.created_at \+ make_interval\(hours => \$\d+::int\),\s+statement_timestamp\(\) \+ make_interval/);
    // Materialized: an inlined CTE would put the conversion back into the row qual.
    expect(q.sql).toContain('a AS MATERIALIZED (');
    expect(q.sql).toContain('r1 AS MATERIALIZED (');
    expect(q.sql).toContain('d.is_ephemeral = false');
    // The stored names come from a loose index scan and are matched with
    // lower() there; the rows themselves are read by exact stored name.
    expect(q.sql).toMatch(/^\s*WITH RECURSIVE wisp_stored_names/);
    expect(q.sql).toMatch(/r\.name > s\.name ORDER BY r\.name LIMIT 1/);
    expect(q.sql).toMatch(/lower\(btrim\(s\.name\)\) = lower\(\$\d+\)/);
    expect(q.sql).not.toContain('lower(r.name)');
    expect(q.params).toContain('spooler');
    // R2 comes from a later pass: more than 30 s after R1, the first RUNNING row after C.
    expect(q.sql).toMatch(/CAST\(min\(e\.at\) \+ make_interval\(secs => \$\d+::double precision\) AS timestamp\)/);
    expect(q.sql).toMatch(/r\.status = 'running'\s+AND r\."timestamp" > a\.done_ts/);
    // Self-recovery includes a stop the agent's own monitor restarted.
    expect(q.sql).toContain(`(r.status = 'running' OR (r.status = 'stopped' AND r.auto_restart_succeeded IS TRUE))`);
    expect(q.sql).toContain(') AS after_ts');
    expect(q.sql).toContain('r."timestamp" > r1.after_ts');
    expect(q.params).toContain(30);
  });

  it('phase 1: every row read is a bounded range of one stored name (the (device_id, name, "timestamp") index)', async () => {
    executed.rows.push([]);
    await readWispPhase1Evidence(TARGET, 24);
    const reads = evidenceReads(compiled(0).sql);
    expect(reads).toHaveLength(4);
    for (const read of reads) {
      expect(read).toMatch(/r\.device_id = \$\d+ AND r\.name = n\.name/);
      // An upper bound in every read (before the claim, at or before C, at or
      // before the phase-1 deadline): the raw column against a CTE column
      // already on its scale, so the qual is leakproof and the index applies it
      // under row-level security (no function call in the row qual).
      expect(read).toMatch(/r\."timestamp" <=? a\.(claim_ts|done_ts|deadline_ts)\b/);
      expect(read).not.toMatch(/r\."timestamp" [<>]=? \(/);
    }
  });

  it('phase 1 on an exact-rule device compares the name exactly', async () => {
    executed.rows.push([]);
    await readWispPhase1Evidence({ ...TARGET, rule: 'exact' }, 24);
    const q = compiled(0);
    expect(q.sql).toContain('r.name = n.name');
    expect(q.sql).not.toContain('lower(');
    expect(q.sql).not.toContain('wisp_stored_names');
    // Trimmed under every rule (review A1): the name the agent was sent.
    expect(q.params).toContain('Spooler');
    expect(q.params).not.toContain(' Spooler ');
  });

  it('phase 2 never reads a row ingested after due_at', async () => {
    executed.rows.push([{ due_reached: true, window_intact: true, stopped_in_window: false, fresh_running_endpoint: true }]);
    await readWispPhase2Evidence(TARGET);
    const q = compiled(0);
    const reads = evidenceReads(q.sql);
    expect(reads).toHaveLength(3);
    for (const read of reads) {
      expect(read).toMatch(/r\.device_id = \$\d+ AND r\.name = n\.name/);
      expect(read).toMatch(/r\."timestamp" (<= a\.due_ts|< a\.claim_ts)\b/);
      expect(q.sql).toContain('a AS MATERIALIZED (');
      expect(read).not.toMatch(/r\."timestamp" [<>]=? \(/);
    }
  });

  it('phase 2 decides only once due_at + the settle margin has passed', async () => {
    executed.rows.push([{ due_reached: false, window_intact: true, stopped_in_window: false, fresh_running_endpoint: true }]);
    await readWispPhase2Evidence(TARGET);
    const q = compiled(0);
    expect(q.sql).toMatch(/now\(\) >= a\.due \+ make_interval\(secs => \$\d+::double precision\) AS due_reached/);
    expect(q.params).toContain(WISP_VERDICT_SETTLE_SECONDS);
    expect(WISP_VERDICT_SETTLE_SECONDS).toBe(120);
  });

  it('both phases read, in the same statement, whether the zone offset changed from the margin before the claim to the read', async () => {
    executed.rows.push([], []);
    await readWispPhase1Evidence(TARGET, 24);
    await readWispPhase2Evidence(TARGET);
    for (const i of [0, 1]) {
      const q = compiled(i);
      expect(q.sql).toMatch(/\(\(CAST\(statement_timestamp\(\) AS timestamp\) - CAST\(\(i\.execution_started_at - make_interval\(secs => \$\d+::double precision\)\) AS timestamp\)\) = \(statement_timestamp\(\) - \(i\.execution_started_at - make_interval\(secs => \$\d+::double precision\)\)\)\) AS zone_steady/);
      expect(q.sql).toContain('a.zone_steady');
      expect(q.params).toContain(WISP_ZONE_SHIFT_MARGIN_SECONDS);
    }
    expect(WISP_ZONE_SHIFT_MARGIN_SECONDS).toBe(3 * 3600);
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
