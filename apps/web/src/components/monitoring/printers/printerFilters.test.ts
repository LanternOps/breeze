import { describe, expect, it } from 'vitest';
import type { PrinterState } from '@breeze/shared';
import { STATE_ORDER, filterPrinters, lowestSupply, matchesStateFilter, soonestRunOut, sortPrinters } from './printerFilters';
import { row, supply } from './printerTestFixtures';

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

describe('filterPrinters', () => {
  it('searches name, org, site, model, serial and IP without case', () => {
    const rows = [row({ name: 'Front Desk', serialNumber: 'VNB3K12345' }), row({ name: 'Warehouse', orgName: 'Birch' })];
    expect(filterPrinters(rows, { state: 'all', siteId: null, query: 'vnb3' })).toHaveLength(1);
    expect(filterPrinters(rows, { state: 'all', siteId: null, query: 'BIRCH' })).toHaveLength(1);
  });

  it('matches site name, model and IP too', () => {
    const rows = [
      row({ siteName: 'Warehouse East', model: 'M479', ipAddress: '10.1.1.1' }),
      row({ siteName: 'HQ', model: 'HL-L2350', ipAddress: '192.168.5.20' }),
    ];
    expect(filterPrinters(rows, { state: 'all', siteId: null, query: 'east' })).toHaveLength(1);
    expect(filterPrinters(rows, { state: 'all', siteId: null, query: 'hl-l' })).toHaveLength(1);
    expect(filterPrinters(rows, { state: 'all', siteId: null, query: '192.168' })).toHaveLength(1);
  });

  it('applies state, then site, then query', () => {
    const rows = [
      row({ name: 'a', state: 'low', siteId: 's1' }),
      row({ name: 'b', state: 'low', siteId: 's2' }),
      row({ name: 'c', state: 'ok', siteId: 's1' }),
    ];
    expect(filterPrinters(rows, { state: 'attention', siteId: 's1', query: '' }).map((r) => r.name)).toEqual(['a']);
    expect(filterPrinters(rows, { state: 'all', siteId: 's1', query: '  ' }).map((r) => r.name)).toEqual(['a', 'c']);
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
