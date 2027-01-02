import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
}));

import { DR_REHEARSAL_STEP_TYPES } from '@breeze/shared/constants';
import { db } from '../db';
import { drExecutions, drPlans } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';
import { validateToolInput } from './aiToolSchemas';
import { registerDRTools } from './aiToolsDR';
import { createDrExecutionAndEnqueue } from './drExecutionService';
import { resolveAiCallerPermissions } from './aiToolsRestoreAuthorization';
import { requiredPermissionsForTool } from './aiGuardrails';
import { ResilienceAuthorizationError } from './resilienceSiteAuthorization';
import { DrPlanDefinitionError } from './drExecutionService';

vi.mock('./drExecutionService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./drExecutionService')>();
  return {
    classifyDrExecutionAuthorizationError: actual.classifyDrExecutionAuthorizationError,
    DrPlanDefinitionError: actual.DrPlanDefinitionError,
    createDrExecutionAndEnqueue: vi.fn(),
  };
});
vi.mock('./aiToolsRestoreAuthorization', () => ({
  resolveAiCallerPermissions: vi.fn(),
}));

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const PLAN_ID = '22222222-2222-2222-2222-222222222222';
const GROUP_ID = '33333333-3333-3333-3333-333333333333';
const EXECUTION_ID = '44444444-4444-4444-4444-444444444444';
const DEVICE_ID = '55555555-5555-5555-5555-555555555555';

const EXPECTED_TOOLS = [
  'query_dr_plans',
  'get_dr_plan_details',
  'get_dr_execution_status',
  'execute_dr_plan',
  'manage_dr_plan',
] as const;

const EXPECTED_TIERS: Record<(typeof EXPECTED_TOOLS)[number], number> = {
  query_dr_plans: 1,
  get_dr_plan_details: 1,
  get_dr_execution_status: 1,
  execute_dr_plan: 3,
  manage_dr_plan: 2,
};

function createQueryChain(rows: any[] = []) {
  const chain: any = {};
  chain.from = vi.fn(() => chain);
  chain.leftJoin = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.groupBy = vi.fn(() => chain);
  chain.orderBy = vi.fn(() => chain);
  chain.limit = vi.fn(() => chain);
  chain.for = vi.fn(() => chain);
  chain.offset = vi.fn(() => chain);
  chain.then = (resolve: (value: any[]) => unknown, reject?: (error: unknown) => unknown) =>
    Promise.resolve(rows).then(resolve, reject);
  return chain;
}

function createInsertChain(rows: any[] = []) {
  const chain: any = {};
  chain.values = vi.fn(() => chain);
  chain.returning = vi.fn(() => Promise.resolve(rows));
  chain.onConflictDoNothing = vi.fn(() => Promise.resolve());
  return chain;
}

function createUpdateChain(rows: any[] = []) {
  const chain: any = {};
  chain.set = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.returning = vi.fn(() => Promise.resolve(rows));
  chain.then = (resolve: (value: any[]) => unknown, reject?: (error: unknown) => unknown) =>
    Promise.resolve(rows).then(resolve, reject);
  return chain;
}

function createDeleteChain(rows: any[] = []) {
  const chain: any = {};
  chain.where = vi.fn(() => chain);
  chain.returning = vi.fn(() => Promise.resolve(rows));
  chain.then = (resolve: (value: any[]) => unknown, reject?: (error: unknown) => unknown) =>
    Promise.resolve(rows).then(resolve, reject);
  return chain;
}

function setDefaultDbMocks() {
  vi.mocked(db.select).mockImplementation(() => createQueryChain([]) as any);
  vi.mocked(db.insert).mockImplementation(() => createInsertChain([]) as any);
  vi.mocked(db.update).mockImplementation(() => createUpdateChain([]) as any);
  vi.mocked(db.delete).mockImplementation(() => createDeleteChain([]) as any);
  vi.mocked(createDrExecutionAndEnqueue).mockResolvedValue({
    id: EXECUTION_ID,
    planId: PLAN_ID,
    orgId: ORG_ID,
    executionType: 'rehearsal',
    status: 'pending',
  } as any);
}

function mockSelectSequence(rowsList: any[][]) {
  let index = 0;
  vi.mocked(db.select).mockImplementation(() => createQueryChain(rowsList[index++] ?? []) as any);
}

function mockInsertSequence(rowsList: any[][]) {
  let index = 0;
  vi.mocked(db.insert).mockImplementation(() => createInsertChain(rowsList[index++] ?? []) as any);
}

function mockUpdateSequence(rowsList: any[][]) {
  let index = 0;
  vi.mocked(db.update).mockImplementation(() => createUpdateChain(rowsList[index++] ?? []) as any);
}

/** The approved definition an execute_dr_plan release carries into the handler. */
function approvedContext(groups: unknown[], overrides: Record<string, unknown> = {}) {
  return {
    actionIntentId: 'intent-1',
    verifiedDrPlan: {
      digest: 'approved-digest',
      definition: {
        planId: PLAN_ID, orgId: ORG_ID, updatedAt: '2026-08-01T00:00:00.000Z', status: 'active',
        groups: groups as any, ...overrides,
      },
    },
  };
}

function makeAuth(): AuthContext {
  return {
    user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
    token: { mfa: true } as any,
    partnerId: null,
    orgId: ORG_ID,
    scope: 'organization',
    principal: { kind: 'user_session' },
    allowedSiteIds: undefined,
    accessibleOrgIds: [ORG_ID],
    canAccessOrg: (orgId: string) => orgId === ORG_ID,
    orgCondition: vi.fn(() => undefined),
  } as any;
}

function buildToolMap(): Map<string, AiTool> {
  const toolMap = new Map<string, AiTool>();
  registerDRTools(toolMap);
  return toolMap;
}

function prepareHandlerMocks(toolName: string) {
  const planRow = {
    id: PLAN_ID,
    orgId: ORG_ID,
    name: 'Primary DR Plan',
    description: 'Main failover plan',
    status: 'active',
    rpoTargetMinutes: 15,
    rtoTargetMinutes: 60,
    createdBy: 'user-1',
    createdAt: new Date('2026-03-01T00:00:00Z'),
    updatedAt: new Date('2026-03-02T00:00:00Z'),
  };
  const groupRow = {
    id: GROUP_ID,
    name: 'Group A',
    sequence: 1,
    devices: [DEVICE_ID],
    restoreConfig: {
      commandType: 'vm_restore_from_backup',
      payload: { snapshotId: 'snapshot-1' },
    },
    estimatedDurationMinutes: 20,
  };

  switch (toolName) {
    case 'query_dr_plans':
      mockSelectSequence([[
        {
          ...planRow,
          groupCount: 1,
        },
      ]]);
      break;
    case 'get_dr_plan_details':
      mockSelectSequence([[planRow], [groupRow]]);
      break;
    case 'get_dr_execution_status':
      mockSelectSequence([
        [{
          id: EXECUTION_ID,
          planId: PLAN_ID,
          orgId: ORG_ID,
          executionType: 'rehearsal',
          status: 'pending',
          results: {},
          startedAt: new Date('2026-03-02T00:00:00Z'),
          completedAt: null,
          initiatedBy: 'user-1',
          createdAt: new Date('2026-03-02T00:00:00Z'),
        }],
        [planRow],
        [groupRow],
      ]);
      break;
    case 'execute_dr_plan':
      mockSelectSequence([[planRow], [groupRow]]);
      vi.mocked(createDrExecutionAndEnqueue).mockResolvedValueOnce({
        id: EXECUTION_ID,
        planId: PLAN_ID,
        orgId: ORG_ID,
        executionType: 'rehearsal',
        status: 'pending',
      } as any);
      break;
    case 'manage_dr_plan':
      mockSelectSequence([[planRow]]);
      mockUpdateSequence([[{ ...planRow, name: 'Updated DR Plan' }]]);
      break;
    default:
      mockSelectSequence([[]]);
  }
}

describe('registerDRTools', () => {
  let toolMap: Map<string, AiTool>;

  beforeEach(() => {
    vi.clearAllMocks();
    setDefaultDbMocks();
    toolMap = buildToolMap();
  });

  it('registers all expected DR tools', () => {
    expect(toolMap.size).toBe(EXPECTED_TOOLS.length);
    expect(Array.from(toolMap.keys()).sort()).toEqual([...EXPECTED_TOOLS].sort());
  });

  it.each(Object.entries(EXPECTED_TIERS))('assigns tier %s -> %s', (toolName, tier) => {
    expect(toolMap.get(toolName)!.tier).toBe(tier);
  });

  it.each([
    ['query_dr_plans', { status: 'active', limit: 10 }],
    ['get_dr_plan_details', { planId: PLAN_ID }],
    ['get_dr_execution_status', { executionId: EXECUTION_ID }],
    ['execute_dr_plan', { planId: PLAN_ID, executionType: 'rehearsal' }],
    ['manage_dr_plan', { action: 'create_plan', name: 'Primary DR Plan', rpoTargetMinutes: 15, rtoTargetMinutes: 60 }],
  ])('accepts valid input for %s', (toolName, input) => {
    expect(validateToolInput(toolName, input as Record<string, unknown>)).toEqual({ success: true });
  });

  it.each([
    ['query_dr_plans', { status: 'invalid' }],
    ['get_dr_plan_details', {}],
    ['get_dr_execution_status', { executionId: 'not-a-uuid' }],
    ['execute_dr_plan', { planId: PLAN_ID }],
    ['manage_dr_plan', { action: 'add_group' }],
  ])('rejects invalid input for %s', (toolName, input) => {
    const result = validateToolInput(toolName, input as Record<string, unknown>);
    expect(result.success).toBe(false);
  });
});

describe('aiToolsDR handlers', () => {
  let toolMap: Map<string, AiTool>;

  beforeEach(() => {
    vi.clearAllMocks();
    setDefaultDbMocks();
    toolMap = buildToolMap();
  });

  it.each([
    ['query_dr_plans', {}],
    ['get_dr_plan_details', { planId: PLAN_ID }],
    ['get_dr_execution_status', { executionId: EXECUTION_ID }],
    ['execute_dr_plan', { planId: PLAN_ID, executionType: 'rehearsal' }],
    ['manage_dr_plan', { action: 'update_plan', planId: PLAN_ID, name: 'Updated DR Plan' }],
  ])('%s handler returns a JSON string', async (toolName, input) => {
    prepareHandlerMocks(toolName);
    const result = await toolMap.get(toolName)!.handler(input as Record<string, unknown>, makeAuth(), approvedContext([]));
    expect(typeof result).toBe('string');
    expect(() => JSON.parse(result)).not.toThrow();
  });

  // ── W05b Task 7: BARE_METAL_REBUILD restoreConfig goes through the step schema ──
  describe('manage_dr_plan BARE_METAL_REBUILD restoreConfig', () => {
    const HOST_ID = '99999999-9999-4999-8999-999999999999';
    const planRow = { id: PLAN_ID, orgId: ORG_ID, name: 'Primary DR Plan', status: 'active' };

    it('rejects waitTimeoutMinutes below the floor without touching the database', async () => {
      const result = JSON.parse(await toolMap.get('manage_dr_plan')!.handler({
        action: 'add_group', planId: PLAN_ID, name: 'Tier 1', devices: [DEVICE_ID],
        restoreConfig: { commandType: 'BARE_METAL_REBUILD', waitTimeoutMinutes: 2 },
      }, makeAuth()));
      expect(result.error).toMatch(/restoreConfig/);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('rejects a rebuildHostDeviceId that is not a device of the plan org', async () => {
      // plan lookup → found; the plan-org device lookup finds only the group's device.
      mockSelectSequence([[planRow], [{ id: DEVICE_ID, siteId: null }]]);
      const result = JSON.parse(await toolMap.get('manage_dr_plan')!.handler({
        action: 'add_group', planId: PLAN_ID, name: 'Tier 1', devices: [DEVICE_ID],
        restoreConfig: { commandType: 'BARE_METAL_REBUILD', rebuildHostDeviceId: HOST_ID },
      }, makeAuth()));
      expect(result.error).toBe('One or more devices do not belong to this organization');
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('stores the normalised config (defaults applied) when the host is reachable', async () => {
      mockSelectSequence([
        [planRow],
        [{ id: DEVICE_ID, siteId: null }, { id: HOST_ID, siteId: null }], // both are in the plan's org
        [{ id: PLAN_ID, orgId: ORG_ID }], // plan row lock
        [], // no pending or running execution
      ]);
      mockInsertSequence([[{ id: GROUP_ID }]]);
      // The plan revision bump must match the plan row.
      vi.mocked(db.update).mockImplementation(() => createUpdateChain([{ id: PLAN_ID }]) as any);
      const result = JSON.parse(await toolMap.get('manage_dr_plan')!.handler({
        action: 'add_group', planId: PLAN_ID, name: 'Tier 1', devices: [DEVICE_ID],
        restoreConfig: { commandType: 'BARE_METAL_REBUILD', rebuildHostDeviceId: HOST_ID },
      }, makeAuth()));
      expect(result.success).toBe(true);
      const inserted = vi.mocked(db.insert).mock.results[0]!.value.values.mock.calls[0][0];
      expect(inserted.restoreConfig).toEqual({
        commandType: 'BARE_METAL_REBUILD',
        snapshotSelection: 'latest_restorable',
        rebuildHostDeviceId: HOST_ID,
        outputDir: '/var/lib/breeze/rebuild/out',
        waitTimeoutMinutes: 1440,
      });
    });

    it('update_group validates restoreConfig the same way', async () => {
      mockSelectSequence([[{ id: GROUP_ID, orgId: ORG_ID, devices: [DEVICE_ID] }]]);
      const result = JSON.parse(await toolMap.get('manage_dr_plan')!.handler({
        action: 'update_group', planId: PLAN_ID, groupId: GROUP_ID,
        restoreConfig: { commandType: 'BARE_METAL_REBUILD', outputDir: 'relative/path' },
      }, makeAuth()));
      expect(result.error).toMatch(/restoreConfig/);
      expect(db.update).not.toHaveBeenCalled();
    });
  });

  it('uses orgCondition for org-scoped DR queries', async () => {
    prepareHandlerMocks('query_dr_plans');
    const auth = makeAuth();

    await toolMap.get('query_dr_plans')!.handler({}, auth);

    expect(auth.orgCondition).toHaveBeenCalled();
  });

  it('safeHandler returns error JSON when the handler throws', async () => {
    vi.mocked(db.select).mockImplementation(() => {
      throw new Error('boom');
    });

    const result = await toolMap.get('query_dr_plans')!.handler({}, makeAuth());
    const parsed = JSON.parse(result);

    expect(parsed).toEqual({ error: 'Operation failed. Check server logs for details.' });
  });
});

describe('manage_dr_plan:create_plan write-org resolution (#6667)', () => {
  let toolMap: Map<string, AiTool>;

  beforeEach(() => {
    vi.clearAllMocks();
    setDefaultDbMocks();
    toolMap = buildToolMap();
  });

  // A partner tech reachable to TWO orgs with no anchored auth.orgId — the
  // shape that silently picked accessibleOrgIds[0] before the fix.
  function multiOrgAuth(): AuthContext {
    return {
      user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
      token: { mfa: true } as any,
      partnerId: 'partner-1',
      orgId: null,
      scope: 'partner',
      principal: { kind: 'user_session' },
      accessibleOrgIds: [ORG_ID, 'org-2'],
      canAccessOrg: (orgId: string) => orgId === ORG_ID || orgId === 'org-2',
      orgCondition: vi.fn(() => undefined),
    } as any;
  }

  const CREATE_INPUT = { action: 'create_plan', name: 'Primary DR Plan', rpoTargetMinutes: 15, rtoTargetMinutes: 60 };

  it('refuses with the ambiguous-org error and inserts nothing when orgId is omitted', async () => {
    const result = JSON.parse(await toolMap.get('manage_dr_plan')!.handler(CREATE_INPUT, multiOrgAuth()));
    expect(result.error).toBe('orgId is required: you have access to multiple organizations');
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('uses the explicit accessible orgId for the insert', async () => {
    mockInsertSequence([[{ id: PLAN_ID, orgId: 'org-2', name: 'Primary DR Plan' }]]);

    const result = JSON.parse(await toolMap.get('manage_dr_plan')!.handler(
      { ...CREATE_INPUT, orgId: 'org-2' },
      multiOrgAuth(),
    ));

    expect(result.success).toBe(true);
    expect(result.plan.orgId).toBe('org-2');
  });
});

describe('DR plan tools match the route', () => {
  let toolMap: Map<string, AiTool>;
  const OTHER_PLAN_GROUP = '66666666-6666-6666-6666-666666666666';
  const planRow = { id: PLAN_ID, orgId: ORG_ID, name: 'Primary DR Plan', status: 'active' };
  const bareMetalGroup = {
    id: GROUP_ID, name: 'Rebuild', sequence: 1, devices: [DEVICE_ID],
    restoreConfig: { commandType: 'BARE_METAL_REBUILD', snapshotSelection: 'latest_restorable' },
    estimatedDurationMinutes: null,
  };
  const grant = (...perms: Array<[string, string]>) => ({
    permissions: perms.map(([resource, action]) => ({ resource, action })),
    partnerId: null, orgId: ORG_ID, roleId: 'r', scope: 'organization' as const,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    setDefaultDbMocks();
    toolMap = buildToolMap();
  });

  it.each(['create_plan', 'update_plan', 'add_group', 'update_group', 'delete_group'])(
    'manage_dr_plan:%s requires devices:write like routes/dr.ts',
    (action) => {
      expect(requiredPermissionsForTool('manage_dr_plan', { action })).toEqual([{ resource: 'devices', action: 'write' }]);
    },
  );

  it('execute_dr_plan refuses a call that carries no approved definition', async () => {
    mockSelectSequence([[planRow]]);
    const result = JSON.parse(await toolMap.get('execute_dr_plan')!.handler(
      { planId: PLAN_ID, executionType: 'rehearsal' }, makeAuth(),
    ));
    expect(result.error).toBe('approved_definition_required');
    expect(createDrExecutionAndEnqueue).not.toHaveBeenCalled();
  });

  it('execute_dr_plan refuses an approved definition of another plan', async () => {
    mockSelectSequence([[planRow]]);
    const result = JSON.parse(await toolMap.get('execute_dr_plan')!.handler(
      { planId: PLAN_ID, executionType: 'rehearsal' }, makeAuth(),
      approvedContext([], { planId: '77777777-7777-7777-7777-777777777777' }),
    ));
    expect(result.error).toBe('approved_definition_required');
    expect(createDrExecutionAndEnqueue).not.toHaveBeenCalled();
  });

  it('execute_dr_plan refuses an approved definition that arrives without the release intent id', async () => {
    mockSelectSequence([[planRow]]);
    const { verifiedDrPlan } = approvedContext([]);
    const result = JSON.parse(await toolMap.get('execute_dr_plan')!.handler(
      { planId: PLAN_ID, executionType: 'rehearsal' }, makeAuth(), { verifiedDrPlan },
    ));
    expect(result.error).toBe('approved_definition_required');
    expect(createDrExecutionAndEnqueue).not.toHaveBeenCalled();
  });

  it('execute_dr_plan refuses an approved definition of another org', async () => {
    mockSelectSequence([[planRow]]);
    const result = JSON.parse(await toolMap.get('execute_dr_plan')!.handler(
      { planId: PLAN_ID, executionType: 'rehearsal' }, makeAuth(),
      approvedContext([], { orgId: '88888888-8888-8888-8888-888888888888' }),
    ));
    expect(result.error).toBe('approved_definition_required');
    expect(createDrExecutionAndEnqueue).not.toHaveBeenCalled();
  });

  it('execute_dr_plan hands the approved definition to the execution unchanged', async () => {
    mockSelectSequence([[planRow]]);
    vi.mocked(resolveAiCallerPermissions).mockResolvedValue(grant(['devices', 'execute'], ['backup', 'write']) as any);
    const context = approvedContext([bareMetalGroup]);
    const result = JSON.parse(await toolMap.get('execute_dr_plan')!.handler(
      { planId: PLAN_ID, executionType: 'rehearsal' }, makeAuth(), context,
    ));
    expect(result.success).toBe(true);
    expect(result.groupCount).toBe(1);
    expect(createDrExecutionAndEnqueue).toHaveBeenCalledWith(expect.objectContaining({
      verifiedDefinition: context.verifiedDrPlan,
    }));
  });

  it('execute_dr_plan reports a plan changed since approval', async () => {
    mockSelectSequence([[planRow]]);
    vi.mocked(createDrExecutionAndEnqueue).mockReset();
    vi.mocked(createDrExecutionAndEnqueue).mockRejectedValue(new DrPlanDefinitionError('dr_plan_changed'));
    const result = JSON.parse(await toolMap.get('execute_dr_plan')!.handler(
      { planId: PLAN_ID, executionType: 'failover' }, makeAuth(), approvedContext([]),
    ));
    expect(result.error).toBe('dr_plan_changed');
  });

  it('execute_dr_plan refuses a BARE_METAL_REBUILD plan without backup:write', async () => {
    mockSelectSequence([[planRow]]);
    vi.mocked(resolveAiCallerPermissions).mockResolvedValue(grant(['devices', 'execute']) as any);

    const result = JSON.parse(await toolMap.get('execute_dr_plan')!.handler(
      { planId: PLAN_ID, executionType: 'rehearsal' }, makeAuth(), approvedContext([bareMetalGroup]),
    ));

    expect(result.error).toBe('backup_write_required');
    expect(createDrExecutionAndEnqueue).not.toHaveBeenCalled();
  });

  it('execute_dr_plan runs a BARE_METAL_REBUILD plan with backup:write', async () => {
    mockSelectSequence([[planRow]]);
    vi.mocked(resolveAiCallerPermissions).mockResolvedValue(grant(['devices', 'execute'], ['backup', 'write']) as any);

    const result = JSON.parse(await toolMap.get('execute_dr_plan')!.handler(
      { planId: PLAN_ID, executionType: 'rehearsal' }, makeAuth(), approvedContext([bareMetalGroup]),
    ));

    expect(result.success).toBe(true);
    expect(createDrExecutionAndEnqueue).toHaveBeenCalledOnce();
  });

  it('execute_dr_plan does not need backup:write for a plan without bare-metal groups', async () => {
    prepareHandlerMocks('execute_dr_plan');
    const result = JSON.parse(await toolMap.get('execute_dr_plan')!.handler(
      { planId: PLAN_ID, executionType: 'rehearsal' }, makeAuth(), approvedContext([]),
    ));
    expect(result.success).toBe(true);
    expect(resolveAiCallerPermissions).not.toHaveBeenCalled();
  });

  it('execute_dr_plan reports the service authorization denial like the route', async () => {
    prepareHandlerMocks('execute_dr_plan');
    vi.mocked(createDrExecutionAndEnqueue).mockReset();
    vi.mocked(createDrExecutionAndEnqueue).mockRejectedValue(new ResilienceAuthorizationError(403, 'site_access_denied'));

    const result = JSON.parse(await toolMap.get('execute_dr_plan')!.handler(
      { planId: PLAN_ID, executionType: 'failover' }, makeAuth(), approvedContext([]),
    ));

    expect(result.error).toBe('site_access_denied');
  });

  it('execute_dr_plan says which groups keep a plan from being rehearsed', async () => {
    prepareHandlerMocks('execute_dr_plan');
    vi.mocked(createDrExecutionAndEnqueue).mockReset();
    vi.mocked(createDrExecutionAndEnqueue).mockRejectedValue(
      new DrPlanDefinitionError('rehearsal_not_supported', { message: 'cannot be rehearsed: DB tier', groups: ['DB tier'] }),
    );

    const result = JSON.parse(await toolMap.get('execute_dr_plan')!.handler(
      { planId: PLAN_ID, executionType: 'rehearsal' }, makeAuth(), approvedContext([]),
    ));

    expect(result).toEqual({
      error: 'rehearsal_not_supported', message: 'cannot be rehearsed: DB tier', groups: ['DB tier'],
    });
  });

  it('execute_dr_plan tells the model which step types a rehearsal runs', () => {
    const { description } = toolMap.get('execute_dr_plan')!.definition;
    for (const type of DR_REHEARSAL_STEP_TYPES) expect(description).toContain(type);
    expect(description).toMatch(/refused/);
  });

  it('add_group refuses a device outside the plan org', async () => {
    // plan, then the plan-org device lookup finds only one of the two.
    mockSelectSequence([[planRow], [{ id: DEVICE_ID }]]);
    const result = JSON.parse(await toolMap.get('manage_dr_plan')!.handler({
      action: 'add_group', planId: PLAN_ID, name: 'g', devices: [DEVICE_ID, OTHER_PLAN_GROUP],
    }, makeAuth()));

    expect(result.error).toBe('One or more devices do not belong to this organization');
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('add_group refuses a dependsOnGroupId that is not a group of the same plan', async () => {
    // plan, proposed devices, then the write path: plan lock, no execution, predecessor lookup finds nothing
    mockSelectSequence([[planRow], [{ id: DEVICE_ID }], [{ id: PLAN_ID }], [], []]);
    const result = JSON.parse(await toolMap.get('manage_dr_plan')!.handler({
      action: 'add_group', planId: PLAN_ID, name: 'g', devices: [DEVICE_ID], dependsOnGroupId: OTHER_PLAN_GROUP,
    }, makeAuth()));

    expect(result.error).toBe('dependsOnGroupId must reference another group in the same DR plan');
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('add_group and update_group refuse a predecessor that runs later', async () => {
    const later = { id: OTHER_PLAN_GROUP, sequence: 3, dependsOnGroupId: null };
    mockSelectSequence([[planRow], [{ id: DEVICE_ID }], [{ id: PLAN_ID }], [], [later]]);
    const added = JSON.parse(await toolMap.get('manage_dr_plan')!.handler({
      action: 'add_group', planId: PLAN_ID, name: 'g', devices: [DEVICE_ID], sequence: 1, dependsOnGroupId: OTHER_PLAN_GROUP,
    }, makeAuth()));
    expect(added.error).toMatch(/runs before it/);

    mockSelectSequence([[{ id: GROUP_ID, orgId: ORG_ID, devices: [DEVICE_ID] }], [{ id: PLAN_ID }], [], [later, { id: GROUP_ID, sequence: 1, dependsOnGroupId: null }]]);
    const updated = JSON.parse(await toolMap.get('manage_dr_plan')!.handler({
      action: 'update_group', planId: PLAN_ID, groupId: GROUP_ID, dependsOnGroupId: OTHER_PLAN_GROUP,
    }, makeAuth()));
    expect(updated.error).toMatch(/runs before it/);
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('delete_group refuses a group another group depends on', async () => {
    mockSelectSequence([[{ id: GROUP_ID, orgId: ORG_ID, devices: [DEVICE_ID] }], [{ id: PLAN_ID }], [], [{ id: OTHER_PLAN_GROUP }]]);
    const result = JSON.parse(await toolMap.get('manage_dr_plan')!.handler({
      action: 'delete_group', planId: PLAN_ID, groupId: GROUP_ID,
    }, makeAuth()));
    expect(result.error).toBe('Another recovery group depends on this group. Change or remove that dependency first.');
    expect(db.delete).not.toHaveBeenCalled();
  });

  // Every plan and group write goes through drPlanWrites: it locks the plan
  // row (execution creation takes the same lock), refuses while an execution
  // is pending or running, and moves the plan revision in the same
  // transaction, so an approval pinned before the change no longer matches.
  describe('plan and group writes go through the locked plan write path', () => {
    const group = { id: GROUP_ID, orgId: ORG_ID, devices: [DEVICE_ID] };
    const locked = [{ id: PLAN_ID, orgId: ORG_ID }];
    const running = [{ id: EXECUTION_ID }];
    const WRITES = [
      ['update_plan', { action: 'update_plan', planId: PLAN_ID, name: 'x' }, [planRow]],
      ['add_group', { action: 'add_group', planId: PLAN_ID, name: 'g' }, [planRow]],
      ['update_group', { action: 'update_group', planId: PLAN_ID, groupId: GROUP_ID, name: 'x' }, [group]],
      ['delete_group', { action: 'delete_group', planId: PLAN_ID, groupId: GROUP_ID }, [group]],
    ] as const;

    it.each(WRITES)('%s is refused while an execution is pending or running', async (_name, input, first) => {
      mockSelectSequence([[...first], locked, running]);
      const result = JSON.parse(await toolMap.get('manage_dr_plan')!.handler({ ...input }, makeAuth()));
      expect(result.error).toBe('dr_plan_execution_in_progress');
      expect(db.update).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
      expect(db.delete).not.toHaveBeenCalled();
    });

    it.each(WRITES)('%s locks the plan row before it checks for executions', async (_name, input, first) => {
      const chains: any[] = [];
      const rows = [[...first], locked, []];
      vi.mocked(db.select).mockImplementation((() => {
        const chain = createQueryChain(rows[chains.length] ?? []);
        chains.push(chain);
        return chain;
      }) as any);
      vi.mocked(db.update).mockImplementation((() => createUpdateChain([{ id: PLAN_ID }])) as any);
      vi.mocked(db.insert).mockImplementation((() => createInsertChain([{ id: GROUP_ID }])) as any);
      vi.mocked(db.delete).mockImplementation((() => createDeleteChain([{ id: GROUP_ID }])) as any);
      const result = JSON.parse(await toolMap.get('manage_dr_plan')!.handler({ ...input }, makeAuth()));
      expect(result.error).toBeUndefined();
      expect(chains[1].from).toHaveBeenCalledWith(drPlans);
      expect(chains[1].for).toHaveBeenCalledWith('update');
      expect(chains[2].from).toHaveBeenCalledWith(drExecutions);
    });

    it.each(WRITES)('%s refuses, writing nothing, when the plan row is gone', async (_name, input, first) => {
      mockSelectSequence([[...first], []]);
      const result = JSON.parse(await toolMap.get('manage_dr_plan')!.handler({ ...input }, makeAuth()));
      expect(result.error).toBe('Plan not found or access denied');
      expect(db.update).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
      expect(db.delete).not.toHaveBeenCalled();
    });

    it.each([
      ['update_group', { action: 'update_group', planId: PLAN_ID, groupId: GROUP_ID, name: 'x' }, 'Group not found or access denied'],
      ['delete_group', { action: 'delete_group', planId: PLAN_ID, groupId: GROUP_ID }, 'Group not found or access denied'],
      ['update_plan', { action: 'update_plan', planId: PLAN_ID, name: 'x' }, 'Plan not found or access denied'],
    ] as const)('%s reports an error when its write matches no row', async (name, input, error) => {
      mockSelectSequence([name === 'update_plan' ? [planRow] : [group], locked, []]);
      vi.mocked(db.update).mockImplementation(((table: unknown) => createUpdateChain(table === drPlans && name !== 'update_plan' ? [{ id: PLAN_ID }] : [])) as any);
      vi.mocked(db.delete).mockImplementation((() => createDeleteChain([])) as any);
      const result = JSON.parse(await toolMap.get('manage_dr_plan')!.handler({ ...input }, makeAuth()));
      expect(result.error).toBe(error);
    });

    it.each(WRITES)('%s moves dr_plans.updated_at with the write', async (_name, input, first) => {
      mockSelectSequence([[...first], locked, []]);
      const order: string[] = [];
      const planSets: Record<string, unknown>[] = [];
      vi.mocked(db.update).mockImplementation(((table: unknown) => {
        order.push(table === drPlans ? 'plan' : 'group-write');
        const chain = createUpdateChain([table === drPlans ? { id: PLAN_ID } : { id: GROUP_ID }]);
        if (table === drPlans) chain.set = vi.fn((values: Record<string, unknown>) => { planSets.push(values); return chain; });
        return chain;
      }) as any);
      vi.mocked(db.insert).mockImplementation((() => { order.push('group-write'); return createInsertChain([{ id: GROUP_ID }]); }) as any);
      vi.mocked(db.delete).mockImplementation((() => { order.push('group-write'); return createDeleteChain([{ id: GROUP_ID }]); }) as any);
      const result = JSON.parse(await toolMap.get('manage_dr_plan')!.handler({ ...input }, makeAuth()));
      expect(result.error).toBeUndefined();
      expect(order).toContain('plan');
      expect(planSets.some((values) => values.updatedAt instanceof Date)).toBe(true);
    });
  });

  it('update_group refuses a group depending on itself and a device outside the plan org', async () => {
    mockSelectSequence([[{ id: GROUP_ID, orgId: ORG_ID, devices: [DEVICE_ID] }], [{ id: PLAN_ID }], []]);
    const self = JSON.parse(await toolMap.get('manage_dr_plan')!.handler({
      action: 'update_group', planId: PLAN_ID, groupId: GROUP_ID, dependsOnGroupId: GROUP_ID,
    }, makeAuth()));
    expect(self.error).toBe('dependsOnGroupId must reference another group in the same DR plan');

    mockSelectSequence([[{ id: GROUP_ID, orgId: ORG_ID, devices: [DEVICE_ID] }], []]);
    const foreign = JSON.parse(await toolMap.get('manage_dr_plan')!.handler({
      action: 'update_group', planId: PLAN_ID, groupId: GROUP_ID, devices: [OTHER_PLAN_GROUP],
    }, makeAuth()));
    expect(foreign.error).toBe('One or more devices do not belong to this organization');
    expect(db.update).not.toHaveBeenCalled();
  });
  // Two DR step types belong to features the feature maturity registry hides by default.
  // manage_dr_plan follows the REST rule: adding a group with one, or changing a group to one,
  // is refused while the feature is not previewed; a group that already stores one stays editable.
  describe('manage_dr_plan step types of features hidden by default', () => {
    const plan = { id: PLAN_ID, orgId: ORG_ID, name: 'Primary DR Plan', status: 'active' };
    const group = { id: GROUP_ID, orgId: ORG_ID, devices: [] };
    const locked = [{ id: PLAN_ID, orgId: ORG_ID }];

    beforeEach(() => {
      vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
      vi.mocked(db.update).mockImplementation((() => createUpdateChain([{ id: GROUP_ID }])) as any);
      vi.mocked(db.insert).mockImplementation((() => createInsertChain([{ id: GROUP_ID }])) as any);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    const run = (input: Record<string, unknown>) =>
      toolMap.get('manage_dr_plan')!.handler(input, makeAuth()).then((r) => JSON.parse(r));

    it('add_group refuses a hidden step type while not previewed', async () => {
      mockSelectSequence([[plan], locked, []]);
      const result = await run({ action: 'add_group', planId: PLAN_ID, name: 'g', restoreConfig: { commandType: 'vm_instant_boot' } });
      expect(result).toEqual({ error: 'step_type_unavailable' });
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('add_group adds the group when the feature is previewed', async () => {
      vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'backup_instant_boot');
      mockSelectSequence([[plan], locked, []]);
      const result = await run({ action: 'add_group', planId: PLAN_ID, name: 'g', restoreConfig: { commandType: 'vm_instant_boot' } });
      expect(result.success).toBe(true);
    });

    it('update_group refuses changing a group to a hidden step type', async () => {
      mockSelectSequence([[group], locked, [], [{ restoreConfig: { commandType: 'hyperv_restore' } }]]);
      const result = await run({
        action: 'update_group', planId: PLAN_ID, groupId: GROUP_ID, restoreConfig: { commandType: 'vm_restore_from_backup' },
      });
      expect(result).toEqual({ error: 'step_type_unavailable' });
      expect(db.update).not.toHaveBeenCalled();
    });

    it('update_group keeps a group editable when it already stores the hidden step type', async () => {
      mockSelectSequence([[group], locked, [], [{ restoreConfig: { commandType: 'vm_restore_from_backup' } }]]);
      const result = await run({
        action: 'update_group', planId: PLAN_ID, groupId: GROUP_ID, name: 'renamed',
        restoreConfig: { commandType: 'vm_restore_from_backup', payload: { note: 'edited' } },
      });
      expect(result.success).toBe(true);
    });

    it('update_group moving to a visible step type is allowed', async () => {
      mockSelectSequence([[group], locked, []]);
      const result = await run({
        action: 'update_group', planId: PLAN_ID, groupId: GROUP_ID, restoreConfig: { commandType: 'mssql_restore' },
      });
      expect(result.success).toBe(true);
    });

    it('update_group to a hidden step type succeeds when previewed', async () => {
      vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'backup_vm_restore_new');
      mockSelectSequence([[group], locked, [], [{ restoreConfig: { commandType: 'hyperv_restore' } }]]);
      const result = await run({
        action: 'update_group', planId: PLAN_ID, groupId: GROUP_ID, restoreConfig: { commandType: 'vm_restore_from_backup' },
      });
      expect(result.success).toBe(true);
    });
  });
});
