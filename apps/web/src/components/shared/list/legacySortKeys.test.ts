import { describe, expect, it } from 'vitest';
import { translateLegacySort } from './legacySortKeys';

const legacySortKeys = { host: 'name', type: 'type', 'last seen': 'lastSeen' };

describe('translateLegacySort', () => {
  it.each([
    ['#sort=-host', '#sort=name.desc'],
    ['#sort=host', '#sort=name.asc'],
    ['#sort=-type', '#sort=type.desc'],
    ['#sort=-last%20seen', '#sort=lastSeen.desc'],
    ['sort=host', '#sort=name.asc'],
  ])('%s becomes %s', (hash, next) => {
    expect(translateLegacySort(hash, { legacySortKeys })).toBe(next);
  });

  it('keeps the first segment and every other key', () => {
    const hash = '#assets/site/s-1&assets.sort=-host&sort=host&assets.q=a%2Cb&flag';
    expect(translateLegacySort(hash, { hashPrefix: 'assets', legacySortKeys })).toBe(
      '#assets/site/s-1&sort=host&assets.q=a%2Cb&flag&assets.sort=name.desc',
    );
  });

  it.each(['', '#', '#sort=name.desc', '#sort=host.asc', '#sort=-gone', '#sort=', '#sort=-', '#sort', '#sort=--host', '#sort=toString', '#other=host', '#sort=host,type'])(
    'leaves %j as it is',
    (hash) => {
      expect(translateLegacySort(hash, { legacySortKeys })).toBe(hash);
    },
  );

  it('changes nothing without a map', () => {
    expect(translateLegacySort('#sort=-host', {})).toBe('#sort=-host');
    expect(translateLegacySort('#sort=-host')).toBe('#sort=-host');
  });
});
