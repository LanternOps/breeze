import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PATCH_ADVISORY_FEED_PUBLIC_KEYS,
  DEFAULT_PATCH_ADVISORY_FEED_URL,
  __resetPatchAdvisoryFeedWarningsForTests,
  patchAdvisoryFeedEnabled,
  readPatchAdvisoryFeedConfig,
} from './feedConfig';

describe('patch advisory feed config (#14137)', () => {
  afterEach(() => {
    __resetPatchAdvisoryFeedWarningsForTests();
    vi.restoreAllMocks();
  });

  it('ships with no default URL and no default key, so it is not configured', () => {
    expect(DEFAULT_PATCH_ADVISORY_FEED_URL).toBe('');
    expect(DEFAULT_PATCH_ADVISORY_FEED_PUBLIC_KEYS).toEqual([]);
    expect(readPatchAdvisoryFeedConfig({})).toEqual({ enabled: true, url: '', publicKeys: [], configured: false });
  });

  it('is configured only with both a URL and a feed key', () => {
    expect(readPatchAdvisoryFeedConfig({ PATCH_ADVISORY_FEED_URL: 'https://f.example.com/x' }).configured).toBe(false);
    expect(readPatchAdvisoryFeedConfig({ PATCH_ADVISORY_FEED_PUBLIC_KEYS: 'k1' }).configured).toBe(false);
    expect(readPatchAdvisoryFeedConfig({
      PATCH_ADVISORY_FEED_URL: ' https://f.example.com/x ',
      PATCH_ADVISORY_FEED_PUBLIC_KEYS: 'k1, k2,',
    })).toEqual({ enabled: true, url: 'https://f.example.com/x', publicKeys: ['k1', 'k2'], configured: true });
  });

  it('never reads the release-signing key variables', () => {
    const config = readPatchAdvisoryFeedConfig({
      PATCH_ADVISORY_FEED_URL: 'https://f.example.com/x',
      RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: 'release-key',
      BREEZE_RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: 'release-key-2',
    });
    expect(config.publicKeys).toEqual([]);
    expect(config.configured).toBe(false);
  });

  it.each([
    [undefined, true], ['', true], ['true', true], ['1', true], ['YES', true], ['on', true],
    ['false', false], ['0', false], ['off', false], ['no', false],
  ])('PATCH_ADVISORY_FEED_ENABLED=%j is %s', (value, expected) => {
    expect(patchAdvisoryFeedEnabled(value === undefined ? {} : { PATCH_ADVISORY_FEED_ENABLED: value })).toBe(expected);
  });

  it('treats an unrecognised value as off and warns once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(patchAdvisoryFeedEnabled({ PATCH_ADVISORY_FEED_ENABLED: 'maybe' })).toBe(false);
    expect(patchAdvisoryFeedEnabled({ PATCH_ADVISORY_FEED_ENABLED: 'maybe' })).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
