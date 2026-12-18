import { describe, expect, it } from 'vitest';
import {
  BITLOCKER_SUSPEND_MIN_AGENT_VERSION,
  RESTART_COMMAND_TYPES,
  agentSupportsBitLockerSuspend,
  agentVersionAtLeast,
  RESTART_BITLOCKER_CHOICES,
  isRestartBitLockerChoice,
  isRestartCommandType,
} from './restartBitLocker';
import { semverCompare } from './semverCompare';

describe('BitLocker suspend agent gate (#12321)', () => {
  const MIN = BITLOCKER_SUSPEND_MIN_AGENT_VERSION;

  it.runIf(MIN === null)('sends the key to no agent until the maintainers name the first release', () => {
    for (const v of ['0.132.1', '9.9.9', '1.0.0-rc.1', '', 'dev', null, undefined]) {
      expect(agentSupportsBitLockerSuspend(v as string | null | undefined)).toBe(false);
    }
  });

  // #13202 review: a minimum that does not parse would fail closed and hold
  // every restart on devices whose policy has the switch on. Runs once the
  // constant is set, so that one-line change is checked here.
  it.runIf(MIN !== null)('the minimum, once set, parses as MAJOR.MINOR.PATCH and admits that release', () => {
    expect(semverCompare(MIN!, MIN!), `BITLOCKER_SUSPEND_MIN_AGENT_VERSION ${JSON.stringify(MIN)} is not MAJOR.MINOR.PATCH (no "v")`).toBe(0);
    expect(agentSupportsBitLockerSuspend(MIN)).toBe(true);
    expect(agentSupportsBitLockerSuspend(`${MIN}-rc.1`)).toBe(true);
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

describe('per-restart BitLocker choices (#13203)', () => {
  it('names the two per-restart choices', () => {
    expect([...RESTART_BITLOCKER_CHOICES].sort()).toEqual(['none', 'policy']);
    expect(isRestartBitLockerChoice('none')).toBe(true);
    expect(isRestartBitLockerChoice('policy')).toBe(true);
    for (const v of ['suspend', 'None', '', undefined, null, 1]) {
      expect(isRestartBitLockerChoice(v)).toBe(false);
    }
  });
});
