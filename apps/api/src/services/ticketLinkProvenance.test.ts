import { describe, expect, it } from 'vitest';
import { derivedRequesterVerification, deviceLinkStampFor, staffRouteDeviceLinkSource } from './ticketLinkProvenance';

const NOW = new Date('2027-02-01T10:00:00Z');

describe('deviceLinkStampFor', () => {
  it('technician stamps the confirming user and time; without a user it throws', () => {
    expect(deviceLinkStampFor('technician', 'u-1', NOW)).toEqual({
      deviceLinkSource: 'technician', deviceLinkConfirmedBy: 'u-1', deviceLinkConfirmedAt: NOW,
    });
    expect(() => deviceLinkStampFor('technician', null, NOW)).toThrow('A technician device link needs the confirming user');
  });

  it.each(['alert', 'ai', 'api', 'import', 'merge', 'unknown', 'requester_assignment'] as const)(
    '%s carries no confirmation, even with a user',
    (s) => {
      expect(deviceLinkStampFor(s, 'u-1', NOW)).toEqual({ deviceLinkSource: s, deviceLinkConfirmedBy: null, deviceLinkConfirmedAt: null });
    },
  );
});

describe('staffRouteDeviceLinkSource', () => {
  it('a staff route is technician only for an interactive session', () => {
    expect(staffRouteDeviceLinkSource({ principal: { kind: 'user_session' } } as never)).toBe('technician');
    expect(staffRouteDeviceLinkSource({ principal: { kind: 'api_key' } } as never)).toBe('api');
    expect(staffRouteDeviceLinkSource({ principal: { kind: 'mcp_oauth' } } as never)).toBe('api');
  });
});

describe('derivedRequesterVerification', () => {
  it('is staff_selected only for staff naming a person', () => {
    expect(derivedRequesterVerification('user', { submittedBy: 'p-1', requesterContactId: null })).toBe('staff_selected');
    expect(derivedRequesterVerification('user', { submittedBy: null, requesterContactId: 'c-1' })).toBe('staff_selected');
    expect(derivedRequesterVerification('user', { submittedBy: null, requesterContactId: null })).toBe('none');
    for (const k of ['ai_agent', 'service_principal', 'system', 'portal_user'] as const) {
      expect(derivedRequesterVerification(k, { submittedBy: null, requesterContactId: 'c-1' })).toBe('none');
    }
  });
});
