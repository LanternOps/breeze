/**
 * #6096 finding 2 — `execute_dr_plan` created (and enqueued) an execution after
 * only `loadPlanWithAccess` (org axis). A device-bound AI run could fail a whole
 * DR plan over onto devices it was never bound to. `manage_dr_plan` add_group
 * had the same hole: the SUBMITTED device ids are gated by `deviceArgs`, but the
 * plan being attached to is not.
 *
 * Finding 13 — the list reads short-circuited on the SITE ceiling alone, so a
 * device-less analysis run (`allowedDeviceIds` set, `allowedSiteIds` undefined)
 * took the unfiltered single-query path.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn() },
  // aiToolsDR imports verifyDeviceAccess from the hub (W05b), which loads commandQueue.
  runOutsideDbContext: vi.fn((fn: any) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));
vi.mock('./drExecutionService', () => ({ createDrExecutionAndEnqueue: vi.fn() }));
// A rebuild step also needs backup:write; these callers hold it.
vi.mock('./aiToolsRestoreAuthorization', () => ({
  resolveAiCallerPermissions: vi.fn(async () => ({ permissions: [{ resource: '*', action: '*' }] })),
}));

import { db } from '../db';
import { createDrExecutionAndEnqueue } from './drExecutionService';
import { registerDRTools } from './aiToolsDR';
import type { AiTool } from './aiTools';
import type { AuthContext } from '../middleware/auth';

const mockDb = db as unknown as { select: ReturnType<typeof vi.fn>; insert: ReturnType<typeof vi.fn> };

function handlerFor(name: string): AiTool['handler'] {
  const reg = new Map<string, AiTool>();
  registerDRTools(reg);
  return reg.get(name)!.handler;
}

function auth(allowedDeviceIds?: string[], allowedSiteIds?: string[]): AuthContext {
  return {
    principal: { kind: 'ai_agent' },
    user: { id: 'u1' },
    orgId: 'org-1',
    scope: 'organization',
    accessibleOrgIds: ['org-1'],
    orgCondition: () => undefined,
    canAccessOrg: () => true,
    allowedDeviceIds,
    allowedSiteIds,
    canAccessSite: (s: string | null | undefined) => (!allowedSiteIds ? true : !!s && allowedSiteIds.includes(s)),
  } as unknown as AuthContext;
}

const DEV_1 = '11111111-1111-4111-8111-111111111111';
const DEV_2 = '22222222-2222-4222-8222-222222222222';
const PLAN = { id: 'plan-1', orgId: 'org-1', name: 'Plan', status: 'active' };

/** The approved definition an execute_dr_plan action intent carries into the handler. */
function approvedContext(groups: unknown[]) {
  return {
    actionIntentId: 'intent-1',
    verifiedDrPlan: {
      digest: 'approved-digest',
      definition: { planId: PLAN.id, orgId: PLAN.orgId, updatedAt: '2026-08-01T00:00:00.000Z', status: PLAN.status, groups: groups as any },
    },
  };
}

/**
 * `select()` (no cols) = plan; `select({id,siteId})` = the org device scan;
 * `select({devices,restoreConfig})` = stored plan groups; anything else = the
 * handler's own group read.
 */
function mockReads(opts: { orgDevices: Array<{ id: string; siteId: string | null }>; storedGroups: Array<{ devices: string[]; restoreConfig?: unknown }> }) {
  mockDb.select.mockImplementation((cols?: any) => {
    if (cols === undefined) {
      return { from: () => ({ where: () => ({ limit: () => Promise.resolve([PLAN]) }) }) };
    }
    if ('id' in cols && 'siteId' in cols && Object.keys(cols).length === 2) {
      return { from: () => ({ where: () => Promise.resolve(opts.orgDevices) }) };
    }
    if ('devices' in cols && 'restoreConfig' in cols && Object.keys(cols).length === 2) {
      return { from: () => ({ where: () => Promise.resolve(opts.storedGroups) }) };
    }
    // The plan write path: the plan row lock (FOR UPDATE) finds the plan, and
    // the pending/running execution check (`select({ id })` on dr_executions) finds none.
    if ('id' in cols && Object.keys(cols).length === 1) {
      return {
        from: () => ({
          where: () => ({
            limit: () => Object.assign(Promise.resolve([]), { for: () => Promise.resolve([{ id: PLAN.id }]) }),
          }),
        }),
      };
    }
    return { from: () => ({ where: () => ({ orderBy: () => Promise.resolve(opts.storedGroups) }) }) };
  });
  mockDb.insert.mockReturnValue({ values: () => ({ returning: () => Promise.resolve([{ id: 'group-1' }]) }) });
  // W03-D10: group writes bump dr_plans.updated_at first.
  (db as unknown as { update: ReturnType<typeof vi.fn> }).update.mockReturnValue({
    set: () => ({ where: () => ({ returning: () => Promise.resolve([{ id: PLAN.id }]) }) }),
  });
}

describe('execute_dr_plan — stored-device scope', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createDrExecutionAndEnqueue).mockResolvedValue({ id: 'exec-1', status: 'queued' } as any);
  });

  it('refuses a plan whose stored groups reach a sibling device at the same site', async () => {
    mockReads({
      orgDevices: [{ id: DEV_1, siteId: 'site-1' }, { id: DEV_2, siteId: 'site-1' }],
      storedGroups: [{ devices: [DEV_2] }],
    });
    const out = JSON.parse(await handlerFor('execute_dr_plan')({ planId: 'plan-1', executionType: 'failover' }, auth([DEV_1], ['site-1']), approvedContext([{ devices: [DEV_2] }])));
    expect(out.error).toBeTruthy();
    expect(out.error).not.toBe('approved_definition_required');
    expect(out.success).toBeUndefined();
    expect(createDrExecutionAndEnqueue).not.toHaveBeenCalled();
  });

  it('refuses for a device-LESS run (allowedDeviceIds set, allowedSiteIds undefined)', async () => {
    mockReads({
      orgDevices: [{ id: DEV_1, siteId: 'site-1' }, { id: DEV_2, siteId: 'site-1' }],
      storedGroups: [{ devices: [DEV_2] }],
    });
    const out = JSON.parse(await handlerFor('execute_dr_plan')({ planId: 'plan-1', executionType: 'failover' }, auth([DEV_1], undefined), approvedContext([{ devices: [DEV_2] }])));
    expect(out.error).toBeTruthy();
    expect(out.error).not.toBe('approved_definition_required');
    expect(createDrExecutionAndEnqueue).not.toHaveBeenCalled();
  });

  it('still executes a plan that only reaches the run\'s own device', async () => {
    mockReads({
      orgDevices: [{ id: DEV_1, siteId: 'site-1' }, { id: DEV_2, siteId: 'site-1' }],
      storedGroups: [{ devices: [DEV_1] }],
    });
    const out = JSON.parse(await handlerFor('execute_dr_plan')({ planId: 'plan-1', executionType: 'failover' }, auth([DEV_1], ['site-1']), approvedContext([{ devices: [DEV_1] }])));
    expect(out.success).toBe(true);
    expect(createDrExecutionAndEnqueue).toHaveBeenCalledOnce();
  });

  // The rebuild host is a device the run uses only in a rehearsal of a rebuild step.
  it.each([
    ['failover', 'BARE_METAL_REBUILD', true],
    ['failback', 'BARE_METAL_REBUILD', true],
    ['failover', 'hyperv_restore', true],
    ['rehearsal', 'hyperv_restore', true],
    ['rehearsal', 'BARE_METAL_REBUILD', false],
    ['rehearsal', 'bare_metal_rebuild', false],
  ])('a %s of a %s group whose host is at another site: started = %s', async (executionType, commandType, started) => {
    const group = { devices: [DEV_1], restoreConfig: { commandType, rebuildHostDeviceId: DEV_2 } };
    mockReads({ orgDevices: [{ id: DEV_1, siteId: 'site-1' }, { id: DEV_2, siteId: 'site-2' }], storedGroups: [group] });
    await handlerFor('execute_dr_plan')({ planId: 'plan-1', executionType }, auth(undefined, ['site-1']), approvedContext([group]));
    expect(createDrExecutionAndEnqueue).toHaveBeenCalledTimes(started ? 1 : 0);
  });

  it('unrestricted caller is unchanged', async () => {
    mockReads({ orgDevices: [], storedGroups: [{ devices: [DEV_2] }] });
    const out = JSON.parse(await handlerFor('execute_dr_plan')({ planId: 'plan-1', executionType: 'failover' }, auth(undefined, undefined), approvedContext([{ devices: [DEV_2] }])));
    expect(out.success).toBe(true);
  });
});

describe('manage_dr_plan add_group — stored-device scope', () => {
  beforeEach(() => vi.clearAllMocks());

  it('refuses to attach a group to a plan already reaching a sibling device', async () => {
    mockReads({
      orgDevices: [{ id: DEV_1, siteId: 'site-1' }, { id: DEV_2, siteId: 'site-1' }],
      storedGroups: [{ devices: [DEV_2] }],
    });
    const out = JSON.parse(await handlerFor('manage_dr_plan')(
      { action: 'add_group', planId: 'plan-1', name: 'g', devices: [DEV_1] },
      auth([DEV_1], ['site-1']),
    ));
    expect(out.error).toBeTruthy();
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it('attaches when the plan only reaches the run\'s own device', async () => {
    // The {id, siteId} device read serves both the org partition scan and
    // add_group's proposed-device check, which expects exactly the
    // submitted ids back — so the org holds only the run's own device here.
    mockReads({
      orgDevices: [{ id: DEV_1, siteId: 'site-1' }],
      storedGroups: [{ devices: [DEV_1] }],
    });
    const out = JSON.parse(await handlerFor('manage_dr_plan')(
      { action: 'add_group', planId: 'plan-1', name: 'g', devices: [DEV_1] },
      auth([DEV_1], ['site-1']),
    ));
    expect(out.success).toBe(true);
  });
});

describe('DR list reads — device-less analysis run must not take the unfiltered path', () => {
  beforeEach(() => vi.clearAllMocks());

  it('query_dr_plans filters for a caller with allowedDeviceIds and no allowedSiteIds', async () => {
    mockDb.select.mockImplementation((cols?: any) => {
      if (cols && 'id' in cols && 'siteId' in cols && Object.keys(cols).length === 2) {
        return { from: () => ({ where: () => Promise.resolve([{ id: DEV_2, siteId: 'site-1' }]) }) };
      }
      if (cols && 'planId' in cols && 'devices' in cols) {
        return { from: () => ({ where: () => Promise.resolve([{ planId: 'plan-1', devices: [DEV_2] }]) }) };
      }
      return {
        from: () => ({
          leftJoin: () => ({
            where: () => ({ groupBy: () => ({ orderBy: () => ({ limit: () => Promise.resolve([{ id: 'plan-1', name: 'SECRET-PLAN', createdAt: new Date() }]) }) }) }),
          }),
        }),
      };
    });
    const out = JSON.parse(await handlerFor('query_dr_plans')({}, auth([DEV_1], undefined)));
    expect(out.plans).toEqual([]);
    expect(JSON.stringify(out)).not.toContain('SECRET-PLAN');
  });
});
