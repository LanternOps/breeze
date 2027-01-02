// Test builders for printer rows. Imported only by *.test.ts(x) files.
import type { PrinterFleetRow, PrinterSupplyView, PrinterUsageRow } from '@breeze/shared';

export function supply(overrides: Partial<PrinterSupplyView> = {}): PrinterSupplyView {
  return {
    instance: '1',
    label: 'Black Toner',
    colorant: 'black',
    type: 'toner',
    kind: 'consumable',
    percent: 60,
    levelState: 'numeric',
    runsOutInDays: null,
    runsOutCapped: false,
    estimateBasis: null,
    lastReplacedOn: null,
    ...overrides,
  };
}

let seq = 0;

export function row(overrides: Partial<PrinterFleetRow> = {}): PrinterFleetRow {
  seq += 1;
  return {
    assetId: `asset-${seq}`,
    name: `Printer ${seq}`,
    orgId: 'org-1',
    orgName: 'Acme',
    siteId: 'site-1',
    siteName: 'HQ',
    ipAddress: '10.0.0.10',
    manufacturer: 'HP',
    model: 'LaserJet M479',
    serialNumber: null,
    state: 'ok',
    stateReason: null,
    lastPolledAt: '2026-12-03T14:56:00Z',
    lifeCount: 187434,
    pages30d: 3214,
    pages30dPartial: false,
    errors: [],
    supplies: [supply()],
    webPages: { state: 'unchecked', pages: [] },
    ...overrides,
  };
}

export function usageRow(overrides: Partial<PrinterUsageRow> = {}): PrinterUsageRow {
  seq += 1;
  return {
    assetId: `asset-${seq}`,
    name: `Printer ${seq}`,
    siteName: 'HQ',
    serialNumber: 'VNB3K12345',
    startCount: 9112,
    endCount: 9560,
    pages: 448,
    pagesPerDay: null,
    daysCovered: 11,
    partial: false,
    firstReadingOn: '2026-11-22',
    breaks: [],
    replaced: [],
    ...overrides,
  };
}
