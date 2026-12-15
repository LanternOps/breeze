/**
 * `projections.securityStatus` of a device list row (feature #13852 W6b): the
 * device's security report, for the Encryption, Firewall, Password policy and
 * Antivirus pages. Every value equals what that page's own endpoint returns for
 * the device (`/security/encryption`, `/security/firewall`,
 * `/security/password-policy`, `/security/status`). A device that has never
 * reported carries the same defaults those endpoints give it.
 */

/** Antivirus posture, as `/security/status` computes it. */
export type DeviceListSecurityState = 'protected' | 'at_risk' | 'unprotected' | 'offline';
export type DeviceListSecurityRiskLevel = 'low' | 'medium' | 'high' | 'critical';
export type DeviceListEncryptionState = 'encrypted' | 'partial' | 'unencrypted';

/** One volume as `/security/encryption` returns it: what the agent reported, or one row for the system volume when it reported none. */
export interface DeviceListEncryptionVolume {
  drive: string;
  encrypted: boolean;
  method: string;
  status: string | null;
  percentEncrypted: number | null;
}

/** One password policy check as `/security/password-policy` returns it. */
export interface DeviceListPasswordPolicyCheck {
  rule: string;
  key: string;
  pass: boolean;
  current?: string;
  required?: string;
}

export interface DeviceListSecurityStatusProjection {
  /** Antivirus product: a known provider id, `other` when unrecognised or never reported. */
  provider: { id: string; name: string; vendor: string };
  providerVersion: string | null;
  definitionsVersion: string | null;
  /** ISO 8601, UTC. */
  definitionsUpdatedAt: string | null;
  /** `null`: not reported. */
  realTimeProtection: boolean | null;
  threatsDetected: number;
  /** ISO 8601, UTC. */
  lastScanAt: string | null;
  lastScanType: string | null;
  status: DeviceListSecurityState;
  riskLevel: DeviceListSecurityRiskLevel;
  gatekeeperEnabled: boolean | null;
  /** `null`: not reported. */
  firewallEnabled: boolean | null;
  encryptionStatus: DeviceListEncryptionState;
  /** What the agent reported (`bitlocker`, `filevault`, a Linux volume method), `none` when unencrypted, else `unknown`. */
  encryptionMethod: string;
  /** The first 100 reported. */
  encryptionVolumes: DeviceListEncryptionVolume[];
  /** At least one active recovery key is escrowed. Only this yes/no: never the key or its id. */
  recoveryKeyEscrowed: boolean;
  passwordPolicyCompliant: boolean;
  /** The first 100 reported; `passwordPolicyCompliant` reads them all. */
  passwordPolicyChecks: DeviceListPasswordPolicyCheck[];
  localAccounts: number;
  adminAccounts: number;
}
