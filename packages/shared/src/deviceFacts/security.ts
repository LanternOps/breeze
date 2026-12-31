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
 *
 * Encryption state and method, password policy and the two account counts are
 * no facts: they stay filter fields of the `securityStatus` projection, for a
 * request that includes it.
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
    // A report without a count is stored as 0: 0 is "none reported", not "none found", and a device that reported is never unknown.
    { key: 'securityStatus.threatsDetected', label: 'Threats', type: 'number', operators: FACT_NUMBER, sortKey: 'securityStatus.threatsDetected' },
    // Read from the escrowed keys, not from the report: a device without a report has a yes or no too, by which it filters and sorts.
    {
      key: 'securityStatus.recoveryKeyEscrowed', label: 'Recovery key', type: 'boolean', operators: FACT_IS,
      sortKey: 'securityStatus.recoveryKeyEscrowed', alwaysKnown: true,
    },
  ],
};
