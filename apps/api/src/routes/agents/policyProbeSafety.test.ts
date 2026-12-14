import { describe, expect, it } from 'vitest';
import {
  comparePolicyRegistryValueMatchKey,
  isAllowedPolicyConfigProbe,
  isAllowedPolicyRegistryProbe,
  isSecretPolicyRegistryValue,
  policyRegistryValueMatchKey,
  sanitizePolicyConfigStateEntries,
  storablePolicyRegistryValue,
  sanitizePolicyRegistryStateEntries,
} from './policyProbeSafety';

describe('policy config probe safety', () => {
  it('allows known compliance config paths and keys', () => {
    expect(isAllowedPolicyConfigProbe('/etc/ssh/sshd_config', 'PermitRootLogin')).toBe(true);
    expect(isAllowedPolicyConfigProbe('/etc/sysctl.d/99-hardening.conf', 'net.ipv4.ip_forward')).toBe(true);
  });

  it('rejects arbitrary config paths and sensitive key names', () => {
    expect(isAllowedPolicyConfigProbe('/etc/breeze/agent.yaml', 'auth_token')).toBe(false);
    expect(isAllowedPolicyConfigProbe('/root/.ssh/config', 'IdentityFile')).toBe(false);
    expect(isAllowedPolicyConfigProbe('/etc/ssh/sshd_config', 'ApiToken')).toBe(false);
    expect(isAllowedPolicyConfigProbe('/etc/../etc/shadow', 'root')).toBe(false);
  });

  it('drops unsafe state entries before persistence', () => {
    const entries = sanitizePolicyConfigStateEntries([
      { filePath: '/etc/ssh/sshd_config', configKey: 'PermitRootLogin', configValue: 'no' },
      { filePath: '/etc/breeze/agent.yaml', configKey: 'auth_token', configValue: 'secret' },
    ]);

    expect(entries).toEqual([
      { filePath: '/etc/ssh/sshd_config', configKey: 'PermitRootLogin', configValue: 'no' },
    ]);
  });
});

describe('policy registry probe safety (#11976)', () => {
  it('allows ordinary policy registry paths in either hive spelling and separator', () => {
    expect(isAllowedPolicyRegistryProbe('HKLM\\SOFTWARE\\Policies\\Microsoft\\Power\\PowerSettings\\{GUID}')).toBe(true);
    expect(isAllowedPolicyRegistryProbe('HKEY_LOCAL_MACHINE/SOFTWARE/Contoso')).toBe(true);
    expect(isAllowedPolicyRegistryProbe('HKCU\\SAM\\NotTheCredentialStore')).toBe(true);
  });

  it('rejects the credential stores (SAM, SECURITY / LSA secrets) however they are spelled', () => {
    expect(isAllowedPolicyRegistryProbe('HKLM\\SAM\\SAM\\Domains\\Account')).toBe(false);
    expect(isAllowedPolicyRegistryProbe('HKEY_LOCAL_MACHINE\\SECURITY\\Policy\\Secrets')).toBe(false);
    expect(isAllowedPolicyRegistryProbe(' hklm/security ')).toBe(false);
    expect(isAllowedPolicyRegistryProbe('HKLM\\SOFTWARE\\..\\SAM')).toBe(false);
    expect(isAllowedPolicyRegistryProbe('HKLM\\\\SAM')).toBe(false);
    // Windows compares key names upper-cased: U+017F (long s) and U+0131
    // (dotless i) upper-case to ASCII S / I, so these open SAM / SECURITY.
    expect(isAllowedPolicyRegistryProbe('HKLM\\ſam\\SAM')).toBe(false);
    expect(isAllowedPolicyRegistryProbe('HKLM\\SECURıTY\\Policy')).toBe(false);
    // The agent trims the sub-path, so leading whitespace still opens SAM.
    expect(isAllowedPolicyRegistryProbe('HKLM \\ SAM\\SAM')).toBe(false);
  });

  it('drops credential-store registry state entries before persistence', () => {
    const entries = sanitizePolicyRegistryStateEntries([
      { registryPath: 'HKLM\\SOFTWARE\\Contoso', valueName: 'Enabled', valueData: 1 },
      { registryPath: 'HKLM\\SECURITY\\Policy\\Secrets\\X', valueName: 'CurrVal', valueData: 'secret' },
    ]);

    expect(entries).toEqual([
      { registryPath: 'HKLM\\SOFTWARE\\Contoso', valueName: 'Enabled', valueData: 1 },
    ]);
  });
});

const ORG_A = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
const ORG_B = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
const WINLOGON = 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon';

describe('secret-bearing registry values are kept only as a match key', () => {
  it('recognises the autologon password however the hive, separator, case and 32-bit view are written', () => {
    for (const path of [
      'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon',
      'HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon',
      'hklm/software/microsoft/windows nt/currentversion/winlogon',
      'HKLM\\ SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon\\',
      'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon',
    ]) {
      expect(isSecretPolicyRegistryValue(path, 'DefaultPassword'), path).toBe(true);
      expect(isSecretPolicyRegistryValue(path, ' defaultpassword '), path).toBe(true);
    }
    expect(isSecretPolicyRegistryValue('HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon', 'AltDefaultPassword')).toBe(true);
  });

  it('leaves ordinary values, and the same names under other keys, as reported values', () => {
    const winlogon = 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon';
    expect(isSecretPolicyRegistryValue(winlogon, 'AutoAdminLogon')).toBe(false);
    expect(isSecretPolicyRegistryValue(winlogon, 'DefaultUserName')).toBe(false);
    expect(isSecretPolicyRegistryValue('HKLM\\SOFTWARE\\Policies\\Example', 'DefaultPassword')).toBe(false);
    expect(isSecretPolicyRegistryValue('HKCU\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon', 'DefaultPassword')).toBe(false);
  });

  it('gives one key for values a compliance rule treats as equal, and different keys otherwise', () => {
    const key = policyRegistryValueMatchKey(ORG_A, 'Synthetic-Pass-123');
    expect(key).not.toContain('Synthetic');
    expect(key).not.toContain('synthetic');
    expect(policyRegistryValueMatchKey(ORG_A, '  synthetic-pass-123 ')).toBe(key);
    expect(policyRegistryValueMatchKey(ORG_A, 'Synthetic-Pass-124')).not.toBe(key);
    expect(policyRegistryValueMatchKey(ORG_A, null)).toBeNull();
  });

  it('keys the same value differently in two organizations', () => {
    // Compare the keyed part alone: a visible organization label would differ anyway.
    const keyed = (key: string | null) => key!.slice(key!.lastIndexOf(':') + 1);
    const a = policyRegistryValueMatchKey(ORG_A, 'Synthetic-Pass-123');
    const b = policyRegistryValueMatchKey(ORG_B, 'Synthetic-Pass-123');
    expect(keyed(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(keyed(a)).not.toBe(keyed(b));
    const storedA = storablePolicyRegistryValue(ORG_A, WINLOGON, 'DefaultPassword', 'Synthetic-Pass-123');
    const storedB = storablePolicyRegistryValue(ORG_B, WINLOGON, 'DefaultPassword', 'Synthetic-Pass-123');
    expect(storedA).toBe(a);
    expect(keyed(storedA)).not.toBe(keyed(storedB));
  });

  it('within one organization matches the right expected value and not a wrong one', () => {
    const stored = storablePolicyRegistryValue(ORG_A, WINLOGON, 'DefaultPassword', 'Synthetic-Pass-123');
    expect(comparePolicyRegistryValueMatchKey(ORG_A, stored, ' synthetic-pass-123')).toBe('matched');
    expect(comparePolicyRegistryValueMatchKey(ORG_A, stored, 'Synthetic-Pass-124')).toBe('mismatched');
  });

  it('never matches when the organization cannot be read or the key belongs to another organization', () => {
    const stored = storablePolicyRegistryValue(ORG_A, WINLOGON, 'DefaultPassword', 'Synthetic-Pass-123');
    expect(comparePolicyRegistryValueMatchKey('', stored, 'Synthetic-Pass-123')).toBe('withheld');
    expect(comparePolicyRegistryValueMatchKey(ORG_B, stored, 'Synthetic-Pass-123')).toBe('withheld');
    expect(policyRegistryValueMatchKey('', 'Synthetic-Pass-123')).toBeNull();
    // Nothing is stored for a device whose organization cannot be read.
    expect(storablePolicyRegistryValue('', WINLOGON, 'DefaultPassword', 'Synthetic-Pass-123')).toBeNull();
    // An ordinary value is stored as reported, whatever the organization.
    expect(storablePolicyRegistryValue('', WINLOGON, 'AutoAdminLogon', '1')).toBe('1');
  });
});
