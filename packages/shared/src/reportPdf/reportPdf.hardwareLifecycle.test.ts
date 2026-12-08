import { describe, expect, it } from 'vitest';
import { buildReportPdf } from './reportPdf';
import type {
  HardwareLifecycleDeviceRow,
  HardwareLifecycleStorageRow,
  HardwareLifecycleStorageSection,
  HardwareLifecycleSummary,
} from '../types/hardwareLifecycleReport';

const opts = { reportType: 'hardware_lifecycle', generatedAt: 'Jun 10, 2026', timezone: 'UTC' };

// See reportPdf.test.ts for why WinAnsi bytes are mapped back before matching.
const CP1252_HIGH =
  '€‚ƒ„…†‡' +
  'ˆ‰Š‹ŒŽ' +
  '‘’“”•–—' +
  '˜™š›œžŸ';
const decodeWinAnsi = (s: string): string =>
  s.replace(/[-]/g, (ch) => CP1252_HIGH[ch.charCodeAt(0) - 0x80] ?? ch);

function pdfText(doc: ReturnType<typeof buildReportPdf>): string {
  return ((doc.internal as unknown as { pages: Array<string[] | undefined> }).pages ?? [])
    .filter((p): p is string[] => Array.isArray(p))
    .map((p) => decodeWinAnsi(p.join('\n')))
    .join('\n');
}

function row(partial: Partial<HardwareLifecycleDeviceRow> & { name: string }): HardwareLifecycleDeviceRow {
  return {
    id: partial.name, kind: 'device', os: 'Windows 11 Pro', osSupport: 'supported',
    purchaseDate: null, purchaseDateSource: null, warrantyEndDate: null, ageYears: null,
    replaceBy: null, replacement: 'unknown', warrantyExtended: false, lifeUsed: null,
    ...partial,
  };
}

const summary: HardwareLifecycleSummary = {
  org: { id: 'o1', name: 'Harlow & Pierce P.C.' },
  generatedAt: '2026-06-10T12:00:00.000Z',
  replaceAgeYears: 4,
  computers: { total: 3, byReplacement: { replace: 1, due_soon: 1, unknown: 1 }, byOsSupport: { supported: 1, ending: 1, ended: 1 } },
  otherEquipmentCount: 2,
  rows: [
    row({ name: 'SAM4', user: 'CORP\\sam.lee', manufacturer: 'Dell Inc.', model: 'OptiPlex 3050', serialNumber: '255P3W2', os: 'Windows 10 Pro', osSupport: 'ended', purchaseDate: '2019-04-01', purchaseDateSource: 'manual', warrantyEndDate: '2022-04-01', ageYears: 7.1, replaceBy: '2023-04-01', replacement: 'replace', lifeUsed: 1 }),
    row({ name: 'LAW-SRV', deviceKind: 'server', manufacturer: 'Dell Inc.', model: 'PowerEdge T340', os: 'Windows Server 2019', osSupport: 'ending', purchaseDate: '2021-10-01', purchaseDateSource: 'vendor', warrantyEndDate: '2026-11-30', ageYears: 4.7, replaceBy: '2026-11-30', replacement: 'due_soon', warrantyExtended: true, lifeUsed: 0.9 }),
    row({ name: 'MacBook-Air.local', manufacturer: 'Apple Inc.', os: 'macOS 26.3.1' }),
  ],
  other: [
    { id: 'p1', kind: 'manual_asset', name: 'Copier', manufacturer: 'Ricoh', model: 'IM C6010', category: 'printer' },
    { id: 'f1', kind: 'device', name: 'fw', manufacturer: 'SonicWALL', model: 'TZ300', category: 'firewall' },
  ],
  recommendations: [
    'Plan replacements for SAM4 this quarter, starting with SAM4 (7 years old).',
    'LAW-SRV is covered by warranty until November 2026; budget to replace it when coverage ends.',
  ],
};

describe('hardware lifecycle PDF', () => {
  it('renders the cover, plan table, other equipment and recommendations (legacy snapshot: no serverReplaceAgeYears falls back to the server default, not replaceAgeYears)', () => {
    const doc = buildReportPdf([], { ...opts, summary, branding: { name: 'Fabrikam MSP', logoDataUrl: null, logoAspect: null, contactEmail: 'pat@fabrikam.example', contactName: 'Pat' } });
    const text = pdfText(doc);
    expect(text).toContain('Hardware Lifecycle Report');
    expect(text).toContain('Harlow & Pierce P.C.');
    expect(text).toContain('The oldest computer due for replacement is 7 years old, and 1 no longer receives security updates.');
    expect(text).toContain('We are confirming purchase dates for 1 computer.');
    // The other-device count lives in the byline and its own section, not the glance paragraph.
    expect(text).not.toContain('We also manage');
    expect(text).toContain('2 other devices');
    // jsPDF escapes parentheses inside text operators.
    expect(text).not.toContain('not yet classified');
    expect(text).toContain('To approve or discuss this plan, contact Pat \\(pat@fabrikam.example\\).');
    expect(text).toContain('Replace now');
    expect(text).toContain('Due soon');
    expect(text).toContain('Purchase date unknown');
    expect(text).toContain('Q4 2026');
    // Status is the word alone; timing lives in the service-life column.
    expect(text).not.toContain('was due');
    expect(text).toMatch(/\d(\.\d)? yr over/);
    expect(text).toContain('Apr 2019');
    expect(text).toContain('Oct 2021 *');
    expect(text).toContain("* Purchase date taken from the manufacturer's ship record.");
    // Identity leads with the person; the hostname rides underneath.
    expect(text).toContain('Sam Lee');
    expect(text).toContain('Dell Inc. OptiPlex 3050');
    expect(text).toContain('SAM4');
    expect(text).toContain('MacBook-Air');
    // OS risk is a word, not only a colour; editions are stripped for the reader.
    expect(text).toContain('No security updates');
    expect(text).toContain('Support ending');
    expect(text).toContain('Windows 10');
    expect(text).not.toContain('Windows 10 Pro');
    expect(text).toMatch(/\d(\.\d)? yr over/);
    expect(text).toContain('We plan to replace a computer 4 years after purchase');
    // Budget scaffold: due now, then by quarter; servers in their own section.
    expect(text).toContain('Replacement schedule');
    expect(text).toContain('Workstations and laptops');
    expect(text).toContain('Servers');
    // summary fixture sets replaceAgeYears: 4 but omits serverReplaceAgeYears
    // entirely (a legacy snapshot predating that field) — the server line
    // must fall back to the documented default (5), never mirror the
    // workstation's 4.
    expect(text).toContain('We plan to replace a server 5 years after purchase');
    expect(text).not.toContain('—');
    expect(text).toContain('Expired Apr 2022');
    expect(text).toContain('Ricoh IM C6010 and SonicWALL TZ300');
    expect(text).toContain('What we recommend');
    expect(text).toContain('budget to replace it when coverage ends');
    expect(text).toContain('Figures come from live device records');
    expect(text).toContain('HARDWARE LIFECYCLE');
  });

  it('uses an explicit serverReplaceAgeYears for the server footer, distinct from the workstation age', () => {
    const doc = buildReportPdf([], { ...opts, summary: { ...summary, serverReplaceAgeYears: 6 } });
    const text = pdfText(doc);
    expect(text).toContain('We plan to replace a computer 4 years after purchase');
    expect(text).toContain('We plan to replace a server 6 years after purchase');
    expect(text).not.toContain('We plan to replace a server 4 years after purchase');
  });

  it('footnotes a row whose warranty lookup failed, distinct from a confirmed "no warranty" row (#5764)', () => {
    const failedLookupRow = row({
      name: 'FAILED-SYNC-PC',
      purchaseDate: '2019-01-01',
      purchaseDateSource: 'manual',
      warrantyEndDate: null,
      warrantyLookupFailed: true,
      ageYears: 7,
      replaceBy: '2023-01-01',
      replacement: 'replace',
    });
    const doc = buildReportPdf([], { ...opts, summary: { ...summary, rows: [failedLookupRow] } });
    const text = pdfText(doc);
    expect(text).toContain('Unable to verify †');
    expect(text).toContain('† Warranty status could not be verified during the last sync attempt.');
  });

  it('does not footnote warranty when no row has a failed lookup', () => {
    const doc = buildReportPdf([], { ...opts, summary });
    const text = pdfText(doc);
    expect(text).not.toContain('could not be verified');
  });

  it('renders an empty snapshot without throwing', () => {
    const doc = buildReportPdf([], { ...opts, summary: { rows: [], other: [], recommendations: ['Nothing needs your attention right now.'] } });
    const text = pdfText(doc);
    expect(text).toContain('No computers to plan for in this scope.');
    expect(text).toContain('Nothing needs your attention right now.');
  });

  it('paginates a large fleet and keeps the chrome on every page', () => {
    const rows = Array.from({ length: 60 }, (_, i) => row({ name: `PC-${i}`, purchaseDate: '2021-01-01', purchaseDateSource: 'manual', ageYears: 5.4, replaceBy: '2025-01-01', replacement: 'replace', lifeUsed: 1 }));
    const doc = buildReportPdf([], { ...opts, summary: { ...summary, rows } });
    expect(doc.getNumberOfPages()).toBeGreaterThan(1);
    const text = pdfText(doc);
    expect(text.match(/HARDWARE LIFECYCLE/g)?.length).toBe(doc.getNumberOfPages());
    // Every continuation page restates the plan heading and the legend.
    const continued = text.match(/Device replacement plan \\\(continued\\\)/g)?.length ?? 0;
    expect(continued).toBeGreaterThanOrEqual(doc.getNumberOfPages() - 2);
    expect(continued).toBeLessThanOrEqual(doc.getNumberOfPages() - 1);
    // A legend where the table starts and on every continuation page (the
    // callout draws its number and label as separate text objects; the table
    // may start on page 2 when the cover is full).
    const legends = text.match(/60 Replace now/g)?.length ?? 0;
    expect(legends).toBeGreaterThanOrEqual(doc.getNumberOfPages() - 1);
    expect(legends).toBeLessThanOrEqual(doc.getNumberOfPages());
    // The closing data note never gets a page of its own.
    expect(text.match(/HARDWARE LIFECYCLE/g)?.length).toBe(doc.getNumberOfPages());
  });

  it('falls back to the generic table when the snapshot has no rows array', () => {
    const doc = buildReportPdf([{ hostname: 'x' }], { ...opts, summary: { org: { name: 'Acme' } } as HardwareLifecycleSummary });
    expect(pdfText(doc)).not.toContain('Device replacement plan');
  });
});

describe('hardware lifecycle PDF: Storage section', () => {
  const GiB = 2 ** 30;
  const storageRow = (over: Partial<HardwareLifecycleStorageRow> = {}): HardwareLifecycleStorageRow => ({
    volumeId: 'v1', deviceId: 'd1', deviceName: 'SRV-FILE01', site: 'Main office', mountPoint: 'D:',
    totalBytes: 512 * GiB, inUseBytes: 470 * GiB, paceBytesPerDay: GiB, projectedFullOn: '2027-01-14',
    needBytes1y: 835 * GiB, needBytes3y: 1565 * GiB, estimated: false,
    ...over,
  });
  const storage = (over: Partial<HardwareLifecycleStorageSection> = {}): HardwareLifecycleStorageSection => ({
    forecastsComputedFor: '2026-12-03',
    within90: [], within180: [], fastestGrowers: [],
    totals: { within90: 0, within180: 0, fastestGrowers: 0 },
    gatheringCount: 0,
    ...over,
  });
  // The run's own day: every relative label counts from it, never the clock.
  const decRun = { ...summary, generatedAt: '2026-12-03T12:00:00.000Z' };
  const render = (s: HardwareLifecycleStorageSection) =>
    pdfText(buildReportPdf([], { ...opts, summary: { ...decRun, storage: s } }));
  // jsPDF escapes parentheses inside text operators.
  const esc = (s: string) => s.replace(/[()]/g, (c) => `\\${c}`);

  it('an old run with no storage key draws none of the section', () => {
    const text = pdfText(buildReportPdf([], { ...opts, summary: decRun }));
    expect(text).not.toContain('Projections as of');
    expect(text).not.toContain('No drives are projected');
    expect(text).not.toContain('Storage forecasts are not available');
    expect(text).not.toContain('Storage');
  });

  it('nothing computed yet: says forecasts are not available, never that nothing will fill', () => {
    const text = render(storage({ forecastsComputedFor: null }));
    expect(text).toContain('Storage forecasts are not available yet');
    expect(text).not.toContain('No drives are projected');
    expect(text).not.toContain('Projections as of');
  });

  it('all lists empty: nothing projected, and how many drives are still gathering history', () => {
    const text = render(storage({ gatheringCount: 3 }));
    expect(text).toContain('Projections as of 3 Dec 2026.');
    expect(text).toContain('No drives are projected to fill within 180 days.');
    expect(text).toContain('3 drives are still gathering history.');
    expect(render(storage({ gatheringCount: 1 }))).toContain('1 drive is still gathering history.');
  });

  it('lists a drive due within 90 days with its columns, the estimated mark and the footnote', () => {
    const text = render(storage({
      within90: [storageRow({ estimated: true })],
      within180: [storageRow({ volumeId: 'v2', deviceName: 'PC-ACCT-02', site: null, mountPoint: 'C:', projectedFullOn: '2027-05-20' })],
      totals: { within90: 1, within180: 1, fastestGrowers: 0 },
    }));
    expect(text).toContain('Projected to fill within 90 days');
    expect(text).toContain('Projected to fill in 91 to 180 days');
    expect(text).not.toContain('Fastest-growing drives');
    expect(text).toContain('SRV-FILE01');
    expect(text).toContain('Main office');
    expect(text).toContain(esc('14 Jan 2027 (in 42 days) *'));
    expect(text).toContain('May 2027');
    expect(text).toContain('470 GB / 512 GB');
    expect(text).toContain('+30.4 GB/month');
    expect(text).toContain('835 GB');
    expect(text).toContain('1.53 TB');
    for (const h of ['Device', 'Drive', 'In use / size', 'Growth', 'Full', 'Needed in 1 year', 'Needed in 3 years']) {
      expect(text).toContain(h);
    }
    expect(text).toContain('* Estimated: based partly on system-drive measurements from before daily disk history began.');
    expect(text).not.toContain('No drives are projected');
  });

  it('terabyte sizes print with two decimals and each stays on one line in its column', () => {
    const TiB = 2 ** 40;
    const text = render(storage({
      within90: [storageRow({
        totalBytes: 1.819 * TiB, inUseBytes: 1.819 * TiB - GiB, paceBytesPerDay: (1.25 * TiB) / 30.4375,
        needBytes1y: 14.71 * TiB, needBytes3y: 14.71 * TiB,
      })],
      totals: { within90: 1, within180: 0, fastestGrowers: 0 },
    }));
    // A wrapped cell would split these strings across draws.
    expect(text).toContain('1.82 TB / 1.82 TB');
    expect(text).toContain('+1.25 TB/month');
    expect(text.match(/\(14\.71 TB\) Tj/g)?.length).toBe(2);
  });

  it('the longest size string below 1 TB stays on one line in its column', () => {
    const text = render(storage({
      within90: [storageRow({ totalBytes: 1024 * GiB - 1, inUseBytes: 1023.9 * GiB })],
      totals: { within90: 1, within180: 0, fastestGrowers: 0 },
    }));
    expect(text).toContain('1,023.9 GB / 1,024 GB');
  });

  it('no estimated row, no footnote and no mark', () => {
    const text = render(storage({ within90: [storageRow()], totals: { within90: 1, within180: 0, fastestGrowers: 0 } }));
    expect(text).not.toContain('* Estimated');
    expect(text).toContain(esc('14 Jan 2027 (in 42 days)'));
    expect(text).not.toContain(esc('(in 42 days) *'));
  });

  it('a date on or before the run day reads "now", never a negative count', () => {
    const text = render(storage({
      forecastsComputedFor: '2026-11-25',
      within90: [storageRow({ projectedFullOn: '2026-11-30' })],
      totals: { within90: 1, within180: 0, fastestGrowers: 0 },
    }));
    expect(text).toContain('Projections as of 25 Nov 2026.');
    // The Full cell is the word alone.
    expect(text).toContain('(now) Tj');
    expect(text).not.toMatch(/in -\d+ day/);
  });

  it('a 255-character mount point is cut to two lines with "...", not printed whole', () => {
    const mount = `/srv/${'archive-volume-'.repeat(17)}`.slice(0, 255);
    const text = render(storage({ within90: [storageRow({ mountPoint: mount })], totals: { within90: 1, within180: 0, fastestGrowers: 0 } }));
    const driveCell = text.split('\n').filter((l) => l.includes('/srv/') || /archive-volume/.test(l));
    expect(driveCell.length).toBe(2);
    expect(driveCell[1]).toContain('...');
    expect(text).not.toContain(mount.slice(-40));
  });

  it('a capped table says how many more', () => {
    const rows = Array.from({ length: 25 }, (_, i) => storageRow({ volumeId: `v${i}`, deviceName: `PC-${i}` }));
    const text = render(storage({ within90: rows, totals: { within90: 30, within180: 0, fastestGrowers: 0 } }));
    expect(text).toContain('and 5 more.');
  });

  it('lists the fastest growers; a slow steady drive reads "beyond 3 years"', () => {
    const text = render(storage({
      fastestGrowers: [
        storageRow({ volumeId: 'g1', projectedFullOn: '2028-03-01' }),
        storageRow({ volumeId: 'g2', projectedFullOn: null, paceBytesPerDay: GiB / 100 }),
      ],
      totals: { within90: 0, within180: 0, fastestGrowers: 2 },
    }));
    expect(text).toContain('No drives are projected to fill within 180 days.');
    expect(text).toContain('Fastest-growing drives');
    expect(text).toContain('Mar 2028');
    expect(text).toContain('beyond 3 years');
  });

  it('a table that runs onto a new page restates its heading', () => {
    const rows = Array.from({ length: 25 }, (_, i) => storageRow({ volumeId: `v${i}`, deviceName: `PC-${i}` }));
    const big = Array.from({ length: 60 }, (_, i) => row({ name: `PC-${i}`, purchaseDate: '2021-01-01', purchaseDateSource: 'manual', ageYears: 5.4, replaceBy: '2025-01-01', replacement: 'replace', lifeUsed: 1 }));
    const doc = buildReportPdf([], {
      ...opts,
      summary: { ...decRun, rows: big, storage: storage({ within90: rows, within180: rows, totals: { within90: 25, within180: 25, fastestGrowers: 0 } }) },
    });
    const text = pdfText(doc);
    expect(text).toMatch(/Projected to fill (within 90 days|in 91 to 180 days) \\\(continued\\\)/);
    expect(text.match(/HARDWARE LIFECYCLE/g)?.length).toBe(doc.getNumberOfPages());
  });
});
