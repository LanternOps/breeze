import { describe, expect, it } from 'vitest';

import {
  deviceReadFailure,
  formatCountLabel,
  formatDetailValue,
  formatIpValue,
  formatOsVersionValue,
  formatReadValue,
  mergeDevice,
} from './deviceDetailFields';

// #5140: Device Details v1 fields (decision #5117-2) — pure formatting rules
// so DeviceDetailScreen's render logic stays a straight prop-to-JSX mapping.
// "Empty values render '—', never blank" per the decision doc.

describe('formatDetailValue', () => {
  it('returns the value unchanged when present', () => {
    expect(formatDetailValue('jdoe')).toBe('jdoe');
  });

  it('returns an em dash for null', () => {
    expect(formatDetailValue(null)).toBe('—');
  });

  it('returns an em dash for undefined', () => {
    expect(formatDetailValue(undefined)).toBe('—');
  });

  it('returns an em dash for an empty/whitespace string', () => {
    expect(formatDetailValue('   ')).toBe('—');
  });
});

describe('formatIpValue', () => {
  it('shows just the LAN IP when there is no public IP', () => {
    expect(formatIpValue('10.0.0.5', null)).toBe('10.0.0.5');
  });

  it('puts the public IP on a second line when present', () => {
    expect(formatIpValue('10.0.0.5', '203.0.113.9')).toBe('10.0.0.5\n203.0.113.9');
  });

  it('em-dashes the LAN line when absent, but still appends a present public IP', () => {
    expect(formatIpValue(null, '203.0.113.9')).toBe('—\n203.0.113.9');
  });

  it('em-dashes when neither is present', () => {
    expect(formatIpValue(null, null)).toBe('—');
  });
});

describe('formatOsVersionValue', () => {
  it('appends the version next to the OS label when present', () => {
    expect(formatOsVersionValue('Linux', '22.04')).toBe('Linux · 22.04');
  });

  it('falls back to the bare OS label when no version is known', () => {
    expect(formatOsVersionValue('Linux', null)).toBe('Linux');
  });

  it('falls back to the bare OS label for a blank version string', () => {
    expect(formatOsVersionValue('Linux', '  ')).toBe('Linux');
  });
});

describe('formatCountLabel', () => {
  it('renders a real zero as a zero, not an em dash', () => {
    expect(formatCountLabel('Open alerts', 0)).toBe('Open alerts · 0');
  });

  it('renders a positive count', () => {
    expect(formatCountLabel('Open tickets', 4)).toBe('Open tickets · 4');
  });

  it('has no text for a count that is not known: a dash there reads as none', () => {
    expect(formatCountLabel('Open alerts', undefined)).toBeNull();
    expect(formatCountLabel('Open tickets', null)).toBeNull();
  });
});

describe('formatReadValue', () => {
  it('shows a known value at once', () => {
    expect(formatReadValue('192.0.2.5', true, 'reading')).toBe('192.0.2.5');
  });

  it('calls a missing value none only once the device was read', () => {
    expect(formatReadValue('—', false, 'reading')).toBe('Loading…');
    expect(formatReadValue('—', false, 'failed')).toBe('Unavailable');
    expect(formatReadValue('—', false, 'read')).toBe('—');
  });
});

describe('deviceReadFailure', () => {
  it('tells a device that is gone from a read that failed', () => {
    expect(deviceReadFailure(null)).toBeNull();
    expect(deviceReadFailure({ statusCode: 404 })).toMatchObject({ gone: true });
    expect(deviceReadFailure({ statusCode: 403 })).toMatchObject({ gone: true });
    expect(deviceReadFailure(new Error('GET /x 500'))).toEqual({
      gone: false,
      text: 'Could not refresh this device. What you see may be out of date.',
    });
  });
});

describe('mergeDevice', () => {
  const known = { id: 'd1', name: 'PC-1', status: 'online', lanIp: '192.0.2.5', openAlertCount: 3, createdAt: '', updatedAt: '' } as const;

  it('replaces only what the answer carries', () => {
    expect(mergeDevice(known, { status: 'offline', lanIp: undefined, openAlertCount: undefined, lastUser: 'kim' })).toEqual({
      ...known, status: 'offline', lastUser: 'kim',
    });
    expect(mergeDevice(known, null)).toBe(known);
  });

  it('takes a real zero', () => {
    expect(mergeDevice(known, { openAlertCount: 0 }).openAlertCount).toBe(0);
  });
});
