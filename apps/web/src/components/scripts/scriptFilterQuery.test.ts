import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { translateLegacyFilterKeys } from '../shared/filter/legacyFilterKeys';
import { encodeListFilter, parseListHash } from '../shared/list/useListHashState';
import type { ListQueryState } from '../shared/list/types';
import type { Script } from './ScriptList';
import {
  matchesScriptList, PARTNER_WIDE, SCRIPT_LEGACY_KEYS, scriptFilterSupports, scriptsHashAcrossOrgSwitch, withoutLibraryLink,
} from './scriptFilterQuery';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2026-03-31T12:00:00.000Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

const row = (id: string, over: Partial<Script> = {}): Script => ({
  id, name: id, language: 'bash', category: 'maintenance', osTypes: ['linux'], createdAt: '', updatedAt: '', orgId: ORG_A, ...over,
});
const ROWS: Script[] = [
  row('plain'),
  row('human', { origin: 'human', language: 'python', osTypes: ['windows', 'linux'], lastRunAt: daysAgo(2) }),
  row('proposal', { origin: 'ai_proposal', category: 'security', language: 'powershell', osTypes: ['windows'], orgId: ORG_B, lastRunAt: daysAgo(40) }),
  row('imported', { origin: 'imported', category: 'a,b & c', osTypes: ['macos'], description: 'Clears the PRINT queue', orgId: null, partnerId: 'p', lastRunAt: null }),
  row('cmd', { language: 'cmd', osTypes: ['windows'], category: 'security', name: 'Print spooler' }),
];

/** What the page did before it had the filter bar, kept here to compare with. */
function rowsBefore(f: { sq?: string; category?: string; lang?: string; os?: string; origin?: string }): string[] {
  const q = (f.sq ?? '').trim().toLowerCase();
  return ROWS.filter((s) =>
    (q === '' || s.name.toLowerCase().includes(q) || s.description?.toLowerCase().includes(q)) &&
    (!f.category || f.category === 'all' || s.category === f.category) &&
    (!f.lang || f.lang === 'all' || s.language === f.lang) &&
    (!f.os || f.os === 'all' || s.osTypes.includes(f.os as never)) &&
    (!f.origin || f.origin === 'all' || (s.origin ?? 'human') === f.origin),
  ).map((s) => s.id);
}

const t = (key: string) => key;
const and = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const or = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'OR', conditions });
const is = (field: string, value: unknown, operator = 'equals') => ({ field, operator, value }) as FilterCondition;
const rowsFor = (filter: FilterConditionGroup | null, search = ''): string[] =>
  ROWS.filter((s) => matchesScriptList(s, { filter, search } as ListQueryState)).map((s) => s.id);
const accepts = (filter: FilterConditionGroup) => scriptFilterSupports(t)(filter).ok;
const read = (hash: string) => parseListHash(hash, { legacyKeys: SCRIPT_LEGACY_KEYS });

beforeEach(() => { vi.useFakeTimers({ now: NOW }); });
afterEach(() => vi.useRealTimers());

describe('old links open the same rows', () => {
  it.each([
    ['sq', { sq: 'print' }, 2],
    ['category', { category: 'security' }, 2],
    ['a category with a comma', { category: 'a,b & c' }, 1],
    ['a category no script has', { category: 'gone' }, 0],
    ['lang', { lang: 'python' }, 1],
    ['os, one of several', { os: 'windows' }, 3],
    ['origin', { origin: 'ai_proposal' }, 1],
    ['origin of a script without one', { origin: 'human' }, 3],
    ['all, which was no filter', { category: 'all', lang: 'all', os: 'all', origin: 'all' }, 5],
    ['all five together', { sq: 'print', category: 'security', lang: 'cmd', os: 'windows', origin: 'human' }, 1],
  ])('%s', (_name, old, count) => {
    const hash = `#${Object.entries(old).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}&sort=name.asc`;
    const { filter, search, sort, unreadableFilter } = read(hash);
    expect(unreadableFilter).toBeUndefined();
    expect(filter === null || accepts(filter)).toBe(true);
    expect(rowsFor(filter, search)).toEqual(rowsBefore(old));
    expect(rowsBefore(old)).toHaveLength(count);
    expect(sort).toEqual({ key: 'name', dir: 'asc' });
    expect(translateLegacyFilterKeys(hash, { legacyKeys: SCRIPT_LEGACY_KEYS })).not.toMatch(/[#&](sq|category|lang|os|origin)=/);
  });

  it.each(['lang=perl', 'os=beos', 'origin=nobody', 'lang=bash,python'])('%s is no value this list knows: it holds', (segment) => {
    const { filter, unreadableFilter } = read(`#${segment}&category=security`);
    expect(filter).toBeNull();
    expect(unreadableFilter).toContain(segment.split('=')[0]);
  });

  it('origin=system names no filter, so it never holds the list', () => {
    expect(read('#origin=system&os=linux')).toMatchObject({ filter: and(is('osTypes', 'linux')) });
    expect(read('#origin=system')).toMatchObject({ filter: null });
    expect(read('#origin=system').unreadableFilter).toBeUndefined();
  });

  it('a filter in the new form wins over the old keys', () => {
    const { filter } = read(`#os=linux&filters=${encodeListFilter(and(is('language', 'cmd')))}`);
    expect(filter).toEqual(and(is('language', 'cmd')));
  });
});

describe('the rows of a filter', () => {
  it.each<[string, FilterConditionGroup, string[]]>([
    ['one of a script’s systems is enough', and(is('osTypes', 'linux')), ['plain', 'human']],
    ['any of several systems', and(is('osTypes', ['macos', 'linux'], 'in')), ['plain', 'human', 'imported']],
    ['two conditions on the system: it runs on both', and(is('osTypes', 'linux'), is('osTypes', 'windows')), ['human']],
    ['any of several languages', and(is('language', ['cmd', 'python'], 'in')), ['human', 'cmd']],
    ['any of several categories', and(is('category', ['security', 'a,b & c'], 'in')), ['proposal', 'imported', 'cmd']],
    ['written by a person or imported', and(is('origin', ['human', 'imported'], 'in')), ['plain', 'human', 'imported', 'cmd']],
    ['an organization', and(is('orgId', ORG_B)), ['proposal']],
    ['partner-wide', and(is('orgId', PARTNER_WIDE)), ['imported']],
    ['an organization or partner-wide', and(is('orgId', [ORG_B, PARTNER_WIDE], 'in')), ['proposal', 'imported']],
    ['ran within the last 7 days', and(is('lastRunAt', { amount: 7, unit: 'days' }, 'withinLast')), ['human']],
    ['ran within the last 2 months', and(is('lastRunAt', { amount: 2, unit: 'months' }, 'withinLast')), ['human', 'proposal']],
    ['did not run within the last 7 days, or never', and(is('lastRunAt', { amount: 7, unit: 'days' }, 'notWithinLast')), ['plain', 'proposal', 'imported', 'cmd']],
    ['either of two', or(is('language', 'cmd'), is('origin', 'imported')), ['imported', 'cmd']],
    ['a group in a filter', and(is('osTypes', 'windows'), or(is('language', 'cmd'), is('origin', 'ai_proposal'))), ['proposal', 'cmd']],
  ])('%s', (_name, filter, expected) => {
    expect(accepts(filter)).toBe(true);
    expect(rowsFor(filter)).toEqual(expected);
  });

  it('a row with a system scope belongs to no organization and is not partner-wide', () => {
    const system = row('system', { orgId: null, partnerId: null });
    expect(matchesScriptList(system, { filter: and(is('orgId', PARTNER_WIDE)), search: '' } as ListQueryState)).toBe(false);
  });

  it('a time of the last run that cannot be read is neither within nor outside', () => {
    const odd = row('odd', { lastRunAt: 'yesterday' });
    for (const operator of ['withinLast', 'notWithinLast']) {
      expect(matchesScriptList(odd, { filter: and(is('lastRunAt', { amount: 7, unit: 'days' }, operator)), search: '' } as ListQueryState)).toBe(false);
    }
  });

  it('takes parts of a day', () => {
    expect(accepts(and(is('lastRunAt', { amount: 1.5, unit: 'days' }, 'withinLast')))).toBe(true);
  });

  it('counts a month back to its own last day', () => {
    const at = (iso: string) => matchesScriptList(row('x', { lastRunAt: iso }), { filter: and(is('lastRunAt', { amount: 1, unit: 'months' }, 'withinLast')), search: '' } as ListQueryState);
    expect(at('2026-02-28T12:00:00.000Z')).toBe(true);
    expect(at('2026-02-28T11:59:00.000Z')).toBe(false);
  });
});

describe('what the list does not take', () => {
  it.each<[string, FilterCondition, string]>([
    ['the status, which the rows do not carry', is('status', 'draft'), 'notHere'],
    ['built-in, which opens the library', is('origin', 'system'), 'notHere'],
    ['a language nobody knows', is('language', 'perl'), 'notHere'],
    ['one known system beside one nobody knows', is('osTypes', ['linux', 'beos'], 'in'), 'notHere'],
    ['an operator the field has not', is('category', 'x', 'contains'), 'notHere'],
    ['an organization that is no id', is('orgId', 'zzz'), 'notHere'],
    ['a duration below one', is('lastRunAt', { amount: 0, unit: 'days' }, 'withinLast'), 'notHere'],
    ['a duration past any date', is('lastRunAt', { amount: 1e12, unit: 'months' }, 'withinLast'), 'notHere'],
    ['a unit nobody knows', is('lastRunAt', { amount: 3, unit: 'moons' }, 'withinLast'), 'notHere'],
    ['half a month', is('lastRunAt', { amount: 0.5, unit: 'months' }, 'withinLast'), 'wholeMonths'],
    ['one and a half months', is('lastRunAt', { amount: 1.5, unit: 'months' }, 'notWithinLast'), 'wholeMonths'],
    ['no category', is('category', ''), 'noValue'],
    ['an empty choice', is('language', [], 'in'), 'noValue'],
  ])('%s', (_name, condition, reason) => {
    const answer = scriptFilterSupports(t)(and(is('osTypes', 'linux'), or(is('category', 'x'), condition)));
    expect(answer).toEqual({ ok: false, unsupported: [{ path: [1, 1], reason: expect.stringContaining(reason) }] });
  });
});

describe('the link that opens the library', () => {
  it('takes origin=system out and leaves the rest', () => {
    expect(withoutLibraryLink('#origin=system')).toBe('');
    expect(withoutLibraryLink('#sq=x&origin=system&sort=name.asc')).toBe('#sq=x&sort=name.asc');
  });
  it.each(['', '#origin=human', '#sq=system'])('%s is no such link', (hash) => {
    expect(withoutLibraryLink(hash)).toBeNull();
  });
});

describe('after a switch of the organization', () => {
  const kept = (filter: FilterConditionGroup) => read(scriptsHashAcrossOrgSwitch(`#filters=${encodeListFilter(filter)}&q=print&page=3&sort=name.desc`) ?? '');

  it('conditions that mean the same everywhere stay, with the search and the sort; the organization goes', () => {
    expect(kept(and(is('osTypes', 'linux'), is('orgId', ORG_A)))).toMatchObject({ filter: and(is('osTypes', 'linux')), search: 'print', page: 1, sort: { key: 'name', dir: 'desc' } });
    expect(kept(and(is('orgId', [ORG_A, PARTNER_WIDE], 'in'))).filter).toBeNull();
    expect(kept(and(is('orgId', PARTNER_WIDE))).filter).toEqual(and(is('orgId', PARTNER_WIDE)));
  });
  it('a group that names an organization goes whole, and so does an either-or', () => {
    expect(kept(and(is('language', 'cmd'), or(is('orgId', ORG_A), is('origin', 'human')))).filter).toEqual(and(is('language', 'cmd')));
    expect(kept(or(is('language', 'cmd'), is('orgId', ORG_A))).filter).toBeNull();
    expect(kept(or(is('language', 'cmd'), is('origin', 'human'))).filter).toEqual(or(is('language', 'cmd'), is('origin', 'human')));
  });
  it('an old link counts as its new form, and one that cannot be read goes on holding', () => {
    expect(read(scriptsHashAcrossOrgSwitch('#os=linux')!).filter).toEqual(and(is('osTypes', 'linux')));
    expect(read(scriptsHashAcrossOrgSwitch('#filters=broken')!).unreadableFilter).toBe('broken');
    expect(scriptsHashAcrossOrgSwitch('#page=2')).toBeNull();
  });
});
