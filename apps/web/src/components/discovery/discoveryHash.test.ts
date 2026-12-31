import { describe, expect, it } from 'vitest';
import { formatDiscoveryHash, parseDiscoveryHash, readDiscoveryFilters, writeDiscoveryFilters } from './discoveryHash';

const SITE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('discoveryHash — baselines on one site', () => {
  it('reads #baselines/site/<id> like assets and changes', () => {
    expect(parseDiscoveryHash(`#baselines/site/${SITE}`)).toEqual({ tab: 'baselines', siteId: SITE });
    expect(parseDiscoveryHash('#baselines')).toEqual({ tab: 'baselines', siteId: null });
  });

  it('keeps a malformed key so the resolver can say not found', () => {
    expect(parseDiscoveryHash('#baselines/site/nope')).toEqual({ tab: 'baselines', siteId: 'nope' });
  });

  it('writes the site back for the baselines tab and round-trips', () => {
    expect(formatDiscoveryHash({ tab: 'baselines', siteId: SITE })).toBe(`baselines/site/${SITE}`);
    expect(formatDiscoveryHash(parseDiscoveryHash(`baselines/site/${SITE}`))).toBe(`baselines/site/${SITE}`);
  });

  it('a tab that takes no site still drops it', () => {
    expect(formatDiscoveryHash({ tab: 'jobs', siteId: SITE })).toBe('jobs');
  });
});

describe('discoveryHash — the filters of a tab', () => {
  it('a filter behind the tab changes neither the tab nor the site', () => {
    expect(parseDiscoveryHash('#jobs&jobs.status=failed')).toEqual({ tab: 'jobs', siteId: null });
    expect(parseDiscoveryHash(`#changes/site/${SITE}&changes.type=new_device`)).toEqual({ tab: 'changes', siteId: SITE });
    expect(parseDiscoveryHash(`#profiles/site/${SITE}&profiles.profile=p-1`)).toEqual({ tab: 'profiles', siteId: SITE });
  });

  it('writes and reads back the filters, a subnet with its slash included', () => {
    const hash = formatDiscoveryHash({ tab: 'assets', siteId: SITE, filters: { subnet: '10.0.0.0/24', status: 'pending', type: undefined } });
    expect(hash).toBe(`assets/site/${SITE}&assets.subnet=10.0.0.0%2F24&assets.status=pending`);
    expect(readDiscoveryFilters(`#${hash}`, 'assets')).toEqual({ subnet: '10.0.0.0/24', status: 'pending' });
    expect(readDiscoveryFilters(`#${hash}`, 'jobs')).toEqual({});
  });

  it('changes one filter and keeps the site, the others and foreign keys', () => {
    const hash = `#changes/site/${SITE}&changes.type=new_device&x=1&changes.profile=p-1`;
    expect(writeDiscoveryFilters(hash, 'changes', { type: undefined }))
      .toBe(`changes/site/${SITE}&x=1&changes.profile=p-1`);
  });

  it('spells the tab out when the address names none', () => {
    expect(writeDiscoveryFilters('', 'assets', { status: 'pending' })).toBe('assets&assets.status=pending');
    expect(writeDiscoveryFilters('', 'assets', { status: undefined })).toBe('assets');
  });
});
