import { describe, expect, it } from 'vitest';
import { classifyDraftSend, draftEditSimilarity, normalizeDraftText } from './ticketDraftOutcome';

describe('normalizeDraftText', () => {
  it('folds CRLF and CR to LF and trims', () => {
    expect(normalizeDraftText('  a\r\nb\rc \n')).toBe('a\nb\nc');
  });
});

describe('classifyDraftSend', () => {
  it('treats trailing whitespace and CRLF as unedited', () => {
    expect(classifyDraftSend('Hi,\nwhich printer?', '  Hi,\r\nwhich printer?\n')).toEqual({ outcome: 'sent_unedited', editSimilarity: null });
  });

  it('treats a one-word change as edited, with a high but sub-1 similarity', () => {
    const r = classifyDraftSend('Please restart the print spooler now', 'Please do not restart the print spooler now');
    expect(r.outcome).toBe('sent_edited');
    expect(r.editSimilarity).toBeGreaterThan(0.5);
    expect(r.editSimilarity).toBeLessThan(1);
  });

  it('a case-only change is edited at similarity 1', () => {
    expect(classifyDraftSend('restart it', 'Restart it')).toEqual({ outcome: 'sent_edited', editSimilarity: 1 });
  });

  it('an inner whitespace change is edited (only CRLF and the ends are normalised)', () => {
    expect(classifyDraftSend('a  b', 'a b').outcome).toBe('sent_edited');
  });

  it('a full rewrite scores 0', () => {
    expect(classifyDraftSend('alpha beta gamma', 'delta epsilon zeta').editSimilarity).toBe(0);
  });
});

describe('draftEditSimilarity', () => {
  it('single-word texts fall back to unigrams', () => {
    expect(draftEditSimilarity('Thanks', 'Thanks!')).toBe(0);
    expect(draftEditSimilarity('Thanks', 'thanks')).toBe(1);
  });

  it('counts repeated bigrams as a multiset', () => {
    // bigrams: {a b:2, b a:1} vs {a b:1}; overlap 1; 2*1/(3+1) = 0.5
    expect(draftEditSimilarity('a b a b', 'a b')).toBe(0.5);
  });

  it('two empty texts score 1; one empty text scores 0', () => {
    expect(draftEditSimilarity('', '  ')).toBe(1);
    expect(draftEditSimilarity('', 'hello')).toBe(0);
  });

  it('rounds to 3 decimals and stays within 0..1', () => {
    const v = draftEditSimilarity('a b c d', 'a b c e');
    expect(Number(v.toFixed(3))).toBe(v);
    expect(v).toBeGreaterThanOrEqual(0);
    expect(v).toBeLessThanOrEqual(1);
  });

  it('is linear-time: 50k-character inputs finish fast', () => {
    const big = 'word '.repeat(10_000);
    const t0 = performance.now();
    draftEditSimilarity(big, `${big}tail`);
    expect(performance.now() - t0).toBeLessThan(200);
  });
});
