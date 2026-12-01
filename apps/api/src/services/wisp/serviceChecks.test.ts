/**
 * Wisp W02 (#12956; plan D6, R4, R6, R10) — the release-time service check.
 *
 * Driven through a mocked `db.execute` and asserted on the COMPILED SQL as well
 * as the answer: the org pin on both sides of the join, the device pin, the
 * service-only watch type, the ephemeral exclusion, the session-frame read of
 * the timezone-less column and the platform name rule are the whole contract of the
 * read, and an answer test alone would pass with any of them missing. Real
 * Postgres behaviour (time zone, timeout, rollback) is in
 * `wispRelease.integration.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const executed: unknown[] = [];
let results: unknown[] = [];

vi.mock('../../db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../db')>()),
  db: {
    execute: vi.fn((statement: unknown) => {
      executed.push(statement);
      const next = results.length > 0 ? results.shift() : [];
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    }),
  },
}));

import {
  decideWispRestartRelease,
  readNewestServiceSample,
  WISP_SERVICE_CHECK_FUTURE_SKEW_SECONDS,
  WISP_SERVICE_CHECK_TIMEOUT_MS,
  WISP_ZONE_SHIFT_MARGIN_SECONDS,
  type WispServiceSample,
} from './serviceChecks';

function sqlText(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const n = node as Record<string, unknown>;
  if (Array.isArray(n.queryChunks)) return n.queryChunks.map(sqlText).join(' ');
  if (Array.isArray(n.value) && !('encoder' in n)) return (n.value as unknown[]).join('');
  return '';
}
function boundParams(node: unknown, out: unknown[] = []): unknown[] {
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') {
    out.push(node);
    return out;
  }
  if (!node || typeof node !== 'object') return out;
  const n = node as Record<string, unknown>;
  if (Array.isArray(n.queryChunks)) {
    for (const chunk of n.queryChunks) boundParams(chunk, out);
    return out;
  }
  if ('encoder' in n && 'value' in n) out.push(n.value);
  return out;
}
const text = (i: number) => sqlText(executed[i]).replace(/\s+/g, ' ').toLowerCase();

const ORG = '11111111-1111-4111-8111-111111111111';
const DEV = '22222222-2222-4222-8222-222222222222';

/** tighten (prior 0 = disabled), device row, sample row(s). */
function prime(os: 'windows' | 'linux' | 'macos' | null, sample: Array<{ status: string; fresh: boolean; auto_restarted?: boolean }> = []) {
  results = [[{ prior_ms: 0, applied: `${WISP_SERVICE_CHECK_TIMEOUT_MS}ms` }], os ? [{ os_type: os }] : [], ...(os ? [sample] : [])];
}

beforeEach(() => {
  executed.length = 0;
  results = [];
});

describe('readNewestServiceSample — the bounded read', () => {
  it('bounds the read, pins org/device/service-only/non-ephemeral, reads the column in the session\'s frame, then restores the timeout', async () => {
    prime('linux', [{ status: 'stopped', fresh: true, auto_restarted: false }]);
    await expect(readNewestServiceSample({ orgId: ORG, deviceId: DEV, serviceName: 'nginx.service' }))
      .resolves.toEqual({ status: 'stopped', fresh: true, autoRestarted: false, nameRule: 'systemd_unit' });

    expect(executed).toHaveLength(4);
    expect(text(0)).toContain("set_config( 'statement_timeout'");
    expect(boundParams(executed[0])).toContain(WISP_SERVICE_CHECK_TIMEOUT_MS);

    expect(text(1)).toContain('d.org_id =');
    expect(text(1)).toContain('d.is_ephemeral = false');
    expect(boundParams(executed[1])).toEqual([DEV, ORG]);

    const read = text(2);
    expect(read).toContain('r.org_id =');
    expect(read).toContain('d.org_id =');
    expect(read).toContain('r.device_id =');
    expect(read).toContain("r.watch_type = 'service'");
    expect(read).toContain('d.is_ephemeral = false');
    // Fresh: not after the read's clock plus the skew (the lower bound is the row qual).
    expect(read).toContain('r."timestamp" <= win.until as fresh');
    expect(read).not.toContain('at time zone');
    expect(read).toContain('(r.auto_restart_succeeded is true) as auto_restarted');
    // A tie never prefers a stopped row that could admit the restart.
    expect(read).toContain('order by r."timestamp" desc, (r.status = \'stopped\' and r.auto_restart_succeeded is not true) asc');
    expect(boundParams(executed[2]).filter((p) => p === ORG)).toHaveLength(2);
    expect(boundParams(executed[2])).toContain(1800);
    expect(boundParams(executed[2])).toContain(WISP_SERVICE_CHECK_FUTURE_SKEW_SECONDS);
    // Linux (review A1): `nginx.service` is the unit `nginx`; a monitor configured with either spelling is read.
    expect(boundParams(executed[2])).toEqual(expect.arrayContaining(['nginx', 'nginx.service']));

    // The terminal write that may follow is not bounded by the read's timeout.
    expect(text(3)).toBe('set local statement_timeout = 0');
  });

  it('Windows: case-insensitive (`SPOOLER` rows answer a proposal of `Spooler`)', async () => {
    prime('windows', [{ status: 'stopped', fresh: true }]);
    const sample = await readNewestServiceSample({ orgId: ORG, deviceId: DEV, serviceName: ' Spooler ' });
    expect(sample?.nameRule).toBe('case_insensitive');
    // The device's stored names are resolved by a loose index scan over
    // (device_id, name) and matched case-insensitively there; the rows are then
    // read by EXACT stored name, so (device_id, name, "timestamp") serves them.
    // `lower(r.name)` on the rows themselves cannot use that index.
    expect(text(2)).toContain('with recursive');
    expect(text(2)).toContain('r.name > s.name order by r.name limit 1');
    // Stored names are trimmed too: the heartbeat stores a name as the agent sent it.
    expect(text(2)).toContain('lower(btrim(s.name)) = lower(');
    expect(text(2)).toContain('r.name = n.name');
    expect(text(2)).not.toContain('lower(r.name)');
    expect(boundParams(executed[2])).toContain('spooler');
  });

  it.each(['linux', 'macos'] as const)('%s: exact name', async (os) => {
    prime(os, []);
    await expect(readNewestServiceSample({ orgId: ORG, deviceId: DEV, serviceName: 'Spooler' })).resolves.toBeNull();
    expect(text(2)).toContain('r.name = n.name');
    expect(text(2)).not.toContain('lower(');
    expect(text(2)).not.toContain('r.name > s.name');
    expect(boundParams(executed[2])).toContain('Spooler');
  });

  it.each(['windows', 'linux'] as const)('%s: only the freshness window is read, bounded on the raw column', async (os) => {
    // A row older than the window cannot change the decision (no fresh row →
    // unconfirmed), so it is never read; the bound is on the raw column so the
    // (device_id, name, "timestamp") index range serves it.
    prime(os, []);
    await readNewestServiceSample({ orgId: ORG, deviceId: DEV, serviceName: 'Spooler' });
    // In the column's own frame (the session's wall clock), from the statement's clock.
    expect(text(2)).toContain('wisp_window(since, until, steady) as materialized ( select cast(statement_timestamp() - make_interval(secs => ::double precision) as timestamp), cast(statement_timestamp() + make_interval(secs => ::double precision) as timestamp),');
    // The row qual compares the raw column with that precomputed column: no
    // function call (none is leakproof), so under row-level security the index
    // still applies it.
    expect(text(2)).toContain('r."timestamp" >= win.since');
  });

  it('no sample is read when the zone offset changed from the margin before the window to the read', async () => {
    // On a fall-back the wall-clock column repeats an hour: an hour-old row
    // would read as fresh. The check is in the same statement, and a window
    // that is not steady yields no row (→ unconfirmed).
    prime('linux', []);
    await readNewestServiceSample({ orgId: ORG, deviceId: DEV, serviceName: 'Spooler' });
    expect(text(2).replace(/\s+/g, '')).toContain(
      '((cast(statement_timestamp()astimestamp)-cast((statement_timestamp()-make_interval(secs=>::doubleprecision))astimestamp))=(statement_timestamp()-(statement_timestamp()-make_interval(secs=>::doubleprecision))))',
    );
    expect(text(2)).toContain(') x where win.steady order by');
    expect(boundParams(executed[2])).toContain(1800 + WISP_ZONE_SHIFT_MARGIN_SECONDS);
  });

  it('no device row (gone, ephemeral, another org) → no sample, no sample read, timeout restored', async () => {
    prime(null);
    await expect(readNewestServiceSample({ orgId: ORG, deviceId: DEV, serviceName: 'Spooler' })).resolves.toBeNull();
    expect(executed).toHaveLength(3);
    expect(text(2)).toBe('set local statement_timeout = 0');
  });

  it('a stricter caller timeout is left in force (never widened, nothing to restore)', async () => {
    results = [[{ prior_ms: 500 }], [{ os_type: 'linux' }], []];
    await readNewestServiceSample({ orgId: ORG, deviceId: DEV, serviceName: 'x' });
    expect(executed).toHaveLength(3);
  });

  it('a looser caller timeout is restored to its own value', async () => {
    results = [[{ prior_ms: 30_000 }], [{ os_type: 'linux' }], []];
    await readNewestServiceSample({ orgId: ORG, deviceId: DEV, serviceName: 'x' });
    expect(text(3)).toBe('set local statement_timeout = 30000');
  });

  it('a statement timeout propagates (the caller\'s transaction rolls back; R10)', async () => {
    const timeout = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    results = [[{ prior_ms: 0 }], [{ os_type: 'windows' }], timeout];
    await expect(readNewestServiceSample({ orgId: ORG, deviceId: DEV, serviceName: 'Spooler' })).rejects.toBe(timeout);
  });
});

describe('decideWispRestartRelease — only a fresh stopped row admits (R4)', () => {
  const s = (status: WispServiceSample['status'], fresh = true): WispServiceSample => ({ status, fresh, autoRestarted: false, nameRule: 'exact' });

  it('fresh stopped → admit', () => {
    expect(decideWispRestartRelease(s('stopped'))).toEqual({ admit: true });
  });
  it('fresh running → wisp_service_running', () => {
    expect(decideWispRestartRelease(s('running'))).toEqual({ admit: false, errorCode: 'wisp_service_running' });
  });
  it.each(['error', 'not_found'] as const)('fresh %s → wisp_service_unconfirmed (neither stopped nor running)', (status) => {
    expect(decideWispRestartRelease(s(status))).toEqual({ admit: false, errorCode: 'wisp_service_unconfirmed' });
  });
  it.each(['stopped', 'running'] as const)('a stale %s row → wisp_service_unconfirmed', (status) => {
    expect(decideWispRestartRelease(s(status, false))).toEqual({ admit: false, errorCode: 'wisp_service_unconfirmed' });
  });
  it('no row → wisp_service_unconfirmed', () => {
    expect(decideWispRestartRelease(null)).toEqual({ admit: false, errorCode: 'wisp_service_unconfirmed' });
  });
  it('a fresh stopped row whose local auto-restart succeeded → wisp_service_unconfirmed (the service is already back)', () => {
    expect(decideWispRestartRelease({ ...s('stopped'), autoRestarted: true }))
      .toEqual({ admit: false, errorCode: 'wisp_service_unconfirmed' });
  });
});
