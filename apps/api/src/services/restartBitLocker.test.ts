import { beforeEach, describe, expect, it, vi } from 'vitest';

const { resolvePolicyMock, withDbTransactionMock, writeAuditMock, minVersion } = vi.hoisted(() => ({
  resolvePolicyMock: vi.fn(),
  withDbTransactionMock: vi.fn(),
  writeAuditMock: vi.fn(),
  // Stands in for the shipped minimum, so these tests do not move with it.
  minVersion: { value: null as string | null },
}));

vi.mock('@breeze/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared')>();
  return {
    ...actual,
    get BITLOCKER_SUSPEND_MIN_AGENT_VERSION() { return minVersion.value; },
    agentSupportsBitLockerSuspend: (v: string | null | undefined) => actual.agentVersionAtLeast(v, minVersion.value),
  };
});
vi.mock('../db', () => ({
  withDbTransaction: (fn: () => Promise<unknown>) => withDbTransactionMock(fn),
}));
vi.mock('./featureConfigResolver', () => ({
  resolvePatchConfigPolicyForDevice: (...a: unknown[]) => resolvePolicyMock(...a),
}));
vi.mock('./auditEvents', () => ({
  writeAuditEvent: (...a: unknown[]) => writeAuditMock(...a),
  requestLikeFromSnapshot: () => ({ req: { header: () => undefined } }),
}));

import { BITLOCKER_SUSPEND_MIN_AGENT_VERSION } from '@breeze/shared';
import { decideRestartBitLocker, readRestartBitLockerPolicy } from './restartBitLocker';
import { RESTART_SUSPEND_PAYLOAD_KEY } from './restartSuspendFence';

const DEVICE = {
  id: '11111111-1111-4111-8111-111111111111',
  orgId: '22222222-2222-4222-8222-222222222222',
  hostname: 'pc-1',
  osType: 'windows',
  agentVersion: '0.140.0',
};

function policy(on: boolean | null) {
  resolvePolicyMock.mockResolvedValue(on === null ? null : { settings: { rebootSuspendBitLocker: on } });
}

describe('decideRestartBitLocker (#13202)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    withDbTransactionMock.mockImplementation(async (fn: () => Promise<unknown>) => fn());
    minVersion.value = '0.140.0';
  });

  it('the shipped minimum is 0.133.0, the first agent release with the suspend (#13259)', async () => {
    const actual = await vi.importActual<typeof import('@breeze/shared')>('@breeze/shared');
    expect(actual.BITLOCKER_SUSPEND_MIN_AGENT_VERSION).toBe('0.133.0');
    expect(actual.agentSupportsBitLockerSuspend('0.132.1')).toBe(false);
    expect(actual.agentSupportsBitLockerSuspend('0.133.0')).toBe(true);
    // The mock above stands in for it.
    expect(BITLOCKER_SUSPEND_MIN_AGENT_VERSION).toBe('0.140.0');
  });

  it.each(['script', 'shutdown', 'refresh_inventory'])('%s: unchanged, and the policy is not read', async (type) => {
    policy(true);
    await expect(decideRestartBitLocker(DEVICE, type, {})).resolves.toEqual({ kind: 'unchanged' });
    expect(resolvePolicyMock).not.toHaveBeenCalled();
  });

  it.each(['macos', 'linux'])('%s: unchanged, and the policy is not read', async (osType) => {
    policy(true);
    await expect(decideRestartBitLocker({ ...DEVICE, osType }, 'reboot', {})).resolves.toEqual({ kind: 'unchanged' });
    expect(resolvePolicyMock).not.toHaveBeenCalled();
  });

  it.each([false, null])('policy %s: unchanged', async (on) => {
    policy(on);
    await expect(decideRestartBitLocker(DEVICE, 'reboot', {})).resolves.toEqual({ kind: 'unchanged' });
    expect(resolvePolicyMock).toHaveBeenCalledWith(DEVICE.id);
  });

  it.each(['reboot', 'reboot_safe_mode', 'force_reboot', 'schedule_reboot'])(
    'policy on + Windows + supported agent: %s is suspended',
    async (type) => {
      policy(true);
      await expect(decideRestartBitLocker(DEVICE, type, {})).resolves.toEqual({ kind: 'suspend' });
    },
  );

  it('reads the policy inside its own transaction (a savepoint under a held context)', async () => {
    policy(true);
    await decideRestartBitLocker(DEVICE, 'reboot', {});
    expect(withDbTransactionMock).toHaveBeenCalledTimes(1);
  });

  // Contributor's ruling: while no agent release carries the suspend, the
  // feature is not available, and restarts go out as today.
  it('null minimum: unchanged, never refused, policy not read', async () => {
    minVersion.value = null;
    policy(true);
    for (const type of ['reboot', 'reboot_safe_mode', 'force_reboot', 'schedule_reboot']) {
      await expect(decideRestartBitLocker(DEVICE, type, { delay: 5 })).resolves.toEqual({ kind: 'unchanged' });
    }
    expect(resolvePolicyMock).not.toHaveBeenCalled();
    expect(writeAuditMock).not.toHaveBeenCalled();
  });

  it.each([
    ['0.139.9'],
    [''],
    ['dev'],
    [null],
  ])('policy on + agent %j below the minimum: agent_too_old', async (agentVersion) => {
    policy(true);
    await expect(decideRestartBitLocker({ ...DEVICE, agentVersion }, 'reboot', {})).resolves.toEqual({
      kind: 'agent_too_old',
      agentVersion,
      minAgentVersion: '0.140.0',
    });
  });

  it.each([
    ['reboot', 5],
    ['reboot_safe_mode', 5],
    ['reboot', '2'],
    ['reboot', 'soon'],
  ])('policy on: %s with delay %j is refused', async (type, delay) => {
    policy(true);
    await expect(decideRestartBitLocker(DEVICE, type, { delay })).resolves.toEqual({ kind: 'delay_not_allowed' });
  });

  // Review (#13202): parity with the agent, which clamps a negative delay to
  // 0 and refuses a suspend only for delay > 0.
  it.each([0, '0', null, undefined, -5, '-1'])('policy on: reboot with delay %j is suspended', async (delay) => {
    policy(true);
    await expect(decideRestartBitLocker(DEVICE, 'reboot', { delay })).resolves.toEqual({ kind: 'suspend' });
  });

  it('policy on: schedule_reboot keeps its delayMinutes and is suspended', async () => {
    policy(true);
    await expect(decideRestartBitLocker(DEVICE, 'schedule_reboot', { delayMinutes: 15 }))
      .resolves.toEqual({ kind: 'suspend' });
  });

  it('a delayed reboot is refused even for an old agent (the delay is the first thing to fix)', async () => {
    policy(true);
    await expect(decideRestartBitLocker({ ...DEVICE, agentVersion: '0.1.0' }, 'reboot', { delay: 5 }))
      .resolves.toEqual({ kind: 'delay_not_allowed' });
  });

  it('policy off: a delayed reboot is not refused', async () => {
    policy(false);
    await expect(decideRestartBitLocker(DEVICE, 'reboot', { delay: 5 })).resolves.toEqual({ kind: 'unchanged' });
  });

  it('the policy read throws: unchanged, one audit entry, nothing throws', async () => {
    resolvePolicyMock.mockRejectedValue(new Error('redis down'));
    await expect(decideRestartBitLocker(DEVICE, 'reboot', {})).resolves.toEqual({ kind: 'unchanged' });
    expect(writeAuditMock).toHaveBeenCalledTimes(1);
    expect(writeAuditMock.mock.calls[0]![1]).toMatchObject({
      orgId: DEVICE.orgId,
      action: 'device.reboot.bitlocker_policy_unavailable',
      resourceType: 'device',
      resourceId: DEVICE.id,
      resourceName: DEVICE.hostname,
      result: 'failure',
      details: { commandType: 'reboot' },
    });
  });

  it('the transaction itself throws: unchanged, one audit entry', async () => {
    withDbTransactionMock.mockRejectedValue(new Error('no context'));
    await expect(decideRestartBitLocker(DEVICE, 'schedule_reboot', {})).resolves.toEqual({ kind: 'unchanged' });
    expect(writeAuditMock).toHaveBeenCalledTimes(1);
  });

  it('a failing audit write does not throw either', async () => {
    resolvePolicyMock.mockRejectedValue(new Error('down'));
    writeAuditMock.mockImplementation(() => { throw new Error('audit down'); });
    await expect(decideRestartBitLocker(DEVICE, 'reboot', {})).resolves.toEqual({ kind: 'unchanged' });
  });

  // #13203: the operator's one-restart choice.
  it('none skips the policy read and sends no key', async () => {
    policy(true);
    for (const type of ['reboot', 'reboot_safe_mode', 'force_reboot', 'schedule_reboot']) {
      // Windows, policy on, a too-old agent and a delay would each refuse or suspend.
      await expect(
        decideRestartBitLocker({ ...DEVICE, agentVersion: '0.1.0' }, type, { delay: 5 }, { choice: 'none' }),
      ).resolves.toEqual({ kind: 'unchanged' });
    }
    await expect(decideRestartBitLocker(DEVICE, 'reboot', {}, { choice: 'none' })).resolves.toEqual({ kind: 'unchanged' });
    expect(resolvePolicyMock).not.toHaveBeenCalled();
    expect(withDbTransactionMock).not.toHaveBeenCalled();
    expect(writeAuditMock).not.toHaveBeenCalled();
  });

  it('none with an unreadable policy leaves no policy_unavailable audit', async () => {
    resolvePolicyMock.mockRejectedValue(new Error('redis down'));
    await expect(decideRestartBitLocker(DEVICE, 'reboot', {}, { choice: 'none' })).resolves.toEqual({ kind: 'unchanged' });
    expect(writeAuditMock).not.toHaveBeenCalled();
  });

  it('policy behaves as absent', async () => {
    policy(true);
    await expect(decideRestartBitLocker(DEVICE, 'reboot', {}, { choice: 'policy' })).resolves.toEqual({ kind: 'suspend' });
    await expect(decideRestartBitLocker(DEVICE, 'reboot', { delay: 5 }, { choice: 'policy' }))
      .resolves.toEqual({ kind: 'delay_not_allowed' });
    expect(resolvePolicyMock).toHaveBeenCalledWith(DEVICE.id);
  });

  it('never returns a payload, so it can never emit the key as false', async () => {
    for (const on of [true, false, null]) {
      policy(on);
      const decision = await decideRestartBitLocker(DEVICE, 'reboot', {});
      expect(JSON.stringify(decision)).not.toContain(RESTART_SUSPEND_PAYLOAD_KEY);
    }
  });
});

describe('readRestartBitLockerPolicy', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    withDbTransactionMock.mockImplementation(async (fn: () => Promise<unknown>) => fn());
  });

  it('true only for an explicit true', async () => {
    resolvePolicyMock.mockResolvedValue({ settings: { rebootSuspendBitLocker: true } });
    await expect(readRestartBitLockerPolicy(DEVICE.id)).resolves.toBe(true);
    resolvePolicyMock.mockResolvedValue({ settings: { rebootSuspendBitLocker: 'yes' } });
    await expect(readRestartBitLockerPolicy(DEVICE.id)).resolves.toBe(false);
    resolvePolicyMock.mockResolvedValue({ settings: null });
    await expect(readRestartBitLockerPolicy(DEVICE.id)).resolves.toBe(false);
    resolvePolicyMock.mockResolvedValue(null);
    await expect(readRestartBitLockerPolicy(DEVICE.id)).resolves.toBe(false);
  });

  it('unknown when the read throws', async () => {
    resolvePolicyMock.mockRejectedValue(new Error('x'));
    await expect(readRestartBitLockerPolicy(DEVICE.id)).resolves.toBe('unknown');
  });
});
