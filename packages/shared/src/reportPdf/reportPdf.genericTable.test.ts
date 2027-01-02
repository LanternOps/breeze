import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildReportPdf, type BuildOpts } from './reportPdf';

const tables = vi.hoisted(() => [] as Array<{ head: string[][]; body: string[][]; startY: number }>);
vi.mock('jspdf-autotable', async (importOriginal) => {
  const actual = await importOriginal<typeof import('jspdf-autotable')>();
  const autoTable = (doc: never, table: never) => { tables.push(table); actual.autoTable(doc, table); };
  return { ...actual, autoTable, default: autoTable };
});
afterEach(() => { tables.length = 0; });

const opts: BuildOpts = { reportType: 'device_inventory', generatedAt: 'Nov 9, 2026', timezone: 'UTC' };
const device = {
  deviceId: '0b6f6a1e-4f0e-4a57-9d53-5c8f0e9d1a11', hostname: 'WS-01', displayName: 'Front desk', osType: 'macos',
  osVersion: '15.1', agentVersion: '1.0.0', status: 'maintenance', lastSeenAt: '2026-11-09T12:00:00Z',
  enrolledAt: '2026-01-02T12:00:00Z', cpuModel: 'M4', ramTotalMb: 16384, diskTotalGb: 512, serialNumber: 'SN1', productSku: 'SKU1',
};
const build = (rows: unknown[], extra: Partial<BuildOpts> = {}) => buildReportPdf(rows, { ...opts, ...extra });
/** Every drawn text with its baseline in mm, from an uncompressed page stream. */
const drawn = (rows: unknown[], extra: Partial<BuildOpts> = {}) => {
  const doc = build(rows, extra);
  const height = doc.internal.pageSize.getHeight();
  const page = (doc.internal as unknown as { pages: string[][] }).pages[1]!.join('\n');
  return [...page.matchAll(/(?:([\d.]+) TL\n)?[^\n]*\n?[\d.-]+ ([\d.-]+) Td\n((?:\(.*\) Tj\n?(?:T\*\s*)?)+)/g)]
    .flatMap((m) => [...m[3]!.matchAll(/\((.*?)\) Tj/g)].map((t) => ({ text: t[1]!, y: height - Number(m[2]) / (72 / 25.4) })));
};
const cell = (row: number, head: string) => tables[0]!.body[row]![tables[0]!.head[0]!.indexOf(head)];

describe('generic report table', () => {
  it('has no column of ids and says its heads in words', () => {
    build([device]);
    expect(tables[0]!.head[0]).toEqual([
      'Hostname', 'Display Name', 'Operating System', 'OS Version', 'Agent Version', 'Status', 'Last Seen', 'Enrolled',
      'Processor', 'Memory (MB)', 'Disk (GB)', 'Serial Number', 'Product SKU',
    ]);
    expect(tables[0]!.body[0]!.join(' ')).not.toContain(device.deviceId);
  });

  it('leaves out every kind of id column, and no other', () => {
    build([{ id: 1, org_id: 2, siteIds: 3, ticketId: 4, cveId: 'CVE-2026-1', paid: 5, grid: 6, productSku: 7 }]);
    expect(tables[0]!.head[0]).toEqual(['CVE', 'Paid', 'Grid', 'Product SKU']);
  });

  it('keeps the ids when there is nothing else to print', () => {
    build([{ deviceId: 'a' }]);
    expect(tables[0]!.body).toEqual([['a']]);
  });

  it('says operating systems and states in words', () => {
    build([device, { ...device, osType: 'windows', status: 'pending' }, { ...device, osType: null, status: 'unknown' }]);
    expect([0, 1, 2].map((i) => [cell(i, 'Operating System'), cell(i, 'Status')])).toEqual([
      ['macOS', 'In maintenance'], ['Windows', 'Pending enrollment'], ['—', 'Unknown'],
    ]);
  });

  it('says the words of an alert, and leaves free text as it was written', () => {
    build([{ title: 'low disk', severity: 'critical', status: 'pending', triggeredAt: null, deviceHostname: 'ws-01' }], { reportType: 'alert_summary' });
    expect(tables[0]!.head[0]).toEqual(['Title', 'Severity', 'Status', 'Triggered', 'Device']);
    expect(tables[0]!.body[0]).toEqual(['low disk', 'Critical', 'Pending', '—', 'ws-01']);
  });

  it('does not change the rows, which CSV and Excel use too', () => {
    const rows = [{ ...device }];
    build(rows);
    expect(rows).toEqual([device]);
  });

  it.each([
    ['from the option', { organizationName: 'Example Dental' }],
    ['from the summary', { summary: { org: { id: 'o', name: 'Example Dental' } } as never }],
  ])('prints the customer under the title, %s', (_name, extra) => {
    const texts = drawn([device], extra).map((t) => t.text);
    const title = texts.indexOf('Device Inventory');
    expect(title).toBeGreaterThanOrEqual(0);
    expect(texts[title + 1]).toBe('Example Dental');
    expect(Buffer.from(build([device], extra).output('arraybuffer')).toString('latin1')).toContain('/Title (Device Inventory report for Example Dental)');
  });

  it.each([[null], [undefined], ['  ']])('a report of no customer (%j) keeps its place on the page', (organizationName) => {
    build([device], { organizationName });
    build([device]);
    expect(tables[0]!.startY).toBe(tables[1]!.startY);
  });

  it('breaks a name that is wider than the page and starts the table below the whole head', () => {
    const organizationName = 'W'.repeat(130);
    const texts = drawn([device], { organizationName });
    const lines = texts.filter((t) => /^W{5,}$/.test(t.text));
    expect(lines.map((l) => l.text).join('')).toBe(organizationName);
    expect(lines.length).toBeGreaterThan(1);
    const meta = texts.find((t) => t.text.startsWith('Generated'))!;
    expect(tables[0]!.startY).toBeGreaterThan(meta.y + 3);
  });

  it('a report with no rows keeps its message below the head', () => {
    const texts = drawn([], { organizationName: 'W'.repeat(130) });
    const at = (start: string) => texts.find((t) => t.text.startsWith(start))!.y;
    expect(at('No data available')).toBeGreaterThan(at('Generated') + 5);
  });
});
