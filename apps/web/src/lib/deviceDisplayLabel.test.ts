import { describe, expect, it } from 'vitest';
import { deviceDisplayLabel, deviceSecondaryHostname } from './deviceDisplayLabel';

describe('deviceSecondaryHostname', () => {
  it('is the hostname when the name shown is something else', () => {
    expect(deviceSecondaryHostname('Front desk', 'HOST-1')).toBe('HOST-1');
  });

  it.each([null, undefined, '', '  ', 'HOST-1', ' HOST-1 '])('is null for %j beside HOST-1', (hostname) => {
    expect(deviceSecondaryHostname('HOST-1', hostname)).toBeNull();
  });

  it('is null when the label itself fell back to the hostname', () => {
    expect(deviceSecondaryHostname(deviceDisplayLabel('  ', 'HOST-1'), 'HOST-1')).toBeNull();
  });
});
