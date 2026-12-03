/**
 * #12956 W03b (plan D8, B14, B15): the history judgment's order and its
 * bounds over stubbed reads. The rows, the hold window and the real device
 * move are proven on a live database in
 * __tests__/integration/wispEffectHistory.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const state = vi.hoisted(() => ({
  answers: [] as unknown[][],
  texts: [] as string[],
  credited: true,
}));

vi.mock('../../db', () => ({
  db: {
    execute: async (statement: unknown) => {
      state.texts.push(statement as never);
      return state.answers.shift() ?? [];
    },
  },
  getCurrentDbAccessContext: () => ({ scope: 'system' }),
  runOutsideDbContext: <T>(fn: () => T): T => fn(),
  withSystemDbAccessContext: <T>(fn: () => T): T => fn(),
}));

vi.mock('./serviceVerification', () => ({
  loadWispWatchTarget: vi.fn(async (watch: { id: string }) => ({ watchId: watch.id })),
  readWispHoldWindow: vi.fn(async () => ({ intact: true, clean: state.credited, zoneSteady: true, deviceInOrg: true })),
}));

import { readWispEffectHistory, WISP_HISTORY_LEGACY_SCAN_LIMIT } from './effectHistory';
import { wispEffectIdentity } from './effectIdentity';

const dialect = new PgDialect();
const ORG = '11111111-1111-4111-8111-111111111111';
const DEVICE = '22222222-2222-4222-8222-222222222222';
const SELF = '33333333-3333-4333-8333-333333333333';
const keys = wispEffectIdentity('manage_services', { action: 'restart', serviceName: 'Spooler' }, 'case_insensitive');
if (!keys.ok) throw new Error('unkeyable');
const input = { orgId: ORG, deviceId: DEVICE, effectKey: keys.effectKey, serviceName: 'Spooler', rule: 'case_insensitive' as const, excludeIntentId: SELF };

const text = (i: number) => dialect.sqlToQuery(state.texts[i] as unknown as SQL).sql.replace(/\s+/g, ' ');
const newest = (over: Record<string, unknown> = {}) => ({ id: 'n1', status: 'completed', verification: 'held', too_recent: false, ...over });

beforeEach(() => {
  state.answers = [];
  state.texts = [];
  state.credited = true;
});

/** Reads in order: legacy candidates, the newest attempt, its watches (when judged), the device, ownership candidates, their watches. */
describe('readWispEffectHistory: the newest attempt', () => {
  it('none, device at epoch 1 → ok', async () => {
    state.answers = [[], [], [{ ownership_epoch: 1 }]];
    expect(await readWispEffectHistory(input)).toEqual({ ok: true });
  });

  it('live, or no verdict → pending (before any credit read)', async () => {
    state.answers = [[], [newest({ status: 'executing', verification: null })]];
    expect(await readWispEffectHistory(input)).toEqual({ ok: false, reason: 'history:pending' });
    state.answers = [[], [newest({ status: 'failed', verification: null })]];
    expect(await readWispEffectHistory(input)).toEqual({ ok: false, reason: 'history:pending' });
  });

  it('not held, no proven watch, or a dirty window → unresolved', async () => {
    state.answers = [[], [newest({ verification: 'unknown' })]];
    expect(await readWispEffectHistory(input)).toEqual({ ok: false, reason: 'history:unresolved' });
    state.answers = [[], [newest()], []];
    expect(await readWispEffectHistory(input)).toEqual({ ok: false, reason: 'history:unresolved' });
    state.credited = false;
    state.answers = [[], [newest()], [{ id: 'w1' }]];
    expect(await readWispEffectHistory(input)).toEqual({ ok: false, reason: 'history:unresolved' });
  });

  it('credited but the verdict under 24 h old (or unknown age) → too_recent', async () => {
    state.answers = [[], [newest({ too_recent: true })], [{ id: 'w1' }]];
    expect(await readWispEffectHistory(input)).toEqual({ ok: false, reason: 'history:too_recent' });
    state.answers = [[], [newest({ too_recent: null })], [{ id: 'w1' }]];
    expect(await readWispEffectHistory(input)).toEqual({ ok: false, reason: 'history:too_recent' });
  });

  it('the newest read filters out definitely-unsent rows and orders by claim, status, creation time', async () => {
    state.answers = [[], [], [{ ownership_epoch: 1 }]];
    await readWispEffectHistory(input);
    const sqlText = text(1);
    expect(sqlText).toContain("a.wisp_dispatch IS DISTINCT FROM 'not_dispatched'");
    expect(sqlText).toContain('ORDER BY COALESCE(a.execution_started_at, a.status_changed_at, a.created_at) DESC, a.id DESC');
    expect(sqlText).toContain('a.id <> $');
  });
});

describe('readWispEffectHistory: legacy rows', () => {
  it('keys legacy rows from their stored arguments under the rule and includes only matches', async () => {
    state.answers = [
      [
        { id: '44444444-4444-4444-8444-444444444444', action_name: 'manage_services', args: { action: 'restart', serviceName: 'SPOOLER' } },
        { id: '55555555-5555-4555-8555-555555555555', action_name: 'manage_services', args: { action: 'restart', serviceName: 'W32Time' } },
      ],
      [],
      [{ ownership_epoch: 1 }],
    ];
    await readWispEffectHistory(input);
    const q = dialect.sqlToQuery(state.texts[1] as unknown as SQL);
    expect(q.params).toContain('44444444-4444-4444-8444-444444444444');
    expect(q.params).not.toContain('55555555-5555-4555-8555-555555555555');
  });

  it('legacy rows are narrowed to the proposal\'s service in SQL, before the bound', async () => {
    state.answers = [[], [], [{ ownership_epoch: 1 }]];
    await readWispEffectHistory(input);
    const legacy = dialect.sqlToQuery(state.texts[0] as unknown as SQL);
    const text = legacy.sql.replace(/\s+/g, ' ');
    // ASCII folded exactly (translate, never locale lower()); a non-ASCII stored
    // name always passes to the exact comparison.
    expect(text).toContain("strpos(translate(a.arguments ->> 'serviceName', $");
    expect(text).toContain("octet_length(a.arguments ->> 'serviceName') <> char_length(a.arguments ->> 'serviceName')");
    expect(text).not.toContain('lower(');
    expect(legacy.params).toContain('spooler');
  });

  it('past the scan bound → throws (a fault, never a partial answer)', async () => {
    state.answers = [Array.from({ length: WISP_HISTORY_LEGACY_SCAN_LIMIT + 1 }, (_, i) => ({ id: `l${i}`, action_name: 'manage_services', args: {} }))];
    await expect(readWispEffectHistory(input)).rejects.toThrow(/legacy/);
  });
});

describe('readWispEffectHistory: after a change of owner', () => {
  it('device no longer in the org → ownership_changed', async () => {
    state.answers = [[], [], []];
    expect(await readWispEffectHistory(input)).toEqual({ ok: false, reason: 'history:ownership_changed' });
  });

  it('epoch above 1: no person-approved proof at this epoch → ownership_changed; one credited → ok', async () => {
    state.answers = [[], [], [{ ownership_epoch: 3 }], []];
    expect(await readWispEffectHistory(input)).toEqual({ ok: false, reason: 'history:ownership_changed' });
    const ownership = text(3);
    expect(ownership).toContain('a.decided_by_user_id IS NOT NULL');
    expect(ownership).toContain("a.decided_via IS DISTINCT FROM 'policy'");
    expect(ownership).toContain('w.wisp_proof_ownership_epoch = $');
    // The attempt itself was claimed in the current epoch, not only its proof.
    expect(ownership).toContain('a.execution_started_at >= ( SELECT e.started_at FROM device_ownership_epochs e');

    state.texts = [];
    state.answers = [[], [], [{ ownership_epoch: 3 }], [{ id: 'p1' }], [{ id: 'w1' }]];
    expect(await readWispEffectHistory(input)).toEqual({ ok: true });
  });

  it('epoch above 1: the person-approved proof must keep its hold window', async () => {
    state.credited = false;
    state.answers = [[], [], [{ ownership_epoch: 2 }], [{ id: 'p1' }], [{ id: 'w1' }]];
    expect(await readWispEffectHistory(input)).toEqual({ ok: false, reason: 'history:ownership_changed' });
  });
});

describe('readWispEffectHistory: every ownership candidate is judged', () => {
  it('a full page of uncredited candidates: the next page is read, and its credited candidate reopens', async () => {
    const page1 = Array.from({ length: 50 }, (_, i) => ({ id: `p${i}`, key: `2026-12-0${1 + (i % 2)} 00:00:00+00` }));
    state.answers = [[], [], [{ ownership_epoch: 3 }], page1, ...page1.map(() => []), [{ id: 'p50', key: '2026-11-01 00:00:00+00' }], [{ id: 'w50' }]];
    expect(await readWispEffectHistory(input)).toEqual({ ok: true });
    const second = text(3 + 1 + 50);
    expect(second).toContain('< (CAST($');
  });
});
