import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hypervMethodFromResolvedConfig, hypervMethodPayload } from './hypervBackupMethod';
import type { BackupSelectionSpec } from './featureConfigResolver';

const ORG_LISTED = '11111111-1111-4111-8111-111111111111';
const ORG_OTHER = '22222222-2222-4222-8222-222222222222';
const EXPORT = { method: 'export', crashConsistentFallback: false };

function hypervSpec(targets: Record<string, unknown>): BackupSelectionSpec[] {
  return [
    { backupMode: 'file', targets: { paths: ['C:\\data'], excludes: [] } },
    { backupMode: 'hyperv', targets: { consistencyType: 'application', excludeVms: [], ...targets } },
  ];
}

describe('hypervMethodFromResolvedConfig', () => {
  it('reads the hyperv selection spec for a profile link', () => {
    expect(
      hypervMethodFromResolvedConfig({
        // A stale custom-link value on the settings row never wins over the profile.
        settings: { backupProfileId: 'p1', targets: { method: 'export' } },
        selectionSpecs: hypervSpec({ method: 'checkpoint', crashConsistentFallback: true }),
      }),
    ).toEqual({ method: 'checkpoint', crashConsistentFallback: true });
  });

  it('reads settings.targets for a custom link', () => {
    expect(
      hypervMethodFromResolvedConfig({
        settings: { backupProfileId: null, targets: { method: 'checkpoint', crashConsistentFallback: false } },
        selectionSpecs: null,
      }),
    ).toEqual({ method: 'checkpoint', crashConsistentFallback: false });
  });

  it('answers export for a profile without a hyperv selection', () => {
    expect(
      hypervMethodFromResolvedConfig({
        settings: { backupProfileId: 'p1', targets: { method: 'checkpoint' } },
        selectionSpecs: [{ backupMode: 'file', targets: { paths: ['C:\\x'] } }],
      }),
    ).toEqual(EXPORT);
  });

  it('answers export for a broken profile link instead of reading the settings row', () => {
    expect(
      hypervMethodFromResolvedConfig({
        settings: { backupProfileId: 'p1', targets: { method: 'checkpoint' } },
        selectionSpecs: null,
      }),
    ).toEqual(EXPORT);
  });

  it.each([
    ['no resolved config', null],
    ['no settings row', { settings: null, selectionSpecs: null }],
    ['targets not an object', { settings: { targets: 'checkpoint' }, selectionSpecs: null }],
    ['unknown method', { settings: { targets: { method: 'snapshot' } }, selectionSpecs: null }],
    ['fields absent', { settings: { targets: { consistencyType: 'crash' } }, selectionSpecs: null }],
  ])('answers export without the fallback for %s', (_label, resolved) => {
    expect(hypervMethodFromResolvedConfig(resolved as never)).toEqual(EXPORT);
  });

  it('drops a non-boolean fallback', () => {
    expect(
      hypervMethodFromResolvedConfig({
        settings: { targets: { method: 'checkpoint', crashConsistentFallback: 'true' } },
        selectionSpecs: null,
      }),
    ).toEqual({ method: 'checkpoint', crashConsistentFallback: false });
  });
});

describe('hypervMethodPayload', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('is empty while the flag is off, whatever the policy asks', () => {
    vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', undefined);
    expect(hypervMethodPayload({ method: 'checkpoint', crashConsistentFallback: true }, ORG_LISTED)).toEqual({});
  });

  it('logs the downgrade to export once per organization', () => {
    vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'off');
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const ORG_DOWNGRADE = '33333333-3333-4333-8333-333333333333';
    const fields = { method: 'checkpoint', crashConsistentFallback: false } as const;
    hypervMethodPayload(fields, ORG_DOWNGRADE);
    hypervMethodPayload(fields, ORG_DOWNGRADE);
    hypervMethodPayload({ method: 'export', crashConsistentFallback: false }, ORG_DOWNGRADE);
    const lines = info.mock.calls.filter((call: unknown[]) => String(call[0]).includes(ORG_DOWNGRADE));
    expect(lines).toHaveLength(1);
    expect(String(lines[0]?.[0])).toContain('running the export method');
  });

  it('is empty for the export method with the flag on', () => {
    vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'on');
    expect(hypervMethodPayload({ method: 'export', crashConsistentFallback: true }, ORG_LISTED)).toEqual({});
  });

  it('selects the checkpoint method when the flag allows the org', () => {
    vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'on');
    expect(hypervMethodPayload({ method: 'checkpoint', crashConsistentFallback: false }, ORG_LISTED)).toEqual({
      backupMethod: 'checkpoint',
    });
  });

  it('forwards allowCrashConsistent only with method checkpoint', () => {
    vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'on');
    expect(hypervMethodPayload({ method: 'checkpoint', crashConsistentFallback: true }, ORG_LISTED)).toEqual({
      backupMethod: 'checkpoint',
      allowCrashConsistent: true,
    });
  });

  it('canary: only the listed org gets the checkpoint method', () => {
    vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'canary');
    vi.stubEnv('BACKUP_HYPERV_CHECKPOINT_ORG_IDS', ORG_LISTED);
    const fields = { method: 'checkpoint', crashConsistentFallback: true } as const;
    expect(hypervMethodPayload(fields, ORG_LISTED)).toEqual({ backupMethod: 'checkpoint', allowCrashConsistent: true });
    expect(hypervMethodPayload(fields, ORG_OTHER)).toEqual({});
  });
});
