import { describe, expect, it } from 'vitest';
import { encodeScansHash, parseScansHash, writeScansHash } from './scansHash';

const GROUP = '3f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';

describe('parseScansHash', () => {
  it('defaults to the scans tab with no group', () => {
    expect(parseScansHash('')).toEqual({ tab: 'scans', group: null });
    expect(parseScansHash('#')).toEqual({ tab: 'scans', group: null });
    expect(parseScansHash('nonsense')).toEqual({ tab: 'scans', group: null });
  });

  it('reads the two tabs, with or without the leading #', () => {
    expect(parseScansHash('sweeps').tab).toBe('sweeps');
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
    expect(parseScansHash(`#scans&group=${GROUP}`)).toEqual({ tab: 'scans', group: null });
  });

  it('knows no Threats tab: its old address is moved on by the page', () => {
    expect(parseScansHash('#threats')).toEqual({ tab: 'scans', group: null });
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
    expect(encodeScansHash({ tab: 'sweeps', group: null, view: { state: 'ended' } })).toBe('#sweeps');
    expect(parseScansHash('#sweeps&state=ended').view).toBeUndefined();
  });
});

describe('encodeScansHash', () => {
  it('writes exactly the bare tab when no group is set', () => {
    expect(encodeScansHash({ tab: 'scans', group: null })).toBe('#scans');
    expect(encodeScansHash({ tab: 'sweeps', group: null })).toBe('#sweeps');
  });

  it('writes the group after the sweeps tab and round-trips', () => {
    const hash = encodeScansHash({ tab: 'sweeps', group: GROUP });
    expect(hash).toBe(`#sweeps&group=${GROUP}`);
    expect(parseScansHash(hash)).toEqual({ tab: 'sweeps', group: GROUP });
  });

  it('drops the group for any other tab', () => {
    expect(encodeScansHash({ tab: 'scans', group: GROUP })).toBe('#scans');
  });
});

describe('writeScansHash', () => {
  it('writes the state over its own keys, and keeps every other', () => {
    expect(writeScansHash('#scans&page=2&other=1&sweeps.page=3', { tab: 'sweeps', group: GROUP })).toBe(`#sweeps&group=${GROUP}&other=1&sweeps.page=3`);
  });
});
