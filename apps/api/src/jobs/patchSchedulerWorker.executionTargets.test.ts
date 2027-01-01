import { beforeEach, describe, expect, it, vi } from 'vitest';

// One scheduler pass judges each device group once, however many assignments
// and policies target it. The real execution-target gate runs here; the DB
// double counts its group reads (the select that carries `hasRuleMembers`).

const GROUP = 'cccccccc-0000-4000-8000-000000000001';
const ORG = '11111111-1111-4111-8111-111111111111';

const state = vi.hoisted(() => ({ groupReads: 0, policies: [] as unknown[], assignments: [] as unknown[] }));

vi.mock('../db', () => {
  const answer = (fields: Record<string, unknown> | undefined): unknown[] => {
    if (fields && 'hasRuleMembers' in fields) {
      state.groupReads += 1;
      return [{ id: GROUP, orgId: ORG, type: 'dynamic', siteId: null, filterFieldsUsed: ['osType'], filterConditions: null, hasRuleMembers: false }];
    }
    if (fields && 'featureLinkId' in fields) return state.policies;
    if (fields && 'roleFilter' in fields) return state.assignments;
    throw new Error('unexpected db.select call');
  };
  const chain = (fields: Record<string, unknown> | undefined) => {
    const c: any = {};
    c.from = vi.fn(() => c);
    c.innerJoin = vi.fn(() => c);
    c.where = vi.fn(async () => answer(fields));
    return c;
  };
  return {
    db: { select: vi.fn((fields?: Record<string, unknown>) => chain(fields)), insert: vi.fn(), update: vi.fn() },
    withSystemDbAccessContext: <T>(fn: () => Promise<T>) => fn(),
  };
});

vi.mock('../db/schema', () => ({
  configurationPolicies: {},
  configPolicyEffectiveFeatureLinks: {},
  configPolicyAssignments: {},
  deviceCommands: {},
  patchJobs: {},
  devices: {},
  deviceGroups: {
    id: 'device_groups.id', orgId: 'device_groups.org_id', type: 'device_groups.type', siteId: 'device_groups.site_id',
    filterFieldsUsed: 'device_groups.filter_fields_used', filterConditions: 'device_groups.filter_conditions',
  },
  organizations: {},
  partners: {},
  sites: {},
}));

vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));
vi.mock('../services/featureConfigResolver', () => ({ maintenanceWindowStatusOf: vi.fn(), resolvePatchPolicyWinnersForDevices: vi.fn() }));
vi.mock('../services/maintenanceWindowBatch', () => ({ resolveMaintenanceSettingsForDevices: vi.fn() }));
vi.mock('./patchJobExecutor', () => ({
  enqueuePatchJob: vi.fn(),
  selectStaleScheduledJobIds: vi.fn(async () => []),
  filterOrphanedJobIds: vi.fn(),
}));
vi.mock('../services/patchJobFinalizer', () => ({ finalizePatchJobDevice: vi.fn() }));
vi.mock('../services/sensitiveCommandPayload', () => ({ terminalPayloadErasureSet: vi.fn(() => ({ payload: null })) }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../services/patchJobSnapshot', () => ({ buildPatchesSnapshot: vi.fn() }));
vi.mock('../services/auditEvents', () => ({ writeAuditEvent: vi.fn(), requestLikeFromSnapshot: vi.fn(() => ({})) }));
vi.mock('../services/configPolicyPatching', () => ({
  backfillMissingPatchSettings: vi.fn(),
  listAllPatchInventory: vi.fn(),
  loadPolicyLocalPatchConfig: vi.fn(async () => ({ ring: { valid: true } })),
  summarizePatchInventory: vi.fn(),
}));
// The expansion is reduced to the gate call it makes for a device group, with
// the options the scheduler passes (configPolicyAssignmentDevices.ts).
vi.mock('../services/configPolicyAssignmentDevices', async () => {
  const { resolveExecutionSafeGroupIds } = await import('../services/executionTargetGating');
  return {
    resolveAssignmentDevices: vi.fn(async (assignment: { targetId: string }, _owner: unknown, options: { scan?: never }) => {
      await resolveExecutionSafeGroupIds([assignment.targetId], { members: { scope: 'group', scan: options.scan } });
      return { deviceIds: [] };
    }),
  };
});
vi.mock('bullmq', () => ({ Queue: class {}, Worker: class {}, Job: class {} }));

import { __testOnly } from './patchSchedulerWorker';

const assignment = { level: 'device_group', targetId: GROUP, roleFilter: null, osFilter: null };
const policy = (id: string) => ({ configPolicyId: id, policyName: id, policyOrgId: ORG, policyPartnerId: null, featureLinkId: `link-${id}` });

beforeEach(() => {
  state.groupReads = 0;
});

describe('patch scheduling judges each device group once per pass', () => {
  it('two assignments, and two policies, on the same group read it once; the next pass reads it again', async () => {
    state.policies = [policy('p1'), policy('p2')];
    state.assignments = [assignment, { ...assignment, roleFilter: ['server'] }];

    await __testOnly.scanAndCreateJobs();
    expect(state.groupReads).toBe(1);

    await __testOnly.scanAndCreateJobs();
    expect(state.groupReads).toBe(2);
  });
});
