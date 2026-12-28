import { describe, expect, it } from 'vitest';
import { DIGEST_REVIEW_MAX, mobileDeepLink, parseWispDeepLink, webCheckInLink, webDeepLink, webReviewLink } from './nudgeLinks';

const T = '3f2a1c9e-7b4d-4e8f-9a01-2b3c4d5e6f70';
const C = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';

describe('nudgeLinks', () => {
  it('builds the mobile link with and without a concern', () => {
    expect(mobileDeepLink('t1', 'c1')).toBe('breeze://wisp/thread/t1?concern=c1');
    expect(mobileDeepLink('t1', null)).toBe('breeze://wisp/thread/t1');
  });

  it('builds the web link with the concern in the hash', () => {
    expect(webDeepLink('t1', null)).toBe('/ai/wisp/thread/t1');
    expect(webDeepLink('t1', 'c1')).toBe('/ai/wisp/thread/t1#concern=c1');
  });

  it('webCheckInLink formats /ai/wisp/thread/<t>#checkin=<c>', () => {
    expect(webCheckInLink('t1', 'c1')).toBe('/ai/wisp/thread/t1#checkin=c1');
    expect(webCheckInLink(T, C).startsWith('/')).toBe(true);
  });

  it('the web link satisfies the user_notifications relative-link CHECK', () => {
    const link = webDeepLink(T, C);
    expect(link.startsWith('/')).toBe(true);
    expect(link.startsWith('//')).toBe(false);
  });

  it('parses both forms and rejects anything else', () => {
    expect(parseWispDeepLink('breeze://wisp/thread/t1?concern=c1')).toEqual({ threadId: 't1', concernId: 'c1' });
    expect(parseWispDeepLink('/ai/wisp/thread/t1#concern=c1')).toEqual({ threadId: 't1', concernId: 'c1' });
    expect(parseWispDeepLink('/ai/wisp/thread/t1')).toEqual({ threadId: 't1', concernId: null });
    expect(parseWispDeepLink('breeze://wisp/thread/t1')).toEqual({ threadId: 't1', concernId: null });
    expect(parseWispDeepLink('/tickets/1')).toBeNull();
    expect(parseWispDeepLink('breeze://wisp/thread/')).toBeNull();
    expect(parseWispDeepLink('')).toBeNull();
  });

  it('round-trips uuid ids through both forms', () => {
    expect(parseWispDeepLink(mobileDeepLink(T, C))).toEqual({ threadId: T, concernId: C });
    expect(parseWispDeepLink(webDeepLink(T, C))).toEqual({ threadId: T, concernId: C });
    expect(parseWispDeepLink(webDeepLink(T, null))).toEqual({ threadId: T, concernId: null });
  });

  it('rejects path smuggling and foreign hosts', () => {
    expect(parseWispDeepLink('/ai/wisp/thread/t1/../../admin')).toBeNull();
    expect(parseWispDeepLink('https://evil.example/ai/wisp/thread/t1')).toBeNull();
    expect(parseWispDeepLink('breeze://other/thread/t1')).toBeNull();
    expect(parseWispDeepLink('/ai/wisp/thread/t%2F1')).toBeNull();
  });

  describe('webReviewLink (#12956 W01, the digest Open link)', () => {
    const id = (i: number) => `00000000-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`;

    it('builds a review link of at most 10 valid ids', () => {
      const ids = Array.from({ length: 12 }, (_, i) => id(i));
      const link = webReviewLink(T, [...ids, '../x']);
      expect(DIGEST_REVIEW_MAX).toBe(10);
      expect(link.startsWith(`/ai/wisp/thread/${T}#review=`)).toBe(true);
      expect(link.split('#review=')[1]!.split(',')).toEqual(ids.slice(0, 10));
      expect(link).not.toContain('..');
      expect(link.length).toBeLessThanOrEqual(500);
    });

    it('keeps the given order, drops malformed ids before counting, and dedupes', () => {
      const link = webReviewLink(T, [id(2), '../x', id(1), 'a,b', id(2), '', 'c%2F', id(3)]);
      expect(link).toBe(`/ai/wisp/thread/${T}#review=${id(2)},${id(1)},${id(3)}`);
    });

    it('falls back to the bare thread link when no valid id remains', () => {
      expect(webReviewLink(T, [])).toBe(webDeepLink(T, null));
      expect(webReviewLink(T, ['../x', 'a b'])).toBe(`/ai/wisp/thread/${T}`);
    });

    it('never exceeds 500 characters, even with 10 max-length ids (it keeps a prefix of them)', () => {
      const ids = 'abcdefghij'.split('').map((c) => c.repeat(64));
      const link = webReviewLink('t'.repeat(64), ids);
      expect(link.length).toBeLessThanOrEqual(500);
      const kept = link.split('#review=')[1]!.split(',');
      expect(kept.length).toBeGreaterThan(0);
      expect(kept).toEqual(ids.slice(0, kept.length));
    });

    it('refuses a malformed thread id (it would smuggle a path)', () => {
      expect(() => webReviewLink('t1/../../admin', [id(1)])).toThrow(/thread id/);
      expect(() => webReviewLink('', [id(1)])).toThrow(/thread id/);
    });

    it('the review link satisfies the relative-link CHECK', () => {
      const link = webReviewLink(T, [C]);
      expect(link.startsWith('/')).toBe(true);
      expect(link.startsWith('//')).toBe(false);
    });
  });
});
