import { describe, expect, it } from 'vitest';
import {
  LOCK_MIN_AGENT_VERSION,
  LOCK_MIN_AGENT_VERSION_PARTS,
  agentSupportsLock,
  lockSkipReason,
  lockUnsupportedReason,
} from './deviceLock';

describe('agentSupportsLock (#14375)', () => {
  it('accepts the minimum, its prerelease and newer versions', () => {
    expect(agentSupportsLock(LOCK_MIN_AGENT_VERSION)).toBe(true);
    expect(agentSupportsLock(`${LOCK_MIN_AGENT_VERSION}-rc.1`)).toBe(true);
    expect(agentSupportsLock(' 1.0.0 ')).toBe(true);
    expect(agentSupportsLock('\t1.0.0\r\n')).toBe(true);
  });

  it('handles a long run of whitespace in linear time', () => {
    // A backtracking trim regex goes quadratic on whitespace between two
    // non-spaces: this input took about a second that way.
    const run = ' '.repeat(50_000);
    const start = performance.now();
    expect(agentSupportsLock(`${LOCK_MIN_AGENT_VERSION}${run}x`)).toBe(false);
    expect(agentSupportsLock(`${run}${LOCK_MIN_AGENT_VERSION}${run}`)).toBe(true);
    expect(performance.now() - start).toBeLessThan(200);
  });

  it('trims only ASCII whitespace, exactly as the preflight SQL does', () => {
    // The select-all-matching preflight uses btrim over space and \t..\r; a
    // wider trim here would let the two disagree on the same device.
    for (const v of ['\u00a00.134.0', '0.134.0\u00a0', '\ufeff0.134.0', '0.134.0\u2003']) {
      expect(agentSupportsLock(v), JSON.stringify(v)).toBe(false);
    }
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

describe('lockSkipReason (#14375)', () => {
  it('names macOS, words any other OS as this device, then asks for an agent upgrade', () => {
    expect(lockSkipReason('windows', LOCK_MIN_AGENT_VERSION)).toBeNull();
    expect(lockSkipReason('linux', '9.0.0')).toBeNull();
    expect(lockSkipReason('macos', '9.0.0')).toBe('lockMacos');
    expect(lockSkipReason('freebsd', '9.0.0')).toBe('lockOsNotSupported');
    expect(lockSkipReason('', '9.0.0')).toBe('lockOsNotSupported');
    expect(lockSkipReason(null, '9.0.0')).toBe('lockOsNotSupported');
    expect(lockSkipReason('windows', '0.133.0')).toBe('lockAgentUpgrade');
    expect(lockSkipReason('windows', null)).toBe('lockAgentUpgrade');
  });

  it('exposes the minimum as numbers for rules that cannot call semverCompare', () => {
    expect(LOCK_MIN_AGENT_VERSION_PARTS.join('.')).toBe(LOCK_MIN_AGENT_VERSION);
  });
});
