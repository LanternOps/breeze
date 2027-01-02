import { describe, expect, it } from 'vitest';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import type { BoardRow } from '@/lib/orgReadiness';
import { boardFilterSupports, boardVerdict, readOldBoardHash, wantsArchived } from './boardFilterQuery';
import { ALL_CAPS, ALPHA, ARCHIVED_ORG, readinessFor } from './boardTestKit';

const row = (over: Partial<BoardRow> = {}): BoardRow => ({
  org: ALPHA, readiness: readinessFor(ALPHA), state: 'ready', chips: { setup: [], account: [], accountApplicable: true }, badges: [], ...over,
});
const unchecked = row({ state: 'failed', readiness: undefined, chips: null, badges: null });
const is = (field: string, value: unknown, operator: FilterCondition['operator'] = 'equals') => ({ field, operator, value }) as FilterCondition;
const group = (operator: 'AND' | 'OR', ...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator, conditions });
const verdict = (of: BoardRow, filter: FilterConditionGroup | null, search = '') => boardVerdict(of, { filter, search });

describe('boardVerdict', () => {
  it('an organization whose check is missing is unknown only where the check decides', () => {
    const setup = is('setupIncomplete', true);
    expect(verdict(unchecked, group('AND', setup))).toBeNull();
    expect(verdict(unchecked, group('AND', setup, is('status', 'trial')))).toBe(false);
    expect(verdict(unchecked, group('OR', setup, is('status', 'active')))).toBe(true);
    expect(verdict(unchecked, group('OR', setup, is('status', 'trial')))).toBeNull();
    expect(verdict(row(), group('AND', setup))).toBe(false);
    expect(verdict(row(), group('AND', is('setupIncomplete', false)))).toBe(true);
  });

  it('searches the name, the primary contact and its email', () => {
    expect(verdict(row(), null, ' ALPHA ')).toBe(true);
    expect(verdict(row(), null, 'jane doe')).toBe(true);
    expect(verdict(row(), null, 'jane@')).toBe(true);
    expect(verdict(row(), null, 'nobody')).toBe(false);
    expect(verdict(unchecked, null, 'jane')).toBeNull();
  });

  it('an archived organization has the status "archived", whatever it had before', () => {
    const archived = row({ org: { ...ARCHIVED_ORG, status: 'offboarding' } });
    expect(verdict(archived, group('AND', is('status', 'archived')))).toBe(true);
    expect(verdict(archived, group('AND', is('status', ['trial', 'active'], 'notIn')))).toBe(true);
    expect(verdict(archived, group('AND', is('status', 'offboarding')))).toBe(false);
  });
});

it('a check that never ran for an archived organization answers neither yes nor no', () => {
  const archived = row({ org: ARCHIVED_ORG, readiness: undefined, chips: null, badges: null });
  for (const field of ['setupIncomplete', 'accountMissing', 'unlinked', 'openTickets']) {
    expect(verdict(archived, group('AND', is(field, true)))).toBe(false);
    expect(verdict(archived, group('AND', is(field, false)))).toBe(false);
  }
});

it('asks for the archive when a condition takes archived organizations in', () => {
  expect(wantsArchived(group('AND', is('status', 'active', 'notEquals')))).toBe(true);
  expect(wantsArchived(group('AND', is('status', ['active', 'archived'], 'notIn')))).toBe(false);
  expect(wantsArchived(group('AND', is('setupIncomplete', false)))).toBe(false);
  expect(wantsArchived(group('AND', is('status', ['trial', 'archived'], 'in')))).toBe(true);
  expect(wantsArchived(group('AND', group('OR', is('status', 'archived'))))).toBe(true);
  expect(wantsArchived(group('AND', is('status', 'archived', 'notEquals')))).toBe(false);
  expect(wantsArchived(null)).toBe(false);
});

describe('boardFilterSupports', () => {
  const supports = (filter: FilterConditionGroup, tickets: boolean | null = true) =>
    boardFilterSupports((key) => key, tickets === null ? null : { ...ALL_CAPS, tickets })(filter).ok;

  it('takes a figure the person may see, and refuses one that is withheld once that is known', () => {
    const filter = group('AND', is('openTickets', true));
    expect(supports(filter)).toBe(true);
    expect(supports(filter, false)).toBe(false);
    expect(supports(filter, null)).toBe(true);
  });

  it.each([
    ['another field', is('hostname', 'x')],
    ['an unknown status', is('status', 'gone')],
    ['a status written as text for a list', is('status', 'trial', 'in')],
    ['a yes/no question with neither', is('setupIncomplete', 'maybe')],
  ])('refuses %s', (_name, condition) => expect(supports(group('AND', condition))).toBe(false));
});

describe('readOldBoardHash', () => {
  it.each(['', '#sort=name.asc&page=2', '#q=alpha', '#sort=toString'])('leaves %j alone', (hash) => expect(readOldBoardHash(hash)).toBeNull());

  it('drops what no longer exists and keeps the search', () => {
    expect(readOldBoardHash('#lens=setup&filter=all&sort=manual&q=a%26b')).toEqual({ hash: '#q=a%26b&sort=order.asc' });
    expect(readOldBoardHash('#filter=nonsense')).toEqual({ hash: '' });
  });

  it('a bare id names an organization', () => {
    expect(readOldBoardHash(`#${ALPHA.id.toUpperCase()}`)).toEqual({ hash: '', organizationId: ALPHA.id });
  });
});
