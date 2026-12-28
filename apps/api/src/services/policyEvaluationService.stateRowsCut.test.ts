import { describe, expect, it } from 'vitest';
import { __evaluateRulesForDevice } from './policyEvaluationService';

// Evaluation reads at most DEVICE_POLICY_STATE_ROW_LIMIT stored rows per
// device. When a device holds more, a value missing from what was read may
// still be stored, so the rule is not assessed rather than failed.

const WINDOWS = { osType: 'windows', osVersion: '10.0.19045' };
const LINUX = { osType: 'linux', osVersion: '6.1' };
const PATH = 'HKLM\\SOFTWARE\\Policies\\Example';

describe('policy evaluation of a device holding more stored rows than were read', () => {
  it('a registry value missing from the rows read is not assessed, not failed', () => {
    const result = __evaluateRulesForDevice(
      [{ type: 'registry_check', registryPath: PATH, registryValueName: 'Enabled', registryExpectedValue: '1' }],
      { device: WINDOWS, registryState: [], registryStateCut: true },
    );
    expect(result.details[0]).toMatchObject({ passed: null, data: { reason: 'state_rows_cut' } });
  });

  it('a config key missing from the rows read is not assessed, not failed', () => {
    const result = __evaluateRulesForDevice(
      [{ type: 'config_check', configFilePath: '/etc/ssh/sshd_config', configKey: 'PermitRootLogin', configExpectedValue: 'no' }],
      { device: LINUX, configState: [], configStateCut: true },
    );
    expect(result.details[0]).toMatchObject({ passed: null, data: { reason: 'state_rows_cut' } });
  });

  it('control: with every row read, a missing value still fails', () => {
    const result = __evaluateRulesForDevice(
      [{ type: 'registry_check', registryPath: PATH, registryValueName: 'Enabled', registryExpectedValue: '1' }],
      { device: WINDOWS, registryState: [] },
    );
    expect(result.details[0]).toMatchObject({ passed: false, data: { outcome: 'not_found' } });
  });

  it('control: a value that was read is still compared when the device holds more rows', () => {
    const result = __evaluateRulesForDevice(
      [{ type: 'registry_check', registryPath: PATH, registryValueName: 'Enabled', registryExpectedValue: '1' }],
      {
        device: WINDOWS,
        registryState: [{ registryPath: PATH, valueName: 'Enabled', valueData: '0', valueType: 'REG_DWORD', valueTruncated: false }],
        registryStateCut: true,
      },
    );
    expect(result.details[0]).toMatchObject({ passed: false, data: { outcome: 'mismatched' } });
  });
});
