import { describe, it, expect } from 'vitest';
import { threatStatusEnum } from '../../db/schema';
import {
  deriveEncryptionMethod, mapThreatFilterToDb, mapThreatStatus, normalizeEncryption, parseEncryptionVolumes, parsePasswordPolicySummary,
} from './helpers';
import { THREAT_STATUSES } from './schemas';

describe('the status of a threat', () => {
  // A restore stores `allowed`: the file is back on the device.
  it('a restored file is restored, not removed', () => {
    expect(mapThreatStatus('allowed')).toBe('restored');
    expect(mapThreatStatus('removed')).toBe('removed');
  });

  it('each stored status is found by the filter for the status it is shown as, and by no other', () => {
    for (const stored of threatStatusEnum.enumValues) {
      expect(THREAT_STATUSES.filter((shown) => mapThreatFilterToDb(shown).includes(stored))).toEqual([mapThreatStatus(stored)]);
    }
  });
});

describe('normalizeEncryption', () => {
  // Regression for #1831: 'encrypted' is a substring of 'unencrypted', so an
  // unencrypted device must not be classified as encrypted.
  it('maps "unencrypted" to unencrypted (not encrypted)', () => {
    expect(normalizeEncryption('unencrypted')).toBe('unencrypted');
  });

  it('maps "encrypted" to encrypted', () => {
    expect(normalizeEncryption('encrypted')).toBe('encrypted');
  });

  it('maps "partial" to partial', () => {
    expect(normalizeEncryption('partial')).toBe('partial');
  });

  it('is case-insensitive', () => {
    expect(normalizeEncryption('Unencrypted')).toBe('unencrypted');
    expect(normalizeEncryption('ENCRYPTED')).toBe('encrypted');
  });

  it('keeps a state nobody read as unknown, not unencrypted', () => {
    expect(normalizeEncryption('unknown')).toBe('unknown');
    expect(normalizeEncryption('')).toBe('unknown');
  });
});

describe('parseEncryptionVolumes', () => {
  it('returns null for null/undefined/malformed', () => {
    expect(parseEncryptionVolumes(null)).toBeNull();
    expect(parseEncryptionVolumes(undefined)).toBeNull();
    expect(parseEncryptionVolumes({ source: 'bitlocker' })).toBeNull();
    expect(parseEncryptionVolumes({ volumes: 'nope' })).toBeNull();
  });

  it('maps well-formed volumes and skips junk entries', () => {
    const result = parseEncryptionVolumes({
      source: 'bitlocker',
      volumes: [
        { mount: 'C:', method: 'xtsaes128', protected: true, status: 'FullyEncrypted', percentEncrypted: 100 },
        'junk',
        { mount: 'D:', protected: false },
      ],
    });
    expect(result).toEqual([
      { drive: 'C:', encrypted: true, method: 'xtsaes128', status: 'FullyEncrypted', percentEncrypted: 100 },
      { drive: 'D:', encrypted: false, method: 'unknown', status: null, percentEncrypted: null },
    ]);
  });
});

// #9608: agents before the fix forward Windows PowerShell 5.1's integer enums
// verbatim ("6", "1"). The API must render names whichever form is stored.
describe('parseEncryptionVolumes — BitLocker enum integers from older agents (#9608)', () => {
  it('maps numeric EncryptionMethod and VolumeStatus to names', () => {
    const result = parseEncryptionVolumes({
      source: 'bitlocker',
      volumes: [
        { mount: 'C:', method: '6', protected: true, status: '1', percentEncrypted: 100 },
        { mount: 'D:', method: 7, protected: true, status: 2, percentEncrypted: 40 },
        { mount: 'E:', method: '0', protected: false, status: '0', percentEncrypted: 0 },
      ],
    });
    expect(result).toEqual([
      { drive: 'C:', encrypted: true, method: 'xtsaes128', status: 'FullyEncrypted', percentEncrypted: 100 },
      { drive: 'D:', encrypted: true, method: 'xtsaes256', status: 'EncryptionInProgress', percentEncrypted: 40 },
      { drive: 'E:', encrypted: false, method: 'none', status: 'FullyDecrypted', percentEncrypted: 0 },
    ]);
  });

  it('passes names through unchanged and labels unmapped integers unknown', () => {
    const result = parseEncryptionVolumes({
      source: 'bitlocker',
      volumes: [
        { mount: 'C:', method: 'xtsaes128', protected: true, status: 'FullyEncrypted' },
        { mount: 'D:', method: '99', protected: true, status: '42' },
        { mount: 'E:', method: '-1', protected: true, status: 4 },
      ],
    });
    expect(result?.map((v) => [v.method, v.status])).toEqual([
      ['xtsaes128', 'FullyEncrypted'],
      ['unknown', 'Unknown'],
      ['unknown', 'EncryptionSuspended'],
    ]);
  });

  it('leaves non-BitLocker sources alone', () => {
    const result = parseEncryptionVolumes({ source: 'lsblk', volumes: [{ mount: '/', method: 'luks', protected: true, status: '1' }] });
    expect(result?.[0]).toMatchObject({ method: 'luks', status: '1' });
  });
});

// #9607: the method shown is what the agent reported, never a guess from the OS.
describe('deriveEncryptionMethod', () => {
  it('is none for an unencrypted device', () => {
    expect(deriveEncryptionMethod({ source: 'bitlocker', volumes: [] }, 'unencrypted')).toBe('none');
    expect(deriveEncryptionMethod(null, 'unencrypted')).toBe('none');
  });

  it('is unknown when the agent reported no encryption details', () => {
    expect(deriveEncryptionMethod(null, 'encrypted')).toBe('unknown');
    expect(deriveEncryptionMethod(undefined, 'partial')).toBe('unknown');
    expect(deriveEncryptionMethod({ volumes: [] }, 'encrypted')).toBe('unknown');
  });

  it('uses the reported BitLocker / FileVault source', () => {
    expect(deriveEncryptionMethod({ source: 'bitlocker', volumes: [] }, 'encrypted')).toBe('bitlocker');
    expect(deriveEncryptionMethod({ source: 'filevault', volumes: [] }, 'encrypted')).toBe('filevault');
  });

  it('uses the protected volume method for Linux lsblk reports', () => {
    expect(deriveEncryptionMethod({ source: 'lsblk', volumes: [{ mount: '/', method: 'luks', protected: true }] }, 'encrypted')).toBe('luks');
    expect(deriveEncryptionMethod({ source: 'lsblk', volumes: [{ mount: '/boot', method: 'none', protected: false }, { mount: '/', method: 'zfs', protected: true }] }, 'encrypted')).toBe('zfs');
    expect(deriveEncryptionMethod({ source: 'lsblk', volumes: [{ mount: '/', method: 'none', protected: false }] }, 'encrypted')).toBe('unknown');
  });

  it('is unknown for an unrecognised source', () => {
    expect(deriveEncryptionMethod({ source: 'veracrypt', volumes: [] }, 'encrypted')).toBe('unknown');
  });
});

describe('parsePasswordPolicySummary — maximum password age (#9597)', () => {
  const windowsRecord = {
    source: 'secedit',
    minLength: 14,
    complexityEnabled: true,
    minAgeDays: 1,
    lockoutThreshold: 5,
    historyCount: 24
  };
  const maxAgeCheck = (maxAgeDays: number) =>
    parsePasswordPolicySummary({ ...windowsRecord, maxAgeDays }, 'windows').checks.find((check) => check.key === 'max_age');

  // The agent reports 0 for "passwords never expire" (Windows' own convention).
  // That must fail the 90-day rule, not pass it as "0 days".
  it('fails a policy whose passwords never expire', () => {
    const check = maxAgeCheck(0);
    expect(check?.pass).toBe(false);
    expect(check?.current).toBe('Never expires');
    // secedit's own spelling, should a record ever carry it through raw.
    expect(maxAgeCheck(-1)?.pass).toBe(false);
    expect(maxAgeCheck(-1)?.current).toBe('Never expires');
  });

  it('passes 1-90 days and fails longer', () => {
    expect(maxAgeCheck(60)?.pass).toBe(true);
    expect(maxAgeCheck(60)?.current).toBe('60 days');
    expect(maxAgeCheck(90)?.pass).toBe(true);
    expect(maxAgeCheck(91)?.pass).toBe(false);
  });

  it('reports every row of a full Windows record as known', () => {
    const parsed = parsePasswordPolicySummary({ ...windowsRecord, maxAgeDays: 60 }, 'windows');
    expect(parsed.checks.map((check) => check.current)).not.toContain('Unknown');
    expect(parsed.compliant).toBe(true);
  });
});
