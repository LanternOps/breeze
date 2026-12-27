import { describe, expect, it } from 'vitest';
import { DEFAULT_NAV_PINS, MAX_NAV_PINS, resolveNavPins, toggleNavPin } from './navPins';

const known = new Set(['/scripts', '/remote', '/patches', '/vulnerabilities', '/billing/quotes']);

describe('resolveNavPins', () => {
  it('starts everyone with Scripts, Remote Access and Patches', () => {
    expect(DEFAULT_NAV_PINS).toEqual(['/scripts', '/remote', '/patches']);
    expect(resolveNavPins(undefined, known)).toEqual(DEFAULT_NAV_PINS);
  });

  it('respects a saved empty list: the user unpinned everything', () => {
    expect(resolveNavPins([], known)).toEqual([]);
  });

  it('keeps the saved order and drops unknown, repeated and malformed entries', () => {
    expect(resolveNavPins(['/vulnerabilities', '/gone', '/scripts', '/scripts', 7, null], known)).toEqual([
      '/vulnerabilities',
      '/scripts',
    ]);
  });

  it('falls back to the defaults when the saved value is not a list', () => {
    expect(resolveNavPins('nope', known)).toEqual(DEFAULT_NAV_PINS);
  });
});

describe('toggleNavPin', () => {
  it('adds at the end and removes in place', () => {
    expect(toggleNavPin(['/scripts'], '/remote')).toEqual(['/scripts', '/remote']);
    expect(toggleNavPin(['/scripts', '/remote'], '/scripts')).toEqual(['/remote']);
  });

  it('refuses a pin over the limit but still lets the user unpin', () => {
    const full = Array.from({ length: MAX_NAV_PINS }, (_, i) => `/p${i}`);
    expect(toggleNavPin(full, '/one-more')).toEqual(full);
    expect(toggleNavPin(full, '/p0')).toHaveLength(MAX_NAV_PINS - 1);
  });
});
