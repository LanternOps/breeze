import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RING_FEATURE_UPDATES,
  featureUpdateAllowed,
  featureUpdateGate,
  isNonWindowsFeatureUpdate,
  isWindowsFeatureUpdateCandidate,
  parseWindowsFeatureUpdateTitle,
  ringFeatureUpdatesSchema,
} from './ringFeatureUpdates';

describe('ringFeatureUpdatesSchema', () => {
  it('accepts block, allow and a well-formed pin', () => {
    expect(ringFeatureUpdatesSchema.parse({ mode: 'block' })).toEqual({ mode: 'block' });
    expect(ringFeatureUpdatesSchema.parse({ mode: 'allow' })).toEqual({ mode: 'allow' });
    expect(ringFeatureUpdatesSchema.parse({ mode: 'pin', product: 'windows-11', targetVersion: '25H2' }))
      .toEqual({ mode: 'pin', product: 'windows-11', targetVersion: '25H2' });
  });

  it('upper-cases the pinned release', () => {
    expect(ringFeatureUpdatesSchema.parse({ mode: 'pin', product: 'windows-10', targetVersion: '22h2' }))
      .toEqual({ mode: 'pin', product: 'windows-10', targetVersion: '22H2' });
  });

  it('rejects a pin without a release, an unknown mode, an unknown product and a malformed release', () => {
    expect(ringFeatureUpdatesSchema.safeParse({ mode: 'pin', product: 'windows-11' }).success).toBe(false);
    expect(ringFeatureUpdatesSchema.safeParse({ mode: 'pin', targetVersion: '25H2' }).success).toBe(false);
    expect(ringFeatureUpdatesSchema.safeParse({ mode: 'latest' }).success).toBe(false);
    expect(ringFeatureUpdatesSchema.safeParse({ mode: 'pin', product: 'windows-7', targetVersion: '25H2' }).success).toBe(false);
    expect(ringFeatureUpdatesSchema.safeParse({ mode: 'pin', product: 'windows-11', targetVersion: '25H3' }).success).toBe(false);
    expect(ringFeatureUpdatesSchema.safeParse({ mode: 'pin', product: 'windows-11', targetVersion: '2025' }).success).toBe(false);
  });

  it('defaults to block', () => {
    expect(DEFAULT_RING_FEATURE_UPDATES).toEqual({ mode: 'block' });
  });
});

describe('parseWindowsFeatureUpdateTitle', () => {
  // Vectors are identical to the agent's TestParseWindowsFeatureUpdateTitle.
  it.each([
    ['Windows 11, version 24H2', { product: 'windows-11', version: '24H2' }],
    ['Feature update to Windows 10, version 22H2 via Enablement Package (KB5015684)', { product: 'windows-10', version: '22H2' }],
    ['Windows 11, version 25h2', { product: 'windows-11', version: '25H2' }],
    ['Upgrade to Windows 11 Pro, version 24H2', { product: 'windows-11', version: '24H2' }],
    ['Feature Update to Windows 11 Version 23H2 via Enablement Package', { product: 'windows-11', version: '23H2' }],
    ['.NET Framework 4.8.1 for Windows 11, version 24H2 for x64 (KB5050187)', null],
    ['Microsoft .NET Framework 4.8.1 for Windows 11, version 21H2 for x64', null],
    ['2026-10 Cumulative Update Preview for .NET Framework 3.5 and 4.8.1 for Windows 11, version 24H2 for x64 (KB5064401)', null],
    ['2026-10 Cumulative Update for Windows 11 Version 24H2 for x64-based Systems (KB5066835)', null],
    ['Microsoft .NET Framework 4.8.1 Feature Pack', null],
    ['', null],
  ])('%s', (title, expected) => {
    expect(parseWindowsFeatureUpdateTitle(title)).toEqual(expected);
  });
});

describe('isWindowsFeatureUpdateCandidate', () => {
  it('needs the microsoft source, the feature category and a release title', () => {
    expect(isWindowsFeatureUpdateCandidate({ source: 'microsoft', category: 'feature', title: 'Windows 11, version 25H2', titleReported: true })).toBe(true);
    expect(isWindowsFeatureUpdateCandidate({ source: 'microsoft', category: 'security', title: 'Windows 11, version 25H2', titleReported: true })).toBe(false);
    expect(isWindowsFeatureUpdateCandidate({ source: 'third_party', category: 'feature', title: 'Windows 11, version 25H2', titleReported: true })).toBe(false);
    expect(isWindowsFeatureUpdateCandidate({ source: 'microsoft', category: 'feature', title: 'Microsoft .NET Framework 4.8.1 Feature Pack', titleReported: true })).toBe(false);
  });

  it('a Windows Update row with no category yet and a release title may be a feature release, so it counts as one', () => {
    expect(isWindowsFeatureUpdateCandidate({ source: 'microsoft', category: null, title: 'Windows 11, version 25H2', titleReported: true })).toBe(true);
    expect(isWindowsFeatureUpdateCandidate({ source: 'microsoft', category: '', title: 'Windows 11, version 25H2', titleReported: true })).toBe(true);
    expect(isWindowsFeatureUpdateCandidate({ source: 'microsoft', category: null, title: '2026-10 Cumulative Update for Windows 11 Version 25H2 for x64-based Systems (KB5066835)', titleReported: true })).toBe(false);
    expect(isWindowsFeatureUpdateCandidate({ source: 'apple', category: null, title: 'Windows 11, version 25H2', titleReported: true })).toBe(false);
  });
});

describe('featureUpdateAllowed', () => {
  const pin = { mode: 'pin', product: 'windows-11', targetVersion: '25H2' } as const;
  it('block denies, allow permits', () => {
    expect(featureUpdateAllowed({ mode: 'block' }, 'Windows 11, version 25H2')).toBe(false);
    expect(featureUpdateAllowed({ mode: 'allow' }, 'Windows 11, version 26H2')).toBe(true);
  });
  it('pin permits only the exact product + release', () => {
    expect(featureUpdateAllowed(pin, 'Windows 11, version 25H2')).toBe(true);
    expect(featureUpdateAllowed(pin, 'Windows 11, version 25h2')).toBe(true);
    expect(featureUpdateAllowed(pin, 'Windows 11, version 26H2')).toBe(false);
    expect(featureUpdateAllowed(pin, 'Windows 11, version 24H2')).toBe(false);
    expect(featureUpdateAllowed(pin, 'Feature update to Windows 10, version 22H2')).toBe(false);
    expect(featureUpdateAllowed(pin, 'Some optional upgrade')).toBe(false);
  });
});

describe('isNonWindowsFeatureUpdate (#13529)', () => {
  it('is true for a feature-category patch from any source but microsoft', () => {
    expect(isNonWindowsFeatureUpdate({ source: 'apple', category: 'feature' })).toBe(true);
    expect(isNonWindowsFeatureUpdate({ source: 'apple', category: 'Feature' })).toBe(true);
    expect(isNonWindowsFeatureUpdate({ source: 'apple', category: ' feature ' })).toBe(true);
    expect(isNonWindowsFeatureUpdate({ source: 'linux', category: 'feature' })).toBe(true);
    expect(isNonWindowsFeatureUpdate({ source: 'third_party', category: 'feature' })).toBe(true);
  });

  it('leaves Microsoft feature updates to the ring feature-update policy and category rules', () => {
    expect(isNonWindowsFeatureUpdate({ source: 'microsoft', category: 'feature' })).toBe(false);
  });

  it('is false for every other category and for a missing category', () => {
    expect(isNonWindowsFeatureUpdate({ source: 'apple', category: 'security' })).toBe(false);
    expect(isNonWindowsFeatureUpdate({ source: 'apple', category: 'system' })).toBe(false);
    expect(isNonWindowsFeatureUpdate({ source: 'apple', category: null })).toBe(false);
    expect(isNonWindowsFeatureUpdate({ source: 'apple', category: undefined })).toBe(false);
  });
});

// The gate a scheduled install passes. A Windows Update row whose device has
// reported neither a category nor a title has only the shared catalog title,
// which the first device to report the update wrote; it decides nothing here.
describe('featureUpdateGate', () => {
  const pin = { mode: 'pin', product: 'windows-11', targetVersion: '25H2' } as const;
  const unknown = {
    source: 'microsoft',
    category: null,
    title: '2026-10 Cumulative Update for Windows 11 Version 25H2 for x64-based Systems (KB5066835)',
    titleReported: false,
  };

  it('a Windows Update row with neither its own category nor its own title waits for its device under block and pin, whatever the shared title says', () => {
    expect(featureUpdateGate({ mode: 'block' }, unknown)).toBe('awaiting_device_report');
    expect(featureUpdateGate(pin, unknown)).toBe('awaiting_device_report');
    expect(featureUpdateGate(pin, { ...unknown, title: 'Windows 11, version 25H2' })).toBe('awaiting_device_report');
    expect(featureUpdateGate({ mode: 'block' }, { ...unknown, category: '' })).toBe('awaiting_device_report');
  });

  it('a Windows Update row with its own feature category but no title of its own waits for its device under block and pin; with its own title, that title decides', () => {
    const featureNoTitle = { ...unknown, category: 'feature' };
    expect(featureUpdateGate({ mode: 'block' }, featureNoTitle)).toBe('awaiting_device_report');
    expect(featureUpdateGate(pin, featureNoTitle)).toBe('awaiting_device_report');
    expect(featureUpdateGate(pin, { ...featureNoTitle, title: 'Windows 11, version 25H2' })).toBe('awaiting_device_report');
    expect(featureUpdateGate({ mode: 'allow' }, featureNoTitle)).toBe('pass');
    expect(featureUpdateGate({ mode: 'block' }, { ...featureNoTitle, title: 'Windows 11, version 25H2', titleReported: true })).toBe('blocked');
    expect(featureUpdateGate(pin, { ...featureNoTitle, title: 'Windows 11, version 25H2', titleReported: true })).toBe('pass');
    expect(featureUpdateGate({ mode: 'block' }, { ...featureNoTitle, titleReported: true })).toBe('pass');
  });

  it('a ring that allows feature releases lets such a row through', () => {
    expect(featureUpdateGate({ mode: 'allow' }, unknown)).toBe('pass');
  });

  it('once the device reports a category that is not feature, the row passes', () => {
    expect(featureUpdateGate({ mode: 'block' }, { ...unknown, category: 'security' })).toBe('pass');
  });

  it('a row with its own title decides by that title', () => {
    expect(featureUpdateGate({ mode: 'block' }, { ...unknown, titleReported: true })).toBe('pass');
    expect(featureUpdateGate({ mode: 'block' }, { ...unknown, title: 'Windows 11, version 25H2', titleReported: true })).toBe('blocked');
    expect(featureUpdateGate(pin, { ...unknown, title: 'Windows 11, version 25H2', titleReported: true })).toBe('pass');
    expect(featureUpdateGate(pin, { ...unknown, title: 'Windows 11, version 26H2', titleReported: true })).toBe('blocked');
  });

  it('a reported feature category with a release title follows the policy', () => {
    const feature = { source: 'microsoft', category: 'feature', title: 'Windows 11, version 25H2', titleReported: true };
    expect(featureUpdateGate({ mode: 'block' }, feature)).toBe('blocked');
    expect(featureUpdateGate({ mode: 'allow' }, feature)).toBe('pass');
    expect(featureUpdateGate(pin, feature)).toBe('pass');
  });

  it('other sources are not governed by the feature-update policy', () => {
    expect(featureUpdateGate({ mode: 'block' }, { ...unknown, source: 'apple' })).toBe('pass');
    expect(featureUpdateGate({ mode: 'block' }, { ...unknown, source: 'third_party' })).toBe('pass');
  });
});
