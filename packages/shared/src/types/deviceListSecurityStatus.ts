/**
 * `projections.securityStatus` of a device list row (feature #13852 W6b): the
 * device's security report, for the Encryption, Firewall, Password policy and
 * Antivirus pages. Every value equals what that page's own endpoint returns for
 * the device (`/security/encryption`, `/security/firewall`,
 * `/security/password-policy`, `/security/status`) when it has a security
 * report. A device with no report row has `reported: false` and every value
 * made from the report `null` (the endpoints give it defaults instead), so it
 * is neither unencrypted, non-compliant, unprotected nor any provider.
 * `recoveryKeyEscrowed` is read from the escrowed keys, not the report, and
 * keeps its value either way.
 */

/** Antivirus posture, as `/security/status` computes it. */
export type DeviceListSecurityState = 'protected' | 'at_risk' | 'unprotected' | 'offline';
/** The antivirus-only status: real-time protection and active threats; `unknown` is no real-time reading. */
export type DeviceListAntivirusState = 'protected' | 'unprotected' | 'unknown';
export type DeviceListSecurityRiskLevel = 'low' | 'medium' | 'high' | 'critical';
/** `unknown`: the device sent a report whose encryption state it could not read. */
export type DeviceListEncryptionState = 'encrypted' | 'partial' | 'unencrypted' | 'unknown';

/** One volume as `/security/encryption` returns it: what the agent reported, or one row for the system volume when it reported none. */
export interface DeviceListEncryptionVolume {
  drive: string;
  /** `null`: the report does not say whether the volume is protected. */
  encrypted: boolean | null;
  method: string;
  status: string | null;
  percentEncrypted: number | null;
}

/** One password policy check as `/security/password-policy` returns it. */
export interface DeviceListPasswordPolicyCheck {
  rule: string;
  key: string;
  /** The check passed. `false` for a failure and for a setting nobody read: `result` tells them apart. */
  pass: boolean;
  result: 'pass' | 'fail' | 'unknown';
  current?: string;
  required?: string;
}

export interface DeviceListSecurityStatusProjection {
  /** The device has a security report row; `false`: every value below but `recoveryKeyEscrowed` is `null`. */
  reported: boolean;
  /** Antivirus product: a known provider id, `other` when unrecognised. */
  provider: { id: string; name: string; vendor: string } | null;
  providerVersion: string | null;
  definitionsVersion: string | null;
  /** ISO 8601, UTC. */
  definitionsUpdatedAt: string | null;
  /** `null`: not reported. */
  realTimeProtection: boolean | null;
  /** A report without a count is stored as 0, so 0 is "none reported", not "none found"; `null` only without a report. */
  threatsDetected: number | null;
  /** ISO 8601, UTC. */
  lastScanAt: string | null;
  lastScanType: string | null;
  /** `offline` for a device that is not online, whatever it reported. */
  status: DeviceListSecurityState | null;
  /** Antivirus only (#14548): holds while the device is offline or updating. */
  antivirusStatus: DeviceListAntivirusState | null;
  riskLevel: DeviceListSecurityRiskLevel | null;
  gatekeeperEnabled: boolean | null;
  /** `null`: not reported. */
  firewallEnabled: boolean | null;
  encryptionStatus: DeviceListEncryptionState | null;
  /** What the agent reported (`bitlocker`, `filevault`, a Linux volume method), `none` when unencrypted, else `unknown`. */
  encryptionMethod: string | null;
  /** From the first 100 volumes reported; `encryptionMethod` reads the same ones. */
  encryptionVolumes: DeviceListEncryptionVolume[] | null;
  /** At least one active recovery key is escrowed. Only this yes/no: never the key or its id. From the keys, not the report: a device without a report has it too, and sorts by it among the others. */
  recoveryKeyEscrowed: boolean;
  /** `false` only for a measured failure; `null` with `reported`: none failed, but some setting was not read. */
  passwordPolicyCompliant: boolean | null;
  /** From the first 100 checks reported; `passwordPolicyCompliant` reads the same ones. */
  passwordPolicyChecks: DeviceListPasswordPolicyCheck[] | null;
  /** Accounts listed (the first 1000 are counted) or the count the report states, whichever is more; `null` when the report gives neither. */
  localAccounts: number | null;
  adminAccounts: number | null;
}
