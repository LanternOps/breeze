import { describe, expect, it } from 'vitest';
import { customerTicketNumber } from './customerTicketNumber';
import { customerTicketNumber as fromIndex } from '../index';

describe('customerTicketNumber (#12865)', () => {
  it('is the per-partner T-number when the ticket has one', () => {
    expect(customerTicketNumber({ internalNumber: 'T-2026-0003', ticketNumber: 'KQ04YOHZ-N' })).toBe('T-2026-0003');
  });

  it('falls back to the 10-character code when internal_number is null or absent', () => {
    expect(customerTicketNumber({ internalNumber: null, ticketNumber: 'KQ04YOHZ-N' })).toBe('KQ04YOHZ-N');
    expect(customerTicketNumber({ ticketNumber: 'KQ04YOHZ-N' })).toBe('KQ04YOHZ-N');
  });

  it('is null only when the ticket carries neither number', () => {
    expect(customerTicketNumber({ internalNumber: null, ticketNumber: null })).toBeNull();
    expect(customerTicketNumber({})).toBeNull();
  });

  it('is exported from the package root', () => {
    expect(fromIndex).toBe(customerTicketNumber);
  });
});
