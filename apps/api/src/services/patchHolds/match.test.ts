import { describe, expect, it } from 'vitest';
import { findHeld, heldForDevice, longestHold, type HeldVersion, type HeldVersionIndex } from './match';

const zoom = { provider: 'winget' as const, packageId: 'Zoom.Zoom' };

function hold(version: string, expiresAt: Date | null, origin: HeldVersion['origin'] = 'partner_manual'): HeldVersion {
  return { provider: 'winget', packageId: 'Zoom.Zoom', version, origin, reasonCode: 'manual', expiresAt };
}

function index(...holds: HeldVersion[]): HeldVersionIndex {
  return new Map([['winget:zoom.zoom', holds]]);
}

describe('findHeld', () => {
  it('matches exactly after trimming, case-insensitively, under any package-id case', () => {
    const idx = index(hold('6.4.1-Beta', null));
    expect(findHeld(idx, zoom, ' 6.4.1-beta ')).not.toBeNull();
    expect(findHeld(idx, { provider: 'winget', packageId: 'ZOOM.zoom' }, '6.4.1-BETA')).not.toBeNull();
    expect(findHeld(idx, zoom, '6.4.1')).toBeNull();
    expect(findHeld(idx, zoom, '')).toBeNull();
    expect(findHeld(idx, zoom, null)).toBeNull();
    expect(findHeld(idx, { provider: 'winget', packageId: 'Other.Pkg' }, '6.4.1-Beta')).toBeNull();
  });
});

describe('longestHold', () => {
  it('prefers a hold with no expiry, else the latest expiry', () => {
    const a = hold('1', new Date('2027-01-01'));
    const b = hold('2', new Date('2027-02-01'));
    const c = hold('3', null);
    expect(longestHold([a, b])).toBe(b);
    expect(longestHold([a, c, b])).toBe(c);
    expect(longestHold([])).toBeNull();
  });
});

describe('heldForDevice', () => {
  it('judges a known version exactly', () => {
    const idx = index(hold('6.4.1', null));
    expect(heldForDevice(idx, zoom, '6.4.1')?.version).toBe('6.4.1');
    expect(heldForDevice(idx, zoom, '6.4.2')).toBeNull();
  });

  it('holds an unknown version when the package has any held version', () => {
    const idx = index(hold('6.4.1', new Date('2027-01-01')), hold('6.4.2', new Date('2027-03-01')));
    expect(heldForDevice(idx, zoom, null)?.version).toBe('6.4.2');
    expect(heldForDevice(idx, zoom, '  ')?.version).toBe('6.4.2');
    expect(heldForDevice(new Map(), zoom, null)).toBeNull();
  });
});
