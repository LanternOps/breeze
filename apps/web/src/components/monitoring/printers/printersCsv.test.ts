import { describe, expect, it } from 'vitest';
import { suppliesCsv, usageCsv, type SuppliesCsvLabels, type UsageCsvLabels } from './printersCsv';
import { toPrinterRows } from '../../networkAssets/printerRows';
import { row as fleetRow, supply, usageRow } from './printerTestFixtures';

/** A printer as a row of the shared list, which is what the export takes. */
const row = (...args: Parameters<typeof fleetRow>) => toPrinterRows([fleetRow(...args)])[0]!;

const LABELS: SuppliesCsvLabels = {
  organization: 'Organization',
  site: 'Site',
  printer: 'Printer',
  model: 'Model',
  serial: 'Serial',
  state: 'State',
  lowestSupply: 'Lowest supply',
  lowestPercent: 'Lowest percent',
  runsOutDays: 'Runs out in days',
  pages30d: 'Pages, 30 days',
  pages30dPartial: 'Pages partial',
  lifeCount: 'Lifetime count',
  lastReading: 'Last reading',
};

const USAGE_LABELS: UsageCsvLabels = {
  organization: 'Organization',
  site: 'Site',
  printer: 'Printer',
  serial: 'Serial',
  startCount: 'Start count',
  endCount: 'End count',
  pages: 'Pages',
  pagesPerDay: 'Pages per day',
  daysCovered: 'Days covered',
  partial: 'Partial',
  replaced: 'Replaced',
  notes: 'Notes',
};

describe('suppliesCsv', () => {
  it('escapes a name with a comma, a quote and a leading equals sign', () => {
    const csv = suppliesCsv([row({ name: '=HP "Front", 2nd floor' })], LABELS);
    const [, line] = csv.split('\n');
    expect(line).toContain('""Front""');
    expect(line!.startsWith('=')).toBe(false);
    expect(csv.split('\n')).toHaveLength(2);
  });

  it('writes the header from the labels and machine state values', () => {
    const csv = suppliesCsv([
      row({
        orgName: 'Acme', siteName: 'HQ', name: 'Front', model: 'M479', serialNumber: 'VNB3', state: 'low',
        supplies: [supply({ label: 'Cyan', percent: 8, runsOutInDays: 5 })], pages30d: 3214, lifeCount: 187434,
        lastPolledAt: '2026-12-03T14:56:00Z',
      }),
    ], LABELS);
    const [header, line] = csv.split('\n');
    expect(header).toBe('"Organization","Site","Printer","Model","Serial","State","Lowest supply","Lowest percent","Runs out in days","Pages, 30 days","Pages partial","Lifetime count","Last reading"');
    expect(line).toBe('"Acme","HQ","Front","M479","VNB3","low","Cyan","8","5","3214","false","187434","2026-12-03T14:56:00Z"');
  });

  it('flags a partial 30-day count so a floor is not read as a total', () => {
    const csv = suppliesCsv([row({ pages30d: 1200, pages30dPartial: true })], LABELS);
    const [header, line] = csv.split('\n');
    expect(header).toContain('"Pages, 30 days","Pages partial"');
    expect(line).toContain('"1200","true"');
  });

  it('leaves empty cells for missing values', () => {
    const csv = suppliesCsv([row({ state: 'not_monitored', supplies: [], siteName: null, pages30d: null, lifeCount: null, lastPolledAt: null })], LABELS);
    expect(csv.split('\n')[1]).toContain('"not_monitored","","","","","false",""');
  });
});

describe('usageCsv', () => {
  it('usage csv has one line per usage row with machine notes', () => {
    const csv = usageCsv([{ orgId: 'o', orgName: 'Acme', totalPages: 448, printerCount: 1, replacements: 0,
      printers: [usageRow({ partial: true, breaks: [{ kind: 'reset', on: '2026-11-20' }] })] }], USAGE_LABELS);
    expect(csv.split('\n')[1]).toContain('reset:2026-11-20');
  });

  it('writes every org and row, replacements and break notes', () => {
    const csv = usageCsv([
      { orgId: 'a', orgName: 'Acme', totalPages: 10, printerCount: 2, replacements: 1, printers: [
        usageRow({ name: 'P1', replaced: [{ label: 'Cyan', on: '2026-11-12' }] }),
        usageRow({ name: 'P2', breaks: [{ kind: 'implausible_jump', on: '2026-11-21' }, { kind: 'reset', on: '2026-11-25' }] }),
      ] },
      { orgId: 'b', orgName: 'Birch', totalPages: 0, printerCount: 1, replacements: 0, printers: [usageRow({ name: 'P3', partial: true })] },
    ], USAGE_LABELS);
    const lines = csv.split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[1]).toContain('Cyan:2026-11-12');
    expect(lines[2]).toContain('implausible_jump:2026-11-21; reset:2026-11-25');
    expect(lines[3]).toMatch(/^"Birch"/);
    expect(lines[3]).toContain('"true"');
  });
});
