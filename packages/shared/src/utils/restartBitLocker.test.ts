import { describe, expect, it } from 'vitest';
import {
  BITLOCKER_SUSPEND_MIN_AGENT_VERSION,
  RESTART_COMMAND_TYPES,
  agentSupportsBitLockerSuspend,
  agentVersionAtLeast,
  isRestartCommandType,
} from './restartBitLocker';

describe('BitLocker suspend agent gate (#12321)', () => {
  it('sends the key to no agent until the maintainers name the first release', () => {
    expect(BITLOCKER_SUSPEND_MIN_AGENT_VERSION).toBeNull();
    for (const v of ['0.132.1', '9.9.9', '1.0.0-rc.1', '', 'dev', null, undefined]) {
      expect(agentSupportsBitLockerSuspend(v as string | null | undefined)).toBe(false);
    }
  });

  it('with a minimum: accepts it, its prerelease and newer; refuses older and unparseable (fails closed)', () => {
    expect(agentVersionAtLeast('0.133.0', '0.133.0')).toBe(true);
    expect(agentVersionAtLeast('0.133.0-rc.1', '0.133.0')).toBe(true);
    expect(agentVersionAtLeast(' 0.140.2 ', '0.133.0')).toBe(true);
    for (const v of ['0.132.9', '', 'dev', 'v0.133.0', null, undefined]) {
      expect(agentVersionAtLeast(v as string | null | undefined, '0.133.0')).toBe(false);
    }
    expect(agentVersionAtLeast('0.140.0', null)).toBe(false);
  });
});

describe('restart command types (#12321)', () => {
  it('names the four restarts the agent can suspend for', () => {
    expect([...RESTART_COMMAND_TYPES].sort()).toEqual(['force_reboot', 'reboot', 'reboot_safe_mode', 'schedule_reboot']);
    expect(isRestartCommandType('schedule_reboot')).toBe(true);
    expect(isRestartCommandType('shutdown')).toBe(false);
    expect(isRestartCommandType('script')).toBe(false);
  });
});
