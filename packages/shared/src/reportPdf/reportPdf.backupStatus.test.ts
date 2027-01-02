import { describe, expect, it } from 'vitest';
import { buildReportPdf } from './reportPdf';
import type { BackupHealthRow } from '../types/backupHealth';
import type { BackupStatusReportData } from '../types/backupStatusReport';

const opts = { reportType: 'backup_status', generatedAt: 'Sep 15, 2026', timezone: 'UTC' };

// See reportPdf.test.ts for why this range is remapped: jsPDF's default font
// encodes text as WinAnsi (cp1252), which diverges from plain Latin-1 only in
// the 0x80-0x9F byte range. None of this file's own prose uses a character in
// that range (plain ASCII apostrophes/hyphens throughout), but the helper is
// copied verbatim for consistency with every sibling report PDF test and as a
// safety net against jsPDF's own default punctuation (e.g. an em dash in a
// generated label) landing in that range.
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

function row(partial: Partial<BackupHealthRow> & { key: string; name: string }): BackupHealthRow {
  return {
    source: 'breeze', providerKey: null, providerLabel: null, orgId: 'o1', orgName: 'Acme Legal',
    siteId: null, deviceId: 'd1', computerName: null, osType: 'workstation', accountType: 'endpoint',
    status: 'completed', health: 'healthy', recency: 'under_24h', covered: true, stale: false,
    lastSuccessAt: null, lastSessionAt: null, selectedBytes: null, usedBytes: null, errorsCount: 0,
    dataSources: [], history28d: [], agentOnline: null,
    verifiedBootableAt: null, verifiedBootable: null, verifiedBootableFailedChecks: null,
    lastTestRestoreAt: null, lastTestRestoreStatus: null,
    ...partial,
  } as BackupHealthRow;
}

const data: BackupStatusReportData = {
  org: { id: 'o1', name: 'Harlow & Pierce P.C.' },
  asOf: '2026-09-15T12:00:00.000Z',
  generatedAt: '2026-09-15T12:00:00.000Z',
  summary: {
    endpoints: { total: 3, covered: 1, uncovered: 2 },
    providerOnly: 1,
    m365Accounts: 0,
    byStatus: {
      completed: 1, completed_with_errors: 0, failed: 1, in_progress: 0,
      interrupted: 0, over_quota: 0, no_selection: 0, not_started: 1,
      no_backups: 0, unknown: 0,
    },
    byHealth: { healthy: 1, warning: 0, critical: 1, unknown: 1 },
    byRecency: { under_24h: 1, under_48h: 0, over_48h: 1, never: 1 },
  } as BackupStatusReportData['summary'],
  // Six buckets, `in_progress` (not `in_process`) — the shared W01
  // `BACKUP_STATUS_BUCKET_IDS` order. `other` is present here because the
  // fixture includes a `not_started` row (folded into `other`); Task 4's
  // builder omits this bucket entirely when its count is zero.
  statusBuckets: [
    { key: 'no_backups', count: 0, pct: 0 },
    { key: 'completed', count: 1, pct: 33.3 },
    { key: 'completed_with_errors', count: 0, pct: 0 },
    { key: 'in_progress', count: 0, pct: 0 },
    { key: 'unsuccessful', count: 1, pct: 33.3 },
    { key: 'other', count: 1, pct: 33.4 },
  ],
  recencyBuckets: [
    { key: 'never', count: 1, pct: 33.3 },
    { key: 'under_24h', count: 1, pct: 33.3 },
    { key: 'under_48h', count: 0, pct: 0 },
    { key: 'over_48h', count: 1, pct: 33.4 },
  ],
  rows: [
    row({
      key: 'provider:p1', name: 'LAW-SRV', source: 'provider', providerLabel: 'Cove Data Protection',
      computerName: 'LAW-SRV', osType: 'server', status: 'failed', health: 'critical', recency: 'over_48h',
      covered: false, selectedBytes: 5_000_000_000, usedBytes: 4_800_000_000, errorsCount: 3,
      dataSources: ['files', 'mssql'],
      history28d: [{ day: '2026-09-13', status: 'failed' }, { day: '2026-09-14', status: 'failed' }],
    }),
    row({
      key: 'breeze:d2', name: 'WKS-2', computerName: 'WKS-2', status: 'not_started', health: 'unknown',
      recency: 'never', selectedBytes: null, usedBytes: null,
    }),
    row({
      key: 'breeze:d1', name: 'SAM4', computerName: 'SAM4', status: 'completed', health: 'healthy',
      recency: 'under_24h', selectedBytes: 100_000_000, usedBytes: 90_000_000,
    }),
  ],
  truncated: false,
  options: { includeDevicesWithoutBackup: true, sources: ['breeze', 'provider'] },
};

describe('backup status report PDF', () => {
  it('names the second day as the range it is', () => {
    const recency = data.recencyBuckets.map((bucket) => (bucket.key === 'under_48h' ? { ...bucket, count: 1, pct: 33 } : bucket));
    const text = pdfText(buildReportPdf([], { ...opts, summary: { ...data, recencyBuckets: recency } }));
    expect(text).toContain('24 to 48 hours');
    expect(text).not.toContain('Under 48 hours');
  });

  it('renders the title, both bucket bars and the device table', () => {
    const doc = buildReportPdf([], { ...opts, summary: data });
    const text = pdfText(doc);
    expect(text).toContain('Backup Status Report');
    expect(text).toContain('Harlow & Pierce P.C.');
    expect(text).toContain('Status');
    expect(text).toContain('Completed');
    expect(text).toContain('Unsuccessful');
    expect(text).toContain('Other');
    expect(text).toContain('Last successful backup');
    expect(text).toContain('Never');
    expect(text).toContain('Under 24 hours');
    expect(text).toContain('Over 48 hours');
    expect(text).toContain('LAW-SRV');
    expect(text).toContain('SAM4');
    expect(text).toContain('WKS-2');
    expect(text).toContain('Not started');
    expect(text).toContain('Cove Data Protection');
    expect(text).toContain('Breeze');
    expect(text).toContain('Failed');
    expect(text).toContain('Server');
    expect(text).toContain('Workstation');
    expect(text).toContain('BACKUP STATUS');
  });

  it.each([['m365', 'm365_mail', 'Microsoft 365 mail'], ['gws', 'gws_shared_drive', 'Google shared drives']] as const)('labels %s workloads in the Type column', (accountType, workload, label) => {
    const text = pdfText(buildReportPdf([], { ...opts, summary: { ...data, rows: [row({ key: 'saas', name: 'Customer backup', accountType, osType: 'unknown', dataSources: [workload] })] } }));
    // jsPDF may wrap the narrow Type cell onto several PDF text operations.
    for (const word of label.split(' ')) expect(text).toContain(word);
    expect(text).not.toContain('(Unknown)');
  });

  it('counts endpoint devices separately from SaaS workloads, deduplicating devices across sources', () => {
    const rows = [
      row({ key: 'breeze:d1', name: 'Laptop', deviceId: 'd1' }),
      row({ key: 'provider:p1', name: 'Laptop copy', deviceId: 'd1', source: 'provider' }),
      row({ key: 'provider:p2', name: 'Vendor server', deviceId: null, source: 'provider' }),
      row({ key: 'provider:mail', name: 'Mail backup', accountType: 'm365', dataSources: ['m365_mail'], deviceId: null }),
      row({ key: 'provider:drive', name: 'Drive backup', accountType: 'gws', dataSources: ['gws_drive'], deviceId: null }),
    ];
    const text = pdfText(buildReportPdf([], { ...opts, summary: { ...data, rows, truncated: true } }));
    expect(text).toContain('2 devices and 2 SaaS workloads');
    expect(text).toContain('Devices and SaaS workloads');
    expect(text).toContain('(Resource)');
    expect(text).not.toContain('(Device)');
    expect(text).toContain('backup list is cut short');
    expect(text).not.toContain('5 devices');
  });

  it('reports zero devices for a SaaS-only snapshot', () => {
    const rows = [row({ key: 'provider:mail', name: 'Mail backup', accountType: 'm365', dataSources: ['m365_mail'], deviceId: null })];
    const text = pdfText(buildReportPdf([], { ...opts, summary: { ...data, rows } }));
    expect(text).toContain('0 devices and 1 SaaS workload');
    expect(text).toContain('(SaaS workloads)');
    expect(text).not.toContain('(Devices)');
  });

  it('counts a device backed up by both sources once in an endpoint-only snapshot', () => {
    const rows = [row({ key: 'breeze:d1', name: 'Laptop' }), row({ key: 'provider:p1', name: 'Laptop copy', source: 'provider' })];
    const text = pdfText(buildReportPdf([], { ...opts, summary: { ...data, rows } }));
    expect(text).toContain('1 device across both sources');
    expect(text).toContain('(Devices)');
    expect(text).toContain('(Device)');
  });

  it("formats the 'Figures as of' footer note in the viewer time zone, not raw ISO", () => {
    const text = pdfText(buildReportPdf([], { ...opts, timezone: 'Pacific/Auckland', summary: data }));
    expect(text).not.toContain('2026-09-15T12:00:00.000Z');
    // 12:00Z is already Sep 16 in Auckland (UTC+12), so the zone is honoured.
    expect(text).toMatch(/Figures as of Sep 16, 2026/);
  });

  it('renders an empty snapshot without throwing', () => {
    const empty: BackupStatusReportData = {
      ...data,
      rows: [],
      statusBuckets: data.statusBuckets.map((b) => ({ ...b, count: 0, pct: 0 })),
      recencyBuckets: data.recencyBuckets.map((b) => ({ ...b, count: 0, pct: 0 })),
    };
    const doc = buildReportPdf([], { ...opts, summary: empty });
    const text = pdfText(doc);
    expect(text).toContain("No devices matched this report's scope and filters.");
  });

  it('paginates a large device list and keeps the chrome on every page', () => {
    const rows = Array.from({ length: 80 }, (_, i) =>
      row({ key: `d${i}`, name: `PC-${i}`, status: 'completed', health: 'healthy' }));
    const doc = buildReportPdf([], { ...opts, summary: { ...data, rows } });
    expect(doc.getNumberOfPages()).toBeGreaterThan(1);
    const text = pdfText(doc);
    expect(text.match(/BACKUP STATUS/g)?.length).toBe(doc.getNumberOfPages());
  });

  it('prints a truncation note only when the row list was cut short', () => {
    const cut = pdfText(buildReportPdf([], { ...opts, summary: { ...data, truncated: true } }));
    expect(cut).toContain('Row limit reached');
    const full = pdfText(buildReportPdf([], { ...opts, summary: data }));
    expect(full).not.toContain('Row limit reached');
  });

  it('falls back to the generic table when the snapshot has no rows array', () => {
    const doc = buildReportPdf([{ hostname: 'x' }], {
      ...opts,
      summary: { org: { name: 'Acme' } } as unknown as BackupStatusReportData,
    });
    expect(pdfText(doc)).not.toContain('Backup Status Report');
  });

  it('prints an overdue completed row as "No recent backup" with its last success date (#12025)', () => {
    const text = pdfText(buildReportPdf([], {
      ...opts,
      summary: {
        ...data,
        rows: [row({ key: 'provider:old', name: 'OLD-SRV', status: 'completed', health: 'critical', recency: 'over_48h', covered: false, lastSuccessAt: '2026-03-23T12:00:00.000Z' })],
      },
    }));
    // The narrow Status column wraps, so assert word by word.
    for (const word of ['recent', 'Last:', 'Mar 23']) expect(text).toContain(word);
  });

  it('prints "No recent backup" without a Last: line when there was never a success (#12025)', () => {
    const text = pdfText(buildReportPdf([], {
      ...opts,
      summary: {
        ...data,
        rows: [row({ key: 'provider:never', name: 'NEVER-SRV', status: 'completed', health: 'critical', recency: 'never', covered: false, lastSuccessAt: null })],
      },
    }));
    expect(text).toContain('recent');
    expect(text).not.toContain('Last:');
  });

  describe('Verified bootable column', () => {
    const withRows = (rows: BackupHealthRow[]) => pdfText(buildReportPdf([], { ...opts, summary: { ...data, rows } }));
    const axcient = (partial: Partial<BackupHealthRow>) =>
      row({ key: 'provider:a', name: 'AX-SRV', source: 'provider', providerKey: 'axcient', providerLabel: 'Axcient x360Recover', ...partial });

    it('prints a Verified bootable column with Passed and n/a', () => {
      const text = withRows([
        axcient({ verifiedBootable: true }),
        row({ key: 'breeze:d1', name: 'WKS-1' }),
      ]);
      expect(text).toContain('Verified');
      expect(text).toContain('bootable');
      expect(text).toContain('Passed');
      expect(text).toContain('n/a');
    });

    it('prints Failed and Never run for Axcient rows', () => {
      const text = withRows([
        axcient({ key: 'provider:a1', verifiedBootable: false }),
        axcient({ key: 'provider:a2', verifiedBootable: null }),
      ]);
      expect(text).toContain('Failed');
      expect(text).toContain('Never run');
    });

    it('dates a passed or failed result, in the report timezone', () => {
      const text = pdfText(buildReportPdf([], {
        ...opts,
        timezone: 'America/Los_Angeles',
        summary: { ...data, rows: [axcient({ verifiedBootable: true, verifiedBootableAt: '2026-11-05T03:12:00.000Z' })] },
      }));
      expect(text).toContain('Passed');
      // 03:12 UTC on the 5th is still the 4th in Los Angeles.
      expect(text).toMatch(/Nov 4,/);
    });

    it('renders n/a for rows persisted before verified-bootable existed', () => {
      const legacy = (r: BackupHealthRow) => {
        const { verifiedBootable: _v, verifiedBootableAt: _a, verifiedBootableFailedChecks: _f, ...rest } = r;
        return rest as unknown as BackupHealthRow;
      };
      const text = withRows([
        legacy(row({ key: 'breeze:d1', name: 'OLD-WKS' })),
        // W01 shipped the adapter first, so a saved report can hold an Axcient row.
        legacy(axcient({ key: 'provider:a', name: 'OLD-AX' })),
      ]);
      expect(text).toContain('OLD-AX');
      expect(text).toContain('n/a');
      expect(text).not.toContain('Never run');
    });
  });

  describe('Last test restore column', () => {
    it('prints the status and the date, in the report timezone', () => {
      const text = pdfText(buildReportPdf([], {
        ...opts,
        timezone: 'America/Los_Angeles',
        summary: { ...data, rows: [row({ key: 'breeze:d1', name: 'WKS-1', lastTestRestoreAt: '2026-11-20T04:00:00.000Z', lastTestRestoreStatus: 'partial' })] },
      }));
      expect(text).toContain('restore');
      expect(text).toContain('Partial');
      // 04:00 UTC on the 20th is still the 19th in Los Angeles.
      expect(text).toMatch(/Nov 19,/);
    });

    it('renders legacy saved rows that omit the fields', () => {
      const legacy = (r: BackupHealthRow) => {
        const { lastTestRestoreAt: _a, lastTestRestoreStatus: _s, ...rest } = r;
        return rest as unknown as BackupHealthRow;
      };
      const text = pdfText(buildReportPdf([], { ...opts, summary: { ...data, rows: [legacy(row({ key: 'breeze:d1', name: 'OLD-WKS' }))] } }));
      expect(text).toContain('OLD-WKS');
      expect(text).toContain('restore');
    });
  });
});
