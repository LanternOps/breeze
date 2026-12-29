import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Coverage for the get_script_execution tier-1 tool (script-editor test loop):
 * single-execution lookup with the script-org condition applied and the site
 * axis enforced after the row loads. The tool exists so the AI can read the
 * output of a run started outside the current tool call (the editor's Test Run
 * button, or an id from get_script_execution_history), so the shape of the
 * returned JSON is part of the contract. It is NOT a recovery path for a
 * run_script that hit its 60s wait: that timeout terminalizes the command row,
 * so the agent's late result loses the CAS in routes/agentWs.ts and never
 * reaches handleScriptResult — stdout/exitCode stay null forever.
 */

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn: any) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: { select: vi.fn() },
}));

import { eq } from 'drizzle-orm';
import { db } from '../db';
import { scriptExecutions } from '../db/schema';
import { registerScriptTools } from './aiToolsScripts';
import type { AiTool } from './aiTools';
import type { AuthContext } from '../middleware/auth';

const EXECUTION_ID = '11111111-1111-1111-1111-111111111111';
const SCRIPT_ID = '22222222-2222-2222-2222-222222222222';
const DEVICE_ID = '33333333-3333-3333-3333-333333333333';
const SITE_ID = '44444444-4444-4444-4444-444444444444';

function getTool(): AiTool {
  const map = new Map<string, AiTool>();
  registerScriptTools(map);
  return map.get('get_script_execution')!;
}

function makeAuth(overrides: Partial<Record<'canAccessSite', (siteId: string | null) => boolean>> = {}): AuthContext {
  return {
    user: { id: 'u1', email: 'a@b.c', name: 'A', isPlatformAdmin: false },
    token: {} as any,
    partnerId: null,
    orgId: 'org-1',
    scope: 'organization',
    accessibleOrgIds: ['org-1'],
    orgCondition: () => undefined,
    canAccessOrg: () => true,
    canAccessSite: overrides.canAccessSite ?? (() => true),
  } as unknown as AuthContext;
}

const executionRow = {
  id: EXECUTION_ID,
  scriptId: SCRIPT_ID,
  scriptName: 'Disk cleanup',
  deviceId: DEVICE_ID,
  deviceHostname: 'dev1',
  deviceSiteId: SITE_ID,
  status: 'completed',
  exitCode: 0,
  stdout: 'cleaned 12 files',
  stderr: '',
  errorMessage: null,
  startedAt: '2026-08-15T10:00:00Z',
  completedAt: '2026-08-15T10:00:05Z',
  createdAt: '2026-08-15T10:00:00Z',
};

function mockExecutionRows(rows: unknown[], capturedWhere?: unknown[]) {
  (db.select as ReturnType<typeof vi.fn>).mockReturnValue({
    from: () => ({
      // Both joins are LEFT now: a proposal-backed execution has no scripts
      // parent, so an inner join would drop it from the result entirely.
      leftJoin: () => ({
        leftJoin: () => ({
          where: (cond: unknown) => {
            capturedWhere?.push(cond);
            return { limit: () => Promise.resolve(rows) };
          },
        }),
      }),
    }),
  });
}

/** Flatten a drizzle SQL condition tree to lowercase text tokens so tests can
 *  assert on actual clause structure instead of vacuously trusting the mock
 *  (a token-scan on the built condition, per the where-clause testing rule). */
function flattenSql(node: unknown, out: string[] = []): string[] {
  if (node == null) return out;
  const anyNode = node as Record<string, unknown>;
  if (Array.isArray(node)) {
    for (const child of node) flattenSql(child, out);
  } else if (Array.isArray(anyNode.queryChunks)) {
    flattenSql(anyNode.queryChunks, out);
  } else if (Array.isArray(anyNode.value)) {
    for (const v of anyNode.value) out.push(String(v).toLowerCase());
  } else if (typeof anyNode.name === 'string') {
    out.push(String(anyNode.name).toLowerCase());
  } else if ('value' in anyNode) {
    out.push(String(anyNode.value).toLowerCase());
  }
  return out;
}

/** Token stream of a condition tree, joined with a separator that cannot occur
 *  inside a column name or a uuid — so `toContain` on it is a contiguous
 *  subsequence check (column adjacent to its bound param), not a loose
 *  "the string appears somewhere" check. */
function sqlTokenText(node: unknown): string {
  return flattenSql(node).join('|');
}

/** The bound parameter values drizzle carries in the clause (drizzle `Param`
 *  nodes surface through flattenSql's `'value' in node` branch). Asserting on
 *  these is what makes a where-clause test non-vacuous: a predicate that was
 *  deleted takes its bound value with it. */
function boundParamValues(node: unknown): string[] {
  return flattenSql(node).filter((t) => /^[0-9a-f-]{36}$/.test(t));
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('get_script_execution', () => {
  it('is registered as tier 1 (read-only, auto-executes)', () => {
    expect(getTool().tier).toBe(1);
  });

  it('returns the execution with output fields and without the internal site id', async () => {
    const captured: unknown[] = [];
    mockExecutionRows([executionRow], captured);
    const result = JSON.parse(await getTool().handler({ executionId: EXECUTION_ID }, makeAuth()));

    // Without an id predicate the query is `.limit(1)` over an unfiltered join
    // and would return an ARBITRARY execution — including another org's, since
    // the org condition is absent on a partner/system session. The clause must
    // therefore BIND the requested id, not merely mention an `id` column.
    expect(boundParamValues(captured[0])).toContain(EXECUTION_ID);
    expect(sqlTokenText(captured[0])).toContain(sqlTokenText(eq(scriptExecutions.id, EXECUTION_ID)));

    expect(result.execution).toMatchObject({
      id: EXECUTION_ID,
      scriptId: SCRIPT_ID,
      scriptName: 'Disk cleanup',
      status: 'completed',
      exitCode: 0,
      stdout: 'cleaned 12 files',
      stderr: '',
      deviceHostname: 'dev1',
    });
    expect(result.execution).not.toHaveProperty('deviceSiteId');
  });

  // Renamed from "...when the org-scoped query matches nothing (cross-org
  // lookup)": this test mocks an empty result set, so it exercises the
  // no-row branch only and says nothing about scoping. The clause itself is
  // asserted by the happy path (executionId binding) and by the org-condition
  // test below; duplicating those here would only re-hide what this covers.
  it('returns "Execution not found" when the query matches no row', async () => {
    mockExecutionRows([]);
    const result = JSON.parse(await getTool().handler({ executionId: EXECUTION_ID }, makeAuth()));

    expect(result.error).toBe('Execution not found');
    expect(result.execution).toBeUndefined();
  });

  it('denies the row when the device is outside the caller site allowlist — same error as not-found', async () => {
    mockExecutionRows([executionRow]);
    const auth = makeAuth({ canAccessSite: (siteId) => siteId !== SITE_ID });
    const result = JSON.parse(await getTool().handler({ executionId: EXECUTION_ID }, auth));

    expect(result.error).toBe('Execution not found');
  });

  it('denies an execution for a sibling device in the allowed site', async () => {
    mockExecutionRows([executionRow]);
    const auth = { ...makeAuth(), allowedDeviceIds: ['55555555-5555-4555-8555-555555555555'] };
    const result = JSON.parse(await getTool().handler({ executionId: EXECUTION_ID }, auth));
    expect(result.error).toBe('Execution not found');
  });

  it('preserves execution access for the exact allowed device', async () => {
    mockExecutionRows([executionRow]);
    const auth = { ...makeAuth(), allowedDeviceIds: [DEVICE_ID] };
    const result = JSON.parse(await getTool().handler({ executionId: EXECUTION_ID }, auth));
    expect(result.execution.deviceId).toBe(DEVICE_ID);
  });

  it('anchors the org condition on the EXECUTION\'s own org_id, not the (possibly absent) script row', async () => {
    // TENANCY MOVED (Task 19): the predicate used to ride scripts.orgId with
    // an isNull carve-out for partner-wide/system scripts. A left join makes
    // that predicate NULL — and therefore not true — for every proposal-backed
    // row, so it is re-anchored on scriptExecutions.orgId, which is NOT NULL
    // for every execution regardless of source. No isNull carve-out is needed
    // any more: the execution always denormalises a real org.
    const captured: unknown[] = [];
    mockExecutionRows([executionRow], captured);
    const auth = makeAuth();
    const orgCondition = vi.fn((col: unknown) => eq(col as Parameters<typeof eq>[0], 'org-1'));
    (auth as unknown as Record<string, unknown>).orgCondition = orgCondition;
    await getTool().handler({ executionId: EXECUTION_ID }, auth);

    expect(orgCondition).toHaveBeenCalledWith(scriptExecutions.orgId);
    expect(boundParamValues(captured[0])).toContain(EXECUTION_ID);
    const tokens = flattenSql(captured[0]).join(' ');
    expect(tokens).toContain('org-1');
  });

  it('tolerates a deleted device (left join) — output still returned', async () => {
    mockExecutionRows([{ ...executionRow, deviceHostname: null, deviceSiteId: null }]);
    const result = JSON.parse(await getTool().handler({ executionId: EXECUTION_ID }, makeAuth()));

    expect(result.execution.stdout).toBe('cleaned 12 files');
    expect(result.execution.deviceHostname).toBeNull();
  });
});

describe('get_script_execution reports output removed by retention (#4342 W2)', () => {
  it('projects outputPurgedAt, so a scrubbed run never reads as "no output"', async () => {
    mockExecutionRows([{ ...executionRow, stdout: '', stderr: '', outputPurgedAt: '2026-01-01T00:00:00.000Z' }]);
    const result = JSON.parse(await getTool().handler({ executionId: EXECUTION_ID }, makeAuth()));
    const projection = (db.select as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Record<string, unknown>;
    expect(projection.outputPurgedAt).toBe(scriptExecutions.outputPurgedAt);
    expect(result.execution.outputPurgedAt).toBe('2026-01-01T00:00:00.000Z');
  });
});

// #13159 — a run stopped while still queued never reached the device. Its
// startedAt→completedAt span is queue→cancel time, so the tool says so; a run
// stopped mid-execution is reported as before (no note, no reachedDevice flag).
describe('get_script_execution — cancelled runs (#13159)', () => {
  it('flags a run cancelled while queued as never having reached the device', async () => {
    mockExecutionRows([{
      ...executionRow,
      status: 'cancelled',
      exitCode: null,
      stdout: '',
      cancelPrevStatus: 'queued',
      startedAt: '2026-08-15T10:00:00Z',
      completedAt: '2026-08-15T10:00:23Z',
    }]);
    const result = JSON.parse(await getTool().handler({ executionId: EXECUTION_ID }, makeAuth()));

    expect(result.execution.status).toBe('cancelled');
    expect(result.execution.reachedDevice).toBe(false);
    expect(result.execution.note).toMatch(/never started/);
    expect(result.execution.note).toMatch(/no duration or exit code/);
    expect(result.execution).not.toHaveProperty('cancelPrevStatus');
  });

  it('does not claim "never reached the device" for a run stopped while running', async () => {
    mockExecutionRows([{
      ...executionRow,
      status: 'cancelled',
      exitCode: 137,
      stdout: 'half done',
      cancelPrevStatus: 'running',
      startedAt: '2026-08-15T11:00:02Z',
      completedAt: '2026-08-15T11:04:40Z',
    }]);
    const result = JSON.parse(await getTool().handler({ executionId: EXECUTION_ID }, makeAuth()));

    expect(result.execution.status).toBe('cancelled');
    expect(result.execution.exitCode).toBe(137);
    expect(result.execution).not.toHaveProperty('reachedDevice');
    expect(result.execution).not.toHaveProperty('note');
  });
});
