import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

/**
 * An automation runs only for a tenant that is active (organization active or
 * on trial, partner active). The shared run-creation functions refuse before
 * any run record is written; a partner-wide automation keeps only the target
 * devices of active organizations. The tenant statuses come from the unit-test
 * fixture (`__tests__/tenantWorkFixture.ts`), decided by the real rule.
 */

const {
  insertMock,
  insertValuesMock,
  onConflictDoNothingMock,
  publishEventMock,
  selectMock,
  selectDistinctMock,
  transactionMock,
  updateMock,
} = vi.hoisted(() => ({
  insertMock: vi.fn(),
  insertValuesMock: vi.fn(),
  onConflictDoNothingMock: vi.fn(),
  publishEventMock: vi.fn(),
  selectMock: vi.fn(),
  selectDistinctMock: vi.fn(),
  transactionMock: vi.fn(),
  updateMock: vi.fn(),
}));

vi.mock('../db', () => {
  const tx = {
    insert: insertMock,
    update: updateMock,
    select: selectMock,
    selectDistinct: selectDistinctMock,
  };
  transactionMock.mockImplementation((fn: (value: typeof tx) => unknown) => fn(tx));
  return {
    db: { ...tx, transaction: transactionMock, execute: vi.fn() },
    runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
    withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
    withDbAccessContext: vi.fn((_ctx: unknown, fn: () => unknown) => fn()),
    getCurrentDbAccessContext: vi.fn(() => ({ scope: 'system' })),
  };
});

vi.mock('./eventBus', () => ({ publishEvent: publishEventMock }));
vi.mock('./automationReferenceAuthorization', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./automationReferenceAuthorization')>();
  return { ...actual, resolveOwnedAutomationReferences: vi.fn(actual.resolveOwnedAutomationReferences) };
});
vi.mock('./automationActionResults', () => ({
  recordAutomationActionDispatch: vi.fn(),
  reconcileAutomationRun: vi.fn(),
  seedAutomationActionResults: vi.fn(),
  claimAutomationActionDispatch: vi.fn(),
  claimAutomationActionDispatches: vi.fn(),
  stampClaimedAutomationActionOutcome: vi.fn(),
  readAutomationActionState: vi.fn(),
}));

import {
  automationTenantReadError,
  automationTenantReads,
  tenantOrgByDevice,
  tenantStatusByOrg,
  tenantStatusByPartner,
} from '../__tests__/tenantWorkFixture';
import { AutomationTenantInactiveError } from './tenantWorkEligibility';
import { automationActionResults, automationRunDeviceResults, automationRuns } from '../db/schema';
import { resolveOwnedAutomationReferences } from './automationReferenceAuthorization';
import {
  createAutomationRunRecord,
  createConfigPolicyAutomationRun,
  executeConfigPolicyAutomationRun,
} from './automationRuntime';

const ORG_AUTOMATION = {
  id: 'auto-1',
  orgId: 'org-1',
  partnerId: null,
  name: 'Nightly',
  trigger: { type: 'schedule', cronExpression: '0 2 * * *' },
  actions: [{ type: 'execute_command', command: 'echo hi' }],
  conditions: null,
  onFailure: 'stop',
  notificationTargets: null,
  createdBy: 'user-1',
  managedByAgentId: null,
} as any;

const PARTNER_AUTOMATION = { ...ORG_AUTOMATION, id: 'auto-p', orgId: null, partnerId: 'partner-1' } as any;

const NOT_ACTIVE = [
  { label: 'organization suspended', row: { orgStatus: 'suspended' } },
  { label: 'organization churned', row: { orgStatus: 'churned' } },
  { label: 'organization offboarding', row: { orgStatus: 'offboarding' } },
  { label: 'partner pending', row: { partnerStatus: 'pending' } },
  { label: 'partner suspended', row: { partnerStatus: 'suspended' } },
  { label: 'partner churned', row: { partnerStatus: 'churned' } },
  { label: 'organization soft-deleted', row: { orgDeleted: true } },
];

function selectReturning(rows: unknown[]) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
    }),
  };
}

/** The two admission reads `resolveStandaloneAutomationReferencesForAdmission` makes. */
function mockAdmissionSelects() {
  selectMock
    .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) })
    .mockReturnValueOnce(selectReturning([{ partnerId: 'partner-1' }]));
}

function mockInsertReturning(run: Record<string, unknown>) {
  insertValuesMock.mockReturnValue({
    returning: vi.fn().mockResolvedValue([run]),
    onConflictDoNothing: onConflictDoNothingMock.mockReturnValue({ returning: vi.fn().mockResolvedValue([run]) }),
  });
}

/**
 * The run's recorded devices, read on a refused replay: its action rows
 * (`automation_action_results`), then its device rows (`automation_run_device_results`).
 */
/** The run's recorded devices, answered by table whatever order the two reads come in. */
function mockRecordedDevices(actionRowDeviceIds: string[], deviceRowDeviceIds: string[] = actionRowDeviceIds) {
  const byTable = (table: unknown) => {
    if (table === automationActionResults) return actionRowDeviceIds;
    if (table === automationRunDeviceResults) return deviceRowDeviceIds;
    throw new Error('unexpected table for a recorded-device read');
  };
  for (let read = 0; read < 2; read += 1) {
    selectDistinctMock.mockReturnValueOnce({
      from: vi.fn((table: unknown) => ({
        where: vi.fn().mockResolvedValue(byTable(table).map((deviceId) => ({ deviceId }))),
      })),
    });
  }
}

/** The started-event read: the distinct organizations of the run's devices, each under the automation's partner. */
function mockDistinctOrgs(orgIds: string[]) {
  selectDistinctMock.mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      innerJoin: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(orgIds.map((orgId) => ({ orgId, partnerId: 'partner-1' }))),
      }),
    }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  selectMock.mockReset();
  selectDistinctMock.mockReset();
  insertMock.mockReturnValue({ values: insertValuesMock });
  updateMock.mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }) });
  publishEventMock.mockResolvedValue(undefined);
});

describe('createAutomationRunRecord for an organization-owned automation', () => {
  it.each(NOT_ACTIVE)('creates no run record and announces nothing when $label', async ({ row }) => {
    tenantStatusByOrg.set('org-1', row);
    // The occurrence has no earlier run.
    selectMock.mockReturnValueOnce(selectReturning([]));

    await expect(createAutomationRunRecord({
      automation: ORG_AUTOMATION,
      triggeredBy: 'schedule:202612080200',
      boundDeviceIds: ['dev-1'],
      occurrenceKey: 'schedule:202612080200',
    })).rejects.toMatchObject({ status: 409, code: 'TENANT_INACTIVE', reason: 'owner_inactive' });

    expect(transactionMock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
    expect(publishEventMock).not.toHaveBeenCalled();
  });

  it('checks the owner before resolving targets: an unbound run reads no devices', async () => {
    tenantStatusByOrg.set('org-1', { orgStatus: 'suspended' });

    await expect(createAutomationRunRecord({ automation: ORG_AUTOMATION, triggeredBy: 'manual:user-1' }))
      .rejects.toBeInstanceOf(AutomationTenantInactiveError);

    expect(selectMock).not.toHaveBeenCalled();
    expect(automationTenantReads).toEqual([{ kind: 'orgs', ids: ['org-1'] }]);
  });

  it.each([
    { label: 'active', row: { orgStatus: 'active' } },
    { label: 'on trial', row: { orgStatus: 'trial' } },
  ])('creates the run as before when the organization is $label, with one tenant read', async ({ row }) => {
    tenantStatusByOrg.set('org-1', row);
    mockAdmissionSelects();
    mockInsertReturning({ id: 'run-1', status: 'running' });

    const result = await createAutomationRunRecord({
      automation: ORG_AUTOMATION,
      triggeredBy: 'manual:user-1',
      boundDeviceIds: ['dev-1'],
    });

    expect(result).toMatchObject({ run: { id: 'run-1' }, targetDeviceIds: ['dev-1'], reused: false });
    expect(insertValuesMock).toHaveBeenCalledWith(expect.objectContaining({ devicesTargeted: 1, status: 'running' }));
    expect(publishEventMock).toHaveBeenCalledWith('automation.started', 'org-1', expect.anything(), 'automation-runtime');
    expect(automationTenantReads).toEqual([{ kind: 'orgs', ids: ['org-1'] }]);
  });

  it('a failed tenant read creates no run and surfaces the read error', async () => {
    automationTenantReadError.current = new Error('tenant read failed');

    await expect(createAutomationRunRecord({
      automation: ORG_AUTOMATION,
      triggeredBy: 'schedule:202612080200',
      boundDeviceIds: ['dev-1'],
      occurrenceKey: 'schedule:202612080200',
    })).rejects.toThrow('tenant read failed');

    expect(transactionMock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('a replayed trigger for an occurrence whose run already exists gets that run back, even now', async () => {
    tenantStatusByOrg.set('org-1', { orgStatus: 'suspended' });
    const existing = { id: 'run-first', status: 'running', occurrenceKey: 'schedule:202612080200' };
    selectMock.mockReturnValueOnce(selectReturning([existing]));
    // The devices that run recorded; the trigger's own bound set is not used.
    mockRecordedDevices(['dev-recorded']);

    const result = await createAutomationRunRecord({
      automation: ORG_AUTOMATION,
      triggeredBy: 'schedule:202612080200',
      boundDeviceIds: ['dev-1'],
      occurrenceKey: 'schedule:202612080200',
    });

    expect(result).toEqual({ run: existing, targetDeviceIds: ['dev-recorded'], reused: true });
    expect(updateMock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
    expect(publishEventMock).not.toHaveBeenCalled();
  });

  it('a replayed trigger whose run recorded no device yet closes that run failed with the reason', async () => {
    tenantStatusByOrg.set('org-1', { orgStatus: 'suspended' });
    const existing = { id: 'run-first', status: 'running', logs: [], occurrenceKey: 'schedule:202612080200' };
    selectMock.mockReturnValueOnce(selectReturning([existing]));
    mockRecordedDevices([]);
    const setMock = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });
    updateMock.mockReturnValue({ set: setMock });

    const result = await createAutomationRunRecord({
      automation: ORG_AUTOMATION,
      triggeredBy: 'schedule:202612080200',
      boundDeviceIds: ['dev-1'],
      occurrenceKey: 'schedule:202612080200',
    });

    // Terminal: the executor's short-circuit makes any enqueue of it a no-op.
    // The run, then any of its device rows still pending, in the caller's
    // transaction (no transaction of its own).
    expect(updateMock.mock.calls.map(([table]) => table)).toEqual([automationRuns, automationRunDeviceResults]);
    expect(transactionMock).not.toHaveBeenCalled();
    expect(setMock).toHaveBeenNthCalledWith(1, expect.objectContaining({
      status: 'failed',
      completedAt: expect.any(Date),
      logs: [expect.objectContaining({ message: expect.stringContaining('not active, so nothing was run') })],
    }));
    expect(setMock).toHaveBeenNthCalledWith(2, expect.objectContaining({
      status: 'failed',
      completedAt: expect.any(Date),
      error: expect.stringContaining('not active, so nothing was run'),
    }));
    expect(result).toMatchObject({ run: { id: 'run-first', status: 'failed' }, targetDeviceIds: [], reused: true });
    expect(result).not.toHaveProperty('targetsFrozen');
    expect(insertMock).not.toHaveBeenCalled();
    expect(publishEventMock).not.toHaveBeenCalled();
  });

  it('a replay after the run\'s device rows exist but before any action row gets those devices back, and leaves the run open', async () => {
    tenantStatusByOrg.set('org-1', { orgStatus: 'suspended' });
    const existing = { id: 'run-first', status: 'running', logs: [], occurrenceKey: 'schedule:202612080200' };
    selectMock.mockReturnValueOnce(selectReturning([existing]));
    mockRecordedDevices([], ['dev-1', 'dev-2']);

    const result = await createAutomationRunRecord({
      automation: ORG_AUTOMATION,
      triggeredBy: 'schedule:202612080200',
      boundDeviceIds: ['dev-9'],
      occurrenceKey: 'schedule:202612080200',
    });

    // The executor then refuses each of them for the tenant, which closes
    // their device rows; the run is not closed with them still pending.
    expect(result).toEqual({ run: existing, targetDeviceIds: ['dev-1', 'dev-2'], reused: true });
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('a replay after a partial first attempt hands back every recorded device', async () => {
    tenantStatusByOrg.set('org-1', { orgStatus: 'suspended' });
    const existing = { id: 'run-first', status: 'running', logs: [], occurrenceKey: 'schedule:202612080200' };
    selectMock.mockReturnValueOnce(selectReturning([existing]));
    // The first attempt seeded every device row, then died after one action row.
    mockRecordedDevices(['dev-1'], ['dev-1', 'dev-2', 'dev-3']);

    const result = await createAutomationRunRecord({
      automation: ORG_AUTOMATION,
      triggeredBy: 'schedule:202612080200',
      boundDeviceIds: ['dev-9'],
      occurrenceKey: 'schedule:202612080200',
    });

    expect([...result.targetDeviceIds].sort()).toEqual(['dev-1', 'dev-2', 'dev-3']);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('a replayed trigger whose run already finished gets it back unchanged', async () => {
    tenantStatusByOrg.set('org-1', { orgStatus: 'suspended' });
    const existing = { id: 'run-first', status: 'completed', logs: [], occurrenceKey: 'schedule:202612080200' };
    selectMock.mockReturnValueOnce(selectReturning([existing]));
    mockRecordedDevices([]);

    const result = await createAutomationRunRecord({
      automation: ORG_AUTOMATION,
      triggeredBy: 'schedule:202612080200',
      occurrenceKey: 'schedule:202612080200',
    });

    expect(result).toEqual({ run: existing, targetDeviceIds: [], reused: true });
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('a trigger for a new occurrence while not active is refused after finding no earlier run', async () => {
    tenantStatusByOrg.set('org-1', { orgStatus: 'suspended' });
    selectMock.mockReturnValueOnce(selectReturning([]));

    await expect(createAutomationRunRecord({
      automation: ORG_AUTOMATION,
      triggeredBy: 'schedule:202612080300',
      boundDeviceIds: ['dev-1'],
      occurrenceKey: 'schedule:202612080300',
    })).rejects.toBeInstanceOf(AutomationTenantInactiveError);
    expect(insertMock).not.toHaveBeenCalled();
  });
});

describe('createAutomationRunRecord for a partner-wide automation', () => {
  beforeEach(() => {
    tenantOrgByDevice.set('dev-a', 'org-a');
    tenantOrgByDevice.set('dev-b', 'org-b');
    tenantOrgByDevice.set('dev-c', 'org-c');
  });

  it('runs only for the devices of active organizations and announces only to them', async () => {
    tenantStatusByOrg.set('org-b', { orgStatus: 'suspended' });
    tenantStatusByOrg.set('org-c', { orgStatus: 'trial' });
    mockAdmissionSelects();
    mockInsertReturning({ id: 'run-1', status: 'running' });
    mockDistinctOrgs(['org-a', 'org-c']);

    const result = await createAutomationRunRecord({
      automation: PARTNER_AUTOMATION,
      triggeredBy: 'schedule:202612080200',
      boundDeviceIds: ['dev-a', 'dev-b', 'dev-c'],
      occurrenceKey: 'schedule:202612080200',
    });

    expect(result.targetDeviceIds).toEqual(['dev-a', 'dev-c']);
    expect(insertValuesMock).toHaveBeenCalledWith(expect.objectContaining({ devicesTargeted: 2 }));
    expect(publishEventMock.mock.calls.map((call) => call[1])).toEqual(['org-a', 'org-c']);
    // One partner read and one batched device read, whatever the number of organizations.
    expect(automationTenantReads).toEqual([
      { kind: 'partners', ids: ['partner-1'] },
      { kind: 'devices', ids: ['dev-a', 'dev-b', 'dev-c'] },
    ]);
  });

  it('filters a target set it resolved itself the same way', async () => {
    tenantStatusByOrg.set('org-a', { orgStatus: 'churned' });
    // Target resolution: the partner's organizations, then their devices.
    selectMock
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ id: 'org-a' }, { id: 'org-b' }]) }) })
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ id: 'dev-a' }, { id: 'dev-b' }]) }) });
    mockAdmissionSelects();
    mockInsertReturning({ id: 'run-1', status: 'running' });
    mockDistinctOrgs(['org-b']);

    const result = await createAutomationRunRecord({ automation: PARTNER_AUTOMATION, triggeredBy: 'manual:user-1' });

    expect(result.targetDeviceIds).toEqual(['dev-b']);
    expect(insertValuesMock).toHaveBeenCalledWith(expect.objectContaining({ devicesTargeted: 1 }));
  });

  it('creates no run record when no target organization is active', async () => {
    tenantStatusByOrg.set('org-a', { orgStatus: 'suspended' });
    tenantStatusByOrg.set('org-b', { orgStatus: 'offboarding' });

    await expect(createAutomationRunRecord({
      automation: PARTNER_AUTOMATION,
      triggeredBy: 'schedule:202612080200',
      boundDeviceIds: ['dev-a', 'dev-b'],
    })).rejects.toMatchObject({ code: 'TENANT_INACTIVE', reason: 'no_active_target_organization' });

    expect(transactionMock).not.toHaveBeenCalled();
    expect(publishEventMock).not.toHaveBeenCalled();
  });

  it('a replayed trigger with no active target left gets its run back with the run\'s own devices, never the unfiltered set', async () => {
    tenantStatusByOrg.set('org-a', { orgStatus: 'suspended' });
    tenantStatusByOrg.set('org-b', { orgStatus: 'offboarding' });
    const existing = { id: 'run-first', status: 'running', occurrenceKey: 'schedule:202612080200' };
    selectMock.mockReturnValueOnce(selectReturning([existing]));
    mockRecordedDevices(['dev-a']);

    const result = await createAutomationRunRecord({
      automation: PARTNER_AUTOMATION,
      triggeredBy: 'schedule:202612080200',
      boundDeviceIds: ['dev-a', 'dev-b'],
      occurrenceKey: 'schedule:202612080200',
    });

    expect(result).toEqual({ run: existing, targetDeviceIds: ['dev-a'], reused: true });
    expect(transactionMock).not.toHaveBeenCalled();
    expect(publishEventMock).not.toHaveBeenCalled();
  });

  it.each(['pending', 'suspended', 'churned'])('creates no run record and reads no targets when the partner is %s', async (partnerStatus) => {
    tenantStatusByPartner.set('partner-1', { partnerStatus });

    await expect(createAutomationRunRecord({ automation: PARTNER_AUTOMATION, triggeredBy: 'manual:user-1' }))
      .rejects.toMatchObject({ reason: 'owner_inactive' });

    expect(selectMock).not.toHaveBeenCalled();
    expect(transactionMock).not.toHaveBeenCalled();
  });

  it('keeps an empty target set empty (a zero-device run, as before)', async () => {
    mockAdmissionSelects();
    mockInsertReturning({ id: 'run-1', status: 'running' });

    const result = await createAutomationRunRecord({
      automation: PARTNER_AUTOMATION,
      triggeredBy: 'manual:user-1',
      boundDeviceIds: [],
    });

    expect(result.targetDeviceIds).toEqual([]);
    expect(automationTenantReads).toEqual([{ kind: 'partners', ids: ['partner-1'] }]);
  });
});

describe('configuration-policy automation runs', () => {
  const CP_AUTOMATION = {
    id: 'cpa-1',
    featureLinkId: 'fl-1',
    name: 'Policy automation',
    enabled: true,
    triggerType: 'schedule',
    actions: [{ type: 'execute_command', command: 'echo hi' }],
    onFailure: 'stop',
  } as any;

  /** The policy context read, then the reference owner read (an organization-owned policy only). */
  function mockPolicyContext(context: { configPolicyId: string; orgId: string | null; partnerId: string | null }) {
    selectMock.mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        innerJoin: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([context]) }),
        }),
      }),
    });
    if (context.orgId) selectMock.mockReturnValueOnce(selectReturning([{ partnerId: 'partner-1' }]));
    vi.mocked(resolveOwnedAutomationReferences).mockResolvedValueOnce({
      scriptsById: new Map(),
      softwareCatalogsById: new Map(),
      softwareVersionsByCatalogId: new Map(),
      notificationChannelsById: new Map(),
    } as never);
  }

  it.each(NOT_ACTIVE)('the executor creates no run record when $label', async ({ row }) => {
    tenantStatusByOrg.set('org-1', row);
    mockPolicyContext({ configPolicyId: 'cp-1', orgId: 'org-1', partnerId: null });
    // The occurrence has no earlier run.
    selectMock.mockReturnValueOnce(selectReturning([]));

    await expect(executeConfigPolicyAutomationRun(CP_AUTOMATION, 'cp-1', ['dev-1'], 'schedule:202612080200', {
      occurrenceKey: 'cpa-1:schedule:202612080200',
    })).rejects.toMatchObject({ code: 'TENANT_INACTIVE', reason: 'owner_inactive' });

    expect(insertMock).not.toHaveBeenCalled();
  });

  it('a replayed executor job for an occurrence whose run already exists gets that run back', async () => {
    tenantStatusByOrg.set('org-1', { orgStatus: 'suspended' });
    mockPolicyContext({ configPolicyId: 'cp-1', orgId: 'org-1', partnerId: null });
    selectMock.mockReturnValueOnce(selectReturning([{
      id: 'run-cp', status: 'completed', devicesSucceeded: 1, devicesFailed: 0, logs: [],
    }]));

    const result = await executeConfigPolicyAutomationRun(CP_AUTOMATION, 'cp-1', ['dev-1'], 'schedule:202612080200', {
      occurrenceKey: 'cpa-1:schedule:202612080200',
    });

    expect(result).toEqual({ runId: 'run-cp', status: 'completed', devicesSucceeded: 1, devicesFailed: 0 });
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('a partner-owned policy run keeps only the devices of active organizations', async () => {
    tenantOrgByDevice.set('dev-a', 'org-a');
    tenantOrgByDevice.set('dev-b', 'org-b');
    tenantStatusByOrg.set('org-b', { orgStatus: 'churned' });
    mockPolicyContext({ configPolicyId: 'cp-1', orgId: null, partnerId: 'partner-1' });
    mockInsertReturning({ id: 'run-cp', status: 'running' });

    await createConfigPolicyAutomationRun({
      automation: CP_AUTOMATION,
      configPolicyId: 'cp-1',
      targetDeviceIds: ['dev-a', 'dev-b'],
      triggeredBy: 'scheduler',
    });

    expect(insertValuesMock).toHaveBeenCalledWith(expect.objectContaining({ devicesTargeted: 1 }));
  });

  it('a partner-owned policy run records only the admitted devices as its targets', async () => {
    tenantOrgByDevice.set('dev-a', 'org-a');
    tenantOrgByDevice.set('dev-b', 'org-b');
    tenantStatusByOrg.set('org-b', { orgStatus: 'suspended' });
    mockPolicyContext({ configPolicyId: 'cp-1', orgId: null, partnerId: 'partner-1' });
    mockInsertReturning({ id: 'run-cp', status: 'running' });

    await createConfigPolicyAutomationRun({
      automation: CP_AUTOMATION,
      configPolicyId: 'cp-1',
      targetDeviceIds: ['dev-a', 'dev-b'],
      triggeredBy: 'scheduler',
    });

    const values = insertValuesMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(values).toMatchObject({ devicesTargeted: 1, targetDeviceIds: ['dev-a'] });
    const incarnationParams = JSON.stringify(new PgDialect().sqlToQuery(values.targetDeviceIncarnations as never).params);
    expect(incarnationParams).toContain('dev-a');
    expect(incarnationParams).not.toContain('dev-b');
  });

  it('a partner-owned policy run for a partner that is not active creates no run record', async () => {
    tenantStatusByPartner.set('partner-1', { partnerStatus: 'pending' });
    mockPolicyContext({ configPolicyId: 'cp-1', orgId: null, partnerId: 'partner-1' });

    await expect(createConfigPolicyAutomationRun({
      automation: CP_AUTOMATION,
      configPolicyId: 'cp-1',
      targetDeviceIds: ['dev-a'],
      triggeredBy: 'scheduler',
    })).rejects.toBeInstanceOf(AutomationTenantInactiveError);
    expect(insertMock).not.toHaveBeenCalled();
  });
});
