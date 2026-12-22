import { describe, expect, it } from 'vitest';
import { formatDiscoveryHash, parseDiscoveryHash } from './discoveryHash';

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
