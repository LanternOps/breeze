import { describe, expect, it } from 'vitest';
import { applyNavPinEdits, DEFAULT_NAV_PINS, savedNavPins } from './navPins';

describe('savedNavPins', () => {
  it('starts everyone with Scripts, Remote Access and Patches', () => {
    expect(DEFAULT_NAV_PINS).toEqual(['/scripts', '/remote', '/patches']);
    expect(savedNavPins(undefined)).toEqual(DEFAULT_NAV_PINS);
    expect(savedNavPins('nope')).toEqual(DEFAULT_NAV_PINS);
  });

  it('respects a saved empty list: the user unpinned everything', () => {
    expect(savedNavPins([])).toEqual([]);
  });

  it('keeps the saved order and every page, and drops repeated and malformed entries', () => {
    expect(savedNavPins(['/vulnerabilities', '/not-shown-here', '/scripts', '/scripts', 7, null])).toEqual([
      '/vulnerabilities', '/not-shown-here', '/scripts',
    ]);
  });

  it('reads a pin of Sites saved under its former address, once', () => {
    expect(savedNavPins(['/scripts', '/settings/sites', '/remote', '/sites'])).toEqual(['/scripts', '/sites', '/remote']);
  });
});

describe('applyNavPinEdits', () => {
  it('adds at the end and removes in place', () => {
    expect(applyNavPinEdits(['/a', '/b', '/c'], [{ href: '/d', pinned: true }, { href: '/b', pinned: false }])).toEqual(['/a', '/c', '/d']);
  });

  it('changes nothing when the list already has the edit', () => {
    expect(applyNavPinEdits(['/a'], [{ href: '/a', pinned: true }, { href: '/b', pinned: false }])).toEqual(['/a']);
  });
});
