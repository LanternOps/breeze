import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BACKUP_MANIFEST_SEGMENTS_ENV,
  BACKUP_MANIFEST_SEGMENTS_ORG_IDS_ENV,
  manifestSegmentsEnabledForOrg,
  resetManifestSegmentsFlagWarningsForTests,
  resolveBackupManifestSegmentsSetting,
} from './backupManifestSegmentsFlag';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';

function env(values: Record<string, string | undefined>): NodeJS.ProcessEnv {
  return values as NodeJS.ProcessEnv;
}

describe('backupManifestSegmentsFlag', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetManifestSegmentsFlagWarningsForTests();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
  });

  it('uses the documented variable names', () => {
    expect(BACKUP_MANIFEST_SEGMENTS_ENV).toBe('BACKUP_MANIFEST_SEGMENTS');
    expect(BACKUP_MANIFEST_SEGMENTS_ORG_IDS_ENV).toBe('BACKUP_MANIFEST_SEGMENTS_ORG_IDS');
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['blank', '   '],
  ])('reads %s as off without a warning', (_label, value) => {
    expect(resolveBackupManifestSegmentsSetting(env({ BACKUP_MANIFEST_SEGMENTS: value }))).toBe('off');
    expect(warn).not.toHaveBeenCalled();
  });

  it('reads off, canary and on case-insensitively', () => {
    expect(resolveBackupManifestSegmentsSetting(env({ BACKUP_MANIFEST_SEGMENTS: 'OFF' }))).toBe('off');
    expect(resolveBackupManifestSegmentsSetting(env({ BACKUP_MANIFEST_SEGMENTS: ' Canary ' }))).toBe('canary');
    expect(resolveBackupManifestSegmentsSetting(env({ BACKUP_MANIFEST_SEGMENTS: 'on' }))).toBe('on');
  });

  it('reads garbage as off and warns once per value', () => {
    const e = env({ BACKUP_MANIFEST_SEGMENTS: 'true' });
    expect(resolveBackupManifestSegmentsSetting(e)).toBe('off');
    expect(resolveBackupManifestSegmentsSetting(e)).toBe('off');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('BACKUP_MANIFEST_SEGMENTS');
  });

  it('off enables no org and not the partner scope', () => {
    const e = env({ BACKUP_MANIFEST_SEGMENTS: 'off', BACKUP_MANIFEST_SEGMENTS_ORG_IDS: ORG_A });
    expect(manifestSegmentsEnabledForOrg(ORG_A, e)).toBe(false);
    expect(manifestSegmentsEnabledForOrg(null, e)).toBe(false);
  });

  it('garbage enables no org even when the org is listed', () => {
    const e = env({ BACKUP_MANIFEST_SEGMENTS: 'yes', BACKUP_MANIFEST_SEGMENTS_ORG_IDS: ORG_A });
    expect(manifestSegmentsEnabledForOrg(ORG_A, e)).toBe(false);
  });

  it('on enables every org and the partner scope', () => {
    const e = env({ BACKUP_MANIFEST_SEGMENTS: 'on' });
    expect(manifestSegmentsEnabledForOrg(ORG_A, e)).toBe(true);
    expect(manifestSegmentsEnabledForOrg(ORG_B, e)).toBe(true);
    expect(manifestSegmentsEnabledForOrg(null, e)).toBe(true);
  });

  it('canary enables only the listed orgs, never the partner scope', () => {
    const e = env({ BACKUP_MANIFEST_SEGMENTS: 'canary', BACKUP_MANIFEST_SEGMENTS_ORG_IDS: ` ${ORG_A.toUpperCase()} ` });
    expect(manifestSegmentsEnabledForOrg(ORG_A, e)).toBe(true);
    expect(manifestSegmentsEnabledForOrg(ORG_B, e)).toBe(false);
    expect(manifestSegmentsEnabledForOrg(null, e)).toBe(false);
  });

  it('canary with an empty list enables no org', () => {
    const e = env({ BACKUP_MANIFEST_SEGMENTS: 'canary', BACKUP_MANIFEST_SEGMENTS_ORG_IDS: '' });
    expect(manifestSegmentsEnabledForOrg(ORG_A, e)).toBe(false);
    expect(manifestSegmentsEnabledForOrg(ORG_B, e)).toBe(false);
  });

  it('ignores malformed list items with one warning each', () => {
    const e = env({ BACKUP_MANIFEST_SEGMENTS: 'canary', BACKUP_MANIFEST_SEGMENTS_ORG_IDS: `not-a-uuid,${ORG_B},,` });
    expect(manifestSegmentsEnabledForOrg(ORG_B, e)).toBe(true);
    expect(manifestSegmentsEnabledForOrg('not-a-uuid', e)).toBe(false);
    const itemWarnings = warn.mock.calls.filter((call: unknown[]) => String(call[0]).includes('not-a-uuid'));
    expect(itemWarnings).toHaveLength(1);
  });

  it('reads the environment on every call', () => {
    const e = env({ BACKUP_MANIFEST_SEGMENTS: 'off' });
    expect(manifestSegmentsEnabledForOrg(ORG_A, e)).toBe(false);
    e.BACKUP_MANIFEST_SEGMENTS = 'on';
    expect(manifestSegmentsEnabledForOrg(ORG_A, e)).toBe(true);
  });

  it('defaults to process.env', () => {
    vi.stubEnv('BACKUP_MANIFEST_SEGMENTS', 'canary');
    vi.stubEnv('BACKUP_MANIFEST_SEGMENTS_ORG_IDS', ORG_A);
    try {
      expect(manifestSegmentsEnabledForOrg(ORG_A)).toBe(true);
      expect(manifestSegmentsEnabledForOrg(ORG_B)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
