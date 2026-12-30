import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  resolveOwnedAutomationReferencesMock,
  seedActionResultsMock,
  recordActionDispatchMock,
  reconcileRunMock,
  createSoftwareDeploymentMock,
  isDeviceSoftwareCurrentMock,
  claimActionDispatchMock,
  claimActionDispatchesMock,
  stampClaimedActionOutcomeMock,
  readActionStateMock,
  claimFailureNotificationMock,
  skipLaterMock,
} = vi.hoisted(() => ({
  resolveOwnedAutomationReferencesMock: vi.fn(),
  seedActionResultsMock: vi.fn(),
  recordActionDispatchMock: vi.fn(),
  reconcileRunMock: vi.fn(),
  createSoftwareDeploymentMock: vi.fn(),
  isDeviceSoftwareCurrentMock: vi.fn(),
  claimActionDispatchMock: vi.fn(),
  claimActionDispatchesMock: vi.fn(),
  stampClaimedActionOutcomeMock: vi.fn(),
  readActionStateMock: vi.fn(),
  claimFailureNotificationMock: vi.fn(),
  skipLaterMock: vi.fn(),
}));

vi.mock('./automationActionResults', () => ({
  seedAutomationActionResults: seedActionResultsMock,
  recordAutomationActionDispatch: recordActionDispatchMock,
  reconcileAutomationRun: reconcileRunMock,
  claimAutomationActionDispatch: claimActionDispatchMock,
  claimAutomationActionDispatches: claimActionDispatchesMock,
  stampClaimedAutomationActionOutcome: stampClaimedActionOutcomeMock,
  readAutomationActionState: readActionStateMock,
  claimAutomationFailureNotification: claimFailureNotificationMock,
  skipLaterAutomationActionsInDispatch: skipLaterMock,
}));

vi.mock('./automationReferenceAuthorization', () => ({
  AutomationReferenceAuthorizationError: class AutomationReferenceAuthorizationError extends Error {
    readonly code = 'unknown_or_unauthorized_reference';
  },
  resolveOwnedAutomationReferences: resolveOwnedAutomationReferencesMock,
}));

// Mock DB and dependencies before importing
vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
    selectDistinct: vi.fn(() => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
      }),
    })),
    insert: vi.fn(),
    update: vi.fn(),
    transaction: vi.fn(),
    // #3525 W05 — the dispatch fence reads the run row FOR SHARE through
    // db.execute before either runner seeds. Returning no row is "run not
    // found", which the fence deliberately treats as "not cancelled".
    execute: vi.fn(async () => []),
  },
}));

vi.mock('../db/schema', () => ({
  automationRuns: { id: 'id', automationId: 'automationId', status: 'status' },
  automationActionResults: { runId: 'runId', deviceId: 'deviceId', status: 'status', actionIndex: 'actionIndex', actionType: 'actionType', id: 'id' },
  automationRunDeviceResults: { runId: 'runId', deviceId: 'deviceId' },
  configPolicyAutomations: { featureLinkId: 'featureLinkId' },
  configPolicyEffectiveFeatureLinks: { id: 'id', configPolicyId: 'configPolicyId' },
  configurationPolicies: { id: 'id', orgId: 'orgId', partnerId: 'partnerId' },
  organizations: { id: 'id', partnerId: 'partnerId', type: 'type' },
  automationResourceBindings: { automationId: 'automationId' },
  devices: { id: 'id', orgId: 'orgId', hostname: 'hostname', osType: 'osType', status: 'status' },
  scripts: { id: 'id', deletedAt: 'deletedAt' },
  notificationChannels: { id: 'id', orgId: 'orgId' },
  automations: { id: 'id', runCount: 'runCount' },
  alerts: { id: 'id' },
  alertRules: { id: 'id', orgId: 'orgId', name: 'name', targetType: 'targetType', targetId: 'targetId' },
  alertTemplates: { id: 'id', orgId: 'orgId', name: 'name' },
  deviceGroupMemberships: { deviceId: 'deviceId', groupId: 'groupId' },
}));

vi.mock('./eventBus', () => ({
  publishEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('./deploymentEngine', () => ({
  resolveDeploymentTargets: vi.fn().mockResolvedValue([]),
}));

vi.mock('./scriptDispatch', () => ({
  dispatchScriptToDevice: vi.fn().mockResolvedValue({ ok: false, code: 'insert_failed', error: 'mocked' }),
}));

vi.mock('./softwareDeployment', () => ({
  createSoftwareDeployment: createSoftwareDeploymentMock,
}));

vi.mock('./softwareCurrency', () => ({
  isDeviceSoftwareCurrent: isDeviceSoftwareCurrentMock,
  latestVersionsFromResolvedAutomationReferences: vi.fn((references: any) => {
    const latest = new Map();
    for (const [catalogId, version] of references.softwareVersionsByCatalogId) {
      latest.set(catalogId, {
        version,
        catalogName: references.softwareCatalogsById.get(catalogId)?.name ?? catalogId,
      });
    }
    return latest;
  }),
  resolveLatestVersionsByCatalogId: vi.fn().mockResolvedValue(new Map()),
}));

// #3409 PR3 P2: spied so the per-run call COUNT is assertable. The resolver's
// own behaviour is covered in tenantVariableResolution.test.ts.
vi.mock('./tenantVariableResolution', () => ({
  loadTenantVariableScope: vi.fn().mockResolvedValue({ orgIds: new Set() }),
}));

vi.mock('./notificationSenders', () => ({
  getEmailRecipients: vi.fn().mockReturnValue([]),
  sendEmailNotification: vi.fn().mockResolvedValue({ success: false }),
  sendWebhookNotification: vi.fn().mockResolvedValue({ success: false }),
}));

import { db } from '../db';
import {
  createConfigPolicyAutomationRun,
  executeAutomationRun,
  executeConfigPolicyAutomationRun,
  recordConfigPolicyAutomationRunNotStarted,
} from './automationRuntime';
import { dispatchScriptToDevice } from './scriptDispatch';
import { publishEvent } from './eventBus';
import { loadTenantVariableScope } from './tenantVariableResolution';

function emptyResolvedReferences() {
  return {
    scriptsById: new Map(),
    softwareCatalogsById: new Map(),
    softwareVersionsByCatalogId: new Map(),
    notificationChannelsById: new Map(),
  };
}

function installTransactionMock() {
  const tx = {
    ...db,
    select: vi.fn((selection?: Record<string, unknown>) => {
      if (selection && Object.keys(selection).join(',') === 'partnerId') {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ partnerId: 'partner-1' }]),
            }),
          }),
        };
      }
      return selection ? db.select(selection as any) : db.select();
    }),
  };
  vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));
}

function makeConfigPolicyAutomation(overrides: Record<string, unknown> = {}): any {
  return {
    id: 'cpa-1',
    featureLinkId: 'fl-1',
    name: 'Test Automation',
    description: null,
    triggerType: 'schedule',
    cronExpression: '0 2 * * *',
    timezone: 'UTC',
    actions: [{ type: 'execute_command', command: 'echo hello' }],
    onFailure: 'stop',
    enabled: true,
    sortOrder: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function mockInsertReturning(result: unknown[]) {
  vi.mocked(db.insert).mockReturnValue({
    values: vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue(result),
      onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
    }),
  } as any);
}

function mockInsertCapturingValues(result: unknown[]) {
  const valuesMock = vi.fn().mockReturnValue({
    returning: vi.fn().mockResolvedValue(result),
    onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
  });
  vi.mocked(db.insert).mockReturnValue({
    values: valuesMock,
  } as any);
  return valuesMock;
}

/**
 * Serves the three select shapes the standalone target-authority path uses:
 *
 *   `.where(...)`                        -> the unlocked locator reads
 *   `.where(...).orderBy(...).for(...)`  -> `devices FOR NO KEY UPDATE`
 *   `.where(...).limit(1).for(...)`      -> `organizations FOR SHARE`
 *
 * The organizations arm is derived from the device rows' own `orgId`s so the
 * default is "every org these devices sit in exists and belongs to
 * `partner-1`". That deliberately does NOT decide the test: the owner check in
 * `lockCurrentAutomationTargetDevices` still compares the DEVICE row's orgId
 * against the automation's owner, which is what the moved-target cases turn on.
 * Pass `orgRows` to model an org that is missing, reassigned, or quick-support.
 */
function selectableRows(
  rows: unknown[],
  _options: { locked?: boolean; orgRows?: unknown[] } = {},
) {
  const orgRows = _options.orgRows ?? [
    ...new Set(
      (rows as Array<{ orgId?: string }>).map((row) => row?.orgId).filter(Boolean) as string[],
    ),
  ].map((id) => ({ id, partnerId: 'partner-1', type: 'standard' }));
  const whereResult = Object.assign(Promise.resolve(rows), {
    orderBy: vi.fn().mockReturnValue({ for: vi.fn().mockResolvedValue(rows) }),
    limit: vi.fn().mockReturnValue({ for: vi.fn().mockResolvedValue(orgRows) }),
  });
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue(whereResult),
    }),
  };
}

function mockSelectChain(result: unknown[]) {
  return vi.mocked(db.select).mockReturnValue({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(result),
      }),
      innerJoin: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue(result),
        }),
      }),
    }),
  } as any);
}

// createConfigPolicyAutomationRun resolves the owning configurationPolicies.id
// from the feature-link id via:
//   db.select({ configPolicyId }).from(configPolicyEffectiveFeatureLinks).where(...).limit(1)
// Mock that lookup so the inserted configPolicyId is the resolved policy id, not
// the feature-link id (issue #1855).
/** #3189 — default claim/stamp behaviour: this attempt wins every claim. */
function installClaimDefaults() {
  claimActionDispatchMock.mockResolvedValue({ kind: 'claimed' });
  claimActionDispatchesMock.mockImplementation(async (input: { deviceIds: readonly string[] }) => ({
    runCancelled: false,
    claimed: [...new Set(input.deviceIds)].sort(),
    alreadyClaimed: new Map(),
  }));
  stampClaimedActionOutcomeMock.mockResolvedValue(true);
  readActionStateMock.mockResolvedValue(null);
}

function mockResolveConfigPolicyId(configPolicyId: string | null) {
  vi.mocked(db.select).mockReturnValue({
    from: vi.fn().mockReturnValue({
      innerJoin: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue(
            configPolicyId === null
              ? []
              : [{ configPolicyId, orgId: 'org-1', partnerId: null }],
          ),
        }),
      }),
    }),
  } as any);
}

describe('createConfigPolicyAutomationRun', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installTransactionMock();
    resolveOwnedAutomationReferencesMock.mockResolvedValue(emptyResolvedReferences());
    seedActionResultsMock.mockResolvedValue(undefined);
    recordActionDispatchMock.mockResolvedValue(true);
    reconcileRunMock.mockResolvedValue(undefined);
    installClaimDefaults();
    isDeviceSoftwareCurrentMock.mockResolvedValue(false);
    createSoftwareDeploymentMock.mockResolvedValue({
      deploymentId: 'deployment-1',
      status: 'pending',
      dispatchedDeviceIds: [],
      deviceResults: [],
    });
  });

  it('creates a run record with automationId=null and the resolved configPolicyId', async () => {
    // featureLinkId 'fl-1' resolves to configurationPolicies.id 'cp-1'.
    mockResolveConfigPolicyId('cp-1');
    const run = {
      id: 'run-1',
      automationId: null,
      configPolicyId: 'cp-1',
      configItemName: 'Test Automation',
      status: 'running',
      triggeredBy: 'scheduler',
      devicesTargeted: 2,
      devicesSucceeded: 0,
      devicesFailed: 0,
      logs: [],
    };
    const valuesMock = mockInsertCapturingValues([run]);

    const result = await createConfigPolicyAutomationRun({
      configPolicyId: 'cp-1',
      automation: makeConfigPolicyAutomation(),
      targetDeviceIds: ['dev-1', 'dev-2'],
      triggeredBy: 'scheduler',
    });

    expect(result.automationId).toBeNull();
    expect(result.configPolicyId).toBe('cp-1');
    expect(result.configItemName).toBe('Test Automation');
    expect(valuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        automationId: null,
        configPolicyId: 'cp-1',
        configItemName: 'Test Automation',
        triggeredBy: 'scheduler',
        devicesTargeted: 2,
      })
    );
  });

  it('writes the resolved configurationPolicies.id, NOT the feature-link id (#1855)', async () => {
    // The feature link 'fl-custom' belongs to configurationPolicies.id
    // 'cp-custom'. automation_runs.config_policy_id MUST hold the policy id so
    // the RLS EXISTS-join and the read route can resolve the owning org; writing
    // the feature-link id made the run RLS-invisible in the portal.
    const automation = makeConfigPolicyAutomation({ featureLinkId: 'fl-custom' });
    mockResolveConfigPolicyId('cp-custom');
    const run = {
      id: 'run-1',
      automationId: null,
      configPolicyId: 'cp-custom',
      configItemName: 'Test Automation',
      status: 'running',
    };
    const valuesMock = mockInsertCapturingValues([run]);

    const result = await createConfigPolicyAutomationRun({
      configPolicyId: 'cp-1',
      automation,
      targetDeviceIds: ['dev-1'],
      triggeredBy: 'manual',
    });

    expect(result.configPolicyId).toBe('cp-custom');
    expect(valuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        automationId: null,
        configPolicyId: 'cp-custom',
        triggeredBy: 'manual',
      })
    );
    // Guard against regressing to the bug: the feature-link id must never be
    // written as the config_policy_id.
    expect(valuesMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ configPolicyId: 'fl-custom' })
    );
  });

  it('sets configItemName to automation.name', async () => {
    const automation = makeConfigPolicyAutomation({ name: 'Custom Name' });
    mockResolveConfigPolicyId('cp-1');
    const run = {
      id: 'run-1',
      automationId: null,
      configItemName: 'Custom Name',
      status: 'running',
    };
    const valuesMock = mockInsertCapturingValues([run]);

    const result = await createConfigPolicyAutomationRun({
      configPolicyId: 'cp-1',
      automation,
      targetDeviceIds: ['dev-1'],
      triggeredBy: 'scheduler',
    });

    expect(result.configItemName).toBe('Custom Name');
    expect(valuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        automationId: null,
        configItemName: 'Custom Name',
      })
    );
  });

  it('throws a domain error when the feature link cannot be resolved (#1855)', async () => {
    // resolveConfigPolicyId returns null (orphaned/missing feature link). The
    // function must fail loudly rather than write a null config_policy_id (which
    // the RLS WITH CHECK would reject with an opaque error).
    mockResolveConfigPolicyId(null);
    const valuesMock = mockInsertCapturingValues([{ id: 'run-1' }]);

    await expect(
      createConfigPolicyAutomationRun({
      configPolicyId: 'cp-1',
        automation: makeConfigPolicyAutomation({ featureLinkId: 'fl-orphan' }),
        targetDeviceIds: ['dev-1'],
        triggeredBy: 'scheduler',
      })
    ).rejects.toThrow('Could not resolve configurationPolicies.id');
    // The insert must never be attempted when resolution fails.
    expect(valuesMock).not.toHaveBeenCalled();
  });

  it('throws when DB insert returns empty', async () => {
    mockResolveConfigPolicyId('cp-1');
    mockInsertReturning([]);

    await expect(
      createConfigPolicyAutomationRun({
      configPolicyId: 'cp-1',
        automation: makeConfigPolicyAutomation(),
        targetDeviceIds: ['dev-1'],
        triggeredBy: 'scheduler',
      })
    ).rejects.toThrow('Failed to create config policy automation run record');
  });

  it('records the correct number of targeted devices', async () => {
    const run = {
      id: 'run-1',
      automationId: null,
      devicesTargeted: 3,
      status: 'running',
    };
    mockResolveConfigPolicyId('cp-1');
    mockInsertReturning([run]);

    const result = await createConfigPolicyAutomationRun({
      configPolicyId: 'cp-1',
      automation: makeConfigPolicyAutomation(),
      targetDeviceIds: ['dev-1', 'dev-2', 'dev-3'],
      triggeredBy: 'scheduler',
    });

    expect(result.devicesTargeted).toBe(3);
  });

  it('includes triggeredBy and additional details in logs', async () => {
    const run = {
      id: 'run-1',
      automationId: null,
      status: 'running',
      logs: [{ timestamp: '2026-02-17T00:00:00Z', level: 'info', message: 'Config policy automation run created' }],
    };
    mockResolveConfigPolicyId('cp-1');
    mockInsertReturning([run]);

    const result = await createConfigPolicyAutomationRun({
      configPolicyId: 'cp-1',
      automation: makeConfigPolicyAutomation(),
      targetDeviceIds: ['dev-1'],
      triggeredBy: 'cron-worker',
      details: { scheduledAt: '2026-02-17T02:00:00Z' },
    });

    expect(result.status).toBe('running');
  });
});

describe('executeConfigPolicyAutomationRun', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installTransactionMock();
    resolveOwnedAutomationReferencesMock.mockResolvedValue(emptyResolvedReferences());
    seedActionResultsMock.mockResolvedValue(undefined);
    recordActionDispatchMock.mockResolvedValue(true);
    reconcileRunMock.mockResolvedValue(undefined);
    installClaimDefaults();
    // Default fence read: no row, i.e. "not cancelled".
    vi.mocked(db.execute).mockResolvedValue([] as any);
  });

  // #13622 — a partner-owned policy (org_id NULL) used to throw "Could not
  // resolve orgId" here, before any run row existed, so every slot vanished.
  it('runs a partner-owned policy for its partner\'s devices, each under its own organization (#13622)', async () => {
    const automation = makeConfigPolicyAutomation({
      actions: [{ type: 'execute_command', command: 'echo ok' }],
    });
    const ownerOrgWhere = vi.fn().mockResolvedValue([{ id: 'org-a' }, { id: 'org-b' }]);
    let selectCallCount = 0;
    vi.mocked(db.select).mockImplementation(() => {
      selectCallCount++;
      if (selectCallCount === 1) {
        // resolveConfigPolicyAutomationContext — the policy has no org owner.
        return {
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ configPolicyId: 'cp-partner', orgId: null, partnerId: 'partner-1' }]),
              }),
            }),
          }),
        } as any;
      }
      if (selectCallCount === 2) {
        // automationOwnerOrgIds — the partner's organizations.
        return { from: vi.fn().mockReturnValue({ where: ownerOrgWhere }) } as any;
      }
      if (selectCallCount === 3) {
        // Load target devices — one in each of two organizations.
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([
              { id: 'dev-a', orgId: 'org-a', hostname: 'host-a', displayName: null, osType: 'linux', status: 'online', agentId: 'agent-a', siteId: 'site-a', customFields: {} },
              { id: 'dev-b', orgId: 'org-b', hostname: 'host-b', displayName: null, osType: 'linux', status: 'online', agentId: 'agent-b', siteId: 'site-b', customFields: {} },
            ]),
          }),
        } as any;
      }
      return { from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as any;
    });

    const run = { id: 'run-partner', automationId: null, configPolicyId: 'cp-partner', status: 'running', logs: [] };
    const runValuesMock = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([run]),
      onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
    });
    let insertCallCount = 0;
    vi.mocked(db.insert).mockImplementation(() => {
      insertCallCount++;
      if (insertCallCount === 1) return { values: runValuesMock } as any;
      return {
        values: vi.fn().mockReturnValue({ onConflictDoNothing: vi.fn().mockResolvedValue(undefined) }),
      } as any;
    });
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    } as any);
    vi.mocked(dispatchScriptToDevice).mockResolvedValue({
      ok: true, commandId: 'cmd-1', executionId: null, delivered: true, executedAt: new Date(),
    } as any);

    const result = await executeConfigPolicyAutomationRun(
      automation, 'cp-partner', ['dev-a', 'dev-b'], 'schedule:202601011000',
    );

    expect(result.runId).toBe('run-partner');
    // One run for the policy, not one per organization: the same model a
    // partner-wide standalone automation uses.
    expect(runValuesMock).toHaveBeenCalledTimes(1);
    expect(runValuesMock).toHaveBeenCalledWith(expect.objectContaining({
      automationId: null,
      configPolicyId: 'cp-partner',
      devicesTargeted: 2,
    }));
    // The partner's organizations were consulted to clamp the device load.
    expect(ownerOrgWhere).toHaveBeenCalledTimes(1);
    // References resolve for the PARTNER owner, never an invented org.
    expect(resolveOwnedAutomationReferencesMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ scope: 'partner', orgId: null, partnerId: 'partner-1' }),
      [],
      expect.any(Array),
      expect.any(Array),
    );
    // Each device is acted on under its OWN organization.
    const dispatchedOrgs = vi.mocked(dispatchScriptToDevice).mock.calls
      .map(([input]) => [(input as any).device.id, (input as any).device.orgId]);
    expect(dispatchedOrgs).toEqual(expect.arrayContaining([['dev-a', 'org-a'], ['dev-b', 'org-b']]));
    expect(dispatchedOrgs).toHaveLength(2);
  });

  // #13622 — admission that throws leaves a failed run with the reason, so a
  // slot that cannot run is never only a log line.
  it('records a failed run with the reason when admission is refused, then rethrows (#13622)', async () => {
    // The feature link is not effective for this policy: no context resolves.
    mockSelectChain([]);
    const valuesMock = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ id: 'run-refused' }]),
      onConflictDoNothing: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: 'run-refused' }]),
      }),
    });
    vi.mocked(db.insert).mockReturnValue({ values: valuesMock } as any);

    await expect(
      executeConfigPolicyAutomationRun(
        makeConfigPolicyAutomation(),
        'cp-1',
        ['dev-1', 'dev-2'],
        'schedule:202601011000',
        { occurrenceKey: 'cpa-1:schedule:202601011000' },
      ),
    ).rejects.toThrow('Could not resolve configurationPolicies.id');

    expect(valuesMock).toHaveBeenCalledTimes(1);
    const recorded = valuesMock.mock.calls[0]![0];
    expect(recorded).toEqual(expect.objectContaining({
      automationId: null,
      configPolicyId: 'cp-1',
      configItemName: 'Test Automation',
      triggeredBy: 'schedule:202601011000',
      status: 'failed',
      devicesTargeted: 2,
      devicesFailed: 2,
      // Keyed APART from the real run's occurrence, so a later attempt that
      // does admit is never handed this row back as an already-finished run.
      occurrenceKey: 'cpa-1:schedule:202601011000:not-run',
      completedAt: expect.any(Date),
    }));
    // A failure is not a skip: no skip reason is stored.
    expect(recorded.skipReason).toBeNull();
    expect(JSON.stringify(recorded.logs)).toContain('Could not resolve configurationPolicies.id');
  });

  // #9900 A1a — a deliberate skip is its own terminal status with a reason.
  it('records a deliberate skip as status skipped with its reason, no failed devices and a warning log', async () => {
    const returning = vi.fn().mockResolvedValue([{ id: 'run-skipped' }]);
    const onConflictDoNothing = vi.fn().mockReturnValue({ returning });
    const valuesMock = vi.fn().mockReturnValue({ returning: vi.fn(), onConflictDoNothing });
    vi.mocked(db.insert).mockReturnValue({ values: valuesMock } as any);

    const run = await recordConfigPolicyAutomationRunNotStarted({
      automation: { id: 'cpa-1', name: 'Nightly', itemKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      configPolicyId: 'cp-1',
      triggeredBy: 'schedule:202601011000',
      status: 'skipped',
      skipReason: 'no_target_devices',
      reason: 'Skipped: the policy\'s assignments resolve to no devices',
      targetDeviceIds: ['dev-1'],
      occurrenceKey: 'cpa-1:schedule:202601011000',
    });

    expect(run).toEqual({ id: 'run-skipped' });
    // Replays conflict on the `:not-run` key and write nothing.
    expect(onConflictDoNothing).toHaveBeenCalledTimes(1);
    const recorded = valuesMock.mock.calls[0]![0];
    expect(recorded).toEqual(expect.objectContaining({
      automationId: null,
      configItemName: 'Nightly',
      configItemKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      status: 'skipped',
      skipReason: 'no_target_devices',
      devicesFailed: 0,
      occurrenceKey: 'cpa-1:schedule:202601011000:not-run',
      completedAt: expect.any(Date),
    }));
    expect(recorded.logs).toEqual([expect.objectContaining({ level: 'warning' })]);
  });

  it('never stores a skip reason on a failed not-run row', async () => {
    const valuesMock = vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'run-failed' }]) });
    vi.mocked(db.insert).mockReturnValue({ values: valuesMock } as any);

    await recordConfigPolicyAutomationRunNotStarted({
      automation: { id: 'cpa-1', name: 'Nightly', itemKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      configPolicyId: 'cp-1',
      triggeredBy: 'schedule:202601011000',
      status: 'failed',
      // A caller passing a reason with a failure must not label the row a skip.
      skipReason: 'no_target_devices',
      reason: 'Failed: could not run',
      targetDeviceIds: ['dev-1'],
    });

    const recorded = valuesMock.mock.calls[0]![0];
    expect(recorded).toEqual(expect.objectContaining({ status: 'failed', skipReason: null, devicesFailed: 1 }));
    expect(recorded.logs).toEqual([expect.objectContaining({ level: 'error' })]);
  });

  it('does not copy a database error\'s SQL text into the tenant-readable run log', async () => {
    const dbError = Object.assign(
      new Error('Failed query: select "id" from "configuration_policies" where ... params: secret-param'),
      { name: 'DrizzleQueryError' },
    );
    vi.mocked(db.transaction).mockRejectedValueOnce(dbError);
    const valuesMock = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ id: 'run-db' }]),
      onConflictDoNothing: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'run-db' }]) }),
    });
    vi.mocked(db.insert).mockReturnValue({ values: valuesMock } as any);

    await expect(
      executeConfigPolicyAutomationRun(makeConfigPolicyAutomation(), 'cp-1', ['dev-1'], 'scheduler'),
    ).rejects.toBe(dbError);
    const logs = JSON.stringify(valuesMock.mock.calls[0]![0].logs);
    expect(logs).toContain('a database error');
    expect(logs).not.toContain('secret-param');
    expect(logs).not.toContain('Failed query');
  });

  it('refuses a policy with neither an organization nor a partner owner, and records why', async () => {
    mockSelectChain([{ configPolicyId: 'cp-1', orgId: null, partnerId: null }]);
    const valuesMock = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ id: 'run-ownerless' }]),
      onConflictDoNothing: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }),
    });
    vi.mocked(db.insert).mockReturnValue({ values: valuesMock } as any);

    await expect(
      executeConfigPolicyAutomationRun(makeConfigPolicyAutomation(), 'cp-1', ['dev-1'], 'scheduler'),
    ).rejects.toThrow('has no owner');
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', configPolicyId: 'cp-1' }));
    expect(dispatchScriptToDevice).not.toHaveBeenCalled();
  });

  it('returns failed status when actions are malformed', async () => {
    const automation = makeConfigPolicyAutomation({ actions: 'not-an-array' });

    // First call: resolveConfigPolicyOrgId → returns orgId
    let selectCallCount = 0;
    vi.mocked(db.select).mockImplementation(() => {
      selectCallCount++;
      if (selectCallCount === 1) {
        // resolveConfigPolicyOrgId select
        return {
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ orgId: 'org-1' }]),
              }),
            }),
          }),
        } as any;
      }
      // Fallback for any other selects
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      } as any;
    });

    // Mock insert for createConfigPolicyAutomationRun
    const run = { id: 'run-1', automationId: null, status: 'running', logs: [] };
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([run]),
        onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
      }),
    } as any);

    // Mock update for status change with captured setMock
    const setMock = vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(undefined),
    });
    vi.mocked(db.update).mockReturnValue({ set: setMock } as any);

    const result = await executeConfigPolicyAutomationRun(automation, 'cp-1', ['dev-1'], 'scheduler');
    expect(result.status).toBe('failed');
    expect(result.devicesSucceeded).toBe(0);
    expect(result.devicesFailed).toBe(1);
    // Verify final status was persisted to DB
    const lastSetCall = setMock.mock.calls[setMock.mock.calls.length - 1]![0];
    expect(lastSetCall.status).toBe('failed');
  });

  it('keeps the parent running after an accepted asynchronous command dispatch', async () => {
    const automation = makeConfigPolicyAutomation({
      actions: [{ type: 'execute_command', command: 'echo ok' }],
    });

    let selectCallCount = 0;
    vi.mocked(db.select).mockImplementation(() => {
      selectCallCount++;
      if (selectCallCount === 1) {
        // resolveConfigPolicyOrgId
        return {
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ orgId: 'org-1' }]),
              }),
            }),
          }),
        } as any;
      }
      if (selectCallCount === 2) {
        // Load devices
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([
              { id: 'dev-1', hostname: 'host-1', displayName: null, osType: 'linux', status: 'online' },
            ]),
          }),
        } as any;
      }
      // Empty for scripts / channels
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      } as any;
    });

    // Mock insert for run creation
    const run = { id: 'run-1', automationId: null, status: 'running', logs: [] };
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([run]),
        onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
      }),
    } as any);

    // Mock update with captured setMock
    const setMock = vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(undefined),
    });
    vi.mocked(db.update).mockReturnValue({ set: setMock } as any);

    // Mock the dispatch core to succeed
    vi.mocked(dispatchScriptToDevice).mockResolvedValue({
      ok: true, commandId: 'cmd-1', executionId: null, delivered: true, executedAt: new Date(),
    } as any);

    const result = await executeConfigPolicyAutomationRun(automation, 'cp-1', ['dev-1'], 'scheduler');
    expect(result.status).toBe('running');
    expect(result.devicesSucceeded).toBe(0);
    expect(result.devicesFailed).toBe(0);
    expect(seedActionResultsMock).toHaveBeenCalledWith(expect.objectContaining({
      runId: 'run-1',
      device: expect.objectContaining({ id: 'dev-1' }),
      actions: [{ actionIndex: 0, actionType: 'execute_command' }],
    }));
    expect(recordActionDispatchMock).toHaveBeenCalledWith(expect.objectContaining({
      runId: 'run-1', deviceId: 'dev-1', actionIndex: 0, status: 'delivered', commandId: 'cmd-1',
    }));
    expect(reconcileRunMock).toHaveBeenCalledWith('run-1');
    expect(setMock.mock.calls.map(([values]) => values)).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ completedAt: expect.anything() })]),
    );

    // execute_command builds a 'raw' dispatch source — assert the mapping
    // reaching dispatchScriptToDevice: shell -> language, and provenance
    // stamped with this automation's id (used by scriptDispatch/audit to
    // attribute ad-hoc command content back to the triggering automation).
    expect(dispatchScriptToDevice).toHaveBeenCalledWith(
      expect.objectContaining({
        source: {
          kind: 'raw',
          content: 'echo ok',
          language: 'bash',
          provenance: `automation:${automation.id}`,
        },
      }),
    );
  });

  it('returns failed when device action fails and onFailure is stop', async () => {
    const automation = makeConfigPolicyAutomation({
      actions: [
        { type: 'execute_command', command: 'echo fail' },
        { type: 'execute_command', command: 'echo must-not-run' },
      ],
      onFailure: 'stop',
    });

    let selectCallCount = 0;
    vi.mocked(db.select).mockImplementation(() => {
      selectCallCount++;
      if (selectCallCount === 1) {
        return {
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ orgId: 'org-1' }]),
              }),
            }),
          }),
        } as any;
      }
      if (selectCallCount === 2) {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([
              { id: 'dev-1', hostname: 'host-1', displayName: null, osType: 'linux', status: 'online' },
            ]),
          }),
        } as any;
      }
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      } as any;
    });

    const run = { id: 'run-1', automationId: null, status: 'running', logs: [] };
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([run]),
        onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
      }),
    } as any);

    const setMock = vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(undefined),
    });
    vi.mocked(db.update).mockReturnValue({ set: setMock } as any);

    // Dispatch fails
    vi.mocked(dispatchScriptToDevice).mockResolvedValue({
      ok: false, code: 'insert_failed', error: 'Queue error',
    } as any);

    const result = await executeConfigPolicyAutomationRun(automation, 'cp-1', ['dev-1'], 'scheduler');
    expect(result.status).toBe('failed');
    expect(result.devicesFailed).toBe(1);
    expect(recordActionDispatchMock).toHaveBeenCalledWith(expect.objectContaining({
      runId: 'run-1', deviceId: 'dev-1', actionIndex: 0, status: 'failed',
    }));
    expect(recordActionDispatchMock).toHaveBeenCalledWith(expect.objectContaining({
      runId: 'run-1', deviceId: 'dev-1', actionIndex: 1, status: 'skipped',
    }));
    expect(dispatchScriptToDevice).toHaveBeenCalledTimes(1);
    expect(reconcileRunMock).toHaveBeenCalledWith('run-1');
  });

  /**
   * #4919 — a maintenance window suppressing an `execute_command` action is
   * the operator's own schedule, not an automation defect. The whole point of
   * classifying it as `skipped` rather than `failed` is visible here: with
   * `onFailure: 'stop'` a failure would abort the device's remaining actions
   * and redden the run. A skip must do neither.
   */
  it('records a maintenance-suppressed execute_command as skipped, keeps the run green, and still runs the next action', async () => {
    const automation = makeConfigPolicyAutomation({
      actions: [
        { type: 'execute_command', command: 'echo one' },
        { type: 'execute_command', command: 'echo two' },
      ],
      onFailure: 'stop',
    });

    let selectCallCount = 0;
    vi.mocked(db.select).mockImplementation(() => {
      selectCallCount++;
      if (selectCallCount === 1) {
        return {
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ orgId: 'org-1' }]),
              }),
            }),
          }),
        } as any;
      }
      if (selectCallCount === 2) {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([
              { id: 'dev-1', hostname: 'host-1', displayName: null, osType: 'linux', status: 'online' },
            ]),
          }),
        } as any;
      }
      return {
        from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }),
      } as any;
    });

    const run = { id: 'run-1', automationId: null, status: 'running', logs: [] };
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([run]),
        onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
      }),
    } as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    } as any);

    vi.mocked(dispatchScriptToDevice).mockResolvedValue({
      ok: false,
      code: 'maintenance_suppressed',
      error: 'Device is in a maintenance window that suppresses script execution',
    } as any);

    const result = await executeConfigPolicyAutomationRun(automation, 'cp-1', ['dev-1'], 'scheduler');

    expect(result.status).not.toBe('failed');
    expect(result.devicesFailed).toBe(0);
    // Both actions were attempted — the first skip did not abort the device.
    expect(dispatchScriptToDevice).toHaveBeenCalledTimes(2);
    expect(recordActionDispatchMock).toHaveBeenCalledWith(expect.objectContaining({
      runId: 'run-1', deviceId: 'dev-1', actionIndex: 0, status: 'skipped',
    }));
    // The skip REASON is persisted on the action result, not just the status —
    // `persistActionExecutionOutcome` had to learn to take `outcome.message`
    // for 'skipped' as well as 'failed', or the row records the generic log
    // line and the operator cannot tell a maintenance skip from any other.
    expect(recordActionDispatchMock).toHaveBeenCalledWith(expect.objectContaining({
      runId: 'run-1', deviceId: 'dev-1', actionIndex: 1, status: 'skipped',
      message: expect.stringContaining('maintenance window'),
    }));
  });

  it.each(['stop', 'notify', 'continue'] as const)('an offline device under Skip with %s leaves the run completed and notifies nobody; only continue goes on (#15407)', async (onFailure) => {
    const automation = makeConfigPolicyAutomation({
      actions: [
        { type: 'execute_command', command: 'echo one', whenOffline: 'skip' },
        { type: 'execute_command', command: 'echo two', whenOffline: 'skip' },
      ],
      onFailure,
    });

    let selectCallCount = 0;
    vi.mocked(db.select).mockImplementation(() => {
      selectCallCount++;
      if (selectCallCount === 1) {
        return {
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ orgId: 'org-1' }]),
              }),
            }),
          }),
        } as any;
      }
      if (selectCallCount === 2) {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([
              { id: 'dev-1', hostname: 'host-1', displayName: null, osType: 'linux', status: 'offline' },
            ]),
          }),
        } as any;
      }
      return {
        from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }),
      } as any;
    });

    const run = { id: 'run-1', automationId: null, status: 'running', logs: [] };
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([run]),
        onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
      }),
    } as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    } as any);

    vi.mocked(dispatchScriptToDevice).mockResolvedValue({
      ok: false,
      code: 'device_offline',
      error: 'Device is offline, cannot execute command',
    } as any);

    const result = await executeConfigPolicyAutomationRun(automation, 'cp-1', ['dev-1'], 'scheduler');

    expect(result).toMatchObject({ status: 'completed', devicesFailed: 0 });
    const attempted = onFailure === 'continue' ? [0, 1] : [0];
    expect(dispatchScriptToDevice).toHaveBeenCalledTimes(attempted.length);
    for (const actionIndex of attempted) {
      expect(recordActionDispatchMock).toHaveBeenCalledWith(expect.objectContaining({
        runId: 'run-1', deviceId: 'dev-1', actionIndex, status: 'skipped',
        message: 'Device is offline, cannot execute command',
      }));
    }
    if (onFailure === 'continue') {
      expect(skipLaterMock).not.toHaveBeenCalled();
    } else {
      expect(skipLaterMock).toHaveBeenCalledWith({
        runId: 'run-1', deviceId: 'dev-1', afterActionIndex: 0,
        message: 'Skipped: the device was offline at an earlier action',
      });
    }
    expect(claimFailureNotificationMock).not.toHaveBeenCalled();
  });

  it('does not dispatch a later command after an earlier software refusal with stop', async () => {
    const automation = makeConfigPolicyAutomation({
      actions: [
        { type: 'deploy_software', catalogId: 'catalog-1' },
        { type: 'execute_command', command: 'echo must-not-run' },
      ],
      onFailure: 'stop',
    });
    resolveOwnedAutomationReferencesMock.mockResolvedValue({
      ...emptyResolvedReferences(),
      softwareCatalogsById: new Map([['catalog-1', {
        id: 'catalog-1', name: 'Tool', orgId: 'org-1', partnerId: null,
      }]]),
      softwareVersionsByCatalogId: new Map([['catalog-1', {
        id: 'version-1', catalogId: 'catalog-1', version: '1.0.0', supportedOs: ['linux'],
      }]]),
    });

    let selectCallCount = 0;
    vi.mocked(db.select).mockImplementation(() => {
      selectCallCount++;
      if (selectCallCount === 1) {
        return {
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ orgId: 'org-1' }]),
              }),
            }),
          }),
        } as any;
      }
      if (selectCallCount === 2) {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{
              id: 'dev-1', orgId: 'org-1', hostname: 'host-1', displayName: null,
              osType: 'linux', status: 'online',
            }]),
          }),
        } as any;
      }
      return {
        from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }),
      } as any;
    });

    const run = { id: 'run-1', automationId: null, status: 'running', logs: [] };
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([run]),
        onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
      }),
    } as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    } as any);
    createSoftwareDeploymentMock.mockResolvedValue({
      deploymentId: 'deployment-1',
      status: 'pending',
      dispatchedDeviceIds: [],
      deviceResults: [{
        deviceId: 'dev-1', deploymentResultId: 'result-1', status: 'failed',
        deviceCommandId: null, message: 'policy denied',
      }],
    });

    const result = await executeConfigPolicyAutomationRun(automation, 'cp-1', ['dev-1'], 'scheduler');

    expect(result.status).toBe('failed');
    expect(dispatchScriptToDevice).not.toHaveBeenCalled();
    // #3189 — the deploy_software outcome is now stamped inside the claim
    // transaction, not written post-hoc via recordAutomationActionDispatch.
    expect(stampClaimedActionOutcomeMock).toHaveBeenCalledWith(expect.objectContaining({
      runId: 'run-1', deviceId: 'dev-1', actionIndex: 0, status: 'failed',
      deploymentResultId: 'result-1',
    }));
    expect(recordActionDispatchMock).toHaveBeenCalledWith(expect.objectContaining({
      runId: 'run-1', deviceId: 'dev-1', actionIndex: 1, status: 'skipped',
    }));
  });

  it('returns partial when some devices fail and some succeed', async () => {
    const automation = makeConfigPolicyAutomation({
      actions: [{ type: 'execute_command', command: 'echo test' }],
      onFailure: 'continue',
    });

    let selectCallCount = 0;
    vi.mocked(db.select).mockImplementation(() => {
      selectCallCount++;
      if (selectCallCount === 1) {
        return {
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ orgId: 'org-1' }]),
              }),
            }),
          }),
        } as any;
      }
      if (selectCallCount === 2) {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([
              { id: 'dev-1', hostname: 'host-1', displayName: null, osType: 'linux', status: 'online' },
              { id: 'dev-2', hostname: 'host-2', displayName: null, osType: 'linux', status: 'online' },
            ]),
          }),
        } as any;
      }
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      } as any;
    });

    const run = { id: 'run-1', automationId: null, status: 'running', logs: [] };
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([run]),
        onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
      }),
    } as any);

    const setMock = vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(undefined),
    });
    vi.mocked(db.update).mockReturnValue({ set: setMock } as any);

    // First device fails, second succeeds (counter-based: dispatchScriptToDevice
    // does not receive deviceId directly, so we rely on call order)
    let cmdCallCount = 0;
    vi.mocked(dispatchScriptToDevice).mockImplementation(async () => {
      cmdCallCount++;
      if (cmdCallCount === 1) return { ok: false, code: 'insert_failed', error: 'fail' } as any;
      return { ok: true, commandId: 'cmd-2', executionId: null, delivered: true, executedAt: new Date() } as any;
    });

    const result = await executeConfigPolicyAutomationRun(automation, 'cp-1', ['dev-1', 'dev-2'], 'scheduler');
    expect(result.status).toBe('running');
    expect(result.devicesSucceeded).toBe(0);
    expect(result.devicesFailed).toBe(0);
  });

  // #3409 PR3 P2 — the N-connection trap. Before the hoist,
  // executeRunScriptAction called loadTenantVariableScope itself, so this run
  // (4 devices × 1 run_script action, inside runWithConcurrency(…, 5, …))
  // issued FOUR scope loads, each escaping the ambient context and taking a
  // second pooled connection. It must now issue exactly ONE, covering the
  // run's distinct org set.
  //
  // Mutation check for this test: move the load back inside
  // executeRunScriptAction and the call count becomes 4.
  it('loads the tenant-variable scope ONCE per run, not once per device (#3409 PR3 P2)', async () => {
    const automation = makeConfigPolicyAutomation({
      actions: [{ type: 'run_script', scriptId: 'script-1' }],
    });

    const scope = { orgIds: new Set(['org-1', 'org-2']) };
    vi.mocked(loadTenantVariableScope).mockResolvedValue(scope as any);

    // Four devices spread over two orgs — the load must be keyed by the
    // DISTINCT org set, not by the device list.
    const deviceRows = [
      { id: 'dev-1', orgId: 'org-1', hostname: 'host-1', displayName: null, osType: 'linux', status: 'online', agentId: 'a1', siteId: 'site-1', customFields: {} },
      { id: 'dev-2', orgId: 'org-2', hostname: 'host-2', displayName: null, osType: 'linux', status: 'online', agentId: 'a2', siteId: 'site-2', customFields: {} },
      { id: 'dev-3', orgId: 'org-1', hostname: 'host-3', displayName: null, osType: 'linux', status: 'online', agentId: 'a3', siteId: 'site-1', customFields: {} },
      { id: 'dev-4', orgId: 'org-2', hostname: 'host-4', displayName: null, osType: 'linux', status: 'online', agentId: 'a4', siteId: 'site-2', customFields: {} },
    ];

    // The script content MUST carry a {{var.*}} token: the preload is gated on
    // it, so a token-free fixture would still pass with the gate forced false.
    const scriptRows = [
      { id: 'script-1', orgId: null, osTypes: ['linux'], runAs: 'system', content: 'curl {{var.repo_url}}', language: 'bash', timeoutSeconds: 60 },
    ];
    resolveOwnedAutomationReferencesMock.mockResolvedValue({
      ...emptyResolvedReferences(),
      scriptsById: new Map(scriptRows.map((script) => [script.id, script])),
    });

    let selectCallCount = 0;
    vi.mocked(db.select).mockImplementation(() => {
      selectCallCount++;
      if (selectCallCount === 1) {
        // resolveConfigPolicyOrgId
        return {
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ orgId: 'org-1' }]),
              }),
            }),
          }),
        } as any;
      }
      if (selectCallCount === 2) {
        return {
          from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(deviceRows) }),
        } as any;
      }
      if (selectCallCount === 4) {
        return {
          from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(scriptRows) }),
        } as any;
      }
      return {
        from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }),
      } as any;
    });

    const run = { id: 'run-1', automationId: null, status: 'running', logs: [] };
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([run]),
        onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
      }),
    } as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    } as any);

    vi.mocked(dispatchScriptToDevice).mockResolvedValue({
      ok: true, commandId: 'cmd-1', executionId: null, delivered: true, deliveryOutcome: 'sent', executedAt: new Date(), runAs: 'system' as const, targetSessionId: null, ignoredParameters: [],
    } as any);

    const result = await executeConfigPolicyAutomationRun(
      automation,
      'cp-1',
      deviceRows.map((d) => d.id),
      'scheduler',
    );

    expect(result.devicesSucceeded).toBe(0);
    expect(dispatchScriptToDevice).toHaveBeenCalledTimes(4);

    // The assertion this test exists for.
    expect(loadTenantVariableScope).toHaveBeenCalledTimes(1);
    expect(loadTenantVariableScope).toHaveBeenCalledWith(['org-1', 'org-2']);

    // ...and every device's dispatch got that one snapshot.
    for (const [args] of vi.mocked(dispatchScriptToDevice).mock.calls) {
      expect((args as any).variableScope).toBe(scope);
    }
  });

  it('delegates terminal publication to reconciliation after accepted dispatch', async () => {
    const automation = makeConfigPolicyAutomation({
      actions: [{ type: 'execute_command', command: 'echo ok' }],
    });

    let selectCallCount = 0;
    vi.mocked(db.select).mockImplementation(() => {
      selectCallCount++;
      if (selectCallCount === 1) {
        return {
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ orgId: 'org-1' }]),
              }),
            }),
          }),
        } as any;
      }
      if (selectCallCount === 2) {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([
              { id: 'dev-1', hostname: 'host-1', displayName: null, osType: 'linux', status: 'online' },
            ]),
          }),
        } as any;
      }
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      } as any;
    });

    const run = { id: 'run-1', automationId: null, status: 'running', logs: [] };
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([run]),
        onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
      }),
    } as any);

    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    } as any);

    vi.mocked(dispatchScriptToDevice).mockResolvedValue({
      ok: true, commandId: 'cmd-1', executionId: null, delivered: true, executedAt: new Date(),
    } as any);

    await executeConfigPolicyAutomationRun(automation, 'cp-1', ['dev-1'], 'scheduler');

    expect(publishEvent).not.toHaveBeenCalled();
    expect(reconcileRunMock).toHaveBeenCalledWith('run-1');
  });

  it('delegates refusal terminal publication to reconciliation', async () => {
    const automation = makeConfigPolicyAutomation({
      actions: [{ type: 'execute_command', command: 'echo fail' }],
    });

    let selectCallCount = 0;
    vi.mocked(db.select).mockImplementation(() => {
      selectCallCount++;
      if (selectCallCount === 1) {
        return {
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ orgId: 'org-1' }]),
              }),
            }),
          }),
        } as any;
      }
      if (selectCallCount === 2) {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([
              { id: 'dev-1', hostname: 'host-1', displayName: null, osType: 'linux', status: 'online' },
            ]),
          }),
        } as any;
      }
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      } as any;
    });

    const run = { id: 'run-1', automationId: null, status: 'running', logs: [] };
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([run]),
        onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
      }),
    } as any);

    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    } as any);

    vi.mocked(dispatchScriptToDevice).mockResolvedValue({
      ok: false, code: 'insert_failed', error: 'Queue error',
    } as any);

    await executeConfigPolicyAutomationRun(automation, 'cp-1', ['dev-1'], 'scheduler');

    expect(publishEvent).not.toHaveBeenCalled();
    expect(reconcileRunMock).toHaveBeenCalledWith('run-1');
  });

  it('handles zero target devices gracefully', async () => {
    const automation = makeConfigPolicyAutomation({
      actions: [{ type: 'execute_command', command: 'echo ok' }],
    });

    let selectCallCount = 0;
    vi.mocked(db.select).mockImplementation(() => {
      selectCallCount++;
      if (selectCallCount === 1) {
        return {
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ orgId: 'org-1' }]),
              }),
            }),
          }),
        } as any;
      }
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      } as any;
    });

    const run = { id: 'run-1', automationId: null, status: 'running', logs: [] };
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([run]),
        onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
      }),
    } as any);

    const setMock = vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(undefined),
    });
    vi.mocked(db.update).mockReturnValue({ set: setMock } as any);

    const result = await executeConfigPolicyAutomationRun(automation, 'cp-1', [], 'scheduler');
    expect(result.status).toBe('completed');
    expect(result.devicesSucceeded).toBe(0);
    expect(result.devicesFailed).toBe(0);
    expect(reconcileRunMock).toHaveBeenCalledWith('run-1');
  });

  // #3525 W05 — the config-policy runner carries the same fence. Cancelling a
  // config-policy run is out of scope for the ROUTE (OD10-B), but the fence is
  // unconditional so a run cancelled through any other door still stops here.
  it('refuses to seed a config-policy run that was already cancelled', async () => {
    const automation = makeConfigPolicyAutomation({
      actions: [{ type: 'execute_command', command: 'echo nope' }],
    });

    let selectCallCount = 0;
    vi.mocked(db.select).mockImplementation(() => {
      selectCallCount++;
      if (selectCallCount === 1) {
        return {
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ orgId: 'org-1' }]),
              }),
            }),
          }),
        } as any;
      }
      if (selectCallCount === 2) {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([
              { id: 'dev-1', hostname: 'host-1', displayName: null, osType: 'linux', status: 'online' },
            ]),
          }),
        } as any;
      }
      return { from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as any;
    });

    const run = { id: 'run-cp-cancelled', automationId: null, status: 'cancelled', logs: [] };
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([run]),
        onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
      }),
    } as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    } as any);
    // #3189 — `terminalRunOutcome` now short-circuits on the admitted run's own
    // `status` column before the FOR SHARE fence is ever read, so this run
    // (already 'cancelled' per the insert-returning row above) never reaches
    // `assertRunNotCancelledInRuntime`. A queued `db.execute` value here would
    // go unconsumed and leak into the next test's first fence read instead.

    const result = await executeConfigPolicyAutomationRun(automation, 'cp-1', ['dev-1'], 'scheduler');

    expect(result).toEqual({
      runId: 'run-cp-cancelled',
      status: 'cancelled',
      devicesSucceeded: 0,
      devicesFailed: 0,
    });
    expect(seedActionResultsMock).not.toHaveBeenCalled();
    expect(recordActionDispatchMock).not.toHaveBeenCalled();
    expect(reconcileRunMock).not.toHaveBeenCalled();
  });

  it('stops quietly when the run is cancelled after the fence but before a device seed (#8104)', async () => {
    const automation = makeConfigPolicyAutomation({
      actions: [{ type: 'execute_command', command: 'echo nope' }],
    });

    let selectCallCount = 0;
    vi.mocked(db.select).mockImplementation(() => {
      selectCallCount++;
      if (selectCallCount === 1) {
        return {
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ orgId: 'org-1' }]),
              }),
            }),
          }),
        } as any;
      }
      if (selectCallCount === 2) {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([
              { id: 'dev-1', hostname: 'host-1', displayName: null, osType: 'linux', status: 'online' },
            ]),
          }),
        } as any;
      }
      return { from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as any;
    });

    const run = { id: 'run-cp-late-cancel', automationId: null, status: 'running', logs: [] };
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([run]),
        onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
      }),
    } as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    } as any);
    // The pre-seed fence passed; the cancel committed before the seed's own
    // run-row lock, so the seed refused and inserted nothing.
    seedActionResultsMock.mockResolvedValueOnce('run_cancelled');

    const result = await executeConfigPolicyAutomationRun(automation, 'cp-1', ['dev-1'], 'scheduler');

    expect(result).toEqual({
      runId: 'run-cp-late-cancel',
      status: 'cancelled',
      devicesSucceeded: 0,
      devicesFailed: 0,
    });
    expect(seedActionResultsMock).toHaveBeenCalledTimes(1);
    expect(dispatchScriptToDevice).not.toHaveBeenCalled();
    expect(claimActionDispatchMock).not.toHaveBeenCalled();
    expect(recordActionDispatchMock).not.toHaveBeenCalled();
  });

  it('propagates reconciliation publication failures', async () => {
    const automation = makeConfigPolicyAutomation({
      actions: [{ type: 'execute_command', command: 'echo ok' }],
    });

    let selectCallCount = 0;
    vi.mocked(db.select).mockImplementation(() => {
      selectCallCount++;
      if (selectCallCount === 1) {
        return {
          from: vi.fn().mockReturnValue({
            innerJoin: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ orgId: 'org-1' }]),
              }),
            }),
          }),
        } as any;
      }
      if (selectCallCount === 2) {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([
              { id: 'dev-1', hostname: 'host-1', displayName: null, osType: 'linux', status: 'online' },
            ]),
          }),
        } as any;
      }
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      } as any;
    });

    const run = { id: 'run-1', automationId: null, status: 'running', logs: [] };
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([run]),
        onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
      }),
    } as any);

    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    } as any);

    vi.mocked(dispatchScriptToDevice).mockResolvedValue({
      ok: true, commandId: 'cmd-1', executionId: null, delivered: true, executedAt: new Date(),
    } as any);

    reconcileRunMock.mockRejectedValueOnce(new Error('Redis down'));

    await expect(
      executeConfigPolicyAutomationRun(automation, 'cp-1', ['dev-1'], 'scheduler')
    ).rejects.toThrow('Redis down');
  });

  // #3189 — occurrence-key admission reuse for config-policy runs.
  describe('occurrence key admission (#3189)', () => {
    it('passes occurrenceKey through to the insert and arbitrates via onConflictDoNothing', async () => {
      const automation = makeConfigPolicyAutomation({
        actions: [{ type: 'execute_command', command: 'echo ok' }],
      });
      let selectCallCount = 0;
      vi.mocked(db.select).mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          // resolveConfigPolicyAutomationContext
          return {
            from: vi.fn().mockReturnValue({
              innerJoin: vi.fn().mockReturnValue({
                where: vi.fn().mockReturnValue({
                  limit: vi.fn().mockResolvedValue([{ configPolicyId: 'cp-1', orgId: 'org-1', partnerId: null }]),
                }),
              }),
            }),
          } as any;
        }
        if (selectCallCount === 2) {
          // Load target devices
          return {
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([
                { id: 'dev-1', hostname: 'host-1', displayName: null, osType: 'linux', status: 'online' },
              ]),
            }),
          } as any;
        }
        return { from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as any;
      });

      const run = {
        id: 'run-1', automationId: null, configPolicyId: 'cp-1', status: 'running',
        devicesTargeted: 1, devicesSucceeded: 0, devicesFailed: 0, logs: [],
      };
      const returningMock = vi.fn().mockResolvedValue([run]);
      const onConflictMock = vi.fn().mockReturnValue({ returning: returningMock });
      const runValuesMock = vi.fn().mockReturnValue({ onConflictDoNothing: onConflictMock });
      // Only the run-creation insert (call #1) is the one under test; later
      // inserts (seedAutomationDeviceResults, the automationRunDeviceResults
      // rows) share the same mocked `db.insert` and must not be confused with it.
      let insertCallCount = 0;
      vi.mocked(db.insert).mockImplementation(() => {
        insertCallCount++;
        if (insertCallCount === 1) return { values: runValuesMock } as any;
        return {
          values: vi.fn().mockReturnValue({ onConflictDoNothing: vi.fn().mockResolvedValue(undefined) }),
        } as any;
      });
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
      } as any);
      vi.mocked(dispatchScriptToDevice).mockResolvedValue({
        ok: true, commandId: 'cmd-1', executionId: null, delivered: true, executedAt: new Date(),
      } as any);

      const result = await executeConfigPolicyAutomationRun(
        automation, 'cp-1', ['dev-1'], 'scheduler', { occurrenceKey: 'occ-1' },
      );

      // Exercises `admitConfigPolicyAutomationRun`'s truthy-occurrenceKey ternary
      // arm: the insert must go through `.onConflictDoNothing({ target, where })`,
      // not the plain `.returning()` a manual/unkeyed admission takes.
      expect(runValuesMock).toHaveBeenCalledWith(expect.objectContaining({ occurrenceKey: 'occ-1' }));
      expect(onConflictMock).toHaveBeenCalledTimes(1);
      const conflictArg = onConflictMock.mock.calls[0]![0] as { target: unknown[] };
      expect(conflictArg.target).toHaveLength(2);
      expect(returningMock).toHaveBeenCalledTimes(1);
      expect(result.status).toBe('running');
    });

    it('a replayed occurrence returns the existing terminal run without seeding or dispatching', async () => {
      const automation = makeConfigPolicyAutomation({
        actions: [{ type: 'execute_command', command: 'echo ok' }],
      });
      const existingRun = {
        id: 'run-existing', automationId: null, configPolicyId: 'cp-1', status: 'completed',
        devicesSucceeded: 2, devicesFailed: 0, logs: [],
      };
      let selectCallCount = 0;
      vi.mocked(db.select).mockImplementation(() => {
        selectCallCount++;
        if (selectCallCount === 1) {
          return {
            from: vi.fn().mockReturnValue({
              innerJoin: vi.fn().mockReturnValue({
                where: vi.fn().mockReturnValue({
                  limit: vi.fn().mockResolvedValue([{ configPolicyId: 'cp-1', orgId: 'org-1', partnerId: null }]),
                }),
              }),
            }),
          } as any;
        }
        if (selectCallCount === 2) {
          // admitConfigPolicyAutomationRun's follow-up read for the row the
          // conflict just proved already exists.
          return {
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([existingRun]) }),
            }),
          } as any;
        }
        return { from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as any;
      });
      const onConflictMock = vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) });
      const valuesMock = vi.fn().mockReturnValue({ onConflictDoNothing: onConflictMock });
      vi.mocked(db.insert).mockReturnValue({ values: valuesMock } as any);

      const result = await executeConfigPolicyAutomationRun(
        automation, 'cp-1', ['dev-1'], 'scheduler', { occurrenceKey: 'occ-1' },
      );

      // Exercises the `if (!run && options.occurrenceKey)` reuse path AND the
      // `terminalRunOutcome` short-circuit right after: a completed run must be
      // returned as-is, with NO seeding, dispatch, or device load at all — the
      // select-call count staying at 2 (context + reuse-read) proves nothing
      // past admission ran.
      expect(result).toEqual({ runId: 'run-existing', status: 'completed', devicesSucceeded: 2, devicesFailed: 0 });
      expect(selectCallCount).toBe(2);
      expect(seedActionResultsMock).not.toHaveBeenCalled();
      expect(recordActionDispatchMock).not.toHaveBeenCalled();
      expect(dispatchScriptToDevice).not.toHaveBeenCalled();
    });
  });
});

describe('createConfigPolicyAutomationRun — no occurrenceKey (#3189)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installTransactionMock();
    resolveOwnedAutomationReferencesMock.mockResolvedValue(emptyResolvedReferences());
  });

  it('never calls onConflictDoNothing when the caller supplies no occurrenceKey', async () => {
    // createConfigPolicyAutomationRun's options never carry an occurrenceKey, so
    // `admitConfigPolicyAutomationRun`'s ternary must always take the plain
    // `.returning()` arm for it — the onConflictDoNothing arm is reserved for
    // callers (executeConfigPolicyAutomationRun) that pass one explicitly.
    mockResolveConfigPolicyId('cp-1');
    const run = { id: 'run-1', automationId: null, configPolicyId: 'cp-1', status: 'running', logs: [] };
    const onConflictMock = vi.fn();
    const returningMock = vi.fn().mockResolvedValue([run]);
    const valuesMock = vi.fn().mockReturnValue({ returning: returningMock, onConflictDoNothing: onConflictMock });
    vi.mocked(db.insert).mockReturnValue({ values: valuesMock } as any);

    const result = await createConfigPolicyAutomationRun({
      configPolicyId: 'cp-1',
      automation: makeConfigPolicyAutomation(),
      targetDeviceIds: ['dev-1'],
      triggeredBy: 'scheduler',
    });

    expect(returningMock).toHaveBeenCalledTimes(1);
    expect(onConflictMock).not.toHaveBeenCalled();
    expect(result.id).toBe('run-1');
  });
});

describe('executeAutomationRun durable dispatch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installTransactionMock();
    resolveOwnedAutomationReferencesMock.mockResolvedValue(emptyResolvedReferences());
    seedActionResultsMock.mockResolvedValue(undefined);
    recordActionDispatchMock.mockResolvedValue(true);
    reconcileRunMock.mockResolvedValue(undefined);
    installClaimDefaults();
  });

  it('seeds ordinary-run actions and leaves accepted raw dispatch nonterminal', async () => {
    const run = {
      id: 'run-ordinary',
      automationId: 'auto-ordinary',
      status: 'running',
      triggeredBy: 'scheduler',
      logs: [],
    };
    const automation = {
      id: 'auto-ordinary',
      enabled: true,
      retiredAt: null,
      orgId: 'org-1',
      partnerId: null,
      name: 'Ordinary automation',
      trigger: { type: 'manual' },
      conditions: null,
      actions: [{ type: 'execute_command', command: 'echo ordinary' }],
      onFailure: 'stop',
      notificationTargets: null,
      createdBy: 'user-1',
    };
    let selectCall = 0;
    vi.mocked(db.select).mockImplementation(() => {
      selectCall += 1;
      if (selectCall === 1 || selectCall === 2) {
        const rows = selectCall === 1 ? [run] : [automation];
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
          }),
        } as any;
      }
      if (selectCall === 3) {
        return {
          from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }),
        } as any;
      }
      const rows = [{
        id: 'dev-1', orgId: 'org-1', hostname: 'host-1', displayName: null,
        osType: 'linux', status: 'online', agentId: 'agent-1', siteId: null,
        customFields: null,
      }];
      return selectableRows(rows, { locked: selectCall >= 5 }) as any;
    });
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
      }),
    } as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    } as any);
    vi.mocked(dispatchScriptToDevice).mockResolvedValue({
      ok: true, commandId: 'cmd-ordinary', executionId: null, delivered: true,
      executedAt: new Date(), ignoredParameters: [],
    } as any);

    const result = await executeAutomationRun(run.id, ['dev-1']);

    expect(result).toEqual({ status: 'running', devicesSucceeded: 0, devicesFailed: 0 });
    expect(seedActionResultsMock).toHaveBeenCalledWith(expect.objectContaining({
      runId: run.id,
      device: expect.objectContaining({ id: 'dev-1', orgId: 'org-1' }),
      actions: [{ actionIndex: 0, actionType: 'execute_command' }],
    }));
    expect(recordActionDispatchMock).toHaveBeenCalledWith(expect.objectContaining({
      runId: run.id,
      deviceId: 'dev-1',
      actionIndex: 0,
      status: 'delivered',
      commandId: 'cmd-ordinary',
    }));
    expect(reconcileRunMock).toHaveBeenCalledWith(run.id);
  });

  it('re-locks the current owner boundary around a standalone software deployment batch', async () => {
    const run = {
      id: 'run-deploy-lock', automationId: 'auto-deploy-lock', status: 'running',
      triggeredBy: 'scheduler', logs: [], targetDeviceIds: ['dev-1'],
    };
    const automation = {
      id: 'auto-deploy-lock', enabled: true, retiredAt: null, orgId: 'org-1', partnerId: null, name: 'Deploy lock',
      trigger: { type: 'manual' }, conditions: null,
      actions: [{ type: 'deploy_software', catalogId: 'catalog-1' }],
      onFailure: 'stop', notificationTargets: null, createdBy: 'user-1',
    };
    const device = {
      id: 'dev-1', orgId: 'org-1', hostname: 'host-1', displayName: null,
      osType: 'linux', status: 'online', agentId: 'agent-1', siteId: null, customFields: null,
    };
    resolveOwnedAutomationReferencesMock.mockResolvedValue({
      ...emptyResolvedReferences(),
      softwareCatalogsById: new Map([['catalog-1', {
        id: 'catalog-1', name: 'Tool', orgId: 'org-1', partnerId: null,
      }]]),
      softwareVersionsByCatalogId: new Map([['catalog-1', {
        id: 'version-1', catalogId: 'catalog-1', version: '1.0.0', supportedOs: ['linux'],
      }]]),
    });
    let selectCall = 0;
    vi.mocked(db.select).mockImplementation(() => {
      selectCall += 1;
      if (selectCall === 1 || selectCall === 2) {
        return { from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue(selectCall === 1 ? [run] : [automation]),
        }) }) } as any;
      }
      if (selectCall === 3) return selectableRows([{
        resourceKind: 'software_catalog', resourceId: 'catalog-1', state: 'active',
        expectedResourceOrgId: 'org-1', expectedResourcePartnerId: null,
        expectedResourceIsSystem: false,
      }]) as any;
      return selectableRows([device]) as any;
    });
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({ onConflictDoNothing: vi.fn().mockResolvedValue(undefined) }),
    } as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    } as any);
    isDeviceSoftwareCurrentMock.mockResolvedValue(false);
    createSoftwareDeploymentMock.mockResolvedValue({
      deploymentId: 'deployment-1', status: 'pending', dispatchedDeviceIds: [device.id],
      deviceResults: [{
        deviceId: device.id, deploymentResultId: 'result-1', status: 'pending',
        deviceCommandId: 'command-1', message: null,
      }],
    });

    await executeAutomationRun(run.id, [device.id]);

    expect(createSoftwareDeploymentMock).toHaveBeenCalledWith(expect.objectContaining({
      orgId: device.orgId,
      deviceIds: [device.id],
    }));
    // Initial target load, per-action refresh, then the load-bearing locked
    // refresh enclosing createSoftwareDeployment.
    expect(selectCall).toBeGreaterThanOrEqual(6);
  });

  it('does not dispatch any action when a queued target has moved outside the automation owner org', async () => {
    const run = {
      id: 'run-moved',
      automationId: 'auto-source-org',
      status: 'running',
      triggeredBy: 'scheduler',
      logs: [],
    };
    const automation = {
      id: 'auto-source-org',
      enabled: true,
      retiredAt: null,
      orgId: 'org-source',
      partnerId: null,
      name: 'Source organization automation',
      trigger: { type: 'manual' },
      conditions: null,
      actions: [{ type: 'execute_command', command: 'echo must-not-run' }],
      onFailure: 'stop',
      notificationTargets: null,
      createdBy: 'user-1',
    };
    let selectCall = 0;
    vi.mocked(db.select).mockImplementation(() => {
      selectCall += 1;
      if (selectCall === 1 || selectCall === 2) {
        const rows = selectCall === 1 ? [run] : [automation];
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
          }),
        } as any;
      }
      if (selectCall === 3) {
        return { from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as any;
      }
      // Simulate the stale bare-id lookup returning the same device after an
      // independently authorized move to another organization.
      return selectableRows([{
        id: 'dev-moved', orgId: 'org-destination', hostname: 'moved-host', displayName: null,
        osType: 'linux', status: 'online', agentId: 'agent-moved', siteId: null,
        customFields: null,
      }]) as any;
    });
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({ onConflictDoNothing: vi.fn().mockResolvedValue(undefined) }),
    } as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    } as any);

    await executeAutomationRun(run.id, ['dev-moved']);

    expect(seedActionResultsMock).not.toHaveBeenCalled();
    expect(recordActionDispatchMock).not.toHaveBeenCalled();
    expect(dispatchScriptToDevice).not.toHaveBeenCalled();
    expect(createSoftwareDeploymentMock).not.toHaveBeenCalled();
  });

  // #3189 — same moved-target scenario as above, but this time the device
  // already has ledger rows from an earlier attempt of THIS run (a resume).
  // `recordPreRunDeniedDeviceResults` only INSERTs, so on a resume it cannot
  // close rows an earlier attempt already seeded as `pending` — that is what
  // `settleDeniedResumedDevices` exists to do.
  it('settles a resumed run\'s denied device instead of leaving its pending ledger rows open', async () => {
    const run = {
      id: 'run-moved-resumed',
      automationId: 'auto-source-org',
      status: 'running',
      triggeredBy: 'scheduler',
      logs: [],
    };
    const automation = {
      id: 'auto-source-org',
      enabled: true,
      retiredAt: null,
      orgId: 'org-source',
      partnerId: null,
      name: 'Source organization automation',
      trigger: { type: 'manual' },
      conditions: null,
      actions: [{ type: 'execute_command', command: 'echo must-not-run' }],
      onFailure: 'stop',
      notificationTargets: null,
      createdBy: 'user-1',
    };
    let selectCall = 0;
    vi.mocked(db.select).mockImplementation(() => {
      selectCall += 1;
      if (selectCall === 1 || selectCall === 2) {
        const rows = selectCall === 1 ? [run] : [automation];
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
          }),
        } as any;
      }
      if (selectCall === 3) {
        return { from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as any;
      }
      return selectableRows([{
        id: 'dev-moved', orgId: 'org-destination', hostname: 'moved-host', displayName: null,
        osType: 'linux', status: 'online', agentId: 'agent-moved', siteId: null,
        customFields: null,
      }]) as any;
    });
    // ledgerDeviceIdsForRun reads db.selectDistinct directly, not db.select —
    // this is what marks 'dev-moved' as RESUMED (an earlier attempt already
    // seeded ledger rows for it), unlike the non-resumed test above whose
    // default selectDistinct mock returns [].
    vi.mocked(db.selectDistinct).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([{ deviceId: 'dev-moved' }]),
      }),
    } as any);
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({ onConflictDoNothing: vi.fn().mockResolvedValue(undefined) }),
    } as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    } as any);

    await executeAutomationRun(run.id, ['dev-moved']);

    // Exercises `settleDeniedResumedDevices`: for a RESUMED denied device it
    // must close every action index with a pending-only `failed` write, using
    // the standalone runner's authority-lost message. The non-resumed sibling
    // test above proves the negative (`resumedDeviceIds` empty -> no call at
    // all); this proves the positive.
    expect(recordActionDispatchMock).toHaveBeenCalledTimes(1);
    expect(recordActionDispatchMock).toHaveBeenCalledWith({
      runId: 'run-moved-resumed',
      deviceId: 'dev-moved',
      actionIndex: 0,
      status: 'failed',
      message: expect.stringContaining('no longer belongs'),
      onlyFromPending: true,
    });
    expect(seedActionResultsMock).not.toHaveBeenCalled();
    expect(dispatchScriptToDevice).not.toHaveBeenCalled();
    expect(createSoftwareDeploymentMock).not.toHaveBeenCalled();
  });

  it('stops before the next action when a target moves outside the owner org during a run', async () => {
    const run = {
      id: 'run-mid-move', automationId: 'auto-mid-move', status: 'running',
      triggeredBy: 'scheduler', logs: [], targetDeviceIds: ['dev-mid-move'],
    };
    const automation = {
      id: 'auto-mid-move', enabled: true, retiredAt: null, orgId: 'org-source', partnerId: null,
      name: 'Mid-run movement automation', trigger: { type: 'manual' }, conditions: null,
      actions: [
        { type: 'execute_command', command: 'echo first' },
        { type: 'execute_command', command: 'echo second' },
      ],
      onFailure: 'stop', notificationTargets: null, createdBy: 'user-1',
    };
    const sourceDevice = {
      id: 'dev-mid-move', orgId: 'org-source', hostname: 'source-host', displayName: null,
      osType: 'linux', status: 'online', agentId: 'agent-source', siteId: null,
      customFields: null,
    };
    const movedDevice = { ...sourceDevice, orgId: 'org-destination', agentId: 'agent-destination' };
    let selectCall = 0;
    vi.mocked(db.select).mockImplementation(() => {
      selectCall += 1;
      if (selectCall === 1 || selectCall === 2) {
        const rows = selectCall === 1 ? [run] : [automation];
        return { from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
        }) } as any;
      }
      if (selectCall === 3) {
        return { from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as any;
      }
      // Selects 4..8 are the admission load plus the WHOLE of action 0:
      // per-action load (5), then the lock sequence — candidate org read (6),
      // `organizations FOR SHARE` (7), `devices FOR NO KEY UPDATE` (8). The
      // device moves only once action 0 has fully dispatched, so action 1's
      // re-read at select 9 is the first to see it in the destination org.
      const rows = selectCall <= 8 ? [sourceDevice] : [movedDevice];
      return selectableRows(rows, { locked: selectCall === 8 }) as any;
    });
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({ onConflictDoNothing: vi.fn().mockResolvedValue(undefined) }),
    } as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    } as any);
    vi.mocked(dispatchScriptToDevice).mockResolvedValue({
      ok: true, commandId: 'cmd-first', executionId: null, delivered: true,
      executedAt: new Date(), ignoredParameters: [],
    } as any);

    await executeAutomationRun(run.id, [sourceDevice.id]);

    expect(dispatchScriptToDevice).toHaveBeenCalledOnce();
    expect(recordActionDispatchMock).toHaveBeenCalledWith(expect.objectContaining({
      runId: run.id, deviceId: sourceDevice.id, actionIndex: 1, status: 'failed',
      message: expect.stringContaining('no longer belongs'),
    }));
  });

  // #3525 W05 — the dispatch fence. A BullMQ job is not permission to
  // dispatch: before this wave neither runner checked run status, so a job
  // picked up after an operator hit Stop ran the whole automation anyway.
  it('refuses to seed anything at all for an already-cancelled run', async () => {
    const run = {
      id: 'run-cancelled',
      automationId: 'auto-cancelled',
      status: 'cancelled',
      triggeredBy: 'scheduler',
      logs: [],
    };
    const automation = {
      id: 'auto-cancelled',
      enabled: true,
      retiredAt: null,
      orgId: 'org-1',
      partnerId: null,
      name: 'Cancelled automation',
      trigger: { type: 'manual' },
      conditions: null,
      actions: [{ type: 'execute_command', command: 'echo nope' }],
      onFailure: 'stop',
      notificationTargets: null,
      createdBy: 'user-1',
    };
    let selectCall = 0;
    vi.mocked(db.select).mockImplementation(() => {
      selectCall += 1;
      if (selectCall === 1 || selectCall === 2) {
        const rows = selectCall === 1 ? [run] : [automation];
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
          }),
        } as any;
      }
      if (selectCall === 3) {
        return { from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as any;
      }
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{
            id: 'dev-1', orgId: 'org-1', hostname: 'host-1', displayName: null,
            osType: 'linux', status: 'online', agentId: 'agent-1', siteId: null,
            customFields: null,
          }]),
        }),
      } as any;
    });
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({ onConflictDoNothing: vi.fn().mockResolvedValue(undefined) }),
    } as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }),
    } as any);
    // The fence read (SELECT ... FOR SHARE) sees the cancelled run.
    vi.mocked(db.execute).mockResolvedValueOnce([{ status: 'cancelled' }] as any);

    const result = await executeAutomationRun(run.id, ['dev-1']);

    expect(result).toEqual({ status: 'cancelled', devicesSucceeded: 0, devicesFailed: 0 });
    expect(seedActionResultsMock).not.toHaveBeenCalled();
    expect(recordActionDispatchMock).not.toHaveBeenCalled();
    expect(dispatchScriptToDevice).not.toHaveBeenCalled();
  });
});
