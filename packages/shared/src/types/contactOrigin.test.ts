import { describe, expect, it } from 'vitest';
import { CONTACT_CREATED_VIA, REQUESTER_TRUSTED_ORIGINS, isRequesterTrustedContact } from './contactOrigin';

const U = '00000000-0000-4000-8000-00000000e001';

describe('isRequesterTrustedContact', () => {
  it.each(['staff', 'import', 'portal'])('a %s contact is requester-trusted', (o) => {
    expect(isRequesterTrustedContact({ createdVia: o, requesterConfirmedBy: null })).toBe(true);
  });

  it.each(['email', 'ai', 'unknown', null, 'Staff'])('a %s contact is trusted only once confirmed', (o) => {
    expect(isRequesterTrustedContact({ createdVia: o, requesterConfirmedBy: null })).toBe(false);
    expect(isRequesterTrustedContact({ createdVia: o, requesterConfirmedBy: U })).toBe(true);
  });

  it('the lists are W00 C5 in order', () => {
    expect(CONTACT_CREATED_VIA).toEqual(['staff', 'import', 'portal', 'email', 'ai', 'unknown']);
    expect(REQUESTER_TRUSTED_ORIGINS).toEqual(['staff', 'import', 'portal']);
  });
});
