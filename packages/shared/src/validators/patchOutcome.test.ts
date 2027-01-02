import { describe, expect, it } from 'vitest';
import {
  installOutcomeEntrySchema,
  providerPackageIdSchema,
  providerVersionSchema,
  repairResultEntrySchema,
  verifyResultEntrySchema,
} from './patchOutcome';

describe('providerPackageIdSchema', () => {
  it.each(['Zoom.Zoom', '7zip.7zip', 'Microsoft.VisualStudioCode', 'a', 'Git.Git+LFS', `a${'b'.repeat(127)}`])(
    'accepts %s',
    (id) => {
      expect(providerPackageIdSchema.safeParse(id).success).toBe(true);
    },
  );

  it.each([
    ['empty', ''],
    ['129 characters', `a${'b'.repeat(128)}`],
    ['a space', 'a b'],
    ['a path', '../x'],
    ['a shell separator', 'Zoom.Zoom;rm'],
    ['a leading dot', '.Zoom'],
    ['a newline', 'Zoom.Zoom\n'],
    ['a non-string', 42],
  ])('rejects %s', (_label, id) => {
    expect(providerPackageIdSchema.safeParse(id).success).toBe(false);
  });
});

describe('providerVersionSchema', () => {
  it.each(['6.4.1.1234', '24.09', '1.2.3-beta+4', `1${'0'.repeat(63)}`])('accepts %s', (v) => {
    expect(providerVersionSchema.safeParse(v).success).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['65 characters', `1${'0'.repeat(64)}`],
    ['a space', '1.0 beta'],
    ['a tab', '1.0\t'],
    ['a leading dash', '-1.0'],
    ['a 4 KB string', '1'.repeat(4096)],
  ])('rejects %s', (_label, v) => {
    expect(providerVersionSchema.safeParse(v).success).toBe(false);
  });
});

const installEntry = {
  id: '9d3c0b4e-7a52-4a59-8f6e-1b9c4a0f2d11',
  externalId: 'winget:Zoom.Zoom',
  status: 'installed',
  provider: 'winget',
  outcome: 'updated',
  fromVersion: '6.3.9.1100',
  expectedVersion: '6.4.1.1234',
  actedVersion: '6.4.1.1234',
  toVersion: '6.4.1.1234',
  wingetCode: '0x00000000',
  timedOut: false,
};

describe('installOutcomeEntrySchema', () => {
  it('accepts a verified entry', () => {
    expect(installOutcomeEntrySchema.parse(installEntry)).toMatchObject({ outcome: 'updated', provider: 'winget' });
  });

  it('accepts empty strings for versions that could not be read', () => {
    const parsed = installOutcomeEntrySchema.safeParse({ ...installEntry, outcome: 'unverified', fromVersion: '', actedVersion: '', toVersion: '' });
    expect(parsed.success).toBe(true);
  });

  it('accepts a restore block and the interrupted flag', () => {
    const parsed = installOutcomeEntrySchema.safeParse({
      ...installEntry,
      outcome: 'missing',
      toVersion: '',
      interrupted: true,
      installerExitCode: 1603,
      restore: { attempted: true, version: '6.3.9.1100', result: 'restored', wingetCode: '0x00000000', installerExitCode: 0 },
    });
    expect(parsed.success).toBe(true);
  });

  it('rejects an unknown outcome', () => {
    expect(installOutcomeEntrySchema.safeParse({ ...installEntry, outcome: 'broken' }).success).toBe(false);
  });

  it('rejects an unknown provider', () => {
    expect(installOutcomeEntrySchema.safeParse({ ...installEntry, provider: 'third_party' }).success).toBe(false);
  });

  it('rejects a 4 KB version string', () => {
    expect(installOutcomeEntrySchema.safeParse({ ...installEntry, toVersion: '1'.repeat(4096) }).success).toBe(false);
  });

  it('rejects a winget code that is not 0x plus eight upper-case hex digits', () => {
    for (const wingetCode of ['0', '0x0', '0x8a15002b', 'deadbeef', '0x8A15002B0']) {
      expect(installOutcomeEntrySchema.safeParse({ ...installEntry, wingetCode }).success, wingetCode).toBe(false);
    }
    expect(installOutcomeEntrySchema.safeParse({ ...installEntry, wingetCode: '0x8A15002B' }).success).toBe(true);
  });

  it('stores a 32-bit installer exit code in its signed form, however the agent reports it', () => {
    const code = (installerExitCode: number) => installOutcomeEntrySchema.safeParse({ ...installEntry, installerExitCode });
    // 0xC0000005 (access violation), signed and unsigned.
    expect(code(-1073741819)).toMatchObject({ success: true, data: { installerExitCode: -1073741819 } });
    expect(code(3221225477)).toMatchObject({ success: true, data: { installerExitCode: -1073741819 } });
    expect(code(1603)).toMatchObject({ success: true, data: { installerExitCode: 1603 } });
    expect(code(4294967295)).toMatchObject({ success: true, data: { installerExitCode: -1 } });
    expect(code(4294967296).success).toBe(false);
    expect(code(-2147483649).success).toBe(false);
    expect(code(1.5).success).toBe(false);
  });

  it('accepts a restore block only in one of its two shapes', () => {
    const ok = (restore: unknown) => installOutcomeEntrySchema.safeParse({ ...installEntry, outcome: 'missing', restore }).success;
    expect(ok({ attempted: false })).toBe(true);
    expect(ok({ attempted: true, version: '6.3.9.1100', result: 'failed' })).toBe(true);
    // A result without an attempt, or an attempt without a result, is a contradiction.
    expect(ok({ attempted: false, result: 'restored' })).toBe(false);
    expect(ok({ attempted: false, version: '6.3.9.1100' })).toBe(false);
    expect(ok({ attempted: true, version: '6.3.9.1100' })).toBe(false);
  });

  it('rejects an unknown restore result', () => {
    const parsed = installOutcomeEntrySchema.safeParse({ ...installEntry, restore: { attempted: true, version: '1.0', result: 'maybe' } });
    expect(parsed.success).toBe(false);
  });
});

describe('verifyResultEntrySchema', () => {
  const entry = { provider: 'winget', packageId: 'Zoom.Zoom', state: 'present', installedVersion: '6.4.1.1234', availableVersion: '' };

  it('accepts a read with and without a settled install', () => {
    expect(verifyResultEntrySchema.safeParse(entry).success).toBe(true);
    const settled = verifyResultEntrySchema.safeParse({
      ...entry,
      settled: { ...installEntry, commandId: 'e0a1f9b8-2c3d-4e5f-9a0b-1c2d3e4f5a6b', outcome: 'missing' },
    });
    expect(settled.success).toBe(true);
  });

  it('rejects an unknown state and a bad package id', () => {
    expect(verifyResultEntrySchema.safeParse({ ...entry, state: 'gone' }).success).toBe(false);
    expect(verifyResultEntrySchema.safeParse({ ...entry, packageId: 'Zoom Zoom' }).success).toBe(false);
  });

  it('requires a command id on a settled install', () => {
    expect(verifyResultEntrySchema.safeParse({ ...entry, settled: { ...installEntry } }).success).toBe(false);
  });
});

describe('repairResultEntrySchema', () => {
  const entry = {
    provider: 'winget', packageId: 'Zoom.Zoom', status: 'installed', outcome: 'updated',
    actedVersion: '6.3.9.1100', toVersion: '6.3.9.1100', wingetCode: '0x00000000', timedOut: false,
  };

  it('accepts a repair result', () => {
    expect(repairResultEntrySchema.safeParse(entry).success).toBe(true);
    expect(repairResultEntrySchema.safeParse({ ...entry, status: 'skipped', outcome: 'unverified', skipReason: 'version_held' }).success).toBe(true);
  });

  it('rejects outcomes a repair cannot have', () => {
    for (const outcome of ['unchanged', 'other', 'broken']) {
      expect(repairResultEntrySchema.safeParse({ ...entry, outcome }).success, outcome).toBe(false);
    }
  });
});
