/**
 * A value nobody measured is neither good nor bad: an encryption state, a
 * password setting or a local-administrator summary the agent did not send
 * reads as unknown (or not reported), never as a failure and never as clean.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db', () => ({ db: { select: vi.fn() } }));
vi.mock('../../services/commandQueue', () => ({ CommandTypes: {}, queueCommand: vi.fn() }));

import {
  computePosture,
  computeSecurityScore,
  deriveEncryptionMethod,
  normalizeEncryption,
  parseEncryptionVolumes,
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
