import { describe, expect, it } from 'vitest';
import {
  DEVICE_LINK_SOURCES,
  REQUESTER_VERIFICATIONS,
  VERIFIED_REQUESTER_VERIFICATIONS,
  isTrustedDeviceLink,
  isVerifiedRequesterVerification,
} from './ticketLinkProvenance';

const D = '00000000-0000-4000-8000-00000000d001';
const U = '00000000-0000-4000-8000-00000000e001';
const link = (deviceLinkSource: string | null, deviceLinkConfirmedBy: string | null = null, deviceId: string | null = D) =>
  isTrustedDeviceLink({ deviceId, deviceLinkSource, deviceLinkConfirmedBy });

describe('isTrustedDeviceLink', () => {
  it.each(['technician', 'alert', 'assist'])('a link from %s is trusted', (s) => {
    expect(link(s)).toBe(true);
  });

  it.each(['requester_assignment', 'ai', 'api', 'import', 'merge', 'unknown'])(
    'an unconfirmed %s link is untrusted; a confirmed one is trusted',
    (s) => {
      expect(link(s)).toBe(false);
      expect(link(s, U)).toBe(true);
    },
  );

  it('a legacy row (device, no source), an unknown string, and no device are untrusted', () => {
    expect(link(null)).toBe(false);
    expect(link('Technician')).toBe(false);
    expect(link('technician', U, null)).toBe(false);
  });
});

describe('requester verification vocabulary', () => {
  it('only matched_contact and portal_user are verified; the lists are W00 C5 in order', () => {
    expect(REQUESTER_VERIFICATIONS.filter(isVerifiedRequesterVerification)).toEqual(['matched_contact', 'portal_user']);
    expect(VERIFIED_REQUESTER_VERIFICATIONS).toEqual(['matched_contact', 'portal_user']);
    expect(isVerifiedRequesterVerification(null)).toBe(false);
    expect(isVerifiedRequesterVerification(undefined)).toBe(false);
    expect(isVerifiedRequesterVerification('Matched_contact')).toBe(false);
    expect(REQUESTER_VERIFICATIONS).toEqual(['matched_contact', 'portal_user', 'created_contact', 'staff_selected', 'none']);
    expect(DEVICE_LINK_SOURCES).toEqual(['technician', 'alert', 'requester_assignment', 'ai', 'api', 'import', 'merge', 'unknown', 'assist']);
  });
});
