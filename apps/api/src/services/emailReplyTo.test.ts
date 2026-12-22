import { describe, expect, it } from 'vitest';
import { defaultEmailReplyTo, parseEmailReplyTo } from './emailReplyTo';

describe('parseEmailReplyTo (#3363)', () => {
  it.each([undefined, '', '   '])('treats %j as unset', (raw) => {
    expect(parseEmailReplyTo(raw)).toEqual({ kind: 'unset' });
  });

  it.each([
    'support@example.com',
    'support+billing@example.com',
    'first.last@mail.example.org',
    'help_desk-1@sub.example.test',
  ])('accepts %s', (raw) => {
    expect(parseEmailReplyTo(raw)).toEqual({ kind: 'valid', address: raw });
  });

  it('trims surrounding whitespace', () => {
    expect(parseEmailReplyTo('  support@example.com\n')).toEqual({ kind: 'valid', address: 'support@example.com' });
  });

  it.each([
    ['no at-sign', 'support.example.com'],
    ['no local part', '@example.com'],
    ['no domain', 'support@'],
    ['dotless domain', 'support@localhost'],
    ['empty domain label', 'support@example.' + '.com'],
    ['leading dot in domain', 'support@.example.com'],
    ['two at-signs', 'a@b@example.com'],
    ['a list', 'support@example.com, other@example.com'],
    ['a semicolon list', 'support@example.com;other@example.com'],
    ['a display name', 'Support <support@example.com>'],
    ['angle brackets', '<support@example.com>'],
    ['a quoted local part', '"support"@example.com'],
    ['an inner space', 'sup port@example.com'],
    // Header injection: a CR/LF inside the value must never reach a header.
    ['an embedded CRLF', 'support@example.com\r\nBcc: victim@example.com'],
    ['an embedded LF', 'support@example.com\nX: y'],
  ])('rejects %s', (_label, raw) => {
    expect(parseEmailReplyTo(raw)).toEqual({ kind: 'invalid' });
  });

  it('rejects an address over 254 characters and accepts one at the limit', () => {
    const domain = '@example.com';
    const atLimit = `${'a'.repeat(254 - domain.length)}${domain}`;
    expect(atLimit).toHaveLength(254);
    expect(parseEmailReplyTo(atLimit).kind).toBe('valid');
    expect(parseEmailReplyTo(`a${atLimit}`)).toEqual({ kind: 'invalid' });
  });
});

describe('defaultEmailReplyTo (#3363)', () => {
  it('returns the address only when the value is valid', () => {
    expect(defaultEmailReplyTo({ EMAIL_REPLY_TO: ' support@example.com ' })).toBe('support@example.com');
    expect(defaultEmailReplyTo({ EMAIL_REPLY_TO: 'not-an-email' })).toBeUndefined();
    expect(defaultEmailReplyTo({})).toBeUndefined();
  });
});
