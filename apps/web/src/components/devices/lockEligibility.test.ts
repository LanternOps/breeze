import { describe, expect, it } from 'vitest';
import { LOCK_MIN_AGENT_VERSION } from '@breeze/shared';
import {
  lockSkipCountsFromResult,
  lockSkipReasons,
  lockSkipTotal,
  partitionLockTargets,
} from './lockEligibility';

const t = ((key: string, opts?: Record<string, unknown>) =>
  `${key}:${JSON.stringify(opts ?? {})}`) as unknown as Parameters<typeof lockSkipReasons>[1];

describe('partitionLockTargets (#14375)', () => {
  it('keeps Windows and Linux devices on a new enough agent', () => {
    const devices = [
      { id: 'w', os: 'windows', agentVersion: LOCK_MIN_AGENT_VERSION },
      { id: 'l', os: 'linux', agentVersion: '0.140.0' },
    ];
    expect(partitionLockTargets(devices)).toEqual({ eligible: devices, skipped: { macos: 0, otherOs: 0, agentUpgrade: 0 } });
  });

  it('skips macOS and older agents, counting each reason', () => {
    const { eligible, skipped } = partitionLockTargets([
      { id: 'w', os: 'windows', agentVersion: '0.134.2' },
      { id: 'm', os: 'macos', agentVersion: '0.140.0' },
      { id: 'o', os: 'windows', agentVersion: '0.133.0' },
      { id: 'e', os: 'linux', agentVersion: '' },
    ]);
    expect(eligible.map((d) => d.id)).toEqual(['w']);
    expect(skipped).toEqual({ macos: 1, otherOs: 0, agentUpgrade: 2 });
  });

  it('counts an OS other than macOS as this device, not as macOS', () => {
    const { eligible, skipped } = partitionLockTargets([{ id: 'x', os: 'freebsd', agentVersion: '9.0.0' }]);
    expect(eligible).toEqual([]);
    expect(skipped).toEqual({ macos: 0, otherOs: 1, agentUpgrade: 0 });
  });

  it('leaves a device whose OS the page does not know for the API to judge', () => {
    const unknown = { id: 'u', os: '', agentVersion: '' };
    expect(partitionLockTargets([unknown]).eligible).toEqual([unknown]);
  });
});

describe('lockSkipCountsFromResult (#14375)', () => {
  it('counts only the lock skip codes', () => {
    const counts = lockSkipCountsFromResult([
      { code: 'LOCK_NOT_SUPPORTED', reason: 'lockMacos' },
      { code: 'LOCK_NOT_SUPPORTED', reason: 'lockOsNotSupported' },
      // No reason: the OS is unknown here, so it is never called macOS.
      { code: 'LOCK_NOT_SUPPORTED' },
      { code: 'AGENT_UPGRADE_REQUIRED', reason: 'lockAgentUpgrade' },
      { code: 'AGENT_UPGRADE_REQUIRED' },
      { code: 'ALREADY_PENDING' },
    ]);
    expect(counts).toEqual({ macos: 1, otherOs: 2, agentUpgrade: 2 });
    expect(lockSkipTotal(counts)).toBe(5);
    expect(lockSkipCountsFromResult(undefined)).toEqual({ macos: 0, otherOs: 0, agentUpgrade: 0 });
  });
});

describe('lockSkipReasons (#14375)', () => {
  it('names each reason with its count and the minimum agent version', () => {
    expect(lockSkipReasons({ macos: 2, otherOs: 1, agentUpgrade: 1 }, t)).toBe(
      'devices:devicesPage.toasts.lockReasonMacos:{"count":2}, '
      + 'devices:devicesPage.toasts.lockReasonOsNotSupported:{"count":1}, '
      + `devices:devicesPage.toasts.lockReasonAgentUpgrade:{"count":1,"version":"${LOCK_MIN_AGENT_VERSION}"}`,
    );
    expect(lockSkipReasons({ macos: 0, otherOs: 0, agentUpgrade: 0 }, t)).toBe('');
  });
});
