import { describe, it, expect } from 'vitest';
import {
  fileTargetsSchema,
  hypervTargetsSchema,
  mssqlTargetsSchema,
  systemImageTargetsSchema,
  backupInlineSettingsSchema,
  backupScheduleSchema,
  backupRetentionSchema,
  backupProfileSelectionsSchema,
  enabledBackupSelections,
  createBackupProfileSchema,
  updateBackupProfileSchema,
  backupProfileLinkedInlineSettingsSchema,
  hypervStagingDirSchema,
  HYPERV_STAGING_DIR_MAX_LENGTH,
} from './backupTargets';

describe('fileTargetsSchema', () => {
  it('accepts valid file targets', () => {
    const result = fileTargetsSchema.safeParse({
      paths: ['/Users', '/etc'],
      excludes: ['*.tmp'],
    });
    expect(result.success).toBe(true);
  });

  it('requires at least one path', () => {
    const result = fileTargetsSchema.safeParse({ paths: [] });
    expect(result.success).toBe(false);
  });

  it('excludes is optional', () => {
    const result = fileTargetsSchema.safeParse({ paths: ['/data'] });
    expect(result.success).toBe(true);
    expect(result.data?.excludes).toBeUndefined();
  });
});

describe('hypervTargetsSchema', () => {
  it('accepts valid hyperv targets', () => {
    const result = hypervTargetsSchema.safeParse({
      consistencyType: 'application',
    });
    expect(result.success).toBe(true);
  });

  it('defaults consistencyType to application', () => {
    const result = hypervTargetsSchema.safeParse({});
    expect(result.success).toBe(true);
    expect(result.data?.consistencyType).toBe('application');
  });

  it('defaults excludeVms to empty array', () => {
    const result = hypervTargetsSchema.safeParse({});
    expect(result.success).toBe(true);
    expect(result.data?.excludeVms).toEqual([]);
  });

  it('accepts excludeVms list', () => {
    const result = hypervTargetsSchema.safeParse({
      excludeVms: ['TestVM', 'DevVM'],
    });
    expect(result.success).toBe(true);
    expect(result.data?.excludeVms).toEqual(['TestVM', 'DevVM']);
  });
});

describe('mssqlTargetsSchema', () => {
  it('accepts valid mssql targets', () => {
    const result = mssqlTargetsSchema.safeParse({
      backupType: 'full',
    });
    expect(result.success).toBe(true);
  });

  it('defaults backupType to full', () => {
    const result = mssqlTargetsSchema.safeParse({});
    expect(result.success).toBe(true);
    expect(result.data?.backupType).toBe('full');
  });

  it('defaults excludeDatabases to empty array', () => {
    const result = mssqlTargetsSchema.safeParse({});
    expect(result.success).toBe(true);
    expect(result.data?.excludeDatabases).toEqual([]);
  });

  it('accepts differential and log backup types', () => {
    expect(
      mssqlTargetsSchema.safeParse({ backupType: 'differential' }).success
    ).toBe(true);
    expect(
      mssqlTargetsSchema.safeParse({ backupType: 'log' }).success
    ).toBe(true);
  });

  it('rejects invalid backupType', () => {
    const result = mssqlTargetsSchema.safeParse({
      backupType: 'incremental',
    });
    expect(result.success).toBe(false);
  });
});

describe('systemImageTargetsSchema', () => {
  it('defaults includeSystemState to true', () => {
    const result = systemImageTargetsSchema.safeParse({});
    expect(result.success).toBe(true);
    expect(result.data?.includeSystemState).toBe(true);
  });

  it('accepts explicit false', () => {
    const result = systemImageTargetsSchema.safeParse({
      includeSystemState: false,
    });
    expect(result.success).toBe(true);
    expect(result.data?.includeSystemState).toBe(false);
  });
});

describe('backupInlineSettingsSchema', () => {
  it('validates file mode with matching targets', () => {
    const result = backupInlineSettingsSchema.safeParse({
      backupMode: 'file',
      targets: { paths: ['/data'] },
      schedule: { frequency: 'daily', time: '02:00' },
      retention: { keepDaily: 7 },
    });
    expect(result.success).toBe(true);
  });

  it('validates hyperv mode with matching targets', () => {
    const result = backupInlineSettingsSchema.safeParse({
      backupMode: 'hyperv',
      targets: { consistencyType: 'application' },
      schedule: { frequency: 'daily', time: '02:00' },
    });
    expect(result.success).toBe(true);
  });

  it('rejects hyperv mode with invalid targets', () => {
    const result = backupInlineSettingsSchema.safeParse({
      backupMode: 'hyperv',
      targets: { consistencyType: 'invalid_type' },
      schedule: { frequency: 'daily', time: '02:00' },
    });
    expect(result.success).toBe(false);
  });

  it('defaults backupMode to file when omitted', () => {
    const result = backupInlineSettingsSchema.safeParse({
      targets: { paths: ['/data'] },
      schedule: { frequency: 'daily', time: '02:00' },
    });
    expect(result.success).toBe(true);
    expect(result.data?.backupMode).toBe('file');
  });

  it('validates backup windows and retention settings', () => {
    const result = backupInlineSettingsSchema.safeParse({
      backupMode: 'file',
      targets: { paths: ['/data'], excludes: ['*.tmp'] },
      paths: ['/data'],
      schedule: {
        frequency: 'weekly',
        time: '02:00',
        dayOfWeek: 1,
        windowStart: '01:00',
        windowEnd: '05:00',
      },
      retention: {
        preset: 'custom',
        retentionDays: 45,
        maxVersions: 12,
        keepDaily: 14,
        keepWeekly: 8,
        keepMonthly: 12,
        keepYearly: 3,
        weeklyDay: 1,
      },
    });
    expect(result.success).toBe(true);
  });
});

describe('backupScheduleSchema', () => {
  it('rejects invalid backup window values', () => {
    const result = backupScheduleSchema.safeParse({
      frequency: 'daily',
      time: '02:00',
      windowStart: 'bad',
    });
    expect(result.success).toBe(false);
  });
});

describe('backupRetentionSchema', () => {
  it('accepts derived retention values used by the config-policy tab', () => {
    const result = backupRetentionSchema.safeParse({
      preset: 'standard',
      retentionDays: 30,
      maxVersions: 5,
      keepDaily: 7,
      keepWeekly: 4,
      keepMonthly: 12,
      keepYearly: 3,
      weeklyDay: 0,
      legalHold: true,
      legalHoldReason: 'Regulatory matter',
      immutabilityMode: 'application',
      immutableDays: 90,
    });
    expect(result.success).toBe(true);
  });

  it('requires a reason when legal hold is enabled', () => {
    const result = backupRetentionSchema.safeParse({
      legalHold: true,
    });
    expect(result.success).toBe(false);
  });

  it('requires immutableDays when application immutability is enabled', () => {
    const result = backupRetentionSchema.safeParse({
      immutabilityMode: 'application',
    });
    expect(result.success).toBe(false);
  });
});

describe('backupProfileSelectionsSchema', () => {
  it('accepts a multi-source server profile', () => {
    const result = backupProfileSelectionsSchema.safeParse({
      file: { enabled: true, paths: ['C:\\Users'], excludes: ['*.tmp'] },
      system_image: { enabled: true },
      mssql: { enabled: true, backupType: 'full', excludeDatabases: ['tempdb'] },
    });
    expect(result.success).toBe(true);
  });

  it('rejects a profile with no enabled sources', () => {
    const result = backupProfileSelectionsSchema.safeParse({
      file: { enabled: false, paths: [] },
    });
    expect(result.success).toBe(false);
  });

  it('rejects file selection without paths', () => {
    const result = backupProfileSelectionsSchema.safeParse({
      file: { enabled: true, paths: [] },
    });
    expect(result.success).toBe(false);
  });

  // volumes is reserved for spec phase 3 (needs agent volume inventory). Until
  // job creation can expand it into paths, accepting it would fan out a file
  // job with zero paths — a backup that reports success and protects nothing.
  it('rejects volumes until job creation honors it', () => {
    const result = backupProfileSelectionsSchema.safeParse({
      file: { enabled: true, paths: [], volumes: 'all_fixed' },
    });
    expect(result.success).toBe(false);
  });

  it('rejects volumes even alongside explicit paths', () => {
    const result = backupProfileSelectionsSchema.safeParse({
      file: { enabled: true, paths: ['C:\\Users'], volumes: ['C:'] },
    });
    expect(result.success).toBe(false);
  });

  // #5493: a whole-machine profile is ONE system_image selection carrying
  // files + layout + system state, not a system_image + file fan-out into two
  // snapshots. wholeMachine/excludes default so existing stored selections
  // (pre-#5493) still parse unchanged.
  it('defaults wholeMachine to false and excludes to [] for system_image', () => {
    const result = backupProfileSelectionsSchema.safeParse({
      system_image: { enabled: true },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.system_image?.wholeMachine).toBe(false);
      expect(result.data.system_image?.excludes).toEqual([]);
    }
  });

  it('accepts system_image.wholeMachine with an exclude list', () => {
    const result = backupProfileSelectionsSchema.safeParse({
      system_image: {
        enabled: true,
        wholeMachine: true,
        excludes: ['/proc/**', '/sys/**'],
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.system_image?.wholeMachine).toBe(true);
      expect(result.data.system_image?.excludes).toEqual(['/proc/**', '/sys/**']);
    }
  });

  it('rejects wholeMachine when system_image is not enabled', () => {
    const result = backupProfileSelectionsSchema.safeParse({
      system_image: { enabled: false, wholeMachine: true },
      file: { enabled: true, paths: ['/home'] },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(
        result.error.issues.some((i) =>
          i.message.includes('wholeMachine requires system_image.enabled')
        )
      ).toBe(true);
    }
  });
});

describe('enabledBackupSelections', () => {
  it('returns enabled sources in fan-out order', () => {
    const parsed = backupProfileSelectionsSchema.parse({
      hyperv: { enabled: true },
      file: { enabled: true, paths: ['/home'] },
      system_image: { enabled: false },
    });
    expect(enabledBackupSelections(parsed)).toEqual(['file', 'hyperv']);
  });
});

describe('createBackupProfileSchema', () => {
  it('defaults ownerScope to organization', () => {
    const result = createBackupProfileSchema.safeParse({
      name: 'Server',
      selections: { file: { enabled: true, paths: ['C:\\Users'] } },
    });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.ownerScope).toBe('organization');
  });

  it('rejects an empty name', () => {
    const result = createBackupProfileSchema.safeParse({
      name: '  ',
      selections: { file: { enabled: true, paths: ['/data'] } },
    });
    expect(result.success).toBe(false);
  });
});

describe('updateBackupProfileSchema', () => {
  it('has no ownerScope field (ownership axis is immutable)', () => {
    const result = updateBackupProfileSchema.safeParse({
      name: 'Renamed',
      ownerScope: 'partner',
    });
    // Unknown keys are stripped, not errors — assert it does not pass through.
    expect(result.success).toBe(true);
    if (result.success) {
      expect('ownerScope' in result.data).toBe(false);
    }
  });

  it('validates selections when provided', () => {
    const result = updateBackupProfileSchema.safeParse({
      selections: { file: { enabled: true, paths: [] } },
    });
    expect(result.success).toBe(false);
  });
});

// ── Exclusion-glob validation at the API boundary (#2473) ───────────────────
//
// The dialect itself is pinned by the cross-language contract in
// utils/backupExclusionGlob.test.ts (+ the Go half). These tests only assert
// the WIRING: that both entry points reject what the agent would drop, strip
// blank lines, and leave the optional/[] distinction intact.

describe('backup exclusion glob validation (#2473)', () => {
  describe('fileTargetsSchema.excludes', () => {
    it('accepts the OS-preset patterns shipped by the UI', () => {
      const result = fileTargetsSchema.safeParse({
        paths: ['/data'],
        excludes: ['*.tmp', 'Thumbs.db', 'node_modules/**', '**/AppData/Local/Temp/**'],
      });
      expect(result.success).toBe(true);
    });

    it('rejects a glob the agent would silently ignore', () => {
      // Valid in bash/minimatch; ErrBadPattern in the agent's path.Match dialect.
      const result = fileTargetsSchema.safeParse({
        paths: ['/data'],
        excludes: ['[a-z0-9_-].log'],
      });
      expect(result.success).toBe(false);
      expect(result.error?.issues[0]?.path).toEqual(['excludes', 0]);
      expect(result.error?.issues[0]?.message).toMatch(/silently exclude nothing/);
    });

    it('points at the offending index, not the whole array', () => {
      const result = fileTargetsSchema.safeParse({
        paths: ['/data'],
        excludes: ['*.tmp', 'node_modules/**', 'logs/[a-'],
      });
      expect(result.success).toBe(false);
      expect(result.error?.issues[0]?.path).toEqual(['excludes', 2]);
    });

    it('strips blank entries instead of failing the save', () => {
      // A textarea split on newlines produces these. Rejecting them would be an
      // over-strict regression that breaks a working configuration.
      const result = fileTargetsSchema.safeParse({
        paths: ['/data'],
        excludes: ['*.tmp', '', '   ', 'node_modules/**'],
      });
      expect(result.success).toBe(true);
      expect(result.data?.excludes).toEqual(['*.tmp', 'node_modules/**']);
    });

    it('accepts merely-unusual patterns the agent accepts', () => {
      // Over-strict validation is the worse failure mode: these all compile in
      // the agent, so blocking them would break a save that works today.
      const result = fileTargetsSchema.safeParse({
        paths: ['/data'],
        excludes: ['[z-a]', '[!a-z].txt', 'AppData\\Local\\Temp', 'temp\\'],
      });
      expect(result.success).toBe(true);
    });

    it('keeps omitted distinct from empty', () => {
      // undefined = fall back to agent-local excludes; [] = no exclusions.
      expect(fileTargetsSchema.safeParse({ paths: ['/d'] }).data?.excludes).toBeUndefined();
      expect(fileTargetsSchema.safeParse({ paths: ['/d'], excludes: [] }).data?.excludes).toEqual([]);
    });
  });

  describe('backupProfileSelectionsSchema.file.excludes', () => {
    it('rejects a malformed glob on a profile', () => {
      const result = backupProfileSelectionsSchema.safeParse({
        file: { enabled: true, paths: ['C:\\Users'], excludes: ['a[x/y]b'] },
      });
      expect(result.success).toBe(false);
      expect(result.error?.issues[0]?.path).toEqual(['file', 'excludes', 0]);
    });

    it('strips blank entries on a profile too', () => {
      const result = backupProfileSelectionsSchema.safeParse({
        file: { enabled: true, paths: ['C:\\Users'], excludes: ['*.tmp', ''] },
      });
      expect(result.success).toBe(true);
      expect(result.data?.file?.excludes).toEqual(['*.tmp']);
    });
  });
});

// Regressions caught in review of #2473.
describe('backup exclusion glob — review regressions', () => {
  it('reports the index in the USER-SUPPLIED array, not the blank-stripped one', () => {
    // Blanks are stripped by a transform. If validation ran after the strip, the
    // bad pattern below (raw index 2) would be reported at index 0, and a UI
    // mapping the issue back to a textarea row would highlight the wrong line.
    const result = fileTargetsSchema.safeParse({
      paths: ['/data'],
      excludes: ['', '  ', '[a-z0-9_-].log', '*.tmp'],
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(['excludes', 2]);
  });

  it('does not claim the agent would ignore an over-length pattern', () => {
    // The length cap is an API-side guard; the agent has no length limit. Saying
    // "the agent would ignore this" would be false.
    const result = fileTargetsSchema.safeParse({
      paths: ['/data'],
      excludes: ['a'.repeat(600)],
    });
    expect(result.success).toBe(false);
    const msg = result.error?.issues[0]?.message ?? '';
    expect(msg).toMatch(/longer than/i);
    expect(msg).not.toMatch(/silently exclude nothing/);
  });

  it('does not impose a new count cap on legacy inline-settings excludes', () => {
    // This field has always been uncapped. Adding a cap would fail the save for
    // an existing policy that exceeds it — the over-strict regression #2473 warns
    // about. (Profiles keep the .max(64) they shipped with in #2417.)
    const many = Array.from({ length: 200 }, (_, i) => `*.tmp${i}`);
    expect(fileTargetsSchema.safeParse({ paths: ['/d'], excludes: many }).success).toBe(true);
    expect(
      backupProfileSelectionsSchema.safeParse({
        file: { enabled: true, paths: ['C:\\Users'], excludes: many },
      }).success,
    ).toBe(false);
  });

  it('trims stored profile patterns (preserving the pre-#2473 .trim() behavior)', () => {
    const result = backupProfileSelectionsSchema.safeParse({
      file: { enabled: true, paths: ['C:\\Users'], excludes: ['  *.tmp  '] },
    });
    expect(result.success).toBe(true);
    expect(result.data?.file?.excludes).toEqual(['*.tmp']);
  });
});

describe('legacy configurations carrying a dead glob (#2473)', () => {
  // A policy saved BEFORE this change can hold a malformed glob — that population
  // is precisely what the issue says exists, because techs typed these and the
  // agent silently dropped them.
  //
  // Such a policy now FAILS to save on the next edit, even if the tech only
  // touched the schedule (BackupTab re-submits the whole inlineSettings blob).
  // That is intentional: the pattern was already excluding nothing, and the
  // alternative is to keep pretending it works. This test exists so the behavior
  // is a recorded decision rather than a production surprise — and so the error
  // is legible enough for the tech to fix.
  it('fails the save, pointing at the exact offending pattern', () => {
    const legacy = {
      backupMode: 'file',
      paths: ['/data'],
      schedule: { frequency: 'daily', time: '03:00' },
      targets: { paths: ['/data'], excludes: ['*.tmp', '[a-z0-9_-].log'] },
    };
    const result = backupInlineSettingsSchema.safeParse(legacy);
    expect(result.success).toBe(false);
    // Must point at the row, not the whole blob, so a UI can highlight it.
    expect(result.error?.issues[0]?.path).toEqual(['targets', 'excludes', 1]);
    // Must be actionable: name the real problem, not "invalid pattern".
    expect(result.error?.issues[0]?.message).toMatch(/dash/i);
  });

  it('a legacy policy whose globs are all valid still saves untouched', () => {
    const legacy = {
      backupMode: 'file',
      paths: ['/data'],
      schedule: { frequency: 'daily', time: '03:00' },
      targets: { paths: ['/data'], excludes: ['*.tmp', 'node_modules/**'] },
    };
    expect(backupInlineSettingsSchema.safeParse(legacy).success).toBe(true);
  });
});

describe('backupScheduleSchema — runMissedBackupsOnConnect (#11013)', () => {
  const base = { frequency: 'daily' as const, time: '05:00' };

  it('keeps the toggle instead of stripping it', () => {
    expect(backupScheduleSchema.parse({ ...base, runMissedBackupsOnConnect: false }))
      .toMatchObject({ runMissedBackupsOnConnect: false });
  });

  it('leaves it absent when unset, which means on', () => {
    expect(backupScheduleSchema.parse(base)).not.toHaveProperty('runMissedBackupsOnConnect');
  });

  it('refuses a non-boolean', () => {
    expect(backupScheduleSchema.safeParse({ ...base, runMissedBackupsOnConnect: 'no' }).success).toBe(false);
  });
});

describe('hypervStagingDirSchema (#13128)', () => {
  const message =
    'Staging location must be a local Windows path such as D:\\BackupStaging (no network or UNC paths, at most 260 characters)';

  it('caps the length at 260', () => {
    expect(HYPERV_STAGING_DIR_MAX_LENGTH).toBe(260);
  });

  it.each(['D:\\Staging', 'd:\\a b\\c', 'E:\\', 'D:\\' + 'a'.repeat(257)])('accepts %s', (value) => {
    expect(hypervStagingDirSchema.parse(value)).toBe(value);
  });

  it('trims surrounding whitespace', () => {
    expect(hypervStagingDirSchema.parse('  D:\\x  ')).toBe('D:\\x');
  });

  it.each(['', '   '])('treats %j as unset', (value) => {
    expect(hypervStagingDirSchema.parse(value)).toBeUndefined();
  });

  it.each([
    '\\\\server\\share',
    '\\\\?\\D:\\x',
    '\\\\.\\D:\\x',
    'D:relative',
    '/var/tmp',
    'C:/x',
    'D:\\a\\..\\b',
    'D:\\a\\.\\b',
    'D:\\a\\..',
    'D:\\a|b',
    'D:\\a:b',
    'D:\\a<b',
    'D:\\a>b',
    'D:\\a"b',
    'D:\\a?b',
    'D:\\a*b',
    'D:\\' + 'a'.repeat(258),
    'D:\\a\nb',
    'D:\\a\u0000b',
    '1:\\x',
  ])('rejects %j with the staging message', (value) => {
    const result = hypervStagingDirSchema.safeParse(value);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues[0]?.message).toBe(message);
  });

  it('keeps stagingDir on the legacy inline settings', () => {
    const parsed = backupInlineSettingsSchema.parse({ backupMode: 'hyperv', targets: {}, stagingDir: 'D:\\S' });
    expect(parsed.stagingDir).toBe('D:\\S');
  });

  it('keeps stagingDir on the profile-linked inline settings', () => {
    const parsed = backupProfileLinkedInlineSettingsSchema.parse({ stagingDir: 'D:\\S' });
    expect(parsed.stagingDir).toBe('D:\\S');
  });

  it('parses an empty stagingDir to unset on both shapes', () => {
    expect(backupInlineSettingsSchema.parse({ backupMode: 'hyperv', targets: {}, stagingDir: '' }).stagingDir).toBeUndefined();
    expect(backupProfileLinkedInlineSettingsSchema.parse({ stagingDir: ' ' }).stagingDir).toBeUndefined();
  });

  it.each([
    ['legacy', () => backupInlineSettingsSchema.safeParse({ backupMode: 'hyperv', targets: {}, stagingDir: '\\\\srv\\x' })],
    ['profile-linked', () => backupProfileLinkedInlineSettingsSchema.safeParse({ stagingDir: '\\\\srv\\x' })],
  ] as const)('rejects an invalid stagingDir on the %s shape at path stagingDir', (_label, run) => {
    const result = run();
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find((i) => i.path[0] === 'stagingDir');
      expect(issue?.path).toEqual(['stagingDir']);
      expect(issue?.message).toBe(message);
    }
  });
});

describe('Hyper-V backup method fields (#13229)', () => {
  it('defaults method to export and crashConsistentFallback to false on inline targets', () => {
    const parsed = hypervTargetsSchema.parse({});
    expect(parsed.method).toBe('export');
    expect(parsed.crashConsistentFallback).toBe(false);
  });

  it('accepts the checkpoint method with the crash-consistent fallback', () => {
    const parsed = hypervTargetsSchema.parse({ method: 'checkpoint', crashConsistentFallback: true });
    expect(parsed.method).toBe('checkpoint');
    expect(parsed.crashConsistentFallback).toBe(true);
  });

  it('rejects an unknown method at targets.method through backupInlineSettingsSchema', () => {
    const result = backupInlineSettingsSchema.safeParse({
      backupMode: 'hyperv',
      targets: { method: 'snapshot' },
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues.some((i) => i.path.join('.') === 'targets.method')).toBe(true);
  });

  it('rejects a non-boolean crashConsistentFallback', () => {
    expect(hypervTargetsSchema.safeParse({ crashConsistentFallback: 'yes' }).success).toBe(false);
  });

  it('round-trips method and crashConsistentFallback on the profile hyperv selection', () => {
    const parsed = backupProfileSelectionsSchema.parse({
      hyperv: { enabled: true, method: 'checkpoint', crashConsistentFallback: true },
    });
    expect(parsed.hyperv?.method).toBe('checkpoint');
    expect(parsed.hyperv?.crashConsistentFallback).toBe(true);
  });

  it('defaults the profile hyperv selection to export without the fallback', () => {
    const parsed = backupProfileSelectionsSchema.parse({ hyperv: { enabled: true } });
    expect(parsed.hyperv?.method).toBe('export');
    expect(parsed.hyperv?.crashConsistentFallback).toBe(false);
  });

  it('rejects an unknown method on the profile hyperv selection', () => {
    expect(
      backupProfileSelectionsSchema.safeParse({ hyperv: { enabled: true, method: 'snapshot' } }).success,
    ).toBe(false);
  });

  it('HYPERV_BACKUP_METHODS is exported from the validators barrel', async () => {
    const barrel = await import('./index');
    expect(barrel.HYPERV_BACKUP_METHODS).toEqual(['export', 'checkpoint']);
  }, 30_000);
});

// #14580: the route schemas are stripping objects, so "Skip application caches"
// survives a save only because both shapes declare it.
describe('skipAppCaches on backup inline settings (#14580)', () => {
  const FILE = { backupMode: 'file' as const, targets: { paths: ['C:\\Users'] } };

  it.each([true, false])('keeps %s on the legacy and profile-linked shapes', (value) => {
    expect(backupInlineSettingsSchema.parse({ ...FILE, skipAppCaches: value }).skipAppCaches).toBe(value);
    expect(backupProfileLinkedInlineSettingsSchema.parse({ skipAppCaches: value }).skipAppCaches).toBe(value);
  });

  it('leaves it absent when not sent (absent means on)', () => {
    expect(backupInlineSettingsSchema.parse(FILE)).not.toHaveProperty('skipAppCaches');
    expect(backupProfileLinkedInlineSettingsSchema.parse({})).not.toHaveProperty('skipAppCaches');
  });

  it('rejects a non-boolean on both shapes', () => {
    expect(backupInlineSettingsSchema.safeParse({ ...FILE, skipAppCaches: 'false' }).success).toBe(false);
    expect(backupProfileLinkedInlineSettingsSchema.safeParse({ skipAppCaches: 0 }).success).toBe(false);
  });
});
