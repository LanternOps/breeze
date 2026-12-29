import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A run that already exists keeps going when its tenant stops being active,
 * but it acts on no device whose organization or partner is not active. Before
 * every action, one read decides which of the run's devices still belong to an
 * active tenant. The other devices are recorded as failed with the reason,
 * their remaining actions are skipped, and nothing is done for them: no device
 * command, notification, alert, AI triage or software deployment, and no
 * on-failure notification. Devices of active organizations in the same run
 * are unaffected. The tenant statuses come from the unit-test fixture
 * (`__tests__/tenantWorkFixture.ts`), decided by the real rule.
 */

const {
  dispatchMock,
  recordActionDispatchMock,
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

import {
  automationTenantReadError,
  tenantOrgByDevice,
  tenantStatusByOrg,
} from '../__tests__/tenantWorkFixture';
import { TenantInactiveCommandRefusedError } from './tenantWorkEligibility';
import {
  __testOnly,
  createAutomationRunRecord,
  executeAutomationRun,
  executeConfigPolicyAutomationRun,
} from './automationRuntime';

const RUN_ID = '99999999-8888-4777-8666-555555555555';
const NOT_ACTIVE_REASON = 'not active, so the automation did not act on it';
const UNREAD_REASON = 'could not be read, so the automation did not act on it';

const SCRIPT = {
  id: 'script-1',
  orgId: 'org-a',
  name: 'Collect logs',
  language: 'bash',
  content: 'echo hi',
  osTypes: ['linux'],
  timeoutSeconds: 300,
  runAs: 'system',
} as never;

const CHANNEL = {
  id: 'channel-1',
  type: 'webhook',
  config: { url: 'https://hooks.example.com/x', method: 'POST' },
} as never;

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

const DEV_A = device('dev-a', 'org-a');
const DEV_B = device('dev-b', 'org-b');

function loopArgs(overrides: Record<string, unknown> = {}) {
  return {
    actions: [{ type: 'run_script', scriptId: 'script-1' }],
    devices: [DEV_A],
    automation: { id: 'auto-1', orgId: null, partnerId: 'partner-1', name: 'a', createdBy: null, managedByAgentId: null },
    runId: RUN_ID,
    scriptsById: new Map([['script-1', SCRIPT]]),
    channelsById: new Map([['channel-1', CHANNEL]]),
    variableScope: undefined,
    trigger: undefined,
    onFailure: 'notify' as const,
    notificationTargets: { channelIds: ['channel-1'] },
    createdBy: null,
    resolvedReferences: {
      scriptsById: new Map([['script-1', SCRIPT]]),
      softwareCatalogsById: new Map(),
      softwareVersionsByCatalogId: new Map(),
      notificationChannelsById: new Map([['channel-1', CHANNEL]]),
    },
    ...overrides,
  } as unknown as Parameters<typeof __testOnly.executeAutomationActionsInOrder>[0];
}

/** `count` device ids with a prefix, zero-padded so they sort in order: a01, a02, … */
function deviceIds(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}${String(index + 1).padStart(2, '0')}`);
}

function failedDispatch() {
  return { ok: false, code: 'insert_failed', error: 'script failed' };
}

function failedRecordsFor(deviceId: string) {
  return recordActionDispatchMock.mock.calls
    .map(([input]) => input as { deviceId: string; actionIndex: number; status: string; message?: string; onlyFromPending?: boolean })
    .filter((input) => input.deviceId === deviceId && input.status === 'failed');
}

function dispatchedDeviceIds(): string[] {
  return dispatchMock.mock.calls.map(([input]) => (input as { device: { id: string } }).device.id);
}

beforeEach(() => {
  vi.clearAllMocks();
  tables.rows.clear();
  tables.queues.clear();
  writes.inserts.length = 0;
  writes.updates.length = 0;
  writes.conflictUpdates.length = 0;
  recordActionDispatchMock.mockResolvedValue(true);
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
  createAlertMock.mockResolvedValue({ alertId: 'alert-1' });
  dispatchMock.mockResolvedValue(failedDispatch());
  resolveOwnedReferencesMock.mockResolvedValue({
    scriptsById: new Map(),
    softwareCatalogsById: new Map(),
    softwareVersionsByCatalogId: new Map(),
    notificationChannelsById: new Map(),
  });
  tenantOrgByDevice.set('dev-a', 'org-a');
  tenantOrgByDevice.set('dev-b', 'org-b');
  tenantOrgByDevice.set('dev-1', 'org-1');
});

describe('executeAutomationActionsInOrder: a device whose tenant is not active', () => {
  it.each([
    { label: 'organization suspended', row: { orgStatus: 'suspended' } },
    { label: 'organization churned', row: { orgStatus: 'churned' } },
    { label: 'organization offboarding', row: { orgStatus: 'offboarding' } },
    { label: 'partner suspended', row: { partnerStatus: 'suspended' } },
    { label: 'partner pending', row: { partnerStatus: 'pending' } },
  ])('is never acted on and is recorded as failed when $label', async ({ row }) => {
    tenantStatusByOrg.set('org-a', row);

    const out = await __testOnly.executeAutomationActionsInOrder(loopArgs({
      actions: [
        { type: 'run_script', scriptId: 'script-1' },
        { type: 'run_script', scriptId: 'script-1' },
      ],
    }));

    expect(dispatchMock).not.toHaveBeenCalled();
    expect(claimActionMock).not.toHaveBeenCalled();
    expect(failedRecordsFor('dev-a')).toEqual([expect.objectContaining({
      actionIndex: 0,
      message: expect.stringContaining(NOT_ACTIVE_REASON),
      onlyFromPending: true,
    })]);
    // The remaining action is skipped, not attempted.
    expect(recordActionDispatchMock).toHaveBeenCalledWith(expect.objectContaining({
      deviceId: 'dev-a', actionIndex: 1, status: 'skipped',
    }));
    // onFailure is 'notify', and still nothing is sent for this device.
    expect(claimFailureNotificationMock).not.toHaveBeenCalled();
    expect(sendWebhookNotificationMock).not.toHaveBeenCalled();
    expect(out).toMatchObject({ devicesSucceeded: 0, devicesFailed: 1, cancelled: false });
  });

  it.each([
    { label: 'send_notification', action: { type: 'send_notification', notificationChannelId: 'channel-1' } },
    { label: 'create_alert', action: { type: 'create_alert', alertSeverity: 'high', alertMessage: 'x' } },
    { label: 'ai_triage', action: { type: 'ai_triage' } },
    { label: 'execute_command', action: { type: 'execute_command', command: 'echo hi' } },
  ])('has no $label effect', async ({ action }) => {
    tenantStatusByOrg.set('org-a', { orgStatus: 'suspended' });

    await __testOnly.executeAutomationActionsInOrder(loopArgs({ actions: [action] }));

    // The per-device claim comes before every effect; it is never reached.
    expect(claimActionMock).not.toHaveBeenCalled();
    expect(sendWebhookNotificationMock).not.toHaveBeenCalled();
    expect(createAlertMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(failedRecordsFor('dev-a')).toHaveLength(1);
  });

  it('gets no software deployment', async () => {
    tenantStatusByOrg.set('org-a', { orgStatus: 'suspended' });

    await __testOnly.executeAutomationActionsInOrder(loopArgs({
      actions: [{ type: 'deploy_software', catalogId: 'cat-1' }],
    }));

    expect(claimActionsMock).not.toHaveBeenCalled();
    expect(createDeploymentMock).not.toHaveBeenCalled();
    expect(failedRecordsFor('dev-a')).toEqual([
      expect.objectContaining({ message: expect.stringContaining(NOT_ACTIVE_REASON) }),
    ]);
  });

  describe('a software deployment whose install is refused for the tenant', () => {
    // Both tenants are active at the action's read. The deployment then
    // refuses dev-a's install because its tenant is no longer active, and
    // fails dev-b's install in an ordinary way.
    beforeEach(() => {
      createDeploymentMock.mockImplementation(async (input: { orgId: string }) => ({
        deploymentId: `dep-${input.orgId}`,
        status: 'failed',
        message: 'No device could be dispatched',
        dispatchedDeviceIds: [],
        deviceResults: input.orgId === 'org-a'
          ? [{
            deviceId: 'dev-a', deploymentResultId: 'res-a', status: 'failed', deviceCommandId: null,
            message: 'software_install dispatch refused for device dev-a: not active', refusalCode: 'tenant_inactive',
          }]
          : [{
            deviceId: 'dev-b', deploymentResultId: 'res-b', status: 'failed', deviceCommandId: null,
            message: 'software_install dispatch refused for device dev-b: Device is offline', refusalCode: 'device_offline',
          }],
      }));
    });

    function stampFor(deviceId: string) {
      return stampActionMock.mock.calls
        .map(([input]) => input as { deviceId: string; status: string; message?: string })
        .find((input) => input.deviceId === deviceId);
    }

    it('records that device as tenant not active, with no on-failure notification; an ordinary failure still notifies', async () => {
      const out = await __testOnly.executeAutomationActionsInOrder(loopArgs({
        devices: [DEV_A, DEV_B],
        actions: [
          { type: 'deploy_software', catalogId: 'cat-1' },
          { type: 'send_notification', notificationChannelId: 'channel-1' },
        ],
      }));

      expect(stampFor('dev-a')).toMatchObject({ status: 'failed', message: expect.stringContaining(NOT_ACTIVE_REASON) });
      expect(stampFor('dev-b')).toMatchObject({ status: 'failed', message: expect.stringContaining('Device is offline') });
      const notified = claimFailureNotificationMock.mock.calls.map(([input]) => (input as { deviceId: string }).deviceId);
      expect(notified).toEqual(['dev-b']);
      // Both stop: dev-a for its tenant, dev-b by the 'notify' policy.
      for (const deviceId of ['dev-a', 'dev-b']) {
        expect(recordActionDispatchMock).toHaveBeenCalledWith(expect.objectContaining({
          deviceId, actionIndex: 1, status: 'skipped',
        }));
      }
      expect(captureExceptionMock).not.toHaveBeenCalled();
      expect(out).toMatchObject({ devicesSucceeded: 0, devicesFailed: 2 });
    });

    it('does not apply the action\'s failure policy to that device: its remaining actions are skipped even under continue', async () => {
      await __testOnly.executeAutomationActionsInOrder(loopArgs({
        devices: [DEV_A, DEV_B],
        actions: [
          { type: 'deploy_software', catalogId: 'cat-1' },
          { type: 'create_alert', alertSeverity: 'high', alertMessage: 'next' },
        ],
        onFailure: 'continue',
      }));

      expect(recordActionDispatchMock).toHaveBeenCalledWith(expect.objectContaining({
        deviceId: 'dev-a', actionIndex: 1, status: 'skipped',
      }));
      const alerted = createAlertMock.mock.calls.map(([input]) => (input as { deviceId: string }).deviceId);
      // The ordinary failure follows 'continue'.
      expect(alerted).toEqual(['dev-b']);
      expect(claimFailureNotificationMock).not.toHaveBeenCalled();
    });
  });

  it('stops at the next action when the tenant stops being active part-way through a run', async () => {
    dispatchMock.mockImplementation(async () => {
      // The organization is suspended while the first action is dispatched.
      tenantStatusByOrg.set('org-a', { orgStatus: 'suspended' });
      return { ok: true, commandId: 'cmd-1', executionId: null, delivered: true, executedAt: new Date(), ignoredParameters: [] };
    });

    const out = await __testOnly.executeAutomationActionsInOrder(loopArgs({
      actions: [
        { type: 'run_script', scriptId: 'script-1' },
        { type: 'run_script', scriptId: 'script-1' },
      ],
    }));

    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(failedRecordsFor('dev-a')).toEqual([expect.objectContaining({
      actionIndex: 1,
      message: expect.stringContaining(NOT_ACTIVE_REASON),
    })]);
    expect(claimFailureNotificationMock).not.toHaveBeenCalled();
    expect(out.cancelled).toBe(false);
  });

  it('a failed status read acts on no device, records each as failed, and does not throw', async () => {
    automationTenantReadError.current = new Error('tenant read failed');

    const out = await __testOnly.executeAutomationActionsInOrder(loopArgs({ devices: [DEV_A, DEV_B] }));

    expect(dispatchMock).not.toHaveBeenCalled();
    expect(claimFailureNotificationMock).not.toHaveBeenCalled();
    for (const id of ['dev-a', 'dev-b']) {
      expect(failedRecordsFor(id)).toEqual([
        expect.objectContaining({ message: expect.stringContaining(UNREAD_REASON), onlyFromPending: true }),
      ]);
    }
    expect(captureExceptionMock).toHaveBeenCalled();
    expect(out).toMatchObject({ devicesSucceeded: 0, devicesFailed: 2 });
  });

  it('a replay that finds the action already failed for this reason sends no on-failure notification', async () => {
    // Active again by the time the replay runs; the stored failure is the
    // tenant refusal a first attempt recorded.
    claimActionMock.mockResolvedValue({
      kind: 'already_claimed',
      state: {
        status: 'failed',
        terminalSource: 'dispatch',
        commandId: null,
        scriptExecutionId: null,
        deploymentResultId: null,
        agentRunId: null,
        message: __testOnly.AUTOMATION_TENANT_NOT_ACTIVE,
        error: null,
      },
    });

    await __testOnly.executeAutomationActionsInOrder(loopArgs());

    expect(dispatchMock).not.toHaveBeenCalled();
    expect(claimFailureNotificationMock).not.toHaveBeenCalled();
  });
});

describe('executeAutomationActionsInOrder: devices of active organizations in the same run', () => {
  it('are acted on, and their own failures still notify', async () => {
    tenantStatusByOrg.set('org-b', { orgStatus: 'suspended' });

    const out = await __testOnly.executeAutomationActionsInOrder(loopArgs({ devices: [DEV_A, DEV_B] }));

    expect(dispatchedDeviceIds()).toEqual(['dev-a']);
    expect(claimFailureNotificationMock).toHaveBeenCalledTimes(1);
    expect(claimFailureNotificationMock).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'dev-a' }));
    expect(sendWebhookNotificationMock).toHaveBeenCalledTimes(1);
    expect(failedRecordsFor('dev-b')).toEqual([
      expect.objectContaining({ message: expect.stringContaining(NOT_ACTIVE_REASON) }),
    ]);
    expect(out).toMatchObject({ devicesSucceeded: 0, devicesFailed: 2 });
  });

  it('a device of an organization on trial is acted on, and its failure still notifies', async () => {
    tenantStatusByOrg.set('org-a', { orgStatus: 'trial' });

    const out = await __testOnly.executeAutomationActionsInOrder(loopArgs());

    expect(dispatchedDeviceIds()).toEqual(['dev-a']);
    expect(claimFailureNotificationMock).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'dev-a' }));
    expect(failedRecordsFor('dev-a').map((input) => input.message)).not.toContainEqual(
      expect.stringContaining(NOT_ACTIVE_REASON),
    );
    expect(out).toMatchObject({ devicesFailed: 1 });
  });

  it('complete normally when their action succeeds', async () => {
    tenantStatusByOrg.set('org-b', { orgStatus: 'churned' });

    const out = await __testOnly.executeAutomationActionsInOrder(loopArgs({
      devices: [DEV_A, DEV_B],
      actions: [{ type: 'create_alert', alertSeverity: 'high', alertMessage: 'x' }],
    }));

    expect(createAlertMock).toHaveBeenCalledTimes(1);
    expect(createAlertMock).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'dev-a', orgId: 'org-a' }));
    expect(out).toMatchObject({ devicesSucceeded: 1, devicesFailed: 1, hasNonterminalActions: false });
  });

  it.each([
    { count: 7, expected: (all: string[]) => [all] },
    { count: 25, expected: (all: string[]) => [all] },
    { count: 26, expected: (all: string[]) => [all, all.slice(25)] },
    { count: 60, expected: (all: string[]) => [all, all.slice(25, 50), all.slice(50)] },
  ])('read the tenant once per action for $count devices, then once per further chunk of 25', async ({ count, expected }) => {
    const { automationTenantReads } = await import('../__tests__/tenantWorkFixture');
    const all = deviceIds('a', count);
    for (const id of all) tenantOrgByDevice.set(id, 'org-a');

    await __testOnly.executeAutomationActionsInOrder(loopArgs({
      devices: all.map((id) => device(id, 'org-a')),
      actions: [
        { type: 'create_alert', alertSeverity: 'high', alertMessage: 'x' },
        { type: 'create_alert', alertSeverity: 'high', alertMessage: 'y' },
      ],
    }));

    // 1 + (ceil(m / 25) - 1) reads per action: the action's own read covers the first chunk.
    const perAction = expected(all).map((ids) => ({ kind: 'devices', ids }));
    expect(automationTenantReads).toEqual([...perAction, ...perAction]);
  });

  it('a failed read for a later chunk refuses that chunk only', async () => {
    const all = deviceIds('a', 60);
    for (const id of all) tenantOrgByDevice.set(id, 'org-a');
    // The read for the second chunk fails; the read for the third succeeds.
    claimActionMock.mockImplementation(async () => {
      if (claimActionMock.mock.calls.length === 1) automationTenantReadError.current = new Error('tenant read failed');
      return { kind: 'claimed' };
    });
    recordActionDispatchMock.mockImplementation(async (input: { message?: string }) => {
      if (input.message?.includes(UNREAD_REASON)) automationTenantReadError.current = null;
      return true;
    });

    await __testOnly.executeAutomationActionsInOrder(loopArgs({
      devices: all.map((id) => device(id, 'org-a')),
      actions: [{ type: 'create_alert', alertSeverity: 'high', alertMessage: 'x' }],
    }));

    const alerted = createAlertMock.mock.calls.map(([input]) => (input as { deviceId: string }).deviceId).sort();
    expect(alerted).toEqual([...all.slice(0, 25), ...all.slice(50)]);
    for (const id of all.slice(25, 50)) {
      expect(failedRecordsFor(id)).toEqual([expect.objectContaining({ message: expect.stringContaining(UNREAD_REASON) })]);
    }
    expect(claimFailureNotificationMock).not.toHaveBeenCalled();
  });

  it('dispatches at most five devices at once inside a chunk, as a rolling pool', async () => {
    const all = deviceIds('a', 12);
    for (const id of all) tenantOrgByDevice.set(id, 'org-a');
    let inFlight = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    createAlertMock.mockImplementation(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise<void>((resolve) => releases.push(resolve));
      inFlight -= 1;
      return { alertId: 'alert-1' };
    });
    const run = __testOnly.executeAutomationActionsInOrder(loopArgs({
      devices: all.map((id) => device(id, 'org-a')),
      actions: [{ type: 'create_alert', alertSeverity: 'high', alertMessage: 'x' }],
    }));
    // Hold the first device: the other four slots keep moving through the chunk.
    const settle = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };
    await vi.waitFor(() => expect(releases.length).toBe(5));
    const first = releases.shift()!;
    for (let step = 0; step < 50 && createAlertMock.mock.calls.length < all.length; step += 1) {
      releases.shift()?.();
      await settle();
    }
    // Every other device of the chunk was reached while the first was held.
    expect(createAlertMock.mock.calls.length).toBe(all.length);
    first();
    while (releases.length > 0) releases.shift()!();
    await run;

    expect(peak).toBe(5);
  });
});

describe('executeAutomationActionsInOrder: a tenant that stops being active while an action is dispatched', () => {
  // Twenty-seven devices of org-a, then two of org-b, in one partner-wide run.
  // The tenant is checked again every 25 devices: a01–a25, then a26, a27, b1, b2.
  const A_IDS = deviceIds('a', 27);
  const B_IDS = ['b1', 'b2'];
  const LATER_A = ['a26', 'a27'];
  const DEVICES = [...A_IDS.map((id) => device(id, 'org-a')), ...B_IDS.map((id) => device(id, 'org-b'))];

  beforeEach(() => {
    for (const id of A_IDS) tenantOrgByDevice.set(id, 'org-a');
    for (const id of B_IDS) tenantOrgByDevice.set(id, 'org-b');
    // org-a is suspended the moment the first device is claimed, after the
    // action's own read (which covers the first chunk).
    claimActionMock.mockImplementation(async () => {
      tenantStatusByOrg.set('org-a', { orgStatus: 'suspended' });
      return { kind: 'claimed' };
    });
  });

  function claimedDeviceIds(): string[] {
    return claimActionMock.mock.calls.map(([input]) => (input as { deviceId: string }).deviceId).sort();
  }

  it.each([
    { label: 'send_notification', action: { type: 'send_notification', notificationChannelId: 'channel-1' } },
    { label: 'create_alert', action: { type: 'create_alert', alertSeverity: 'high', alertMessage: 'x' } },
    { label: 'ai_triage', action: { type: 'ai_triage' } },
    { label: 'run_script', action: { type: 'run_script', scriptId: 'script-1' } },
    { label: 'execute_command', action: { type: 'execute_command', command: 'echo hi' } },
  ])('later chunks get no $label effect for that tenant; the active organization\'s devices still do', async ({ action }) => {
    await __testOnly.executeAutomationActionsInOrder(loopArgs({
      devices: DEVICES,
      actions: [action, { type: 'create_alert', alertSeverity: 'high', alertMessage: 'next' }],
      // An ordinary failure of the first action does not stop the next one.
      onFailure: 'continue',
    }));

    // Every effect follows the device's claim. The first chunk was admitted
    // before the suspension; a26 and a27 are never claimed.
    expect(claimedDeviceIds()).toEqual(expect.arrayContaining([...A_IDS.slice(0, 25), 'b1', 'b2']));
    const alerted = createAlertMock.mock.calls.map(([input]) => (input as { deviceId: string }).deviceId);
    for (const id of LATER_A) {
      expect(claimedDeviceIds()).not.toContain(id);
      expect(dispatchedDeviceIds()).not.toContain(id);
      expect(alerted).not.toContain(id);
    }
    for (const id of LATER_A) {
      expect(failedRecordsFor(id)).toEqual([expect.objectContaining({
        actionIndex: 0, message: expect.stringContaining(NOT_ACTIVE_REASON), onlyFromPending: true,
      })]);
    }
    // The active organization's devices also get the next action.
    expect(alerted.filter((id) => id === 'b1' || id === 'b2').sort()).toEqual(
      action.type === 'create_alert' ? ['b1', 'b1', 'b2', 'b2'] : ['b1', 'b2'],
    );
  });

  it('later chunks get no on-failure notification for that tenant; the active organization\'s failures still notify', async () => {
    // Every dispatch fails in the ordinary way.
    dispatchMock.mockResolvedValue(failedDispatch());

    await __testOnly.executeAutomationActionsInOrder(loopArgs({
      devices: DEVICES,
      actions: [{ type: 'run_script', scriptId: 'script-1' }],
    }));

    const notified = claimFailureNotificationMock.mock.calls.map(([input]) => (input as { deviceId: string }).deviceId);
    for (const id of LATER_A) expect(notified).not.toContain(id);
    expect(notified).toEqual(expect.arrayContaining(['b1', 'b2']));
  });

  it.each([
    { label: 'answered by the script dispatch', refuse: async () => ({ ok: false, code: 'tenant_inactive', error: 'refused' }) },
    {
      label: 'thrown by the command queue',
      refuse: async () => { throw new TenantInactiveCommandRefusedError('dev-a', 'script'); },
    },
  ])('a device command refused for its tenant ($label) stops that device with no on-failure notification', async ({ refuse }) => {
    // The reads still saw an active tenant; the command path refuses it.
    claimActionMock.mockResolvedValue({ kind: 'claimed' });
    dispatchMock.mockImplementation(refuse);

    const out = await __testOnly.executeAutomationActionsInOrder(loopArgs({
      actions: [
        { type: 'run_script', scriptId: 'script-1' },
        { type: 'send_notification', notificationChannelId: 'channel-1' },
      ],
    }));

    expect(failedRecordsFor('dev-a')).toEqual([expect.objectContaining({
      actionIndex: 0, message: expect.stringContaining(NOT_ACTIVE_REASON), onlyFromPending: true,
    })]);
    expect(recordActionDispatchMock).toHaveBeenCalledWith(expect.objectContaining({
      deviceId: 'dev-a', actionIndex: 1, status: 'skipped',
    }));
    expect(claimFailureNotificationMock).not.toHaveBeenCalled();
    expect(sendWebhookNotificationMock).not.toHaveBeenCalled();
    expect(captureExceptionMock).not.toHaveBeenCalled();
    expect(out).toMatchObject({ devicesSucceeded: 0, devicesFailed: 1 });
  });
});

describe('executeAutomationRun: a run that exists when its tenant is not active', () => {
  const ORG_AUTOMATION = {
    id: 'auto-1',
    orgId: 'org-1',
    partnerId: null,
    name: 'Nightly',
    trigger: { type: 'schedule', cronExpression: '0 2 * * *' },
    actions: [{ type: 'execute_command', command: 'echo hi' }],
    conditions: { type: 'devices', deviceIds: ['dev-1'] },
    onFailure: 'notify',
    notificationTargets: null,
    createdBy: 'user-1',
    managedByAgentId: null,
    // Live at execution: the executor refuses a disabled or retired automation.
    enabled: true,
    retiredAt: null,
  };
  const PARTNER_AUTOMATION = {
    ...ORG_AUTOMATION,
    id: 'auto-p',
    orgId: null,
    partnerId: 'partner-1',
    actions: [{ type: 'create_alert', alertSeverity: 'high', alertMessage: 'x' }],
  };

  // `recordedTargetIds`: the devices the run row records (automation_runs
  // .target_device_ids). The executor takes its devices from that record; a
  // row without one is bounded by the automation's configured targets.
  function givenRun(
    automation: Record<string, unknown>,
    ledgerDeviceIds: string[] = [],
    recordedTargetIds: string[] | null = null,
  ) {
    tables.rows.set('automationRuns', [{
      id: RUN_ID, automationId: automation.id, status: 'running', logs: [], targetDeviceIds: recordedTargetIds,
    }]);
    tables.rows.set('automations', [automation]);
    tables.rows.set('automationResourceBindings', []);
    tables.rows.set('automationActionResults', ledgerDeviceIds.map((deviceId) => ({ deviceId })));
    tables.rows.set('organizations', [
      { id: 'org-1', partnerId: 'partner-1', type: 'customer' },
      { id: 'org-a', partnerId: 'partner-1', type: 'customer' },
      { id: 'org-b', partnerId: 'partner-1', type: 'customer' },
    ]);
  }

  function runStatusWrites() {
    return writes.updates
      .filter((write) => write.table === 'automationRuns' && 'status' in write.values)
      .map((write) => write.values.status);
  }

  function deviceResultInserts() {
    return writes.inserts
      .filter((write) => write.table === 'automationRunDeviceResults')
      .flatMap((write) => write.values as Array<{ deviceId: string; status: string; error?: string }>);
  }

  it('a job queued before this change: an organization-owned run acts on nothing and ends failed', async () => {
    tenantStatusByOrg.set('org-1', { orgStatus: 'suspended' });
    givenRun(ORG_AUTOMATION, [], ['dev-1']);
    tables.rows.set('devices', [device('dev-1', 'org-1')]);

    const outcome = await executeAutomationRun(RUN_ID, ['dev-1']);

    expect(dispatchMock).not.toHaveBeenCalled();
    expect(claimActionMock).not.toHaveBeenCalled();
    expect(claimFailureNotificationMock).not.toHaveBeenCalled();
    expect(deviceResultInserts()).toEqual([expect.objectContaining({
      deviceId: 'dev-1', status: 'failed', error: expect.stringContaining(NOT_ACTIVE_REASON),
    })]);
    expect(outcome).toEqual({ status: 'failed', devicesSucceeded: 0, devicesFailed: 1 });
    expect(runStatusWrites()).toEqual(['failed']);
  });

  it('records a large set of tenant-refused devices in bounded statements, every device exactly once', async () => {
    tenantStatusByOrg.set('org-1', { orgStatus: 'suspended' });
    const ids = deviceIds('dev-r', 1201);
    for (const id of ids) tenantOrgByDevice.set(id, 'org-1');
    givenRun({ ...ORG_AUTOMATION, conditions: { type: 'devices', deviceIds: ids } }, [], ids);
    tables.rows.set('devices', ids.map((id) => device(id, 'org-1')));

    const outcome = await executeAutomationRun(RUN_ID, ids);

    const refusalStatements = writes.inserts
      .filter((write) => write.table === 'automationRunDeviceResults')
      .map((write) => write.values as Array<{ deviceId: string }>);
    expect(refusalStatements.length).toBeGreaterThan(1);
    expect(Math.max(...refusalStatements.map((rows) => rows.length))).toBeLessThanOrEqual(500);
    expect(refusalStatements.flat().map((row) => row.deviceId).sort()).toEqual([...ids].sort());
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(outcome).toEqual({ status: 'failed', devicesSucceeded: 0, devicesFailed: 1201 });
  });

  it('a retried job of a run already in progress closes the device\'s remaining actions and dispatches nothing', async () => {
    tenantStatusByOrg.set('org-1', { orgStatus: 'churned' });
    givenRun({ ...ORG_AUTOMATION, actions: [
      { type: 'execute_command', command: 'echo 1' },
      { type: 'execute_command', command: 'echo 2' },
    ] }, ['dev-1'], ['dev-1']);
    tables.rows.set('devices', [device('dev-1', 'org-1')]);

    const outcome = await executeAutomationRun(RUN_ID, ['dev-1']);

    expect(dispatchMock).not.toHaveBeenCalled();
    expect(failedRecordsFor('dev-1').map((input) => [input.actionIndex, input.onlyFromPending])).toEqual([
      [0, true],
      [1, true],
    ]);
    expect(failedRecordsFor('dev-1')[0]?.message).toContain(NOT_ACTIVE_REASON);
    expect(outcome.status).toBe('failed');
  });

  it('an empty target list that is worked out again acts on nothing for a tenant that is not active', async () => {
    tenantStatusByOrg.set('org-1', { partnerStatus: 'suspended' });
    givenRun(ORG_AUTOMATION);
    tables.rows.set('devices', [device('dev-1', 'org-1')]);
    resolveTargetsMock.mockResolvedValue(['dev-1']);

    const outcome = await executeAutomationRun(RUN_ID, []);

    expect(dispatchMock).not.toHaveBeenCalled();
    expect(outcome).toEqual({ status: 'failed', devicesSucceeded: 0, devicesFailed: 1 });
  });

  it('a run that recorded an empty target list acts on no device and never works the targets out again', async () => {
    // The targets resolved to nothing when the run was created; a device that
    // matches the automation's targets only later is not this run's device.
    givenRun(ORG_AUTOMATION, [], []);
    tables.rows.set('devices', [device('dev-1', 'org-1')]);
    resolveTargetsMock.mockResolvedValue(['dev-1']);

    const outcome = await executeAutomationRun(RUN_ID, []);

    expect(resolveTargetsMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(deviceResultInserts()).toEqual([]);
    expect(writes.updates).toContainEqual({ table: 'automationRuns', values: { devicesTargeted: 0 } });
    expect(outcome).toMatchObject({ devicesSucceeded: 0, devicesFailed: 0 });
  });

  it('a replay handed the run\'s recorded devices uses them as is and never works the targets out again', async () => {
    tenantStatusByOrg.set('org-b', { orgStatus: 'suspended' });
    givenRun(PARTNER_AUTOMATION, ['dev-b'], ['dev-b']);
    tables.rows.set('devices', [DEV_B]);
    const partnerOrgs = [
      { id: 'org-a', partnerId: 'partner-1', type: 'customer' },
      { id: 'org-b', partnerId: 'partner-1', type: 'customer' },
    ];
    tables.queues.set('organizations', [partnerOrgs, partnerOrgs, [partnerOrgs[1]]]);
    resolveTargetsMock.mockResolvedValue(['dev-a', 'dev-b']);

    const outcome = await executeAutomationRun(RUN_ID, ['dev-b']);

    expect(resolveTargetsMock).not.toHaveBeenCalled();
    expect(createAlertMock).not.toHaveBeenCalled();
    expect(writes.updates).toContainEqual({ table: 'automationRuns', values: { devicesTargeted: 1 } });
    expect(outcome).toEqual({ status: 'failed', devicesSucceeded: 0, devicesFailed: 1 });
  });

  it('a run closed at a refused replay does nothing when its job runs', async () => {
    tenantStatusByOrg.set('org-1', { orgStatus: 'suspended' });
    givenRun(ORG_AUTOMATION);
    const firstAttempt = {
      id: RUN_ID, automationId: ORG_AUTOMATION.id, status: 'running', logs: [], occurrenceKey: 'schedule:202612080200',
      devicesTargeted: 1, devicesSucceeded: 0, devicesFailed: 0,
    };
    tables.rows.set('automationRuns', [firstAttempt]);
    tables.rows.set('devices', [device('dev-1', 'org-1')]);
    resolveTargetsMock.mockResolvedValue(['dev-1']);

    // The replayed trigger: the run recorded no device yet.
    const replay = await createAutomationRunRecord({
      automation: ORG_AUTOMATION as never,
      triggeredBy: 'schedule:202612080200',
      occurrenceKey: 'schedule:202612080200',
    });
    // Its writes, as the database would hold them when the job runs.
    const runWrites = writes.updates.filter((write) => write.table === 'automationRuns');
    expect(runWrites).toEqual([expect.objectContaining({ values: expect.objectContaining({ status: 'failed' }) })]);
    tables.rows.set('automationRuns', [runWrites.reduce((row, write) => ({ ...row, ...write.values }), firstAttempt)]);
    writes.updates.length = 0;

    const outcome = await executeAutomationRun(replay.run.id, replay.targetDeviceIds);

    expect(replay.targetDeviceIds).toEqual([]);
    expect(resolveTargetsMock).not.toHaveBeenCalled();
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(writes.updates).toEqual([]);
    expect(outcome.status).toBe('failed');
  });

  it('targets worked out again (an empty queued list) still get the check', async () => {
    tenantStatusByOrg.set('org-b', { orgStatus: 'suspended' });
    givenRun(PARTNER_AUTOMATION);
    tables.rows.set('devices', [DEV_A, DEV_B]);
    const partnerOrgs = [
      { id: 'org-a', partnerId: 'partner-1', type: 'customer' },
      { id: 'org-b', partnerId: 'partner-1', type: 'customer' },
    ];
    // Target resolution, before the run, before the action, then the locks.
    tables.queues.set('organizations', [partnerOrgs, partnerOrgs, partnerOrgs, [partnerOrgs[0]], [partnerOrgs[1]]]);
    resolveTargetsMock.mockImplementation(async (target: { orgId: string }) =>
      (target.orgId === 'org-a' ? ['dev-a'] : ['dev-b']));

    const outcome = await executeAutomationRun(RUN_ID, []);

    expect(resolveTargetsMock).toHaveBeenCalled();
    expect(createAlertMock).toHaveBeenCalledTimes(1);
    expect(createAlertMock).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'dev-a' }));
    expect(outcome).toEqual({ status: 'partial', devicesSucceeded: 1, devicesFailed: 1 });
  });

  it('a partner-wide run acts on the active organization\'s device only and ends partial', async () => {
    tenantStatusByOrg.set('org-b', { orgStatus: 'suspended' });
    givenRun(PARTNER_AUTOMATION, [], ['dev-a', 'dev-b']);
    tables.rows.set('devices', [DEV_A, DEV_B]);
    // The organization reads in order: the partner's organizations (before the
    // run, then before the action), then one locked row per organization.
    const partnerOrgs = [
      { id: 'org-a', partnerId: 'partner-1', type: 'customer' },
      { id: 'org-b', partnerId: 'partner-1', type: 'customer' },
    ];
    tables.queues.set('organizations', [partnerOrgs, partnerOrgs, [partnerOrgs[0]], [partnerOrgs[1]]]);

    const outcome = await executeAutomationRun(RUN_ID, ['dev-a', 'dev-b']);

    expect(createAlertMock).toHaveBeenCalledTimes(1);
    expect(createAlertMock).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'dev-a' }));
    expect(deviceResultInserts()).toContainEqual(expect.objectContaining({
      deviceId: 'dev-b', status: 'failed', error: expect.stringContaining(NOT_ACTIVE_REASON),
    }));
    expect(outcome).toEqual({ status: 'partial', devicesSucceeded: 1, devicesFailed: 1 });
  });

  it('an organization-owned run of an organization on trial acts on its device as before', async () => {
    tenantStatusByOrg.set('org-1', { orgStatus: 'trial' });
    givenRun({ ...ORG_AUTOMATION, actions: [{ type: 'create_alert', alertSeverity: 'high', alertMessage: 'x' }] }, [], ['dev-1']);
    tables.rows.set('devices', [device('dev-1', 'org-1')]);

    const outcome = await executeAutomationRun(RUN_ID, ['dev-1']);

    expect(createAlertMock).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'dev-1', orgId: 'org-1' }));
    expect(outcome).toEqual({ status: 'completed', devicesSucceeded: 1, devicesFailed: 0 });
  });

  it('a failed status read before the first action acts on nothing and ends the run failed without throwing', async () => {
    givenRun(ORG_AUTOMATION, [], ['dev-1']);
    tables.rows.set('devices', [device('dev-1', 'org-1')]);
    automationTenantReadError.current = new Error('tenant read failed');

    const outcome = await executeAutomationRun(RUN_ID, ['dev-1']);

    expect(dispatchMock).not.toHaveBeenCalled();
    expect(deviceResultInserts()).toEqual([expect.objectContaining({
      deviceId: 'dev-1', status: 'failed', error: expect.stringContaining(UNREAD_REASON),
    })]);
    expect(outcome.status).toBe('failed');
  });
});

describe('executeConfigPolicyAutomationRun: a replayed occurrence of a policy whose organization is not active', () => {
  const CP_AUTOMATION = {
    id: 'cpa-1',
    featureLinkId: 'fl-1',
    name: 'Policy automation',
    enabled: true,
    triggerType: 'schedule',
    actions: [{ type: 'execute_command', command: 'echo hi' }],
    onFailure: 'notify',
  } as never;

  it('uses the run\'s own recorded devices, acts on none of them, and ends failed', async () => {
    tenantStatusByOrg.set('org-1', { orgStatus: 'suspended' });
    tables.rows.set('configPolicyEffectiveFeatureLinks', [{ configPolicyId: 'cp-1', orgId: 'org-1', partnerId: null }]);
    tables.rows.set('organizations', [{ id: 'org-1', partnerId: 'partner-1', type: 'customer' }]);
    tables.rows.set('automationRuns', [{ id: RUN_ID, status: 'running', logs: [] }]);
    // The first attempt recorded dev-1 only; the job still carries dev-1 and dev-2.
    tables.rows.set('automationActionResults', [{ deviceId: 'dev-1' }]);
    tables.rows.set('devices', [device('dev-1', 'org-1')]);

    const result = await executeConfigPolicyAutomationRun(CP_AUTOMATION, 'cp-1', ['dev-1', 'dev-2'], 'schedule:1', {
      occurrenceKey: 'cpa-1:schedule:1',
    });

    expect(dispatchMock).not.toHaveBeenCalled();
    expect(claimActionMock).not.toHaveBeenCalled();
    const inserted = writes.inserts
      .filter((write) => write.table === 'automationRunDeviceResults')
      .flatMap((write) => write.values as Array<{ deviceId: string; status: string; error?: string }>);
    expect(inserted).toEqual([expect.objectContaining({
      deviceId: 'dev-1', status: 'failed', error: expect.stringContaining(NOT_ACTIVE_REASON),
    })]);
    expect(result).toEqual({ runId: RUN_ID, status: 'failed', devicesSucceeded: 0, devicesFailed: 1 });
  });

  it('a policy of an organization on trial acts on its device as before', async () => {
    tenantStatusByOrg.set('org-1', { orgStatus: 'trial' });
    tables.rows.set('configPolicyEffectiveFeatureLinks', [{ configPolicyId: 'cp-1', orgId: 'org-1', partnerId: null }]);
    tables.rows.set('organizations', [{ id: 'org-1', partnerId: 'partner-1', type: 'customer' }]);
    tables.rows.set('automationRuns', [{ id: RUN_ID, status: 'running', logs: [] }]);
    tables.rows.set('automationActionResults', []);
    tables.rows.set('devices', [device('dev-1', 'org-1')]);

    const result = await executeConfigPolicyAutomationRun(
      { ...(CP_AUTOMATION as object), actions: [{ type: 'create_alert', alertSeverity: 'high', alertMessage: 'x' }] } as never,
      'cp-1', ['dev-1'], 'schedule:1', { occurrenceKey: 'cpa-1:schedule:1' },
    );

    expect(createAlertMock).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'dev-1', orgId: 'org-1' }));
    expect(result).toMatchObject({ runId: RUN_ID, status: 'completed', devicesSucceeded: 1, devicesFailed: 0 });
  });

  it('a replayed occurrence with no recorded device dispatches nothing and ends failed, with its pending device rows', async () => {
    tenantStatusByOrg.set('org-1', { orgStatus: 'suspended' });
    tables.rows.set('configPolicyEffectiveFeatureLinks', [{ configPolicyId: 'cp-1', orgId: 'org-1', partnerId: null }]);
    tables.rows.set('organizations', [{ id: 'org-1', partnerId: 'partner-1', type: 'customer' }]);
    tables.rows.set('automationRuns', [{ id: RUN_ID, status: 'running', logs: [] }]);
    tables.rows.set('automationActionResults', []);
    tables.rows.set('automationRunDeviceResults', []);
    tables.rows.set('devices', [device('dev-1', 'org-1')]);

    const result = await executeConfigPolicyAutomationRun(CP_AUTOMATION, 'cp-1', ['dev-1'], 'schedule:1', {
      occurrenceKey: 'cpa-1:schedule:1',
    });

    expect(dispatchMock).not.toHaveBeenCalled();
    expect(result).toEqual({ runId: RUN_ID, status: 'failed', devicesSucceeded: 0, devicesFailed: 0 });
    expect(writes.updates.map((write) => [write.table, write.values.status])).toEqual([
      ['automationRuns', 'failed'],
      ['automationRunDeviceResults', 'failed'],
    ]);
    expect(writes.updates[1]!.values).toMatchObject({ error: expect.stringContaining('not active, so nothing was run') });
  });

  it('a replayed occurrence whose run has device rows but no action row acts on none of them and closes them', async () => {
    tenantStatusByOrg.set('org-1', { orgStatus: 'suspended' });
    tables.rows.set('configPolicyEffectiveFeatureLinks', [{ configPolicyId: 'cp-1', orgId: 'org-1', partnerId: null }]);
    tables.rows.set('organizations', [{ id: 'org-1', partnerId: 'partner-1', type: 'customer' }]);
    tables.rows.set('automationRuns', [{ id: RUN_ID, status: 'running', logs: [] }]);
    tables.rows.set('automationActionResults', []);
    tables.rows.set('automationRunDeviceResults', [{ deviceId: 'dev-1' }, { deviceId: 'dev-2' }]);
    tables.rows.set('devices', [device('dev-1', 'org-1'), device('dev-2', 'org-1')]);
    tenantOrgByDevice.set('dev-2', 'org-1');

    const result = await executeConfigPolicyAutomationRun(CP_AUTOMATION, 'cp-1', ['dev-9'], 'schedule:1', {
      occurrenceKey: 'cpa-1:schedule:1',
    });

    expect(dispatchMock).not.toHaveBeenCalled();
    // Each recorded device is refused for its tenant: its device row is
    // written failed, and its seeded row (pending, no action row) closed so.
    const deviceRows = writes.inserts
      .filter((write) => write.table === 'automationRunDeviceResults')
      .flatMap((write) => write.values as Array<{ deviceId: string; status: string; error?: string }>);
    expect(deviceRows.map((row) => row.deviceId).sort()).toEqual(['dev-1', 'dev-2']);
    for (const row of deviceRows) {
      expect(row).toMatchObject({ status: 'failed', error: expect.stringContaining(NOT_ACTIVE_REASON) });
    }
    expect(writes.conflictUpdates).toEqual([{
      table: 'automationRunDeviceResults',
      set: expect.objectContaining({ status: 'failed', error: expect.stringContaining(NOT_ACTIVE_REASON) }),
    }]);
    expect(result).toMatchObject({ runId: RUN_ID, status: 'failed' });
  });
});
