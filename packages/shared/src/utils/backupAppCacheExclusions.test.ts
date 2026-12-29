import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BACKUP_APP_CACHE_EXCLUSION_GROUPS,
  BACKUP_APP_CACHE_EXCLUSIONS,
  mergeAppCacheExclusions,
  skipsAppCaches,
} from './backupAppCacheExclusions';
import {
  compileExcludeMatcher,
  describeExclusionPattern,
  MAX_EXCLUSION_PATTERN_LENGTH,
} from './backupExclusionGlob';

// The TS half of the #14580 contract. The Go half
// (agent/internal/backup/app_cache_exclusions_contract_test.go) replays the
// same fixture against the real agent matcher.

interface FixtureCase {
  relPath: string;
  caseInsensitive: boolean;
  expected: boolean;
  note: string;
}

interface Fixture {
  groups: Array<{ id: string; os: string; patterns: string[] }>;
  cases: FixtureCase[];
}

const fixture: Fixture = JSON.parse(
  readFileSync(join(__dirname, '../fixtures/backup-app-cache-exclusions.json'), 'utf8'),
);

describe('BACKUP_APP_CACHE_EXCLUSION_GROUPS', () => {
  it('is mirrored exactly by the generated fixture the Go contract test reads', () => {
    const generated = BACKUP_APP_CACHE_EXCLUSION_GROUPS.map((g) => ({
      id: g.id,
      os: g.os,
      patterns: [...g.patterns],
    }));
    expect(
      fixture.groups,
      'backup-app-cache-exclusions.json "groups" is stale. Replace it with:\n' +
        JSON.stringify(generated, null, 2),
    ).toEqual(generated);
  });

  it('flattens to BACKUP_APP_CACHE_EXCLUSIONS in group order', () => {
    expect(BACKUP_APP_CACHE_EXCLUSIONS).toEqual(
      BACKUP_APP_CACHE_EXCLUSION_GROUPS.flatMap((g) => g.patterns),
    );
  });

  it('has unique group ids, a label on every group, and no duplicate pattern', () => {
    const ids = BACKUP_APP_CACHE_EXCLUSION_GROUPS.map((g) => g.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const g of BACKUP_APP_CACHE_EXCLUSION_GROUPS) {
      expect(g.label.trim(), g.id).not.toBe('');
      expect(g.patterns.length, g.id).toBeGreaterThan(0);
    }
    expect(new Set(BACKUP_APP_CACHE_EXCLUSIONS).size).toBe(BACKUP_APP_CACHE_EXCLUSIONS.length);
  });

  // The merged list is built by the server, so it is never run through the
  // user-facing schema. These are the limits that schema would apply.
  it('passes the API exclusion validator: every pattern usable and within the length cap', () => {
    for (const pattern of BACKUP_APP_CACHE_EXCLUSIONS) {
      const verdict = describeExclusionPattern(pattern);
      expect(verdict.usable, `${pattern}: ${verdict.message ?? ''}`).toBe(true);
      expect(pattern.length).toBeLessThanOrEqual(MAX_EXCLUSION_PATTERN_LENGTH);
    }
  });

  it('fits inside the 64-pattern profile cap on its own, leaving room for the policy list', () => {
    // Not a runtime limit (the merge is server-built), but a list this long
    // would be a sign the "narrow patterns only" rule slipped.
    expect(BACKUP_APP_CACHE_EXCLUSIONS.length).toBeLessThanOrEqual(32);
  });

  // Narrow patterns only: every pattern ends in a NAMED folder (or file) — the
  // last segment before a trailing ** has no wildcard. This is what forbids a
  // broad rule such as **/AppData/Roaming/*/** or **/AppData/**. The fixture's
  // kept cases are the guard on what a pattern actually matches.
  it('names the folder it skips: no wildcard in the last segment before a trailing **', () => {
    for (const pattern of BACKUP_APP_CACHE_EXCLUSIONS) {
      const segments = pattern.split('/');
      while (segments.length > 0 && segments[segments.length - 1] === '**') segments.pop();
      const last = segments[segments.length - 1] ?? '';
      expect(last, pattern).not.toBe('');
      expect(last, pattern).not.toMatch(/[*?[]/);
    }
  });
});

describe('real-shaped paths against the whole built-in list (agent semantics)', () => {
  it('the fixture has both excluded and kept cases', () => {
    expect(fixture.cases.filter((c) => c.expected).length).toBeGreaterThan(5);
    expect(fixture.cases.filter((c) => !c.expected).length).toBeGreaterThan(5);
  });

  for (const tc of fixture.cases) {
    it(`${tc.expected ? 'skips' : 'keeps'} ${tc.relPath} (${tc.note}, ci=${tc.caseInsensitive})`, () => {
      const matcher = compileExcludeMatcher([...BACKUP_APP_CACHE_EXCLUSIONS], tc.caseInsensitive);
      expect(matcher).not.toBeNull();
      expect(matcher!.matches(tc.relPath)).toBe(tc.expected);
    });
  }
});

describe('skipsAppCaches', () => {
  it('is on when the targets are absent or the key is missing', () => {
    expect(skipsAppCaches(undefined)).toBe(true);
    expect(skipsAppCaches(null)).toBe(true);
    expect(skipsAppCaches({})).toBe(true);
    expect(skipsAppCaches({ paths: ['C:\\Users'] })).toBe(true);
  });

  it('is on for true and off only for an explicit false', () => {
    expect(skipsAppCaches({ skipAppCaches: true })).toBe(true);
    expect(skipsAppCaches({ skipAppCaches: false })).toBe(false);
  });

  it('treats a non-boolean value as on (the default), never as off', () => {
    expect(skipsAppCaches({ skipAppCaches: 'false' })).toBe(true);
    expect(skipsAppCaches({ skipAppCaches: 0 })).toBe(true);
    expect(skipsAppCaches([])).toBe(true);
  });
});

describe('mergeAppCacheExclusions', () => {
  it('returns the policy list followed by every built-in pattern', () => {
    expect(mergeAppCacheExclusions(['*.log', 'node_modules/**'])).toEqual([
      '*.log',
      'node_modules/**',
      ...BACKUP_APP_CACHE_EXCLUSIONS,
    ]);
  });

  it('returns the built-in list when the policy has none', () => {
    expect(mergeAppCacheExclusions([])).toEqual([...BACKUP_APP_CACHE_EXCLUSIONS]);
    expect(mergeAppCacheExclusions(undefined)).toEqual([...BACKUP_APP_CACHE_EXCLUSIONS]);
  });

  it('drops a built-in pattern the policy already has, keeping the policy spelling and order', () => {
    const own = ['**/AppData/Local/Temp/**', '*.tmp'];
    const merged = mergeAppCacheExclusions(own);
    expect(merged.slice(0, 2)).toEqual(own);
    expect(merged.filter((p) => p === '**/AppData/Local/Temp/**')).toHaveLength(1);
    expect(merged).toHaveLength(own.length + BACKUP_APP_CACHE_EXCLUSIONS.length - 1);
  });

  it('treats equivalent spellings as duplicates (implicit leading **/, backslashes, slashes, spaces)', () => {
    const own = [
      'AppData/Local/Temp/**', // same as the built-in **/AppData/Local/Temp/**
      ' **\\Library\\Caches\\** ', // backslashes + surrounding space
      '.cache/**/', // trailing slash
    ];
    const merged = mergeAppCacheExclusions(own);
    expect(merged.slice(0, 3)).toEqual(own);
    for (const builtIn of ['**/AppData/Local/Temp/**', '**/Library/Caches/**', '**/.cache/**']) {
      expect(merged, builtIn).not.toContain(builtIn);
    }
  });

  it('does not treat a root-anchored policy pattern as the same as an any-depth built-in', () => {
    const merged = mergeAppCacheExclusions(['/AppData/Local/Temp/**']);
    expect(merged).toContain('**/AppData/Local/Temp/**');
  });

  it('does not fold case: a case-sensitive agent treats Library/caches and Library/Caches differently', () => {
    const merged = mergeAppCacheExclusions(['**/library/caches/**']);
    expect(merged).toContain('**/Library/Caches/**');
  });
});
