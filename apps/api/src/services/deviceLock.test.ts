import { afterEach, describe, expect, it, vi } from 'vitest';
import { deliverByFor } from './commandOfflinePolicy';
import {
  LOCK_MAX_DELIVERY_MS,
  LOCK_MIN_AGENT_VERSION,
  lockExpiredMessage,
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
