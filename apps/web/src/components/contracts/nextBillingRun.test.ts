import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { billingRunOutlook } from './nextBillingRun';
import type { ContractLine, ContractSummary } from '../../lib/api/contracts';

const contract = {
  nextBillingAt: '2026-07-01', startDate: '2026-06-01', endDate: null, intervalMonths: 1,
  billingTiming: 'advance', autoIssue: false, autoRenew: false, renewalTermMonths: null,
} as unknown as ContractSummary;
const lines = [{ lineType: 'flat' }] as unknown as ContractLine[];

// The server compares the billing day with the UTC day (`generateDueInvoice`).
describe('billingRunOutlook counts the billing day in UTC', () => {
  const zone = process.env.TZ;
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    vi.useRealTimers();
    if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
  });

  it('is not due yet where the local day is ahead', () => {
    process.env.TZ = 'Pacific/Kiritimati';
    vi.setSystemTime(new Date('2026-06-30T12:00:00Z'));
    expect(new Date().getDate()).toBe(1); // the zone is in force
    expect(billingRunOutlook(contract, lines)).toEqual({ kind: 'notDue', date: '2026-07-01' });
  });

  it('is due where the local day is behind, for the same period', () => {
    process.env.TZ = 'America/Los_Angeles';
    vi.setSystemTime(new Date('2026-07-01T02:00:00Z'));
    expect(new Date().getDate()).toBe(30);
    expect(billingRunOutlook(contract, lines)).toEqual({ kind: 'draft', periodStart: '2026-07-01', periodEnd: '2026-08-01' });
  });
});
