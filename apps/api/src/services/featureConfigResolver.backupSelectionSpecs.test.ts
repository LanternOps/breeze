import { describe, it, expect, vi } from 'vitest';
import { backupSelectionSpecs, hypervStagingDirFromSettings } from './featureConfigResolver';

/**
 * #5493: a whole-machine profile is ONE system_image selection with files +
 * layout.json + system state, not a system_image + file fan-out into two
 * snapshots. backupSelectionSpecs must pass wholeMachine/excludes through to
 * the system_image job spec so backupWorker.resolveBackupTargets can build
 * the single-snapshot payload.
 */
describe('backupSelectionSpecs — system_image', () => {
  it('defaults wholeMachine to false and excludes to [] when absent', () => {
    const specs = backupSelectionSpecs({ system_image: { enabled: true } });
    expect(specs).toEqual([
      {
        backupMode: 'system_image',
        targets: { includeSystemState: true, wholeMachine: false, excludes: [] },
      },
    ]);
  });

  it('passes wholeMachine=true and excludes through', () => {
    const specs = backupSelectionSpecs({
      system_image: {
        enabled: true,
        includeSystemState: true,
        wholeMachine: true,
        excludes: ['/proc/**', '/sys/**'],
      },
    });
    expect(specs).toEqual([
      {
        backupMode: 'system_image',
        targets: {
          includeSystemState: true,
          wholeMachine: true,
          excludes: ['/proc/**', '/sys/**'],
        },
      },
    ]);
  });

  it('ignores a non-array excludes value and falls back to []', () => {
    const specs = backupSelectionSpecs({
      system_image: { enabled: true, wholeMachine: true, excludes: 'not-an-array' },
    });
    expect(specs).toEqual([
      {
        backupMode: 'system_image',
        targets: { includeSystemState: true, wholeMachine: true, excludes: [] },
      },
    ]);
  });

  it('coerces a non-true wholeMachine value to false', () => {
    const specs = backupSelectionSpecs({
      system_image: { enabled: true, wholeMachine: 'yes' },
    });
    expect(specs).toEqual([
      {
        backupMode: 'system_image',
        targets: { includeSystemState: true, wholeMachine: false, excludes: [] },
      },
    ]);
  });

  it('returns null when nothing is enabled', () => {
    expect(backupSelectionSpecs({ system_image: { enabled: false } })).toBeNull();
  });
});

describe('backupSelectionSpecs — Hyper-V staging location (#13128)', () => {
  it('copies the policy staging location onto the hyperv spec only', () => {
    const specs = backupSelectionSpecs(
      { file: { enabled: true, paths: ['C:\\data'] }, hyperv: { enabled: true } },
      { profileId: 'p1', hypervStagingDir: 'D:\\S' },
    );
    const file = specs?.find((s) => s.backupMode === 'file');
    const hyperv = specs?.find((s) => s.backupMode === 'hyperv');
    expect(hyperv?.targets).toEqual({
      consistencyType: 'application',
      excludeVms: [],
      method: 'export',
      crashConsistentFallback: false,
      stagingDir: 'D:\\S',
    });
    expect(file?.targets).not.toHaveProperty('stagingDir');
  });

  it('omits it when not given', () => {
    const specs = backupSelectionSpecs({ hyperv: { enabled: true } }, { profileId: 'p1' });
    expect(specs?.[0]?.targets).not.toHaveProperty('stagingDir');
  });
});

describe('backupSelectionSpecs — Hyper-V backup method (#13229)', () => {
  it('copies method and fallback from the profile hyperv selection', () => {
    const specs = backupSelectionSpecs({
      hyperv: { enabled: true, consistencyType: 'crash', method: 'checkpoint', crashConsistentFallback: true },
    });
    expect(specs?.[0]?.targets).toEqual({
      consistencyType: 'crash',
      excludeVms: [],
      method: 'checkpoint',
      crashConsistentFallback: true,
    });
  });

  it('defaults to export without the fallback when absent or invalid', () => {
    expect(backupSelectionSpecs({ hyperv: { enabled: true } })?.[0]?.targets).toMatchObject({
      method: 'export',
      crashConsistentFallback: false,
    });
    expect(
      backupSelectionSpecs({ hyperv: { enabled: true, method: 'snapshot', crashConsistentFallback: 'yes' } })?.[0]
        ?.targets,
    ).toMatchObject({ method: 'export', crashConsistentFallback: false });
  });
});

describe('hypervStagingDirFromSettings (#13128)', () => {
  it('returns a valid stored value', () => {
    expect(hypervStagingDirFromSettings({ targets: { stagingDir: 'D:\\S' } })).toBe('D:\\S');
  });

  it('returns undefined when none is stored', () => {
    expect(hypervStagingDirFromSettings({ targets: {} })).toBeUndefined();
    expect(hypervStagingDirFromSettings({ targets: null })).toBeUndefined();
    expect(hypervStagingDirFromSettings(null)).toBeUndefined();
    expect(hypervStagingDirFromSettings(undefined)).toBeUndefined();
  });

  it('drops an invalid stored value with a warning naming the link', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(
      hypervStagingDirFromSettings({ targets: { stagingDir: '\\\\x\\y' }, featureLinkId: 'link-9' }),
    ).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('link-9');
    warn.mockRestore();
  });
});

describe('backupSelectionSpecs — skip application caches (#14580)', () => {
  const selections = {
    file: { enabled: true, paths: ['C:\\Users'], excludes: ['*.tmp'] },
    system_image: { enabled: true },
  };

  it('carries an explicit off onto the file spec only', () => {
    const specs = backupSelectionSpecs(selections, { profileId: 'p1', skipAppCaches: false });
    const file = specs?.find((s) => s.backupMode === 'file');
    const image = specs?.find((s) => s.backupMode === 'system_image');
    expect(file?.targets).toEqual({ paths: ['C:\\Users'], excludes: ['*.tmp'], skipAppCaches: false });
    expect(image?.targets).not.toHaveProperty('skipAppCaches');
  });

  it('leaves the key absent (= on) when on or not given', () => {
    for (const context of [{ profileId: 'p1' }, { profileId: 'p1', skipAppCaches: true }]) {
      const file = backupSelectionSpecs(selections, context)?.find((s) => s.backupMode === 'file');
      expect(file?.targets).toEqual({ paths: ['C:\\Users'], excludes: ['*.tmp'] });
    }
  });
});
