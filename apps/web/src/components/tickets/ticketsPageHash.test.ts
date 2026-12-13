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
    const hash = hashFor('T-2026-0001', 'newest', 'problem', true, true, true);
    expect(hash).toBe('#T-2026-0001&sort=newest&type=problem&merged=1&imported=1&wantsPerson=1');
    expect(parseQueueHash(hash.slice(1))).toEqual({
      selection: 'T-2026-0001', sort: 'newest', type: 'problem', showMerged: true, importedOnly: true, wantsPerson: true,
    });
    expect(parseQueueHash('type=change&wantsPerson=1')).toEqual({
      selection: null, sort: 'triage', type: 'change', showMerged: false, importedOnly: false, wantsPerson: true,
    });
  });

  it('round trips: off writes no segment, on writes one', () => {
    expect(hashFor(null, 'triage')).toBe('');
    expect(hashFor(null, 'triage', null, false, false, true)).toBe('#wantsPerson=1');
    const q = parseQueueHash('wantsPerson=1');
    expect(hashFor(q.selection, q.sort, q.type || null, q.showMerged, q.importedOnly, q.wantsPerson)).toBe('#wantsPerson=1');
  });
});
