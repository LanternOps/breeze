import { describe, expect, it } from 'vitest';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { encodeListFilter, parseListHash } from '../shared/list/useListHashState';
import { THREATS_PAGE_LINK, encodeThreatsHash, threatsHashAcrossOrgSwitch, threatsListLink } from './threatsHash';

const DEVICE = '3f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';
const is = (field: string, value: string) => ({ field, operator: 'equals', value }) as FilterCondition;
const and = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const read = (hash: string) => {
  const { filter, search, unreadableFilter } = parseListHash(hash, THREATS_PAGE_LINK);
  return { conditions: filter?.conditions ?? [], search, held: unreadableFilter !== undefined };
};

describe('links of the Threats page', () => {
  it.each([
    ['#status=active', [is('status', 'active')], ''],
    ['#status=restored', [is('status', 'restored')], ''],
    ['#severity=critical', [is('severity', 'critical')], ''],
    ['#category=trojan', [is('category', 'trojan')], ''],
    ['#search=emotet', [], 'emotet'],
    ['#search=a%2Cb%20%26%20c', [], 'a,b & c'],
    ['#status=active&severity=high&category=trojan&search=emo', [is('status', 'active'), is('severity', 'high'), is('category', 'trojan')], 'emo'],
    ['', [], ''],
    ['#status=', [], ''],
    ['#other=1', [], ''],
  ])('the old form %s', (hash, conditions, search) => {
    expect(read(hash)).toEqual({ conditions, search, held: false });
  });

  it.each(['#status=nope', '#severity=bogus', '#category=other', '#status=active,removed'])('%s holds the list', (hash) => {
    expect(read(hash)).toEqual({ conditions: [], search: '', held: true });
  });

  it('are written for other pages in the short form', () => {
    expect(encodeThreatsHash({})).toBe('');
    expect(encodeThreatsHash({ status: 'active' })).toBe('#status=active');
    const hash = encodeThreatsHash({ status: 'active', severity: 'critical', search: 'a,b & c' });
    expect(read(hash)).toEqual({ conditions: [is('status', 'active'), is('severity', 'critical')], search: 'a,b & c', held: false });
  });
});

describe('threatsListLink: a way back holds the list and nothing else', () => {
  it('turns an old one into the new form, and drops what is not of the list', () => {
    expect(threatsListLink('#status=active&search=a&evil=1')).toBe(`#filters=${encodeListFilter(and(is('status', 'active')))}&q=a`);
    expect(threatsListLink(threatsListLink('#status=active&search=a%2Cb'))).toBe(threatsListLink('#status=active&search=a%2Cb'));
    expect(threatsListLink('//evil.example/x')).toBe('');
    expect(threatsListLink('#')).toBe('');
  });

  it('keeps a value nobody can read, so that the list goes on holding', () => {
    expect(read(threatsListLink('#filters=%%%')).held).toBe(true);
    expect(read(threatsListLink('#status=nope')).held).toBe(true);
  });
});

describe('threatsHashAcrossOrgSwitch', () => {
  const filters = (group: FilterConditionGroup) => encodeListFilter(group);
  it('keeps what means the same everywhere; the device and the search go', () => {
    const kept = threatsHashAcrossOrgSwitch(`#filters=${filters(and(is('severity', 'high'), is('deviceId', DEVICE)))}&q=pc-02`, THREATS_PAGE_LINK);
    expect(kept).toEqual({ filters: [filters(and(is('severity', 'high')))] });
    expect(threatsHashAcrossOrgSwitch('#status=active', THREATS_PAGE_LINK)).toEqual({ filters: [filters(and(is('status', 'active')))] });
  });

  it('keeps nothing of a device alone, and holds what cannot be read', () => {
    expect(threatsHashAcrossOrgSwitch(`#filters=${filters(and(is('deviceId', DEVICE)))}`, THREATS_PAGE_LINK)).toEqual({ filters: null });
    expect(threatsHashAcrossOrgSwitch('#filters=broken', THREATS_PAGE_LINK)).toEqual({ filters: ['broken'] });
  });
});
