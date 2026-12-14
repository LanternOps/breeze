import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Runs the previous version created, executed by this one.
 *
 * - A run row created before `automation_runs.target_device_ids` and
 *   `trigger_context` existed (both NULL) takes its trigger context from its
 *   queued job, as the previous version did; a row this version wrote takes
 *   it only from the row.
 * - A resumed run whose automation was disabled or retired in the meantime
 *   dispatches nothing more: only actions no attempt claimed are closed, work
 *   already dispatched keeps its own outcome, and the run is finished by the
 *   reconciler from those rows.
 */

const {
  dispatchMock,
  recordActionDispatchMock,
  failPendingActionsMock,
  reconcileRunMock,
  seedActionResultsMock,
  claimActionMock,
  claimActionsMock,
  stampActionMock,
  readActionStateMock,
  claimFailureNotificationMock,
  captureExceptionMock,
  sendWebhookNotificationMock,
  createAlertMock,
  createDeploymentMock,
  resolveTargetsMock,
  resolveOwnedReferencesMock,
  tables,
  writes,
} = vi.hoisted(() => ({
  dispatchMock: vi.fn(),
  recordActionDispatchMock: vi.fn(),
  failPendingActionsMock: vi.fn(),
  reconcileRunMock: vi.fn(),
  seedActionResultsMock: vi.fn(),
  claimActionMock: vi.fn(),
  claimActionsMock: vi.fn(),
  stampActionMock: vi.fn(),
  readActionStateMock: vi.fn(),
  claimFailureNotificationMock: vi.fn(),
  captureExceptionMock: vi.fn(),
  sendWebhookNotificationMock: vi.fn(),
  createAlertMock: vi.fn(),
  createDeploymentMock: vi.fn(),
  resolveTargetsMock: vi.fn(),
  resolveOwnedReferencesMock: vi.fn(),
  /** Rows each table answers with, by table name. A queue is used first when set. */
  tables: { rows: new Map<string, unknown[]>(), queues: new Map<string, unknown[][]>() },
  /** Every insert and update, by table name. */
  writes: {
    inserts: [] as Array<{ table: string; values: unknown }>,
    updates: [] as Array<{ table: string; values: Record<string, unknown> }>,
    /** The update an insert makes on conflict, by table name. */
    conflictUpdates: [] as Array<{ table: string; set: Record<string, unknown> }>,
  },
}));

vi.mock('../db', () => {
  function rowsFor(table: string): unknown[] {
    const queue = tables.queues.get(table);
    if (queue && queue.length > 0) return queue.shift()!;
    return tables.rows.get(table) ?? [];
  }
  function chain(table: string) {
    const query: Record<string, unknown> = {};
    for (const method of ['where', 'limit', 'orderBy', 'for', 'innerJoin', 'leftJoin', 'groupBy']) {
      query[method] = () => query;
    }
    query.then = (resolve: (rows: unknown[]) => unknown, reject: (err: unknown) => unknown) =>
      Promise.resolve().then(() => rowsFor(table)).then(resolve, reject);
    return query;
  }
  const select = () => ({ from: (table: { __table: string }) => chain(table.__table) });
  const insert = (table: { __table: string }) => ({
    values: (values: unknown) => {
      writes.inserts.push({ table: table.__table, values });
      const done = Promise.resolve([]);
      return Object.assign(done, {
        onConflictDoNothing: () => Object.assign(Promise.resolve([]), { returning: async () => [] }),
        onConflictDoUpdate: (config: { set: Record<string, unknown> }) => {
          writes.conflictUpdates.push({ table: table.__table, set: config.set });
          return Object.assign(Promise.resolve([]), { returning: async () => [] });
        },
        returning: async () => [],
      });
    },
  });
  const update = (table: { __table: string }) => ({
    set: (values: Record<string, unknown>) => {
      writes.updates.push({ table: table.__table, values });
      return { where: async () => undefined };
    },
  });
  const tx = { select, selectDistinct: select, insert, update, execute: async () => [] };
  return {
    db: { ...tx, transaction: async (fn: (value: typeof tx) => unknown) => fn(tx) },
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withSystemDbAccessContext: (fn: () => unknown) => fn(),
    withDbAccessContext: (_ctx: unknown, fn: () => unknown) => fn(),
    withDbTransaction: (fn: () => unknown) => fn(),
    getCurrentDbAccessContext: () => ({ scope: 'system' }),
  };
});

vi.mock('../db/schema', () => {
  const table = (name: string) => new Proxy({ __table: name } as Record<string, unknown>, {
    get: (target, prop) => (prop in target ? target[prop as string] : `${name}.${String(prop)}`),
  });
  return {
    automationRuns: table('automationRuns'),
    automations: table('automations'),
    automationActionResults: table('automationActionResults'),
    automationRunDeviceResults: table('automationRunDeviceResults'),
    automationResourceBindings: table('automationResourceBindings'),
    configPolicyAutomations: table('configPolicyAutomations'),
    configPolicyFeatureLinks: table('configPolicyFeatureLinks'),
    configPolicyEffectiveFeatureLinks: table('configPolicyEffectiveFeatureLinks'),
    configurationPolicies: table('configurationPolicies'),
    devices: table('devices'),
    organizations: table('organizations'),
    partners: table('partners'),
    scripts: table('scripts'),
    scriptExecutions: table('scriptExecutions'),
    notificationChannels: table('notificationChannels'),
    alerts: table('alerts'),
    alertRules: table('alertRules'),
    alertTemplates: table('alertTemplates'),
    deviceGroupMemberships: table('deviceGroupMemberships'),
    deviceGroups: table('deviceGroups'),
    softwareCatalog: table('softwareCatalog'),
    softwareVersions: table('softwareVersions'),
  };
});

vi.mock('./automationReferenceAuthorization', () => ({
  AutomationReferenceAuthorizationError: class AutomationReferenceAuthorizationError extends Error {
    readonly code = 'unknown_or_unauthorized_reference';
  },
  resolveOwnedAutomationReferences: resolveOwnedReferencesMock,
}));
vi.mock('./automationActionResults', () => ({
  recordAutomationActionDispatch: recordActionDispatchMock,
  failPendingAutomationActions: failPendingActionsMock,
  reconcileAutomationRun: reconcileRunMock,
  seedAutomationActionResults: seedActionResultsMock,
  claimAutomationActionDispatch: claimActionMock,
  claimAutomationActionDispatches: claimActionsMock,
  stampClaimedAutomationActionOutcome: stampActionMock,
  readAutomationActionState: readActionStateMock,
  claimAutomationFailureNotification: claimFailureNotificationMock,
}));
vi.mock('./scriptCancellation', () => ({
  cancelScriptExecution: vi.fn(),
  deliverCancelCommand: vi.fn(),
  cancelExecutionsForRun: vi.fn(),
}));
vi.mock('./sentry', () => ({ captureException: captureExceptionMock }));
vi.mock('./eventBus', () => ({ publishEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./deploymentEngine', () => ({ resolveDeploymentTargets: resolveTargetsMock }));
vi.mock('./scriptDispatch', () => ({ dispatchScriptToDevice: dispatchMock }));
vi.mock('./alertCreation', () => ({ createAutomationStyleAlert: createAlertMock }));
vi.mock('./softwareDeployment', () => ({ createSoftwareDeployment: createDeploymentMock }));
vi.mock('./softwareCurrency', () => ({
  latestVersionsFromResolvedAutomationReferences: vi.fn(() => new Map([['cat-1', {
    version: { id: 'ver-1', catalogId: 'cat-1', version: '1.0.0', supportedOs: [] },
    catalogName: 'App',
  }]])),
  resolveLatestVersionsByCatalogId: vi.fn(async () => new Map()),
  isDeviceSoftwareCurrent: vi.fn(async () => false),
}));
vi.mock('./tenantVariableResolution', () => ({ loadTenantVariableScope: vi.fn(async () => undefined) }));
vi.mock('./notificationSenders', () => ({
  getEmailRecipients: vi.fn().mockReturnValue([]),
  sendEmailNotification: vi.fn().mockResolvedValue({ success: false }),
  sendWebhookNotification: sendWebhookNotificationMock,
}));

import { executeAutomationRun } from './automationRuntime';

const RUN_ID = '99999999-8888-4777-8666-555555555555';

function device(id: string, orgId: string) {
  return {
    id,
    orgId,
    hostname: id,
    displayName: null,
    osType: 'linux' as const,
    status: 'online',
    agentId: `agent-${id}`,
    siteId: null,
    customFields: null,
  };
}

const AUTOMATION = {
  id: 'auto-1',
  orgId: 'org-1',
  partnerId: null,
  name: 'On alert',
  trigger: { type: 'event', eventType: 'alert.triggered' },
  actions: [
    { type: 'execute_command', command: 'echo 1' },
    { type: 'execute_command', command: 'echo 2' },
  ],
  conditions: { type: 'devices', deviceIds: ['dev-1'] },
  onFailure: 'notify',
  notificationTargets: null,
  createdBy: 'user-1',
  managedByAgentId: null,
  enabled: true,
  retiredAt: null,
};

const QUEUED_TRIGGER = { alertId: 'alert-9', eventId: 'evt-9', severity: 'high' as const, ruleId: 'rule-9' };

function givenRun(run: Record<string, unknown>, automation: Record<string, unknown> = AUTOMATION) {
  tables.rows.set('automationRuns', [{
    id: RUN_ID, automationId: automation.id, status: 'running', logs: [], ...run,
  }]);
  tables.rows.set('automations', [automation]);
  tables.rows.set('automationResourceBindings', []);
  tables.rows.set('automationActionResults', []);
  tables.rows.set('automationRunDeviceResults', []);
  tables.rows.set('organizations', [{ id: 'org-1', partnerId: 'partner-1', type: 'customer' }]);
  tables.rows.set('devices', [device('dev-1', 'org-1')]);
}

function seededTriggers() {
  return seedActionResultsMock.mock.calls.map(([input]) => (input as { trigger: { kind: string; refId: string | null } }).trigger);
}

beforeEach(() => {
  vi.clearAllMocks();
  tables.rows.clear();
  tables.queues.clear();
  writes.inserts.length = 0;
  writes.updates.length = 0;
  writes.conflictUpdates.length = 0;
  recordActionDispatchMock.mockResolvedValue(true);
  failPendingActionsMock.mockResolvedValue(0);
  reconcileRunMock.mockResolvedValue(undefined);
  seedActionResultsMock.mockResolvedValue(undefined);
  claimActionMock.mockResolvedValue({ kind: 'claimed' });
  claimActionsMock.mockImplementation(async (input: { deviceIds: readonly string[] }) => ({
    runCancelled: false,
    claimed: [...new Set(input.deviceIds)].sort(),
    alreadyClaimed: new Map(),
  }));
  stampActionMock.mockResolvedValue(true);
  readActionStateMock.mockResolvedValue(null);
  claimFailureNotificationMock.mockResolvedValue('claimed');
  sendWebhookNotificationMock.mockResolvedValue({ success: true });
  dispatchMock.mockResolvedValue({ ok: false, code: 'insert_failed', error: 'script failed' });
  resolveTargetsMock.mockResolvedValue(['dev-1']);
  resolveOwnedReferencesMock.mockResolvedValue({
    scriptsById: new Map(),
    softwareCatalogsById: new Map(),
    softwareVersionsByCatalogId: new Map(),
    notificationChannelsById: new Map(),
  });
});

describe('executeAutomationRun: the trigger context of a run the previous version created', () => {
  it('a row from before the run-row columns existed takes the trigger context its queued job carries', async () => {
    givenRun({ targetDeviceIds: null, triggerContext: null });

    await executeAutomationRun(RUN_ID, ['dev-1'], QUEUED_TRIGGER);

    expect(seededTriggers()).toEqual([expect.objectContaining({ kind: 'alert', refId: 'alert-9' })]);
  });

  it('a row this version wrote takes its trigger context only from the row, never from the job', async () => {
    givenRun({ targetDeviceIds: ['dev-1'], triggerContext: null });

    await executeAutomationRun(RUN_ID, ['dev-1'], QUEUED_TRIGGER);

    expect(seededTriggers()).toEqual([expect.objectContaining({ kind: 'automation', refId: 'auto-1' })]);
  });

  it('a row this version wrote with a trigger context keeps its own over the job\'s', async () => {
    givenRun({ targetDeviceIds: ['dev-1'], triggerContext: { ...QUEUED_TRIGGER, alertId: 'alert-row' } });

    await executeAutomationRun(RUN_ID, ['dev-1'], QUEUED_TRIGGER);

    expect(seededTriggers()).toEqual([expect.objectContaining({ kind: 'alert', refId: 'alert-row' })]);
  });
});

describe('executeAutomationRun: a resumed run whose automation was disabled in the meantime', () => {
  const DISABLED = { ...AUTOMATION, enabled: false };

  function runStatusWrites() {
    return writes.updates
      .filter((write) => write.table === 'automationRuns' && 'status' in write.values)
      .map((write) => write.values.status);
  }

  function deviceStatusWrites() {
    return writes.updates
      .filter((write) => write.table === 'automationRunDeviceResults' && 'status' in write.values)
      .map((write) => write.values.status);
  }

  it('closes only the actions no attempt claimed and leaves dispatched work and the run to the reconciler', async () => {
    givenRun({ targetDeviceIds: ['dev-1'], triggerContext: null }, DISABLED);
    tables.rows.set('automationActionResults', [
      { deviceId: 'dev-1', actionIndex: 0, status: 'running' },
      { deviceId: 'dev-1', actionIndex: 1, status: 'pending' },
    ]);
    tables.rows.set('automationRunDeviceResults', [{ deviceId: 'dev-1', status: 'running' }]);

    const outcome = await executeAutomationRun(RUN_ID, ['dev-1']);

    expect(dispatchMock).not.toHaveBeenCalled();
    // Only actions still `pending` are closed, in one write (never the running one).
    expect(recordActionDispatchMock).not.toHaveBeenCalled();
    expect(failPendingActionsMock).toHaveBeenCalledTimes(1);
    expect(failPendingActionsMock).toHaveBeenCalledWith({
      runId: RUN_ID,
      message: expect.stringContaining('disabled or retired'),
    });
    // The in-flight action keeps its own outcome: neither its device nor the run is failed here.
    expect(deviceStatusWrites()).toEqual([]);
    expect(runStatusWrites()).toEqual([]);
    expect(reconcileRunMock).toHaveBeenCalledWith(RUN_ID);
    expect(outcome.status).toBe('running');
  });

  it('fails a seeded device no action reached, and none that an action reached', async () => {
    givenRun({ targetDeviceIds: ['dev-1', 'dev-2'], triggerContext: null }, DISABLED);
    tables.rows.set('automationActionResults', [
      { deviceId: 'dev-1', actionIndex: 0, status: 'succeeded' },
      { deviceId: 'dev-1', actionIndex: 1, status: 'pending' },
    ]);
    tables.rows.set('automationRunDeviceResults', [
      { deviceId: 'dev-1', status: 'running' },
      { deviceId: 'dev-2', status: 'pending' },
    ]);

    await executeAutomationRun(RUN_ID, ['dev-1', 'dev-2']);

    expect(dispatchMock).not.toHaveBeenCalled();
    expect(recordActionDispatchMock).not.toHaveBeenCalled();
    expect(failPendingActionsMock).toHaveBeenCalledTimes(1);
    expect(failPendingActionsMock).toHaveBeenCalledWith({ runId: RUN_ID, message: expect.stringContaining('disabled or retired') });
    expect(deviceStatusWrites()).toEqual(['failed']);
    expect(runStatusWrites()).toEqual([]);
    expect(reconcileRunMock).toHaveBeenCalledWith(RUN_ID);
  });

  it('closes every pending action in one write and reconciles the run once', async () => {
    givenRun({ targetDeviceIds: ['dev-1', 'dev-2', 'dev-3'], triggerContext: null }, DISABLED);
    tables.rows.set('automationActionResults', [
      { deviceId: 'dev-1', actionIndex: 0, status: 'pending' },
      { deviceId: 'dev-2', actionIndex: 0, status: 'pending' },
      { deviceId: 'dev-3', actionIndex: 0, status: 'pending' },
    ]);
    tables.rows.set('automationRunDeviceResults', [
      { deviceId: 'dev-1', status: 'pending' },
      { deviceId: 'dev-2', status: 'pending' },
      { deviceId: 'dev-3', status: 'pending' },
    ]);

    await executeAutomationRun(RUN_ID, ['dev-1', 'dev-2', 'dev-3']);

    expect(dispatchMock).not.toHaveBeenCalled();
    expect(recordActionDispatchMock).not.toHaveBeenCalled();
    expect(failPendingActionsMock).toHaveBeenCalledTimes(1);
    expect(reconcileRunMock).toHaveBeenCalledTimes(1);
    expect(reconcileRunMock).toHaveBeenCalledWith(RUN_ID);
  });

  it('a run no action reached is closed failed, as before', async () => {
    givenRun({ targetDeviceIds: ['dev-1'], triggerContext: null }, DISABLED);

    const outcome = await executeAutomationRun(RUN_ID, ['dev-1']);

    expect(dispatchMock).not.toHaveBeenCalled();
    expect(recordActionDispatchMock).not.toHaveBeenCalled();
    expect(failPendingActionsMock).not.toHaveBeenCalled();
    expect(runStatusWrites()).toEqual(['failed']);
    expect(outcome).toEqual({ status: 'failed', devicesSucceeded: 0, devicesFailed: 0 });
  });
});
