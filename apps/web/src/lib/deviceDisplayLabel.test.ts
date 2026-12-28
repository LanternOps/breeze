import { describe, expect, it } from 'vitest';
import { deviceDisplayLabel, deviceLabelWithHostname, deviceSecondaryHostname } from './deviceDisplayLabel';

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

describe('deviceLabelWithHostname', () => {
  it.each([
    ['Front desk', 'HOST-1', 'Front desk (HOST-1)'],
    ['HOST-1', 'HOST-1', 'HOST-1'],
    [null, 'HOST-1', 'HOST-1'],
    ['Front desk', null, 'Front desk'],
    [null, null, 'dev-1'],
  ])('%j and %j read %j', (displayName, hostname, expected) => {
    expect(deviceLabelWithHostname(displayName, hostname, 'dev-1')).toBe(expected);
  });
});
