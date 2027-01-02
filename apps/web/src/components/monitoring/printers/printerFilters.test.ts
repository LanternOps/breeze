import { describe, expect, it } from 'vitest';
import type { PrinterState } from '@breeze/shared';
import { matchesStateFilter, sortPrinters } from './oldPrinterRules';
import { STATE_ORDER, filterUsage, lowestSupply, matchesUsageSearch, soonestRunOut } from './printerFilters';
import { row, supply, usageRow } from './printerTestFixtures';

describe('matchesStateFilter', () => {
  it('attention matches low and critical only', () => {
    expect((['ok', 'low', 'critical', 'not_reporting'] as PrinterState[]).map((state) => matchesStateFilter(row({ state }), 'attention')))
      .toEqual([false, true, true, false]);
  });

  it('monitored excludes only not_monitored', () => {
    expect(matchesStateFilter(row({ state: 'not_monitored' }), 'monitored')).toBe(false);
    expect(matchesStateFilter(row({ state: 'no_supply_data' }), 'monitored')).toBe(true);
  });

  it('runs_out_soon looks at estimates, not state', () => {
    expect(matchesStateFilter(row({ state: 'ok', supplies: [supply({ runsOutInDays: 14 })] }), 'runs_out_soon')).toBe(true);
    expect(matchesStateFilter(row({ supplies: [supply({ runsOutInDays: 15 })] }), 'runs_out_soon')).toBe(false);
  });

  it('not_reporting and not_monitored match their own state; all matches everything', () => {
    expect(matchesStateFilter(row({ state: 'not_reporting' }), 'not_reporting')).toBe(true);
    expect(matchesStateFilter(row({ state: 'ok' }), 'not_reporting')).toBe(false);
    expect(matchesStateFilter(row({ state: 'not_monitored' }), 'not_monitored')).toBe(true);
    expect(matchesStateFilter(row({ state: 'not_monitored' }), 'all')).toBe(true);
  });
});

describe('filterUsage', () => {
  const orgs = [
    { orgId: 'a', orgName: 'Acme', totalPages: 30, printerCount: 1, replacements: 0, printers: [usageRow({ assetId: 'one', serialNumber: 'S1', pages: 10 }), usageRow({ assetId: 'one', serialNumber: 'S2', pages: 20 })] },
    { orgId: 'b', orgName: 'Birch', totalPages: 5, printerCount: 1, replacements: 1, printers: [usageRow({ assetId: 'two', serialNumber: 'S3', pages: 5, replaced: [{ label: 'Cyan', on: '2026-11-12' }] })] },
  ];

  it('totals only the rows that are left, and leaves out an organization without any', () => {
    expect(filterUsage(orgs, ({ serialNumber }) => serialNumber === 'S2')).toEqual([
      { orgId: 'a', orgName: 'Acme', totalPages: 20, printerCount: 1, replacements: 0, printers: [orgs[0]!.printers[1]] },
    ]);
    expect(filterUsage(orgs, () => true)).toEqual(orgs);
  });

  it('hands over the organization with each printer', () => {
    expect(filterUsage(orgs, (_printer, org) => org.orgName === 'Birch').map((org) => org.orgId)).toEqual(['b']);
  });
});

describe('matchesUsageSearch', () => {
  const printer = usageRow({ name: 'Front Desk', serialNumber: 'VNB3K12345', siteName: 'HQ' });

  it.each([['vnb3', true], ['DESK', true], ['hq', true], ['acme', true], ['  ', true], ['warehouse', false]])('"%s": %s', (query, found) => {
    expect(matchesUsageSearch(printer, 'Acme', query)).toBe(found);
  });
});

describe('sortPrinters', () => {
  it('sorts critical first, not_monitored last, then by lowest percent', () => {
    const sorted = sortPrinters([row({ name: 'c', state: 'not_monitored', supplies: [] }), row({ name: 'b', state: 'low', supplies: [supply({ percent: 18 })] }),
      row({ name: 'a', state: 'low', supplies: [supply({ percent: 12 })] }), row({ name: 'd', state: 'critical', supplies: [supply({ percent: 4 })] })]);
    expect(sorted.map((r) => r.name)).toEqual(['d', 'a', 'b', 'c']);
  });

  it('puts rows with no percent after rows with one, then sorts by name', () => {
    const sorted = sortPrinters([
      row({ name: 'z', state: 'ok', supplies: [supply({ percent: null, levelState: 'ok' })] }),
      row({ name: 'y', state: 'ok', supplies: [supply({ percent: 80 })] }),
      row({ name: 'x', state: 'ok', supplies: [supply({ percent: null, levelState: 'unknown' })] }),
    ]);
    expect(sorted.map((r) => r.name)).toEqual(['y', 'x', 'z']);
  });

  it('does not mutate its input', () => {
    const input = [row({ name: 'b', state: 'ok' }), row({ name: 'a', state: 'critical' })];
    sortPrinters(input);
    expect(input.map((r) => r.name)).toEqual(['b', 'a']);
  });
});

describe('sortPrinters by a column', () => {
  // In no column the same order as in another, nor as by attention.
  const ROWS = [
    row({ name: 'a', orgName: 'Birch', siteName: 'West', supplies: [supply({ percent: 40, runsOutInDays: 9 })], pages30d: 900, lastPolledAt: '2026-12-03T00:00:00Z' }),
    row({ name: 'b', orgName: 'Cedar', siteName: 'East', supplies: [supply({ percent: 9, runsOutInDays: 30 })], pages30d: 1000, lastPolledAt: '2026-12-01T00:00:00Z' }),
    row({ name: 'c', orgName: 'Acme', siteName: 'North', supplies: [supply({ percent: 70, runsOutInDays: 20 })], pages30d: 80, lastPolledAt: '2026-12-02T00:00:00Z' }),
  ];
  it.each([
    ['printer', 'abc'], ['org', 'cab'], ['site', 'bca'], ['lowest', 'bac'], ['runsOut', 'acb'], ['pages', 'cab'], ['lastReading', 'bca'],
  ] as const)('%s', (key, order) => {
    const names = (direction: 'asc' | 'desc') => sortPrinters(ROWS, { key, direction }).map((r) => r.name).join('');
    expect(names('asc')).toBe(order);
    expect(names('desc')).toBe([...order].reverse().join(''));
  });
});

it('STATE_ORDER puts what needs attention first', () => {
  const states = Object.keys(STATE_ORDER) as PrinterState[];
  expect(states.sort((a, b) => STATE_ORDER[a] - STATE_ORDER[b]))
    .toEqual(['critical', 'low', 'not_reporting', 'no_supply_data', 'ok', 'not_monitored']);
});

describe('lowestSupply / soonestRunOut', () => {
  it('read a row that has only the supplies', () => {
    const facts = { supplies: [supply({ label: 'Black', percent: 40, runsOutInDays: 30 })] };
    expect(lowestSupply(facts)?.label).toBe('Black');
    expect(soonestRunOut(facts)?.label).toBe('Black');
  });

  it('picks the smallest non-null value', () => {
    const r = row({
      supplies: [
        supply({ label: 'Black', percent: 40, runsOutInDays: 30 }),
        supply({ label: 'Cyan', percent: 8, runsOutInDays: null }),
        supply({ label: 'Magenta', percent: null, runsOutInDays: 5 }),
      ],
    });
    expect(lowestSupply(r)?.label).toBe('Cyan');
    expect(soonestRunOut(r)?.label).toBe('Magenta');
  });

  it('returns null when nothing is numeric', () => {
    const r = row({ supplies: [supply({ percent: null, levelState: 'ok' })] });
    expect(lowestSupply(r)).toBeNull();
    expect(soonestRunOut(r)).toBeNull();
    expect(lowestSupply(row({ supplies: [] }))).toBeNull();
  });
});
