import { describe, expect, it } from 'vitest';
import { deviceDisplayLabel } from '../deviceDisplayLabel';

describe('deviceDisplayLabel', () => {
  it('prefers the display name', () => {
    expect(deviceDisplayLabel('Front desk', 'pc-01')).toBe('Front desk');
  });

  it('falls back to the hostname when the display name is null, undefined, empty or blank', () => {
    expect(deviceDisplayLabel(null, 'pc-01')).toBe('pc-01');
    expect(deviceDisplayLabel(undefined, 'pc-01')).toBe('pc-01');
    expect(deviceDisplayLabel('', 'pc-01')).toBe('pc-01');
    expect(deviceDisplayLabel('   ', 'pc-01')).toBe('pc-01');
  });

  it('falls back to the given fallback, then to an empty string, when neither name is known', () => {
    expect(deviceDisplayLabel(null, null, 'dev-1')).toBe('dev-1');
    expect(deviceDisplayLabel(null, undefined)).toBe('');
  });
});
