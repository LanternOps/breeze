import { afterEach, describe, expect, it, vi } from 'vitest';

// The shipped previewable list may not hold device_compare yet; the rule under test is how the
// page check treats whatever the list holds.
vi.mock('@breeze/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared')>();
  return {
    ...actual,
    PARTNER_PREVIEWABLE_FEATURE_KEYS: Object.freeze(['asset_circuits', 'device_compare'] as const),
  };
});

import { isFeatureVisibleForPage, isFeatureVisibleOnServer } from './featureMaturity.server';
import { PREVIEW_HINT_COOKIE } from './previewHintCookie';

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

describe('isFeatureVisibleForPage', () => {
  const cookies = (hint?: string) => ({
    get: (name: string) => (name === PREVIEW_HINT_COOKIE && hint !== undefined ? { value: hint } : undefined),
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('env lists the key → true; the hint lists a partner-previewable key → true; the hint lists a key that is not partner-previewable → false; neither → false', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'device_compare,c2c_backup');
    expect(isFeatureVisibleForPage('device_compare', cookies())).toBe(true);
    expect(isFeatureVisibleForPage('c2c_backup', cookies())).toBe(true);

    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    expect(isFeatureVisibleForPage('device_compare', cookies('device_compare'))).toBe(true);
    expect(isFeatureVisibleForPage('c2c_backup', cookies('c2c_backup'))).toBe(false);
    expect(isFeatureVisibleForPage('c2c_backup', cookies('c2c_backup.device_compare'))).toBe(false);
    expect(isFeatureVisibleForPage('device_compare', cookies())).toBe(false);
    expect(isFeatureVisibleForPage('device_compare', cookies('asset_circuits'))).toBe(false);
    expect(isFeatureVisibleForPage('device_compare', cookies('junk'))).toBe(false);
  });

  it('never hides a Beta feature', () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    expect(isFeatureVisibleForPage('pam', cookies())).toBe(true);
  });
});
