/**
 * Sort keys of the `securityStatus` projection of `POST /devices/query`
 * (feature #13852 W6b), joined into `DEVICE_LIST_PROJECTION_SORT_KEYS`.
 */
export const DEVICE_LIST_SECURITY_STATUS_SORT_KEYS = [
  'securityStatus.status',
  'securityStatus.antivirusStatus',
  'securityStatus.riskLevel',
  'securityStatus.provider',
  'securityStatus.realTimeProtection',
  'securityStatus.threatsDetected',
  'securityStatus.lastScanAt',
  'securityStatus.definitionsUpdatedAt',
  'securityStatus.firewallEnabled',
  'securityStatus.encryptionStatus',
  'securityStatus.encryptionMethod',
  'securityStatus.recoveryKeyEscrowed',
  'securityStatus.passwordPolicyCompliant',
  'securityStatus.localAccounts',
  'securityStatus.adminAccounts',
] as const;
