import { describe, expect, it } from 'vitest';
import { factorReading, summarizeFactor } from './securityFactorReading';
import { scoreAvHealth, scoreEncryption, scorePasswordPolicy } from './securityPosture';

const gap = (score: number, evidence: Record<string, unknown> = {}) => ({ score, confidence: 0.3, dataGap: 'x', evidence });

type AvInput = Parameters<typeof scoreAvHealth>[0];
const input = (security: Partial<AvInput['security']>, activeThreats = 0, osType: AvInput['osType'] = 'windows'): AvInput => ({
  orgId: 'o', deviceId: 'd', deviceName: 'pc', osType, deviceStatus: 'online', osVersion: 'Windows 11',
  security: {
    realTimeProtection: true, definitionsDate: new Date(), threatCount: 0, firewallEnabled: true, encryptionStatus: 'encrypted',
    encryptionDetails: null, localAdminSummary: null, passwordPolicySummary: null, ...security,
  },
  patchStats: { totalCriticalAndImportant: 0, installedCriticalAndImportant: 0 },
  patchScanned: true,
  activeThreats, portStats: { listeningPortCount: 0, riskyPortCount: 0 },
});
const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);

describe('factorReading', () => {
  it('a stand-in score is no data, whatever side of the limit it is on', () => {
    expect(factorReading('firewall', gap(50), 90)).toBe('no_data');
    expect(factorReading('patch_compliance', gap(100), 90)).toBe('no_data');
    expect(factorReading('open_ports', gap(60), 70)).toBe('no_data');
    expect(factorReading('admin_exposure', gap(70), 85)).toBe('no_data');
    expect(factorReading('encryption', scoreEncryption(input({ encryptionStatus: 'unknown' })), 90)).toBe('no_data');
  });

  it('a measured score is compared with the limit', () => {
    expect(factorReading('firewall', { score: 0 }, 90)).toBe('below');
    expect(factorReading('firewall', { score: 100 }, 90)).toBe('ok');
    expect(factorReading('encryption', scoreEncryption(input({ encryptionStatus: 'unencrypted' })), 90)).toBe('below');
  });

  it('a device that cannot encrypt was measured: it is below, as the Encryption page shows it', () => {
    expect(factorReading('encryption', scoreEncryption(input({ encryptionStatus: 'unsupported' })), 90)).toBe('below');
    expect(factorReading('encryption', scoreEncryption(input({ encryptionStatus: ' ' })), 90)).toBe('no_data');
    expect(factorReading('encryption', scoreEncryption(input({ encryptionStatus: null })), 90)).toBe('no_data');
    // The score itself keeps its stand-in.
    expect(scoreEncryption(input({ encryptionStatus: 'unsupported' })).score).toBe(50);
  });

  it('an operating system version nobody sent is no data', () => {
    expect(factorReading('os_currency', { score: 45, evidence: { osVersion: ' ' } }, 70)).toBe('no_data');
    expect(factorReading('os_currency', { score: 45, evidence: { osVersion: 'unknown' } }, 70)).toBe('no_data');
    expect(factorReading('os_currency', { score: 45, evidence: { osVersion: 'Windows 7' } }, 70)).toBe('below');
  });

  describe('antivirus', () => {
    const read = (security: Partial<AvInput['security']>, threats = 0) => factorReading('av_health', scoreAvHealth(input(security, threats)), 80);
    it('is no data without a real-time reading or a definitions date', () => {
      expect(read({ realTimeProtection: null, definitionsDate: null })).toBe('no_data');
      expect(read({ realTimeProtection: null })).toBe('no_data');
      expect(read({ definitionsDate: null })).toBe('no_data');
    });
    it('is below on a measured problem, also beside a missing reading', () => {
      expect(read({ realTimeProtection: false })).toBe('below');
      expect(read({ realTimeProtection: null, definitionsDate: old })).toBe('below');
      expect(read({ realTimeProtection: null, definitionsDate: null }, 3)).toBe('below');
      expect(read({ definitionsDate: old })).toBe('below');
    });
    it.each([1, 2, 3])('is below with %i open threat(s), whatever was read', (threats) => {
      for (const security of [{}, { definitionsDate: null }, { realTimeProtection: null }, { realTimeProtection: null, definitionsDate: null }, { realTimeProtection: false }]) {
        // As a threat record, and as the count the agent reports.
        expect(read(security, threats), JSON.stringify(security)).toBe('below');
        expect(read({ ...security, threatCount: threats }), JSON.stringify(security)).toBe('below');
      }
    });
    it('is ok when everything was read and is good', () => expect(read({})).toBe('ok'));
  });

  describe('password policy', () => {
    const read = (passwordPolicySummary: unknown) => factorReading('password_policy', scorePasswordPolicy(input({ passwordPolicySummary })), 85);
    const all = { minLength: 12, complexityEnabled: true, maxAgeDays: 60, lockoutThreshold: 5 };
    it('is below only for a measured failure', () => {
      expect(read(null)).toBe('no_data');
      expect(read({})).toBe('no_data');
      expect(read({ minLength: 14 })).toBe('no_data');
      expect(read({ minLength: 8 })).toBe('below');
      expect(read(all)).toBe('ok');
    });
    it('is below when the agent leaves a failing setting out, with the score unchanged', () => {
      const on = (osType: AvInput['osType'], passwordPolicySummary: unknown) => {
        const factor = scorePasswordPolicy(input({ passwordPolicySummary }, 0, osType));
        return [factorReading('password_policy', factor, 85), factor.score];
      };
      const { maxAgeDays: _age, ...neverExpires } = all;
      const { complexityEnabled: _complexity, ...noPwquality } = all;
      expect(on('macos', neverExpires)).toEqual(['below', 100]);
      expect(on('linux', noPwquality)).toEqual(['below', 100]);
      expect(on('windows', noPwquality)).toEqual(['no_data', 100]);
      expect(on('macos', { source: 'pwpolicy' })).toEqual(['below', 60]);
      expect(on('macos', null)).toEqual(['no_data', 60]);
    });
  });
});

describe('summarizeFactor', () => {
  const devices = (key: string, ...factors: unknown[]) => factors.map((factor) => ({ factors: { [key]: factor } })) as never;

  it('averages readings and counts the devices without one apart', () => {
    expect(summarizeFactor(devices('firewall', { score: 100 }, { score: 0 }, gap(50), gap(50)), 'firewall', 80))
      .toEqual({ score: 50, affected: 1, noData: 2 });
  });

  it('has no score when nobody sent a reading', () => {
    expect(summarizeFactor([], 'firewall', 80)).toEqual({ score: null, affected: 0, noData: 0 });
    expect(summarizeFactor(devices('firewall', gap(50)), 'firewall', 80)).toEqual({ score: null, affected: 0, noData: 1 });
  });

  it('does not average the score of an unknown operating system version', () => {
    expect(summarizeFactor(devices('os_currency', { score: 90 }, { score: 45, evidence: { osVersion: 'unknown' } }), 'os_currency', 80))
      .toEqual({ score: 90, affected: 0, noData: 1 });
  });
});
