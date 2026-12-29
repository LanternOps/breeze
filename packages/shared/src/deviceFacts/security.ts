import { FACT_ENUM, FACT_IS, FACT_KNOWN, FACT_NUMBER } from './operators';
import type { DeviceFactFamilyDefinition } from './types';

/** The ids of the API's `providerCatalog`, in its order. */
const PROVIDERS = [
  'windows_defender', 'bitdefender', 'sophos', 'sentinelone', 'crowdstrike', 'malwarebytes', 'eset', 'kaspersky',
  'elastic_defend', 'emsisoft', 'webroot', 'withsecure', 'cylance', 'trend_micro', 'other', 'unknown', 'breeze',
] as const;

/**
 * The security report and the escrowed recovery key. The sort keys stay in
 * `constants/deviceListSecurityStatus.ts`, beside those of the page fields
 * (status, risk level, last scan, definitions date) that are no facts.
 */
export const SECURITY_FACTS: DeviceFactFamilyDefinition = {
  family: 'security',
  projection: 'securityStatus',
  groupUse: true,
  fields: [
    { key: 'securityStatus.reported', label: 'Security report', type: 'boolean', operators: FACT_IS, alwaysKnown: true },
    { key: 'securityStatus.provider', label: 'Antivirus', type: 'enum', operators: FACT_ENUM, values: PROVIDERS, sortKey: 'securityStatus.provider' },
    {
      key: 'securityStatus.antivirusStatus', label: 'Antivirus status', type: 'enum', operators: FACT_ENUM,
      values: ['protected', 'unprotected', 'unknown'], sortKey: 'securityStatus.antivirusStatus',
    },
    {
      key: 'securityStatus.realTimeProtection', label: 'Real-time protection', type: 'boolean',
      operators: [...FACT_IS, ...FACT_KNOWN], sortKey: 'securityStatus.realTimeProtection',
    },
    {
      key: 'securityStatus.firewallEnabled', label: 'Firewall', type: 'boolean',
      operators: [...FACT_IS, ...FACT_KNOWN], sortKey: 'securityStatus.firewallEnabled',
    },
    {
      key: 'securityStatus.passwordPolicyCompliant', label: 'Password policy', type: 'boolean',
      operators: [...FACT_IS, ...FACT_KNOWN], sortKey: 'securityStatus.passwordPolicyCompliant',
    },
    // Stored as 0 when a report has no count, so it is never unknown on a device that reported.
    { key: 'securityStatus.threatsDetected', label: 'Threats', type: 'number', operators: FACT_NUMBER, sortKey: 'securityStatus.threatsDetected' },
    {
      key: 'securityStatus.encryptionStatus', label: 'Encryption', type: 'enum', operators: FACT_ENUM,
      values: ['encrypted', 'partial', 'unencrypted', 'unknown'], sortKey: 'securityStatus.encryptionStatus',
    },
    {
      key: 'securityStatus.encryptionMethod', label: 'Encryption method', type: 'enum', operators: FACT_ENUM,
      // An agent reports the first four; the server adds `none` (unencrypted) and `unknown`. Compared exactly.
      values: ['bitlocker', 'filevault', 'luks', 'zfs', 'none', 'unknown'], sortKey: 'securityStatus.encryptionMethod',
    },
    // Read from the escrowed keys, not from the report.
    {
      key: 'securityStatus.recoveryKeyEscrowed', label: 'Recovery key', type: 'boolean', operators: FACT_IS,
      sortKey: 'securityStatus.recoveryKeyEscrowed', alwaysKnown: true,
    },
    {
      key: 'securityStatus.localAccounts', label: 'Local accounts', type: 'number',
      operators: [...FACT_NUMBER, ...FACT_KNOWN], newOperators: FACT_KNOWN, sortKey: 'securityStatus.localAccounts',
    },
    {
      key: 'securityStatus.adminAccounts', label: 'Admin accounts', type: 'number',
      operators: [...FACT_NUMBER, ...FACT_KNOWN], newOperators: FACT_KNOWN, sortKey: 'securityStatus.adminAccounts',
    },
  ],
};
