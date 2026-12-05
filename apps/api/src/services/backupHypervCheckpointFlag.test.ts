import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BACKUP_HYPERV_CHECKPOINT_ENV,
  BACKUP_HYPERV_CHECKPOINT_ORG_IDS_ENV,
  hypervCheckpointEnabledForOrg,
  resetHypervCheckpointFlagWarningsForTests,
  resolveHypervCheckpointSetting,
} from './backupHypervCheckpointFlag';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';

function env(values: Record<string, string | undefined>): NodeJS.ProcessEnv {
  return values as NodeJS.ProcessEnv;
}

describe('backupHypervCheckpointFlag', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetHypervCheckpointFlagWarningsForTests();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
  });

  it('uses the documented variable names', () => {
    expect(BACKUP_HYPERV_CHECKPOINT_ENV).toBe('BACKUP_HYPERV_CHECKPOINT');
    expect(BACKUP_HYPERV_CHECKPOINT_ORG_IDS_ENV).toBe('BACKUP_HYPERV_CHECKPOINT_ORG_IDS');
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['blank', '   '],
  ])('reads %s as off without a warning', (_label, value) => {
    expect(resolveHypervCheckpointSetting(env({ BACKUP_HYPERV_CHECKPOINT: value }))).toBe('off');
    expect(warn).not.toHaveBeenCalled();
  });

  it('reads off, canary and on case-insensitively', () => {
    expect(resolveHypervCheckpointSetting(env({ BACKUP_HYPERV_CHECKPOINT: 'OFF' }))).toBe('off');
    expect(resolveHypervCheckpointSetting(env({ BACKUP_HYPERV_CHECKPOINT: ' Canary ' }))).toBe('canary');
    expect(resolveHypervCheckpointSetting(env({ BACKUP_HYPERV_CHECKPOINT: 'on' }))).toBe('on');
  });

  it('reads garbage as off and warns once per value', () => {
    const e = env({ BACKUP_HYPERV_CHECKPOINT: 'true' });
    expect(resolveHypervCheckpointSetting(e)).toBe('off');
    expect(resolveHypervCheckpointSetting(e)).toBe('off');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('BACKUP_HYPERV_CHECKPOINT');
  });

  it('off enables no org and not the partner scope', () => {
    const e = env({ BACKUP_HYPERV_CHECKPOINT: 'off', BACKUP_HYPERV_CHECKPOINT_ORG_IDS: ORG_A });
    expect(hypervCheckpointEnabledForOrg(ORG_A, e)).toBe(false);
    expect(hypervCheckpointEnabledForOrg(null, e)).toBe(false);
  });

  it('garbage enables no org even when the org is listed', () => {
    const e = env({ BACKUP_HYPERV_CHECKPOINT: 'yes', BACKUP_HYPERV_CHECKPOINT_ORG_IDS: ORG_A });
    expect(hypervCheckpointEnabledForOrg(ORG_A, e)).toBe(false);
  });

  it('on enables every org and the partner scope', () => {
    const e = env({ BACKUP_HYPERV_CHECKPOINT: 'on' });
    expect(hypervCheckpointEnabledForOrg(ORG_A, e)).toBe(true);
    expect(hypervCheckpointEnabledForOrg(ORG_B, e)).toBe(true);
    expect(hypervCheckpointEnabledForOrg(null, e)).toBe(true);
  });

  it('canary enables only the listed orgs, never the partner scope', () => {
    const e = env({ BACKUP_HYPERV_CHECKPOINT: 'canary', BACKUP_HYPERV_CHECKPOINT_ORG_IDS: ` ${ORG_A.toUpperCase()} ` });
    expect(hypervCheckpointEnabledForOrg(ORG_A, e)).toBe(true);
    expect(hypervCheckpointEnabledForOrg(ORG_B, e)).toBe(false);
    expect(hypervCheckpointEnabledForOrg(null, e)).toBe(false);
  });

  it('canary with an empty list enables no org', () => {
    const e = env({ BACKUP_HYPERV_CHECKPOINT: 'canary', BACKUP_HYPERV_CHECKPOINT_ORG_IDS: '' });
    expect(hypervCheckpointEnabledForOrg(ORG_A, e)).toBe(false);
    expect(hypervCheckpointEnabledForOrg(ORG_B, e)).toBe(false);
  });

  it('ignores malformed list items with one warning each', () => {
    const e = env({ BACKUP_HYPERV_CHECKPOINT: 'canary', BACKUP_HYPERV_CHECKPOINT_ORG_IDS: `not-a-uuid,${ORG_B},,` });
    expect(hypervCheckpointEnabledForOrg(ORG_B, e)).toBe(true);
    expect(hypervCheckpointEnabledForOrg('not-a-uuid', e)).toBe(false);
    const itemWarnings = warn.mock.calls.filter((call: unknown[]) => String(call[0]).includes('not-a-uuid'));
    expect(itemWarnings).toHaveLength(1);
  });

  it('reads the environment on every call', () => {
    const e = env({ BACKUP_HYPERV_CHECKPOINT: 'off' });
    expect(hypervCheckpointEnabledForOrg(ORG_A, e)).toBe(false);
    e.BACKUP_HYPERV_CHECKPOINT = 'on';
    expect(hypervCheckpointEnabledForOrg(ORG_A, e)).toBe(true);
  });

  it('defaults to process.env', () => {
    vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'canary');
    vi.stubEnv('BACKUP_HYPERV_CHECKPOINT_ORG_IDS', ORG_A);
    try {
      expect(hypervCheckpointEnabledForOrg(ORG_A)).toBe(true);
      expect(hypervCheckpointEnabledForOrg(ORG_B)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
