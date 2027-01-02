import { describe, expect, it } from 'vitest';
import type { FilterCondition, FilterConditionGroup, PrinterState } from '@breeze/shared';
import { matchesStateFilter, sortPrinters } from '../monitoring/printers/oldPrinterRules';
import type { PrinterStateFilter } from '../monitoring/printers/printerFilters';
import { row, supply } from '../monitoring/printers/printerTestFixtures';
import { PRINTER_LEGACY_KEYS } from './legacyPrinterKeys';
import { matchesPrinterRow, toPrinterRows } from './printerRows';

const where = (field: string, operator: string, value: unknown = '') => ({ field, operator, value }) as FilterCondition;
const and = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const or = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'OR', conditions });
const [ORG_A, ORG_B] = ['aaaaaaaa-0000-4000-8000-000000000001', 'bbbbbbbb-0000-4000-8000-000000000002'];
const [HQ, LAB] = ['cccccccc-0000-4000-8000-000000000003', 'dddddddd-0000-4000-8000-000000000004'];

const PRINTERS = [
  row({ assetId: 'crit', name: 'Crit', orgId: ORG_A, siteId: HQ, state: 'critical', supplies: [supply({ percent: 4, runsOutInDays: 3 }), supply({ runsOutInDays: 40 })] }),
  row({ assetId: 'low', name: 'Low', orgId: ORG_A, siteId: LAB, state: 'low', model: 'OfficeJet 9', supplies: [supply({ percent: 15, runsOutInDays: 14 })] }),
  row({ assetId: 'ok', name: 'Fine', orgId: ORG_B, siteId: HQ, state: 'ok', model: null, supplies: [supply({ runsOutInDays: 15 })] }),
  row({ assetId: 'quiet', name: 'Quiet', orgId: ORG_B, siteId: HQ, state: 'not_reporting', model: ' ', supplies: [supply({ runsOutInDays: 0 })] }),
  row({ assetId: 'blank', name: 'Blank', orgId: ORG_B, siteId: HQ, state: 'no_supply_data', supplies: [] }),
  row({ assetId: 'none', name: 'None', orgId: ORG_B, siteId: HQ, state: 'not_monitored', supplies: [] }),
];
const ROWS = toPrinterRows(PRINTERS);
const found = (filter: FilterConditionGroup | null, search = '') => ROWS.filter((r) => matchesPrinterRow(r, filter, search)).map((r) => r.id).sort();

describe('toPrinterRows', () => {
  it('carries what the printers answer knows, and no asset facts', () => {
    const printer = row({ assetId: 'p1', serialNumber: 'SN1', stateReason: 'failing', errors: ['jam'] });
    expect(toPrinterRows([printer])).toEqual([{
      id: 'p1', name: printer.name, orgId: 'org-1', orgName: 'Acme', siteId: 'site-1', siteName: 'HQ',
      ipAddress: '10.0.0.10', manufacturer: 'HP', model: 'LaserJet M479', facts: null,
      printer: {
        serialNumber: 'SN1', state: 'ok', stateReason: 'failing', lastPolledAt: '2026-12-03T14:56:00Z', lifeCount: 187434,
        pages30d: 3214, pages30dPartial: false, errors: ['jam'], supplies: printer.supplies,
        webPages: { state: 'unchecked', pages: [] },
      },
    }]);
  });

  it('orders by name and leaves the answer as it is', () => {
    const answer = [row({ assetId: 'b', name: 'b' }), row({ assetId: 'z', name: 'a' }), row({ assetId: 'c', name: 'C' }), row({ assetId: 'y', name: 'a' })];
    expect(toPrinterRows(answer).map((r) => r.id)).toEqual(['y', 'z', 'b', 'c']);
    expect(answer.map((r) => r.assetId)).toEqual(['b', 'z', 'c', 'y']);
  });

  it('gives equal printers the order the supplies table gives them', () => {
    const equal = ['Printer 10', 'printer 2', 'Émile', 'Zeta', 'emu', 'Printer 2'].map((name) => row({ name }));
    expect(toPrinterRows(equal).map((r) => r.name)).toEqual(sortPrinters(equal).map((r) => r.name));
  });
});

describe('matchesPrinterRow', () => {
  it.each<[string, FilterConditionGroup | null, string[]]>([
    ['no filter', null, ['blank', 'crit', 'low', 'none', 'ok', 'quiet']],
    ['organization equals', and(where('organization', 'equals', ORG_A)), ['crit', 'low']],
    ['organization in capitals', and(where('organization', 'equals', ORG_A!.toUpperCase())), ['crit', 'low']],
    ['organization notEquals', and(where('organization', 'notEquals', ORG_A)), ['blank', 'none', 'ok', 'quiet']],
    ['site in', and(where('site', 'in', [LAB])), ['low']],
    ['site notIn', and(where('site', 'notIn', [HQ])), ['low']],
    ['printerState equals', and(where('printerState', 'equals', 'ok')), ['ok']],
    ['printerState in', and(where('printerState', 'in', ['critical', 'low'])), ['crit', 'low']],
    ['printerState notEquals', and(where('printerState', 'notEquals', 'ok')), ['blank', 'crit', 'low', 'none', 'quiet']],
    ['printerState notIn', and(where('printerState', 'notIn', ['ok', 'low', 'critical'])), ['blank', 'none', 'quiet']],
    ['runs out within, the soonest supply', and(where('runsOutWithinDays', 'lessThanOrEquals', 14)), ['crit', 'low', 'quiet']],
    ['runs out within 0 days', and(where('runsOutWithinDays', 'lessThanOrEquals', 0)), ['quiet']],
    ['model contains, any case', and(where('model', 'contains', 'laserJET')), ['blank', 'crit', 'none']],
    ['model notContains keeps the ones without a model', and(where('model', 'notContains', 'laserjet')), ['low', 'ok', 'quiet']],
    ['model isEmpty', and(where('model', 'isEmpty')), ['ok', 'quiet']],
    ['model isNotEmpty', and(where('model', 'isNotEmpty')), ['blank', 'crit', 'low', 'none']],
    ['AND', and(where('organization', 'equals', ORG_A), where('printerState', 'equals', 'low')), ['low']],
    ['OR', or(where('site', 'equals', LAB), where('printerState', 'equals', 'ok')), ['low', 'ok']],
    ['a group in a group', and(where('organization', 'equals', ORG_B), or(where('printerState', 'equals', 'ok'), and(where('model', 'isEmpty'), where('runsOutWithinDays', 'lessThanOrEquals', 1)))), ['ok', 'quiet']],
    ['a field it does not know finds nothing', or(where('type', 'notEquals', 'nas')), []],
    ['an operator it does not know finds nothing', and(where('printerState', 'contains', 'o')), []],
  ])('%s', (_name, filter, ids) => expect(found(filter)).toEqual(ids));

  it.each([
    ['name', 'cano'], ['organization', 'umbrella'], ['site', 'annex'], ['model', 'mfp'], ['serial number', 'vnb-7'], ['address', '192.0.2'],
  ])('the search looks in the %s, in any case', (_name, text) => {
    const [only] = toPrinterRows([row({ name: 'Canon', orgName: 'Umbrella', siteName: 'Annex', model: 'MFP 4', serialNumber: 'VNB-7', ipAddress: '192.0.2.8', manufacturer: 'Lexmark' })]);
    expect(matchesPrinterRow(only!, null, ` ${text.toUpperCase()} `)).toBe(true);
    // Not in the manufacturer, and not across two fields.
    expect(matchesPrinterRow(only!, null, 'lexmark')).toBe(false);
    expect(matchesPrinterRow(only!, null, 'canon umbrella')).toBe(false);
  });

  it('takes the search and the filter together', () => {
    expect(found(and(where('organization', 'equals', ORG_A)), 'crit')).toEqual(['crit']);
    expect(found(and(where('organization', 'equals', ORG_B)), 'crit')).toEqual([]);
  });

  it('a printer with no site, model, serial number or address is searched by its name', () => {
    const [bare] = toPrinterRows([row({ name: 'Bare', siteName: null, model: null, serialNumber: null, ipAddress: null })]);
    expect(matchesPrinterRow(bare!, null, 'null')).toBe(false);
    expect(matchesPrinterRow(bare!, null, 'bare')).toBe(true);
  });
});

describe('an old state picks the printers it picked', () => {
  const STATES: PrinterState[] = ['critical', 'low', 'not_reporting', 'no_supply_data', 'ok', 'not_monitored'];
  const SUPPLIES = [[], [supply()], [supply({ runsOutInDays: 14 })], [supply({ runsOutInDays: 15 })], [supply({ runsOutInDays: 90 }), supply({ runsOutInDays: 2 })]];
  const every = STATES.flatMap((state) => SUPPLIES.map((supplies) => row({ state, supplies })));

  it.each<PrinterStateFilter>(['all', 'monitored', 'attention', 'runs_out_soon', 'not_reporting', 'not_monitored'])('%s', (state) => {
    const condition = PRINTER_LEGACY_KEYS.state!([state]) as FilterCondition | undefined;
    const before = every.filter((printer) => matchesStateFilter(printer, state)).map((p) => p.assetId).sort();
    const after = toPrinterRows(every).filter((r) => matchesPrinterRow(r, condition ? and(condition) : null, '')).map((r) => r.id).sort();
    expect(before.length).toBeGreaterThan(0);
    expect(after).toEqual(before);
  });
});
