import { describe, expect, it } from 'vitest';
import { encodeScansHash, parseScansHash, adoptScansLink, writeScansHash } from './scansHash';

const GROUP = '3f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';

describe('parseScansHash', () => {
  it('defaults to the scans tab with no group', () => {
    expect(parseScansHash('')).toEqual({ tab: 'scans', group: null });
    expect(parseScansHash('#')).toEqual({ tab: 'scans', group: null });
    expect(parseScansHash('nonsense')).toEqual({ tab: 'scans', group: null });
  });

  it('reads the three tabs, with or without the leading #', () => {
    expect(parseScansHash('threats').tab).toBe('threats');
    expect(parseScansHash('#sweeps').tab).toBe('sweeps');
    expect(parseScansHash('#scans').tab).toBe('scans');
  });

  it('reads the group on the sweeps tab', () => {
    expect(parseScansHash(`#sweeps&group=${GROUP}`)).toEqual({ tab: 'sweeps', group: GROUP });
    expect(parseScansHash(`sweeps&group=${GROUP}`)).toEqual({ tab: 'sweeps', group: GROUP });
  });

  it('ignores a malformed group and unknown keys', () => {
    expect(parseScansHash('#sweeps&group=not-a-guid')).toEqual({ tab: 'sweeps', group: null });
    expect(parseScansHash(`#sweeps&other=1&group=${GROUP}`).group).toBe(GROUP);
  });

  it('keeps a group only on the sweeps tab', () => {
    expect(parseScansHash(`#threats&group=${GROUP}`)).toEqual({ tab: 'threats', group: null });
  });
});

describe('the filters and pages of the Scans tab', () => {
  const asOf = '2026-06-20T10:00:00.000Z';

  it('round-trip, and are left out when they are the default', () => {
    const view = { state: 'ended' as const, device: GROUP, page: 3, asOf, active: 2 };
    const hash = encodeScansHash({ tab: 'scans', group: null, view });
    expect(parseScansHash(hash)).toEqual({ tab: 'scans', group: null, view });
    expect(encodeScansHash({ tab: 'scans', group: null, view: { page: 1, active: 1 } })).toBe('#scans');
  });

  it('ignore what they do not know, and a moment without a later page', () => {
    for (const bad of ['state=done', 'device=pc-1', 'page=0', 'asOf=yesterday&page=x', `asOf=${asOf}`, 'active=-1']) {
      expect(parseScansHash(`#scans&${bad}`), bad).toEqual({ tab: 'scans', group: null });
    }
    expect(parseScansHash('#scans&page=2&asOf=yesterday')).toEqual({ tab: 'scans', group: null, view: { page: 2 } });
  });

  it('belong to that tab alone', () => {
    expect(encodeScansHash({ tab: 'threats', group: null, view: { state: 'ended' } })).toBe('#threats');
    expect(parseScansHash('#threats&state=ended').view).toBeUndefined();
  });
});

describe('encodeScansHash', () => {
  it('writes exactly the bare tab when no group is set', () => {
    expect(encodeScansHash({ tab: 'threats', group: null })).toBe('#threats');
    expect(encodeScansHash({ tab: 'scans', group: null })).toBe('#scans');
    expect(encodeScansHash({ tab: 'sweeps', group: null })).toBe('#sweeps');
  });

  it('writes the group after the sweeps tab and round-trips', () => {
    const hash = encodeScansHash({ tab: 'sweeps', group: GROUP });
    expect(hash).toBe(`#sweeps&group=${GROUP}`);
    expect(parseScansHash(hash)).toEqual({ tab: 'sweeps', group: GROUP });
  });

  it('drops the group for any other tab', () => {
    expect(encodeScansHash({ tab: 'threats', group: GROUP })).toBe('#threats');
  });

  it('keeps the page of the threat list, also while a threat is open', () => {
    const threat = '4f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';
    expect(encodeScansHash({ tab: 'threats', group: null, page: 2 })).toBe('#threats&page=2');
    expect(encodeScansHash({ tab: 'threats', group: null, page: 1 })).toBe('#threats');
    expect(encodeScansHash({ tab: 'scans', group: null, page: 2 })).toBe('#scans');
    expect(parseScansHash('#threats&page=2')).toEqual({ tab: 'threats', group: null, page: 2 });
    expect(parseScansHash(encodeScansHash({ tab: 'threats', group: null, page: 2, threat }))).toMatchObject({ page: 2, threat });
    for (const bad of ['#threats&page=0', '#threats&page=-1', '#threats&page=x', '#scans&page=2']) {
      expect(parseScansHash(bad).page).toBeUndefined();
    }
  });
});

describe('adoptScansLink', () => {
  const LIST = 'threats.filters=abc&threats.q=emo';
  const T1 = '4f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';
  it.each([
    ['a threat keeps the list and its page', `#threats&threat=${T1}`, `#threats&page=2&${LIST}`, `#threats&threat=${T1}&page=2&${LIST}`],
    ['a sweep keeps the list, not the page', `#sweeps&group=${GROUP}`, `#threats&page=2&${LIST}`, `#sweeps&group=${GROUP}&${LIST}`],
    ['the list itself shows what it says', '#threats', `#threats&${LIST}`, '#threats'],
    ['a link with a filter shows that one', '#threats&threats.q=x', `#threats&${LIST}`, '#threats&threats.q=x'],
    ['nothing to keep', '#sweeps', '#threats', '#sweeps'],
    ['an anchor of the document is no address of the page', '#main-content', `#threats&${LIST}`, '#main-content'],
  ])('%s', (_name, hash, before, expected) => {
    expect(adoptScansLink(hash, before)).toBe(expected);
  });
});

describe('writeScansHash', () => {
  it('writes the state over its own keys, and keeps every other', () => {
    expect(writeScansHash('#threats&page=2&other=1&threats.q=emo', { tab: 'sweeps', group: GROUP })).toBe(`#sweeps&group=${GROUP}&other=1&threats.q=emo`);
  });
});
