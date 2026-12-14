import { describe, expect, it } from 'vitest';
import { __evaluateRulesForDevice } from './policyEvaluationService';

// A reported value longer than the server stores is kept cut short and marked
// truncated. Its start is all the server has, so a rule that compares the
// value cannot tell equal from unequal: it is not assessed. A rule that only
// needs the value to exist still passes, because the value does exist.

const PATH = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager';
const NAME = 'PendingFileRenameOperations';
const WINDOWS = { osType: 'windows', osVersion: '10.0.19045' };

function registryRow(valueData: string, valueTruncated: boolean) {
  return { registryPath: PATH, valueName: NAME, valueData, valueType: 'REG_MULTI_SZ', valueTruncated };
}

describe('policy evaluation of a value stored truncated', () => {
  it('a registry rule that compares the value is not assessed, whether the start matches or not', () => {
    for (const expected of ['a'.repeat(10), 'zzz']) {
      const result = __evaluateRulesForDevice(
        [{ type: 'registry_check', registryPath: PATH, registryValueName: NAME, registryExpectedValue: expected }],
        { device: WINDOWS, registryState: [registryRow('a'.repeat(10), true)] },
      );
      expect(result.passed).toBe(false);
      expect(result.details[0]?.passed).toBeNull();
      expect(result.details[0]?.data).toMatchObject({ outcome: 'value_truncated' });
    }
  });

  it('a registry rule that only needs the value to exist still passes', () => {
    const result = __evaluateRulesForDevice(
      [{ type: 'registry_check', registryPath: PATH, registryValueName: NAME }],
      { device: WINDOWS, registryState: [registryRow('a'.repeat(10), true)] },
    );
    expect(result.passed).toBe(true);
    expect(result.details[0]?.passed).toBe(true);
  });

  it('a config rule that compares the value is not assessed', () => {
    const result = __evaluateRulesForDevice(
      [{ type: 'config_check', configFilePath: '/etc/ssh/sshd_config', configKey: 'Banner', configExpectedValue: 'x' }],
      {
        device: { osType: 'linux', osVersion: '22.04' },
        configState: [{ filePath: '/etc/ssh/sshd_config', configKey: 'Banner', configValue: 'x', valueTruncated: true }],
      },
    );
    expect(result.details[0]?.passed).toBeNull();
    expect(result.details[0]?.data).toMatchObject({ outcome: 'value_truncated' });
  });

  it('control: a value that was not truncated is still compared', () => {
    const result = __evaluateRulesForDevice(
      [{ type: 'registry_check', registryPath: PATH, registryValueName: NAME, registryExpectedValue: 'zzz' }],
      { device: WINDOWS, registryState: [registryRow('a'.repeat(10), false)] },
    );
    expect(result.details[0]?.passed).toBe(false);
    expect(result.details[0]?.data).toMatchObject({ outcome: 'mismatched' });
  });
});
