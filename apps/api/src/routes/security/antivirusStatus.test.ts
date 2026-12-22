/**
 * The antivirus-only status (#14548): real-time protection and active threats,
 * nothing else. Firewall, encryption and device state never feed it, and a
 * null reading is unknown, never unprotected (#8252).
 */
import { describe, expect, it } from 'vitest';
import { computeAntivirusStatus, computePosture } from './helpers';
import type { StatusRow } from './schemas';

const row = (over: Partial<StatusRow> = {}): StatusRow => ({
  deviceId: 'd', orgId: 'o', deviceName: 'pc', os: 'windows', deviceState: 'online',
  provider: 'windows_defender', providerVersion: null, definitionsVersion: null, definitionsDate: null,
  realTimeProtection: true, threatCount: 0, firewallEnabled: true, encryptionStatus: 'encrypted',
  encryptionDetails: null, localAdminSummary: null, passwordPolicySummary: null, gatekeeperEnabled: null,
  lastScan: null, lastScanType: null,
  ...over,
} as StatusRow);

describe('computeAntivirusStatus', () => {
  it('is protected when real-time protection is on and no threats are active', () => {
    expect(computeAntivirusStatus(row())).toBe('protected');
  });

  it('is unprotected when real-time protection is reported off', () => {
    expect(computeAntivirusStatus(row({ realTimeProtection: false }))).toBe('unprotected');
  });

  it('is unprotected when threats are active, even with protection on or unread', () => {
    expect(computeAntivirusStatus(row({ threatCount: 2 }))).toBe('unprotected');
    expect(computeAntivirusStatus(row({ realTimeProtection: null, threatCount: 1 }))).toBe('unprotected');
  });

  it('is unknown when there is no real-time reading, never unprotected', () => {
    expect(computeAntivirusStatus(row({ realTimeProtection: null }))).toBe('unknown');
  });

  it('ignores firewall, encryption and device state', () => {
    const noisy = row({ firewallEnabled: false, encryptionStatus: 'unencrypted', deviceState: 'offline' });
    expect(computeAntivirusStatus(noisy)).toBe('protected');
    expect(computeAntivirusStatus(row({ deviceState: 'updating' }))).toBe('protected');
    // The overall posture still sees them.
    expect(computePosture(noisy).status).toBe('offline');
  });
});
