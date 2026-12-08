import { afterEach, describe, expect, it, vi } from 'vitest';
import { isFeatureVisibleOnServer } from './featureMaturity.server';

describe('isFeatureVisibleOnServer', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('hides a hidden feature when BREEZE_PREVIEW_FEATURES is unset or empty (fail closed)', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', undefined);
    expect(isFeatureVisibleOnServer('c2c_backup')).toBe(false);
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    expect(isFeatureVisibleOnServer('device_compare')).toBe(false);
  });

  it('shows a hidden feature the server environment previews, parsed like the API parses it', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', ' Device_Compare ,c2c_backup');
    expect(isFeatureVisibleOnServer('c2c_backup')).toBe(true);
    expect(isFeatureVisibleOnServer('device_compare')).toBe(true);
  });

  it('keeps a hidden feature hidden when only other keys, wildcards or typos are listed', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'device_compare,*,all,c2c-backup');
    expect(isFeatureVisibleOnServer('c2c_backup')).toBe(false);
    expect(isFeatureVisibleOnServer('device_compare')).toBe(true);
  });

  it('reads the environment at call time', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'c2c_backup');
    expect(isFeatureVisibleOnServer('c2c_backup')).toBe(true);
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    expect(isFeatureVisibleOnServer('c2c_backup')).toBe(false);
  });

  it('never hides a Beta feature', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    expect(isFeatureVisibleOnServer('pam')).toBe(true);
  });

  it('ignores a PUBLIC_ copy of the variable', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    vi.stubEnv('PUBLIC_BREEZE_PREVIEW_FEATURES', 'c2c_backup');
    expect(isFeatureVisibleOnServer('c2c_backup')).toBe(false);
  });
});
