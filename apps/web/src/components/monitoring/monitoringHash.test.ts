import { describe, expect, it } from 'vitest';
import { monitoringWithoutSite, parseMonitoringHash, parseMonitoringSite, writeMonitoringHash } from './monitoringHash';

const SITE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('parseMonitoringHash', () => {
  it.each([
    ['', 'assets', false],
    ['assets', 'assets', false],
    ['#results', 'results', false],
    ['templates', 'templates', false],
    ['checks', 'results', false],
    ['add-network-asset', 'assets', true],
    ['nonsense', 'assets', false],
    [`assets&site=${SITE}`, 'assets', false],
    [`results&site=${SITE}`, 'results', false],
    [`checks&site=${SITE}`, 'results', false],
    [`templates&site=${SITE}`, 'templates', false],
    [`add-network-asset&site=${SITE}`, 'assets', true],
    [`site=${SITE}`, 'assets', false],
  ])('%s is the %s tab, add dialog %s', (hash, tab, addingAsset) => {
    expect(parseMonitoringHash(hash)).toEqual({ tab, addingAsset });
  });
});

describe('parseMonitoringSite', () => {
  it('returns the site under every view, and null without one', () => {
    for (const view of ['assets', 'results', 'checks', 'templates', 'add-network-asset']) {
      expect(parseMonitoringSite(`${view}&site=${SITE}`), view).toBe(SITE);
      expect(parseMonitoringSite(view), view).toBeNull();
    }
    expect(parseMonitoringSite('')).toBeNull();
  });

  it('keeps a malformed key as written, so the resolver can say it was not found', () => {
    expect(parseMonitoringSite('assets&site=not-a-site')).toBe('not-a-site');
  });
});

describe('writeMonitoringHash', () => {
  it('changes the view and keeps the site and keys it does not own', () => {
    expect(writeMonitoringHash(`#assets&site=${SITE}&x=1`, { view: 'templates' })).toBe(`#templates&site=${SITE}&x=1`);
    expect(writeMonitoringHash(`#checks&site=${SITE}`, { view: 'add-network-asset' })).toBe(`#add-network-asset&site=${SITE}`);
    expect(writeMonitoringHash(`#site=${SITE}`, { view: 'results' })).toBe(`#results&site=${SITE}`);
    expect(writeMonitoringHash('', { view: 'templates' })).toBe('#templates');
    expect(writeMonitoringHash('#nonsense', { view: 'results' })).toBe('#results');
  });

  it('sets and removes the site', () => {
    expect(writeMonitoringHash('', { view: 'assets', siteId: SITE })).toBe(`#assets&site=${SITE}`);
    expect(writeMonitoringHash(`#results&site=${SITE}`, { siteId: null })).toBe('#results');
    expect(monitoringWithoutSite(`results&site=${SITE}&x=1`)).toBe('results&x=1');
  });
});
