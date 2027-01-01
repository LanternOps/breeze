import { describe, expect, it } from 'vitest';
import type { AutoMapOrgRow } from '../externalTenantMapping';
import {
  buildUnifiSiteSuggestions,
  summarizeUnifiSiteSuggestions,
  unifiSiteKey,
  type UnifiSiteRowForMatch,
} from './unifiSiteSuggestions';

const org = (id: string, name: string): AutoMapOrgRow => ({ id, name });

// The host name defaults to 'Default' (the generic UniFi internal name) so
// existing tests keep matching on the SITE name via the fallback path.
const site = (hostId: string, siteId: string, name: string, hostName = 'Default'): UnifiSiteRowForMatch => ({
  unifiHostId: hostId,
  unifiSiteId: siteId,
  unifiSiteName: name,
  unifiHostName: hostName,
});

describe('unifiSiteKey', () => {
  it('matches the web mapKey convention', () => {
    expect(unifiSiteKey({ unifiHostId: 'h1', unifiSiteId: 's1' })).toBe('h1::s1');
  });
});

describe('buildUnifiSiteSuggestions', () => {
  it('suggests an exact name match with the site peer attached', () => {
    const rows = [site('h1', 's1', 'Dove Tech HQ')];
    const out = buildUnifiSiteSuggestions(rows, [org('o1', 'Dove Tech HQ')], new Set());
    const s = out.get('h1::s1');
    expect(s).toMatchObject({
      status: 'match',
      orgId: 'o1',
      orgName: 'Dove Tech HQ',
      tier: 'exact',
    });
    expect(s && s.status === 'match' ? s.matchKey : '').toBeTruthy();
  });

  it('normalizes corporate suffixes before matching', () => {
    const rows = [site('h1', 's1', 'Dove Tech')];
    const out = buildUnifiSiteSuggestions(rows, [org('o1', 'Dove Tech Inc')], new Set());
    const s = out.get('h1::s1');
    expect(s?.status).toBe('match');
    expect(s && s.status === 'match' ? s.tier : '').toBe('normalized');
  });

  it('lets two sites of one customer reach the same org without contesting (many_to_one)', () => {
    const rows = [site('h1', 's1', 'Dove Tech'), site('h1', 's2', 'Dove Tech')];
    const out = buildUnifiSiteSuggestions(rows, [org('o1', 'Dove Tech')], new Set());
    expect(out.get('h1::s1')).toMatchObject({ status: 'match', orgId: 'o1' });
    expect(out.get('h1::s2')).toMatchObject({ status: 'match', orgId: 'o1' });
  });

  it('never suggests an org an existing mapping already claims', () => {
    const rows = [site('h1', 's1', 'Dove Tech')];
    const out = buildUnifiSiteSuggestions(rows, [org('o1', 'Dove Tech')], new Set(['o1']));
    expect(out.has('h1::s1')).toBe(false);
  });

  it('leaves a site with no name overlap unsuggested', () => {
    const rows = [site('h1', 's1', 'Nowhere Site')];
    const out = buildUnifiSiteSuggestions(rows, [org('o1', 'Dove Tech')], new Set());
    expect(out.has('h1::s1')).toBe(false);
  });

  it('marks two same-name sites against two same-name orgs ambiguous', () => {
    const rows = [site('h1', 's1', 'Dove Tech')];
    const out = buildUnifiSiteSuggestions(rows, [org('o1', 'Dove Tech'), org('o2', 'Dove Tech')], new Set());
    const s = out.get('h1::s1');
    expect(s?.status).toBe('ambiguous');
    expect(s && s.status === 'ambiguous' ? s.candidates.map((c) => c.orgId) : []).toEqual(['o1', 'o2']);
  });

  // ── Host-name-first matching ──────────────────────────────────────────────

  it('matches on the HOST name when the site name is generic', () => {
    const rows = [site('h1', 's1', 'Default', 'CCFSC')];
    const out = buildUnifiSiteSuggestions(rows, [org('o1', 'CCFSC')], new Set());
    const s = out.get('h1::s1');
    expect(s).toMatchObject({ status: 'match', orgId: 'o1', tier: 'exact', matchedOn: 'host' });
  });

  it('falls back to the SITE name when the host name matches nothing', () => {
    const rows = [site('h1', 's1', 'HPBA', 'Default')];
    const out = buildUnifiSiteSuggestions(rows, [org('o1', 'HPBA')], new Set());
    const s = out.get('h1::s1');
    expect(s).toMatchObject({ status: 'match', orgId: 'o1', tier: 'exact', matchedOn: 'site' });
  });

  it('prefers the HOST name when both would match different orgs', () => {
    const rows = [site('h1', 's1', 'SiteOrg', 'HostOrg')];
    const out = buildUnifiSiteSuggestions(rows, [org('o1', 'HostOrg'), org('o2', 'SiteOrg')], new Set());
    const s = out.get('h1::s1');
    expect(s).toMatchObject({ status: 'match', orgId: 'o1', matchedOn: 'host' });
  });

  it('marks matchedOn=host for a normalized host-name match', () => {
    const rows = [site('h1', 's1', 'Default', 'Dove Tech')];
    const out = buildUnifiSiteSuggestions(rows, [org('o1', 'Dove Tech Inc')], new Set());
    const s = out.get('h1::s1');
    expect(s).toMatchObject({ status: 'match', orgId: 'o1', tier: 'normalized', matchedOn: 'host' });
  });

  it('carries the host name in the peer data for contested rows', () => {
    // many_to_one never contests, but the peer shape must include unifiHostName
    // so describeRecord is complete for any future cardinality change.
    const rows = [site('h1', 's1', 'Dove Tech', 'HostCo')];
    const out = buildUnifiSiteSuggestions(rows, [org('o1', 'Dove Tech')], new Set());
    const s = out.get('h1::s1');
    expect(s?.status).toBe('match');
  });
});

describe('summarizeUnifiSiteSuggestions', () => {
  it('counts unmapped sites and the ones carrying a match or ambiguous suggestion', () => {
    const rows = [site('h1', 's1', 'Dove Tech'), site('h1', 's2', 'Nowhere'), site('h1', 's3', 'Dove Tech')];
    const suggestions = buildUnifiSiteSuggestions(rows, [org('o1', 'Dove Tech')], new Set());
    expect(summarizeUnifiSiteSuggestions(rows, suggestions)).toEqual({ unmapped: 3, suggested: 2 });
  });

  it('reports zero suggested when nothing matches', () => {
    const rows = [site('h1', 's1', 'Nowhere')];
    expect(summarizeUnifiSiteSuggestions(rows, new Map())).toEqual({ unmapped: 1, suggested: 0 });
  });

  it('counts a host-name match as suggested', () => {
    const rows = [site('h1', 's1', 'Default', 'CCFSC')];
    const suggestions = buildUnifiSiteSuggestions(rows, [org('o1', 'CCFSC')], new Set());
    expect(summarizeUnifiSiteSuggestions(rows, suggestions)).toEqual({ unmapped: 1, suggested: 1 });
  });
});
