import { describe, expect, it } from 'vitest';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { parseHashGrammar } from '@/lib/hashParams';
import { encodeListFilter, parseListHash } from '../../shared/list/useListHashState';
import { edrHash } from '../edr/edrFilter';
import { encodeScansHash, threatHref } from '../scansHash';
import { encodeThreatsHash } from '../threatsHash';
import { ALL_STATES, filterOf, findingFilterSupports } from './findingFilters';
import { findingsHref, openFindingHref } from './findingLinks';
import { threatsHrefFromOld } from './oldThreatLinks';

const OLD = '/security/vulnerabilities';
const SCANS = '/security/scans';
const ID = '3f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';
const DEVICE = '4f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';
const NOT_BREEZE = ['sentinelone', 'huntress', 'bitdefender', 'emsisoft'];
const NEWEST = { sort: 'detectedAt.desc' };
const BREEZE_ALL = filterOf({ source: ['breeze'], state: ALL_STATES });

const is = (field: string, value: unknown) => ({ field, operator: 'equals', value }) as FilterCondition;
const and = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const coded = (...conditions: FilterConditionGroup['conditions']) => encodeListFilter(and(...conditions));

/** What the new address says, as the list reads it. */
function shown(href: string | null) {
  expect(href).not.toBeNull();
  const [path, hash = ''] = href!.split('#');
  expect(path).toBe('/security/threats');
  const list = parseListHash(hash, { hashPrefix: 'findings' });
  const supports = findingFilterSupports((key) => key);
  return {
    conditions: list.filter?.conditions ?? [],
    search: list.search,
    sort: list.sort && `${list.sort.key}.${list.sort.dir}`,
    page: list.page,
    size: list.pageSize,
    open: parseHashGrammar(hash, []).params['open']?.[0] ?? null,
    /** The list loads nothing until the person changes the filter. */
    held: list.unreadableFilter !== undefined || (list.filter !== null && !supports(list.filter).ok),
  };
}
/** The same filter, whatever the order of its conditions. */
const sameConditions = (href: string | null, expected: FilterConditionGroup['conditions']) => {
  const { conditions, held } = shown(href);
  expect(held).toBe(false);
  expect(conditions).toHaveLength(expected.length);
  expect(conditions).toEqual(expect.arrayContaining(expected));
};

describe('the old Threats page', () => {
  it('without a filter opens the default view', () => {
    for (const hash of ['', '#', '#status=', '#other=1']) expect(threatsHrefFromOld(OLD, hash), hash).toBe('/security/threats');
  });

  const states = { field: 'state', operator: 'in', value: ALL_STATES } as FilterCondition;
  const cases: Array<[string, string, FilterCondition[]]> = [
    ['status', 'active', [is('state', 'open')]],
    ['status', 'quarantined', [is('state', 'contained')]],
    // Both are Closed: the exact word keeps them apart.
    ['status', 'removed', [is('status', 'removed')]],
    ['status', 'restored', [is('status', 'allowed')]],
    ...['critical', 'high', 'medium', 'low'].map((v): [string, string, FilterCondition[]] => ['severity', v, [is('severity', v), states]]),
    ...['trojan', 'ransomware', 'malware', 'spyware', 'pup'].map((v): [string, string, FilterCondition[]] => ['category', v, [is('category', v), states]]),
  ];

  it.each(cases)('%s=%s, in the older form and in the filter', (field, value, expected) => {
    for (const hash of [`#${field}=${value}`, `#filters=${coded(is(field, value))}`]) {
      const href = threatsHrefFromOld(OLD, hash);
      sameConditions(href, [is('source', 'breeze'), ...expected]);
      expect(shown(href)).toMatchObject({ sort: 'detectedAt.desc', page: 1, open: null });
      // After the redirect of the page the browser is at the new path, with the old hash.
      expect(threatsHrefFromOld('/security/threats', hash)).toBe(href);
    }
  });

  it('a search alone shows all states, newest first', () => {
    const href = findingsHref(BREEZE_ALL, NEWEST).replace('findings.sort', 'findings.q=a%2Cb%20%26%20c&findings.sort');
    for (const hash of ['#q=a%2Cb%20%26%20c', '#search=a%2Cb%20%26%20c']) {
      expect(shown(threatsHrefFromOld(OLD, hash)), hash).toEqual(shown(href));
      expect(shown(threatsHrefFromOld(OLD, hash)).search).toBe('a,b & c');
    }
  });

  it('everything together, a device and a date included', () => {
    const date = { field: 'detectedAt', operator: 'greaterThanOrEquals', value: '2026-01-01' } as FilterCondition;
    const href = threatsHrefFromOld(OLD, `#filters=${coded(is('status', 'active'), is('severity', 'high'), is('category', 'trojan'), is('deviceId', DEVICE), date)}&q=emo`);
    sameConditions(href, [is('source', 'breeze'), is('state', 'open'), is('severity', 'high'), is('category', 'trojan'), is('deviceId', DEVICE), date]);
    expect(shown(href).search).toBe('emo');
  });

  it('one condition joined with OR is that condition', () => {
    const filter = encodeListFilter({ operator: 'OR', conditions: [is('status', 'active')] });
    sameConditions(threatsHrefFromOld(OLD, `#filters=${filter}`), [is('source', 'breeze'), is('state', 'open')]);
  });

  it('the filter wins over the older keys, as it did there', () => {
    sameConditions(threatsHrefFromOld(OLD, `#filters=${coded(is('status', 'removed'))}&status=active`), [is('source', 'breeze'), is('status', 'removed')]);
  });
});

describe('the Threats tab of IOC Scans', () => {
  it('without a filter opens the default view', () => {
    expect(threatsHrefFromOld(SCANS, '#threats')).toBe('/security/threats');
    expect(threatsHrefFromOld(SCANS, '#threats&page=1')).toBe('/security/threats');
  });

  it('its filter and search, with its page and the size of that tab', () => {
    const href = threatsHrefFromOld(SCANS, `#threats&page=3&threats.filters=${coded(is('status', 'quarantined'))}&threats.q=emo`);
    sameConditions(href, [is('source', 'breeze'), is('state', 'contained')]);
    expect(shown(href)).toMatchObject({ search: 'emo', sort: 'detectedAt.desc', page: 3, size: 100, open: null });
  });

  it('a later page without a filter is that page of the same rows, not of the default view', () => {
    expect(shown(threatsHrefFromOld(SCANS, '#threats&page=2'))).toEqual(shown(findingsHref(BREEZE_ALL, { ...NEWEST, page: 2, size: 100 })));
  });

  it('threat opens the drawer', () => {
    expect(threatsHrefFromOld(SCANS, `#threats&threat=${ID}`)).toBe(openFindingHref(`breeze:${ID}`));
  });

  it('threat over the filter of the tab keeps both', () => {
    const href = threatsHrefFromOld(SCANS, `#threats&page=2&threat=${ID}&threats.q=emo`);
    expect(shown(href)).toMatchObject({ search: 'emo', page: 2, size: 100, open: `breeze:${ID}`, held: false });
  });

  it('threat with from opens the drawer over that list', () => {
    const href = threatsHrefFromOld(SCANS, threatHref(ID, '#status=active&search=emo').split('#')[1]!);
    sameConditions(href, [is('source', 'breeze'), is('state', 'open')]);
    expect(shown(href)).toMatchObject({ search: 'emo', sort: 'detectedAt.desc', page: 1, open: `breeze:${ID}` });
    // `from` says where the threat was opened, so it wins over what the tab had.
    const both = `#threats&page=4&threat=${ID}&from=${encodeURIComponent('#severity=low')}&threats.q=other`;
    expect(shown(threatsHrefFromOld(SCANS, both))).toMatchObject({ search: '', page: 1, open: `breeze:${ID}` });
    sameConditions(threatsHrefFromOld(SCANS, both), [is('source', 'breeze'), is('severity', 'low'), { field: 'state', operator: 'in', value: ALL_STATES } as FilterCondition]);
  });

  it('threat opened from the page without a filter is over the default view', () => {
    expect(threatsHrefFromOld(SCANS, threatHref(ID, '').split('#')[1]!)).toBe(openFindingHref(`breeze:${ID}`));
  });

  it('its other tabs stay where they are', () => {
    for (const hash of ['', '#', '#scans', '#scans&page=2', '#sweeps', `#sweeps&group=${ID}`, '#main-content', '#threats.q=emo']) {
      expect(threatsHrefFromOld(SCANS, hash), hash).toBeNull();
    }
  });
});

describe('the EDR page', () => {
  const EDR = '/security/edr';
  const ALL = { field: 'state', operator: 'in', value: ALL_STATES } as FilterCondition;
  const FRAMEWORK = { field: 'source', operator: 'in', value: ['bitdefender', 'emsisoft'] } as FilterCondition;
  /** What each tab adds to every filter. The first two also listed what a removed connection had found. */
  const TABS: Record<string, FilterCondition[]> = {
    sentinelone: [is('source', 'sentinelone'), is('disconnected', true)],
    huntress: [is('source', 'huntress'), is('disconnected', true)],
    'other-edr': [FRAMEWORK],
  };

  it.each([
    ['', filterOf({ source: NOT_BREEZE }), {}],
    ['#main-content', filterOf({ source: NOT_BREEZE }), {}],
    ['#sentinelone', filterOf({ source: ['sentinelone'], state: ALL_STATES, disconnected: true }), NEWEST],
    ['#huntress', filterOf({ source: ['huntress'], state: ALL_STATES, disconnected: true }), NEWEST],
    // No state in the filter: open and in progress, which is what that tab showed first.
    ['#other-edr', filterOf({ source: ['bitdefender', 'emsisoft'] }), NEWEST],
  ])('%s', (hash, filter, opts) => {
    expect(threatsHrefFromOld(EDR, hash)).toBe(findingsHref(filter, opts));
    expect(shown(threatsHrefFromOld(EDR, hash)).held).toBe(false);
  });

  const words: Array<[string, string, FilterCondition[]]> = [
    ['sentinelone', 'active', [is('state', 'open')]],
    ['sentinelone', 'in_progress', [is('state', 'in_progress')]],
    ['sentinelone', 'quarantined', [is('state', 'contained')]],
    ['sentinelone', 'resolved', [is('state', 'closed')]],
    // Open there takes in the words of Huntress that Breeze does not know, and Closed is three words.
    ['huntress', 'open', [is('status', 'open')]],
    ['huntress', 'in_progress', [is('state', 'in_progress')]],
    ['huntress', 'resolved', [is('status', 'resolved')]],
    ['huntress', 'dismissed', [is('status', 'dismissed')]],
    ['other-edr', 'all', [ALL]],
    // What the tab showed without a status: in progress and unknown as well.
    ['other-edr', 'open', []],
    ['other-edr', 'in_progress', [is('state', 'in_progress')]],
    ['other-edr', 'mitigated', [is('state', 'contained')]],
    ['other-edr', 'resolved', [is('status', 'resolved')]],
    ['other-edr', 'false_positive', [is('status', 'false_positive')]],
    ['other-edr', 'dismissed', [is('status', 'dismissed')]],
    ['other-edr', 'unknown', [is('status', 'unknown')]],
  ];
  it.each(words)('#%s with the status %s', (tab, word, expected) => {
    const href = threatsHrefFromOld(EDR, `#${tab}&filters=${coded(is('status', word))}`);
    sameConditions(href, [...TABS[tab]!, ...expected]);
    expect(shown(href)).toMatchObject({ sort: 'detectedAt.desc', page: 1, open: null });
  });

  it.each([
    ...['critical', 'high', 'medium', 'low'].flatMap((v) => [['sentinelone', v], ['huntress', v]]),
    ...['critical', 'high', 'medium', 'low', 'info', 'unknown'].map((v) => ['other-edr', v]),
  ])('#%s with the severity %s', (tab, severity) => {
    const states = tab === 'other-edr' ? [] : [ALL];
    sameConditions(threatsHrefFromOld(EDR, `#${tab}&filters=${coded(is('severity', severity!))}`), [...TABS[tab!]!, is('severity', severity), ...states]);
  });

  it.each(['bitdefender', 'emsisoft'])('#other-edr with the provider %s is that source alone', (provider) => {
    sameConditions(threatsHrefFromOld(EDR, `#other-edr&filters=${coded(is('provider', provider))}`), [is('source', provider)]);
  });

  it.each([['sentinelone', [ALL]], ['huntress', [ALL]], ['other-edr', []]])('#%s with an organization', (tab, states) => {
    sameConditions(threatsHrefFromOld(EDR, `#${tab}&filters=${coded(is('organization', DEVICE))}`), [...TABS[tab]!, is('orgId', DEVICE), ...states]);
  });

  it.each([
    { field: 'detectedAt', operator: 'greaterThanOrEquals', value: '2026-01-01' },
    { field: 'detectedAt', operator: 'lessThanOrEquals', value: '2026-01-31' },
    { field: 'detectedAt', operator: 'between', value: { from: '2026-01-01', to: '2026-01-31' } },
  ] as FilterCondition[])('#sentinelone with days: $operator', (days) => {
    sameConditions(threatsHrefFromOld(EDR, `#sentinelone&filters=${coded(days)}`), [...TABS.sentinelone!, days, ALL]);
  });

  it('the search of the two tabs that had one; the third did not look at it', () => {
    for (const tab of ['sentinelone', 'huntress']) {
      const href = threatsHrefFromOld(EDR, `#${tab}&q=a%2Cb%20%26%20c`);
      sameConditions(href, [...TABS[tab]!, ALL]);
      expect(shown(href).search, tab).toBe('a,b & c');
    }
    expect(shown(threatsHrefFromOld(EDR, '#other-edr&q=emo'))).toMatchObject({ search: '', held: false });
  });

  it('the page, with the size that it was counted in', () => {
    expect(shown(threatsHrefFromOld(EDR, '#sentinelone&page=3'))).toMatchObject({ page: 3, size: 100 });
    expect(shown(threatsHrefFromOld(EDR, '#huntress&page=3'))).toMatchObject({ page: 3, size: 100 });
    expect(shown(threatsHrefFromOld(EDR, '#other-edr&page=3'))).toMatchObject({ page: 3, size: 50 });
    for (const size of [25, 50, 100]) expect(shown(threatsHrefFromOld(EDR, `#huntress&page=2&size=${size}`))).toMatchObject({ page: 2, size });
    // Not values of these keys: the page read them as not set.
    expect(shown(threatsHrefFromOld(EDR, '#huntress&page=x&size=7&q=emo'))).toMatchObject({ page: 1, size: 100 });
  });

  it.each([['sentinelone', 's1'], ['huntress', 'huntress'], ['other-edr', 'edr']])('#%s with an open finding: the drawer of %s over the tab', (tab, kind) => {
    const href = threatsHrefFromOld(EDR, `#${tab}&open=${ID}`);
    expect(shown(href)).toEqual({ ...shown(threatsHrefFromOld(EDR, `#${tab}`)), open: `${kind}:${ID}` });
  });

  it('everything together', () => {
    const filters = coded(is('status', 'resolved'), is('severity', 'high'), is('organization', DEVICE));
    const href = threatsHrefFromOld(EDR, `#huntress&filters=${filters}&q=emo&page=2&size=25&open=${ID}`);
    sameConditions(href, [...TABS.huntress!, is('status', 'resolved'), is('severity', 'high'), is('orgId', DEVICE)]);
    expect(shown(href)).toMatchObject({ search: 'emo', sort: 'detectedAt.desc', page: 2, size: 25, open: `huntress:${ID}` });
  });

  it('without a tab, its keys are of the first one: the page opened there and wrote no tab', () => {
    const rest = `filters=${coded(is('status', 'active'))}&q=emo&page=2&open=${ID}`;
    expect(threatsHrefFromOld(EDR, `#${rest}`)).toBe(threatsHrefFromOld(EDR, `#sentinelone&${rest}`));
    expect(shown(threatsHrefFromOld(EDR, `#open=${ID}`)).open).toBe(`s1:${ID}`);
    expect(threatsHrefFromOld(EDR, '#other=1')).toBe(threatsHrefFromOld(EDR, ''));
  });

  it.each([
    ['sentinelone', is('status', 'open'), 'oldStatus'],
    // Words that the new list knows, and the tab did not.
    ['sentinelone', is('status', 'mitigated'), 'oldStatus'],
    ['huntress', is('status', 'closed'), 'oldStatus'],
    ['huntress', is('severity', 'info'), 'oldSeverity'],
    ['huntress', { field: 'detectedAt', operator: 'greaterThanOrEquals', value: '2026-01-01' } as FilterCondition, 'oldDetectedAt'],
    ['sentinelone', is('provider', 'bitdefender'), 'oldProvider'],
    ['other-edr', is('provider', 'sophos'), 'oldProvider'],
    // Nothing of these came from that tab.
    ['other-edr', is('provider', 'huntress'), 'oldProvider'],
    ['huntress', is('organization', 'nope'), 'oldOrganization'],
    ['huntress', { field: 'severity', operator: 'in', value: ['high', 'low'] } as FilterCondition, 'oldSeverity'],
    // Fields of the new list.
    ['huntress', is('state', 'open'), 'oldState'],
    ['huntress', is('hasIncident', true), 'oldHasIncident'],
  ])('#%s: a condition that the tab refused holds the list and names itself (%j)', (tab, condition, field) => {
    const answer = shown(threatsHrefFromOld(EDR, `#${tab}&filters=${coded(condition)}&open=${ID}`));
    expect(answer.held).toBe(true);
    expect(answer.conditions).toContainEqual({ ...condition, field });
    expect(answer.open).toContain(ID);
  });

  it.each([
    ['two of one field', coded(is('status', 'open'), is('status', 'in_progress'))],
    ['any of several', encodeListFilter({ operator: 'OR', conditions: [is('status', 'open'), is('severity', 'high')] })],
    ['a group', coded(and(is('status', 'open')))],
    ['a text that is no filter', 'broken'],
  ])('%s holds the list', (_name, filters) => {
    expect(shown(threatsHrefFromOld(EDR, `#huntress&filters=${filters}`)).held).toBe(true);
  });
});

describe('the findings of Security Response', () => {
  const FINDINGS = filterOf({ source: NOT_BREEZE, state: ALL_STATES, hasIncident: false, disconnected: true });

  it('all states, without an incident, disconnected sources too, worst first', () => {
    expect(threatsHrefFromOld('/incidents', '#kind=finding')).toBe(findingsHref(FINDINGS, { sort: 'severity.desc', size: 25 }));
    expect(threatsHrefFromOld('/incidents', '#kind=finding&page=3')).toBe(findingsHref(FINDINGS, { sort: 'severity.desc', page: 3, size: 25 }));
  });

  it('a page that is no number is the first one', () => {
    for (const page of ['0', '-1', 'x', '1.5']) {
      expect(shown(threatsHrefFromOld('/incidents', `#kind=finding&page=${page}`)).page, page).toBe(1);
      expect(shown(threatsHrefFromOld(SCANS, `#threats&threats.q=emo&page=${page}`)).page, page).toBe(1);
    }
  });

  it('tracked incidents stay on their page', () => {
    for (const hash of ['', '#kind=tracked', '#kind=tracked&page=2', '#page=2', '#kind=other']) expect(threatsHrefFromOld('/incidents', hash), hash).toBeNull();
  });
});

describe('a value nobody can read is kept, and the new list holds on it', () => {
  it.each([
    ['#status=nope'], ['#severity=bogus'], ['#category=other'], ['#status=active,removed'], ['#filters=%%%'], ['#filters=broken'],
    [`#filters=${coded(is('status', 'nope'))}`],
    // Words of the new list that the old one did not have.
    [`#filters=${coded(is('status', 'closed'))}`],
    [`#filters=${coded({ field: 'status', operator: 'in', value: ['open', 'closed'] } as FilterCondition)}`],
    [`#filters=${coded(is('severity', 'bogus'))}`],
    [`#filters=${coded(is('hostname', 'pc-01'))}`],
    [`#filters=${coded(is('status', 'active'), is('status', 'removed'))}`],
    [`#filters=${coded({ field: 'status', operator: 'notEquals', value: 'active' } as FilterCondition)}`],
    [`#filters=${encodeListFilter({ operator: 'OR', conditions: [is('status', 'active'), is('severity', 'high')] })}`],
    [`#filters=${coded(and(is('status', 'active')))}`],
  ])('%s', (hash) => {
    expect(shown(threatsHrefFromOld(OLD, hash)).held).toBe(true);
    // Also as the list behind an open threat.
    const from = shown(threatsHrefFromOld(SCANS, `#threats&threat=${ID}&from=${encodeURIComponent(hash)}`));
    expect(from).toMatchObject({ held: true, open: `breeze:${ID}` });
  });

  it('a part that cannot be read stays as it was written', () => {
    const { params } = parseHashGrammar(threatsHrefFromOld(OLD, '#filters=broken&q=emo')!.split('#')[1]!, []);
    expect(params['findings.filters']).toEqual(['broken']);
    expect(params['findings.q']).toEqual(['emo']);
    expect(shown(threatsHrefFromOld(OLD, `#filters=${coded(is('status', 'nope'))}`)).conditions).toContainEqual(is('oldStatus', 'nope'));
  });

  it('on the tab too', () => {
    expect(shown(threatsHrefFromOld(SCANS, '#threats&threats.filters=broken')).held).toBe(true);
  });
});

describe('a new address is never read as an old one', () => {
  const results = [
    threatsHrefFromOld(OLD, ''), threatsHrefFromOld(OLD, '#status=active&search=emo'), threatsHrefFromOld(OLD, '#status=nope'),
    threatsHrefFromOld(SCANS, `#threats&page=2&threat=${ID}`), threatsHrefFromOld(SCANS, `#threats&threat=${ID}`),
    threatsHrefFromOld('/security/edr', '#huntress'), threatsHrefFromOld('/incidents', '#kind=finding&page=3'),
  ];

  it('what comes out is left alone, so an address is rewritten once', () => {
    for (const href of results) {
      const [path, hash = ''] = href!.split('#');
      expect(threatsHrefFromOld(path!, `#${hash}`), href!).toBeNull();
    }
  });

  it('nor is any other hash of the new page', () => {
    for (const hash of ['', '#', '#main-content', '#other=1', '#findings.q=emo', `#open=breeze:${ID}`, '#findings.page=2&status=active', '#status=', '#page=2']) {
      expect(threatsHrefFromOld('/security/threats', hash), hash).toBeNull();
    }
  });

  it('nor a new hash on an old path, nor another page', () => {
    for (const path of [OLD, SCANS, '/incidents']) expect(threatsHrefFromOld(path, '#findings.q=emo'), path).toBeNull();
    for (const path of ['/', '/security', '/vulnerabilities', `/incidents/${ID}`, '/security/threats/x']) expect(threatsHrefFromOld(path, '#status=active'), path).toBeNull();
  });
});

describe('links that the app writes today', () => {
  it('the dashboard: active threats', () => {
    sameConditions(threatsHrefFromOld(OLD, encodeThreatsHash({ status: 'active' })), [is('source', 'breeze'), is('state', 'open')]);
    const href = threatsHrefFromOld(OLD, encodeThreatsHash({ status: 'active', severity: 'critical', search: 'a,b & c' }));
    sameConditions(href, [is('source', 'breeze'), is('state', 'open'), is('severity', 'critical')]);
    expect(shown(href).search).toBe('a,b & c');
  });

  it('the scans page: its tab, a page of it, a threat', () => {
    expect(threatsHrefFromOld(SCANS, encodeScansHash({ tab: 'threats', group: null }))).toBe('/security/threats');
    const hash = encodeScansHash({ tab: 'threats', group: null, page: 2, threat: ID });
    expect(shown(threatsHrefFromOld(SCANS, hash))).toMatchObject({ page: 2, size: 100, open: `breeze:${ID}` });
  });

  it('the incident page: the finding behind an incident of an older server', () => {
    const href = threatsHrefFromOld('/security/edr', `#${edrHash('huntress', { conditions: [is('organization', DEVICE)], search: 'a & b', open: ID })}`);
    expect(shown(href)).toMatchObject({ search: 'a & b', open: `huntress:${ID}`, held: false });
  });

  it('with a slash at the end of the path, and a hash without its #', () => {
    expect(threatsHrefFromOld(`${OLD}/`, 'status=active')).toBe(threatsHrefFromOld(OLD, '#status=active'));
    expect(threatsHrefFromOld('/security/edr/', 'huntress')).toBe(threatsHrefFromOld('/security/edr', '#huntress'));
  });
});
