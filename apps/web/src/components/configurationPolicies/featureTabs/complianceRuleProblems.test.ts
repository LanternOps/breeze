import { describe, expect, it } from 'vitest';
import { complianceRuleProblems, evaluatedRuleType, minimumFreeGb, shownVersionOperator } from './complianceRuleProblems';

// The cases of the evaluator (apps/api/src/services/policyEvaluationService.ts:
// readString, readNumber and one function per rule type). `{}` means that a
// device can pass the rule; a named field means that the rule fails on every
// device whatever the device reports.
const OK = {};
const CASES: Array<[Record<string, unknown> | object, Record<string, string>]> = [
  // readNumber(minGb ?? diskSpaceGB)
  [{ type: 'disk_space_minimum', minGb: 10 }, OK],
  [{ type: 'disk_space_minimum', minGb: 0 }, OK],
  [{ type: 'disk_space_minimum', minGb: -5 }, OK],
  [{ type: 'disk_space_minimum', diskSpaceGB: 20 }, OK],
  [{ type: 'disk_space_minimum', minGb: null, diskSpaceGB: 20 }, OK],
  [{ type: 'disk_space_minimum', minGb: 10, diskSpaceGB: 0 }, OK],
  [{ type: 'disk_space_minimum', minGb: 10, diskSpaceGB: 'x' }, OK],
  [{ type: 'disk_space_minimum', minGb: '20' }, OK],
  [{ type: 'disk_space_minimum', minGb: '20 GB' }, OK],
  [{ type: 'disk_space_minimum' }, { minGb: 'number' }],
  [{ type: 'disk_space_minimum', minGb: null, diskSpaceGB: null }, { minGb: 'number' }],
  // A blank minGb is not absent: `??` does not fall back to the older field.
  [{ type: 'disk_space_minimum', minGb: '', diskSpaceGB: 20 }, { minGb: 'number' }],
  [{ type: 'disk_space_minimum', minGb: 'much' }, { minGb: 'number' }],
  [{ type: 'disk_space_minimum', minGb: true }, { minGb: 'number' }],
  // A name, and a version unless the operator asks for none
  [{ type: 'required_software', softwareName: 'A' }, OK],
  [{ type: 'required_software', softwareName: 'A', versionOperator: 'any' }, OK],
  [{ type: 'required_software', softwareName: 'A', versionOperator: 'newest' }, OK],
  [{ type: 'required_software', softwareName: 'A', versionOperator: null, softwareVersion: null }, OK],
  [{ type: 'required_software', softwareName: 'A', versionOperator: 'gte', softwareVersion: '1' }, OK],
  ...['eq', 'exact', 'gte', 'gt', 'minimum', 'lte', 'maximum', 'GTE', ' minimum '].map(
    (versionOperator): [object, Record<string, string>] => [
      { type: 'required_software', softwareName: 'A', versionOperator, softwareVersion: ' ' },
      { softwareVersion: 'version' },
    ],
  ),
  [{ type: 'required_software', softwareName: 'A', versionOperator: 'gte', softwareVersion: 2 }, { softwareVersion: 'version' }],
  [{ type: 'required_software', softwareName: ' ' }, { softwareName: 'value' }],
  [{ type: 'required_software', softwareName: 7 }, { softwareName: 'value' }],
  // readString(prohibitedName ?? softwareName)
  [{ type: 'prohibited_software', prohibitedName: 'A' }, OK],
  [{ type: 'prohibited_software', softwareName: 'A' }, OK],
  [{ type: 'prohibited_software', prohibitedName: null, softwareName: 'A' }, OK],
  [{ type: 'prohibited_software', prohibitedName: '', softwareName: 'A' }, { prohibitedName: 'value' }],
  [{ type: 'prohibited_software' }, { prohibitedName: 'value' }],
  [{ type: 'os_version' }, OK],
  [{ type: 'os_version', osType: 'Windows', minOsVersion: '10' }, OK],
  [{ type: 'os_version', osType: 'beos' }, OK],
  [{ type: 'registry_check', registryPath: 'HKLM', registryValueName: 'V' }, OK],
  [{ type: 'registry_check', registryPath: 'HKLM' }, { registryValueName: 'value' }],
  [{ type: 'registry_check' }, { registryPath: 'value', registryValueName: 'value' }],
  [{ type: 'config_check', configFilePath: '/etc/x', configKey: 'k' }, OK],
  [{ type: 'config_check', configKey: 'k' }, { configFilePath: 'value' }],
  // Values the evaluator does not look at
  [{ type: 'config_check', configFilePath: '/etc/x', configKey: 'k', description: 5, remediation: { type: 'x' }, minGb: 0 }, OK],
  // The type is trimmed, and read from `name` when there is none
  [{ type: ' disk_space_minimum ' }, { minGb: 'number' }],
  [{ name: 'registry_check', registryPath: 'HKLM' }, { registryValueName: 'value' }],
  // An unknown type has no field to point at
  [{ type: 'config_file_check' }, OK],
  [{}, OK],
];

describe('complianceRuleProblems follows the evaluator', () => {
  it.each(CASES)('%j lacks %j', (rule, problems) => {
    expect(complianceRuleProblems(rule)).toEqual(problems);
  });
});

describe('a rule that should run a script', () => {
  const rule = { type: 'registry_check', registryPath: 'HKLM', registryValueName: 'V' };
  it.each([
    [{ type: 'script', scriptId: '' }, { remediation: 'script' }],
    [{ type: 'script', scriptId: ' ' }, { remediation: 'script' }],
    [{ type: 'script' }, { remediation: 'script' }],
    [{ type: 'script', scriptName: 'Fix it' }, { remediation: 'script' }],
    [{ type: 'script', scriptId: 's-1' }, {}],
    [{ type: 'none' }, {}],
    [{ type: 'software_deploy', catalogId: 'c-1' }, {}],
    [null, {}],
    [undefined, {}],
  ])('%j lacks %j', (remediation, problems) => {
    expect(complianceRuleProblems({ ...rule, remediation })).toEqual(problems);
  });

  it('is asked for it whatever its type', () => {
    expect(complianceRuleProblems({ type: 'config_file_check', remediation: { type: 'script', scriptId: '' } })).toEqual({ remediation: 'script' });
  });
});

describe('what the form shows is what the evaluator reads', () => {
  it.each([
    [{ minGb: 0 }, 0],
    [{ minGb: null, diskSpaceGB: 20 }, 20],
    [{ minGb: 10, diskSpaceGB: 0 }, 10],
    [{ minGb: '20 GB' }, 20],
    [{ minGb: '', diskSpaceGB: 20 }, null],
  ])('%j asks for %j GB', (rule, gb) => {
    expect(minimumFreeGb(rule)).toBe(gb);
  });

  it.each([['GT', 'gte'], [' exact ', 'eq'], ['newest', 'any'], [undefined, 'any'], [5, 'any']])('operator %j is %j', (stored, shown) => {
    expect(shownVersionOperator(stored)).toBe(shown);
  });

  it('knows the type under either key', () => {
    expect(evaluatedRuleType({ type: ' os_version ' })).toBe('os_version');
    expect(evaluatedRuleType({ name: 'os_version' })).toBe('os_version');
    expect(evaluatedRuleType({ type: 'other' })).toBe('other');
  });
});
