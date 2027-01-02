import { describe, it, expect } from 'vitest';
import {
  timeEntryToLineSpec, ticketPartToLineSpec, partitionByCurrency, partitionTimeEntries, mergeAssembly,
  isMissingRateGap, UNKNOWN_CURRENCY_KEY, type DraftLineSpec,
  aiUsageChargeToLineSpec, AI_USAGE_LINE_TAXABLE
} from './invoiceAssembly';

// #6461: single source of truth for "is this row a gap" shared with
// timeEntryService.listBillables, which sees every billing_status (unlike
// the not_billed-only queries that feed partitionTimeEntries above).
describe('isMissingRateGap', () => {
  it('a null rate on a not_billed row is a gap', () => {
    expect(isMissingRateGap(null, 'not_billed')).toBe(true);
  });

  it('a null rate on a contract or no_charge row is intentional, not a gap', () => {
    expect(isMissingRateGap(null, 'contract')).toBe(false);
    expect(isMissingRateGap(null, 'no_charge')).toBe(false);
  });

  it('a resolved rate is never a gap, regardless of billing status', () => {
    expect(isMissingRateGap('0.00', 'not_billed')).toBe(false);
    expect(isMissingRateGap('50.00', 'billed')).toBe(false);
  });

  // A row already marked `billed` is NOT exempt like contract/no_charge — a
  // previously-billed entry with no resolvable rate still has no amount to
  // report, so it is a gap too. Only listBillables can ever see this
  // combination (partitionTimeEntries' callers pre-filter to not_billed).
  it('a null rate on a billed row is still a gap', () => {
    expect(isMissingRateGap(null, 'billed')).toBe(true);
  });
});

describe('timeEntryToLineSpec', () => {
  it('converts minutes to hours and computes line total; flags unapproved; non-taxable', () => {
    const spec = timeEntryToLineSpec({
      id: 'te1', ticketId: 'tk1', description: 'Onsite repair',
      durationMinutes: 90, billableMinutes: null, hourlyRate: '120.00', isApproved: false
    }, 'USD');
    expect(spec).toMatchObject({
      sourceType: 'time_entry', sourceId: 'te1', ticketId: 'tk1',
      description: 'Onsite repair', quantity: '1.50', unitPrice: '120.00',
      taxable: false, customerVisible: true, lineTotal: '180.00', isUnapprovedTime: true
    });
  });
  it('defaults the description; an explicit zero rate stays a valid zero line', () => {
    const spec = timeEntryToLineSpec({ id: 'te2', ticketId: null, description: null, durationMinutes: 0, billableMinutes: null, hourlyRate: '0.00', isApproved: true }, 'USD');
    expect(spec.description).toBe('Labor');
    expect(spec.unitPrice).toBe('0.00');
    expect(spec.lineTotal).toBe('0.00');
    expect(spec.isUnapprovedTime).toBe(false);
  });
  it('one minute at 7.25/h is 0.15, not 0.14 (review #2: exact half-up, same as the SQL summary)', () => {
    const spec = timeEntryToLineSpec(
      { id: 'te3', ticketId: null, description: null, durationMinutes: 1, billableMinutes: null, hourlyRate: '7.25', isApproved: true }, 'USD'
    );
    expect(spec.quantity).toBe('0.02');
    expect(spec.lineTotal).toBe('0.15');
  });
  it('never substitutes zero for a NULL rate — that is an assembly gap, not a free line (review #1)', () => {
    expect(() => timeEntryToLineSpec(
      { id: 'te2', ticketId: null, description: null, durationMinutes: 60, billableMinutes: null, hourlyRate: null, isApproved: true }, 'USD'
    )).toThrow(/hourly rate/i);
  });
});

describe('timeEntryToLineSpec currency threading', () => {
  it('rounds the line total at the invoice currency minor unit (JPY → whole units)', () => {
    const spec = timeEntryToLineSpec({
      id: 'te3', ticketId: 'tk1', description: 'Onsite repair',
      durationMinutes: 90, billableMinutes: null, hourlyRate: '333.00', isApproved: true
    }, 'JPY');
    // 1.50h * 333.00 = 499.50 → whole-yen half-up round, not cent rounding
    expect(spec.lineTotal).toBe('500.00');
  });

  it('applies the single labor rounding rule: hours to 2dp first, then round in the currency (20 min x 1,000 JPY = 330)', () => {
    const spec = timeEntryToLineSpec({
      id: 'te4', ticketId: 'tk1', description: null,
      durationMinutes: 20, billableMinutes: null, hourlyRate: '1000', isApproved: true
    }, 'JPY');
    // 0.33 h x 1000 = 330 — never 333 / 333.33 (exact-hours product).
    expect(spec.quantity).toBe('0.33');
    expect(spec.lineTotal).toBe('330.00');
    expect(Number(spec.lineTotal)).toBe(330);
  });
});

describe('ticketPartToLineSpec', () => {
  it('rounds the line total at the invoice currency minor unit (JPY → whole units)', () => {
    const spec = ticketPartToLineSpec({
      id: 'p2', ticketId: 'tk1', catalogItemId: 'c1', description: 'Cable',
      quantity: '3', unitPrice: '333.50', costBasis: null
    }, 'JPY');
    // 3 * 333.50 = 1000.50 → '1001.00' (whole yen), never '1000.50'
    expect(spec.lineTotal).toBe('1001.00');
  });

  it('maps qty/price/cost; parts are taxable by default', () => {
    const spec = ticketPartToLineSpec({
      id: 'p1', ticketId: 'tk1', catalogItemId: 'c1', description: 'SSD 1TB',
      quantity: '2', unitPrice: '95.00', costBasis: '60.00'
    }, 'USD');
    expect(spec).toMatchObject({
      sourceType: 'part', sourceId: 'p1', ticketId: 'tk1', catalogItemId: 'c1',
      description: 'SSD 1TB', quantity: '2', unitPrice: '95.00', costBasis: '60.00',
      taxable: true, customerVisible: true, lineTotal: '190.00', isUnapprovedTime: false
    });
  });
});

describe('partitionByCurrency', () => {
  const toSpec = (row: { id: string; currencyCode: string | null }, currency: string): DraftLineSpec => ({
    sourceType: 'time_entry', sourceId: row.id, catalogItemId: null, ticketId: null,
    description: `row ${row.id} in ${currency}`, quantity: '1.00', unitPrice: '1.00', costBasis: null,
    taxable: false, customerVisible: true, lineTotal: '1.00', isUnapprovedTime: false, workedMinutes: null, workDate: null
  });

  it('includes header-currency rows and buckets the rest by their own currency (null → UNKNOWN)', () => {
    const result = partitionByCurrency([
      { id: 'a', currencyCode: 'EUR' },
      { id: 'b', currencyCode: 'USD' },
      { id: 'c', currencyCode: null }
    ], 'EUR', toSpec);
    expect(result.included).toHaveLength(1);
    expect(result.included[0]!.sourceId).toBe('a');
    expect(result.blockedByCurrency.USD).toHaveLength(1);
    expect(result.blockedByCurrency.USD![0]!.sourceId).toBe('b');
    expect(result.blockedByCurrency[UNKNOWN_CURRENCY_KEY]).toHaveLength(1);
    expect(result.blockedByCurrency[UNKNOWN_CURRENCY_KEY]![0]!.sourceId).toBe('c');
    expect(Object.keys(result.blockedByCurrency).sort()).toEqual([UNKNOWN_CURRENCY_KEY, 'USD']);
  });

  it("builds blocked specs in the row's own currency and included specs in the header currency", () => {
    const result = partitionByCurrency([
      { id: 'a', currencyCode: 'EUR' },
      { id: 'b', currencyCode: 'JPY' },
      { id: 'c', currencyCode: null }
    ], 'EUR', toSpec);
    expect(result.included[0]!.description).toBe('row a in EUR');
    expect(result.blockedByCurrency.JPY![0]!.description).toBe('row b in JPY');
    // Null snapshot: no currency to round in, fall back to the header currency.
    expect(result.blockedByCurrency[UNKNOWN_CURRENCY_KEY]![0]!.description).toBe('row c in EUR');
  });

  it('blocked totals are honest in the source currency (JPY row on a USD header rounds to whole yen)', () => {
    const result = partitionByCurrency(
      [{ id: 'te', ticketId: null, description: null, durationMinutes: 20, billableMinutes: null, hourlyRate: '1000', isApproved: true, currencyCode: 'JPY' }],
      'USD', timeEntryToLineSpec
    );
    expect(result.included).toEqual([]);
    expect(result.blockedByCurrency.JPY![0]!.lineTotal).toBe('330.00');
  });

  it('returns empty buckets for no rows and never creates keys for empty buckets', () => {
    const result = partitionByCurrency([], 'USD', toSpec);
    expect(result).toEqual({ included: [], blockedByCurrency: {}, missingRate: [], heldForHourBlock: { count: 0, hours: 0 } });
    const onlyIncluded = partitionByCurrency([{ id: 'a', currencyCode: 'USD' }], 'USD', toSpec);
    expect(onlyIncluded.blockedByCurrency).toEqual({});
  });
});

describe('partitionTimeEntries — null rate is a structured gap, never zero (review #1)', () => {
  const row = (id: string, hourlyRate: string | null, currencyCode: string | null = 'EUR') => ({
    id, ticketId: 'tk1', description: 'Work', durationMinutes: 90, billableMinutes: null, hourlyRate, isApproved: true, currencyCode
  });

  it('routes a null-rate entry to missingRate with its hours, and neither includes nor currency-blocks it', () => {
    const result = partitionTimeEntries([row('a', '100.00'), row('b', null)], 'EUR');
    expect(result.included.map((s) => s.sourceId)).toEqual(['a']);
    expect(result.blockedByCurrency).toEqual({});
    expect(result.missingRate).toEqual([
      { sourceType: 'time_entry', sourceId: 'b', ticketId: 'tk1', description: 'Work', quantity: '1.50', currencyCode: 'EUR', isApproved: true }
    ]);
  });

  it('names the day the timesheet lists the entry under and the technician it belongs to', () => {
    // 23:30 on 3 July in New York is already 4 July on the timesheet, which
    // lists by the UTC day of the start. The partner zone must not change it.
    const startedAt = new Date('2026-07-04T03:30:00Z');
    const result = partitionTimeEntries([{ ...row('b', null), startedAt, userId: 'u1', technicianName: 'Tech One' }], 'EUR', 'America/New_York');
    expect(result.missingRate).toEqual([
      { sourceType: 'time_entry', sourceId: 'b', ticketId: 'tk1', description: 'Work', quantity: '1.50', currencyCode: 'EUR', isApproved: true, day: '2026-07-04', technicianId: 'u1', technicianName: 'Tech One' }
    ]);
  });

  it('says of each entry whether it is approved', () => {
    const { missingRate } = partitionTimeEntries([row('a', null), { ...row('b', null), isApproved: false }], 'EUR');
    expect(missingRate.map((m) => [m.sourceId, m.isApproved])).toEqual([['a', true], ['b', false]]);
  });

  it('leaves day and technician out when the row does not carry them', () => {
    const [gap] = partitionTimeEntries([row('b', null)], 'EUR').missingRate;
    expect(gap).not.toHaveProperty('day');
    expect(gap).not.toHaveProperty('technicianId');
    expect(gap).not.toHaveProperty('technicianName');
  });

  it('a null-rate entry in another currency is still a missing-rate gap (there is no amount to block)', () => {
    const result = partitionTimeEntries([row('b', null, 'USD')], 'EUR');
    expect(result.included).toEqual([]);
    expect(result.blockedByCurrency).toEqual({});
    expect(result.missingRate.map((m) => m.sourceId)).toEqual(['b']);
  });

  it('an explicit 0.00 rate is a valid zero line, not a gap', () => {
    const result = partitionTimeEntries([row('z', '0.00')], 'EUR');
    expect(result.missingRate).toEqual([]);
    expect(result.included).toHaveLength(1);
    expect(result.included[0]).toMatchObject({ sourceId: 'z', unitPrice: '0.00', lineTotal: '0.00' });
  });

  it('rated rows in another currency still go to blockedByCurrency', () => {
    const result = partitionTimeEntries([row('u', '50.00', 'USD')], 'EUR');
    expect(result.blockedByCurrency.USD!.map((s) => s.sourceId)).toEqual(['u']);
    expect(result.missingRate).toEqual([]);
  });
});

describe('mergeAssembly', () => {
  const spec = (id: string): DraftLineSpec => ({
    sourceType: 'part', sourceId: id, catalogItemId: null, ticketId: null, description: id,
    quantity: '1', unitPrice: '1.00', costBasis: null, taxable: true, customerVisible: true,
    lineTotal: '1.00', isUnapprovedTime: false, workedMinutes: null, workDate: null
  });

  it('concatenates included and merges blocked keys across parts', () => {
    const gap = (id: string) => ({ sourceType: 'time_entry' as const, sourceId: id, ticketId: null, description: id, quantity: '1.00', currencyCode: 'USD', isApproved: false });
    const merged = mergeAssembly(
      { included: [spec('a')], blockedByCurrency: { USD: [spec('b')], GBP: [spec('c')] }, missingRate: [gap('m1')], heldForHourBlock: { count: 0, hours: 0 } },
      { included: [spec('d')], blockedByCurrency: { USD: [spec('e')] }, missingRate: [], heldForHourBlock: { count: 0, hours: 0 } },
      { included: [], blockedByCurrency: {}, missingRate: [gap('m2')], heldForHourBlock: { count: 0, hours: 0 } }
    );
    expect(merged.included.map((s) => s.sourceId)).toEqual(['a', 'd']);
    expect(merged.missingRate.map((m) => m.sourceId)).toEqual(['m1', 'm2']);
    expect(merged.blockedByCurrency.USD!.map((s) => s.sourceId)).toEqual(['b', 'e']);
    expect(merged.blockedByCurrency.GBP!.map((s) => s.sourceId)).toEqual(['c']);
    expect(Object.keys(merged.blockedByCurrency).sort()).toEqual(['GBP', 'USD']);
  });

  it('returns empty result with no parts and does not mutate inputs', () => {
    expect(mergeAssembly()).toEqual({ included: [], blockedByCurrency: {}, missingRate: [], heldForHourBlock: { count: 0, hours: 0 } });
    const part = { included: [spec('a')], blockedByCurrency: { USD: [spec('b')] }, missingRate: [], heldForHourBlock: { count: 0, hours: 0 } };
    const merged = mergeAssembly(part, part);
    expect(merged.included).toHaveLength(2);
    expect(merged.blockedByCurrency.USD).toHaveLength(2);
    expect(part.included).toHaveLength(1);
    expect(part.blockedByCurrency.USD).toHaveLength(1);
  });
  it('sums heldForHourBlock across parts in exact hundredths (#8181)', () => {
    const merged = mergeAssembly(
      { included: [], blockedByCurrency: {}, missingRate: [], heldForHourBlock: { count: 1, hours: 0.33 } },
      { included: [], blockedByCurrency: {}, missingRate: [], heldForHourBlock: { count: 2, hours: 0.67 } },
      { included: [], blockedByCurrency: {}, missingRate: [], heldForHourBlock: { count: 0, hours: 0 } },
    );
    expect(merged.heldForHourBlock).toEqual({ count: 3, hours: 1 });
  });

  it('partitionTimeEntries and partitionByCurrency start with nothing held (#8181)', () => {
    expect(partitionTimeEntries([], 'USD').heldForHourBlock).toEqual({ count: 0, hours: 0 });
    expect(partitionByCurrency([], 'USD', () => spec('x')).heldForHourBlock).toEqual({ count: 0, hours: 0 });
  });
});

describe('minimums and rounding on invoice lines (#4628 W03)', () => {
  const base = { id: 'te-1', ticketId: 'tk-1', isApproved: true, currencyCode: 'USD' as const };

  it('bills the minimum, not the worked minutes', () => {
    const spec = timeEntryToLineSpec(
      { ...base, description: 'On-site', durationMinutes: 30, billableMinutes: 60, hourlyRate: '225.00' },
      'USD'
    );
    expect(spec.quantity).toBe('1.00');
    expect(spec.lineTotal).toBe('225.00');
  });

  it('#6467: the description stays clean — the note is structured data, never prose', () => {
    const spec = timeEntryToLineSpec(
      { ...base, description: 'On-site', durationMinutes: 30, billableMinutes: 60, hourlyRate: '225.00' },
      'USD'
    );
    expect(spec.description).toBe('On-site');
    expect(spec.workedMinutes).toBe(30);
  });

  it('#6467: workedMinutes is still stamped even when billed equals worked (renderer decides visibility)', () => {
    const spec = timeEntryToLineSpec(
      { ...base, description: 'Remote', durationMinutes: 60, billableMinutes: 60, hourlyRate: '150.00' },
      'USD'
    );
    expect(spec.description).toBe('Remote');
    expect(spec.workedMinutes).toBe(60);
  });

  it('a pre-feature row (NULL billable_minutes) bills exactly as before', () => {
    const spec = timeEntryToLineSpec(
      { ...base, description: 'Remote', durationMinutes: 30, billableMinutes: null, hourlyRate: '150.00' },
      'USD'
    );
    expect(spec.quantity).toBe('0.50');
    expect(spec.lineTotal).toBe('75.00');
    expect(spec.description).toBe('Remote');
    expect(spec.workedMinutes).toBe(30);
  });

  it('still ONE line per entry — a minimum never adds a second line', () => {
    const result = partitionTimeEntries(
      [{ ...base, description: 'On-site', durationMinutes: 30, billableMinutes: 60, hourlyRate: '225.00' }],
      'USD'
    );
    expect(result.included).toHaveLength(1);
  });

  it('an INCLUDED entry is a missingRate gap, never a zero line — and reports its BILLED quantity', () => {
    // coverage 'included' => hourly_rate NULL (§3.4).
    const result = partitionTimeEntries(
      [{ ...base, description: 'Covered on-site', durationMinutes: 30, billableMinutes: 60, hourlyRate: null }],
      'USD'
    );
    expect(result.included).toHaveLength(0);
    expect(result.missingRate).toEqual([
      expect.objectContaining({ sourceId: 'te-1', quantity: '1.00' }),
    ]);
  });

  it('rounding-only: 31 minutes at a 15-minute increment bills 45', () => {
    const spec = timeEntryToLineSpec(
      { ...base, description: 'Remote', durationMinutes: 31, billableMinutes: 45, hourlyRate: '120.00' },
      'USD'
    );
    expect(spec.quantity).toBe('0.75');
    expect(spec.lineTotal).toBe('90.00');
    expect(spec.description).toBe('Remote');
    expect(spec.workedMinutes).toBe(31);
  });

  it('#6467: a ticket-part line (non-time-entry) never carries workedMinutes', () => {
    const spec = ticketPartToLineSpec(
      { id: 'p-1', ticketId: 'tk-1', catalogItemId: null, description: 'Cable', quantity: '2', unitPrice: '10.00', costBasis: null },
      'USD'
    );
    expect(spec.workedMinutes).toBeNull();
  });
});

describe('aiUsageChargeToLineSpec (#7608)', () => {
  const row = { id: 'ch-1', servedModel: 'w10-test-model', modelLabel: 'W10 Test', periodStart: '2026-11-01',
    usagePeriodStart: '2026-11-01', invocationCount: 1204, inputTokens: 3_000_000, outputTokens: 200_000,
    cacheReadTokens: 0, cacheWriteTokens: 0, amount: '41.27', currencyCode: 'USD' };
  it('one line, quantity 1, line total equals the charge amount (RR5)', () => {
    expect(aiUsageChargeToLineSpec(row, 'USD')).toMatchObject({
      sourceType: 'ai_usage', sourceId: 'ch-1', quantity: '1.00', unitPrice: '41.27', lineTotal: '41.27',
      taxable: false, customerVisible: true, ticketId: null, catalogItemId: null, costBasis: null,
      isUnapprovedTime: false, workedMinutes: null, workDate: null,
      description: 'AI usage — W10 Test — 2026-11 · 1,204 requests · 3,200,000 tokens',
    });
  });
  it('AI usage lines are non-taxable by default (decided 2026-10-02, #7598) via one constant', () => {
    expect(AI_USAGE_LINE_TAXABLE).toBe(false);
    expect(aiUsageChargeToLineSpec(row, 'USD').taxable).toBe(AI_USAGE_LINE_TAXABLE);
  });
  it('labels a late (carried-forward) charge with its usage month', () => {
    expect(aiUsageChargeToLineSpec({ ...row, periodStart: '2026-12-01' }, 'USD').description)
      .toBe('AI usage — W10 Test — 2026-12 (usage from 2026-11) · 1,204 requests · 3,200,000 tokens');
  });
  it('counts every token kind in the description', () => {
    expect(aiUsageChargeToLineSpec({ ...row, cacheReadTokens: 50, cacheWriteTokens: 7 }, 'USD').description)
      .toBe('AI usage — W10 Test — 2026-11 · 1,204 requests · 3,200,057 tokens');
  });
  // #9669: the customer reads this line on the invoice, PDF and portal, so the
  // counts carry the DOCUMENT locale's grouping, never a raw run of digits.
  it('formats requests and tokens with the document locale (#9669)', () => {
    const big = { ...row, invocationCount: 1_234_567, inputTokens: 23_000_000, outputTokens: 514_000 };
    expect(aiUsageChargeToLineSpec(big, 'USD', 'en').description)
      .toBe('AI usage — W10 Test — 2026-11 · 1,234,567 requests · 23,514,000 tokens');
    expect(aiUsageChargeToLineSpec(big, 'USD', 'de-DE').description)
      .toBe('AI usage — W10 Test — 2026-11 · 1.234.567 requests · 23.514.000 tokens');
    // Small counts get no separator in either locale.
    expect(aiUsageChargeToLineSpec({ ...row, invocationCount: 12, inputTokens: 900, outputTokens: 0 }, 'USD', 'de-DE').description)
      .toBe('AI usage — W10 Test — 2026-11 · 12 requests · 900 tokens');
  });
  it('defaults to en grouping when no locale is passed (#9669)', () => {
    expect(aiUsageChargeToLineSpec(row, 'USD').description).toContain('3,200,000 tokens');
  });
  it('a JPY charge is a whole-yen line', () => {
    expect(aiUsageChargeToLineSpec({ ...row, amount: '1234.00', currencyCode: 'JPY' }, 'JPY'))
      .toMatchObject({ unitPrice: '1234.00', lineTotal: '1234.00' });
  });
  it('refuses an unpriced charge (never a $0 line)', () => {
    expect(() => aiUsageChargeToLineSpec({ ...row, amount: null }, 'USD')).toThrow(/unpriced/);
  });
  it('partitions by the charge currency: an EUR charge on a USD draft is blocked, never converted', () => {
    const out = partitionByCurrency([row, { ...row, id: 'ch-eur', currencyCode: 'EUR' }], 'USD', aiUsageChargeToLineSpec);
    expect(out.included.map((s) => s.sourceId)).toEqual(['ch-1']);
    expect(out.blockedByCurrency.EUR!.map((s) => [s.sourceId, s.lineTotal])).toEqual([['ch-eur', '41.27']]);
  });
});

describe('workDate on invoice lines (#8603)', () => {
  const base = {
    id: 'te-wd', ticketId: 'tk-1', description: 'Remote fix', durationMinutes: 60, billableMinutes: null,
    hourlyRate: '100.00', isApproved: true, currencyCode: 'USD' as string | null,
  };

  it('stamps workDate from startedAt in the partner timezone, not UTC', () => {
    // 02:30Z on Sep 17 is the evening of Sep 16 in New York.
    const spec = timeEntryToLineSpec({ ...base, startedAt: new Date('2026-09-17T02:30:00Z') }, 'USD', 'America/New_York');
    expect(spec.workDate).toBe('2026-09-16');
  });

  it('dates by startedAt only: a 23:30-local start that runs past midnight keeps the start day', () => {
    // 23:30 Sep 16 New York (03:30Z Sep 17) + 90 min ends Sep 17 locally; the
    // spec has no endedAt input at all, so the work date can only be Sep 16.
    const spec = timeEntryToLineSpec({ ...base, durationMinutes: 90, startedAt: new Date('2026-09-17T03:30:00Z') }, 'USD', 'America/New_York');
    expect(spec.workDate).toBe('2026-09-16');
  });

  it('defaults to UTC when no zone is passed', () => {
    const spec = timeEntryToLineSpec({ ...base, startedAt: new Date('2026-09-17T02:30:00Z') }, 'USD');
    expect(spec.workDate).toBe('2026-09-17');
  });

  it('leaves workDate null when startedAt is missing (never fabricates a date)', () => {
    expect(timeEntryToLineSpec({ ...base, startedAt: null }, 'USD', 'UTC').workDate).toBeNull();
    expect(timeEntryToLineSpec({ ...base }, 'USD', 'UTC').workDate).toBeNull();
  });

  it('does not change quantity, unitPrice, lineTotal or description', () => {
    const a = timeEntryToLineSpec({ ...base, startedAt: new Date('2026-09-16T10:00:00Z') }, 'USD', 'UTC');
    const b = timeEntryToLineSpec({ ...base, startedAt: null }, 'USD', 'UTC');
    expect(a.workDate).toBe('2026-09-16');
    expect({ ...a, workDate: null }).toEqual(b);
  });

  it('partitionTimeEntries threads the zone into included and currency-blocked specs', () => {
    const result = partitionTimeEntries([
      { ...base, id: 'a', startedAt: new Date('2026-09-17T02:30:00Z') },
      { ...base, id: 'b', currencyCode: 'EUR', startedAt: new Date('2026-09-17T02:30:00Z') },
    ], 'USD', 'America/New_York');
    expect(result.included[0]!.workDate).toBe('2026-09-16');
    expect(result.blockedByCurrency.EUR![0]!.workDate).toBe('2026-09-16');
  });

  it('part and AI-usage lines never carry a workDate', () => {
    const part = ticketPartToLineSpec(
      { id: 'p-1', ticketId: 'tk-1', catalogItemId: null, description: 'Cable', quantity: '2', unitPrice: '10.00', costBasis: null },
      'USD'
    );
    expect(part.workDate).toBeNull();
    const ai = aiUsageChargeToLineSpec({ id: 'ch-1', servedModel: 'm', modelLabel: 'M', periodStart: '2026-11-01',
      usagePeriodStart: '2026-11-01', invocationCount: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0,
      cacheWriteTokens: 0, amount: '1.00', currencyCode: 'USD' }, 'USD');
    expect(ai.workDate).toBeNull();
  });
});
