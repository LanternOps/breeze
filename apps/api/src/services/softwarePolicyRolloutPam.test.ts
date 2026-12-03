import { describe, expect, it } from 'vitest';
import type { LoadedPolicy } from './pamBridge';
import { hasPotentialPamOverlap, previewPamVerdicts } from './softwarePolicyRolloutPam';

const path = 'C:\\Program Files\\Vendor\\Tool.exe';
const hash = 'a'.repeat(64);

function policy(
  id: string,
  mode: LoadedPolicy['mode'],
  match: Omit<NonNullable<LoadedPolicy['rules']['executable']>[number], 'name'>,
): LoadedPolicy {
  return { id, mode, priority: 1, rules: { software: [], executable: [{ name: id, ...match }] } };
}

describe('potential overlaps in assigned PAM policies', () => {
  it.each([
    ['C:\\Program Files\\Vendor\\*.exe', 'c:/program files/**/Tool.exe', true],
    ['c:/program files/*/tool.exe', 'c:/program files/vendor/product/*.exe', false],
    ['c:/program files/**/tool.exe', 'c:/program files/vendor/product/*.exe', true],
    ['c:/program files/***.exe', 'c:/program files/vendor/*.exe', true],
    ['c:/program files/**.exe', 'c:/program files/**.dll', false],
    ['c:/program files/vendor/tool?.exe', 'c:/program files/vendor/*.exe', true],
    ['c:/program files/vendor/tool?.exe', 'c:/program files/vendor/tool1.exe', false],
    ['c:/program files/vendor/tool.exe', 'C:\\Program Files\\Vendor\\Tool.exe', true],
  ])('intersects %s and %s', (left, right, expected) => {
    expect(hasPotentialPamOverlap([
      policy('allow', 'allowlist', { pathGlob: left }),
      policy('block', 'blocklist', { pathGlob: right }),
    ])).toBe(expected);
  });

  it('flags cross-field combinations and different-case values as potential overlaps', () => {
    const allow = policy('allow', 'allowlist', { sha256: hash });
    expect(hasPotentialPamOverlap([allow, policy('path', 'blocklist', { pathGlob: path })])).toBe(true);
    expect(hasPotentialPamOverlap([allow, policy('same', 'blocklist', { sha256: hash.toUpperCase() })])).toBe(true);
    expect(hasPotentialPamOverlap([allow, policy('different', 'blocklist', { sha256: 'b'.repeat(64) })])).toBe(false);
  });

  it('reports the before/after effect of an explicit block on an observed executable', () => {
    const allow = policy('allow', 'allowlist', { sha256: hash });
    const block = policy('block', 'blocklist', { pathGlob: 'c:/program files/vendor/*.exe' });
    const observed = { targetExecutablePath: path, targetExecutableHash: hash };
    expect(previewPamVerdicts('org', 'device', [observed, observed], [allow], [allow, block])).toEqual([
      { path, before: 'allowlist', after: 'blocklist' },
    ]);
  });

  it('reports new audit-only matches without treating them as blocking', () => {
    const audit = policy('audit', 'audit', { sha256: hash });
    const observed = { targetExecutablePath: path, targetExecutableHash: hash };
    expect(previewPamVerdicts('org', 'device', [observed], [], [audit])).toEqual([
      { path, before: null, after: 'audit' },
    ]);
  });
});
