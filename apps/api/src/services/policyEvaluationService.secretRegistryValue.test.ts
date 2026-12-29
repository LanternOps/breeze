import { describe, expect, it } from 'vitest';
import { __evaluateRulesForDevice } from './policyEvaluationService';
import { policyRegistryValueMatchKey } from '../routes/agents/policyProbeSafety';

// The autologon password is stored only as a match key (a keyed fingerprint of
// the value), never as the value. A rule that compares it still decides, by
// comparing the key of its expected value with the stored key.

const PATH = 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon';
const NAME = 'DefaultPassword';
const WINDOWS = { osType: 'windows', osVersion: '10.0.19045' };
// The debug evaluator evaluates a device of this organization.
const DEVICE_ORG = 'debug-org';

function rule(expected?: string) {
  return [{ type: 'registry_check', registryPath: PATH, registryValueName: NAME, ...(expected !== undefined ? { registryExpectedValue: expected } : {}) }];
}
function stored(valueData: string | null) {
  return [{ registryPath: PATH, valueName: NAME, valueData, valueType: 'REG_SZ', valueTruncated: false }];
}

describe('policy evaluation of a secret-bearing registry value', () => {
  it('passes when the expected value has the stored match key', () => {
    const result = __evaluateRulesForDevice(rule('Synthetic-Pass-123'), { device: WINDOWS, registryState: stored(policyRegistryValueMatchKey(DEVICE_ORG, 'Synthetic-Pass-123')) });
    expect(result.details[0]).toMatchObject({ passed: true, data: { outcome: 'matched' } });
  });

  it('fails when the expected value has a different key', () => {
    const result = __evaluateRulesForDevice(rule('Other-Pass'), { device: WINDOWS, registryState: stored(policyRegistryValueMatchKey(DEVICE_ORG, 'Synthetic-Pass-123')) });
    expect(result.details[0]).toMatchObject({ passed: false, data: { outcome: 'mismatched' } });
  });

  it('a rule that only needs the value to exist still passes', () => {
    const result = __evaluateRulesForDevice(rule(), { device: WINDOWS, registryState: stored(policyRegistryValueMatchKey(DEVICE_ORG, 'Synthetic-Pass-123')) });
    expect(result.details[0]?.passed).toBe(true);
  });

  it('a value stored as reported before keys were kept is not assessed until the device reports again', () => {
    const result = __evaluateRulesForDevice(rule('Synthetic-Pass-123'), { device: WINDOWS, registryState: stored('Synthetic-Pass-123') });
    expect(result.details[0]?.passed).toBeNull();
    expect(result.details[0]?.data).toMatchObject({ outcome: 'value_withheld', reason: 'value_withheld' });
  });

  it('a key stored for another organization is not assessed, never matched', () => {
    const result = __evaluateRulesForDevice(rule('Synthetic-Pass-123'), { device: WINDOWS, registryState: stored(policyRegistryValueMatchKey('another-org', 'Synthetic-Pass-123')) });
    expect(result.details[0]?.passed).toBeNull();
    expect(result.details[0]?.data).toMatchObject({ outcome: 'value_withheld', reason: 'value_withheld' });
  });

  it('control: an ordinary value is still compared as reported', () => {
    const result = __evaluateRulesForDevice(
      [{ type: 'registry_check', registryPath: PATH, registryValueName: 'AutoAdminLogon', registryExpectedValue: '1' }],
      { device: WINDOWS, registryState: [{ registryPath: PATH, valueName: 'AutoAdminLogon', valueData: '1', valueType: 'REG_SZ', valueTruncated: false }] },
    );
    expect(result.details[0]).toMatchObject({ passed: true, data: { outcome: 'matched' } });
  });

  // The stored result is readable with devices:read. Next to outcome
  // 'matched', the rule author's expected value would state the device's
  // secret, so a secret-bearing value's result never carries it.
  it.each([
    ['matched', stored(policyRegistryValueMatchKey(DEVICE_ORG, 'Synthetic-Pass-123'))],
    ['mismatched', stored(policyRegistryValueMatchKey(DEVICE_ORG, 'Other-Pass'))],
    ['value_withheld', stored('Synthetic-Pass-123')],
    ['not_found', []],
  ] as const)('the stored %s result never carries the expected value', (outcome, registryState) => {
    const result = __evaluateRulesForDevice(rule('Synthetic-Pass-123'), { device: WINDOWS, registryState: [...registryState] });
    expect(result.details[0]?.data).toMatchObject({ outcome });
    expect(result.details[0]?.data).not.toHaveProperty('expectedValue');
    expect(JSON.stringify(result.details[0])).not.toContain('Synthetic-Pass-123');
  });

  it('control: an ordinary value still records the expected value', () => {
    const result = __evaluateRulesForDevice(
      [{ type: 'registry_check', registryPath: PATH, registryValueName: 'AutoAdminLogon', registryExpectedValue: '1' }],
      { device: WINDOWS, registryState: [{ registryPath: PATH, valueName: 'AutoAdminLogon', valueData: '1', valueType: 'REG_SZ', valueTruncated: false }] },
    );
    expect(result.details[0]?.data).toMatchObject({ outcome: 'matched', expectedValue: '1' });
  });
});
