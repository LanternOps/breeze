import { describe, expect, it } from 'vitest';
import {
  invoiceSourceChanges,
  sameSourceChanges,
  tookOverAsShown,
  sameTimeChanges,
  planTimeLineRefresh,
  summarizeRefresh,
  type RefreshEntry,
  type RefreshLine,
  type RefreshPart,
  type SourceLine,
} from './invoiceTimeLineRefresh';

const ORG = '11111111-1111-4111-8111-111111111111';
const ENTRY = '22222222-2222-4222-8222-222222222222';
const LINE = '33333333-3333-4333-8333-333333333333';

/** A line exactly as assembly would have written it for `entry()` below. */
function line(over: Partial<RefreshLine> = {}): RefreshLine {
  return {
    id: LINE, sourceId: ENTRY, description: 'Replaced toner', descriptionEdited: false,
    quantity: '1.50', workDate: '2026-09-16', workedMinutes: 90, isUnapprovedTime: false,
    ...over,
  };
}
function entry(over: Partial<RefreshEntry> = {}): RefreshEntry {
  return {
    id: ENTRY, orgId: ORG, ticketId: null, description: 'Replaced toner',
    durationMinutes: 90, billableMinutes: null, hourlyRate: '100.00', isApproved: true,
    isBillable: true, billingStatus: 'not_billed', currencyCode: 'USD',
    startedAt: new Date('2026-09-16T15:00:00Z'), endedAt: new Date('2026-09-16T16:30:00Z'),
    ...over,
  };
}
const ctx = { orgId: ORG, currencyCode: 'USD', timeZone: 'UTC', isHeld: () => false };

describe('planTimeLineRefresh (#8606)', () => {
  it('an entry description edited after assembly refreshes the line description', () => {
    const plan = planTimeLineRefresh(line(), entry({ description: 'Replaced toner and drum' }), ctx);
    expect(plan.outcome).toEqual({ lineId: LINE, status: 'refreshed', changed: ['description'] });
    expect(plan.set).toEqual({ description: 'Replaced toner and drum' });
  });

  it('an empty entry description refreshes to the assembly fallback, never an empty line', () => {
    const plan = planTimeLineRefresh(line(), entry({ description: '   ' }), ctx);
    expect(plan.set).toEqual({ description: 'Labor' });
  });

  it('a hand-edited line description survives, but its work date still refreshes', () => {
    const plan = planTimeLineRefresh(
      line({ description: 'Printer service (hand edited)', descriptionEdited: true }),
      entry({ description: 'Replaced toner and drum', startedAt: new Date('2026-09-17T15:00:00Z'), endedAt: new Date('2026-09-17T16:30:00Z') }),
      ctx,
    );
    expect(plan.outcome).toEqual({ lineId: LINE, status: 'refreshed', changed: ['workDate'] });
    expect(plan.set).toEqual({ workDate: '2026-09-17' });
  });

  it('dates a midnight-spanning entry by its START day in a non-UTC partner zone', () => {
    // 2026-09-17T02:30Z is 22:30 on Sep 16 in New York; the entry ends after local midnight.
    const plan = planTimeLineRefresh(
      line({ workDate: '2026-09-10' }),
      entry({ startedAt: new Date('2026-09-17T02:30:00Z'), endedAt: new Date('2026-09-17T04:00:00Z') }),
      { ...ctx, timeZone: 'America/New_York' },
    );
    expect(plan.set).toEqual({ workDate: '2026-09-16' });
  });

  it('refreshes worked minutes and the unapproved marker', () => {
    const plan = planTimeLineRefresh(
      line({ isUnapprovedTime: false, workedMinutes: 90 }),
      entry({ isApproved: false, durationMinutes: 85, billableMinutes: 90 }),
      ctx,
    );
    expect(plan.outcome).toEqual({ lineId: LINE, status: 'refreshed', changed: ['workedMinutes', 'isUnapprovedTime'] });
    expect(plan.set).toEqual({ workedMinutes: 85, isUnapprovedTime: true });
  });

  it('a changed billed duration is reported as quantityDrifted and the line is left alone', () => {
    const plan = planTimeLineRefresh(line(), entry({ durationMinutes: 120, description: 'New note' }), ctx);
    expect(plan.outcome).toEqual({ lineId: LINE, status: 'quantityDrifted', lineQuantity: '1.50', entryQuantity: '2.00' });
    expect(plan.set).toBeUndefined();
  });

  it('a hand-edited line quantity is also drift, never overwritten', () => {
    const plan = planTimeLineRefresh(line({ quantity: '1.00' }), entry(), ctx);
    expect(plan.outcome.status).toBe('quantityDrifted');
    expect(plan.set).toBeUndefined();
  });

  it('never proposes a quantity, unit price or line total change', () => {
    const plan = planTimeLineRefresh(line({ workDate: null, workedMinutes: null, description: 'x' }), entry({ hourlyRate: '250.00' }), ctx);
    expect(Object.keys(plan.set ?? {}).sort()).toEqual(['description', 'workDate', 'workedMinutes']);
  });

  it('an unchanged line is reported unchanged with no write (refresh is idempotent)', () => {
    const plan = planTimeLineRefresh(line(), entry(), ctx);
    expect(plan.outcome).toEqual({ lineId: LINE, status: 'unchanged' });
    expect(plan.set).toBeUndefined();
  });

  it('leaves workDate NULL when the entry has no start time', () => {
    const plan = planTimeLineRefresh(line({ workDate: null }), entry({ startedAt: null }), ctx);
    expect(plan.outcome.status).toBe('unchanged');
  });

  it.each([
    ['source_missing', undefined, line()],
    ['source_missing', entry(), line({ sourceId: null })],
    ['billed_elsewhere', entry({ billingStatus: 'billed' }), line()],
    ['contract', entry({ billingStatus: 'contract' }), line()],
    ['no_charge', entry({ billingStatus: 'no_charge' }), line()],
    ['awaiting_approval', entry({ billingStatus: 'awaiting_approval' }), line()],
    ['other_org', entry({ orgId: '44444444-4444-4444-8444-444444444444' }), line()],
    ['not_billable', entry({ isBillable: false }), line()],
    ['not_ended', entry({ endedAt: null }), line()],
    ['currency_mismatch', entry({ currencyCode: 'EUR' }), line()],
    ['missing_rate', entry({ hourlyRate: null }), line()],
  ] as const)('skips with reason %s and writes nothing', (reason, e, l) => {
    const plan = planTimeLineRefresh(l, e, ctx);
    expect(plan.outcome).toEqual({ lineId: LINE, status: 'skipped', reason });
    expect(plan.set).toBeUndefined();
  });

  it('skips an entry a block of hours will bill (held), never refreshing it', () => {
    const plan = planTimeLineRefresh(line(), entry({ description: 'Changed' }), { ...ctx, isHeld: () => true });
    expect(plan.outcome).toEqual({ lineId: LINE, status: 'skipped', reason: 'held_for_hour_block' });
    expect(plan.set).toBeUndefined();
  });

  it('summarizes outcomes by status', () => {
    expect(summarizeRefresh([
      { lineId: 'a', status: 'refreshed', changed: ['description'] },
      { lineId: 'b', status: 'unchanged' },
      { lineId: 'c', status: 'skipped', reason: 'billed_elsewhere' },
      { lineId: 'd', status: 'quantityDrifted', lineQuantity: '1.00', entryQuantity: '2.00' },
      { lineId: 'e', status: 'refreshed', changed: ['workDate'] },
    ])).toEqual({ refreshed: 2, unchanged: 1, skipped: 1, quantityDrifted: 1 });
  });
});

describe('what was shown against what is so now', () => {
  const change = (over: object = {}) => ({ lineId: 'l1', timeEntryId: 't1', description: null, workDate: null, lineQuantity: '1.50', lineTotal: '150.00', entryQuantity: '2.00', entryTotal: '200.00', ...over });
  it('the same hours and amounts are the same, however they are written', () => {
    expect(sameTimeChanges([change()], [change({ lineQuantity: '1.5', entryTotal: '200' })])).toBe(true);
    expect(sameTimeChanges([], [])).toBe(true);
  });
  it.each([
    ['other hours on the invoice', [change({ lineQuantity: '1.75' })]],
    ['other hours on the timesheet', [change({ entryQuantity: '2.50' })]],
    ['another amount on the invoice', [change({ lineTotal: '165.00' })]],
    ['another amount for the hours of the timesheet', [change({ entryTotal: '220.00' })]],
    ['one more line', [change(), change({ lineId: 'l2' })]],
    ['another line', [change({ lineId: 'l2' })]],
    ['no difference any more', []],
  ])('%s is not what was shown', (_what, now) => {
    expect(sameTimeChanges(now, [change()])).toBe(false);
  });
});

describe('invoiceSourceChanges', () => {
  const PART = '44444444-4444-4444-8444-444444444444';
  const time = (over: Partial<SourceLine> = {}): SourceLine => ({
    id: LINE, sourceType: 'time_entry', sourceId: ENTRY, description: 'Replaced toner', quantity: '1.50', unitPrice: '100.00', lineTotal: '150.00',
    workDate: '2026-09-16', customerVisible: true, ...over,
  });
  const partLine = time({ sourceType: 'part', sourceId: PART, quantity: '1.00', unitPrice: '300.00', lineTotal: '300.00', workDate: null });
  const part = (over: Partial<RefreshPart> = {}): RefreshPart => ({
    id: PART, orgId: ORG, ticketId: null, catalogItemId: null, description: 'Toner', quantity: '1.00', unitPrice: '300.00', costBasis: null,
    isBillable: true, billingStatus: 'not_billed', currencyCode: 'USD', ...over,
  });
  const verdict = (l: SourceLine, e?: RefreshEntry, p?: RefreshPart, currencyCode = 'USD') => invoiceSourceChanges(
    [l], { entries: new Map(e ? [[e.id, e]] : []), parts: new Map(p ? [[p.id, p]] : []) }, { orgId: ORG, currencyCode },
  ).map(({ kind, keepable, sourceQuantity, sourceUnitPrice, sourceTotal }) => [kind, keepable, sourceQuantity, sourceUnitPrice, sourceTotal]);

  it('says nothing when nothing differs, however the numbers are written', () => {
    expect(verdict(time({ quantity: '1.5', unitPrice: '100' }), entry())).toEqual([]);
    expect(verdict(partLine, undefined, part())).toEqual([]);
    expect(verdict(time({ sourceType: 'manual', sourceId: null }))).toEqual([]);
  });

  it.each<[string, Partial<RefreshEntry>, unknown[]]>([
    ['hours', { durationMinutes: 120 }, ['changed', true, '2.00', '100.00', '200.00']],
    ['rate', { hourlyRate: '50.00' }, ['changed', true, '1.50', '50.00', '75.00']],
    ['not billable', { isBillable: false, hourlyRate: null }, ['not_billable', true, null, null, null]],
    ['a contract covers it', { billingStatus: 'contract', hourlyRate: null }, ['not_billable', false, null, null, null]],
    ['no charge', { billingStatus: 'no_charge' }, ['not_billable', false, null, null, null]],
    ['no rate', { hourlyRate: null }, ['no_rate', true, null, null, null]],
    ['another customer', { orgId: PART }, ['gone', false, null, null, null]],
  ])('time entry: %s', (_what, over, expected) => expect(verdict(time(), entry(over))).toEqual([expected]));

  it.each<[string, Partial<RefreshEntry>]>([
    ['billed by another invoice', { billingStatus: 'billed', hourlyRate: '50.00' }],
    ['waiting for approval', { billingStatus: 'awaiting_approval', hourlyRate: '50.00' }],
    ['another currency', { currencyCode: 'EUR', hourlyRate: '50.00' }],
    ['still running', { endedAt: null, hourlyRate: '50.00' }],
  ])('leaves it to the refusals of the issue: %s', (_what, over) => expect(verdict(time(), entry(over))).toEqual([]));

  it('compares a part, in a currency without decimals too', () => {
    expect(verdict(partLine, undefined, part({ quantity: '2.00', unitPrice: '30.00' }))).toEqual([['changed', true, '2.00', '30.00', '60.00']]);
    expect(verdict(partLine, undefined, part({ isBillable: false }))).toEqual([['not_billable', true, null, null, null]]);
    expect(verdict(partLine)).toEqual([['gone', false, null, null, null]]);
    expect(verdict(partLine, undefined, part({ quantity: '1.50', unitPrice: '333.00', currencyCode: 'JPY' }), 'JPY')).toEqual([['changed', true, '1.50', '333.00', '500.00']]);
  });

  it('asks about a hidden line only when issuing would refuse it', () => {
    const hidden = time({ customerVisible: false });
    expect(verdict(hidden, entry({ hourlyRate: '50.00' }))).toEqual([]);
    expect(verdict(hidden, entry({ isBillable: false, hourlyRate: null }))).toEqual([]);
    expect(verdict(hidden)).toEqual([['gone', false, null, null, null]]);
  });

  it('an answer fits only what was shown, and a line that was taken over bills just that', () => {
    const sources = { entries: new Map([[ENTRY, entry({ hourlyRate: '50.00' })]]), parts: new Map() };
    const now = invoiceSourceChanges([time()], sources, { orgId: ORG, currencyCode: 'USD' });
    expect(sameSourceChanges(now, now.map((c) => ({ ...c, sourceTotal: '75' })))).toBe(true);
    for (const shown of [[], [{ ...now[0]!, sourceUnitPrice: '40.00' }], [{ ...now[0]!, kind: 'gone' as const }], [{ ...now[0]!, sourceTotal: null }]]) {
      expect(sameSourceChanges(now, shown)).toBe(false);
    }
    expect(tookOverAsShown([time({ unitPrice: '50.00', lineTotal: '75.00' })], now)).toBe(true);
    expect(tookOverAsShown([time()], now)).toBe(false);
    expect(tookOverAsShown([], now)).toBe(false);
    expect(tookOverAsShown([], [{ ...now[0]!, kind: 'gone', sourceQuantity: null, sourceUnitPrice: null, sourceTotal: null }])).toBe(true);
  });
});
