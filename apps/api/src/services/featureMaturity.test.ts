import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FeatureHiddenError,
  assertFeatureVisible,
  featureMaturityGateKey,
  isFeatureVisible,
  previewedFeatureKeys,
} from './featureMaturity';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('isFeatureVisible', () => {
  it('keeps a hidden feature invisible by default', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    expect(isFeatureVisible('asset_circuits')).toBe(false);
    expect(previewedFeatureKeys()).toEqual([]);
    expect(featureMaturityGateKey()).toBe('');
  });

  it('shows a hidden feature listed in BREEZE_PREVIEW_FEATURES', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'asset_circuits');
    expect(isFeatureVisible('asset_circuits')).toBe(true);
    expect(isFeatureVisible('c2c_backup')).toBe(false);
  });

  it('always shows beta features', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    expect(isFeatureVisible('dr_plans')).toBe(true);
  });

  it('follows a changed env within one test (memo keyed on the raw value)', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    expect(isFeatureVisible('asset_circuits')).toBe(false);
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'asset_circuits, c2c_backup');
    expect(isFeatureVisible('asset_circuits')).toBe(true);
    expect(previewedFeatureKeys()).toEqual(['c2c_backup', 'asset_circuits']);
    expect(featureMaturityGateKey()).toBe('c2c_backup,asset_circuits');
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'nope');
    expect(isFeatureVisible('asset_circuits')).toBe(false);
  });

  it('ignores a key whose feature became generally available and keeps the others (#15033)', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'remote_multi_monitor,asset_circuits');
    expect(previewedFeatureKeys()).toEqual(['asset_circuits']);
    expect(featureMaturityGateKey()).toBe('asset_circuits');
  });

  it('treats an unset variable as nothing previewed', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', undefined as unknown as string);
    expect(isFeatureVisible('asset_circuits')).toBe(false);
  });
});

describe('assertFeatureVisible', () => {
  it('throws FeatureHiddenError naming the feature when hidden', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    let caught: unknown;
    try {
      assertFeatureVisible('asset_circuits');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(FeatureHiddenError);
    expect((caught as FeatureHiddenError).feature).toBe('asset_circuits');
    expect((caught as FeatureHiddenError).code).toBe('FEATURE_HIDDEN');
  });

  it('returns when visible', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'asset_circuits');
    expect(() => assertFeatureVisible('asset_circuits')).not.toThrow();
    expect(() => assertFeatureVisible('dr_plans')).not.toThrow();
  });
});
