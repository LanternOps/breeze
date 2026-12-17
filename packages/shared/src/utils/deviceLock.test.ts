import { describe, expect, it } from 'vitest';
import { LOCK_MIN_AGENT_VERSION, agentSupportsLock, lockUnsupportedReason } from './deviceLock';

describe('agentSupportsLock (#14375)', () => {
  it('accepts the minimum, its prerelease and newer versions', () => {
    expect(agentSupportsLock(LOCK_MIN_AGENT_VERSION)).toBe(true);
    expect(agentSupportsLock(`${LOCK_MIN_AGENT_VERSION}-rc.1`)).toBe(true);
    expect(agentSupportsLock(' 1.0.0 ')).toBe(true);
  });

  it('refuses older and unparseable versions (fails closed)', () => {
    for (const v of ['0.133.0', '0.133.0-rc.3', '0.99.9', '', 'dev', 'v0.134.0', null, undefined]) {
      expect(agentSupportsLock(v as string | null | undefined), String(v)).toBe(false);
    }
  });
});

describe('lockUnsupportedReason (#14375)', () => {
  it('is null for Windows and Linux on a new enough agent', () => {
    expect(lockUnsupportedReason('windows', LOCK_MIN_AGENT_VERSION)).toBeNull();
    expect(lockUnsupportedReason('linux', '0.140.2')).toBeNull();
  });

  it('refuses macOS and unknown OSes whatever the agent version', () => {
    expect(lockUnsupportedReason('macos', '9.9.9')).toBe('os_not_supported');
    expect(lockUnsupportedReason('', '9.9.9')).toBe('os_not_supported');
    expect(lockUnsupportedReason(null, '9.9.9')).toBe('os_not_supported');
    expect(lockUnsupportedReason('macos', '0.1.0')).toBe('os_not_supported');
  });

  it('asks for an agent upgrade on a supported OS with an older agent', () => {
    expect(lockUnsupportedReason('windows', '0.133.0')).toBe('agent_upgrade_required');
    expect(lockUnsupportedReason('linux', null)).toBe('agent_upgrade_required');
  });
});
