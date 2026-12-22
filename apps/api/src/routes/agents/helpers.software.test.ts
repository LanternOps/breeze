import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { z } from 'zod';
import type { commandResultSchema } from './schemas';

// ---------------------------------------------------------------------------
// Hoisted mocks — vi.hoisted() runs before imports so factory closures work.
// ---------------------------------------------------------------------------

const {
  mockLimit,
  mockWhere,
  mockSetWhere,
  mockSet,
  dbMock,
  mockScheduleSoftwareComplianceCheck,
  mockRecordSoftwarePolicyAudit,
  mockRecordSoftwareRemediationDecision,
  mockSettleRemovalTarget,
  mockCaptureException,
} = vi.hoisted(() => {
  const mockLimit = vi.fn();
  const mockWhere = vi.fn().mockReturnValue({ limit: mockLimit });
  const mockSetWhere = vi.fn().mockResolvedValue(undefined);
  const mockSet = vi.fn().mockReturnValue({ where: mockSetWhere });

  const dbMock = {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({ where: mockWhere }),
    }),
    update: vi.fn().mockReturnValue({ set: mockSet }),
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockResolvedValue(undefined),
    }),
  };

  return {
    mockLimit,
    mockWhere,
    mockSetWhere,
    mockSet,
    dbMock,
    mockScheduleSoftwareComplianceCheck: vi.fn().mockResolvedValue('job-123'),
    mockRecordSoftwarePolicyAudit: vi.fn().mockResolvedValue(undefined),
    mockRecordSoftwareRemediationDecision: vi.fn(),
    mockSettleRemovalTarget: vi.fn().mockResolvedValue(true),
    mockCaptureException: vi.fn(),
  };
});

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

vi.mock('../../db', () => ({ runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbTransactionIfHeld: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: dbMock }));

vi.mock('../../services/softwareRemoval/outcomes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/softwareRemoval/outcomes')>()),
  settleRemovalTarget: mockSettleRemovalTarget,
}));

vi.mock('../../services/sentry', () => ({
  captureException: mockCaptureException,
  captureMessage: vi.fn(),
}));

vi.mock('../../db/schema', () => ({
  softwarePolicies: { id: 'sp.id', orgId: 'sp.orgId', name: 'sp.name' },
  softwareComplianceStatus: {
    id: 'scs.id',
    policyId: 'scs.policyId',
    deviceId: 'scs.deviceId',
    remediationErrors: 'scs.remediationErrors',
    remediationStatus: 'scs.remediationStatus',
    lastRemediationAttempt: 'scs.lastRemediationAttempt',
  },
  devices: {},
  deviceCommands: { $inferSelect: {} },
  deviceDisks: {},
  deviceFilesystemSnapshots: {},
  automationPolicies: {},
  securityStatus: {},
  securityThreats: {},
  securityScans: {},
  organizations: {},
  softwarePolicyAudit: {},
}));

vi.mock('../../jobs/softwareComplianceWorker', () => ({
  scheduleSoftwareComplianceCheck: mockScheduleSoftwareComplianceCheck,
}));

vi.mock('../../services/softwarePolicyService', () => ({
  recordSoftwarePolicyAudit: mockRecordSoftwarePolicyAudit,
}));

vi.mock('../metrics', () => ({
  recordSoftwareRemediationDecision: mockRecordSoftwareRemediationDecision,
}));

vi.mock('../../services/commandQueue', () => ({
  queueCommandForExecution: vi.fn(),
}));

vi.mock('../../services/filesystemAnalysis', () => ({
  getFilesystemScanState: vi.fn(),
  mergeFilesystemAnalysisPayload: vi.fn(),
  parseFilesystemAnalysisStdout: vi.fn(),
  readCheckpointPendingDirectories: vi.fn(),
  readHotDirectories: vi.fn(),
  saveFilesystemSnapshot: vi.fn(),
  upsertFilesystemScanState: vi.fn(),
}));

vi.mock('../../services/cloudflareMtls', () => ({
  CloudflareMtlsService: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Import under test (after mocks are in place)
// ---------------------------------------------------------------------------
import { handleSoftwareRemediationCommandResult, settleSoftwareUninstallWithoutResult } from './helpers';

// ---------------------------------------------------------------------------
// Test data factories
// ---------------------------------------------------------------------------

const DEVICE_ID = '00000000-0000-4000-8000-000000000001';
const POLICY_ID = '00000000-0000-4000-8000-000000000002';
const COMMAND_ID = '00000000-0000-4000-8000-000000000003';
const COMPLIANCE_ID = '00000000-0000-4000-8000-000000000004';
const ORG_ID = '00000000-0000-4000-8000-000000000005';

function makeCommand(overrides: Record<string, unknown> = {}) {
  return {
    id: COMMAND_ID,
    deviceId: DEVICE_ID,
    type: 'software_uninstall',
    payload: { policyId: POLICY_ID, name: 'BadApp', version: '1.0.0' },
    status: 'completed',
    createdBy: null,
    createdAt: new Date(),
    executedAt: new Date(),
    completedAt: new Date(),
    result: null,
    ...overrides,
  } as any;
}

function makeResult(
  overrides: Partial<z.infer<typeof commandResultSchema>> = {},
): z.infer<typeof commandResultSchema> {
  return {
    status: 'completed',
    durationMs: 1234,
    ...overrides,
  };
}

const mockPolicy = { id: POLICY_ID, orgId: ORG_ID, name: 'No BadApp' };
const mockCompliance = { id: COMPLIANCE_ID, remediationErrors: null };

// ---------------------------------------------------------------------------
// Helpers for resetting the mock chains between tests
// ---------------------------------------------------------------------------

function resetDbMocks() {
  mockLimit.mockReset();
  mockWhere.mockReset().mockReturnValue({ limit: mockLimit });

  const fromMock = vi.fn().mockReturnValue({ where: mockWhere });
  dbMock.select.mockReset().mockReturnValue({ from: fromMock });

  mockSetWhere.mockReset().mockResolvedValue(undefined);
  mockSet.mockReset().mockReturnValue({ where: mockSetWhere });
  dbMock.update.mockReset().mockReturnValue({ set: mockSet });

  dbMock.insert.mockReset().mockReturnValue({
    values: vi.fn().mockResolvedValue(undefined),
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('handleSoftwareRemediationCommandResult', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDbMocks();
  });

  // -----------------------------------------------------------------------
  // Early-return scenarios
  // -----------------------------------------------------------------------

  it('returns early for non-software_uninstall commands', async () => {
    await handleSoftwareRemediationCommandResult(
      makeCommand({ type: 'run_script' }),
      makeResult(),
    );

    expect(dbMock.select).not.toHaveBeenCalled();
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(mockScheduleSoftwareComplianceCheck).not.toHaveBeenCalled();
  });

  it('returns early, without a warning, when policyId is missing from payload (a device-tab or removal-run uninstall)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await handleSoftwareRemediationCommandResult(
        makeCommand({ payload: { name: 'SomeApp', source: 'device_software_tab' } }),
        makeResult(),
      );
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }

    expect(dbMock.select).not.toHaveBeenCalled();
  });

  // #8959 W3b (C4): a removal-run uninstall settles its run target first.
  it('a removal-run result settles its target and reads no compliance row', async () => {
    const RUN_ID = '00000000-0000-4000-8000-0000000000aa';
    await handleSoftwareRemediationCommandResult(
      makeCommand({ payload: { name: 'BadApp', version: '1.0.0', source: 'software_inventory', removalRunId: RUN_ID } }),
      makeResult(),
    );

    expect(mockSettleRemovalTarget).toHaveBeenCalledWith(dbMock, { runId: RUN_ID, deviceId: DEVICE_ID });
    expect(dbMock.select).not.toHaveBeenCalled();
  });

  it('a payload with removalRunId and policyId also updates the compliance row', async () => {
    const RUN_ID = '00000000-0000-4000-8000-0000000000aa';
    mockLimit.mockResolvedValueOnce([mockPolicy]).mockResolvedValueOnce([mockCompliance]);

    await handleSoftwareRemediationCommandResult(
      makeCommand({ payload: { name: 'BadApp', version: '1.0.0', source: 'software_inventory', removalRunId: RUN_ID, policyId: POLICY_ID } }),
      makeResult(),
    );

    expect(mockSettleRemovalTarget).toHaveBeenCalledWith(dbMock, { runId: RUN_ID, deviceId: DEVICE_ID });
    expect(mockSet).toHaveBeenCalledWith(expect.objectContaining({ remediationStatus: 'completed' }));
  });

  it('a failing target settle is reported and does not stop the compliance update', async () => {
    const RUN_ID = '00000000-0000-4000-8000-0000000000aa';
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockSettleRemovalTarget.mockRejectedValueOnce(new Error('boom'));
    mockLimit.mockResolvedValueOnce([mockPolicy]).mockResolvedValueOnce([mockCompliance]);
    try {
      await handleSoftwareRemediationCommandResult(
        makeCommand({ payload: { name: 'BadApp', removalRunId: RUN_ID, policyId: POLICY_ID } }),
        makeResult(),
      );
    } finally {
      error.mockRestore();
    }

    expect(mockCaptureException).toHaveBeenCalled();
    expect(mockSet).toHaveBeenCalledWith(expect.objectContaining({ remediationStatus: 'completed' }));
  });

  it('returns early when policyId is not a valid UUID', async () => {
    await handleSoftwareRemediationCommandResult(
      makeCommand({ payload: { policyId: 'not-a-uuid', name: 'SomeApp' } }),
      makeResult(),
    );

    expect(dbMock.select).not.toHaveBeenCalled();
  });

  it('returns early when payload is null', async () => {
    await handleSoftwareRemediationCommandResult(
      makeCommand({ payload: null }),
      makeResult(),
    );

    expect(dbMock.select).not.toHaveBeenCalled();
  });

  it('returns early when policy is not found in DB', async () => {
    mockLimit.mockResolvedValueOnce([]); // policy lookup returns nothing

    await handleSoftwareRemediationCommandResult(
      makeCommand(),
      makeResult(),
    );

    expect(dbMock.update).not.toHaveBeenCalled();
    expect(mockScheduleSoftwareComplianceCheck).not.toHaveBeenCalled();
  });

  it('returns early when compliance record is not found in DB', async () => {
    mockLimit
      .mockResolvedValueOnce([mockPolicy])    // policy found
      .mockResolvedValueOnce([]);              // compliance not found

    await handleSoftwareRemediationCommandResult(
      makeCommand(),
      makeResult(),
    );

    expect(dbMock.update).not.toHaveBeenCalled();
    expect(mockScheduleSoftwareComplianceCheck).not.toHaveBeenCalled();
  });

  // -----------------------------------------------------------------------
  // Success path (status: 'completed')
  // -----------------------------------------------------------------------

  it('marks remediation as completed on success', async () => {
    mockLimit
      .mockResolvedValueOnce([mockPolicy])
      .mockResolvedValueOnce([mockCompliance]);

    await handleSoftwareRemediationCommandResult(
      makeCommand(),
      makeResult({ status: 'completed' }),
    );

    expect(dbMock.update).toHaveBeenCalled();

    const setCalls = mockSet.mock.calls;
    expect(setCalls.length).toBe(1);
    expect(setCalls[0]![0]).toMatchObject({
      remediationStatus: 'completed',
      remediationErrors: null,
    });
    expect(setCalls[0]![0].lastRemediationAttempt).toBeInstanceOf(Date);
  });

  it('schedules a verification compliance check on success', async () => {
    mockLimit
      .mockResolvedValueOnce([mockPolicy])
      .mockResolvedValueOnce([mockCompliance]);

    await handleSoftwareRemediationCommandResult(
      makeCommand(),
      makeResult({ status: 'completed' }),
    );

    expect(mockScheduleSoftwareComplianceCheck).toHaveBeenCalledWith(
      POLICY_ID,
      [DEVICE_ID],
    );
  });

  it('records audit entry with action software_uninstalled on success', async () => {
    mockLimit
      .mockResolvedValueOnce([mockPolicy])
      .mockResolvedValueOnce([mockCompliance]);

    await handleSoftwareRemediationCommandResult(
      makeCommand(),
      makeResult({ status: 'completed' }),
    );

    expect(mockRecordSoftwarePolicyAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: ORG_ID,
        policyId: POLICY_ID,
        deviceId: DEVICE_ID,
        action: 'software_uninstalled',
        actor: 'system',
        details: expect.objectContaining({
          commandId: COMMAND_ID,
          softwareName: 'BadApp',
          softwareVersion: '1.0.0',
        }),
      }),
    );
  });

  it('records remediation decision metric on success', async () => {
    mockLimit
      .mockResolvedValueOnce([mockPolicy])
      .mockResolvedValueOnce([mockCompliance]);

    await handleSoftwareRemediationCommandResult(
      makeCommand(),
      makeResult({ status: 'completed' }),
    );

    expect(mockRecordSoftwareRemediationDecision).toHaveBeenCalledWith(
      'command_result_completed',
    );
  });

  // -----------------------------------------------------------------------
  // Failure path (status: 'failed')
  // -----------------------------------------------------------------------

  it('marks remediation as failed on failure', async () => {
    mockLimit
      .mockResolvedValueOnce([mockPolicy])
      .mockResolvedValueOnce([{ ...mockCompliance, remediationErrors: [] }]);

    await handleSoftwareRemediationCommandResult(
      makeCommand(),
      makeResult({ status: 'failed', error: 'Access denied', exitCode: 1 }),
    );

    expect(dbMock.update).toHaveBeenCalled();

    const setCalls = mockSet.mock.calls;
    expect(setCalls.length).toBe(1);
    expect(setCalls[0]![0].remediationStatus).toBe('failed');
    expect(setCalls[0]![0].lastRemediationAttempt).toBeInstanceOf(Date);

    // The error entry should be appended
    const errors = setCalls[0]![0].remediationErrors;
    expect(Array.isArray(errors)).toBe(true);
    expect(errors.length).toBe(1);
    expect(errors[0]!).toMatchObject({
      commandId: COMMAND_ID,
      softwareName: 'BadApp',
      message: 'Access denied',
      status: 'failed',
      exitCode: 1,
    });
  });

  // #14640 W1: a late failed result (of a command the reaper had timed out)
  // must not undo a give-up; the error is still recorded.
  it('keeps a gave_up row gave_up on a late failed result, appending the error', async () => {
    mockLimit
      .mockResolvedValueOnce([mockPolicy])
      .mockResolvedValueOnce([{ ...mockCompliance, remediationStatus: 'gave_up' }]);

    await handleSoftwareRemediationCommandResult(
      makeCommand(),
      makeResult({ status: 'failed', error: 'late failure' }),
    );

    const written = mockSet.mock.calls[0]![0];
    expect(written.remediationStatus).toBe('gave_up');
    expect(written.remediationErrors).toEqual([expect.objectContaining({ message: 'late failure' })]);
  });

  it('does NOT schedule a compliance check on failure', async () => {
    mockLimit
      .mockResolvedValueOnce([mockPolicy])
      .mockResolvedValueOnce([mockCompliance]);

    await handleSoftwareRemediationCommandResult(
      makeCommand(),
      makeResult({ status: 'failed', error: 'oops' }),
    );

    expect(mockScheduleSoftwareComplianceCheck).not.toHaveBeenCalled();
  });

  it('records audit entry with action remediation_command_failed on failure', async () => {
    mockLimit
      .mockResolvedValueOnce([mockPolicy])
      .mockResolvedValueOnce([mockCompliance]);

    await handleSoftwareRemediationCommandResult(
      makeCommand(),
      makeResult({ status: 'failed', error: 'Access denied', exitCode: 1 }),
    );

    expect(mockRecordSoftwarePolicyAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: ORG_ID,
        policyId: POLICY_ID,
        deviceId: DEVICE_ID,
        action: 'remediation_command_failed',
        actor: 'system',
        details: expect.objectContaining({
          commandId: COMMAND_ID,
          softwareName: 'BadApp',
          commandStatus: 'failed',
          exitCode: 1,
          error: 'Access denied',
        }),
      }),
    );
  });

  it('records remediation decision metric on failure', async () => {
    mockLimit
      .mockResolvedValueOnce([mockPolicy])
      .mockResolvedValueOnce([mockCompliance]);

    await handleSoftwareRemediationCommandResult(
      makeCommand(),
      makeResult({ status: 'failed', error: 'err' }),
    );

    expect(mockRecordSoftwareRemediationDecision).toHaveBeenCalledWith(
      'command_result_failed',
    );
  });

  it('uses stderr when error is absent on failure', async () => {
    mockLimit
      .mockResolvedValueOnce([mockPolicy])
      .mockResolvedValueOnce([{ ...mockCompliance, remediationErrors: [] }]);

    await handleSoftwareRemediationCommandResult(
      makeCommand(),
      makeResult({ status: 'failed', stderr: 'stderr message' }),
    );

    const setCalls = mockSet.mock.calls;
    const errors = setCalls[0]![0].remediationErrors;
    expect(errors[0]!.message).toBe('stderr message');
  });

  it('falls back to default message when neither error nor stderr is present', async () => {
    mockLimit
      .mockResolvedValueOnce([mockPolicy])
      .mockResolvedValueOnce([{ ...mockCompliance, remediationErrors: [] }]);

    await handleSoftwareRemediationCommandResult(
      makeCommand(),
      makeResult({ status: 'failed' }),
    );

    const setCalls = mockSet.mock.calls;
    const errors = setCalls[0]![0].remediationErrors;
    expect(errors[0]!.message).toBe('Uninstall command failed');
  });

  it('appends to existing remediation errors', async () => {
    const existingError = {
      commandId: 'old-cmd',
      softwareName: 'BadApp',
      message: 'Previous failure',
      status: 'failed',
      exitCode: 2,
      failedAt: '2026-02-19T00:00:00Z',
    };

    mockLimit
      .mockResolvedValueOnce([mockPolicy])
      .mockResolvedValueOnce([{
        ...mockCompliance,
        remediationErrors: [existingError],
      }]);

    await handleSoftwareRemediationCommandResult(
      makeCommand(),
      makeResult({ status: 'failed', error: 'New failure' }),
    );

    const setCalls = mockSet.mock.calls;
    const errors = setCalls[0]![0].remediationErrors;
    expect(errors.length).toBe(2);
    expect(errors[0]!).toEqual(existingError);
    expect(errors[1]!.message).toBe('New failure');
  });

  // -----------------------------------------------------------------------
  // Timeout path (treated as non-completed)
  // -----------------------------------------------------------------------

  it('treats timeout status the same as failure', async () => {
    mockLimit
      .mockResolvedValueOnce([mockPolicy])
      .mockResolvedValueOnce([{ ...mockCompliance, remediationErrors: [] }]);

    await handleSoftwareRemediationCommandResult(
      makeCommand(),
      makeResult({ status: 'timeout' }),
    );

    const setCalls = mockSet.mock.calls;
    expect(setCalls[0]![0].remediationStatus).toBe('failed');
    expect(mockScheduleSoftwareComplianceCheck).not.toHaveBeenCalled();
    expect(mockRecordSoftwareRemediationDecision).toHaveBeenCalledWith(
      'command_result_failed',
    );
  });

  // -----------------------------------------------------------------------
  // Edge: softwareName defaults to 'unknown' when missing
  // -----------------------------------------------------------------------

  it('uses "unknown" as softwareName when payload.name is missing', async () => {
    mockLimit
      .mockResolvedValueOnce([mockPolicy])
      .mockResolvedValueOnce([mockCompliance]);

    await handleSoftwareRemediationCommandResult(
      makeCommand({ payload: { policyId: POLICY_ID } }),
      makeResult({ status: 'completed' }),
    );

    expect(mockRecordSoftwarePolicyAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        details: expect.objectContaining({
          softwareName: 'unknown',
        }),
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// #14640 W1: a policy uninstall that ends without a result (cancelled before
// delivery, expired undelivered, or timed out) settles its compliance row.
// ---------------------------------------------------------------------------

describe('settleSoftwareUninstallWithoutResult', () => {
  const POLICY_PAYLOAD = {
    name: 'BadApp',
    version: '1.0.0',
    policyId: POLICY_ID,
    complianceStatusId: COMPLIANCE_ID,
    source: 'software_policy',
  };

  /** An executor (the caller's transaction) whose row read and update are observable. */
  function txWith(row: Record<string, unknown> | undefined, updated: unknown[] = [{ id: COMPLIANCE_ID }]) {
    const set = vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn(async () => updated) })) }));
    const readChain: any = {
      from: () => readChain,
      where: () => readChain,
      limit: () => readChain,
      for: () => Promise.resolve(row ? [row] : []),
    };
    return {
      tx: { select: vi.fn(() => readChain), update: vi.fn(() => ({ set })) },
      set,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    resetDbMocks();
  });

  it.each(['pending', 'in_progress', 'failed'])('sets a %s row failed and appends the reason to remediation_errors', async (status) => {
    const earlier = { message: 'earlier failure' };
    const { tx, set } = txWith({ id: COMPLIANCE_ID, remediationStatus: status, remediationErrors: [earlier] });

    const settled = await settleSoftwareUninstallWithoutResult(tx as never, {
      commandId: COMMAND_ID,
      payload: POLICY_PAYLOAD,
      status: 'expired',
      message: 'Expired before the device checked in',
    });

    expect(settled).toBe(true);
    expect(set).toHaveBeenCalledTimes(1);
    const written = (set.mock.calls[0] as unknown as [Record<string, any>])[0];
    expect(written.remediationStatus).toBe('failed');
    expect(written.remediationErrors).toEqual([
      earlier,
      expect.objectContaining({
        commandId: COMMAND_ID,
        softwareName: 'BadApp',
        softwareVersion: '1.0.0',
        message: 'Expired before the device checked in',
        status: 'expired',
      }),
    ]);
    // The cooldown runs from the dispatch: the attempt stamp is not rewritten.
    expect(written).not.toHaveProperty('lastRemediationAttempt');
    // Never the ambient db: the caller's transaction carries the write.
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(mockRecordSoftwareRemediationDecision).toHaveBeenCalledWith('command_settled_without_result');
  });

  it('keeps the last 25 errors, as the result handler does', async () => {
    const existing = Array.from({ length: 25 }, (_, index) => ({ message: `e${index}` }));
    const { tx, set } = txWith({ id: COMPLIANCE_ID, remediationStatus: 'pending', remediationErrors: existing });

    await settleSoftwareUninstallWithoutResult(tx as never, {
      commandId: COMMAND_ID, payload: POLICY_PAYLOAD, status: 'expired', message: 'Expired before the device checked in',
    });

    const written = (set.mock.calls[0] as unknown as [Record<string, any>])[0];
    expect(written.remediationErrors).toHaveLength(25);
    expect(written.remediationErrors[0]).toEqual({ message: 'e1' });
    expect(written.remediationErrors[24].message).toBe('Expired before the device checked in');
  });

  // #14794: a cancel is not a failure (the row read, then the in-flight read).
  describe('a cancelled command', () => {
    function cancelTx(row: Record<string, unknown>, inFlight: unknown[] = []) {
      const set = vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn(async () => [{ id: COMPLIANCE_ID }]) })) }));
      const rowChain: any = { from: () => rowChain, where: () => rowChain, limit: () => rowChain, for: async () => [row] };
      const flightChain: any = { from: () => flightChain, where: () => flightChain, limit: async () => inFlight };
      const select = vi.fn().mockReturnValueOnce(rowChain).mockReturnValueOnce(flightChain);
      return { tx: { select, update: vi.fn(() => ({ set })) }, set };
    }
    const ROW = { id: COMPLIANCE_ID, deviceId: DEVICE_ID, remediationErrors: null };

    it.each(['pending', 'in_progress'])('moves a %s row back to none and gives the attempt back', async (status) => {
      const { tx, set } = cancelTx({ ...ROW, remediationStatus: status });

      const settled = await settleSoftwareUninstallWithoutResult(tx as never, {
        commandId: COMMAND_ID, payload: POLICY_PAYLOAD, status: 'cancelled', message: 'Cancelled before the device received it',
      });

      expect(settled).toBe(true);
      const written = (set.mock.calls[0] as unknown as [Record<string, any>])[0];
      expect(written.remediationStatus).toBe('none');
      expect(written).toHaveProperty('uninstallRemediationAttempts');
      expect(written).not.toHaveProperty('remediationErrors');
      expect(written).not.toHaveProperty('lastRemediationAttempt');
      expect(mockRecordSoftwareRemediationDecision).toHaveBeenCalledWith('command_cancelled');
    });

    it('leaves the row waiting while another of its uninstalls is still in flight', async () => {
      const { tx, set } = cancelTx({ ...ROW, remediationStatus: 'pending' }, [{ id: 'other-command' }]);

      const settled = await settleSoftwareUninstallWithoutResult(tx as never, {
        commandId: COMMAND_ID, payload: POLICY_PAYLOAD, status: 'cancelled', message: 'Cancelled',
      });

      expect(settled).toBe(false);
      expect(set).not.toHaveBeenCalled();
    });
  });

  it.each(['completed', 'none', 'gave_up'])('leaves a %s row alone', async (status) => {
    const { tx, set } = txWith({ id: COMPLIANCE_ID, remediationStatus: status, remediationErrors: null });

    const settled = await settleSoftwareUninstallWithoutResult(tx as never, {
      commandId: COMMAND_ID, payload: POLICY_PAYLOAD, status: 'timeout', message: 'Timed out',
    });

    expect(settled).toBe(false);
    expect(set).not.toHaveBeenCalled();
  });

  it.each([
    ['no policyId (a removal run or the device tab)', { name: 'BadApp', source: 'device_software_tab' }],
    ['no complianceStatusId', { name: 'BadApp', policyId: POLICY_ID }],
    ['a policyId that is not a uuid', { ...POLICY_PAYLOAD, policyId: 'not-a-uuid' }],
    ['no payload', null],
  ])('ignores a command with %s', async (_label, payload) => {
    const { tx } = txWith({ id: COMPLIANCE_ID, remediationStatus: 'pending', remediationErrors: null });

    const settled = await settleSoftwareUninstallWithoutResult(tx as never, {
      commandId: COMMAND_ID, payload: payload as never, status: 'cancelled', message: 'Cancelled',
    });

    expect(settled).toBe(false);
    expect(tx.select).not.toHaveBeenCalled();
    expect(tx.update).not.toHaveBeenCalled();
  });

  it('warns when a policy uninstall names no compliance row', async () => {
    const { tx } = txWith({ id: COMPLIANCE_ID, remediationStatus: 'pending', remediationErrors: null });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const settled = await settleSoftwareUninstallWithoutResult(tx as never, {
        commandId: COMMAND_ID, payload: { name: 'BadApp', policyId: POLICY_ID }, status: 'expired', message: 'Expired',
      });
      expect(settled).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('no valid complianceStatusId'));
    } finally {
      warn.mockRestore();
    }
  });

  it('returns false when the row is gone', async () => {
    const { tx, set } = txWith(undefined);
    const settled = await settleSoftwareUninstallWithoutResult(tx as never, {
      commandId: COMMAND_ID, payload: POLICY_PAYLOAD, status: 'cancelled', message: 'Cancelled',
    });
    expect(settled).toBe(false);
    expect(set).not.toHaveBeenCalled();
  });
});
