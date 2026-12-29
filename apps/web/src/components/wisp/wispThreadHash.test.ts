import { describe, expect, it } from 'vitest';
import {
  REVIEW_MAX,
  checkInIdFromHash,
  checkInIdFromLink,
  concernIdFromHash,
  hashForConcern,
  hashForReview,
  parseReviewHash,
  reviewIdsFromLink,
} from './wispThreadHash';

describe('wispThreadHash', () => {
  it('round-trips the concern hash', () => {
    expect(concernIdFromHash('#concern=c1')).toBe('c1');
    expect(concernIdFromHash('')).toBeNull();
    expect(hashForConcern('c1')).toBe('#concern=c1');
    expect(hashForConcern(null)).toBe('');
    expect(concernIdFromHash(hashForConcern('a b/c'))).toBe('a b/c');
  });

  it('ignores other hashes, an empty id and malformed percent-encoding', () => {
    expect(concernIdFromHash('#intent-1')).toBeNull();
    expect(concernIdFromHash('#concern=')).toBeNull();
    expect(concernIdFromHash('#concern=%E0%A4%A')).toBeNull();
  });

  it('checkInIdFromHash reads #checkin= and rejects other hashes and bad encoding', () => {
    expect(checkInIdFromHash('#checkin=ci-1')).toBe('ci-1');
    expect(checkInIdFromHash('#checkin=a%20b')).toBe('a b');
    expect(checkInIdFromHash('#concern=ci-1')).toBeNull();
    expect(checkInIdFromHash('')).toBeNull();
    expect(checkInIdFromHash('#checkin=')).toBeNull();
    expect(checkInIdFromHash('#checkin=%E0%A4%A')).toBeNull();
  });

  it('checkInIdFromLink reads the fragment of /ai/wisp/thread/<t>#checkin=<c>', () => {
    expect(checkInIdFromLink('/ai/wisp/thread/th-1#checkin=ci-1')).toBe('ci-1');
    expect(checkInIdFromLink('/ai/wisp/thread/th-1#concern=c-1')).toBeNull();
    expect(checkInIdFromLink('/ai/wisp/thread/th-1')).toBeNull();
    expect(checkInIdFromLink(null)).toBeNull();
    expect(checkInIdFromLink('')).toBeNull();
  });
});

describe('review hash', () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `c${i + 1}`);

  it('REVIEW_MAX is 10', () => {
    expect(REVIEW_MAX).toBe(10);
  });

  it('reads ids in order', () => {
    expect(parseReviewHash('#review=a,b,c')).toEqual(['a', 'b', 'c']);
    expect(parseReviewHash('#review=a_B-1')).toEqual(['a_B-1']);
  });

  it('collapses repeats before the cap', () => {
    expect(parseReviewHash('#review=a,a,b')).toEqual(['a', 'b']);
    const withRepeats = `#review=${[...ids(9), 'c1', 'c1', 'c10', 'c11'].join(',')}`;
    expect(parseReviewHash(withRepeats)).toEqual(ids(10));
  });

  it('caps at REVIEW_MAX', () => {
    expect(parseReviewHash(`#review=${ids(12).join(',')}`)).toEqual(ids(10));
  });

  it('drops malformed and empty segments but keeps the valid ones', () => {
    expect(parseReviewHash('#review=a,../x,b')).toEqual(['a', 'b']);
    expect(parseReviewHash('#review=a,,b')).toEqual(['a', 'b']);
    expect(parseReviewHash('#review=a,b,')).toEqual(['a', 'b']);
  });

  it('is null for anything that is not a #review= hash or has no valid id', () => {
    for (const h of ['', '#review=', '#review=,', '#concern=x', '#needs-you', '#reviewx=a', 'review=a', '#Review=a']) {
      expect(parseReviewHash(h), h).toBeNull();
    }
  });

  it('does not decode and rejects unsafe segments', () => {
    expect(parseReviewHash('#review=a%2Cb')).toBeNull();
    expect(parseReviewHash('#review=<script>')).toBeNull();
    expect(parseReviewHash('#review=a b')).toBeNull();
  });

  it('keeps a 64-char id and drops a 65-char id', () => {
    const ok = 'x'.repeat(64);
    expect(parseReviewHash(`#review=${ok}`)).toEqual([ok]);
    expect(parseReviewHash(`#review=${'x'.repeat(65)},b`)).toEqual(['b']);
    expect(parseReviewHash(`#review=${'x'.repeat(65)}`)).toBeNull();
  });

  it('ignores a hash longer than 600 characters entirely', () => {
    const prefix = '#review=a,b,';
    const long = prefix + 'c'.repeat(601 - prefix.length);
    expect(long.length).toBe(601);
    expect(parseReviewHash(long)).toBeNull();
    const prefix2 = '#review=a,b,';
    const atLimit = prefix2 + ids(1).join('') + ','.repeat(600 - prefix2.length - 2);
    expect(atLimit.length).toBe(600);
    expect(parseReviewHash(atLimit)).toEqual(['a', 'b', 'c1']);
  });

  it('hashForReview applies the same rule, dedupe and cap, and round-trips', () => {
    expect(hashForReview(['a', 'b'])).toBe('#review=a,b');
    expect(hashForReview([])).toBe('');
    expect(hashForReview(['../x'])).toBe('');
    expect(hashForReview(['a', '../x', 'a', 'b'])).toBe('#review=a,b');
    expect(hashForReview(ids(12))).toBe(`#review=${ids(10).join(',')}`);
    expect(parseReviewHash(hashForReview(ids(7)))).toEqual(ids(7));
  });

  it('reviewIdsFromLink reads the fragment of a post link', () => {
    expect(reviewIdsFromLink('/ai/wisp/thread/t1#review=a,b')).toEqual(['a', 'b']);
    expect(reviewIdsFromLink('/ai/wisp/thread/t1')).toBeNull();
    expect(reviewIdsFromLink('/ai/wisp/thread/t1#concern=a')).toBeNull();
    expect(reviewIdsFromLink(null)).toBeNull();
  });
});
