import { afterEach, describe, expect, it, vi } from 'vitest';

import { openPatternDetectionSamples, sealPatternDetectionSamples } from './logCorrelationSampleSeal';

const FINGERPRINT = 'a'.repeat(64);

function detection() {
  return {
    orgId: 'org-1',
    pattern: 'disk failure',
    firstSeen: '2026-03-31T11:55:00.000Z',
    lastSeen: '2026-03-31T11:59:00.000Z',
    occurrences: 4,
    affectedDevices: [
      { deviceId: 'device-a', hostname: 'host-a', count: 3 },
      { deviceId: 'device-b', hostname: 'host-b', count: 1 },
    ],
    sampleLogs: [
      { id: 'log-1', deviceId: 'device-a', timestamp: '2026-03-31T11:59:00.000Z', level: 'error', source: 'disk', message: 'payroll-share disk failure on volume D' },
      { id: 'log-2', deviceId: 'device-b', timestamp: '2026-03-31T11:58:00.000Z', level: 'error', source: 'disk', message: 'second sample line text' },
    ],
    timeWindowSeconds: 300,
    minDevices: 2,
    minOccurrences: 3,
  };
}

describe('pattern detection sample sealing', () => {
  it('keeps no sample line in the sealed form, and keeps the summary readable', () => {
    const sealed = sealPatternDetectionSamples(detection(), FINGERPRINT);
    const text = JSON.stringify(sealed);

    expect(text).not.toContain('payroll-share disk failure on volume D');
    expect(text).not.toContain('second sample line text');
    expect(text).not.toContain('log-1');
    expect(sealed).not.toHaveProperty('sampleLogs');
    expect(sealed).toMatchObject({
      occurrences: 4,
      affectedDevices: detection().affectedDevices,
      sealedSampleLogs: expect.any(String),
    });
  });

  it('opens the sealed form back to the original result for the same authority', () => {
    const sealed = sealPatternDetectionSamples(detection(), FINGERPRINT);
    expect(openPatternDetectionSamples(sealed, FINGERPRINT)).toEqual(detection());
  });

  it('a different authority cannot open the samples', () => {
    const sealed = sealPatternDetectionSamples(detection(), FINGERPRINT);
    const opened = openPatternDetectionSamples(sealed, 'b'.repeat(64)) as { sampleLogs: unknown[] };
    expect(opened.sampleLogs).toEqual([]);
    expect(opened).not.toHaveProperty('sealedSampleLogs');
  });

  it('an edited sealed value opens to no samples', () => {
    const sealed = sealPatternDetectionSamples(detection(), FINGERPRINT) as { sealedSampleLogs: string };
    const parts = sealed.sealedSampleLogs.split('.');
    const ciphertext = parts[parts.length - 1]!;
    parts[parts.length - 1] = (ciphertext[0] === 'A' ? 'B' : 'A') + ciphertext.slice(1);
    const opened = openPatternDetectionSamples({ ...sealed, sealedSampleLogs: parts.join('.') }, FINGERPRINT) as { sampleLogs: unknown[] };
    expect(opened.sampleLogs).toEqual([]);
  });

  it('passes a null detection through both ways', () => {
    expect(sealPatternDetectionSamples(null, FINGERPRINT)).toBeNull();
    expect(openPatternDetectionSamples(null, FINGERPRINT)).toBeNull();
  });

  it('reads a result stored before sealing unchanged', () => {
    expect(openPatternDetectionSamples(detection(), FINGERPRINT)).toEqual(detection());
  });
});

/**
 * Intent after the encryption key changes: samples sealed under the previous
 * key open while that key is still in the keyring, and open to no sample
 * lines (summary kept, nothing thrown) once it is gone.
 */
describe('pattern detection samples after the encryption key changes', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function useKeys(activeKeyId: string, keyring: Record<string, string>) {
    vi.stubEnv('APP_ENCRYPTION_KEY_ID', activeKeyId);
    vi.stubEnv('APP_ENCRYPTION_KEYRING', JSON.stringify(keyring));
  }

  it('opens samples sealed under the previous key while the keyring still holds it', () => {
    useKeys('key-a', { 'key-a': 'material-a', 'key-b': 'material-b' });
    const sealed = sealPatternDetectionSamples(detection(), FINGERPRINT);

    useKeys('key-b', { 'key-a': 'material-a', 'key-b': 'material-b' });
    expect(openPatternDetectionSamples(sealed, FINGERPRINT)).toEqual(detection());
  });

  it('opens to no sample lines, keeping the summary, once the previous key is gone', () => {
    useKeys('key-a', { 'key-a': 'material-a', 'key-b': 'material-b' });
    const sealed = sealPatternDetectionSamples(detection(), FINGERPRINT);

    useKeys('key-b', { 'key-b': 'material-b' });
    let opened: unknown;
    expect(() => { opened = openPatternDetectionSamples(sealed, FINGERPRINT); }).not.toThrow();
    const { sampleLogs: _samples, ...summary } = detection();
    expect(opened).toEqual({ ...summary, sampleLogs: [] });
  });

  it('opens samples sealed under a key whose id contains a dot', () => {
    useKeys('2026.12-a', { '2026.12-a': 'material-a' });
    const sealed = sealPatternDetectionSamples(detection(), FINGERPRINT);
    expect(openPatternDetectionSamples(sealed, FINGERPRINT)).toEqual(detection());
  });

  it('samples sealed under one key do not open under a different key with the same id', () => {
    useKeys('key-a', { 'key-a': 'material-a' });
    const sealed = sealPatternDetectionSamples(detection(), FINGERPRINT);

    useKeys('key-a', { 'key-a': 'material-replaced' });
    expect((openPatternDetectionSamples(sealed, FINGERPRINT) as { sampleLogs: unknown[] }).sampleLogs).toEqual([]);
  });
});
