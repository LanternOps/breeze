import { describe, expect, it } from 'vitest';
import { inboundRequesterVerification, senderAuthNamesSender, type EmailTicketRequester } from './requesterVerification';
import type { SenderAuth } from './types';

const v = (requester: EmailTicketRequester, senderAuthSource?: SenderAuth['source']) =>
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
  it('a provider verdict, Exchange Online DMARC and a trusted ARC sealer name the From domain', () => {
    expect(senderAuthNamesSender(undefined)).toBe(true);
    expect(senderAuthNamesSender('exchange-online')).toBe(true);
    expect(senderAuthNamesSender('trusted-arc-sealer')).toBe(true);
  });

  it('an exchange-internal verdict proves tenant origin only, never the sender', () => {
    expect(senderAuthNamesSender('exchange-internal')).toBe(false);
  });
});
