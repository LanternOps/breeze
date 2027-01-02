import { describe, expect, it } from 'vitest';
import { parsePrintersHash, parsePrintersSite, printersWithoutSite, writePrintersHash } from './printersHash';

const SITE = '7f0c5d0e-3a1b-4c2d-9e8f-1a2b3c4d5e6f';

describe('printersHash', () => {
  it('round-trips the tab and the site', () => {
    const hash = writePrintersHash('', { tab: 'supplies', filters: { siteId: SITE } });
    expect(hash).toBe(`#supplies&site=${SITE}`);
    expect(parsePrintersHash(hash)).toMatchObject({ tab: 'supplies', filters: { siteId: SITE } });
  });

  it('leaves the filter and the search to the filter bar', () => {
    const hash = '#supplies&filters=abc&q=front%20%26%20back&state=attention';
    expect(parsePrintersHash(hash)).toEqual(parsePrintersHash('#supplies'));
    expect(writePrintersHash(hash, { tab: 'usage', period: 'last90', filters: { siteId: null } })).toBe('#usage&filters=abc&q=front%20%26%20back&state=attention&period=last90');
  });

  it('round-trips the usage tab with a custom period', () => {
    const hash = writePrintersHash('', { tab: 'usage', period: 'custom', from: '2026-11-01', to: '2026-11-30' });
    expect(hash).toBe('#usage&period=custom&from=2026-11-01&to=2026-11-30');
    expect(parsePrintersHash(hash)).toMatchObject({ tab: 'usage', period: 'custom', from: '2026-11-01', to: '2026-11-30' });
  });

  it('falls back to defaults for an unknown hash', () => {
    expect(parsePrintersHash('#nonsense&state=wat')).toMatchObject({ tab: 'supplies', filters: { siteId: null }, period: 'last30' });
  });

  it('parses the documented grammar', () => {
    expect(parsePrintersHash(`#supplies&site=${SITE}&sort=-pages&page=2`)).toEqual({
      tab: 'supplies',
      filters: { siteId: SITE },
      period: 'last30',
      from: null,
      to: null,
    });
  });

  it('drops malformed dates and an unknown period', () => {
    expect(parsePrintersHash('#usage&period=forever&from=yesterday&to=2026-13-99x')).toMatchObject({
      tab: 'usage', period: 'last30', from: null, to: null,
    });
  });

  it('drops dates that match the shape but do not exist', () => {
    expect(parsePrintersHash('#usage&period=custom&from=2026-02-31&to=2026-04-31')).toMatchObject({
      period: 'custom', from: null, to: null,
    });
    expect(parsePrintersHash('#usage&from=2026-00-10&to=2026-11-00')).toMatchObject({ from: null, to: null });
  });

  it('keeps real edge dates, including a leap day', () => {
    expect(parsePrintersHash('#usage&from=2028-02-29&to=2026-12-31')).toMatchObject({ from: '2028-02-29', to: '2026-12-31' });
    expect(parsePrintersHash('#usage&from=2026-02-29')).toMatchObject({ from: null });
  });

  it('ignores a site that is not a uuid', () => {
    expect(parsePrintersHash('#supplies&site=not-a-uuid').filters.siteId).toBeNull();
    expect(parsePrintersHash('#supplies&site=../../etc').filters.siteId).toBeNull();
    expect(parsePrintersHash(`#supplies&site=${SITE.toUpperCase()}`).filters.siteId).toBe(SITE.toUpperCase());
  });

  it('removes default values from the hash', () => {
    expect(writePrintersHash(`#usage&period=last90&site=${SITE}`, { period: 'last30', filters: { siteId: null } })).toBe('#usage');
  });

  it('leaves the order and the page to the list, but another site is another page 1', () => {
    const hash = '#supplies&sort=pages.desc&page=3&size=50';
    expect(writePrintersHash(hash, { tab: 'usage', period: 'last90' })).toBe('#usage&sort=pages.desc&page=3&size=50&period=last90');
    expect(writePrintersHash(hash, { filters: { siteId: SITE } })).toBe(`#supplies&sort=pages.desc&size=50&site=${SITE}`);
    expect(printersWithoutSite(`${hash}&site=${SITE}`)).toBe('supplies&sort=pages.desc&size=50');
  });

  it('reads the site key as spelled, so a malformed key reaches the resolver', () => {
    expect(parsePrintersSite(`#supplies&site=${SITE}`)).toBe(SITE);
    expect(parsePrintersSite('#supplies&site=not-a-uuid')).toBe('not-a-uuid');
    expect(parsePrintersSite('#supplies&state=low')).toBeNull();
    expect(parsePrintersSite('supplies')).toBeNull();
  });

  it('removes only the site', () => {
    expect(printersWithoutSite(`#usage&site=${SITE}&period=last90`)).toBe('usage&period=last90');
    expect(printersWithoutSite(`supplies&site=${SITE}`)).toBe('supplies');
  });
});
