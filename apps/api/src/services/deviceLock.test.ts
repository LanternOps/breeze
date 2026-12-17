import { describe, expect, it } from 'vitest';
import { LOCK_MIN_AGENT_VERSION, lockRefusal } from './deviceLock';

describe('lockRefusal (#14375)', () => {
  it('admits Windows and Linux on an agent with the helper-based lock', () => {
    expect(lockRefusal({ osType: 'windows', agentVersion: LOCK_MIN_AGENT_VERSION })).toBeNull();
    expect(lockRefusal({ osType: 'linux', agentVersion: '0.150.0' })).toBeNull();
  });

  it('refuses macOS with a reason that names it, and no upgrade hint', () => {
    const r = lockRefusal({ osType: 'macos', agentVersion: '9.9.9' });
    expect(r).toMatchObject({ reason: 'os_not_supported', code: 'LOCK_NOT_SUPPORTED' });
    expect(r?.message).toContain('macOS');
    expect(r?.minAgentVersion).toBeUndefined();
  });

  it('asks for an agent upgrade, naming the minimum, on an older or unknown agent', () => {
    for (const agentVersion of ['0.133.0', '0.133.0-rc.3', '', null]) {
      const r = lockRefusal({ osType: 'windows', agentVersion });
      expect(r, String(agentVersion)).toMatchObject({
        reason: 'agent_upgrade_required',
        code: 'AGENT_UPGRADE_REQUIRED',
        minAgentVersion: LOCK_MIN_AGENT_VERSION,
      });
      expect(r?.message).toContain(LOCK_MIN_AGENT_VERSION);
    }
  });
});
