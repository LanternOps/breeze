import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * #5128 W4 — the `whenOffline` automation-action option and the `queued` step
 * state it produces.
 *
 * Asserts the action's queue/skip choice, the persisted outcome, and that a
 * queued step keeps the run open rather than failing it.
 */

const { updateMock, dispatchMock, recordDispatchMock } = vi.hoisted(() => ({
  updateMock: vi.fn(),
  dispatchMock: vi.fn(),
  recordDispatchMock: vi.fn(),
}));

vi.mock('./automationReferenceAuthorization', () => ({
  AutomationReferenceAuthorizationError: class extends Error {},
  resolveOwnedAutomationReferences: vi.fn(),
}));

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: updateMock,
    delete: vi.fn(),
    transaction: vi.fn(),
  },
}));

vi.mock('./sentry', () => ({ captureException: vi.fn() }));

vi.mock('../db/schema', () => ({
  automationRuns: { id: 'id', automationId: 'automationId', status: 'status' },
  automationRunDeviceResults: { runId: 'runId', deviceId: 'deviceId' },
  automationResourceBindings: { automationId: 'automationId', state: 'state', resourceKind: 'resourceKind', resourceId: 'resourceId' },
  configPolicyAutomations: { featureLinkId: 'featureLinkId' },
  configurationPolicies: { id: 'id', orgId: 'orgId' },
  devices: { id: 'id', hostname: 'hostname', osType: 'osType', status: 'status', displayName: 'displayName', agentId: 'agentId' },
  organizations: { id: 'id', partnerId: 'partnerId' },
  scripts: { id: 'id', deletedAt: 'deletedAt' },
  scriptExecutions: { id: 'id', deviceId: 'deviceId', automationRunId: 'automationRunId', status: 'status' },
  notificationChannels: { id: 'id', orgId: 'orgId' },
  automations: { id: 'id', runCount: 'runCount', lastRunAt: 'lastRunAt', updatedAt: 'updatedAt' },
  alerts: { id: 'id' },
  alertRules: { id: 'id', orgId: 'orgId', name: 'name', targetType: 'targetType', targetId: 'targetId' },
  alertTemplates: { id: 'id', orgId: 'orgId', name: 'name' },
  deviceGroupMemberships: { deviceId: 'deviceId', groupId: 'groupId' },
}));

vi.mock('./eventBus', () => ({ publishEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./deploymentEngine', () => ({ resolveDeploymentTargets: vi.fn().mockResolvedValue([]) }));
vi.mock('./scriptDispatch', () => ({ dispatchScriptToDevice: dispatchMock }));
vi.mock('./notificationSenders', () => ({
  getEmailRecipients: vi.fn().mockReturnValue([]),
  sendEmailNotification: vi.fn().mockResolvedValue({ success: false }),
  sendWebhookNotification: vi.fn().mockResolvedValue({ success: false }),
}));
vi.mock('./automationActionResults', () => ({
  recordAutomationActionDispatch: recordDispatchMock,
  seedAutomationActionResults: vi.fn(),
  applyAutomationActionTerminal: vi.fn(),
  aggregateAutomationDeviceResultStatus: vi.fn(),
}));

import {
  executeRunScriptAction,
  executeCommandAction,
  normalizeAutomationActions,
  persistActionExecutionOutcome,
} from './automationRuntime';
import { deliveryTtlMs } from './commandOfflinePolicy';

const EXECUTION_ID = '11111111-2222-4333-8444-555555555555';
const RUN_ID = '99999999-8888-4777-8666-555555555555';

const SCRIPT = {
  id: 'script-1',
  name: 'Collect logs',
  language: 'powershell',
  content: 'Get-Date',
  osTypes: ['windows'],
  timeoutSeconds: 300,
  runAs: 'system',
} as never;

const DEVICE = {
  id: 'device-1',
  orgId: 'org-1',
  hostname: 'HOST-1',
  displayName: null,
  osType: 'windows' as const,
  status: 'offline',
  agentId: 'agent-1',
};

function buildContext() {
  return {
    automation: { id: 'automation-1', name: 'Nightly', createdBy: 'user-1' },
    runId: RUN_ID,
    device: DEVICE,
    scriptsById: new Map([['script-1', SCRIPT]]),
    channelsById: new Map(),
  } as never;
}

/** The dispatch core's "row persisted, agent not reached" shape. */
function queuedDispatch() {
  return {
    ok: true,
    commandId: 'cmd-1',
    executionId: EXECUTION_ID,
    delivered: false,
    deliveryOutcome: 'no_agent',
    deliverBy: new Date('2026-09-14T00:00:00.000Z'),
    executedAt: null,
    ignoredParameters: [],
  };
}

beforeEach(() => {
  updateMock.mockReset().mockImplementation(() => ({
    set: () => ({ where: async () => undefined }),
  }));
  dispatchMock.mockReset().mockResolvedValue(queuedDispatch());
  recordDispatchMock.mockReset().mockResolvedValue(undefined);
});

function policyOf(callIndex = 0) {
  return (dispatchMock.mock.calls[callIndex]![0] as Record<string, unknown>).offlinePolicy;
}

describe('whenOffline normalisation', () => {
  it('defaults run_script and execute_command to queue when the field is absent', () => {
    const [runScript, execCommand] = normalizeAutomationActions([
      { type: 'run_script', scriptId: 'script-1' },
      { type: 'execute_command', command: 'whoami' },
    ]);
    expect(runScript).toMatchObject({ type: 'run_script', whenOffline: 'queue' });
    expect(execCommand).toMatchObject({ type: 'execute_command', whenOffline: 'queue' });
  });

  it('accepts an explicit skip on both action types', () => {
    const [runScript, execCommand] = normalizeAutomationActions([
      { type: 'run_script', scriptId: 'script-1', whenOffline: 'skip' },
      { type: 'execute_command', command: 'whoami', whenOffline: 'skip' },
    ]);
    expect(runScript).toMatchObject({ whenOffline: 'skip' });
    expect(execCommand).toMatchObject({ whenOffline: 'skip' });
  });

  it('falls back to queue for an unrecognised stored value rather than throwing mid-run', () => {
    const [action] = normalizeAutomationActions([
      { type: 'run_script', scriptId: 'script-1', whenOffline: 'explode' },
    ]);
    expect(action).toMatchObject({ whenOffline: 'queue' });
  });
});

describe('executeRunScriptAction — offline policy', () => {
  it('passes a standard-TTL queue policy when whenOffline is queue', async () => {
    await executeRunScriptAction(
      { type: 'run_script', scriptId: 'script-1', whenOffline: 'queue' },
      0,
      buildContext(),
    );

    expect(policyOf()).toEqual({ kind: 'queue', deliverWithinMs: deliveryTtlMs('standard') });
  });

  it('passes a reject policy when whenOffline is skip', async () => {
    await executeRunScriptAction(
      { type: 'run_script', scriptId: 'script-1', whenOffline: 'skip' },
      0,
      buildContext(),
    );

    expect(policyOf()).toEqual({ kind: 'reject' });
  });

  it('reports the queued step as queued (not failed) with the offline message', async () => {
    const result = await executeRunScriptAction(
      { type: 'run_script', scriptId: 'script-1' },
      0,
      buildContext(),
    );

    expect(result.outcome).toEqual({
      status: 'queued',
      commandId: 'cmd-1',
      scriptExecutionId: EXECUTION_ID,
      message: 'Queued — device offline',
    });
  });

  // A device we HAD a socket to and still failed to reach is queued too, but it
  // is not offline. Reporting "device offline" for it sends a tech chasing a
  // connectivity problem that does not exist.
  it.each(['claim_lost', 'decrypt_failed', 'send_failed'] as const)(
    'does not claim "device offline" when delivery failed with %s on a reachable agent',
    async (deliveryOutcome) => {
      dispatchMock.mockResolvedValue({ ...queuedDispatch(), deliveryOutcome });

      const result = await executeRunScriptAction(
        { type: 'run_script', scriptId: 'script-1' },
        0,
        buildContext(),
      );

      expect(result.outcome.status).toBe('queued');
      const message = (result.outcome as { message?: string }).message;
      expect(message).not.toContain('offline');
      expect(message).toBe('Queued — delivery to the agent failed; will retry on its next check-in');
    },
  );

  // #4142: the relay could not confirm delivery. The claim is kept and nothing
  // retries, so neither "device offline" nor "will retry" would be true.
  it('reports an unconfirmed delivery as neither offline nor retrying', async () => {
    dispatchMock.mockResolvedValue({ ...queuedDispatch(), deliveryOutcome: 'indeterminate' });

    const result = await executeRunScriptAction(
      { type: 'run_script', scriptId: 'script-1' },
      0,
      buildContext(),
    );

    expect(result.outcome.status).toBe('queued');
    const message = (result.outcome as { message?: string }).message;
    expect(message).not.toContain('offline');
    expect(message).not.toContain('retry');
    expect(message).toBe('Queued — delivery to the agent is unconfirmed; the step completes when the agent reports, or times out');
  });
});

describe('executeCommandAction — offline policy', () => {
  it('queues with a standard TTL by default', async () => {
    const result = await executeCommandAction(
      { type: 'execute_command', command: 'whoami' },
      0,
      buildContext(),
    );

    expect(policyOf()).toEqual({ kind: 'queue', deliverWithinMs: deliveryTtlMs('standard') });
    expect(result.outcome).toEqual({
      status: 'queued',
      commandId: 'cmd-1',
      message: 'Queued — device offline',
    });
  });

  it('rejects when whenOffline is skip', async () => {
    await executeCommandAction(
      { type: 'execute_command', command: 'whoami', whenOffline: 'skip' },
      0,
      buildContext(),
    );

    expect(policyOf()).toEqual({ kind: 'reject' });
  });
});

/**
 * #15407 — "When offline: Skip" is the operator's own choice, so the refusal it
 * asks for is a skip (run stays green, nobody is paged), like a maintenance
 * window. Any other refusal stays a failure. Whether the later actions run is
 * decided from `offlineSkip` and "On failure" (automationRuntime.replayIdempotency
 * tests); a maintenance window skip never sets it.
 */
describe('an offline device under whenOffline (#15407)', () => {
  const OFFLINE = {
    ok: false,
    code: 'device_offline',
    error: 'Device is offline, cannot execute command',
  };
  type WhenOffline = { whenOffline?: 'queue' | 'skip' };
  const ACTIONS = [
    {
      type: 'run_script',
      run: (option: WhenOffline) => executeRunScriptAction(
        { type: 'run_script', scriptId: 'script-1', ...option }, 2, buildContext(),
      ),
      details: { scriptId: 'script-1' },
    },
    {
      type: 'execute_command',
      run: (option: WhenOffline) => executeCommandAction(
        { type: 'execute_command', command: 'whoami', ...option }, 2, buildContext(),
      ),
      details: { shell: 'powershell' },
    },
  ];

  it.each(ACTIONS)('$type with Skip records the device as skipped, with the reason', async ({ type, run, details }) => {
    dispatchMock.mockResolvedValue(OFFLINE);

    const result = await run({ whenOffline: 'skip' });

    expect(result.outcome).toEqual({ status: 'skipped', message: OFFLINE.error });
    expect(result.log).toMatchObject({
      level: 'warning',
      message: `Skipped ${type} action: ${OFFLINE.error}`,
      actionType: type,
      actionIndex: 2,
      deviceId: DEVICE.id,
      details: { reason: 'device_offline', ...details },
    });

    expect(result.offlineSkip).toBe(true);

    // The reason reaches the stored action result, not only the run log.
    await persistActionExecutionOutcome(RUN_ID, DEVICE.id, 2, result);
    expect(recordDispatchMock).toHaveBeenCalledWith(expect.objectContaining({
      actionIndex: 2, status: 'skipped', message: OFFLINE.error,
    }));
  });

  it.each(ACTIONS)('$type with Skip in a maintenance window is not an offline skip', async ({ run }) => {
    dispatchMock.mockResolvedValue({ ok: false, code: 'maintenance_suppressed', error: 'In maintenance' });

    const result = await run({ whenOffline: 'skip' });

    expect(result.outcome).toEqual({ status: 'skipped', message: 'In maintenance' });
    expect(result.offlineSkip).toBeUndefined();
  });

  it.each(ACTIONS.flatMap((action) => [
    { ...action, label: 'Queue', option: { whenOffline: 'queue' } as WhenOffline },
    { ...action, label: 'no option', option: {} as WhenOffline },
  ]))('$type with $label keeps an offline refusal a failure', async ({ run, option }) => {
    dispatchMock.mockResolvedValue(OFFLINE);

    const result = await run(option);

    expect(result.outcome).toEqual({ status: 'failed', message: OFFLINE.error });
    expect(result.log.level).toBe('error');
  });

  it.each(ACTIONS.flatMap((action) => [
    'insert_failed', 'maintenance_check_failed', 'device_decommissioned', 'device_pending_assignment',
  ].map((code) => ({ ...action, code }))))('$type with Skip keeps a $code refusal a failure', async ({ run, code }) => {
    dispatchMock.mockResolvedValue({ ok: false, code, error: 'Could not record the command' });

    const result = await run({ whenOffline: 'skip' });

    expect(result.outcome).toEqual({ status: 'failed', message: 'Could not record the command' });
  });
});

describe('persistActionExecutionOutcome — queued row', () => {
  it('writes the automation_action_results row as queued with the offline message', async () => {
    const result = await executeRunScriptAction(
      { type: 'run_script', scriptId: 'script-1' },
      0,
      buildContext(),
    );
    await persistActionExecutionOutcome(RUN_ID, DEVICE.id, 0, result);

    expect(recordDispatchMock).toHaveBeenCalledWith(expect.objectContaining({
      runId: RUN_ID,
      deviceId: DEVICE.id,
      actionIndex: 0,
      status: 'queued',
      commandId: 'cmd-1',
      scriptExecutionId: EXECUTION_ID,
      message: 'Queued — device offline',
    }));
  });
});
