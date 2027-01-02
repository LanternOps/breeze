import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

// Tracks how many times the capped count query (the OUTER `select({ count
// })...from(<capped derived table>)`) is issued, so tests can prove the count
// is skipped unless withTotal is set. Distinguished from the row select by
// its projection shape: the count projection has a `count` key, the row
// projection does not.
const countQueryCalls = vi.fn();
// Captures the WHERE condition handed to the feed query so tests can prove the
// org_id scoping is present (BREEZE-B — it is load-bearing for performance, not
// cosmetic; see the comment in events.ts).
const feedWhereArgs: unknown[] = [];
// Captures the WHERE/LIMIT the capped-count derived table builds (#4834), so
// tests can prove (a) it reuses the arm's `where` unchanged — same predicate,
// same index — and (b) the count is genuinely bounded, never an unbounded
// count(*). `mockCappedCounts` is consumed FIFO in build order (resource arm,
// then details arm) so a test can drive below-cap / above-cap scenarios.
const cappedCountWhereArgs: unknown[] = [];
const cappedCountLimitArgs: { limit: number }[] = [];
let mockCappedCounts: number[] = [];

vi.mock('../../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn((projection?: Record<string, unknown>) => {
      // Inner capped-count derived table: `SELECT 1 FROM audit_logs WHERE
      // <arm predicate> LIMIT (cap + 1)`, later wrapped in `.as(...)`.
      if (projection && 'one' in projection) {
        return {
          from: vi.fn(() => ({
            where: vi.fn((cond: unknown) => {
              cappedCountWhereArgs.push(cond);
              return {
                limit: vi.fn((n: number) => {
                  cappedCountLimitArgs.push({ limit: n });
                  return { as: vi.fn(() => ({ __cappedSubquery: true })) };
                })
              };
            })
          }))
        };
      }
      // Outer `SELECT count(*) FROM (<capped derived table>) t`.
      if (projection && 'count' in projection) {
        return {
          from: vi.fn(() => {
            countQueryCalls();
            return Promise.resolve([{ count: mockCappedCounts.shift() ?? 0 }]);
          })
        };
      }
      // Row-projection feed-arm read (unchanged).
      return {
        from: vi.fn(() => ({
          leftJoin: vi.fn(() => ({
            where: vi.fn((cond: unknown) => {
              feedWhereArgs.push(cond);
              return {
                orderBy: vi.fn(() => ({
                  // Each feed arm is a bounded `limit(offset + limit)` read; the
                  // page is cut client-side by mergeFeedPage. No `.offset()`.
                  limit: vi.fn().mockResolvedValue([])
                }))
              };
            })
          }))
        }))
      };
    }),
  }
}));

vi.mock('../../db/schema', () => ({
  auditLogs: {
    id: 'id',
    orgId: 'org_id',
    timestamp: 'timestamp',
    action: 'action',
    actorType: 'actor_type',
    actorEmail: 'actor_email',
    actorId: 'actor_id',
    resourceType: 'resource_type',
    resourceId: 'resource_id',
    resourceName: 'resource_name',
    result: 'result',
    details: 'details',
    errorMessage: 'error_message',
    ipAddress: 'ip_address',
    initiatedBy: 'initiated_by',
  },
  users: { id: 'id', name: 'name' },
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      scope: 'organization',
      orgId: 'org-123',
      partnerId: null,
      user: { id: 'user-123', email: 't@example.com' }
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    if (resource === 'devices' && action === 'read' && c.req.header('x-deny-devices-read') === 'true') {
      return c.json({ error: 'Permission denied' }, 403);
    }
    return next();
  }),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
}));

vi.mock('./helpers', () => ({
  getDeviceWithOrgCheck: vi.fn().mockResolvedValue({ id: '11111111-1111-1111-1111-111111111111', orgId: 'org-123' }),
  getDeviceWithOrgAndSiteCheck: vi.fn().mockResolvedValue({ id: '11111111-1111-1111-1111-111111111111', orgId: 'org-123', siteId: 'site-1' }),
  SITE_ACCESS_DENIED: Symbol('SITE_ACCESS_DENIED'),
}));

import { eventsRoutes, likePrefixPattern, formatActionMessage, mergeFeedPage, FEED_TOTAL_CAP } from './events';
import { db } from '../../db';

describe('likePrefixPattern (action-prefix LIKE escaping)', () => {
  it('appends a trailing wildcard for a clean dotted prefix', () => {
    expect(likePrefixPattern('device.command')).toBe('device.command%');
  });

  it('escapes LIKE metacharacters so they match literally', () => {
    // `_` and `%` would otherwise act as wildcards.
    expect(likePrefixPattern('device_x')).toBe('device\\_x%');
    expect(likePrefixPattern('a%b')).toBe('a\\%b%');
    expect(likePrefixPattern('back\\slash')).toBe('back\\\\slash%');
  });

  it('escapes all metacharacters in a single value', () => {
    expect(likePrefixPattern('a_b%c\\d')).toBe('a\\_b\\%c\\\\d%');
  });
});

describe('formatActionMessage (automated command labels)', () => {
  // #4225: these rows are written at DISPATCH time (commandQueue.ts), before
  // the agent has reported back, so the label must not claim completion and
  // the audit row's `result` must not claim 'success'.
  it('labels automated patch installs in dispatch tense, not completed tense, with no suffix for the neutral result', () => {
    expect(formatActionMessage('agent.command.install_patches', 'host-1', 'dispatched'))
      .toBe('Patch install command sent — host-1');
  });

  it('labels automated script runs', () => {
    expect(formatActionMessage('agent.command.script', null, 'dispatched'))
      .toBe('Script run command sent');
  });

  it('still marks a failed automated command explicitly', () => {
    expect(formatActionMessage('agent.command.install_patches', 'host-1', 'failure'))
      .toBe('Patch install command sent — host-1 (failed)');
  });

  it('labels rollback, uninstall, and update', () => {
    expect(formatActionMessage('agent.command.rollback_patches', null, 'dispatched')).toBe('Patch rollback command sent');
    expect(formatActionMessage('agent.command.software_uninstall', null, 'dispatched')).toBe('Software uninstall command sent');
    expect(formatActionMessage('agent.command.software_update', null, 'dispatched')).toBe('Software update command sent');
  });
});

describe('formatActionMessage (reinstall reattach, #8318)', () => {
  it('labels every reattach lifecycle event instead of humanizing the key', () => {
    expect(formatActionMessage('device.reinstall_suspected', 'PC-1', 'success')).toBe('Possible reinstall detected — PC-1');
    expect(formatActionMessage('device.reinstall.requested', 'PC-1', 'success')).toBe('Reattach of a reinstalled machine requested — PC-1');
    expect(formatActionMessage('device.reinstall.staged', null, 'success')).toBe('Reattach staged by the new install');
    expect(formatActionMessage('device.reinstall.cancelled', null, 'success')).toBe('Reattach cancelled');
    expect(formatActionMessage('device.reinstall.expired', null, 'success')).toBe('Reattach request expired');
    expect(formatActionMessage('device.reinstall.reattached', 'PC-1', 'success')).toBe('Reinstalled machine reattached — PC-1');
  });
});

describe('formatActionMessage (restart decisions made at the device, #10190 W05)', () => {
  // services/rebootUserActionAudit.ts writes these; the person at the device
  // is not a console user, so the copy says where the decision was made.
  it('labels both restart decisions instead of humanizing the key', () => {
    expect(formatActionMessage('device.reboot.user_postponed', null, 'success'))
      .toBe('Restart postponed at the device');
    expect(formatActionMessage('device.reboot.user_restart_now', null, 'success'))
      .toBe('Restart now chosen at the device');
  });

  it('labels a restart the agent dropped instead of humanizing the key (#12833)', () => {
    expect(formatActionMessage('device.reboot.expired', null, 'success'))
      .toBe('Scheduled restart expired, not performed');
    expect(formatActionMessage('device.reboot.expired_audit_log_disabled', null, 'success'))
      .toBe('Scheduled restart expired, not performed: audit log disabled');
  });
});

describe('formatActionMessage (BitLocker restart reports from the agent, #12321)', () => {
  it.each([
    ['device.reboot.bitlocker_suspended', 'BitLocker suspended for a restart'],
    ['device.reboot.bitlocker_not_needed', 'BitLocker suspension not needed for a restart'],
    ['device.reboot.bitlocker_suspend_failed', 'Restart stopped: BitLocker could not be suspended'],
    ['device.reboot.bitlocker_resumed', 'BitLocker protection back on'],
    ['device.reboot.bitlocker_released', 'BitLocker left as found'],
    ['device.reboot.bitlocker_resume_failed', 'BitLocker could not be switched back on'],
    ['device.reboot.bitlocker_other', 'BitLocker restart report'],
    ['device.reboot.bitlocker_agent_too_old', 'Restart not sent: the agent is too old for BitLocker suspension'],
    ['device.reboot.bitlocker_policy_unavailable', 'BitLocker policy could not be read; restarted as usual'],
  ])('labels %s', (action, label) => {
    expect(formatActionMessage(action, null, 'success')).toBe(label);
  });
});

describe('GET /devices/:id/events validation', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    mockCappedCounts = [];
    cappedCountWhereArgs.length = 0;
    cappedCountLimitArgs.length = 0;
    app = new Hono();
    app.route('/devices', eventsRoutes);
  });

  it('rejects non-UUID device id with 400', async () => {
    const res = await app.request('/devices/not-a-uuid/events', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });
    expect(res.status).toBe(400);
  });

  it('rejects invalid result query value with 400', async () => {
    const res = await app.request('/devices/11111111-1111-1111-1111-111111111111/events?result=bogus', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });
    expect(res.status).toBe(400);
  });

  it('rejects invalid category with 400', async () => {
    const res = await app.request('/devices/11111111-1111-1111-1111-111111111111/events?category=not-a-category', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });
    expect(res.status).toBe(400);
  });

  /** The plain values in a condition, however deep. */
  const boundStrings = (node: unknown): string[] =>
    typeof node === 'string' ? [node] : ((node as { queryChunks?: unknown[] })?.queryChunks ?? []).flatMap(boundStrings);

  it.each([
    ['policy', 'config\\_policy.%'],
    ['config_policy', 'config\\_policy.%'],
    ['monitoring', 'monitor.%'],
    ['monitor', 'monitor.%'],
    ['patch', 'device.patch.%'],
    ['maintenance', 'maintenance\\_%'],
  ])('the category %s reads the codes that start with %s', async (category, pattern) => {
    feedWhereArgs.length = 0;
    const res = await app.request(`/devices/11111111-1111-1111-1111-111111111111/events?category=${category}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });
    expect(res.status).toBe(200);
    expect(feedWhereArgs).toHaveLength(2);
    for (const where of feedWhereArgs) expect(boundStrings(where)).toContain(pattern);
  });

  it('rejects limit over 200 with 400', async () => {
    const res = await app.request('/devices/11111111-1111-1111-1111-111111111111/events?limit=9999', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });
    expect(res.status).toBe(400);
  });

  it('accepts a fully valid query', async () => {
    const res = await app.request(
      '/devices/11111111-1111-1111-1111-111111111111/events?result=success&category=device&limit=25&page=1',
      { method: 'GET', headers: { Authorization: 'Bearer token' } }
    );
    expect(res.status).toBe(200);
  });

  it('accepts an actions prefix filter', async () => {
    const res = await app.request(
      '/devices/11111111-1111-1111-1111-111111111111/events?actions=device.command,script.,device.patch&limit=10',
      { method: 'GET', headers: { Authorization: 'Bearer token' } }
    );
    expect(res.status).toBe(200);
  });

  it('treats an empty / whitespace-only actions value as no filter (200, no empty OR)', async () => {
    // The transform splits, trims, and drops empties; the handler guards on a
    // non-empty array, so these must not build an empty or(...) (which throws).
    for (const value of ['', ',,,', '%20%20']) {
      const res = await app.request(
        `/devices/11111111-1111-1111-1111-111111111111/events?actions=${value}&limit=10`,
        { method: 'GET', headers: { Authorization: 'Bearer token' } }
      );
      expect(res.status).toBe(200);
    }
  });

  it('accepts includeAutomated=true', async () => {
    const res = await app.request(
      '/devices/11111111-1111-1111-1111-111111111111/events?includeAutomated=true',
      { method: 'GET', headers: { Authorization: 'Bearer token' } }
    );
    expect(res.status).toBe(200);
  });

  it('accepts includeAutomated=false', async () => {
    const res = await app.request(
      '/devices/11111111-1111-1111-1111-111111111111/events?includeAutomated=false',
      { method: 'GET', headers: { Authorization: 'Bearer token' } }
    );
    expect(res.status).toBe(200);
  });

  it('rejects an invalid includeAutomated value with 400', async () => {
    const res = await app.request(
      '/devices/11111111-1111-1111-1111-111111111111/events?includeAutomated=maybe',
      { method: 'GET', headers: { Authorization: 'Bearer token' } }
    );
    expect(res.status).toBe(400);
  });

  it('rejects an actions value over 500 chars with 400', async () => {
    const long = 'a.'.repeat(300); // 600 chars
    const res = await app.request(
      `/devices/11111111-1111-1111-1111-111111111111/events?actions=${long}`,
      { method: 'GET', headers: { Authorization: 'Bearer token' } }
    );
    expect(res.status).toBe(400);
  });

  it('omits the total count by default and does NOT run the count(*) query', async () => {
    const res = await app.request('/devices/11111111-1111-1111-1111-111111111111/events?limit=10', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { pagination: { total: number | null } };
    expect(json.pagination.total).toBeNull();
    // The whole point of #1726: the unbounded count(*) must not run by default.
    expect(countQueryCalls).not.toHaveBeenCalled();
  });

  it('includes a numeric total and runs the count(*) query when withTotal=true', async () => {
    const res = await app.request(
      '/devices/11111111-1111-1111-1111-111111111111/events?limit=10&withTotal=true',
      { method: 'GET', headers: { Authorization: 'Bearer token' } }
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { pagination: { total: number | null } };
    expect(json.pagination.total).toBe(0);
    // One count per feed arm (resource arm + details arm), summed.
    expect(countQueryCalls).toHaveBeenCalledTimes(2);
  });

  // #4834 stop-gap: cap the withTotal count instead of walking the device's
  // whole audit history (option 2 of the three the issue lays out).
  it('reports the exact sum and totalIsLowerBound=false when both arms are below the cap', async () => {
    mockCappedCounts = [40, 10];
    const res = await app.request(
      '/devices/11111111-1111-1111-1111-111111111111/events?limit=10&withTotal=true',
      { method: 'GET', headers: { Authorization: 'Bearer token' } }
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      pagination: { total: number; totalIsLowerBound: boolean };
    };
    expect(json.pagination.total).toBe(50);
    expect(json.pagination.totalIsLowerBound).toBe(false);
  });

  it('clamps total to FEED_TOTAL_CAP and sets totalIsLowerBound=true when the summed raw count exceeds the cap', async () => {
    mockCappedCounts = [8000, 3000]; // sum 11000 > FEED_TOTAL_CAP (10000)
    const res = await app.request(
      '/devices/11111111-1111-1111-1111-111111111111/events?limit=10&withTotal=true',
      { method: 'GET', headers: { Authorization: 'Bearer token' } }
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      pagination: { total: number; totalIsLowerBound: boolean };
    };
    expect(json.pagination.total).toBe(FEED_TOTAL_CAP);
    expect(json.pagination.totalIsLowerBound).toBe(true);
  });

  it('caps the count query per arm at FEED_TOTAL_CAP + 1 and reuses the arm predicate unchanged', async () => {
    feedWhereArgs.length = 0;
    mockCappedCounts = [5, 5];
    const res = await app.request(
      '/devices/11111111-1111-1111-1111-111111111111/events?withTotal=true',
      { method: 'GET', headers: { Authorization: 'Bearer token' } }
    );
    expect(res.status).toBe(200);
    // The count query is genuinely bounded — never an unbounded count(*).
    expect(JSON.stringify(cappedCountLimitArgs)).toContain('limit');
    expect(cappedCountLimitArgs).toEqual([
      { limit: FEED_TOTAL_CAP + 1 },
      { limit: FEED_TOTAL_CAP + 1 },
    ]);
    // Same predicate as the row read, arm for arm, so the count hits the same
    // index the row read for that arm uses.
    expect(cappedCountWhereArgs).toHaveLength(2);
    expect(JSON.stringify(cappedCountWhereArgs[0])).toBe(JSON.stringify(feedWhereArgs[0]));
    expect(JSON.stringify(cappedCountWhereArgs[1])).toBe(JSON.stringify(feedWhereArgs[1]));
  });

  it('rejects an invalid withTotal value with 400', async () => {
    const res = await app.request(
      '/devices/11111111-1111-1111-1111-111111111111/events?withTotal=maybe',
      { method: 'GET', headers: { Authorization: 'Bearer token' } }
    );
    expect(res.status).toBe(400);
  });
});

describe("GET /devices/:id/events — org scoping of the audit feed (BREEZE-B)", () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    feedWhereArgs.length = 0;
    mockCappedCounts = [];
    cappedCountWhereArgs.length = 0;
    cappedCountLimitArgs.length = 0;
    app = new Hono();
    app.route('/devices', eventsRoutes);
  });

  it("filters on the device's org_id so the scan can use audit_logs_org_timestamp_idx", async () => {
    const res = await app.request(
      '/devices/11111111-1111-1111-1111-111111111111/events',
      { method: 'GET', headers: { Authorization: 'Bearer token' } }
    );
    expect(res.status).toBe(200);

    // Without this predicate the feed query cannot use ANY index under RLS: the
    // `details->>'deviceId'` arm is non-leakproof so Postgres may not evaluate
    // it before the security qual, which makes its expression index unusable
    // and forces a full scan (measured 11,938ms on 800k rows vs 178ms with
    // this predicate). Assert the org column and the device's org id are both
    // in the WHERE, so removing the scoping fails here rather than silently
    // regressing to a seq scan in production.
    expect(feedWhereArgs).toHaveLength(2);
    for (const arm of feedWhereArgs) {
      const serialized = JSON.stringify(arm);
      expect(serialized).toContain('org_id');
      expect(serialized).toContain('org-123');
    }
  });
});

// #5022 W02 code review finding: `ai.script.executed` / `ai.command.executed`
// audit rows carry the RAW aiSessionId/aiAgentRunId in `details` (written by
// aiOriginColumns() in commandQueue.ts/scriptDispatch.ts). This feed requires
// only devices:read — no owner/site-scope check like resolveAiOriginSummary's
// — so returning `details` verbatim would hand every technician the exact
// provenance pointer OD-9 A's authorized-summary endpoint exists to withhold
// from a non-owner. The kind (`aiInitiatorKind`) is fine to disclose; the ids
// are not.
describe('GET /devices/:id/events — redacts raw AI provenance ids from details (#5022 OD-9 A)', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    mockCappedCounts = [];
    cappedCountWhereArgs.length = 0;
    cappedCountLimitArgs.length = 0;
    app = new Hono();
    app.route('/devices', eventsRoutes);
  });

  it('strips aiSessionId and aiAgentRunId from an ai.script.executed row, keeping aiInitiatorKind', async () => {
    vi.mocked(db.select).mockImplementationOnce(() => ({
      from: vi.fn(() => ({
        leftJoin: vi.fn(() => ({
          where: vi.fn(() => ({
            orderBy: vi.fn(() => ({
              limit: vi.fn().mockResolvedValue([
                {
                  id: 'audit-1',
                  timestamp: new Date('2026-02-08T00:00:00.000Z'),
                  sortKey: '1',
                  action: 'ai.script.executed',
                  actorType: 'ai_agent',
                  actorEmail: null,
                  actorId: 'agent-1',
                  resourceType: 'device',
                  resourceId: '11111111-1111-1111-1111-111111111111',
                  resourceName: 'host-1',
                  result: 'dispatched',
                  details: {
                    executionId: 'exec-1',
                    aiInitiatorKind: 'ai_assistant',
                    aiSessionId: 'sess-super-secret',
                    aiAgentRunId: 'run-super-secret',
                  },
                  errorMessage: null,
                  ipAddress: null,
                  initiatedBy: 'ai',
                  actorName: null,
                },
              ]),
            })),
          })),
        })),
      })),
    }) as never);

    const res = await app.request(
      '/devices/11111111-1111-1111-1111-111111111111/events',
      { method: 'GET', headers: { Authorization: 'Bearer token' } }
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    const row = body.data.find((r: { action: string }) => r.action === 'ai.script.executed');
    expect(row).toBeDefined();
    expect(row.details).toMatchObject({ executionId: 'exec-1', aiInitiatorKind: 'ai_assistant' });
    expect(row.details).not.toHaveProperty('aiSessionId');
    expect(row.details).not.toHaveProperty('aiAgentRunId');
    expect(JSON.stringify(body)).not.toContain('sess-super-secret');
    expect(JSON.stringify(body)).not.toContain('run-super-secret');
  });

  it('redacts secret-shaped values persisted in details (#6577)', async () => {
    const planted = 'ghp_PLANTEDsecretTOKENvalue6577abcdef';
    vi.mocked(db.select).mockImplementationOnce(() => ({
      from: vi.fn(() => ({
        leftJoin: vi.fn(() => ({
          where: vi.fn(() => ({
            orderBy: vi.fn(() => ({
              limit: vi.fn().mockResolvedValue([
                {
                  id: 'audit-2',
                  timestamp: new Date('2026-02-08T00:00:00.000Z'),
                  sortKey: '1',
                  action: 'device.command',
                  actorType: 'user',
                  actorEmail: 'tech@example.com',
                  actorId: 'user-1',
                  resourceType: 'device',
                  resourceId: '11111111-1111-1111-1111-111111111111',
                  resourceName: 'host-1',
                  result: 'success',
                  details: {
                    command: 'run',
                    payload: { password: planted, note: `token=${planted}` },
                    triggerKind: 'manual',
                  },
                  errorMessage: null,
                  ipAddress: null,
                  initiatedBy: 'manual',
                  actorName: null,
                },
              ]),
            })),
          })),
        })),
      })),
    }) as never);

    const res = await app.request(
      '/devices/11111111-1111-1111-1111-111111111111/events',
      { method: 'GET', headers: { Authorization: 'Bearer token' } }
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(planted);
    const row = JSON.parse(text).data.find((r: { id: string }) => r.id === 'audit-2');
    expect(row.details.payload.password).toBe('[REDACTED]');
    expect(row.details).toMatchObject({ command: 'run', triggerKind: 'manual' });
  });
});

// The feed runs as breeze_app under forced RLS, where only leakproof clauses
// can become index conditions. These tests pin the SHAPE of each arm's WHERE so
// a refactor cannot quietly re-merge the arms into the one-query form that
// walked the whole org (2.4M rows, 13-minute page loads on US, 2026-09-03).
// The runtime proof that the shapes actually hit the partial indexes lives in
// __tests__/integration/deviceEventsFeedIndexes.integration.test.ts.
describe('GET /devices/:id/events — two-arm feed predicate (RLS index promotability)', () => {
  let app: Hono;
  const DEVICE = '11111111-1111-1111-1111-111111111111';

  beforeEach(() => {
    vi.clearAllMocks();
    feedWhereArgs.length = 0;
    mockCappedCounts = [];
    cappedCountWhereArgs.length = 0;
    cappedCountLimitArgs.length = 0;
    app = new Hono();
    app.route('/devices', eventsRoutes);
  });

  async function arms(query: string) {
    const res = await app.request(`/devices/${DEVICE}/events${query}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });
    expect(res.status).toBe(200);
    expect(feedWhereArgs).toHaveLength(2);
    return {
      resource: JSON.stringify(feedWhereArgs[0]),
      details: JSON.stringify(feedWhereArgs[1]),
    };
  }

  it('resource arm keys on resource_id only — never the non-leakproof details->>deviceId', async () => {
    const { resource } = await arms('');
    expect(resource).toContain('resource_id');
    expect(resource).not.toContain("->>'deviceId'");
  });

  it('details arm carries the JSONB key test (the partial-index predicate), the equality, and the disjointness guard', async () => {
    const { details } = await arms('');
    expect(details).toContain("? 'deviceId'");
    expect(details).toContain("->>'deviceId'");
    expect(details).toContain('IS DISTINCT FROM');
    // Unfiltered feed: no actor is excluded from either arm (old OR semantics).
    expect(details).not.toContain("<> 'agent'");
  });

  it('unfiltered Activities feed keeps agent rows in the resource arm (no actor exclusion)', async () => {
    const { resource } = await arms('?limit=50&withTotal=true');
    expect(resource).not.toContain("<> 'agent'");
  });

  it('deliberate-action feed adds actor_type <> agent to both arms (partial index on the resource arm)', async () => {
    const { resource, details } = await arms('?actions=script.,device.command&includeAutomated=true');
    expect(resource).toContain("<> 'agent'");
    expect(resource).toContain('LIKE');
    expect(details).toContain("<> 'agent'");
  });

  it('includeAutomated alone also counts as the deliberate feed', async () => {
    const { resource } = await arms('?includeAutomated=true');
    expect(resource).toContain("<> 'agent'");
    // The automated arm is system-only; the agent's own command-result rows
    // are telemetry.
    expect(resource).toContain("= 'system'");
    expect(resource).not.toContain("'agent')");
  });
});

describe('mergeFeedPage (two-arm page merge)', () => {
  // sortKey mirrors FEED_SORT_KEY: to_char(timestamp, 'YYYYMMDDHH24MISSUS').
  const row = (id: string, sortKey: string) => ({ id, sortKey });

  it('interleaves both arms newest-first and cuts the page', () => {
    const a = [row('a3', '20260103000000000000'), row('a1', '20260101000000000000')];
    const b = [row('b2', '20260102000000000000')];
    expect(mergeFeedPage(a, b, 0, 10).map((r) => r.id)).toEqual(['a3', 'b2', 'a1']);
    expect(mergeFeedPage(a, b, 1, 1).map((r) => r.id)).toEqual(['b2']);
    expect(mergeFeedPage(a, b, 2, 5).map((r) => r.id)).toEqual(['a1']);
  });

  it('orders by the microsecond key, not the millisecond Date, so it matches SQL', () => {
    // Same millisecond (…123ms), different microseconds: SQL puts the later
    // microsecond first. A Date-based merge would see a tie and fall through to
    // the id tiebreak, putting 'zzzz' first — wrong.
    const a = [row('zzzz', '20260101000000123400')];
    const b = [row('aaaa', '20260101000000123900')];
    expect(mergeFeedPage(a, b, 0, 10).map((r) => r.id)).toEqual(['aaaa', 'zzzz']);
  });

  it('breaks exact timestamp ties by id DESC, matching the SQL ORDER BY', () => {
    const a = [row('aaaa', '20260101000000000000')];
    const b = [row('bbbb', '20260101000000000000')];
    expect(mergeFeedPage(a, b, 0, 10).map((r) => r.id)).toEqual(['bbbb', 'aaaa']);
  });

  it('applies the offset even when one arm is empty', () => {
    const a = [row('a3', '20260103000000000000'), row('a2', '20260102000000000000'), row('a1', '20260101000000000000')];
    expect(mergeFeedPage(a, [], 1, 1).map((r) => r.id)).toEqual(['a2']);
    expect(mergeFeedPage([], a, 2, 5).map((r) => r.id)).toEqual(['a1']);
  });
});

describe('GET /devices/:id/events search matches only returned fields', () => {
  let app: Hono;

  // Flatten a drizzle SQL tree into its literal text so a test can see which
  // clauses a condition carries (the schema is mocked with string columns, so
  // the tree cannot be rendered by a dialect here).
  const sqlText = (node: unknown): string => {
    if (node === null || node === undefined) return '';
    if (typeof node !== 'object') return '';
    const n = node as { queryChunks?: unknown[]; value?: unknown };
    if (Array.isArray(n.queryChunks)) return n.queryChunks.map(sqlText).join('');
    if (Array.isArray(n.value) && n.value.every((v) => typeof v === 'string')) return (n.value as string[]).join('');
    return '';
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockCappedCounts = [];
    feedWhereArgs.length = 0;
    app = new Hono();
    app.route('/devices', eventsRoutes);
  });

  it('search never matches the stored details JSON, only action and resource name', async () => {
    const res = await app.request('/devices/11111111-1111-1111-1111-111111111111/events?search=abc', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });
    expect(res.status).toBe(200);
    expect(feedWhereArgs.length).toBeGreaterThan(0);
    for (const where of feedWhereArgs) {
      const text = sqlText(where);
      expect(text).toContain(' ilike ');
      expect(text).not.toMatch(/::text ILIKE/i);
    }
  });
});
