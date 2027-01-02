import { describe, expect, it } from 'vitest';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import { DEFAULT_QUEUE_HASH, canonicalQueueHash, hashAcrossOrgSwitch, hashFor, parseQueueHash } from './ticketsPageHash';

const is = (field: string, value: unknown) => ({ field, operator: 'equals', value }) as FilterCondition;
const all = (...conditions: FilterCondition[]): FilterConditionGroup => ({ operator: 'AND', conditions });
const filters = (...conditions: FilterCondition[]) => `filters=${encodeListFilter(all(...conditions))}`;

describe('the queue hash', () => {
  it('filters= and q= are never read as a ticket number', () => {
    const filter = all(is('priority', 'high'));
    expect(parseQueueHash(`T-1&filters=${encodeListFilter(filter)}&q=paper%20jam`)).toEqual({
      ...DEFAULT_QUEUE_HASH, selection: 'T-1', filter, search: 'paper jam',
    });
    expect(parseQueueHash('q=&filters=')).toEqual(DEFAULT_QUEUE_HASH);
  });

  it('a rewrite keeps filters and q', () => {
    const q = { ...DEFAULT_QUEUE_HASH, selection: 'T-1', filter: all(is('type', 'change')), search: 'a, b & c=d', sort: 'due' as const, queue: 'mine' as const };
    expect(parseQueueHash(hashFor(q).slice(1))).toEqual(q);
  });

  it('keeps a key it does not know, as it is spelled, and never reads it as a ticket', () => {
    const q = parseQueueHash('T-1&mode=a%2Fb&sort=due&x=');
    expect(q).toMatchObject({ selection: 'T-1', sort: 'due' });
    expect(hashFor(q)).toBe('#T-1&sort=due&mode=a%2Fb&x=');
  });

  it('keeps a filter that cannot be read, so that it holds the list', () => {
    const q = parseQueueHash('filters=garbage');
    expect(q).toMatchObject({ selection: null, filter: null, unreadableFilter: 'garbage' });
    expect(hashFor(q)).toBe('#filters=garbage');
  });

  it.each(['mine', 'unassigned', 'open', 'breaching', 'closed', 'review', 'archived'] as const)('carries the queue tab %s', (queue) => {
    expect(parseQueueHash(`queue=${queue}`)).toEqual({ ...DEFAULT_QUEUE_HASH, queue });
    expect(hashFor({ selection: null, queue })).toBe(`#queue=${queue}`);
  });

  it('names no queue without the key, or for a tab that is none', () => {
    expect(parseQueueHash('T-1').queue).toBeUndefined();
    expect(parseQueueHash('queue=urgent').queue).toBeUndefined();
  });

  it.each(['newest', 'oldest', 'updated', 'due'] as const)('reads sort=%s, and writes it back', (sort) => {
    expect(parseQueueHash(`sort=${sort}`)).toEqual({ ...DEFAULT_QUEUE_HASH, sort });
    expect(hashFor({ selection: null, sort })).toBe(`#sort=${sort}`);
  });

  it('reads merged=1, a toggle of its own and no filter', () => {
    expect(parseQueueHash('merged=1')).toEqual({ ...DEFAULT_QUEUE_HASH, showMerged: true });
    expect(hashFor({ selection: null, showMerged: true })).toBe('#merged=1');
    expect(parseQueueHash('merged=true').showMerged).toBe(false);
  });

  it('keeps a bare ticket link as it is', () => {
    expect(hashFor(DEFAULT_QUEUE_HASH)).toBe('');
    expect(hashFor({ selection: 'T-2026-0001' })).toBe('#T-2026-0001');
    expect(hashFor({ selection: 'T-2026-0001', comment: 'c1' })).toBe('#T-2026-0001&comment=c1');
    expect(parseQueueHash('T-2026-0001&comment=c1')).toEqual({ ...DEFAULT_QUEUE_HASH, selection: 'T-2026-0001', comment: 'c1' });
  });
});

describe('the tab of the open ticket', () => {
  it('reads and writes tab=details, and nothing for the conversation', () => {
    const q = { ...DEFAULT_QUEUE_HASH, selection: 'T-1', ticketTab: 'details' as const };
    expect(parseQueueHash('T-1&tab=details')).toEqual(q);
    expect(parseQueueHash('tab=details&T-1')).toEqual(q);
    expect(hashFor(q)).toBe('#T-1&tab=details');
    expect(hashFor({ selection: 'T-1' })).toBe('#T-1');
  });

  it.each(['tab=details', 'tab=conversation', 'tab=', 'tab=T-2', 'tab=T-2&tab=details'])('%s is never read as a ticket number', (tab) => {
    expect(parseQueueHash(tab).selection).toBeNull();
    expect(parseQueueHash(`T-1&${tab}`).selection).toBe('T-1');
  });

  it('a tab nobody knows is the conversation, and the next write drops it', () => {
    for (const tab of ['tab=conversation', 'tab=', 'tab=Details', 'tab=notes']) {
      expect(parseQueueHash(`T-1&${tab}&sort=due`)).toEqual({ ...DEFAULT_QUEUE_HASH, selection: 'T-1', sort: 'due' });
      expect(hashFor(parseQueueHash(`T-1&${tab}&sort=due`))).toBe('#T-1&sort=due');
    }
  });

  it('a link to a comment opens the conversation, whatever tab= says', () => {
    for (const hash of ['T-1&tab=details&comment=c1', 'T-1&comment=c1&tab=details']) {
      expect(parseQueueHash(hash)).toEqual({ ...DEFAULT_QUEUE_HASH, selection: 'T-1', comment: 'c1' });
    }
  });

  it('belongs to an open ticket: the board has none, nor has another organization', () => {
    expect(hashFor({ selection: null, ticketTab: 'details', sort: 'due' })).toBe('#sort=due');
    expect(hashAcrossOrgSwitch('#T-1&tab=details&sort=due')).toBe('sort=due');
  });

  it('a device belongs to one organization, a status to all', () => {
    const device = is('device', '55555555-5555-4555-8555-555555555555');
    expect(hashAcrossOrgSwitch(`#${filters(device, is('status', 'pending'))}`)).toBe(`filters=${encodeURIComponent(encodeListFilter(all(is('status', 'pending')))!)}`);
  });

  // Every form a link to the queue has: the same view with the tab as without.
  it.each([
    'T-1', 'T-1&queue=mine', 'T-1&sort=due', 'T-1&site=', 'T-1&site=not-a-uuid', 'T-1&q=vpn', 'T-1&merged=1', 'T-1&x=1',
    `T-1&${filters(is('priority', 'high'))}`, 'T-1&filters=garbage', 'T-1&type=problem', 'T-1&imported=1', 'T-1&wantsPerson=1',
    'T-1&unreadReplies=1', 'T-1&waitingForTechnician=1', 'T-1&type=banana',
    '33333333-3333-4333-8333-333333333333&sort=due',
  ])('%s opens the same view with tab=details', (hash) => {
    const plain = parseQueueHash(hash);
    const tabbed = parseQueueHash(`${hash}&tab=details`);
    expect(tabbed).toEqual({ ...plain, ticketTab: 'details' });
    expect(parseQueueHash(hashFor(tabbed).slice(1))).toEqual(tabbed);
    expect(canonicalQueueHash(hashFor(tabbed))).toBe(hashFor(tabbed));
  });
});

describe('links from before the filter bar', () => {
  it.each(['incident', 'service_request', 'problem', 'change'] as const)('translates type=%s', (type) => {
    expect(parseQueueHash(`type=${type}`)).toEqual({ ...DEFAULT_QUEUE_HASH, filter: all(is('type', type)) });
  });

  it.each(['imported', 'wantsPerson', 'unreadReplies', 'waitingForTechnician'])('translates %s=1, and takes 0 for off', (key) => {
    expect(parseQueueHash(`${key}=1`)).toEqual({ ...DEFAULT_QUEUE_HASH, filter: all(is(key, true)) });
    expect(parseQueueHash(`${key}=0`)).toEqual(DEFAULT_QUEUE_HASH);
    expect(parseQueueHash(`${key}=`)).toEqual(DEFAULT_QUEUE_HASH);
  });

  it.each(['type=banana', 'type=Incident', 'imported=true', 'wantsPerson=yes', 'unreadReplies=2', 'waitingForTechnician=x'])(
    'holds the list for %s, which nobody can read, beside keys that can be',
    (old) => {
      const q = parseQueueHash(`T-1&${old}&sort=due`);
      expect(q).toMatchObject({ selection: 'T-1', sort: 'due', filter: null, unreadableFilter: `old:${old}` });
      expect(parseQueueHash(hashFor(q).slice(1))).toEqual(q);
    },
  );

  it('joins several, and keeps everything that is no filter', () => {
    expect(parseQueueHash('T-1&site=&sort=due&type=problem&merged=1&unreadReplies=1&comment=c1')).toEqual({
      ...DEFAULT_QUEUE_HASH, selection: 'T-1', siteId: '', sort: 'due', showMerged: true, comment: 'c1',
      filter: all(is('type', 'problem'), is('unreadReplies', true)),
    });
  });

  it('gives an old link its one form, and leaves any other as it is', () => {
    expect(canonicalQueueHash('#T-1&type=problem&sort=due')).toBe(`#T-1&sort=due&${filters(is('type', 'problem'))}`);
    for (const same of ['', '#T-1', '#sort=due&T-1', '#site=', `#${filters(is('type', 'problem'))}`]) expect(canonicalQueueHash(same)).toBe(same);
  });
});

describe('site key (#14528, tickets on this site\'s devices)', () => {
  const SITE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

  it('parses site, never as the focus key', () => {
    expect(parseQueueHash(`site=${SITE}`)).toEqual({ ...DEFAULT_QUEUE_HASH, siteId: SITE });
    expect(parseQueueHash(`T-2026-0001&site=${SITE}&sort=newest`)).toEqual({
      ...DEFAULT_QUEUE_HASH, selection: 'T-2026-0001', siteId: SITE, sort: 'newest',
    });
  });

  it('keeps a malformed or empty site key as it is spelled, so it is never dropped', () => {
    expect(parseQueueHash('site=not-a-uuid')).toMatchObject({ selection: null, siteId: 'not-a-uuid' });
    expect(parseQueueHash('site=')).toMatchObject({ selection: null, siteId: '' });
    expect(hashFor(parseQueueHash('site='))).toBe('#site=');
  });

  it('has no site by default and writes none without one', () => {
    expect(parseQueueHash('').siteId).toBeUndefined();
    expect(parseQueueHash('T-2026-0001').siteId).toBeUndefined();
  });

  it('round trips with the focus key and filters', () => {
    const q = { ...DEFAULT_QUEUE_HASH, selection: 'T-2026-0001', siteId: SITE, sort: 'due' as const, filter: all(is('type', 'problem')) };
    expect(hashFor(q)).toBe(`#T-2026-0001&site=${SITE}&sort=due&${filters(is('type', 'problem'))}`);
    expect(parseQueueHash(hashFor(q).slice(1))).toEqual(q);
  });
});

describe('a switch of the organization', () => {
  const [ID, SITE_KEY] = ['11111111-1111-4111-8111-111111111111', '33333333-3333-4333-8333-333333333333'];
  const cond = (field: string, value: unknown) => ({ field, operator: 'equals', value }) as FilterCondition;
  const param = (conditions: FilterConditionGroup['conditions'], operator: 'AND' | 'OR' = 'AND') => `filters=${encodeListFilter({ operator, conditions })}`;

  it('keeps the tab, the sort, the search, Show merged and what means the same elsewhere', () => {
    const own = [cond('priority', 'high'), cond('type', 'change'), cond('unreadReplies', true), cond('waitingForTechnician', true), cond('wantsPerson', true), cond('imported', true)];
    const kept = `queue=mine&sort=due&${param(own)}&q=vpn&merged=1`;
    expect(hashAcrossOrgSwitch(`#T-1&site=${SITE_KEY}&queue=mine&sort=due&${param([cond('category', ID), ...own, cond('assignee', ID)])}&q=vpn&merged=1&x=1&comment=c1`)).toBe(kept);
  });

  it('keeps nothing when all of it belongs to the organization', () => {
    expect(hashAcrossOrgSwitch(`#T-1&site=${SITE_KEY}&${param([cond('category', ID), cond('assignee', ID)])}`)).toBeNull();
    expect(hashAcrossOrgSwitch('')).toBeNull();
  });

  it('takes the short form of an old link', () => {
    expect(hashAcrossOrgSwitch('#type=incident')).toBe(param([cond('type', 'incident')]));
  });

  it('a filter that holds the list goes on holding it', () => {
    expect(hashAcrossOrgSwitch('#filters=garbage')).toBe('filters=garbage');
    const either = param([cond('category', ID), cond('priority', 'high')], 'OR');
    expect(hashAcrossOrgSwitch(`#${either}`)).toBe(either);
  });
});

describe('the page and the page size', () => {
  it('reads and writes page= and size=, and names neither the first page nor the usual size', () => {
    expect(parseQueueHash('queue=mine&page=3&size=25')).toEqual({ ...DEFAULT_QUEUE_HASH, queue: 'mine', page: 3, pageSize: 25 });
    expect(hashFor({ selection: null, queue: 'mine', page: 3, pageSize: 25 })).toBe('#queue=mine&page=3&size=25');
    expect(hashFor({ selection: null, page: 1, pageSize: 100 })).toBe('');
  });

  it.each(['page=0', 'page=-2', 'page=x', 'page=1.5', 'page=', 'size=7', 'size=200', 'size='])('%s is the first page, of the usual size', (bad) => {
    expect(parseQueueHash(bad)).toEqual(DEFAULT_QUEUE_HASH);
  });

  it('another organization starts at its first page, with the same size', () => {
    expect(hashAcrossOrgSwitch('#queue=mine&page=3&size=25')).toBe('queue=mine&size=25');
  });
});

describe('what a link asks for on the ticket', () => {
  it.each(['reply', 'resolve'] as const)('reads and writes do=%s', (action) => {
    expect(parseQueueHash(`T-1&do=${action}`)).toEqual({ ...DEFAULT_QUEUE_HASH, selection: 'T-1', action });
    expect(hashFor({ selection: 'T-1', action })).toBe(`#T-1&do=${action}`);
  });

  it('asks for nothing with a word it does not know', () => {
    expect(parseQueueHash('T-1&do=delete')).toEqual({ ...DEFAULT_QUEUE_HASH, selection: 'T-1' });
  });

  it('is left behind in another organization', () => {
    expect(hashAcrossOrgSwitch('#T-1&do=reply&sort=due')).toBe('sort=due');
  });
});
