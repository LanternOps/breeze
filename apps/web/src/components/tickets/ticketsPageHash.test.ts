import { describe, expect, it } from 'vitest';
import { DEFAULT_QUEUE_HASH, hashFor, parseHash, parseQueueHash } from './ticketsPageHash';

describe('ticketsPageHash wantsPerson (#13240 W07)', () => {
  it('reads wantsPerson=1 as the filter, never as a selection', () => {
    expect(parseHash('wantsPerson=1')).toMatchObject({ selection: null, wantsPerson: true });
    expect(parseHash('wantsPerson=0')).toMatchObject({ selection: null, wantsPerson: false });
    expect(parseHash('T-2026-0001')).toMatchObject({ selection: 'T-2026-0001', wantsPerson: false });
    expect(DEFAULT_QUEUE_HASH.wantsPerson).toBe(false);
  });

  it('combines with the focus key, sort, type, merged and imported', () => {
    const hash = hashFor({ selection: 'T-2026-0001', sort: 'newest', type: 'problem', showMerged: true, importedOnly: true, wantsPerson: true });
    expect(hash).toBe('#T-2026-0001&sort=newest&type=problem&merged=1&imported=1&wantsPerson=1');
    expect(parseQueueHash(hash.slice(1))).toEqual({
      ...DEFAULT_QUEUE_HASH,
      selection: 'T-2026-0001', sort: 'newest', type: 'problem', showMerged: true, importedOnly: true, wantsPerson: true,
    });
    expect(parseQueueHash('type=change&wantsPerson=1')).toEqual({
      ...DEFAULT_QUEUE_HASH,
      selection: null, sort: 'triage', type: 'change', showMerged: false, importedOnly: false, wantsPerson: true,
    });
  });

  it('round trips: off writes no segment, on writes one', () => {
    expect(hashFor({ selection: null, sort: 'triage' })).toBe('');
    expect(hashFor({ selection: null, wantsPerson: true })).toBe('#wantsPerson=1');
    const q = parseQueueHash('wantsPerson=1');
    expect(hashFor(q)).toBe('#wantsPerson=1');
  });
});

describe('reply filters and comment anchors', () => {
  it('round-trips in queue order', () => {
    const q = {
      selection: 'T-2026-0001', sort: 'due', type: 'problem', showMerged: true, importedOnly: true,
      wantsPerson: true, unreadReplies: true, waitingForTechnician: true, comment: 'c1',
    } as const;
    const hash = hashFor(q);
    expect(hash).toBe('#T-2026-0001&sort=due&type=problem&merged=1&imported=1&wantsPerson=1&unreadReplies=1&waitingForTechnician=1&comment=c1');
    expect(parseQueueHash(hash.slice(1))).toEqual(q);
  });

  it('never treats reply segments as focus, even when disabled or empty', () => {
    expect(parseHash('unreadReplies=1&waitingForTechnician=1&comment=c1')).toMatchObject({
      selection: null, unreadReplies: true, waitingForTechnician: true, comment: 'c1',
    });
    expect(parseQueueHash('unreadReplies=0&waitingForTechnician=0&comment=')).toEqual(DEFAULT_QUEUE_HASH);
  });

  it('keeps default and bare ticket hashes unchanged', () => {
    expect(DEFAULT_QUEUE_HASH).toMatchObject({ unreadReplies: false, waitingForTechnician: false, comment: null });
    expect(hashFor(DEFAULT_QUEUE_HASH)).toBe('');
    expect(hashFor({ selection: 'T-2026-0001' })).toBe('#T-2026-0001');
    expect(parseQueueHash('T-2026-0001')).toEqual({ ...DEFAULT_QUEUE_HASH, selection: 'T-2026-0001' });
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
    expect(hashFor({ selection: 'T-2026-0001' })).toBe('#T-2026-0001');
  });

  it('round trips with the focus key and filters', () => {
    const hash = hashFor({ selection: 'T-2026-0001', siteId: SITE, sort: 'due', type: 'problem' });
    expect(hash).toBe(`#T-2026-0001&site=${SITE}&sort=due&type=problem`);
    expect(parseQueueHash(hash.slice(1))).toEqual({
      ...DEFAULT_QUEUE_HASH, selection: 'T-2026-0001', siteId: SITE, sort: 'due', type: 'problem',
    });
  });
});
