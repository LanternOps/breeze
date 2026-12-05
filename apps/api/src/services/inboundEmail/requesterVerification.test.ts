import { describe, expect, it } from 'vitest';
import { inboundRequesterVerification, senderAuthNamesSender, type EmailTicketRequester } from './requesterVerification';
import type { SenderAuth } from './types';

// Default: the receiving provider's own DMARC stamp (Mailgun, Gmail).
const v = (requester: EmailTicketRequester, senderAuthSource: SenderAuth['source'] = 'provider-stamp') =>
  inboundRequesterVerification({ requester, senderVerified: true, senderAuthSource });
const trusted = { kind: 'contact', contactId: 'c', created: false, trustedOrigin: true } as const;

describe('inboundRequesterVerification (W03, W00 C5)', () => {
  it('an existing requester-trusted contact matched by an authenticated sender is matched_contact', () => {
    expect(v(trusted)).toBe('matched_contact');
    expect(v(trusted, 'exchange-online')).toBe('matched_contact');
    expect(v(trusted, 'trusted-arc-sealer')).toBe('matched_contact');
  });

  it('a contact created by this email is created_contact, never verified', () => {
    expect(v({ kind: 'contact', contactId: 'c', created: true, trustedOrigin: false })).toBe('created_contact');
    expect(v({ kind: 'contact', contactId: 'c', created: true, trustedOrigin: false }, 'exchange-internal')).toBe('created_contact');
  });

  it('an existing contact of untrusted origin is created_contact until confirmed', () => {
    expect(v({ ...trusted, trustedOrigin: false })).toBe('created_contact');
    expect(v({ ...trusted, trustedOrigin: false }, 'exchange-internal')).toBe('none');
  });

  it('an exchange-internal verdict never verifies', () => {
    expect(v(trusted, 'exchange-internal')).toBe('none');
    expect(v({ kind: 'portal', portalUserId: 'p', hasContact: true }, 'exchange-internal')).toBe('none');
  });

  // #12388: a Microsoft 365 mailbox-domain Authentication-Results line is not
  // written by the receiving system, and a verdict with no provenance is unknown.
  it('a mailbox-domain-stamp verdict, or one with no provenance, never verifies', () => {
    for (const source of ['mailbox-domain-stamp', undefined] as const) {
      expect(inboundRequesterVerification({ requester: trusted, senderVerified: true, senderAuthSource: source })).toBe('none');
      expect(inboundRequesterVerification({ requester: { kind: 'portal', portalUserId: 'p', hasContact: true }, senderVerified: true, senderAuthSource: source })).toBe('none');
    }
  });

  it('a portal login matches only when it has a contact', () => {
    expect(v({ kind: 'portal', portalUserId: 'p', hasContact: true })).toBe('matched_contact');
    expect(v({ kind: 'portal', portalUserId: 'p', hasContact: false })).toBe('none');
  });

  it('a sender that is not verified for the From domain never verifies, whatever the requester', () => {
    for (const requester of [trusted, { kind: 'portal', portalUserId: 'p', hasContact: true } as const]) {
      expect(inboundRequesterVerification({ requester, senderVerified: false, senderAuthSource: undefined })).toBe('none');
    }
  });

  it('no requester is none', () => {
    expect(v(null)).toBe('none');
    expect(v(null, 'exchange-online')).toBe('none');
  });
});

// #12388: the reply contact stamp (inboundEmailService senderContactIdFor)
// and rule 3 above share this predicate, so they cannot drift apart.
describe('senderAuthNamesSender', () => {
  it('the receiving provider\'s own stamp, Exchange Online DMARC and a trusted ARC sealer name the From domain', () => {
    expect(senderAuthNamesSender('provider-stamp')).toBe(true);
    expect(senderAuthNamesSender('exchange-online')).toBe(true);
    expect(senderAuthNamesSender('trusted-arc-sealer')).toBe(true);
  });

  it('an exchange-internal verdict proves tenant origin only, never the sender', () => {
    expect(senderAuthNamesSender('exchange-internal')).toBe(false);
  });

  it('a mailbox-domain Authentication-Results line on Microsoft 365 mail is not the receiving system\'s stamp', () => {
    expect(senderAuthNamesSender('mailbox-domain-stamp')).toBe(false);
  });

  it('fails closed on missing or unknown provenance', () => {
    expect(senderAuthNamesSender(undefined)).toBe(false);
    expect(senderAuthNamesSender('some-future-source' as SenderAuth['source'])).toBe(false);
  });
});
