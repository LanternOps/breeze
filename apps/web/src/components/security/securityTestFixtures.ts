import type { DeviceListSecurityStatusProjection } from '@breeze/shared';

/** A `securityStatus` projection value for tests: a protected, encrypted, compliant Windows device. */
export function securityStatusFixture(
  over: Partial<DeviceListSecurityStatusProjection> = {},
): DeviceListSecurityStatusProjection {
  return {
    provider: { id: 'windows_defender', name: 'Microsoft Defender', vendor: 'Microsoft' },
    providerVersion: null,
    definitionsVersion: null,
    definitionsUpdatedAt: null,
    realTimeProtection: true,
    threatsDetected: 0,
    lastScanAt: null,
    lastScanType: null,
    status: 'protected',
    riskLevel: 'low',
    gatekeeperEnabled: null,
    firewallEnabled: true,
    encryptionStatus: 'encrypted',
    encryptionMethod: 'bitlocker',
    encryptionVolumes: [],
    recoveryKeyEscrowed: true,
    passwordPolicyCompliant: true,
    passwordPolicyChecks: [],
    localAccounts: 0,
    adminAccounts: 0,
    ...over,
  };
}
