import { describe, expect, it } from 'vitest';
import {
  AI_REPLY_BODY_MAX_CHARS,
  AI_REPLY_DIGEST_VECTORS,
  AI_REPLY_DISCLOSURE_MAX_CHARS,
  AiReplyContentError,
  assertCanonicalAiReplyContent,
  composeAiReplyContent,
  computeReplyContentDigest,
} from './replyContent';

const invalid = expect.objectContaining({ code: 'reply_intent_invalid' });

describe('AI reply content canonicalisation and digest (W06, W00 C8)', () => {
  it.each(AI_REPLY_DIGEST_VECTORS)('composes and digests a frozen vector', (v) => {
    const content = composeAiReplyContent(v.body, v.disclosureLine);
    expect(content).toBe(v.content);
    expect(computeReplyContentDigest(content)).toBe(v.digest);
    expect(() => assertCanonicalAiReplyContent(content)).not.toThrow();
  });

  it('the frozen digests are lowercase hex of the exact UTF-8 bytes', () => {
    for (const v of AI_REPLY_DIGEST_VECTORS) expect(v.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([
    ['NFD', 'Cafe\u0301\n\nx'],
    ['CRLF', 'a\r\n\r\nx'],
    ['a lone CR', 'a\rb\n\nx'],
    ['padded body', ' a\n\nx'],
    ['body with a trailing newline', 'a\n\n\nx'],
    ['padded disclosure', 'a\n\nx '],
    ['no disclosure paragraph', 'a'],
    ['empty disclosure', 'a\n\n'],
    ['a lone surrogate', 'a\uD800\n\nx'],
  ])('assertCanonicalAiReplyContent refuses %s', (_n, c) => {
    expect(() => assertCanonicalAiReplyContent(c)).toThrowError(invalid);
  });

  it('a body may hold paragraphs; the disclosure is the last one', () => {
    const content = composeAiReplyContent('First.\r\n\r\nSecond.', 'Disclosure.');
    expect(content).toBe('First.\n\nSecond.\n\nDisclosure.');
    expect(() => assertCanonicalAiReplyContent(content)).not.toThrow();
  });

  it('NFD and NFC inputs converge, but hashing the raw NFD text would not', () => {
    const nfd = 'Cafe\u0301 ✓ — straße 東京\n\nAI-Assistent von Acme IT. Antworten Sie, um unser Team zu erreichen.';
    expect(computeReplyContentDigest(nfd)).not.toBe(AI_REPLY_DIGEST_VECTORS[1]!.digest);
    expect(composeAiReplyContent('Cafe\u0301 ✓ — straße 東京', 'AI-Assistent von Acme IT. Antworten Sie, um unser Team zu erreichen.'))
      .toBe(AI_REPLY_DIGEST_VECTORS[1]!.content);
  });

  it('computeReplyContentDigest never normalises', () => {
    expect(computeReplyContentDigest('a ')).not.toBe(computeReplyContentDigest('a'));
    expect(computeReplyContentDigest('a\r\n')).not.toBe(computeReplyContentDigest('a\n'));
  });

  it.each([
    ['lone surrogate', { body: 'a\uD800b', disclosureLine: 'x' }],
    ['lone low surrogate in the disclosure', { body: 'a', disclosureLine: 'x\uDC00' }],
    ['NUL', { body: 'a\u0000b', disclosureLine: 'x' }],
    ['NUL in the disclosure', { body: 'a', disclosureLine: 'x\u0000' }],
    ['empty body', { body: ' \n ', disclosureLine: 'x' }],
    ['empty disclosure', { body: 'a', disclosureLine: '  ' }],
    ['multi-line disclosure', { body: 'a', disclosureLine: 'x\ny' }],
    ['multi-line disclosure via CR', { body: 'a', disclosureLine: 'x\ry' }],
    ['body over 4000 code points', { body: '😀'.repeat(AI_REPLY_BODY_MAX_CHARS + 1), disclosureLine: 'x' }],
    ['disclosure over 300 code points', { body: 'a', disclosureLine: 'é'.repeat(AI_REPLY_DISCLOSURE_MAX_CHARS + 1) }],
  ])('refuses %s with reply_intent_invalid', (_n, input) => {
    expect(() => composeAiReplyContent(input.body, input.disclosureLine)).toThrowError(invalid);
    expect(() => composeAiReplyContent(input.body, input.disclosureLine)).toThrowError(AiReplyContentError);
  });

  it('4000 emoji (8000 UTF-16 units) is still within the code-point cap', () => {
    expect(() => composeAiReplyContent('😀'.repeat(AI_REPLY_BODY_MAX_CHARS), 'x')).not.toThrow();
  });

  it('a well-formed surrogate pair is accepted', () => {
    expect(composeAiReplyContent('😀', 'x')).toBe('😀\n\nx');
  });
});
