/**
 * The antivirus providers the `securityStatus` projection's `provider` filter
 * takes, by id, with the product names the API gives them. A hand mirror of
 * `providerCatalog` in `apps/api/src/routes/security/schemas.ts`, pinned by
 * `antivirusProviders.apiParity.test.ts`. `unknown` (collection failed) is
 * localized by the page; every other name is a product name.
 */
export const ANTIVIRUS_PROVIDERS: ReadonlyArray<{ id: string; name: string }> = [
  { id: 'windows_defender', name: 'Microsoft Defender' },
  { id: 'bitdefender', name: 'Bitdefender' },
  { id: 'sophos', name: 'Sophos' },
  { id: 'sentinelone', name: 'SentinelOne Singularity' },
  { id: 'crowdstrike', name: 'CrowdStrike Falcon' },
  { id: 'malwarebytes', name: 'Malwarebytes' },
  { id: 'eset', name: 'ESET' },
  { id: 'kaspersky', name: 'Kaspersky' },
  { id: 'elastic_defend', name: 'Elastic Defend' },
  { id: 'emsisoft', name: 'Emsisoft' },
  { id: 'webroot', name: 'Webroot SecureAnywhere' },
  { id: 'withsecure', name: 'WithSecure Elements' },
  { id: 'cylance', name: 'Aurora Endpoint Defense (CylancePROTECT)' },
  { id: 'trend_micro', name: 'Trend Micro' },
  { id: 'other', name: 'Other' },
  { id: 'unknown', name: 'Unknown' },
  { id: 'breeze', name: 'Breeze IOC scan' },
];
