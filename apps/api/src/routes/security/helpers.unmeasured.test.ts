/**
 * A value nobody measured is neither good nor bad: an encryption state, a
 * password setting or a local-administrator summary the agent did not send
 * reads as unknown (or not reported), never as a failure and never as clean.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db', () => ({ db: { select: vi.fn() } }));
vi.mock('../../services/commandQueue', () => ({ CommandTypes: {}, queueCommand: vi.fn() }));

import {
  commonPasswordPolicyFailures,
  computePosture,
  computeSecurityScore,
  deriveEncryptionMethod,
  normalizeEncryption,
  parseEncryptionVolumes,
  parseLocalAdminSummary,
  parsePasswordPolicySummary,
  passwordComplianceOf,
  toStatusResponse,
} from './helpers';
import type { StatusRow } from './schemas';

const row = (overrides: Partial<StatusRow> = {}): StatusRow => ({
  deviceId: 'd1', orgId: 'o1', deviceName: 'pc', deviceDisplayName: null, os: 'windows', deviceState: 'online',
  provider: 'windows_defender', providerVersion: null, definitionsVersion: null, definitionsDate: null,
  realTimeProtection: true, threatCount: 0, firewallEnabled: true, encryptionStatus: 'encrypted',
  encryptionDetails: null, localAdminSummary: null, passwordPolicySummary: null, gatekeeperEnabled: null,
  lastScan: null, lastScanType: null, hasStatusRow: true, ...overrides,
});

describe('encryption state nobody read', () => {
  it('is unknown, never unencrypted', () => {
    for (const raw of ['unknown', ' Unknown ', '', '  ']) expect(normalizeEncryption(raw), JSON.stringify(raw)).toBe('unknown');
  });

  it('keeps every state that was read', () => {
    expect(normalizeEncryption('encrypted')).toBe('encrypted');
    expect(normalizeEncryption('Partially Encrypted')).toBe('partial');
    expect(normalizeEncryption('unencrypted')).toBe('unencrypted');
    // The agent's answer for a Windows without BitLocker: a reading, not a gap.
    expect(normalizeEncryption('unsupported')).toBe('unencrypted');
  });

  it('has an unknown method, whatever tool the report names', () => {
    expect(deriveEncryptionMethod({ source: 'bitlocker', volumes: [] }, 'unknown')).toBe('unknown');
  });

  it('a volume whose protection was not read is null, not unprotected', () => {
    const volumes = parseEncryptionVolumes({ source: 'lsblk', volumes: [{ mount: '/' }, { mount: '/b', protected: false }] });
    expect(volumes?.map((v) => v.encrypted)).toEqual([null, false]);
  });

  it('does not count as encrypted in the fallback security score', () => {
    const score = (encryptionStatus: string) => computeSecurityScore([toStatusResponse(row({ encryptionStatus }))], []);
    expect(score('unknown')).toBe(score('unencrypted'));
    expect(score('unknown')).toBeLessThan(score('encrypted'));
  });

  it('leaves the antivirus posture decision as it was', () => {
    expect(computePosture(row({ encryptionStatus: 'unknown' }))).toEqual({ status: 'at_risk', riskLevel: 'medium' });
  });

  it('the status response says whether the device sent a report', () => {
    expect(toStatusResponse(row({ encryptionStatus: 'unknown' }))).toMatchObject({ reported: true, encryptionStatus: 'unknown' });
    expect(toStatusResponse(row({ encryptionStatus: 'unknown', hasStatusRow: false }))).toMatchObject({ reported: false, encryptionStatus: 'unknown' });
  });
});

describe('password settings nobody read', () => {
  const results = (raw: unknown) => Object.fromEntries(parsePasswordPolicySummary(raw).checks.map((c) => [c.key, c.result]));
  const GOOD = { minLength: 14, complexityEnabled: true, maxAgeDays: 60, lockoutThreshold: 5, historyCount: 10 };

  it('are unknown each, and the device is unknown', () => {
    const parsed = parsePasswordPolicySummary(null);
    expect(results(null)).toEqual({ min_length: 'unknown', complexity: 'unknown', max_age: 'unknown', lockout: 'unknown', history: 'unknown' });
    expect(parsed).toMatchObject({ compliant: false, compliance: 'unknown' });
  });

  it('do not make a device non-compliant when the rest passes', () => {
    const { lockoutThreshold: _unread, ...rest } = GOOD;
    expect(results(rest)).toMatchObject({ min_length: 'pass', lockout: 'unknown' });
    expect(parsePasswordPolicySummary(rest)).toMatchObject({ compliant: false, compliance: 'unknown' });
  });

  it('do not hide a measured failure', () => {
    expect(results({ minLength: 8 })).toMatchObject({ min_length: 'fail', complexity: 'unknown' });
    expect(parsePasswordPolicySummary({ minLength: 8 }).compliance).toBe('non_compliant');
  });

  it('a device whose every setting passes is compliant', () => {
    expect(parsePasswordPolicySummary(GOOD)).toMatchObject({ compliant: true, compliance: 'compliant' });
  });

  it('a check the device lists without a result is unknown', () => {
    expect(results({ checks: [{ key: 'a', pass: true }, { key: 'b' }, { key: 'c', pass: 'maybe' }] })).toEqual({ a: 'pass', b: 'unknown', c: 'unknown' });
    expect(parsePasswordPolicySummary({ checks: [{ key: 'a', pass: true }, { key: 'b' }] }).compliance).toBe('unknown');
    expect(parsePasswordPolicySummary({ checks: [{ key: 'a', pass: false }, { key: 'b' }] }).compliance).toBe('non_compliant');
  });

  it('a device with no report is not reported, whatever its checks', () => {
    expect(passwordComplianceOf({ hasStatusRow: false, passwordPolicySummary: null })).toBe('not_reported');
    expect(passwordComplianceOf({ hasStatusRow: true, passwordPolicySummary: null })).toBe('unknown');
  });

  it('are not common failures', () => {
    const { checks } = parsePasswordPolicySummary({ minLength: 8 });
    expect(commonPasswordPolicyFailures([{ deviceId: 'd1', checks }], [row()])).toEqual([{ rule: 'Minimum length (12+)', count: 1 }]);
  });
});

describe('local administrators nobody sent', () => {
  it('are not reported', () => {
    for (const raw of [null, undefined, [], {}, { source: 'localgroup' }]) {
      expect(parseLocalAdminSummary(raw).reported, JSON.stringify(raw)).toBe(false);
    }
  });

  it('a summary that says none, or states a count, is a report', () => {
    for (const raw of [{ accounts: [] }, { adminCount: 0 }, { localAccountCount: 3 }, { defaultAccountCount: 2 }]) {
      expect(parseLocalAdminSummary(raw).reported, JSON.stringify(raw)).toBe(true);
    }
  });
});
