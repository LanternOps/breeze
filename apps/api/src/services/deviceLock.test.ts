import { afterEach, describe, expect, it, vi } from 'vitest';
import { deliverByFor } from './commandOfflinePolicy';
import { COMMAND_MIN_AGENT_VERSION } from './commandMinVersion';
import {
  LOCK_MAX_DELIVERY_MS,
  LOCK_MIN_AGENT_VERSION,
  lockDeliveryCancel,
  lockExpiredMessage,
  lockMinAgentVersion,
  lockOfflinePolicy,
  lockRefusal,
} from './deviceLock';

describe('lockRefusal (#14375)', () => {
  it('admits Windows and Linux on an agent with the helper-based lock', () => {
    expect(lockRefusal({ osType: 'windows', agentVersion: LOCK_MIN_AGENT_VERSION })).toBeNull();
    expect(lockRefusal({ osType: 'linux', agentVersion: '0.150.0' })).toBeNull();
  });

  it('refuses macOS with a reason that names it, and no upgrade hint', () => {
    const r = lockRefusal({ osType: 'macos', agentVersion: '9.9.9' });
    expect(r).toMatchObject({ reason: 'os_not_supported', skipReason: 'lockMacos', code: 'LOCK_NOT_SUPPORTED' });
    expect(r?.message).toContain('macOS');
    expect(r?.minAgentVersion).toBeUndefined();
  });

  it('words any other unsupported OS as this device, never as macOS', () => {
    const r = lockRefusal({ osType: 'freebsd', agentVersion: '9.9.9' });
    expect(r).toMatchObject({ reason: 'os_not_supported', skipReason: 'lockOsNotSupported', code: 'LOCK_NOT_SUPPORTED' });
    expect(r?.message).not.toContain('macOS');
    expect(r?.message).toContain("this device's operating system");
  });

  it('asks for an agent upgrade, naming the minimum, on an older or unknown agent', () => {
    for (const agentVersion of ['0.133.0', '0.133.0-rc.3', '', null]) {
      const r = lockRefusal({ osType: 'windows', agentVersion });
      expect(r, String(agentVersion)).toMatchObject({
        reason: 'agent_upgrade_required',
        skipReason: 'lockAgentUpgrade',
        code: 'AGENT_UPGRADE_REQUIRED',
        minAgentVersion: LOCK_MIN_AGENT_VERSION,
      });
      expect(r?.message).toContain(LOCK_MIN_AGENT_VERSION);
    }
  });
});

describe('lockOfflinePolicy (#14375: an offline lock waits 15 minutes, then expires)', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('queues for exactly 15 minutes by default', () => {
    expect(LOCK_MAX_DELIVERY_MS).toBe(15 * 60 * 1000);
    expect(lockOfflinePolicy()).toEqual({ kind: 'queue', deliverWithinMs: 15 * 60 * 1000 });
    const now = new Date('2026-12-17T10:00:00.000Z');
    expect(deliverByFor(lockOfflinePolicy(), now)?.toISOString()).toBe('2026-12-17T10:15:00.000Z');
  });

  it('never waits longer than 15 minutes, even when the shared live_only window is raised', () => {
    vi.stubEnv('DEVICE_COMMAND_QUEUE_LIVE_ONLY_TTL_MINUTES', '120');
    expect(lockOfflinePolicy()).toEqual({ kind: 'queue', deliverWithinMs: 15 * 60 * 1000 });
  });

  it('follows a shorter live_only window', () => {
    vi.stubEnv('DEVICE_COMMAND_QUEUE_LIVE_ONLY_TTL_MINUTES', '5');
    expect(lockOfflinePolicy()).toEqual({ kind: 'queue', deliverWithinMs: 5 * 60 * 1000 });
  });

  it('describes a lock that aged out as expired and never sent', () => {
    const msg = lockExpiredMessage(new Date('2026-12-17T10:15:00.000Z'));
    expect(msg).toMatch(/^Lock expired/);
    expect(msg).toContain('2026-12-17T10:15:00.000Z');
    expect(msg).toMatch(/never sent/);
  });
});

describe('lockDeliveryCancel (#14375)', () => {
  it('is null while the device still qualifies, the same as admission', () => {
    for (const d of [
      { osType: 'windows', agentVersion: LOCK_MIN_AGENT_VERSION },
      { osType: 'linux', agentVersion: '1.0.0' },
    ]) {
      expect(lockRefusal(d)).toBeNull();
      expect(lockDeliveryCancel(d)).toBeNull();
    }
  });

  it('cancels with a readable sentence for each reason admission would refuse', () => {
    expect(lockDeliveryCancel({ osType: 'windows', agentVersion: ' 0.133.2 ' })).toEqual({
      reason: 'lock_no_longer_supported',
      error: `Lock cancelled: the device's agent no longer supports Lock (agent 0.133.2; Lock needs ${LOCK_MIN_AGENT_VERSION} or later), so the lock was never sent.`,
      detail: { skipReason: 'lockAgentUpgrade', osType: 'windows', agentVersion: ' 0.133.2 ', minAgentVersion: LOCK_MIN_AGENT_VERSION },
    });
    expect(lockDeliveryCancel({ osType: 'windows', agentVersion: null })?.error)
      .toBe(`Lock cancelled: the device's agent no longer supports Lock (agent unknown; Lock needs ${LOCK_MIN_AGENT_VERSION} or later), so the lock was never sent.`);
    expect(lockDeliveryCancel({ osType: 'macos', agentVersion: LOCK_MIN_AGENT_VERSION })?.error)
      .toBe('Lock cancelled: the device now runs macOS, where Lock is not supported, so the lock was never sent.');
    expect(lockDeliveryCancel({ osType: 'freebsd', agentVersion: LOCK_MIN_AGENT_VERSION })).toMatchObject({
      detail: { skipReason: 'lockOsNotSupported' },
      error: "Lock cancelled: the device's operating system no longer supports Lock, so the lock was never sent.",
    });
  });

  it('reads the same minimum as the command minimum table', () => {
    expect(lockMinAgentVersion()).toBe(COMMAND_MIN_AGENT_VERSION.lock);
  });
});
