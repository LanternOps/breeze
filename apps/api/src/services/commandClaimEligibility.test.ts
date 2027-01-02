import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

const {
  assertAllowedMock,
  gateFactoryMock,
  requesterActiveMock,
  updateMock,
  setMock,
  whereMock,
  returningMock,
  propagateMock,
  propagateNarrowedMock,
  captureExceptionMock,
} = vi.hoisted(() => ({
  assertAllowedMock: vi.fn(),
  gateFactoryMock: vi.fn(),
  requesterActiveMock: vi.fn(),
  updateMock: vi.fn(),
  setMock: vi.fn(),
  whereMock: vi.fn(),
  returningMock: vi.fn(),
  propagateMock: vi.fn(),
  propagateNarrowedMock: vi.fn(),
  captureExceptionMock: vi.fn(),
}));

vi.mock('./partnerTrust.commands', () => ({
  assertDeviceExecuteAllowed: (...a: unknown[]) => assertAllowedMock(...(a as [])),
  createDeviceExecuteBatchGate: (...a: unknown[]) => gateFactoryMock(...(a as [])),
  TrustDeniedError: class TrustDeniedError extends Error {
    capability = 'device_execute' as const;
    constructor(
      public code: string,
      public reason: string,
      public deviceId: string,
      public commandType: string,
    ) {
      super(`Partner trust ${code}`);
      this.name = 'TrustDeniedError';
    }
  },
}));
// The claim-time hold runs on its savepoint through `runOnDbTransaction`, which
// asserts a held context. These unit tests hold none, so it runs `fn` and
// records the handle it was given; the real binding is proven on Postgres in
// `__tests__/integration/commandClaimHoldFault.integration.test.ts`.
const { runOnDbTransactionMock } = vi.hoisted(() => ({
  runOnDbTransactionMock: vi.fn(async (_sp: unknown, fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db')>()),
  runOnDbTransaction: (sp: unknown, fn: () => Promise<unknown>) => runOnDbTransactionMock(sp, fn),
}));

vi.mock('../db/schema', () => ({
  drExecutions: { id: 'dre.id', executionType: 'dre.executionType' },
  deviceCommands: {
    id: 'dc.id',
    type: 'dc.type',
    deviceId: 'dc.deviceId',
    targetRole: 'dc.targetRole',
    createdBy: 'dc.createdBy',
    createdAt: 'dc.createdAt',
    deliverBy: 'dc.deliverBy',
    status: 'dc.status',
    completedAt: 'dc.completedAt',
    result: 'dc.result',
    payload: 'dc.payload',
  },
}));
vi.mock('./sensitiveCommandPayload', () => ({ terminalPayloadErasureSet: () => ({ payload: null }) }));
vi.mock('./sentry', () => ({ captureException: (...a: unknown[]) => captureExceptionMock(...(a as [])) }));
// #5128 review round 2 — the claim-time cancel must terminalise the OWNING
// record (script_executions / deployment_results) inside the SAME transaction.
// Mocked at the seam so this suite can assert exactly which rows reach it.
vi.mock('./commandCancelPropagation', () => ({
  propagateCancelledDeviceCommands: (...a: unknown[]) => propagateMock(...(a as [])),
  propagateNarrowedDeviceCommand: (...a: unknown[]) => propagateNarrowedMock(...(a as [])),
}));
// #12169 — the minimum-OS read is its own unit (agentOsFloorCommands.test.ts);
// here only its verdict is a seam. Which types it covers stays real.
const { osFloorRefusalMock } = vi.hoisted(() => ({ osFloorRefusalMock: vi.fn() }));
vi.mock('./agentOsFloorCommands', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./agentOsFloorCommands')>()),
  agentOsFloorRefusal: (...a: unknown[]) => osFloorRefusalMock(...(a as [])),
}));
// The isolation upgrade floor (its own suite) reads tables this file does not
// mock; the update_agent cases below are about the OS floor only.
vi.mock('./networkIsolation/upgradeFloor', () => ({ isolationUpgradeFloorRefusal: async () => null }));
// A caller verification's own state is read in callerVerification/commandEligibility.ts
// (proven on Postgres in callerVerificationWorkstation.integration.test.ts).
const { withLiveVerificationMock } = vi.hoisted(() => ({ withLiveVerificationMock: vi.fn() }));
vi.mock('./callerVerification/commandEligibility', () => ({
  commandsWithLiveVerification: (...a: unknown[]) => withLiveVerificationMock(...(a as [])),
}));
// #13202 — these cases set their own BitLocker-suspend minimum, so they do not
// move with the shipped one.
const bitlockerMin = vi.hoisted(() => ({ value: '0.140.0' as string | null }));
vi.mock('@breeze/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared')>();
  return {
    ...actual,
    agentSupportsBitLockerSuspend: (v: string | null | undefined) => actual.agentVersionAtLeast(v, bitlockerMin.value),
  };
});

import {
  POWER_STATE_BARRIER_TYPES,
  REVALIDATION_REQUIRED_TYPES,
  TEARDOWN_CLAIM_EXEMPT_TYPES,
  commandRevalidations,
  partitionClaimable,
  prepareCommandRevalidations,
  registerCommandRevalidation,
  registerTypeHold,
  typeHolds,
  __resetCommandRevalidationsForTests,
  __resetEligibilityFaultThrottleForTests,
  __resetTypeHoldsForTests,
} from './commandClaimEligibility';

const ORG = '22222222-2222-4222-8222-222222222222';
const OTHER_ORG = '33333333-3333-4333-8333-333333333333';
const USER = '44444444-4444-4444-8444-444444444444';
const OTHER_USER = '55555555-5555-4555-8555-555555555555';
const device = {
  id: 'd1', orgId: ORG, status: 'online', orgType: 'customer', installIncarnation: 1,
  osType: 'windows', agentVersion: '0.140.0',
};

type Row = Parameters<typeof partitionClaimable>[2][number];
const row = (over: Partial<Row> = {}): Row => ({
  id: 'c1',
  type: 'refresh_inventory',
  deviceIncarnation: 1,
  createdBy: null,
  submittedOrgId: ORG,
  deliverBy: null,
  payload: null,
  bitlockerSuspend: false,
  authorizationSubject: null,
  ...over,
});

/**
 * The cancel UPDATE now ends in `.returning({ id })` — only a row the CAS
 * actually flipped may be propagated. `returningMock` therefore decides, per
 * call, whether that row "won"; the default says every cancel won.
 */
function tx() {
  returningMock.mockResolvedValue([{ id: 'flipped' }]);
  whereMock.mockReturnValue({ returning: (...a: unknown[]) => returningMock(...(a as [])) });
  setMock.mockReturnValue({ where: (...a: unknown[]) => whereMock(...(a as [])) });
  updateMock.mockReturnValue({ set: (...a: unknown[]) => setMock(...(a as [])) });
  return {
    update: (...a: unknown[]) => updateMock(...(a as [])),
    // The requester gate runs one SQL function call inside a savepoint.
    transaction: async (fn: (sp: unknown) => Promise<unknown>) =>
      fn({ execute: async (q: unknown) => requesterActiveMock(q) }),
  } as never;
}

describe('partitionClaimable (#5128 W1 §G)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    assertAllowedMock.mockResolvedValue(undefined);
    // The per-row verdict is still driven by `assertAllowedMock` so the cases
    // below read the same; the batch gate's own logic is covered by
    // partnerTrust.claimBatch.test.ts.
    gateFactoryMock.mockImplementation(
      (deviceId: string) => (type: string, createdBy?: string | null) => assertAllowedMock(deviceId, type, createdBy),
    );
    requesterActiveMock.mockResolvedValue([{ active: true }]);
    __resetTypeHoldsForTests();
    __resetEligibilityFaultThrottleForTests();
    // Power-state and containment rows carry a registered requester re-check in
    // production (deviceActionCommandRevalidation.ts); these cases are about the
    // barrier and the other gates, so it passes here.
    __resetCommandRevalidationsForTests();
    for (const type of ['reboot', 'shutdown', 'reboot_safe_mode', 'force_reboot', 'execute_containment', 'software_install']) {
      registerCommandRevalidation(type, async () => null);
    }
  });

  it('#12169: a queued update_agent / update_watchdog above the Mac\'s minimum OS is cancelled at delivery', async () => {
    osFloorRefusalMock.mockImplementation(async (_reader: unknown, r: { type: string }) =>
      r.type === 'update_watchdog' ? 'os_version_unknown' : 'os_below_minimum');
    const r = await partitionClaimable(tx(), device, [
      row({ id: 'agent', type: 'update_agent', payload: { version: '9.0.0' } }),
      row({ id: 'watchdog', type: 'update_watchdog', payload: { version: '9.0.0' } }),
      row({ id: 'other' }),
    ]);
    expect(r.cancelled).toEqual([
      { id: 'agent', reason: 'os_below_minimum' },
      { id: 'watchdog', reason: 'os_version_unknown' },
    ]);
    expect(r.claimable.map((x) => x.id)).toEqual(['other']);
    // Only the gated types reach the read.
    expect(osFloorRefusalMock.mock.calls.map((c) => (c[1] as { type: string }).type)).toEqual([
      'update_agent', 'update_watchdog',
    ]);
  });

  it('#12169: a queued update_agent the Mac can run is delivered', async () => {
    osFloorRefusalMock.mockResolvedValue(null);
    const r = await partitionClaimable(tx(), device, [row({ type: 'update_agent', payload: { version: '9.0.0' } })]);
    expect(r.claimable.map((x) => x.id)).toEqual(['c1']);
    expect(r.cancelled).toEqual([]);
  });

  describe('restore commands of a DR rehearsal', () => {
    const RUN = '66666666-6666-4666-8666-666666666666';
    /** What the run's own row says; null = no row; an Error = the read fails. */
    const claim = async (type: string, payload: Record<string, unknown>, run: string | null | Error) => {
      const reads = vi.fn();
      const savepoints = vi.fn();
      const limit = async () => {
        if (run instanceof Error) throw run;
        return run ? [{ executionType: run, createdAt: new Date() }] : [];
      };
      const handle = {
        ...(tx() as Record<string, unknown>),
        transaction: async (fn: (sp: unknown) => Promise<unknown>) => {
          savepoints();
          return fn({
            execute: async (q: unknown) => requesterActiveMock(q),
            select: () => { reads(); return { from: () => ({ where: () => ({ limit }) }) }; },
          });
        },
      } as never;
      return { ...(await partitionClaimable(handle, device, [row({ type, payload })])), reads, savepoints };
    };
    const WITHOUT_FORM = ['vm_restore_from_backup', 'vm_instant_boot', 'hyperv_restore', 'mssql_restore', 'bmr_recover'];

    it.each(WITHOUT_FORM.flatMap((type) => ['rehearsal', 'failover', 'x', undefined].map((said) => [type, said] as const)))(
      '%s: refused when the row says rehearsal and the payload says %s', async (type, executionType) => {
        const r = await claim(type, { drExecutionId: RUN, executionType }, 'rehearsal');
        expect(r.cancelled).toEqual([{ id: 'c1', reason: 'rehearsal_not_supported' }]);
        expect(r.claimable).toEqual([]);
      },
    );

    it.each(WITHOUT_FORM.flatMap((type) => ['failover', 'failback'].flatMap((run) =>
      [run, 'rehearsal', undefined].map((said) => [type, run, said] as const))))(
      '%s: delivered when the row says %s and the payload says %s', async (type, run, executionType) => {
        const r = await claim(type, { drExecutionId: RUN, executionType }, run);
        expect(r.claimable.map((x) => x.id)).toEqual(['c1']);
        expect(r.cancelled).toEqual([]);
      },
    );

    it.each([[RUN], ['not-an-id'], [undefined]])('without a readable row the payload decides (drExecutionId %s)', async (drExecutionId) => {
      for (const type of WITHOUT_FORM) {
        const refused = await claim(type, { drExecutionId, executionType: 'rehearsal' }, null);
        expect(refused.cancelled).toEqual([{ id: 'c1', reason: 'rehearsal_not_supported' }]);
        for (const executionType of ['failover', 'failback', 'x', undefined]) {
          const delivered = await claim(type, { drExecutionId, executionType }, null);
          expect(delivered.claimable.map((x) => x.id)).toEqual(['c1']);
          expect(delivered.cancelled).toEqual([]);
        }
      }
    });

    it.each(['rehearsal', 'failover'])('a failed read of the row holds a command that says %s for the next claim', async (executionType) => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const r = await claim('hyperv_restore', { drExecutionId: RUN, executionType }, new Error('connection lost'));
      expect(r.held).toEqual([{ id: 'c1', reason: 'eligibility_check_failed' }]);
      expect(r.claimable).toEqual([]);
      expect(r.cancelled).toEqual([]);
      errorSpy.mockRestore();
    });

    it('a rebuild, a restore outside DR and any other command are delivered without a query', async () => {
      for (const [type, payload] of [
        ['bare_metal_rebuild', { drExecutionId: RUN, executionType: 'rehearsal' }],
        ['hyperv_restore', {}],
        ['list_processes', { drExecutionId: RUN, executionType: 'rehearsal' }],
      ] as const) {
        const r = await claim(type, payload, 'rehearsal');
        expect(r.claimable.map((x) => x.id)).toEqual(['c1']);
        expect(r.reads).not.toHaveBeenCalled();
        expect(r.savepoints).not.toHaveBeenCalled();
      }
    });
  });

  // #12321 — a row carrying the BitLocker-suspend key is never handed to an
  // agent: not a row queued before the write-time fence existed, not one that
  // reached the table some other way. Checked ahead of the drain and teardown
  // exemptions, so no command type can carry it past this point.
  it('#12321: cancels every row whose payload carries suspendBitLocker, the drain and teardown types included', async () => {
    const r = await partitionClaimable(tx(), device, [
      row({ id: 'reboot', type: 'reboot', payload: { suspendBitLocker: true } }),
      row({ id: 'scheduled', type: 'schedule_reboot', payload: { delayMinutes: 15, suspendBitLocker: false } }),
      row({ id: 'uninstall', type: 'self_uninstall', payload: { suspendBitLocker: true } }),
      row({ id: 'teardown', type: 'terminal_stop', payload: { suspendBitLocker: true } }),
      row({ id: 'cased', type: 'force_reboot', payload: { SuspendBitLocker: true } }),
      row({ id: 'plain-reboot', type: 'reboot', payload: { delay: 0 } }),
    ]);
    expect(r.cancelled).toEqual([
      { id: 'reboot', reason: 'restart_suspend_not_allowed' },
      { id: 'scheduled', reason: 'restart_suspend_not_allowed' },
      { id: 'uninstall', reason: 'restart_suspend_not_allowed' },
      { id: 'teardown', reason: 'restart_suspend_not_allowed' },
      { id: 'cased', reason: 'restart_suspend_not_allowed' },
    ]);
    expect(r.claimable.map((x) => x.id)).toEqual(['plain-reboot']);
    // Cancelled inside the claim transaction, never left pending for a later claim.
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled' }));
  });

  // #13202 — the server's decision marks a restart it put the key on. Only
  // such a row reaches the agent, and only while the device is Windows and its
  // CURRENT agent can suspend.
  it('#13202: a marked restart for a supported Windows agent is claimable', async () => {
    // One at a time: the power-state barrier claims a single restart per batch.
    for (const [type, payload] of [
      ['reboot', { suspendBitLocker: true }],
      ['schedule_reboot', { delayMinutes: 15, suspendBitLocker: true }],
    ] as const) {
      const r = await partitionClaimable(tx(), device, [row({ id: type, type, payload, bitlockerSuspend: true })]);
      expect(r.cancelled).toEqual([]);
      expect(r.claimable.map((x) => x.id)).toEqual([type]);
    }
  });

  it('#13202: a marked restart for an agent downgraded since is cancelled as too old', async () => {
    const r = await partitionClaimable(tx(), { ...device, agentVersion: '0.139.2' }, [
      row({ id: 'reboot', type: 'reboot', payload: { suspendBitLocker: true }, bitlockerSuspend: true }),
    ]);
    expect(r.cancelled).toEqual([{ id: 'reboot', reason: 'restart_suspend_agent_too_old' }]);
    expect(r.claimable).toEqual([]);
  });

  it('#13202: a marked non-restart row, or a marked row for a non-Windows device, is cancelled', async () => {
    const r = await partitionClaimable(tx(), device, [
      row({ id: 'script', type: 'script', payload: { suspendBitLocker: true }, bitlockerSuspend: true }),
      row({ id: 'uninstall', type: 'self_uninstall', payload: { suspendBitLocker: true }, bitlockerSuspend: true }),
    ]);
    expect(r.cancelled).toEqual([
      { id: 'script', reason: 'restart_suspend_not_allowed' },
      { id: 'uninstall', reason: 'restart_suspend_not_allowed' },
    ]);
    const mac = await partitionClaimable(tx(), { ...device, osType: 'macos' }, [
      row({ id: 'reboot', type: 'reboot', payload: { suspendBitLocker: true }, bitlockerSuspend: true }),
    ]);
    expect(mac.cancelled).toEqual([{ id: 'reboot', reason: 'restart_suspend_not_allowed' }]);
  });

  it('#13202: a marked row without the key is an ordinary restart', async () => {
    const r = await partitionClaimable(tx(), { ...device, agentVersion: '0.1.0' }, [
      row({ id: 'reboot', type: 'reboot', payload: { delay: 0 }, bitlockerSuspend: true }),
    ]);
    expect(r.cancelled).toEqual([]);
    expect(r.claimable.map((x) => x.id)).toEqual(['reboot']);
  });

  it('#13202: a marked carrier still passes the later checks (a moved device cancels it)', async () => {
    const r = await partitionClaimable(tx(), device, [
      row({ id: 'reboot', type: 'reboot', payload: { suspendBitLocker: true }, bitlockerSuspend: true, submittedOrgId: OTHER_ORG }),
    ]);
    expect(r.cancelled).toEqual([{ id: 'reboot', reason: 'device_moved_org' }]);
  });

  it('#14375: a queued lock is delivered while the device still qualifies', async () => {
    registerCommandRevalidation('lock', async () => null);
    for (const d of [device, { ...device, osType: 'linux' }, { ...device, agentVersion: '0.134.0-rc.1' }]) {
      const r = await partitionClaimable(tx(), d, [row({ id: 'lock', type: 'lock' })]);
      expect(r.cancelled).toEqual([]);
      expect(r.claimable.map((x) => x.id)).toEqual(['lock']);
    }
  });

  it('#14375: a queued lock for an agent rolled back below the minimum is cancelled, with a readable reason', async () => {
    registerCommandRevalidation('lock', async () => null);
    const r = await partitionClaimable(tx(), { ...device, agentVersion: '0.133.9' }, [row({ id: 'lock', type: 'lock' })]);
    expect(r.claimable).toEqual([]);
    expect(r.cancelled).toEqual([{
      id: 'lock',
      reason: 'lock_no_longer_supported',
      detail: { skipReason: 'lockAgentUpgrade', osType: 'windows', agentVersion: '0.133.9', minAgentVersion: '0.134.0' },
      error: "Lock cancelled: the device's agent no longer supports Lock (agent 0.133.9; Lock needs 0.134.0 or later), so the lock was never sent.",
    }]);
    // The history sentence is written onto the row's result.
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      status: 'cancelled',
      result: expect.objectContaining({
        reason: 'lock_no_longer_supported',
        cancelledBy: 'claim_eligibility',
        error: expect.stringMatching(/^Lock cancelled: /),
      }),
    }));
  });

  it('#14375: a queued lock for a device that now reports macOS, or an unparseable agent version, is cancelled', async () => {
    registerCommandRevalidation('lock', async () => null);
    const mac = await partitionClaimable(tx(), { ...device, osType: 'macos' }, [row({ id: 'lock', type: 'lock' })]);
    expect(mac.cancelled).toMatchObject([{ id: 'lock', reason: 'lock_no_longer_supported', detail: { skipReason: 'lockMacos' } }]);
    expect(mac.cancelled[0]!.error).toBe('Lock cancelled: the device now runs macOS, where Lock is not supported, so the lock was never sent.');
    const dev = await partitionClaimable(tx(), { ...device, agentVersion: 'dev' }, [row({ id: 'lock', type: 'lock' })]);
    expect(dev.cancelled).toMatchObject([{ id: 'lock', reason: 'lock_no_longer_supported', detail: { skipReason: 'lockAgentUpgrade' } }]);
  });

  it.each(['0.133.9', '', null])('a queued threat restore for a device whose agent now reports %j is cancelled, with a readable reason', async (agentVersion) => {
    const r = await partitionClaimable(tx(), { ...device, agentVersion }, [row({ id: 'restore', type: 'security_threat_restore' })]);
    expect(r.claimable).toEqual([]);
    expect(r.cancelled).toEqual([{
      id: 'restore',
      reason: 'threat_restore_not_supported',
      detail: { agentVersion, minAgentVersion: '0.134.0' },
      error: `Restore cancelled: restoring a quarantined file needs Breeze agent 0.134.0 or later, and this device now runs ${agentVersion || 'an unknown version'}. The file stays in quarantine. Update the agent, then restore the file again.`,
    }]);
  });

  it('a queued threat restore is delivered while the agent still has the version it needs; quarantine and remove need none', async () => {
    const restore = await partitionClaimable(tx(), { ...device, agentVersion: '0.134.0' }, [row({ id: 'restore', type: 'security_threat_restore' })]);
    expect(restore.claimable.map((x) => x.id)).toEqual(['restore']);
    const others = [row({ id: 'q', type: 'security_threat_quarantine' }), row({ id: 'r', type: 'security_threat_remove' })];
    expect((await partitionClaimable(tx(), { ...device, agentVersion: '0.133.9' }, others)).claimable.map((x) => x.id)).toEqual(['q', 'r']);
  });

  it('#14375: the lock check leaves other types alone, old agent or not', async () => {
    const r = await partitionClaimable(tx(), { ...device, osType: 'macos', agentVersion: '0.1.0' }, [row({ id: 'inv' })]);
    expect(r.cancelled).toEqual([]);
    expect(r.claimable.map((x) => x.id)).toEqual(['inv']);
  });

  it('passes an ordinary row through and writes nothing', async () => {
    const r = await partitionClaimable(tx(), device, [row()]);
    expect(r.claimable.map((x) => x.id)).toEqual(['c1']);
    expect(r.cancelled).toEqual([]);
    expect(r.held).toEqual([]);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('#8318: cancels every row stamped for an earlier install incarnation, the uninstall drain and teardowns included', async () => {
    const reattached = { ...device, installIncarnation: 2 };
    const r = await partitionClaimable(tx(), reattached, [
      row({ id: 'old', deviceIncarnation: 1 }),
      row({ id: 'old-uninstall', type: 'self_uninstall', deviceIncarnation: 1 }),
      row({ id: 'old-teardown', type: 'terminal_stop', deviceIncarnation: 1 }),
      row({ id: 'legacy', deviceIncarnation: null }),
      row({ id: 'current', deviceIncarnation: 2 }),
    ]);
    expect(r.cancelled).toEqual([
      { id: 'old', reason: 'superseded_by_reattach' },
      { id: 'old-uninstall', reason: 'superseded_by_reattach' },
      { id: 'old-teardown', reason: 'superseded_by_reattach' },
      { id: 'legacy', reason: 'superseded_by_reattach' },
    ]);
    expect(r.claimable.map((x) => x.id)).toEqual(['current']);
  });

  it('#8318: a NULL stamp is incarnation 1, so a never-reattached device keeps today\'s behaviour', async () => {
    const r = await partitionClaimable(tx(), device, [row({ deviceIncarnation: null })]);
    expect(r.claimable.map((x) => x.id)).toEqual(['c1']);
    expect(r.cancelled).toEqual([]);
  });

  it('cancels when the device moved org since enqueue', async () => {
    const r = await partitionClaimable(tx(), device, [row({ submittedOrgId: OTHER_ORG })]);
    expect(r.cancelled).toEqual([{ id: 'c1', reason: 'device_moved_org' }]);
    expect(r.claimable).toEqual([]);
    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(setMock.mock.calls[0]![0]).toMatchObject({
      status: 'cancelled',
      result: expect.objectContaining({ status: 'cancelled', reason: 'device_moved_org' }),
    });
  });

  it('legacy rows with NULL submitted_org_id are not cancelled for org drift', async () => {
    const r = await partitionClaimable(tx(), device, [row({ submittedOrgId: null })]);
    expect(r.claimable).toHaveLength(1);
    expect(r.cancelled).toEqual([]);
  });

  it('cancels on device lifecycle (quarantined) except self_uninstall', async () => {
    const r = await partitionClaimable(tx(), { ...device, status: 'quarantined' }, [
      row(),
      row({ id: 'c2', type: 'self_uninstall' }),
    ]);
    expect(r.cancelled).toEqual([{ id: 'c1', reason: 'device_lifecycle' }]);
    expect(r.claimable.map((x) => x.id)).toEqual(['c2']);
  });

  it('cancels on device lifecycle (decommissioned) except self_uninstall', async () => {
    const r = await partitionClaimable(tx(), { ...device, status: 'decommissioned' }, [
      row(),
      row({ id: 'c2', type: 'self_uninstall' }),
    ]);
    expect(r.cancelled).toEqual([{ id: 'c1', reason: 'device_lifecycle' }]);
    expect(r.claimable.map((x) => x.id)).toEqual(['c2']);
  });

  it('a device parked in a holding org has every non-removal row cancelled', async () => {
    const r = await partitionClaimable(tx(), { ...device, orgType: 'unassigned_pool' }, [
      row(),
      row({ id: 'c2', type: 'self_uninstall' }),
      row({ id: 'c3', type: 'script', createdBy: USER }),
      row({ id: 'c4', type: 'desktop_stream_stop' }),
    ]);
    expect(r.cancelled).toEqual([
      { id: 'c1', reason: 'device_pending_assignment' },
      { id: 'c3', reason: 'device_pending_assignment' },
      { id: 'c4', reason: 'device_pending_assignment' },
    ]);
    expect(r.claimable.map((x) => x.id)).toEqual(['c2']);
    // Refused before the trust, requester and revalidation checks run.
    expect(assertAllowedMock).not.toHaveBeenCalled();
    expect(requesterActiveMock).not.toHaveBeenCalled();
  });

  it('a device in an ordinary org is not affected by the holding-org rule', async () => {
    for (const orgType of ['customer', 'internal', 'quick_support']) {
      const r = await partitionClaimable(tx(), { ...device, orgType }, [row()]);
      expect(r.claimable).toHaveLength(1);
      expect(r.cancelled).toEqual([]);
    }
  });

  it('an offline or maintenance device is NOT a lifecycle cancellation', async () => {
    for (const status of ['offline', 'maintenance', 'updating', 'pending']) {
      const r = await partitionClaimable(tx(), { ...device, status }, [row()]);
      expect(r.claimable).toHaveLength(1);
    }
  });

  it('builds ONE trust gate per batch, reading the snapshot through the claim transaction (no second pooled connection)', async () => {
    const trustQueries: string[] = [];
    const dialect = new PgDialect();
    const t = tx() as unknown as { transaction: unknown };
    t.transaction = async (fn: (sp: unknown) => Promise<unknown>) =>
      fn({
        execute: async (q: unknown) => {
          const { sql: text, params } = dialect.sqlToQuery(q as never);
          if (text.includes('breeze_org_partner_trust_state(')) {
            trustQueries.push(text);
            expect(params).toEqual([ORG]);
            return [{ partner_id: 'p1', trust_state: 'restricted' }];
          }
          return requesterActiveMock(q);
        },
      });
    const r = await partitionClaimable(t as never, device, [row(), row({ id: 'c2' }), row({ id: 'c3' })]);
    expect(r.claimable).toHaveLength(3);
    expect(gateFactoryMock).toHaveBeenCalledTimes(1);
    expect(gateFactoryMock.mock.calls[0]![0]).toBe('d1');
    const read = gateFactoryMock.mock.calls[0]![1] as () => Promise<unknown>;
    await expect(read()).resolves.toEqual({ partnerId: 'p1', trustState: 'restricted' });
    expect(trustQueries).toHaveLength(1);
  });

  it('cancels on trust denial', async () => {
    const { TrustDeniedError } = await import('./partnerTrust.commands');
    assertAllowedMock.mockRejectedValue(new TrustDeniedError('TRUST_RESTRICTED', 'suspended', 'd1', 'refresh_inventory'));
    const r = await partitionClaimable(tx(), device, [row()]);
    expect(r.cancelled).toEqual([{ id: 'c1', reason: 'trust_denied' }]);
  });

  it('a non-trust error from the trust check HOLDS the row — never claims it, never poisons the heartbeat', async () => {
    // This runs inside the heartbeat's claim transaction. Rethrowing would 500
    // the heartbeat, and since the row stays pending it would be re-selected on
    // every retry — one deterministic fault would stop the device checking in
    // at all. Fail-closed (not delivered) without that blast radius.
    assertAllowedMock.mockRejectedValue(new Error('db down'));
    const r = await partitionClaimable(tx(), device, [row()]);
    expect(r.claimable).toEqual([]);
    expect(r.cancelled).toEqual([]);
    expect(r.held).toEqual([{ id: 'c1', reason: 'eligibility_check_failed' }]);
  });

  it('a trust-check fault on one row does not withhold its healthy siblings', async () => {
    assertAllowedMock.mockRejectedValueOnce(new Error('db down')).mockResolvedValue(undefined);
    const r = await partitionClaimable(tx(), device, [row({ id: 'bad' }), row({ id: 'good' })]);
    expect(r.held).toEqual([{ id: 'bad', reason: 'eligibility_check_failed' }]);
    expect(r.claimable.map((x) => x.id)).toEqual(['good']);
  });

  it('cancels when the requesting user is no longer active', async () => {
    requesterActiveMock.mockResolvedValue([{ active: false }]);
    const r = await partitionClaimable(tx(), device, [row({ createdBy: USER })]);
    expect(r.cancelled).toEqual([{ id: 'c1', reason: 'requester_inactive' }]);
  });

  it('cancels when the requesting user row is gone entirely', async () => {
    requesterActiveMock.mockResolvedValue([]);
    const r = await partitionClaimable(tx(), device, [row({ createdBy: USER })]);
    expect(r.cancelled).toEqual([{ id: 'c1', reason: 'requester_inactive' }]);
  });

  it('system-issued rows (created_by NULL) are never cancelled for an inactive requester', async () => {
    requesterActiveMock.mockResolvedValue([{ active: false }]);
    const r = await partitionClaimable(tx(), device, [row({ createdBy: null })]);
    expect(r.claimable).toHaveLength(1);
    expect(requesterActiveMock).not.toHaveBeenCalled();
  });

  it('the requester probe is cached per user across a batch', async () => {
    const r = await partitionClaimable(tx(), device, [
      row({ id: 'a', createdBy: USER }),
      row({ id: 'b', createdBy: USER }),
      row({ id: 'c', createdBy: OTHER_USER }),
    ]);
    expect(r.claimable).toHaveLength(3);
    expect(requesterActiveMock).toHaveBeenCalledTimes(2);
  });

  it('resolves the requester through the tenant-aware SQL resolver, keyed on the DEVICE org', async () => {
    // A plain `SELECT status FROM users` under the agent's org-scoped RLS
    // context cannot see a partner-level technician (org_id NULL), which read
    // every technician as inactive. The resolver is the only sanctioned seam.
    await partitionClaimable(tx(), device, [row({ createdBy: USER })]);
    expect(requesterActiveMock).toHaveBeenCalledTimes(1);
    const { sql: sqlText, params } = new PgDialect().sqlToQuery(requesterActiveMock.mock.calls[0]![0] as never);
    expect(sqlText).toContain('public.breeze_command_requester_is_active(');
    expect(params).toEqual([USER, ORG]);
  });

  it('a requester-resolver fault HOLDS the row (fail closed, recoverable) and spares siblings', async () => {
    requesterActiveMock.mockImplementation(async (q: unknown) => {
      const { params } = new PgDialect().sqlToQuery(q as never);
      if (params[0] === USER) throw new Error('function breeze_command_requester_is_active does not exist');
      return [{ active: true }];
    });
    const r = await partitionClaimable(tx(), device, [
      row({ id: 'a', createdBy: USER }),
      row({ id: 'b', createdBy: USER }),
      row({ id: 'c', createdBy: OTHER_USER }),
    ]);
    expect(r.held).toEqual([
      { id: 'a', reason: 'eligibility_check_failed' },
      { id: 'b', reason: 'eligibility_check_failed' },
    ]);
    expect(r.cancelled).toEqual([]);
    expect(r.claimable.map((x) => x.id)).toEqual(['c']);
    // The fault is cached per user: one failing probe, not one per row.
    expect(requesterActiveMock).toHaveBeenCalledTimes(2);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('power-state rows are held while other work is claimable in the same batch', async () => {
    const r = await partitionClaimable(tx(), device, [
      row({ id: 'a', type: 'refresh_inventory' }),
      row({ id: 'b', type: 'reboot' }),
    ]);
    expect(r.claimable.map((x) => x.id)).toEqual(['a']);
    expect(r.held).toEqual([{ id: 'b', reason: 'power_state_barrier' }]);
  });

  it('power-state rows are held while anything is already in flight', async () => {
    const r = await partitionClaimable(tx(), device, [row({ id: 'b', type: 'reboot' })], { inFlight: 1 });
    expect(r.claimable).toEqual([]);
    expect(r.held).toEqual([{ id: 'b', reason: 'power_state_barrier' }]);
  });

  it('a power-state row alone with nothing in flight is claimed', async () => {
    const r = await partitionClaimable(tx(), device, [row({ id: 'b', type: 'reboot' })], { inFlight: 0 });
    expect(r.claimable.map((x) => x.id)).toEqual(['b']);
    expect(r.held).toEqual([]);
  });

  it('two power-state rows: exactly one is claimed, the rest held', async () => {
    const r = await partitionClaimable(
      tx(),
      device,
      [row({ id: 'b', type: 'reboot' }), row({ id: 'c', type: 'shutdown' })],
      { inFlight: 0 }
    );
    expect(r.claimable).toHaveLength(1);
    expect(r.claimable[0]!.id).toBe('b');
    expect(r.held).toEqual([{ id: 'c', reason: 'power_state_barrier' }]);
  });

  it('a held power-state row is never also cancelled', async () => {
    const r = await partitionClaimable(tx(), device, [
      row({ id: 'a', type: 'refresh_inventory' }),
      row({ id: 'b', type: 'reboot' }),
    ]);
    expect(r.cancelled).toEqual([]);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('a cancelled power-state row does not consume the barrier slot', async () => {
    const r = await partitionClaimable(tx(), device, [
      row({ id: 'b', type: 'reboot', submittedOrgId: OTHER_ORG }),
      row({ id: 'c', type: 'shutdown' }),
    ]);
    expect(r.cancelled).toEqual([{ id: 'b', reason: 'device_moved_org' }]);
    expect(r.claimable.map((x) => x.id)).toEqual(['c']);
  });

  it('a SQL error inside a revalidation is confined to that row\'s savepoint — later rows still resolve and cancel on the live claim transaction', async () => {
    // Models Postgres: an error raised OUTSIDE a savepoint aborts the whole
    // transaction (every later statement fails); one raised inside a savepoint
    // is rolled back with it and the transaction stays usable.
    const state = { depth: 0, aborted: false };
    const guard = () => {
      if (state.aborted) throw new Error('current transaction is aborted, commands ignored until end of transaction block');
    };
    returningMock.mockResolvedValue([{ id: 'flipped' }]);
    whereMock.mockReturnValue({ returning: (...a: unknown[]) => returningMock(...(a as [])) });
    setMock.mockReturnValue({ where: (...a: unknown[]) => whereMock(...(a as [])) });
    const conn: Record<string, unknown> = {
      update: (...a: unknown[]) => { guard(); return updateMock.mockReturnValue({ set: (...b: unknown[]) => setMock(...(b as [])) })(...(a as [])); },
      execute: async (q: unknown) => { guard(); return requesterActiveMock(q); },
      select: () => {
        guard();
        if (state.depth === 0) state.aborted = true;
        throw new Error('relation "devices" does not exist');
      },
      transaction: async (fn: (sp: unknown) => Promise<unknown>) => {
        guard();
        state.depth += 1;
        try {
          return await fn(conn);
        } finally {
          state.depth -= 1;
        }
      },
    };

    __resetCommandRevalidationsForTests();
    registerCommandRevalidation('script', async (reader) => {
      await (reader as unknown as { select: () => unknown }).select();
      return null;
    });
    try {
      const r = await partitionClaimable(conn as never, device, [
        row({ id: 'bad', type: 'script', createdBy: USER }),
        row({ id: 'ok', createdBy: OTHER_USER }),
        row({ id: 'moved', submittedOrgId: OTHER_ORG }),
      ]);
      expect(r.held).toEqual([{ id: 'bad', reason: 'eligibility_check_failed' }]);
      expect(r.claimable.map((x) => x.id)).toEqual(['ok']);
      expect(r.cancelled).toEqual([{ id: 'moved', reason: 'device_moved_org' }]);
      expect(state.aborted).toBe(false);
    } finally {
      __resetCommandRevalidationsForTests();
    }
  });

  it('a delivery-revalidation fault HOLDS the row (fail closed, recoverable) and spares siblings', async () => {
    __resetCommandRevalidationsForTests();
    registerCommandRevalidation('script', async () => {
      throw new Error('function breeze_command_requester_authority does not exist');
    });
    try {
      const r = await partitionClaimable(tx(), device, [
        row({ id: 'bad', type: 'script', createdBy: USER }),
        row({ id: 'ok' }),
      ]);
      expect(r.held).toEqual([{ id: 'bad', reason: 'eligibility_check_failed' }]);
      expect(r.cancelled).toEqual([]);
      expect(r.claimable.map((x) => x.id)).toEqual(['ok']);
      expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    } finally {
      __resetCommandRevalidationsForTests();
    }
  });

  it('a registered type hold keeps the row pending without cancelling it', async () => {
    // install_patches requires a revalidation (#12493); a pass-through one
    // isolates the hold.
    __resetCommandRevalidationsForTests();
    registerCommandRevalidation('install_patches', async () => null);
    try {
      typeHolds.install_patches = async () => true;
      const r = await partitionClaimable(tx(), device, [row({ type: 'install_patches' })]);
      expect(r.held).toEqual([{ id: 'c1', reason: 'held_maintenance_suppression' }]);
      expect(r.claimable).toEqual([]);
      expect(r.cancelled).toEqual([]);
    } finally {
      __resetCommandRevalidationsForTests();
    }
  });

  it('#12493: install_patches with no registered revalidation is cancelled, never delivered unchecked', async () => {
    __resetCommandRevalidationsForTests();
    expect(REVALIDATION_REQUIRED_TYPES.has('install_patches')).toBe(true);
    const r = await partitionClaimable(tx(), device, [row({ type: 'install_patches' })]);
    expect(r.claimable).toEqual([]);
    expect(r.cancelled).toEqual([{ id: 'c1', reason: 'authority_unavailable' }]);
  });

  it('#12493: a detailed revalidation cancel writes its detail on the row and its reason on the owning patch rows', async () => {
    __resetCommandRevalidationsForTests();
    registerCommandRevalidation('install_patches', async () => ({
      cancel: 'requested_patches_no_longer_eligible',
      detail: { ineligiblePatchIds: ['p1'] },
      recordReasonOnOwner: true,
    }));
    try {
      const payload = { patchJobId: 'job-1', patchIds: ['p1', 'p2'] };
      const r = await partitionClaimable(tx(), device, [
        row({ id: 'inst', type: 'install_patches', payload }),
        row({ id: 'moved', submittedOrgId: OTHER_ORG }),
      ]);
      expect(r.cancelled).toEqual([
        { id: 'inst', reason: 'requested_patches_no_longer_eligible', detail: { ineligiblePatchIds: ['p1'] }, recordReasonOnOwner: true },
        { id: 'moved', reason: 'device_moved_org' },
      ]);
      expect(r.claimable).toEqual([]);
      const results = setMock.mock.calls.map((c) => (c[0] as { result: unknown }).result);
      expect(results).toEqual([
        {
          status: 'cancelled',
          reason: 'requested_patches_no_longer_eligible',
          cancelledBy: 'claim_eligibility',
          detail: { ineligiblePatchIds: ['p1'] },
        },
        { status: 'cancelled', reason: 'device_moved_org', cancelledBy: 'claim_eligibility' },
      ]);
      const [subjects] = propagateMock.mock.calls[0] as [Array<Record<string, unknown>>];
      expect(subjects).toEqual([
        { id: 'inst', type: 'install_patches', payload, patchCancelReason: 'requested_patches_no_longer_eligible' },
        { id: 'moved', type: 'refresh_inventory', payload: null },
      ]);
    } finally {
      __resetCommandRevalidationsForTests();
    }
  });

  describe('a revalidation that narrows the payload', () => {
    const payload = { patchJobId: 'job-1', patchIds: ['p1', 'p2'] };
    const narrowedPayload = { patchJobId: 'job-1', patchIds: ['p2'], leftOutByDecision: { p1: 'declined' } };
    const install = (over: Partial<Row> = {}) => row({ id: 'inst', type: 'install_patches', payload, ...over });
    beforeEach(() => registerCommandRevalidation('install_patches', async () => ({ narrowedPayload })));

    it('stores it while the row is pending, records it on the owning rows, and delivers it', async () => {
      const r = await partitionClaimable(tx(), device, [install(), row({ id: 'plain' })]);
      expect(r.claimable.map(({ id, payload: p }) => [id, p])).toEqual([['inst', narrowedPayload], ['plain', null]]);
      expect(r).toMatchObject({ cancelled: [], held: [] });
      expect(setMock.mock.calls).toEqual([[{ payload: narrowedPayload }]]);
      expect(new PgDialect().sqlToQuery(whereMock.mock.calls[0]![0]).params).toEqual(expect.arrayContaining(['inst', 'pending']));
      expect(propagateNarrowedMock).toHaveBeenCalledTimes(1);
      expect(propagateNarrowedMock.mock.calls[0]![0]).toMatchObject({ type: 'install_patches', deviceId: 'd1', payload: narrowedPayload });
    });

    it('a row that is no longer pending is held, never delivered whole', async () => {
      const handle = tx();
      returningMock.mockResolvedValue([]);
      const r = await partitionClaimable(handle, device, [install()]);
      expect(r.claimable).toEqual([]);
      expect(r.held).toEqual([{ id: 'inst', reason: 'eligibility_check_failed' }]);
      expect(propagateNarrowedMock).not.toHaveBeenCalled();
    });

    it('a row that a later check holds keeps the stored payload', async () => {
      registerTypeHold('install_patches', async () => true);
      const r = await partitionClaimable(tx(), device, [install()]);
      expect(r.held).toHaveLength(1);
      expect(updateMock).not.toHaveBeenCalled();
      expect(propagateNarrowedMock).not.toHaveBeenCalled();
    });

    it('with a cancel it is stored first, and the owning rows are closed from it', async () => {
      __resetCommandRevalidationsForTests();
      registerCommandRevalidation('install_patches', async () => ({
        cancel: 'all_patches_left_out_by_decision', detail: {}, recordReasonOnOwner: true, narrowedPayload,
      }));
      const r = await partitionClaimable(tx(), device, [install()]);
      expect(r.claimable).toEqual([]);
      expect(setMock.mock.calls[0]).toEqual([{ payload: narrowedPayload }]);
      expect(setMock.mock.calls[1]![0]).toMatchObject({ status: 'cancelled' });
      const [subjects] = propagateMock.mock.calls[0] as [Array<Record<string, unknown>>];
      expect(subjects).toEqual([
        { id: 'inst', type: 'install_patches', payload: narrowedPayload, patchCancelReason: 'all_patches_left_out_by_decision' },
      ]);
    });
  });

  it('holds a pending caller_verify row (does not cancel it) while the workstation tier is off, passes it with the flag on', async () => {
    try {
      delete process.env.CALLER_VERIFICATION_WORKSTATION_ENABLED;
      const off = await partitionClaimable(tx(), device, [row({ type: 'caller_verify' }), row({ id: 'c2' })]);
      expect(off.held).toEqual([{ id: 'c1', reason: 'held_feature_disabled' }]);
      expect(off.claimable.map((x) => x.id)).toEqual(['c2']);
      expect(off.cancelled).toEqual([]);
      expect(withLiveVerificationMock).not.toHaveBeenCalled();
      process.env.CALLER_VERIFICATION_WORKSTATION_ENABLED = 'true';
      withLiveVerificationMock.mockResolvedValue(new Set(['c1']));
      const on = await partitionClaimable(tx(), device, [row({ type: 'caller_verify' })]);
      expect(on.claimable.map((x) => x.id)).toEqual(['c1']);
      expect(on.held).toEqual([]);
    } finally {
      delete process.env.CALLER_VERIFICATION_WORKSTATION_ENABLED;
    }
  });

  describe('a caller_verify row and its verification', () => {
    beforeEach(() => { process.env.CALLER_VERIFICATION_WORKSTATION_ENABLED = 'true'; });
    afterEach(() => { delete process.env.CALLER_VERIFICATION_WORKSTATION_ENABLED; });
    const batch = () => [row({ id: 'v1', type: 'caller_verify' }), row({ id: 'c2' }), row({ id: 'v3', type: 'caller_verify' })];

    it('asks once for all of the batch, and cancels the one whose verification has ended', async () => {
      withLiveVerificationMock.mockResolvedValue(new Set(['v3']));
      const r = await partitionClaimable(tx(), device, batch());
      expect(withLiveVerificationMock.mock.calls.map(([, ids]) => ids)).toEqual([['v1', 'v3']]);
      expect(r.claimable.map((x) => x.id)).toEqual(['c2', 'v3']);
      expect(r.cancelled).toEqual([{ id: 'v1', reason: 'caller_verification_ended' }]);
    });

    it('asks nothing for a batch without one', async () => {
      await partitionClaimable(tx(), device, [row({ id: 'c2' })]);
      expect(withLiveVerificationMock).not.toHaveBeenCalled();
    });

    it('holds them, and delivers the rest, when it cannot be read', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      withLiveVerificationMock.mockRejectedValue(new Error('read failed'));
      const r = await partitionClaimable(tx(), device, batch());
      expect(withLiveVerificationMock).toHaveBeenCalledTimes(1);
      expect(r.claimable.map((x) => x.id)).toEqual(['c2']);
      expect(r.held).toEqual(['v1', 'v3'].map((id) => ({ id, reason: 'eligibility_check_failed' })));
      expect(r.cancelled).toEqual([]);
      error.mockRestore();
    });
  });

  it('#12493: an object-form cancel without recordReasonOnOwner keeps the generic owner reason', async () => {
    __resetCommandRevalidationsForTests();
    registerCommandRevalidation('install_patches', async () => ({
      cancel: 'scope_changed',
      detail: { note: 'x' },
    }));
    try {
      const payload = { patchJobId: 'job-1' };
      const r = await partitionClaimable(tx(), device, [row({ id: 'inst', type: 'install_patches', payload })]);
      expect(r.cancelled).toEqual([{ id: 'inst', reason: 'scope_changed', detail: { note: 'x' } }]);
      const [subjects] = propagateMock.mock.calls[0] as [Array<Record<string, unknown>>];
      expect(subjects).toEqual([{ id: 'inst', type: 'install_patches', payload }]);
    } finally {
      __resetCommandRevalidationsForTests();
    }
  });

  it('a type hold that returns false lets the row through', async () => {
    __resetCommandRevalidationsForTests();
    registerCommandRevalidation('install_patches', async () => null);
    try {
      typeHolds.install_patches = async () => false;
      const r = await partitionClaimable(tx(), device, [row({ type: 'install_patches' })]);
      expect(r.claimable).toHaveLength(1);
    } finally {
      __resetCommandRevalidationsForTests();
    }
  });

  it('passes the row (id, type, deviceId, payload, createdBy) to the hold', async () => {
    // #8959 W2: the software_uninstall hold decides on the payload source and
    // the requester, so a hold sees the row, not only the device id.
    __resetCommandRevalidationsForTests();
    registerCommandRevalidation('install_patches', async () => null);
    try {
      const seen: unknown[] = [];
      typeHolds.install_patches = async (r) => {
        seen.push(r);
        return false;
      };
      const payload = { patchJobId: 'job-1' };
      await partitionClaimable(tx(), device, [
        row({ id: 'inst', type: 'install_patches', payload, createdBy: USER }),
      ]);
      expect(seen).toEqual([
        { id: 'inst', type: 'install_patches', deviceId: 'd1', payload, createdBy: USER },
      ]);
    } finally {
      __resetCommandRevalidationsForTests();
    }
  });

  it('a hold that throws holds only its row (fail-closed, in a savepoint) and the rest of the batch still goes out', async () => {
    // #8959 W2: the software_uninstall hold reads the maintenance window from
    // the database inside the heartbeat claim. A fault there must not 500 the
    // heartbeat (re-selected every heartbeat, the device never checks in), and
    // must never deliver the row unchecked: hold it, like the trust and
    // requester checks.
    __resetCommandRevalidationsForTests();
    registerCommandRevalidation('install_patches', async () => null);
    try {
      let savepoints = 0;
      const t = tx() as unknown as { transaction: (fn: (sp: unknown) => Promise<unknown>) => Promise<unknown> };
      const savepoint = { savepoint: true };
      t.transaction = async (fn) => {
        savepoints += 1;
        return fn(savepoint);
      };
      typeHolds.install_patches = async () => {
        throw new Error('maintenance window lookup failed');
      };
      const r = await partitionClaimable(t as never, device, [
        row({ id: 'inst', type: 'install_patches' }),
        row({ id: 'ok' }),
        row({ id: 'moved', submittedOrgId: OTHER_ORG }),
      ]);
      expect(r.held).toEqual([{ id: 'inst', reason: 'eligibility_check_failed' }]);
      expect(r.claimable.map((x) => x.id)).toEqual(['ok']);
      expect(r.cancelled).toEqual([{ id: 'moved', reason: 'device_moved_org' }]);
      expect(savepoints).toBeGreaterThanOrEqual(1);
      // The hold's statements run on the savepoint handle, not the outer scope.
      expect(runOnDbTransactionMock).toHaveBeenCalledWith(savepoint, expect.any(Function));
      expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    } finally {
      __resetCommandRevalidationsForTests();
    }
  });

  it('reboot, shutdown, reboot_safe_mode and force_reboot are the barrier set', () => {
    expect([...POWER_STATE_BARRIER_TYPES].sort()).toEqual(['force_reboot', 'reboot', 'reboot_safe_mode', 'shutdown']);
  });

  // #8729: "Force reboot now" force-closes apps, but it must not cut into real
  // work. It waits behind in-flight commands exactly like a plain reboot; Mark
  // failed (#8508) is the way past a stuck one.
  it('force_reboot is held while a script is in flight, and claimed once nothing is', async () => {
    const held = await partitionClaimable(tx(), device, [row({ id: 'f', type: 'force_reboot' })], { inFlight: 1 });
    expect(held.claimable).toEqual([]);
    expect(held.held).toEqual([{ id: 'f', reason: 'power_state_barrier' }]);

    const claimed = await partitionClaimable(tx(), device, [row({ id: 'f', type: 'force_reboot' })], { inFlight: 0 });
    expect(claimed.claimable.map((x) => x.id)).toEqual(['f']);
  });

  it('cancel writes are CAS-guarded on the id AND status=pending', async () => {
    const t = tx();
    await partitionClaimable(t, device, [row({ submittedOrgId: OTHER_ORG })]);
    expect(whereMock).toHaveBeenCalledTimes(1);

    // Compile the ACTUAL predicate rather than asserting the spy was called:
    // the mocked columns are plain strings, so they render as bound params and
    // the exact fence is checkable. Without this, dropping
    // `eq(status,'pending')` from the cancel would leave this test green while
    // production cancelled rows the agent had already claimed — a lost delivery.
    const { sql: sqlText, params } = new PgDialect().sqlToQuery(whereMock.mock.calls[0]![0] as never);
    expect(params).toEqual(['dc.id', 'c1', 'dc.status', 'pending']);
    expect(sqlText).toContain('and');
  });

  it('a legacy row (deliver_by NULL) with no submitted_org_id is still delivered', async () => {
    const r = await partitionClaimable(tx(), device, [row({ submittedOrgId: null, deliverBy: null })]);
    expect(r.claimable).toHaveLength(1);
    expect(r.cancelled).toEqual([]);
  });

  it('a post-#5128 row whose submitted_org_id went NULL is refused, not delivered', async () => {
    // `deliver_by` set means the enqueue path stamped `submitted_org_id`; a NULL
    // can then only come from the FK's ON DELETE SET NULL, i.e. the originating
    // org was erased. Delivering it would silently pass the org check by
    // destroying the fact it compares against (the org-merge-then-erase path).
    const r = await partitionClaimable(tx(), device, [
      row({ submittedOrgId: null, deliverBy: new Date(Date.now() + 3600_000) }),
    ]);
    expect(r.cancelled).toEqual([{ id: 'c1', reason: 'submitter_org_erased' }]);
    expect(r.claimable).toEqual([]);
  });
  // ── Claim-time cancellation must terminalise the OWNING record ──────────
  //
  // A cancelled command is TERMINAL, so the command reaper (which scans only
  // pending/sent) never revisits it. Without propagation the owning
  // script_executions / deployment_results row sits `pending` forever — the
  // exact silent death #5128 exists to remove, and the same contract the
  // cancel-on-event sweeps (moveOrg.ts, core.ts) already honour.

  it('propagates the cancel to the owning records inside the SAME transaction', async () => {
    const t = tx();
    await partitionClaimable(t, device, [
      row({ id: 'c1', type: 'script', payload: { executionId: 'exec-1' }, submittedOrgId: OTHER_ORG }),
    ]);

    expect(propagateMock).toHaveBeenCalledTimes(1);
    const [subjects, completedAt, executor] = propagateMock.mock.calls[0]!;
    expect(subjects).toEqual([{ id: 'c1', type: 'script', payload: { executionId: 'exec-1' } }]);
    expect(completedAt).toBeInstanceOf(Date);
    // The transaction handle, not the ambient db: a rollback of the claim must
    // roll the owning record back with it.
    expect(executor).toBe(t);
  });

  it('a row whose CAS matched nothing is NOT propagated', async () => {
    // The row lost the race to a concurrent claim, so it is being DELIVERED.
    // Cancelling its script execution would terminalise work about to run on
    // the machine.
    const t = tx();
    // The second cancel's CAS matches zero rows.
    returningMock.mockReset();
    returningMock.mockResolvedValueOnce([{ id: 'won' }]).mockResolvedValueOnce([]);

    await partitionClaimable(t, device, [
      row({ id: 'won', type: 'script', payload: { executionId: 'exec-won' }, submittedOrgId: OTHER_ORG }),
      row({ id: 'lost', type: 'script', payload: { executionId: 'exec-lost' }, submittedOrgId: OTHER_ORG }),
    ]);

    expect(updateMock).toHaveBeenCalledTimes(2);
    expect(propagateMock).toHaveBeenCalledTimes(1);
    expect(propagateMock.mock.calls[0]![0]).toEqual([
      { id: 'won', type: 'script', payload: { executionId: 'exec-won' } },
    ]);
  });

  it('nothing cancelled → the propagator is never called', async () => {
    await partitionClaimable(tx(), device, [row()]);
    expect(propagateMock).not.toHaveBeenCalled();
  });

  it('a non-object payload reaches the propagator as null rather than crashing it', async () => {
    await partitionClaimable(tx(), device, [
      row({ id: 'c1', type: 'script', payload: 'not-an-object', submittedOrgId: OTHER_ORG }),
    ]);
    expect(propagateMock.mock.calls[0]![0]).toEqual([{ id: 'c1', type: 'script', payload: null }]);
  });

  // ── Uninstall drain exemption ───────────────────────────────────────────

  it('a queued self_uninstall survives an inactive requester', async () => {
    // Remove-with-uninstall is routinely queued by a tech who leaves before the
    // machine next checks in. Cancelling it here leaves the agent installed on
    // a customer box the MSP has decided to stop managing — the same drain
    // core.ts protects with its ne(type,'self_uninstall') exclusion.
    requesterActiveMock.mockResolvedValue([{ active: false }]);
    const r = await partitionClaimable(tx(), device, [
      row({ id: 'u', type: 'self_uninstall', createdBy: USER }),
      row({ id: 'other', createdBy: USER }),
    ]);
    expect(r.claimable.map((x) => x.id)).toEqual(['u']);
    expect(r.cancelled).toEqual([{ id: 'other', reason: 'requester_inactive' }]);
  });

  it('a self_uninstall survives EVERY cancel at once: decommissioned + trust-denied + inactive tech + org drift', async () => {
    // #3986 regression (caught by deviceUninstallDrain.integration.test.ts):
    // every one of these checks asks "should this device still work for this
    // tenant?", and for a removal the answer is always yes. The drain has its
    // own deadline (device_remove_expires_at) and its own auth gate
    // (agentAuth's drain window); cancelling it strands an agent on a machine
    // the MSP has stopped managing.
    const { TrustDeniedError } = await import('./partnerTrust.commands');
    assertAllowedMock.mockRejectedValue(
      new TrustDeniedError('TRUST_RESTRICTED', 'suspended', 'd1', 'self_uninstall'),
    );
    requesterActiveMock.mockResolvedValue([{ active: false }]);

    const r = await partitionClaimable(tx(), { ...device, status: 'decommissioned' }, [
      row({
        id: 'u',
        type: 'self_uninstall',
        createdBy: USER,
        submittedOrgId: OTHER_ORG,
        deliverBy: new Date(Date.now() + 3600_000),
      }),
    ]);

    expect(r.claimable.map((x) => x.id)).toEqual(['u']);
    expect(r.cancelled).toEqual([]);
    expect(r.held).toEqual([]);
    expect(updateMock).not.toHaveBeenCalled();
    // The trust check is not even consulted — the drain short-circuits first.
    expect(assertAllowedMock).not.toHaveBeenCalled();
  });

  // ── Teardown exemption ──────────────────────────────────────────────────

  it('a desktop_stream_stop queued by a since-deactivated starter is still delivered', async () => {
    // Cancelling the stop would leave the deactivated user's live session
    // running — the opposite of what deactivation intends.
    requesterActiveMock.mockResolvedValue([{ active: false }]);
    const r = await partitionClaimable(tx(), device, [
      row({ id: 'stop', type: 'desktop_stream_stop', createdBy: USER }),
      row({ id: 'other', createdBy: USER }),
    ]);
    expect(r.claimable.map((x) => x.id)).toEqual(['stop']);
    expect(r.cancelled).toEqual([{ id: 'other', reason: 'requester_inactive' }]);
  });

  // release_containment is also bound to its episode at delivery (#10919), so its
  // exemption is proven with a bound row in commandClaimEligibility.release.test.ts.
  // cancel_reboot is checked again for its requester's devices:execute (#12848);
  // the case below proves the rest of its exemption.
  it.each([...TEARDOWN_CLAIM_EXEMPT_TYPES].filter((type) => type !== 'release_containment' && type !== 'cancel_reboot'))(
    '%s survives inactive requester + org drift + erased submitter org + lifecycle + trust denial',
    async (type) => {
      const { TrustDeniedError } = await import('./partnerTrust.commands');
      assertAllowedMock.mockRejectedValue(new TrustDeniedError('TRUST_RESTRICTED', 'suspended', 'd1', type));
      requesterActiveMock.mockResolvedValue([{ active: false }]);

      const r = await partitionClaimable(tx(), { ...device, status: 'quarantined' }, [
        row({ id: 'moved', type, createdBy: USER, submittedOrgId: OTHER_ORG }),
        row({ id: 'erased', type, createdBy: USER, submittedOrgId: null, deliverBy: new Date(Date.now() + 3600_000) }),
      ]);

      expect(r.claimable.map((x) => x.id)).toEqual(['moved', 'erased']);
      expect(r.cancelled).toEqual([]);
      expect(updateMock).not.toHaveBeenCalled();
    },
  );

  it('a cancel_reboot reaches a quarantined device of a restricted partner, unless its requester lost the right', async () => {
    const { TrustDeniedError } = await import('./partnerTrust.commands');
    assertAllowedMock.mockRejectedValue(new TrustDeniedError('TRUST_RESTRICTED', 'suspended', 'd1', 'cancel_reboot'));
    const original = commandRevalidations.cancel_reboot;
    try {
      for (const [refusal, claimable, cancelled] of [
        [null, ['c'], []],
        ['scope_changed', [], [{ id: 'c', reason: 'scope_changed' }]],
      ] as const) {
        commandRevalidations.cancel_reboot = async () => refusal;
        const r = await partitionClaimable(tx(), { ...device, status: 'quarantined' }, [
          row({ id: 'c', type: 'cancel_reboot', createdBy: USER }),
        ]);
        expect(r.claimable.map((x) => x.id)).toEqual(claimable);
        expect(r.cancelled).toEqual(cancelled);
      }
    } finally {
      if (original) commandRevalidations.cancel_reboot = original;
      else delete commandRevalidations.cancel_reboot;
    }
  });

  it('a teardown command to a PARKED device is still cancelled (parked delivery is unchanged)', async () => {
    const r = await partitionClaimable(tx(), { ...device, orgType: 'unassigned_pool' }, [
      row({ id: 'stop', type: 'desktop_stream_stop' }),
    ]);
    expect(r.cancelled).toEqual([{ id: 'stop', reason: 'device_pending_assignment' }]);
  });

  it('the teardown exemption covers no type that starts, executes or reveals', () => {
    const forbidden = [
      'script', 'terminal_start', 'terminal_data', 'terminal_resize', 'take_screenshot', 'computer_action',
      'file_read', 'file_write', 'registry_set', 'kill_process', 'stop_service', 'task_run', 'task_disable',
      'software_install', 'software_uninstall', 'update_agent', 'pam_apply_v2', 'actuate_elevation',
      'backup_run', 'backup_restore', 'backup_cleanup', 'system_cleanup_run', 'security_threat_remove',
      'network_diagnostic', 'restart_agent', 'reboot', 'shutdown', 'execute_containment',
    ];
    for (const type of forbidden) expect(TEARDOWN_CLAIM_EXEMPT_TYPES.has(type)).toBe(false);
  });

  // ── Registry guard + Sentry throttle ────────────────────────────────────

  it('registerTypeHold refuses to overwrite an existing hold', () => {
    registerTypeHold('install_patches', async () => true);
    expect(() => registerTypeHold('install_patches', async () => false)).toThrow(
      /already registered for "install_patches"/,
    );
    expect(typeHolds.install_patches).toBeDefined();
  });

  it('the eligibility-fault Sentry capture is throttled per device, but the log is not', async () => {
    // One partner-trust outage would otherwise emit one event per row per
    // heartbeat per device.
    assertAllowedMock.mockRejectedValue(new Error('db down'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await partitionClaimable(tx(), device, [row({ id: 'a' }), row({ id: 'b' })]);
      await partitionClaimable(tx(), device, [row({ id: 'c' })]);
      expect(captureExceptionMock).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledTimes(3);

      // A DIFFERENT device is a different fault surface and still reports.
      await partitionClaimable(tx(), { ...device, id: 'd2' }, [row({ id: 'd' })]);
      expect(captureExceptionMock).toHaveBeenCalledTimes(2);
    } finally {
      errorSpy.mockRestore();
    }
  });
});

/**
 * #7268 — a revalidation whose input lives outside Postgres (Redis) registers
 * a lock-free PREPARE half. The claim runs it before its transaction locks any
 * `device_commands` row and hands the result to `partitionClaimable`, which
 * passes it to the in-lock half. A row the preparation did not cover is HELD.
 */
describe('revalidation preparation (#7268)', () => {
  type PrepareReader = Parameters<typeof prepareCommandRevalidations>[0];

  function prepareReader(rows: unknown[]) {
    const where = vi.fn((_condition: unknown) => ({ orderBy: vi.fn(() => ({ limit: vi.fn(async () => rows) })) }));
    const select = vi.fn(() => ({ from: vi.fn(() => ({ where })) }));
    const savepoint = { select: vi.fn() };
    const transaction = vi.fn(async (fn: (sp: unknown) => Promise<unknown>) => fn(savepoint));
    return { reader: { select, transaction } as unknown as PrepareReader, select, where, transaction, savepoint };
  }

  const poll = (id: string) => ({ id, type: 'topology_interface_poll', deviceId: 'd1', payload: { n: id }, createdBy: null });

  beforeEach(() => {
    vi.resetAllMocks();
    __resetCommandRevalidationsForTests();
    __resetEligibilityFaultThrottleForTests();
  });

  it('reads nothing when no registered revalidation needs preparing', async () => {
    registerCommandRevalidation('script', async () => null);
    const { reader, select } = prepareReader([poll('c1')]);
    expect((await prepareCommandRevalidations(reader, { deviceId: 'd1', targetRole: 'agent' })).size).toBe(0);
    expect(select).not.toHaveBeenCalled();
  });

  it('reads nothing when the drain allowlist excludes every prepared type', async () => {
    registerCommandRevalidation('topology_interface_poll', async () => null, async () => 'prepared');
    const { reader, select } = prepareReader([poll('c1')]);
    expect((await prepareCommandRevalidations(reader, { deviceId: 'd1', targetRole: 'agent', typeAllowlist: ['self_uninstall'] })).size).toBe(0);
    expect(select).not.toHaveBeenCalled();
  });

  it('hands each preparer the pending rows of its type, in a savepoint, and keys the result by type', async () => {
    const prepare = vi.fn(async (_reader: unknown, rows: ReadonlyArray<{ id: string }>) => rows.map((r) => r.id).join(','));
    registerCommandRevalidation('topology_interface_poll', async () => null, prepare);
    const { reader, transaction, savepoint } = prepareReader([poll('c1'), poll('c2')]);

    const prepared = await prepareCommandRevalidations(reader, { deviceId: 'd1', targetRole: 'agent' });

    expect(prepared.get('topology_interface_poll')).toBe('c1,c2');
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledWith(savepoint, [poll('c1'), poll('c2')]);
  });

  it('skips the preparer when no row of its type is pending', async () => {
    const prepare = vi.fn(async () => 'prepared');
    registerCommandRevalidation('topology_interface_poll', async () => null, prepare);
    const { reader, transaction } = prepareReader([]);

    expect((await prepareCommandRevalidations(reader, { deviceId: 'd1', targetRole: 'agent' })).size).toBe(0);
    expect(transaction).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  });

  it('scopes the read to the one command for a push claim and to the device + role for a heartbeat claim', async () => {
    registerCommandRevalidation('topology_interface_poll', async () => null, async () => 'prepared');
    const dialect = new PgDialect();

    const push = prepareReader([]);
    await prepareCommandRevalidations(push.reader, { commandId: 'cmd-9' });
    const pushQuery = dialect.sqlToQuery(push.where.mock.calls[0]![0] as never);
    expect(pushQuery.params).toEqual(expect.arrayContaining(['cmd-9', 'pending', 'topology_interface_poll']));

    const beat = prepareReader([]);
    await prepareCommandRevalidations(beat.reader, { deviceId: 'd1', targetRole: 'watchdog' });
    const beatQuery = dialect.sqlToQuery(beat.where.mock.calls[0]![0] as never);
    expect(beatQuery.params).toEqual(expect.arrayContaining(['d1', 'watchdog', 'pending', 'topology_interface_poll']));

    // Same deadline predicate as the claim scan: a row past deliver_by is the
    // reaper's, and must not crowd live rows out of the prepare window.
    for (const query of [pushQuery, beatQuery]) {
      expect(query.sql).toMatch(/is null or /i);
      expect(query.params).toEqual(expect.arrayContaining(['dc.deliverBy', expect.any(Date)]));
    }
  });

  it('a failed preparer leaves its type unprepared (its rows are held) instead of failing the claim', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      registerCommandRevalidation('topology_interface_poll', async () => null, async () => {
        throw new Error('relation "topology_telemetry_arms" does not exist');
      });
      const { reader } = prepareReader([poll('c1')]);
      const prepared = await prepareCommandRevalidations(reader, { deviceId: 'd1', targetRole: 'agent' });
      expect(prepared.has('topology_interface_poll')).toBe(false);
      expect(errorSpy).toHaveBeenCalled();
      expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('partitionClaimable passes the type\'s preparation to the in-lock half, which may hold the row', async () => {
    gateFactoryMock.mockImplementation(() => async () => undefined);
    const seen: unknown[] = [];
    registerCommandRevalidation('topology_interface_poll', async (_reader, r, prepared) => {
      seen.push(prepared);
      return r.id === 'covered' ? null : { hold: 'revalidation_unprepared' as const };
    }, async () => 'unused');
    const prepared = new Map<string, unknown>([['topology_interface_poll', 'versions']]);

    const r = await partitionClaimable(tx(), device, [
      row({ id: 'covered', type: 'topology_interface_poll' }),
      row({ id: 'late', type: 'topology_interface_poll' }),
    ], { prepared });

    expect(seen).toEqual(['versions', 'versions']);
    expect(r.claimable.map((x) => x.id)).toEqual(['covered']);
    expect(r.held).toEqual([{ id: 'late', reason: 'revalidation_unprepared' }]);
    expect(r.cancelled).toEqual([]);
    expect(updateMock).not.toHaveBeenCalled();
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it('partitionClaimable with no preparation hands the in-lock half undefined', async () => {
    gateFactoryMock.mockImplementation(() => async () => undefined);
    const seen: unknown[] = [];
    registerCommandRevalidation('topology_interface_poll', async (_reader, _r, prepared) => {
      seen.push(prepared);
      return { hold: 'revalidation_unprepared' as const };
    }, async () => 'unused');

    const r = await partitionClaimable(tx(), device, [row({ type: 'topology_interface_poll' })]);

    expect(seen).toEqual([undefined]);
    expect(r.held).toEqual([{ id: 'c1', reason: 'revalidation_unprepared' }]);
  });
});
