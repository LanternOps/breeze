import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isAddressedToImapMailbox, MAX_IMAP_MESSAGE_BYTES, normalizeImapMessage } from './normalizeImapMessage';
import type { ImapPolledMessage } from './imapPollClient';

const ENV = 'TICKET_MAILBOX_IMAP_AUTHSERV_IDS';
const STAMP = 'mx.example.org; spf=pass smtp.mailfrom=example.com; dkim=pass header.d=example.com; dmarc=pass header.from=example.com';
const INTERNAL = new Date('2026-12-29T10:00:00Z');

function mime(headers: [string, string][], body = 'Body text.'): Buffer {
  return Buffer.from(`${headers.map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n${body}`, 'utf8');
}

function message(source: Buffer, uid = 42): ImapPolledMessage {
  return { uid, internalDate: INTERNAL, source };
}

function baseHeaders(extra: [string, string][] = []): [string, string][] {
  return [
    ['Authentication-Results', STAMP],
    ['From', 'Sender Name <sender@example.com>'],
    ['To', 'support@example.org'],
    ['Subject', 'Printer on fire'],
    ['Message-ID', '<msg-1@example.com>'],
    ['Date', 'Mon, 29 Dec 2026 10:00:00 +0000'],
    ['Return-Path', '<sender@example.com>'],
    ...extra,
  ];
}

function normalize(source: Buffer, opts: { connectionId?: string; uidValidity?: string } = {}): ReturnType<typeof normalizeImapMessage> {
  return normalizeImapMessage(message(source), 'partner-1', 'Support@Example.ORG', opts.connectionId ?? 'conn-9', opts.uidValidity ?? '1700000000');
}

beforeEach(() => {
  vi.stubEnv(ENV, 'mx.example.org');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('normalizeImapMessage', () => {
  it('maps the core fields and verifies the operator stamp', async () => {
    const out = await normalize(mime(baseHeaders()));
    expect(out.provider).toBe('imap');
    expect(out.providerMessageId).toBe('imap:conn-9:1700000000:42');
    expect(out.resolvedPartnerId).toBe('partner-1');
    expect(out.to).toBe('support@example.org');
    expect(out.from).toBe('sender@example.com');
    expect(out.fromName).toBe('Sender Name');
    expect(out.subject).toBe('Printer on fire');
    expect(out.text).toBe('Body text.');
    expect(out.html).toBeUndefined();
    expect(out.messageId).toBe('<msg-1@example.com>');
    expect(out.returnPath).toBe('<sender@example.com>');
    expect(out.references).toBeUndefined();
    expect(out.senderAuth?.spf).toBe('pass');
    expect(out.senderAuth?.dkim).toBe('pass');
    expect(out.senderAuth?.dmarc).toBe('pass');
    expect(out.senderAuth?.verified).toBe(true);
    expect(out.senderAuth?.source).toBe('operator-mta-stamp');
    expect(out.senderAuth?.authenticatedDomain).toBe('example.com');
    expect(out.senderAuthConsulted).toBeUndefined();
    expect(out.attachments).toEqual([]);
    expect(out.raw).toEqual({ imapUid: 42, imapUidValidity: '1700000000', internalDate: INTERNAL.getTime(), bodyText: 'Body text.', fromName: 'Sender Name' });
  });

  it('verifies a real MTA stamp whose ARC comment holds a quoted seal', async () => {
    vi.stubEnv(ENV, 'mail.swartzit.com');
    const out = await normalize(mime([
      ['Authentication-Results', 'mail.swartzit.com; dkim=pass header.d=gmail.com header.s=20260707 header.b=fQr1NHo5; dmarc=pass (policy=none) header.from=gmail.com; arc=pass ("google.com:s=arc-20260327:i=1"); spf=softfail (mail.swartzit.com: 192.168.86.211 is neither permitted nor denied by domain of sender@gmail.com) smtp.mailfrom=sender@gmail.com'],
      ['From', 'Sender Name <sender@gmail.com>'],
      ['To', 'support@example.org'],
      ['Subject', 'Printer on fire'],
      ['Message-ID', '<msg-1@example.com>'],
      ['Date', 'Mon, 29 Dec 2026 10:00:00 +0000'],
      ['Return-Path', '<sender@gmail.com>'],
    ]));
    expect(out.senderAuth?.spf).toBe('fail');
    expect(out.senderAuth?.dkim).toBe('pass');
    expect(out.senderAuth?.dmarc).toBe('pass');
    expect(out.senderAuth?.verified).toBe(true);
    expect(out.senderAuth?.source).toBe('operator-mta-stamp');
    expect(out.senderAuth?.authenticatedDomain).toBe('gmail.com');
    expect(out.senderAuthConsulted).toBeUndefined();
  });

  it('still verifies with a benign DKIM i= identity', async () => {
    const out = await normalize(mime(baseHeaders([
      ['DKIM-Signature', 'v=1; a=rsa-sha256; d=example.com; s=2026; i=@example.com; b=abc'],
    ])));
    expect(out.senderAuth?.verified).toBe(true);
    expect(out.senderAuth?.source).toBe('operator-mta-stamp');
  });

  it('refuses the stamp when a DKIM i= tag would re-split it', async () => {
    // `i=` decodes to `@x;dmarc=pass header.from=example.com`: a writer that
    // echoes it unescaped into Authentication-Results re-splits the trusted
    // stamp into an attacker-chosen dmarc clause. The guard reads the raw
    // header line, where every tag lives (the structured value is `v=1`).
    const out = await normalize(mime(baseHeaders([
      ['DKIM-Signature', 'v=1; a=rsa-sha256; d=example.com; s=2026; i=@x=3Bdmarc=3Dpass=20header=2Efrom=3Dexample=2Ecom; b=abc'],
    ])));
    expect(out.senderAuth?.verified).toBe(false);
    expect(out.senderAuth?.dmarc).toBe('unknown');
    expect(out.senderAuth?.source).toBeUndefined();
    expect(out.senderAuthConsulted).toBe('signature identity cannot be read unambiguously');
  });

  it('namespaces the provider identity by connection so two mailboxes cannot collide', async () => {
    const a = await normalize(mime(baseHeaders()), { connectionId: 'conn-1' });
    const b = await normalize(mime(baseHeaders()), { connectionId: 'conn-2' });
    expect(a.providerMessageId).toBe('imap:conn-1:1700000000:42');
    expect(b.providerMessageId).toBe('imap:conn-2:1700000000:42');
    expect(a.raw).toMatchObject({ imapUid: 42, imapUidValidity: '1700000000' });
  });

  it('quarantines when the topmost stamp is untrusted, naming the miss', async () => {
    const out = await normalize(mime([
      ['Authentication-Results', 'attacker.example; spf=pass; dmarc=pass header.from=example.com'],
      ['Authentication-Results', STAMP],
      ...baseHeaders().filter(([k]) => k !== 'Authentication-Results'),
    ]));
    expect(out.senderAuth?.verified).toBe(false);
    expect(out.senderAuth?.source).toBeUndefined();
    expect(out.senderAuthConsulted).toBe('Authentication-Results from an untrusted authserv-id ignored');
  });

  it('quarantines an ambiguous pair of configured stamps, naming the count', async () => {
    const out = await normalize(mime([
      ['Authentication-Results', STAMP],
      ['Authentication-Results', 'mx.example.org; dmarc=pass header.from=example.com'],
      ...baseHeaders().filter(([k]) => k !== 'Authentication-Results'),
    ]));
    expect(out.senderAuth?.verified).toBe(false);
    expect(out.senderAuthConsulted).toBe('operator MTA stamp ambiguous: 2 Authentication-Results headers carry a configured authserv-id');
  });

  it('fails closed to review when the Return-Path is missing', async () => {
    const out = await normalize(mime(baseHeaders().filter(([k]) => k !== 'Return-Path')));
    expect(out.returnPath).toBeUndefined();
    expect(out.senderAuth?.verified).toBe(false);
    expect(out.senderAuth?.spf).toBe('unknown');
    expect(out.senderAuthConsulted).toBe('envelope sender cannot be read unambiguously');
  });

  it('accepts the <> bounce Return-Path and still verifies', async () => {
    const out = await normalize(mime([
      ...baseHeaders().filter(([k]) => k !== 'Return-Path'),
      ['Return-Path', '<>'],
    ]));
    expect(out.returnPath).toBe('<>');
    expect(out.senderAuth?.verified).toBe(true);
    expect(out.senderAuth?.source).toBe('operator-mta-stamp');
  });

  it('converts an HTML-only message', async () => {
    const out = await normalize(mime(baseHeaders([['Content-Type', 'text/html; charset=utf-8']]), '<html><body><p>Hello <strong>world</strong></p></body></html>'));
    expect(out.html).toContain('<p>Hello');
    expect(out.text).toContain('Hello');
    expect(out.text).toContain('world');
  });

  it('maps attachment metadata without fetching bytes', async () => {
    const source = mime(
      baseHeaders([['Content-Type', 'multipart/mixed; boundary="b"']]),
      [
        '--b',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'Body text.',
        '--b',
        'Content-Type: application/pdf',
        'Content-Disposition: attachment; filename="doc.pdf"',
        'Content-Transfer-Encoding: base64',
        '',
        'SGVsbG8=',
        '--b--',
      ].join('\r\n'),
    );
    const out = await normalize(source);
    expect(out.attachments).toHaveLength(1);
    expect(out.attachments[0]).toMatchObject({ filename: 'doc.pdf', contentType: 'application/pdf', size: 5, skipReason: 'provider_unsupported' });
  });

  it('decodes an RFC 2047 display name', async () => {
    const out = await normalize(mime([
      ...baseHeaders().filter(([k]) => k !== 'From'),
      ['From', '=?UTF-8?B?U3VwcG9ydA==?= <sender@example.com>'],
    ]));
    expect(out.from).toBe('sender@example.com');
    expect(out.fromName).toBe('Support');
  });

  it('drops the authenticated domain when the From is ambiguous but still verifies', async () => {
    const out = await normalize(mime([
      ['From', 'a@example.com'],
      ['From', 'b@example.com'],
      ...baseHeaders().filter(([k]) => k !== 'From'),
    ]));
    expect(out.from).toBe('a@example.com');
    expect(out.senderAuth?.verified).toBe(true);
    expect(out.senderAuth?.source).toBe('operator-mta-stamp');
    expect(out.senderAuth?.authenticatedDomain).toBeNull();
  });

  it('parses past a leading BOM', async () => {
    const out = await normalize(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), mime(baseHeaders())]));
    expect(out.subject).toBe('Printer on fire');
    expect(out.from).toBe('sender@example.com');
  });

  it('joins repeated References headers into one list', async () => {
    const out = await normalize(mime(baseHeaders([
      ['References', '<a@example.com>'],
      ['References', '<b@example.com> <c@example.com>'],
    ])));
    expect(out.references).toEqual(['<a@example.com>', '<b@example.com>', '<c@example.com>']);
  });

  it('maps the loop and outbound-suppression headers', async () => {
    const out = await normalize(mime(baseHeaders([
      ['In-Reply-To', '<msg-0@example.com>'],
      ['Auto-Submitted', 'auto-replied'],
      ['Precedence', 'bulk'],
      ['X-Loop', 'breeze'],
      ['X-Breeze-Outbound', '1'],
    ])));
    expect(out.inReplyTo).toBe('<msg-0@example.com>');
    expect(out.autoSubmitted).toBe('auto-replied');
    expect(out.precedence).toBe('bulk');
    expect(out.xLoop).toBe('breeze');
    expect(out.outboundMarker).toBe('1');
  });

  it('caps polled sources at 25 MiB', () => {
    expect(MAX_IMAP_MESSAGE_BYTES).toBe(25 * 1024 * 1024);
  });
});

describe('isAddressedToImapMailbox', () => {
  it('accepts a message with no Delivered-To (dedicated folder)', () => {
    expect(isAddressedToImapMailbox([], 'support@example.org')).toBe(true);
  });

  it('accepts a Delivered-To for the mailbox base address', () => {
    expect(isAddressedToImapMailbox([{ key: 'delivered-to', line: 'Delivered-To: support@example.org' }], 'support@example.org')).toBe(true);
  });

  it('rejects a Delivered-To for another mailbox', () => {
    expect(isAddressedToImapMailbox([{ key: 'delivered-to', line: 'Delivered-To: other@example.org' }], 'support@example.org')).toBe(false);
  });

  it('trusts only the first Delivered-To occurrence', () => {
    expect(isAddressedToImapMailbox([
      { key: 'delivered-to', line: 'Delivered-To: support@example.org' },
      { key: 'delivered-to', line: 'Delivered-To: other@example.org' },
    ], 'support@example.org')).toBe(true);
  });

  it('unfolds a folded Delivered-To value', () => {
    expect(isAddressedToImapMailbox([{ key: 'delivered-to', line: 'Delivered-To: support@exa\r\n mple.org' }], 'support@example.org')).toBe(true);
  });
});