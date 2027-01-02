import { describe, expect, it } from 'vitest';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { listTicketsQuerySchema } from '@breeze/shared';
import { fieldLookup } from '../shared/filter/fieldLookup';
import { mayOffer, withCondition } from '../shared/filter/filterGroup';
import { ticketFilterFields } from './ticketFilterCatalog';
import { normalizeTicketFilter, ticketFilterSupports, ticketListQuery } from './ticketFilterQuery';
import type { LiveTab } from './ticketsPageHash';

const CATEGORY = '11111111-1111-4111-8111-111111111111';
const PERSON = '22222222-2222-4222-8222-222222222222';
const SITE = '33333333-3333-4333-8333-333333333333';

const is = (field: string, value: unknown): FilterCondition => ({ field, operator: 'equals', value }) as FilterCondition;
const all = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const VIEW = { tab: 'open' as const, filter: null, search: '', sort: 'triage' as const, showMerged: false, siteId: undefined };
const query = (over: Partial<Parameters<typeof ticketListQuery>[0]> = {}) => ticketListQuery({ ...VIEW, ...over });

const t = (key: string) => key;
const { holdsOne } = fieldLookup(ticketFilterFields(t as Parameters<typeof ticketFilterFields>[0]));
const reasons = (tab: LiveTab | 'archived', filter: FilterConditionGroup) => {
  const answer = ticketFilterSupports(t, tab)(filter);
  return answer.ok ? [] : answer.unsupported.map((u) => `${u.path.join('.')}: ${u.reason}`);
};

describe('ticketListQuery', () => {
  // The text of each request the page sent before it used the shared bar.
  it.each([
    [is('type', 'problem'), 'ticketType=problem'],
    [{ field: 'type', operator: 'in', value: ['problem', 'change'] } as FilterCondition, 'ticketType=problem%2Cchange'],
    [is('priority', 'high'), 'priority=high'],
    [is('category', CATEGORY), `categoryId=${CATEGORY}`],
    [is('assignee', PERSON), `assignee=${PERSON}`],
    [is('status', 'on_hold'), 'status=on_hold'],
    [is('device', PERSON), `deviceId=${PERSON}`],
    [is('imported', true), 'imported=true'],
    [is('wantsPerson', true), 'wantsPerson=true'],
    [is('unreadReplies', true), 'unreadReplies=true'],
    [is('waitingForTechnician', true), 'waitingForTechnician=true'],
  ])('sends each field as its parameter: %o', (condition, sent) => {
    expect(query({ filter: all(condition) })).toBe(`statusGroup=open&${sent}`);
    expect(listTicketsQuerySchema.safeParse(Object.fromEntries(new URLSearchParams(sent))).success).toBe(true);
    expect(reasons('open', all(condition))).toEqual([]);
  });

  it('sends a whole view in the order it always had', () => {
    expect(
      query({
        filter: all(
          is('waitingForTechnician', true), is('unreadReplies', true), is('wantsPerson', true), is('imported', true),
          is('assignee', PERSON), is('type', 'incident'), is('category', CATEGORY), is('priority', 'low'),
        ),
        search: 'VPN & mail', sort: 'due', showMerged: true, siteId: SITE,
      }),
    ).toBe(
      `statusGroup=open&search=VPN+%26+mail&priority=low&categoryId=${CATEGORY}&ticketType=incident&assignee=${PERSON}&sort=due&showMerged=true` +
        `&imported=true&wantsPerson=true&unreadReplies=true&waitingForTechnician=true&siteId=${SITE}`,
    );
  });

  it('keeps the queue tab, and its own sort until one is chosen', () => {
    expect(query({ tab: 'mine' })).toBe('statusGroup=open&assignee=me');
    expect(query({ tab: 'closed' })).toBe('statusGroup=closed&sort=newest');
    expect(query({ tab: 'closed', sort: 'oldest' })).toBe('statusGroup=closed&sort=oldest');
    expect(query({ tab: 'archived' })).toBe('deleted=only');
  });
});

it('every field on offer has one value for each ticket', () => {
  for (const { key } of ticketFilterFields(t as Parameters<typeof ticketFilterFields>[0])) expect(holdsOne(key), key).toBe(true);
});

describe('ticketFilterSupports', () => {
  it('refuses a second value where the endpoint takes one', () => {
    for (const [field, a, b] of [['priority', 'high', 'low'], ['category', CATEGORY, PERSON], ['assignee', PERSON, CATEGORY]] as const) {
      expect(reasons('open', all({ field, operator: 'in', value: [a, b] } as FilterCondition))).toEqual(['0: tickets:ticketFilters.refused.notHere']);
      expect(reasons('open', all(is(field, a), is(field, b)))).toEqual(['1: tickets:ticketFilters.refused.twice']);
    }
    expect(reasons('open', all(is('type', 'incident'), is('type', 'change')))).toEqual(['1: tickets:ticketFilters.refused.twice']);
  });

  it.each(['mine', 'unassigned'] as const)(
    'on %s an assignee condition is not offered, and a link that carries one is held',
    (tab) => {
      const filter = all(is('assignee', PERSON));
      expect(reasons(tab, filter)).toEqual(['0: tickets:ticketsPage.assigneeLockedTitle']);
      expect(mayOffer(ticketFilterSupports(t, tab), null, withCondition(null, is('assignee', PERSON), holdsOne))).toBe(false);
      expect(mayOffer(ticketFilterSupports(t, tab), null, withCondition(null, is('priority', 'high'), holdsOne))).toBe(true);
    },
  );

  it.each(['open', 'breaching', 'closed', 'archived'] as const)('on %s an assignee condition is taken', (tab) => {
    expect(reasons(tab, all(is('assignee', PERSON)))).toEqual([]);
  });

  // The endpoint lets a status replace the tab's own: the tab would show tickets it does not hold.
  it.each([
    ['open', ['new', 'open', 'pending', 'on_hold']],
    ['mine', ['new', 'open', 'pending', 'on_hold']],
    ['unassigned', ['new', 'open', 'pending', 'on_hold']],
    ['breaching', ['new', 'open', 'pending', 'on_hold']],
    ['closed', ['resolved', 'closed']],
    ['archived', ['new', 'open', 'pending', 'on_hold', 'resolved', 'closed']],
  ] as const)('on %s only the statuses the tab holds can be asked for', (tab, own) => {
    for (const status of ['new', 'open', 'pending', 'on_hold', 'resolved', 'closed']) {
      expect(reasons(tab, all(is('status', status))), status).toEqual(
        (own as readonly string[]).includes(status) ? [] : ['0: tickets:ticketFilters.refused.statusNotInTab'],
      );
    }
  });

  // With unread replies asked for, the endpoint does not narrow an open tab to open tickets.
  it.each(['open', 'mine', 'unassigned', 'breaching'] as const)('on %s, unread replies can be narrowed to any status', (tab) => {
    for (const status of ['open', 'resolved', 'closed']) {
      expect(reasons(tab, all(is('unreadReplies', true), is('status', status))), status).toEqual([]);
      expect(reasons(tab, all(is('status', status), is('unreadReplies', true))), status).toEqual([]);
    }
  });

  it('on the closed tab, unread replies do not add the open statuses', () => {
    expect(reasons('closed', all(is('unreadReplies', true), is('status', 'open')))).toEqual(['1: tickets:ticketFilters.refused.statusNotInTab']);
  });

  it.each([
    ['a status that is not one', is('status', 'snoozed')],
    ['a device that is no id', is('device', 'WS-01')],
    ['a value the field does not have', is('priority', 'top')],
    ['a type that is not one', is('type', 'epic')],
    ['one bad type among good ones', { field: 'type', operator: 'in', value: ['change', 'epic'] } as FilterCondition],
    ['no type at all', { field: 'type', operator: 'in', value: [] } as unknown as FilterCondition],
    ['a category that is no id', is('category', 'hardware')],
    ['another operator', { field: 'priority', operator: 'notEquals', value: 'high' } as FilterCondition],
    ['a yes/no filter set to no', is('unreadReplies', false)],
    ['a field tickets do not have', is('osType', 'windows')],
    ['a name every object has', is('constructor', 'x')],
  ])('refuses %s', (_name, condition) => {
    expect(reasons('open', all(condition))).toEqual(['0: tickets:ticketFilters.refused.notHere']);
  });

  it('takes conditions joined with AND only', () => {
    const [a, b] = [is('priority', 'high'), is('unreadReplies', true)];
    const nested = 'tickets:ticketFilters.refused.nested';
    expect(reasons('open', { operator: 'OR', conditions: [a, b] })).toEqual([`0: ${nested}`, `1: ${nested}`]);
    expect(reasons('open', all(a, all(b)))).toEqual([`1.0: ${nested}`]);
    expect(reasons('open', { operator: 'OR', conditions: [a] })).toEqual([]);
  });
});

describe('normalizeTicketFilter', () => {
  it('holds a yes/no filter as true, also when a picker wrote the text', () => {
    expect(normalizeTicketFilter(all(is('imported', 'true'), is('priority', 'high')))).toEqual(all(is('imported', true), is('priority', 'high')));
    expect(normalizeTicketFilter(null)).toBeNull();
  });
});

