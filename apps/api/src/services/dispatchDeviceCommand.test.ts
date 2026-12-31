import { RESTORE_HELPER_UPDATE_REQUIRED_MESSAGE } from './backupRestoreGate';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  queueCommandMock,
  claimMock,
  releaseMock,
  sendMock,
  assertAllowedMock,
  selectMock,
  refreshMock,
  decryptMock,
  captureExceptionMock,
  inFlightMock,
  behindOlderMock,
  dispatchMock,
} = vi.hoisted(() => ({
  queueCommandMock: vi.fn(),
  claimMock: vi.fn(),
  releaseMock: vi.fn(),
  sendMock: vi.fn(),
  assertAllowedMock: vi.fn(),
  selectMock: vi.fn(),
  refreshMock: vi.fn(),
  decryptMock: vi.fn(),
  captureExceptionMock: vi.fn(),
  inFlightMock: vi.fn(),
  behindOlderMock: vi.fn(),
  dispatchMock: vi.fn(),
}));

// Devices parked in a holding org, by id. The helper's query is proven against
// Postgres in parkedCommandDelivery.integration.test.ts.
const parkedDeviceIds = vi.hoisted(() => new Set<string>());
vi.mock('./unassignedPool/deliveryEligibility', async () => ({
  ...(await vi.importActual<typeof import('./unassignedPool/deliveryEligibility')>(
    './unassignedPool/deliveryEligibility',
  )),
  isParkedDevice: vi.fn(async (_reader: unknown, deviceId: string) => parkedDeviceIds.has(deviceId)),
}));

// #13202 — the restart decision's inputs. The minimum agent version is null
// here (the decision is off); cases that need a supported agent set one.
const { resolvePolicyMock, writeAuditMock, bitlockerMin } = vi.hoisted(() => ({
  resolvePolicyMock: vi.fn(),
  writeAuditMock: vi.fn(),
  bitlockerMin: { value: null as string | null },
}));
vi.mock('@breeze/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared')>();
  return { ...actual, get BITLOCKER_SUSPEND_MIN_AGENT_VERSION() { return bitlockerMin.value; } };
});
vi.mock('./featureConfigResolver', () => ({
  resolvePatchConfigPolicyForDevice: (...a: unknown[]) => resolvePolicyMock(...a),
}));
vi.mock('./auditEvents', () => ({
  writeAuditEvent: (...a: unknown[]) => writeAuditMock(...a),
  requestLikeFromSnapshot: () => ({ req: { header: () => undefined } }),
}));

vi.mock('../db', () => ({
  db: { select: (...a: unknown[]) => selectMock(...(a as [])) },
  withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContextIsolated: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  getCurrentDbAccessContext: vi.fn(),
  runAfterDbContextCommit: vi.fn((_label: string, work: () => unknown) => { void work(); }),
}));
vi.mock('../db/schema', () => ({ devices: { id: 'devices.id' } }));
// #13624 — the requester-authority rule itself is covered in
// scriptRequesterAuthority.test.ts; here only the wiring is under test.
const outsideAuthorityMock = vi.hoisted(() => vi.fn());
vi.mock('./scriptRequesterAuthority', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./scriptRequesterAuthority')>()),
  findDevicesOutsideRequesterScriptAuthority: (...a: unknown[]) => outsideAuthorityMock(...a),
}));
vi.mock('./commandQueue', () => ({
  queueCommand: (...a: unknown[]) => queueCommandMock(...(a as [])),
}));
vi.mock('./commandDispatch', () => ({
  claimPendingCommandForDelivery: (...a: unknown[]) => claimMock(...(a as [])),
  releaseClaimedCommandDelivery: (...a: unknown[]) => releaseMock(...(a as [])),
  countInFlightCommandsForDevice: (...a: unknown[]) => inFlightMock(...(a as [])),
}));
vi.mock('./commandOlderInFlight', () => ({
  commandsBehindOlder: (...a: unknown[]) => behindOlderMock(...(a as [])),
}));
vi.mock('./commandDelivery', () => ({
  refreshPayloadForDelivery: (...a: unknown[]) => refreshMock(...(a as [])),
}));
vi.mock('./sensitiveCommandPayload', () => ({
  decryptCommandForDelivery: (...a: unknown[]) => decryptMock(...(a as [])),
  toAgentCommandFrame: (c: unknown) => c,
}));
// #4142: the push goes through the relay facade. `dispatchMock` defaults (in
// beforeEach) to a bridge over `sendMock`'s boolean, so the transport tests
// below read as "the push succeeded / failed"; the outcome tests override it.
// dispatchDisposition mirrors the real mapping (pinned in agentCommandRelay.test.ts);
// importing the real module here would load the relay's whole dependency graph.
vi.mock('./agentCommandRelay', () => ({
  dispatchCommandToAgent: (...a: unknown[]) => dispatchMock(...(a as [])),
  dispatchDisposition: (o: { status: string }) => (
    o.status === 'sent' ? 'delivered' : o.status === 'indeterminate' ? 'uncertain' : 'not_delivered'
  ),
}));
vi.mock('./sentry', () => ({
  captureException: (...a: unknown[]) => captureExceptionMock(...(a as [])),
}));
vi.mock('./partnerTrust.commands', () => ({
  assertDeviceExecuteAllowed: (...a: unknown[]) => assertAllowedMock(...(a as [])),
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

import { followUpAfterCommit } from './commandResultFollowUp';
import { dispatchDeviceCommand, dispatchDeviceCommandWithSystemPrecheck } from './dispatchDeviceCommand';
import { getCurrentDbAccessContext, withSystemDbAccessContext } from '../db';
import { tenantReadErrorByDevice, tenantStateByDevice } from '../__tests__/tenantWorkFixture';

const DEVICE = '11111111-1111-4111-8111-111111111111';
const ORG = '22222222-2222-4222-8222-222222222222';
const OTHER_ORG = '33333333-3333-4333-8333-333333333333';

function deviceRow(status: string, agentId: string | null = 'agent-1') {
  return { id: DEVICE, orgId: ORG, status, agentId };
}
function selectReturning(row: unknown) {
  selectMock.mockReturnValue({ from: () => ({ where: () => ({ limit: async () => (row ? [row] : []) }) }) });
}

describe('dispatchDeviceCommand (#5128 W1)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    parkedDeviceIds.clear();
    tenantStateByDevice.clear();
    vi.mocked(withSystemDbAccessContext).mockImplementation(async (fn) => fn());
    assertAllowedMock.mockResolvedValue(undefined);
    refreshMock.mockImplementation(async (_t: string, p: unknown) => p);
    inFlightMock.mockResolvedValue(0);
    behindOlderMock.mockResolvedValue(new Set());
    dispatchMock.mockImplementation(async (agentId: string, frame: unknown) => (
      sendMock(agentId, frame) ? { status: 'sent', via: 'local' } : { status: 'offline' }
    ));
    decryptMock.mockImplementation((c: unknown) => c);
    outsideAuthorityMock.mockResolvedValue(new Set());
    queueCommandMock.mockImplementation(async (_d, type, _p, _u, opts) => ({
      id: 'cmd-1',
      type,
      status: 'pending',
      deliverBy: opts?.deliverBy,
      submittedOrgId: opts?.submittedOrgId,
    }));
  });

  // #12321 — only the server's own restart rules may ask an agent to suspend
  // BitLocker. Refused before the device read, for every type and value, so a
  // client payload can never reach the table with the key.
  it.each([
    ['reboot', { suspendBitLocker: true }],
    ['schedule_reboot', { delayMinutes: 15, suspendBitLocker: false }],
    ['script', { suspendBitLocker: true }],
  ])('#12321: refuses a %s payload carrying suspendBitLocker and writes no row', async (type, payload) => {
    selectReturning(deviceRow('online'));
    const res = await dispatchDeviceCommand({ deviceId: DEVICE, type, payload });
    expect(res).toMatchObject({ ok: false, code: 'bitlocker_suspend_not_allowed' });
    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(selectMock).not.toHaveBeenCalled();
  });

  // #13624 — a `script` command whose requester the delivery check would cancel
  // for is refused here, before the row exists (fleet remediation script runs).
  it('#13624: refuses a script command whose requester holds no authority over the device; writes no row', async () => {
    selectReturning(deviceRow('online'));
    outsideAuthorityMock.mockResolvedValueOnce(new Set([DEVICE]));
    const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'script', payload: {}, userId: 'user-1' });
    expect(res).toEqual({
      ok: false,
      code: 'requester_no_authority',
      error: expect.stringMatching(/no partner or organization membership/),
    });
    expect(outsideAuthorityMock).toHaveBeenCalledWith('user-1', [expect.objectContaining({ id: DEVICE, orgId: ORG })]);
    expect(queueCommandMock).not.toHaveBeenCalled();
  });

  it.each([
    ['a script command with no requester', 'script', undefined],
    ['a non-script command', 'reboot', 'user-1'],
  ])('#13624: does not ask about %s', async (_label, type, userId) => {
    selectReturning(deviceRow('online'));
    const res = await dispatchDeviceCommand({ deviceId: DEVICE, type, payload: {}, userId, deferDelivery: true });
    expect(res).toMatchObject({ ok: true });
    expect(outsideAuthorityMock).not.toHaveBeenCalled();
  });

  describe('#5137: the requester captured for the claim-time check', () => {
    const optsOf = () => queueCommandMock.mock.calls[0]![4] as Record<string, unknown>;
    beforeEach(() => selectReturning(deviceRow('offline')));

    it('a person\'s own queued command names the permission it needs', async () => {
      await dispatchDeviceCommand({ deviceId: DEVICE, type: 'rollback_patches', payload: {}, userId: 'user-1' });
      expect(optsOf().requester).toEqual({ permission: { resource: 'devices', action: 'execute' } });
    });

    it('and the scope of a partner session, read from the context the request holds', async () => {
      vi.mocked(getCurrentDbAccessContext).mockReturnValue({ scope: 'partner' } as never);
      await dispatchDeviceCommand({ deviceId: DEVICE, type: 'rollback_patches', payload: {}, userId: 'user-1' });
      expect(optsOf().requester).toMatchObject({ scope: 'partner' });
    });

    it('a caller outside the request\'s context can say the scope itself', async () => {
      vi.mocked(getCurrentDbAccessContext).mockReturnValue({ scope: 'system' } as never);
      await dispatchDeviceCommand({ deviceId: DEVICE, type: 'system_cleanup_run', payload: {}, userId: 'user-1', requesterScope: 'partner' });
      expect(optsOf().requester).toMatchObject({ scope: 'partner' });
      expect(optsOf()).not.toHaveProperty('requesterScope');
    });

    it.each([
      ['no requester', { type: 'rollback_patches' }],
      ['an AI origin', { type: 'rollback_patches', userId: 'user-1', aiOrigin: { kind: 'ai_assistant' as const } }],
      ['a requester who is not acting in a session', { type: 'rollback_patches', userId: 'user-1', requesterSession: false }],
      ['a type with its own requester check', { type: 'reboot', userId: 'user-1' }],
    ])('%s: nothing is captured, the row keeps the checks it had', async (_label, input) => {
      await dispatchDeviceCommand({ deviceId: DEVICE, payload: {}, ...input });
      expect(optsOf()).not.toHaveProperty('requester');
      // The flag is consumed here; it never reaches the queue.
      expect(optsOf()).not.toHaveProperty('requesterSession');
    });

    it('a command that may not wait for an offline device captures nothing', async () => {
      selectReturning(deviceRow('online'));
      await dispatchDeviceCommand({ deviceId: DEVICE, type: 'kill_process', payload: {}, userId: 'user-1', deferDelivery: true });
      expect(optsOf()).not.toHaveProperty('requester');
    });
  });

  describe('#13202: the BitLocker restart decision', () => {
    const WINDOWS = { ...deviceRow('online'), osType: 'windows', agentVersion: '0.140.0', hostname: 'pc-1' };
    beforeEach(() => {
      bitlockerMin.value = '0.140.0';
      resolvePolicyMock.mockResolvedValue({ settings: { rebootSuspendBitLocker: true } });
    });

    it('the fence still refuses a client payload carrying the key, with the policy on', async () => {
      selectReturning(WINDOWS);
      const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'reboot', payload: { suspendBitLocker: true } });
      expect(res).toMatchObject({ ok: false, code: 'bitlocker_suspend_not_allowed' });
      expect(queueCommandMock).not.toHaveBeenCalled();
      expect(resolvePolicyMock).not.toHaveBeenCalled();
    });

    it('policy on + supported Windows agent: queued with the server option, delivered with the key', async () => {
      selectReturning(WINDOWS);
      claimMock.mockResolvedValue({ status: 'claimed', executedAt: new Date(), agentId: 'agent-1' });
      sendMock.mockReturnValue(true);
      const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'reboot', payload: { delay: 0 } });
      expect(res).toMatchObject({ ok: true, delivery: 'delivered' });
      // The caller's payload goes in untouched; queueCommand adds the key behind its own fence.
      expect(queueCommandMock).toHaveBeenCalledWith(
        DEVICE, 'reboot', { delay: 0 }, undefined, expect.objectContaining({ bitlockerSuspend: true }),
      );
      // The push carries the key the row carries.
      expect(refreshMock).toHaveBeenCalledWith('reboot', { delay: 0, suspendBitLocker: true }, expect.anything());
    });

    it('policy on + old agent: refused with the minimum, nothing queued', async () => {
      selectReturning({ ...WINDOWS, agentVersion: '0.139.0' });
      const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'schedule_reboot', payload: { delayMinutes: 15 } });
      expect(res).toEqual({
        ok: false,
        code: 'bitlocker_agent_too_old',
        error: expect.stringMatching(/0\.140\.0/),
        agentVersion: '0.139.0',
        minAgentVersion: '0.140.0',
      });
      expect(queueCommandMock).not.toHaveBeenCalled();
    });

    it.each(['reboot', 'reboot_safe_mode'])('policy on: %s with a delay is refused, nothing queued', async (type) => {
      selectReturning(WINDOWS);
      const res = await dispatchDeviceCommand({ deviceId: DEVICE, type, payload: { delay: 5 } });
      expect(res).toEqual({ ok: false, code: 'bitlocker_suspend_delay', error: expect.stringMatching(/without a delay/) });
      expect(queueCommandMock).not.toHaveBeenCalled();
    });

    it('policy on: schedule_reboot with delayMinutes is allowed and suspended', async () => {
      selectReturning(WINDOWS);
      const res = await dispatchDeviceCommand({
        deviceId: DEVICE, type: 'schedule_reboot', payload: { delayMinutes: 15 }, deferDelivery: true,
      });
      expect(res).toMatchObject({ ok: true });
      expect(queueCommandMock).toHaveBeenCalledWith(
        DEVICE, 'schedule_reboot', { delayMinutes: 15 }, undefined, expect.objectContaining({ bitlockerSuspend: true }),
      );
    });

    it('the policy read throws: restarted as today, one audit entry, nothing throws', async () => {
      selectReturning(WINDOWS);
      resolvePolicyMock.mockRejectedValue(new Error('redis down'));
      const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'reboot', payload: { delay: 5 }, deferDelivery: true });
      expect(res).toMatchObject({ ok: true });
      const opts = queueCommandMock.mock.calls[0]![4] as Record<string, unknown>;
      expect(opts.bitlockerSuspend).toBeUndefined();
      expect(writeAuditMock).toHaveBeenCalledTimes(1);
      expect(writeAuditMock.mock.calls[0]![1]).toMatchObject({ action: 'device.reboot.bitlocker_policy_unavailable' });
    });

    it('policy off: never asks for a suspend (no option, never a false key)', async () => {
      selectReturning(WINDOWS);
      resolvePolicyMock.mockResolvedValue({ settings: { rebootSuspendBitLocker: false } });
      await dispatchDeviceCommand({ deviceId: DEVICE, type: 'reboot', payload: {}, deferDelivery: true });
      const [, , payload, , opts] = queueCommandMock.mock.calls[0]!;
      expect(payload).toEqual({});
      expect((opts as Record<string, unknown>).bitlockerSuspend).toBeUndefined();
    });

    it('null minimum: restarts go out as today, nothing refused, policy not read', async () => {
      bitlockerMin.value = null;
      selectReturning({ ...WINDOWS, agentVersion: '0.1.0' });
      const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'reboot', payload: { delay: 5 }, deferDelivery: true });
      expect(res).toMatchObject({ ok: true });
      expect(queueCommandMock).toHaveBeenCalledWith(DEVICE, 'reboot', { delay: 5 }, undefined, expect.anything());
      expect((queueCommandMock.mock.calls[0]![4] as Record<string, unknown>).bitlockerSuspend).toBeUndefined();
      expect(resolvePolicyMock).not.toHaveBeenCalled();
    });

    // #13203: the operator's one-restart choice.
    it('none on a reboot reaches the decision: queued with no suspend option, key absent, policy not read', async () => {
      selectReturning(WINDOWS);
      const res = await dispatchDeviceCommand({
        deviceId: DEVICE, type: 'reboot', payload: {}, bitLockerChoice: 'none', deferDelivery: true,
      });
      expect(res).toMatchObject({ ok: true });
      const [, , payload, , opts] = queueCommandMock.mock.calls[0]!;
      expect(payload).toEqual({});
      expect((opts as Record<string, unknown>).bitlockerSuspend).toBeUndefined();
      // The choice is consumed here; it never reaches the queue.
      expect(JSON.stringify(opts)).not.toContain('bitLockerChoice');
      expect(resolvePolicyMock).not.toHaveBeenCalled();
    });

    it('policy choice on a reboot still follows the policy', async () => {
      selectReturning(WINDOWS);
      await dispatchDeviceCommand({
        deviceId: DEVICE, type: 'reboot', payload: {}, bitLockerChoice: 'policy', deferDelivery: true,
      });
      expect(queueCommandMock.mock.calls[0]![4]).toEqual(expect.objectContaining({ bitlockerSuspend: true }));
      expect(JSON.stringify(queueCommandMock.mock.calls[0]![4])).not.toContain('bitLockerChoice');
    });

    it.each(['none', 'policy'] as const)('refuses the choice %s on a non-restart type', async (choice) => {
      selectReturning(WINDOWS);
      const res = await dispatchDeviceCommand({
        deviceId: DEVICE, type: 'refresh_inventory', payload: {}, bitLockerChoice: choice,
      });
      expect(res).toMatchObject({ ok: false, code: 'bitlocker_choice_not_applicable' });
      expect(queueCommandMock).not.toHaveBeenCalled();
    });

    it.each(['none', 'policy'] as const)('refuses the choice %s on schedule_reboot (policy only)', async (choice) => {
      selectReturning(WINDOWS);
      const res = await dispatchDeviceCommand({
        deviceId: DEVICE, type: 'schedule_reboot', payload: {}, bitLockerChoice: choice,
      });
      expect(res).toMatchObject({ ok: false, code: 'bitlocker_choice_not_applicable' });
      expect(queueCommandMock).not.toHaveBeenCalled();
    });

    it.each(['none', 'policy'] as const)('refuses the choice %s when an AI decided the command', async (choice) => {
      selectReturning(WINDOWS);
      const res = await dispatchDeviceCommand({
        deviceId: DEVICE,
        type: 'reboot',
        payload: {},
        bitLockerChoice: choice,
        aiOrigin: { kind: 'ai_agent', id: 'agent-1' } as never,
      });
      expect(res).toMatchObject({ ok: false, code: 'bitlocker_choice_not_applicable' });
      expect(queueCommandMock).not.toHaveBeenCalled();
    });

    it('a non-restart command never reads the policy', async () => {
      selectReturning(WINDOWS);
      await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory', payload: {}, deferDelivery: true });
      expect(resolvePolicyMock).not.toHaveBeenCalled();
    });

    it('decides after the other refusals: a trust denial is reported, not the agent version', async () => {
      selectReturning({ ...WINDOWS, agentVersion: '0.1.0' });
      const { TrustDeniedError } = await import('./partnerTrust.commands');
      assertAllowedMock.mockRejectedValueOnce(
        new (TrustDeniedError as any)('TRUST_RESTRICTED', 'partner_suspended', DEVICE, 'reboot'),
      );
      const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'reboot', payload: {} });
      expect(res).toMatchObject({ ok: false, code: 'trust_denied' });
      expect(resolvePolicyMock).not.toHaveBeenCalled();
    });
  });

  it('#12321: dispatches a restart without the key as before', async () => {
    selectReturning(deviceRow('online'));
    // deferDelivery: this case is about admission, not the push leg.
    const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'reboot', payload: { delay: 0 }, deferDelivery: true });
    expect(res).toMatchObject({ ok: true });
    expect(queueCommandMock).toHaveBeenCalledWith(DEVICE, 'reboot', { delay: 0 }, undefined, expect.anything());
  });

  it('system precheck commits the queued command before claiming or pushing', async () => {
    let depth = 0;
    vi.mocked(withSystemDbAccessContext).mockImplementation(async (fn) => {
      depth++;
      try { return await fn(); } finally { depth--; }
    });
    selectMock.mockImplementation(() => {
      expect(depth).toBe(1);
      return { from: () => ({ where: () => ({ limit: async () => [deviceRow('online')] }) }) };
    });
    assertAllowedMock.mockImplementation(async () => { expect(depth).toBe(1); });
    queueCommandMock.mockImplementation(async () => {
      expect(depth).toBe(1);
      return { id: 'cmd-1', status: 'pending' };
    });
    claimMock.mockImplementation(async () => {
      expect(depth).toBe(0);
      return { status: 'claimed', id: 'cmd-1', executedAt: new Date() };
    });
    sendMock.mockImplementation(() => { expect(depth).toBe(0); return true; });
    const result = await dispatchDeviceCommandWithSystemPrecheck({
      deviceId: DEVICE, type: 'system_cleanup_run', expectedOrgId: ORG,
    });
    expect(result.ok && result.delivery).toBe('delivered');
    expect(sendMock).toHaveBeenCalledOnce();
  });

  it('system precheck preserves the persisted command when post-commit claiming fails', async () => {
    selectReturning(deviceRow('online'));
    const failure = new Error('claim connection lost');
    claimMock.mockRejectedValue(failure);
    const result = await dispatchDeviceCommandWithSystemPrecheck({
      deviceId: DEVICE, type: 'system_cleanup_run', expectedOrgId: ORG,
    });
    expect(result).toMatchObject({ ok: true, command: { id: 'cmd-1' }, delivery: 'queued_live' });
    expect(result.ok && result.deliverBy).toBeInstanceOf(Date);
    expect(captureExceptionMock).toHaveBeenCalledWith(failure);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('system precheck rejects a cross-org device without queueing', async () => {
    selectReturning(deviceRow('online'));
    const result = await dispatchDeviceCommandWithSystemPrecheck({
      deviceId: DEVICE, type: 'system_cleanup_run', expectedOrgId: OTHER_ORG,
    });
    expect(result).toMatchObject({ ok: false, code: 'device_not_found' });
    expect(queueCommandMock).not.toHaveBeenCalled();
  });

  it('system precheck refuses a held transaction before lookup or transport', async () => {
    vi.mocked(getCurrentDbAccessContext).mockReturnValue({ scope: 'system', orgId: null, accessibleOrgIds: [], userId: null });
    await expect(dispatchDeviceCommandWithSystemPrecheck({
      deviceId: DEVICE, type: 'system_cleanup_run', expectedOrgId: ORG,
    })).rejects.toThrow('requires no ambient DB context');
    expect(selectMock).not.toHaveBeenCalled();
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('offline device + queue policy → row persisted with deliver_by and submitted_org_id, delivery=queued_offline', async () => {
    selectReturning(deviceRow('offline'));
    const before = Date.now();
    const res = await dispatchDeviceCommand({
      deviceId: DEVICE,
      type: 'refresh_inventory',
      offlinePolicy: { kind: 'queue', deliverWithinMs: 3_600_000 },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.delivery).toBe('queued_offline');
    expect(res.deliverBy!.getTime()).toBeGreaterThanOrEqual(before + 3_600_000);
    const opts = queueCommandMock.mock.calls[0]![4] as { deliverBy: Date; submittedOrgId: string };
    expect(opts.submittedOrgId).toBe(ORG);
    expect(opts.deliverBy).toBeInstanceOf(Date);
    expect(sendMock).not.toHaveBeenCalled();
    expect(claimMock).not.toHaveBeenCalled();
  });

  it('a policy with a time stores exactly that time, however late the command is queued', async () => {
    selectReturning(deviceRow('offline'));
    const deliverBy = new Date('2027-11-07T05:55:00.123Z');
    const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'software_install', offlinePolicy: { kind: 'queue', deliverBy } });
    expect(res.ok && res.deliverBy).toEqual(deliverBy);
    expect((queueCommandMock.mock.calls[0]![4] as { deliverBy: Date }).deliverBy).toEqual(deliverBy);
  });

  it('offline device + reject policy → device_offline error, no row written', async () => {
    selectReturning(deviceRow('offline'));
    const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'list_processes' });
    expect(res).toMatchObject({ ok: false, code: 'device_offline', error: 'Device is offline, cannot execute command' });
    expect(queueCommandMock).not.toHaveBeenCalled();
  });

  it('online device → claim + push, delivery=delivered, and the row still carries a deadline', async () => {
    selectReturning(deviceRow('online'));
    const executedAt = new Date();
    claimMock.mockResolvedValue({ status: 'claimed', id: 'cmd-1', executedAt });
    sendMock.mockReturnValue(true);
    const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory' });
    expect(res.ok && res.delivery).toBe('delivered');
    expect(res.ok && res.command.status).toBe('sent');
    expect((queueCommandMock.mock.calls[0]![4] as { deliverBy: Date }).deliverBy).toBeInstanceOf(Date);
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it('pushes to the agent id read in the claim, not the device row read before it (#8318 §6.4)', async () => {
    selectReturning(deviceRow('online', 'agent-1')); // read before the claim
    // A reattach / re-enroll committed between that read and the claim.
    claimMock.mockResolvedValue({ status: 'claimed', id: 'cmd-1', executedAt: new Date(), agentId: 'agent-after-reattach' });
    sendMock.mockReturnValue(true);
    const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory' });
    expect(res.ok && res.delivery).toBe('delivered');
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock.mock.calls[0]![0]).toBe('agent-after-reattach');
  });

  it('pushes the payload the claim narrowed, not the one it queued', async () => {
    selectReturning(deviceRow('online'));
    claimMock.mockResolvedValue({ status: 'claimed', id: 'cmd-1', executedAt: new Date(), agentId: 'agent-1', payload: { kept: true } });
    sendMock.mockReturnValue(true);
    await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory', payload: { kept: true, leftOut: true } });
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock.mock.calls[0]![1]).toMatchObject({ payload: { kept: true } });
    expect(sendMock.mock.calls[0]![1].payload).not.toHaveProperty('leftOut');
  });

  it('a push the claim cancels is reported as cancelled with its reason, not queued_live', async () => {
    selectReturning(deviceRow('online'));
    claimMock.mockResolvedValue({ status: 'cancelled', id: 'cmd-1', reason: 'device_moved_org' });
    const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory' });
    expect(res).toMatchObject({ ok: true, delivery: 'cancelled', cancelReason: 'device_moved_org' });
    expect(res.ok && res.command.status).toBe('cancelled');
    expect(sendMock).not.toHaveBeenCalled();
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it('a push the claim holds stays queued_live for the heartbeat', async () => {
    selectReturning(deviceRow('online'));
    claimMock.mockResolvedValue({ status: 'held', id: 'cmd-1', reason: 'claim_lock_conflict' });
    const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory' });
    expect(res.ok && res.delivery).toBe('queued_live');
    expect(sendMock).not.toHaveBeenCalled();
  });

  describe('deferDelivery (#7187)', () => {
    it('persists the row but neither claims nor pushes until deliver() runs', async () => {
      selectReturning(deviceRow('online'));
      const executedAt = new Date();
      claimMock.mockResolvedValue({ status: 'claimed', id: 'cmd-1', executedAt });
      sendMock.mockReturnValue(true);

      const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory', deferDelivery: true });

      expect(queueCommandMock).toHaveBeenCalledTimes(1);
      expect(claimMock).not.toHaveBeenCalled();
      expect(sendMock).not.toHaveBeenCalled();
      expect(res.ok && res.delivery).toBe('queued_live');
      const deliver = res.ok ? res.deliver : undefined;
      expect(typeof deliver).toBe('function');

      const delivered = await deliver!();

      expect(claimMock).toHaveBeenCalledWith('cmd-1');
      expect(sendMock).toHaveBeenCalledTimes(1);
      expect(delivered.ok && delivered.delivery).toBe('delivered');
    });

    it('an offline device gets no continuation — there is nothing to push', async () => {
      selectReturning(deviceRow('offline'));
      const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory', deferDelivery: true });
      expect(res.ok && res.delivery).toBe('queued_offline');
      expect(res.ok && res.deliver).toBeUndefined();
    });

    it('a device with no agent socket gets no continuation', async () => {
      selectReturning(deviceRow('online', null));
      const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory', deferDelivery: true });
      expect(res.ok && res.delivery).toBe('queued_live');
      expect(res.ok && res.deliver).toBeUndefined();
    });

    it('a deliver() whose transport throws resolves queued_live instead of rejecting (the row is committed)', async () => {
      selectReturning(deviceRow('online'));
      claimMock.mockRejectedValue(new Error('pool exhausted'));
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory', deferDelivery: true });
      const delivered = await (res.ok ? res.deliver! : async () => { throw new Error('no deliver'); })();

      expect(delivered.ok && delivered.delivery).toBe('queued_live');
      expect(delivered.ok && delivered.command.id).toBe('cmd-1');
      expect(captureExceptionMock).toHaveBeenCalled();
      // #14401: no caller sees this failure, so the log line names the command.
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('delivery after commit failed'), {
        commandId: 'cmd-1', type: 'refresh_inventory', deviceId: DEVICE, error: 'pool exhausted',
      });
      errorSpy.mockRestore();
    });

    it('a deliver() whose relay is unconfirmed resolves indeterminate and keeps the claim (#4142)', async () => {
      selectReturning(deviceRow('online'));
      claimMock.mockResolvedValue({ status: 'claimed', id: 'cmd-1', executedAt: new Date(), agentId: 'agent-1' });
      dispatchMock.mockResolvedValue({ status: 'indeterminate' });

      const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory', deferDelivery: true });
      const delivered = await (res.ok ? res.deliver! : async () => { throw new Error('no deliver'); })();

      expect(delivered.ok && delivered.delivery).toBe('indeterminate');
      expect(releaseMock).not.toHaveBeenCalled();
    });

    it('without deferDelivery the immediate push is unchanged and carries no continuation', async () => {
      selectReturning(deviceRow('online'));
      claimMock.mockResolvedValue({ status: 'claimed', id: 'cmd-1', executedAt: new Date() });
      sendMock.mockReturnValue(true);
      const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory' });
      expect(res.ok && res.delivery).toBe('delivered');
      expect(res.ok && res.deliver).toBeUndefined();
    });
  });

  it('online device, push fails → claim released, delivery=queued_live', async () => {
    selectReturning(deviceRow('online'));
    const executedAt = new Date();
    claimMock.mockResolvedValue({ status: 'claimed', id: 'cmd-1', executedAt });
    sendMock.mockReturnValue(false);
    const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory' });
    expect(res.ok && res.delivery).toBe('queued_live');
    expect(releaseMock).toHaveBeenCalledWith('cmd-1', executedAt, 'later');
  });

  describe('the note that a send of an install was tried', () => {
    const executedAt = new Date('2026-11-08T12:00:00Z');
    beforeEach(() => {
      selectReturning(deviceRow('online'));
      claimMock.mockResolvedValue({ status: 'claimed', id: 'cmd-1', executedAt, agentId: 'agent-1' });
    });

    // `expired`: the relay to a process that has ended was withdrawn.
    it.each(['offline', 'expired', 'owner_mismatch', 'infrastructure_error'])('is written when the send answers %s', async (status) => {
      dispatchMock.mockResolvedValue({ status });
      await dispatchDeviceCommand({ deviceId: DEVICE, type: 'software_install' });
      expect(releaseMock.mock.calls).toEqual([['cmd-1', executedAt, 'later', { sentOnce: true }]]);
    });

    it('is not written when the payload could not be decrypted: nothing was sent', async () => {
      decryptMock.mockReturnValue(null);
      await dispatchDeviceCommand({ deviceId: DEVICE, type: 'software_install' });
      expect(dispatchMock).not.toHaveBeenCalled();
      expect(releaseMock.mock.calls).toEqual([['cmd-1', executedAt, 'later']]);
    });

    it('is not written for another type, whose open command reads as before', async () => {
      dispatchMock.mockResolvedValue({ status: 'offline' });
      await dispatchDeviceCommand({ deviceId: DEVICE, type: 'script' });
      expect(releaseMock.mock.calls).toEqual([['cmd-1', executedAt, 'later']]);
    });
  });

  describe('facade outcomes (#4142 W1.T2)', () => {
    const executedAt = new Date('2026-11-08T12:00:00Z');
    beforeEach(() => {
      selectReturning(deviceRow('online'));
      claimMock.mockResolvedValue({ status: 'claimed', id: 'cmd-1', executedAt, agentId: 'agent-1' });
    });

    it('sent → delivery delivered, claim kept', async () => {
      dispatchMock.mockResolvedValue({ status: 'sent', via: 'relay' });
      const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory' });
      expect(res.ok && res.delivery).toBe('delivered');
      expect(releaseMock).not.toHaveBeenCalled();
    });

    it('indeterminate → delivery indeterminate, command.status sent, releaseClaimedCommandDelivery not called', async () => {
      dispatchMock.mockResolvedValue({ status: 'indeterminate' });
      const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory' });
      expect(res.ok && res.delivery).toBe('indeterminate');
      expect(res.ok && res.command.status).toBe('sent');
      expect(res.ok && res.command.executedAt).toBe(executedAt);
      expect(releaseMock).not.toHaveBeenCalled();
    });

    it('offline → release called, delivery queued_live', async () => {
      dispatchMock.mockResolvedValue({ status: 'offline' });
      const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory' });
      expect(res.ok && res.delivery).toBe('queued_live');
      expect(releaseMock).toHaveBeenCalledWith('cmd-1', executedAt, 'later');
    });

    it('infrastructure_error (e.g. relay refused inside a held DB context) → release called, delivery queued_live', async () => {
      dispatchMock.mockResolvedValue({ status: 'infrastructure_error', message: 'relay refused inside a held DB context' });
      const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory' });
      expect(res.ok && res.delivery).toBe('queued_live');
      expect(releaseMock).toHaveBeenCalledWith('cmd-1', executedAt, 'later');
    });

    // A throw must never strand the claim AND must never release it: the frame
    // may have reached the agent, so a release could deliver it twice.
    it('a rejected dispatch → claim kept, no throw to the caller, delivery indeterminate', async () => {
      dispatchMock.mockRejectedValue(new Error('facade contract violated'));
      const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory' });
      expect(res.ok && res.delivery).toBe('indeterminate');
      expect(releaseMock).not.toHaveBeenCalled();
      expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    });
  });

  it('online device with no agent socket → queued_live, never pushed', async () => {
    selectReturning(deviceRow('online', null));
    const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory' });
    expect(res.ok && res.delivery).toBe('queued_live');
    expect(claimMock).not.toHaveBeenCalled();
  });

  it('preferHeartbeat skips the socket push even when connected', async () => {
    selectReturning(deviceRow('online'));
    const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory', preferHeartbeat: true });
    expect(res.ok && res.delivery).toBe('queued_live');
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('runs the delivery refresher before decrypt on the enqueue-time push', async () => {
    selectReturning(deviceRow('online'));
    const executedAt = new Date();
    claimMock.mockResolvedValue({ status: 'claimed', id: 'cmd-1', executedAt });
    sendMock.mockReturnValue(true);
    refreshMock.mockResolvedValue({ s3Key: 'k', downloadUrl: 'https://fresh.example' });
    await dispatchDeviceCommand({
      deviceId: DEVICE,
      type: 'software_install',
      payload: { s3Key: 'k', downloadUrl: 'https://stale.example' },
    });
    // The refresher is told which command and claim it is preparing, so a
    // refusal can expire exactly this claim and nothing else.
    expect(refreshMock).toHaveBeenCalledWith(
      'software_install',
      { s3Key: 'k', downloadUrl: 'https://stale.example' },
      { commandId: 'cmd-1', deviceId: DEVICE, type: 'software_install', claimedAt: executedAt },
    );
    expect(decryptMock.mock.calls[0]![0]).toMatchObject({ payload: { downloadUrl: 'https://fresh.example' } });
  });

  it('a refresher failure releases the claim instead of pushing a stale payload', async () => {
    selectReturning(deviceRow('online'));
    const executedAt = new Date();
    claimMock.mockResolvedValue({ status: 'claimed', id: 'cmd-1', executedAt });
    refreshMock.mockResolvedValue(null);
    const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'software_install', payload: { s3Key: 'k' } });
    expect(sendMock).not.toHaveBeenCalled();
    expect(releaseMock).toHaveBeenCalledWith('cmd-1', executedAt, 'later');
    expect(res.ok && res.delivery).toBe('queued_live');
  });

  it('expectedOrgId mismatch → device_not_found (never leaks existence)', async () => {
    selectReturning(deviceRow('online'));
    const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory', expectedOrgId: OTHER_ORG });
    expect(res).toMatchObject({ ok: false, code: 'device_not_found' });
    expect(queueCommandMock).not.toHaveBeenCalled();
  });

  it('missing device → device_not_found', async () => {
    selectReturning(null);
    const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory' });
    expect(res).toMatchObject({ ok: false, code: 'device_not_found', error: 'Device not found' });
  });

  it('decommissioned device → device_decommissioned regardless of policy, with the legacy error text', async () => {
    selectReturning(deviceRow('decommissioned'));
    const res = await dispatchDeviceCommand({
      deviceId: DEVICE,
      type: 'refresh_inventory',
      offlinePolicy: { kind: 'queue', deliverWithinMs: 1000 },
    });
    expect(res).toMatchObject({
      ok: false,
      code: 'device_decommissioned',
      error: 'Device is decommissioned, cannot execute command',
    });
    expect(queueCommandMock).not.toHaveBeenCalled();
  });

  it('trust denial → trust_denied with the capability/reason payload, no row', async () => {
    selectReturning(deviceRow('online'));
    const { TrustDeniedError } = await import('./partnerTrust.commands');
    assertAllowedMock.mockRejectedValue(
      new TrustDeniedError('TRUST_RESTRICTED', 'partner_suspended', DEVICE, 'refresh_inventory')
    );
    const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory' });
    expect(res).toMatchObject({
      ok: false,
      code: 'trust_denied',
      trust: { capability: 'device_execute', reason: 'partner_suspended' },
    });
    expect(queueCommandMock).not.toHaveBeenCalled();
  });

  it('refuses a storage-destination read to a device whose backup helper predates storage sessions, writing no row', async () => {
    selectReturning({ ...deviceRow('online'), backupReadProtocolVersion: 0 });
    const res = await dispatchDeviceCommand({
      deviceId: DEVICE,
      type: 'backup_restore',
      payload: { snapshotId: 'snap-1', provider: 's3', providerConfigRef: { configId: 'c', orgId: ORG } },
    });
    expect(res).toMatchObject({ ok: false, code: 'backup_helper_update_required' });
    expect(res.ok ? '' : res.error).toMatch(/^Update the Breeze agent on this device/);
    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(claimMock).not.toHaveBeenCalled();
  });

  it('queues a storage-destination read to a device whose backup helper supports storage sessions', async () => {
    selectReturning({ ...deviceRow('online'), backupReadProtocolVersion: 1, backupIntegrityProtocolVersion: 2 });
    claimMock.mockResolvedValue({ status: 'claimed', id: 'cmd-1', executedAt: new Date() });
    sendMock.mockReturnValue(true);
    const res = await dispatchDeviceCommand({
      deviceId: DEVICE,
      type: 'backup_restore',
      payload: { snapshotId: 'snap-1', provider: 's3', providerConfigRef: { configId: 'c', orgId: ORG } },
    });
    expect(res.ok).toBe(true);
    expect(queueCommandMock).toHaveBeenCalledTimes(1);
  });

  it('refuses a backup to S3 storage to a device whose backup helper predates brokered writes, writing no row', async () => {
    selectReturning({ ...deviceRow('online'), backupReadProtocolVersion: 1, backupWriteProtocolVersion: 0 });
    const res = await dispatchDeviceCommand({
      deviceId: DEVICE,
      type: 'hyperv_backup',
      payload: { jobId: 'job-1', provider: 's3', providerConfigRef: { configId: 'c', orgId: ORG } },
    });
    expect(res).toMatchObject({ ok: false, code: 'backup_helper_update_required' });
    expect(res.ok ? '' : res.error).toMatch(/^Update the Breeze agent on this device, then try again\. Backups now require/);
    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(claimMock).not.toHaveBeenCalled();
  });

  it('refuses a Hyper-V backup with a staging location to a protocol-1 helper, writing no row (#13128)', async () => {
    selectReturning({ ...deviceRow('online'), backupReadProtocolVersion: 1, backupWriteProtocolVersion: 1, backupIntegrityProtocolVersion: 2 });
    const res = await dispatchDeviceCommand({
      deviceId: DEVICE,
      type: 'hyperv_backup',
      payload: { jobId: 'job-1', provider: 's3', providerConfigRef: { configId: 'c', orgId: ORG }, vmName: 'vm', stagingDir: 'D:\\S' },
    });
    expect(res).toMatchObject({ ok: false, code: 'backup_helper_update_required' });
    expect(res.ok ? '' : res.error).toMatch(/This device's backup policy sets a Hyper-V staging location/);
    expect(queueCommandMock).not.toHaveBeenCalled();
  });

  it('refuses a checkpoint-method Hyper-V backup to a helper reporting capability 0, writing no row (#13125 W05a)', async () => {
    selectReturning({
      ...deviceRow('online'),
      backupReadProtocolVersion: 1,
      backupWriteProtocolVersion: 2,
      backupIntegrityProtocolVersion: 2,
      backupHypervCheckpointProtocolVersion: 0,
    });
    const res = await dispatchDeviceCommand({
      deviceId: DEVICE,
      type: 'hyperv_backup',
      payload: { jobId: 'job-1', provider: 's3', providerConfigRef: { configId: 'c', orgId: ORG }, vmName: 'vm', backupMethod: 'checkpoint' },
    });
    expect(res).toMatchObject({ ok: false, code: 'backup_helper_update_required' });
    expect(res.ok ? '' : res.error).toMatch(/This Hyper-V backup uses the checkpoint method/);
    expect(queueCommandMock).not.toHaveBeenCalled();
  });

  it('refuses a restore of a hyperv_checkpoint snapshot to a helper reporting capability 0 (#13125 W05a)', async () => {
    selectReturning({
      ...deviceRow('online'),
      backupReadProtocolVersion: 1,
      backupWriteProtocolVersion: 2,
      backupIntegrityProtocolVersion: 2,
      backupHypervCheckpointProtocolVersion: 0,
    });
    const res = await dispatchDeviceCommand({
      deviceId: DEVICE,
      type: 'hyperv_restore',
      payload: { snapshotId: 'snap-1', backupKind: 'hyperv_checkpoint', vmName: 'vm' },
    });
    expect(res).toMatchObject({ ok: false, code: 'backup_helper_update_required' });
    expect(res.ok ? '' : res.error).toMatch(/This Hyper-V backup uses the checkpoint method/);
    expect(queueCommandMock).not.toHaveBeenCalled();
  });

  it('queues a backup to S3 storage for a device that has not reported its helper yet', async () => {
    selectReturning({ ...deviceRow('online'), backupReadProtocolVersion: null, backupWriteProtocolVersion: null });
    claimMock.mockResolvedValue({ status: 'claimed', id: 'cmd-1', executedAt: new Date() });
    sendMock.mockReturnValue(true);
    const res = await dispatchDeviceCommand({
      deviceId: DEVICE,
      type: 'mssql_backup',
      payload: { jobId: 'job-1', provider: 's3', providerConfigRef: { configId: 'c', orgId: ORG } },
    });
    expect(res.ok).toBe(true);
    expect(queueCommandMock).toHaveBeenCalledTimes(1);
  });

  it('queues a backup to S3 storage to a helper that reports brokered writes', async () => {
    selectReturning({ ...deviceRow('online'), backupReadProtocolVersion: 1, backupWriteProtocolVersion: 1 });
    claimMock.mockResolvedValue({ status: 'claimed', id: 'cmd-1', executedAt: new Date() });
    sendMock.mockReturnValue(true);
    const res = await dispatchDeviceCommand({
      deviceId: DEVICE,
      type: 'mssql_backup',
      payload: { jobId: 'job-1', provider: 's3', providerConfigRef: { configId: 'c', orgId: ORG } },
    });
    expect(res.ok).toBe(true);
  });

  it('queues a local-destination restore to any helper that checks attestations, whatever its storage protocol', async () => {
    selectReturning({ ...deviceRow('online'), backupReadProtocolVersion: 0, backupIntegrityProtocolVersion: 2 });
    claimMock.mockResolvedValue({ status: 'claimed', id: 'cmd-1', executedAt: new Date() });
    sendMock.mockReturnValue(true);
    const res = await dispatchDeviceCommand({
      deviceId: DEVICE,
      type: 'backup_restore',
      payload: { snapshotId: 'snap-1', provider: 'local', providerConfigRef: { configId: 'c', orgId: ORG } },
    });
    expect(res.ok).toBe(true);
  });

  it.each([
    ['backup_restore', 1, { snapshotId: 'snap-1', provider: 's3', providerConfigRef: { configId: 'c', orgId: ORG } }],
    ['backup_restore', 0, { snapshotId: 'snap-1', provider: 'local', providerConfigRef: { configId: 'c', orgId: ORG } }],
    ['vm_instant_boot', 1, { snapshotId: 'snap-1', vmName: 'vm1' }],
    ['bare_metal_rebuild', 1, { recoveryId: 'r1' }],
  ] as const)('refuses %s to a helper below integrity protocol 2 (reports %s), writing no row', async (type, protocol, payload) => {
    selectReturning({ ...deviceRow('online'), backupReadProtocolVersion: 1, backupIntegrityProtocolVersion: protocol });
    const res = await dispatchDeviceCommand({ deviceId: DEVICE, type, payload });
    expect(res).toMatchObject({ ok: false, code: 'backup_helper_update_required', error: RESTORE_HELPER_UPDATE_REQUIRED_MESSAGE });
    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(claimMock).not.toHaveBeenCalled();
  });

  it('queues a privileged restore for a device that has not reported its helper yet (delivery waits for the report)', async () => {
    selectReturning({ ...deviceRow('online'), backupReadProtocolVersion: null, backupIntegrityProtocolVersion: null });
    claimMock.mockResolvedValue({ status: 'claimed', id: 'cmd-1', executedAt: new Date() });
    sendMock.mockReturnValue(true);
    const res = await dispatchDeviceCommand({
      deviceId: DEVICE,
      type: 'backup_restore',
      payload: { snapshotId: 'snap-1', provider: 's3', providerConfigRef: { configId: 'c', orgId: ORG } },
    });
    expect(res.ok).toBe(true);
  });

  it('never refuses read-only validation on integrity grounds', async () => {
    selectReturning({ ...deviceRow('online'), backupReadProtocolVersion: 1, backupIntegrityProtocolVersion: 1 });
    claimMock.mockResolvedValue({ status: 'claimed', id: 'cmd-1', executedAt: new Date() });
    sendMock.mockReturnValue(true);
    const res = await dispatchDeviceCommand({
      deviceId: DEVICE,
      type: 'backup_verify',
      payload: { snapshotId: 'snap-1', provider: 's3', providerConfigRef: { configId: 'c', orgId: ORG } },
    });
    expect(res.ok).toBe(true);
  });

  it('a non-trust error from the trust check propagates rather than being swallowed', async () => {
    selectReturning(deviceRow('online'));
    assertAllowedMock.mockRejectedValue(new Error('db down'));
    await expect(dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory' })).rejects.toThrow('db down');
  });

  it('unregistered type throws before any DB read or write', async () => {
    selectReturning(deviceRow('online'));
    await expect(dispatchDeviceCommand({ deviceId: DEVICE, type: 'nope_not_real' })).rejects.toThrow(
      /COMMAND_OFFLINE_POLICY_REGISTRY/
    );
    expect(selectMock).not.toHaveBeenCalled();
    expect(queueCommandMock).not.toHaveBeenCalled();
  });

  it('a reject-policy command against an ONLINE device gets NO delivery deadline', async () => {
    // #5128 review round 2 (J): the 5-minute race grace used to be stamped
    // here, which cut the pending window for every reject caller — including
    // watchdog-targeted `update_agent`/`restart_agent` and barrier-held
    // reboots — from the legacy 30-minute execution clock to 5 minutes. NULL
    // restores the legacy clock exactly.
    selectReturning(deviceRow('online'));
    claimMock.mockResolvedValue({ status: 'not_claimable', id: 'cmd-1' });
    const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'list_processes' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.deliverBy).toBeNull();
    expect((queueCommandMock.mock.calls[0]![4] as { deliverBy: Date | null }).deliverBy).toBeNull();
  });

  it('queues patch installs against an offline device', async () => {
    selectReturning(deviceRow('offline'));
    const res = await dispatchDeviceCommand({
      deviceId: DEVICE,
      type: 'install_patches',
    });
    expect(res).toMatchObject({ ok: true, delivery: 'queued_offline' });
    expect(queueCommandMock).toHaveBeenCalledTimes(1);
  });

  it('queues scripts against an offline device', async () => {
    selectReturning(deviceRow('offline'));
    const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'script' });
    expect(res.ok && res.delivery).toBe('queued_offline');
  });

  it('a power-state command is HELD from the socket while anything is in flight', async () => {
    // Pushing straight down the socket would bypass partitionClaimable's
    // power-state barrier, which is the whole protection against a queued
    // reboot landing in the middle of a running script.
    for (const type of ['reboot', 'shutdown', 'reboot_safe_mode']) {
      vi.clearAllMocks();
      selectReturning(deviceRow('online'));
      inFlightMock.mockResolvedValue(1);
      queueCommandMock.mockResolvedValue({ id: 'cmd-1', type, status: 'pending' });
      const res = await dispatchDeviceCommand({ deviceId: DEVICE, type });
      expect(res.ok && res.delivery).toBe('queued_live');
      expect(claimMock).not.toHaveBeenCalled();
      expect(sendMock).not.toHaveBeenCalled();
    }
  });

  it('a power-state command IS pushed when nothing is in flight', async () => {
    // #5128 review round 2 (J): a blanket skip regressed the callers that have
    // always pushed a reboot immediately — maintenanceRebootWorker (Linux
    // maintenance windows, before #9181) and the fleet-findings dispatch map — delaying a
    // scheduled reboot by a whole heartbeat interval. The barrier's real
    // condition is "nothing else in flight", so apply that instead.
    for (const type of ['reboot', 'shutdown', 'reboot_safe_mode']) {
      vi.clearAllMocks();
      selectReturning(deviceRow('online'));
      inFlightMock.mockResolvedValue(0);
      refreshMock.mockImplementation(async (_t: string, p: unknown) => p);
      decryptMock.mockImplementation((c: unknown) => c);
      queueCommandMock.mockResolvedValue({ id: 'cmd-1', type, status: 'pending' });
      claimMock.mockResolvedValue({ status: 'claimed', id: 'cmd-1', executedAt: new Date() });
      sendMock.mockReturnValue(true);
      const res = await dispatchDeviceCommand({ deviceId: DEVICE, type });
      expect(res.ok && res.delivery).toBe('delivered');
      expect(inFlightMock).toHaveBeenCalledWith(DEVICE);
      expect(sendMock).toHaveBeenCalledTimes(1);
    }
  });

  it('a non-power-state command never pays for the in-flight probe', async () => {
    selectReturning(deviceRow('online'));
    claimMock.mockResolvedValue({ status: 'claimed', id: 'cmd-1', executedAt: new Date() });
    sendMock.mockReturnValue(true);
    await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory' });
    expect(inFlightMock).not.toHaveBeenCalled();
  });

  // #14401: the follow-up is `sent` once its push has claimed it. Counted earlier, the restart would go out right behind it.
  it.each(['reboot', 'shutdown', 'reboot_safe_mode', 'force_reboot'])(
    'a %s counts what is in flight only after a follow-up this process owes the agent has gone out', async (type) => {
      let delivered!: () => void;
      const owed = followUpAfterCommit({
        label: 'follow-up', agentId: 'agent-1',
        deliver: () => new Promise((resolve) => {
          delivered = () => { inFlightMock.mockResolvedValue(1); resolve({ ok: true } as never); };
        }),
      })!.run();
      selectReturning(deviceRow('online'));

      const answered = dispatchDeviceCommand({ deviceId: DEVICE, type });
      await vi.waitFor(() => expect(queueCommandMock).toHaveBeenCalled());
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      expect(inFlightMock).not.toHaveBeenCalled();
      delivered();
      await owed;

      expect(await answered).toMatchObject({ ok: true, delivery: 'queued_live' });
      expect(claimMock).not.toHaveBeenCalled();
      expect(dispatchMock).not.toHaveBeenCalled();
    });

  // #14401: the agent keeps the last schedule it receives, and the heartbeat claims oldest first.
  describe('a restart schedule behind an older one that was not written', () => {
    const schedule = () => dispatchDeviceCommand({ deviceId: DEVICE, type: 'schedule_reboot' });
    beforeEach(() => {
      selectReturning(deviceRow('online'));
      claimMock.mockResolvedValue({ status: 'claimed', id: 'cmd-1', agentId: 'agent-1', executedAt: new Date() });
      sendMock.mockReturnValue(true);
    });

    it('is pushed when nothing older waits', async () => {
      expect(await schedule()).toMatchObject({ ok: true, delivery: 'delivered' });
      expect(behindOlderMock).toHaveBeenCalledWith(expect.anything(), [expect.objectContaining({ id: 'cmd-1', type: 'schedule_reboot' })], { now: expect.any(Date) });
    });

    it.each(['set_auto_update', 'apply_browser_policy', 'peripheral_policy_sync', 'peripheral_policy_sync_v2'])('so does a newer %s', async (type) => {
      behindOlderMock.mockResolvedValue(new Set(['cmd-1']));
      expect(await dispatchDeviceCommand({ deviceId: DEVICE, type })).toMatchObject({ ok: true, delivery: 'queued_live' });
      expect(claimMock).not.toHaveBeenCalled();
    });

    it('stays pending, unclaimed, behind an older one', async () => {
      behindOlderMock.mockResolvedValue(new Set(['cmd-1']));
      expect(await schedule()).toMatchObject({ ok: true, delivery: 'queued_live' });
      expect([claimMock.mock.calls.length, dispatchMock.mock.calls.length]).toEqual([0, 0]);
    });

    it('stays pending behind one whose push ran out of its turn and still holds its row', async () => {
      vi.useFakeTimers();
      try {
        let end!: () => void;
        const owed = followUpAfterCommit({
          label: 'follow-up', agentId: 'agent-1', deliver: () => new Promise((resolve) => { end = () => resolve({ ok: true } as never); }),
        })!.run();
        const answered = schedule();
        await vi.advanceTimersByTimeAsync(7_000);
        expect(await answered).toMatchObject({ ok: true, delivery: 'queued_live' });
        expect([claimMock.mock.calls.length, dispatchMock.mock.calls.length]).toEqual([0, 0]);
        end();
        await owed;
        await vi.advanceTimersByTimeAsync(0);
        expect(await schedule()).toMatchObject({ delivery: 'delivered' });
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(['refresh_inventory', 'reboot', 'list_processes'])('%s does not ask', async (type) => {
      expect(await dispatchDeviceCommand({ deviceId: DEVICE, type })).toMatchObject({ ok: true, delivery: 'delivered' });
      expect(behindOlderMock).not.toHaveBeenCalled();
    });
  });

  it('an offline AND trust-denied device answers device_offline, with the legacy string', async () => {
    // #5128 review round 2 (M): four backup routes classify a failure by the
    // `Device is <status>, cannot execute command` prefix
    // (routes/backup/vmrestore.ts, restore.ts, verificationService.ts,
    // verificationScheduled.ts). With the trust check first they would see the
    // raw trust code the day partner trust leaves shadow mode.
    selectReturning(deviceRow('offline'));
    const { TrustDeniedError } = await import('./partnerTrust.commands');
    assertAllowedMock.mockRejectedValue(
      new TrustDeniedError('TRUST_RESTRICTED', 'partner_suspended', DEVICE, 'list_processes'),
    );
    const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'list_processes' });
    expect(res).toMatchObject({
      ok: false,
      code: 'device_offline',
      error: 'Device is offline, cannot execute command',
    });
    expect(queueCommandMock).not.toHaveBeenCalled();
  });

  it('a QUEUE-policy command against an offline, trust-denied device still refuses on trust', async () => {
    // The reorder must not weaken trust: a queue caller has no offline
    // rejection to short-circuit on, so trust is still what stops it.
    selectReturning(deviceRow('offline'));
    const { TrustDeniedError } = await import('./partnerTrust.commands');
    assertAllowedMock.mockRejectedValue(
      new TrustDeniedError('TRUST_RESTRICTED', 'partner_suspended', DEVICE, 'script'),
    );
    const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'script' });
    expect(res).toMatchObject({ ok: false, code: 'trust_denied' });
    expect(queueCommandMock).not.toHaveBeenCalled();
  });

  it('a non-power-state command to an online device is still pushed immediately', async () => {
    selectReturning(deviceRow('online'));
    claimMock.mockResolvedValue({ status: 'claimed', id: 'cmd-1', executedAt: new Date() });
    sendMock.mockReturnValue(true);
    const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory' });
    expect(res.ok && res.delivery).toBe('delivered');
    expect(sendMock).toHaveBeenCalled();
  });

  it('a device in maintenance is treated as not-online and queues', async () => {
    selectReturning(deviceRow('maintenance'));
    const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'script' });
    expect(res.ok && res.delivery).toBe('queued_offline');
  });
  it('a release that itself fails still reports queued_live, and is captured', async () => {
    // The command IS persisted and the caller's response is already true, so a
    // failed release must not 500 a request whose write committed. The cost is
    // that the row sits `sent` until the reaper's EXECUTION clock reaps it —
    // recoverable, and worth reporting.
    selectReturning(deviceRow('online'));
    const executedAt = new Date();
    claimMock.mockResolvedValue({ status: 'claimed', id: 'cmd-1', executedAt });
    sendMock.mockReturnValue(false);
    releaseMock.mockRejectedValue(new Error('pool exhausted'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory' });
      expect(res.ok && res.delivery).toBe('queued_live');
      expect(captureExceptionMock).toHaveBeenCalledTimes(1);
      expect((captureExceptionMock.mock.calls[0]![0] as Error).message).toContain('cmd-1');
      expect((captureExceptionMock.mock.calls[0]![0] as Error).message).toContain('refresh_inventory');
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }
  });
  it('refuses a parked device before trust or persistence', async () => {
    parkedDeviceIds.add(DEVICE);
    selectReturning(deviceRow('online'));

    const result = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory' });

    expect(result).toMatchObject({ ok: false, code: 'device_pending_assignment' });
    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(assertAllowedMock).not.toHaveBeenCalled();
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('still queues lifecycle removal for a parked device', async () => {
    parkedDeviceIds.add(DEVICE);
    selectReturning(deviceRow('offline'));

    const result = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'self_uninstall' });

    expect(result).toMatchObject({ ok: true });
    expect(queueCommandMock).toHaveBeenCalledWith(DEVICE, 'self_uninstall', expect.anything(), undefined, expect.anything());
  });

  it.each([null, 'draining'] as const)(
    'refuses a device whose tenant state is %s with tenant_inactive, before trust or persistence',
    async (state) => {
      tenantStateByDevice.set(DEVICE, state);
      selectReturning(deviceRow('online'));

      const result = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory' });

      expect(result).toMatchObject({ ok: false, code: 'tenant_inactive' });
      expect(queueCommandMock).not.toHaveBeenCalled();
      expect(assertAllowedMock).not.toHaveBeenCalled();
      expect(sendMock).not.toHaveBeenCalled();
    },
  );

  it('lets a failed tenant read reject, as a failed device or holding-org read does, before trust or persistence', async () => {
    tenantReadErrorByDevice.set(DEVICE, new Error('status read failed'));
    selectReturning(deviceRow('online'));

    await expect(dispatchDeviceCommand({ deviceId: DEVICE, type: 'refresh_inventory' })).rejects.toThrow('status read failed');
    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(assertAllowedMock).not.toHaveBeenCalled();
  });

  it('still queues removal for a device whose tenant is not active', async () => {
    tenantStateByDevice.set(DEVICE, null);
    selectReturning(deviceRow('offline'));

    const result = await dispatchDeviceCommand({ deviceId: DEVICE, type: 'self_uninstall' });

    expect(result).toMatchObject({ ok: true });
  });
});
