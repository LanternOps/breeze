import { describe, expect, it } from 'vitest';
import { parsePrintersHash, parsePrintersSite, printersWithoutSite, writePrintersHash } from './printersHash';

const SITE = '7f0c5d0e-3a1b-4c2d-9e8f-1a2b3c4d5e6f';

describe('printersHash', () => {
  it('round-trips tab, filters and period', () => {
    const hash = writePrintersHash('', { tab: 'supplies', filters: { state: 'attention', siteId: SITE, query: 'hp' } });
    expect(parsePrintersHash(hash)).toMatchObject({ tab: 'supplies', filters: { state: 'attention', siteId: SITE, query: 'hp' } });
  });

  it('round-trips the usage tab with a custom period', () => {
    const hash = writePrintersHash('', { tab: 'usage', period: 'custom', from: '2026-11-01', to: '2026-11-30' });
    expect(hash).toBe('#usage&period=custom&from=2026-11-01&to=2026-11-30');
    expect(parsePrintersHash(hash)).toMatchObject({ tab: 'usage', period: 'custom', from: '2026-11-01', to: '2026-11-30' });
  });

  it('falls back to defaults for an unknown hash', () => {
    expect(parsePrintersHash('#nonsense&state=wat')).toMatchObject({ tab: 'supplies', filters: { state: 'all', siteId: null, query: '' }, period: 'last30' });
  });

  it('parses the documented grammar', () => {
    expect(parsePrintersHash(`#supplies&state=attention&site=${SITE}&q=hp`)).toEqual({
      tab: 'supplies',
      filters: { state: 'attention', siteId: SITE, query: 'hp' },
      period: 'last30',
      from: null,
      to: null,
      sort: null,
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

  it('changes the tab and keeps the filters', () => {
    const start = writePrintersHash('', { tab: 'supplies', filters: { state: 'attention', siteId: null, query: '' } });
    const next = writePrintersHash(start, { tab: 'usage' });
    expect(parsePrintersHash(next)).toMatchObject({ tab: 'usage', filters: { state: 'attention' } });
  });

  it('removes default values from the hash', () => {
    const start = '#supplies&state=attention&q=hp';
    const next = writePrintersHash(start, { filters: { state: 'all', siteId: null, query: '' } });
    expect(next).toBe('#supplies');
  });

  it('round-trips a query with spaces and an ampersand', () => {
    const hash = writePrintersHash('', { filters: { state: 'all', siteId: null, query: 'front & back' } });
    expect(parsePrintersHash(hash).filters.query).toBe('front & back');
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
