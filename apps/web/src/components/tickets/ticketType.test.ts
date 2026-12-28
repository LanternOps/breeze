import { describe, expect, it } from 'vitest';
import {
  TICKET_TYPE_ORDER,
  isTicketType,
  ticketTypeLabelKey,
} from './ticketType';

describe('ticketType metadata', () => {
  it('orders the four core types for selects and nav', () => {
    expect([...TICKET_TYPE_ORDER]).toEqual(['incident', 'service_request', 'problem', 'change']);
  });
  it('isTicketType guards unknown values', () => {
    expect(isTicketType('problem')).toBe(true);
    expect(isTicketType('epic')).toBe(false);
    expect(isTicketType(null)).toBe(false);
  });
  it('maps a type to its i18n key', () => {
    expect(ticketTypeLabelKey('service_request')).toBe('ticketType.service_request');
  });
});
