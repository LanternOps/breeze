import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import type {
  HardwareLifecycleStorageRow,
  HardwareLifecycleStorageSection,
  HardwareLifecycleSummary,
} from '@breeze/shared';
import ReportPreview from './ReportPreview';

const GENERATED_AT = '2026-12-03T15:30:00.000Z';

function legacySummary(): HardwareLifecycleSummary {
  return {
    org: { name: 'Acme' },
    generatedAt: GENERATED_AT,
    replaceAgeYears: 4,
    computers: { total: 3, byReplacement: { supported: 1, due_soon: 1, replace: 1 } },
    otherEquipmentCount: 0,
    rows: [],
    other: [],
    recommendations: ['Replace one computer this quarter.'],
  };
}

function row(overrides: Partial<HardwareLifecycleStorageRow> = {}): HardwareLifecycleStorageRow {
  return {
    volumeId: 'vol-1',
    deviceId: 'dev-1',
    deviceName: 'SRV-FILE01',
    site: 'Head office',
    mountPoint: 'D:',
    totalBytes: 2 ** 40 * 2,
    inUseBytes: 2 ** 40 * 1.8,
    paceBytesPerDay: 4 * 2 ** 30,
    projectedFullOn: '2027-01-14',
    needBytes1y: 2 ** 40 * 3,
    needBytes3y: 2 ** 40 * 6,
    estimated: false,
    ...overrides,
  };
}

function storage(overrides: Partial<HardwareLifecycleStorageSection> = {}): HardwareLifecycleStorageSection {
  const within90 = overrides.within90 ?? [row()];
  return {
    forecastsComputedFor: '2026-12-03',
    within90,
    within180: [],
    fastestGrowers: [],
    totals: { within90: within90.length, within180: 0, fastestGrowers: 0 },
    gatheringCount: 0,
    ...overrides,
  };
}

const dataOf = (summary: unknown, generatedAt = GENERATED_AT) => ({
  type: 'hardware_lifecycle' as const,
  format: 'pdf',
  generatedAt,
  data: { rows: [], rowCount: 0, summary: summary as Record<string, unknown> },
});

const SECTION_TEXT = [
  'Projections as of',
  'No drives are projected to fill',
  'Storage forecasts are not available',
  'Still gathering history',
];

afterEach(() => {
  vi.useRealTimers();
});

describe('ReportPreview: hardware_lifecycle storage section', () => {
  it('a run stored before the section existed draws no Storage section at all', () => {
    render(<ReportPreview data={dataOf(legacySummary())} />);
    expect(screen.getByTestId('lifecycle-summary')).toBeInTheDocument();
    expect(screen.queryByTestId('lifecycle-storage')).toBeNull();
    for (const text of SECTION_TEXT) expect(document.body.textContent).not.toContain(text);
  });

  it('a within-90 row renders one row linking to the device Storage card', () => {
    render(<ReportPreview data={dataOf({ ...legacySummary(), storage: storage() })} />);
    const section = screen.getByTestId('lifecycle-storage');
    expect(section.textContent).toContain('Projections as of 3 Dec 2026');
    const rows = within(section).getAllByTestId('lifecycle-storage-row');
    expect(rows).toHaveLength(1);
    expect(within(rows[0]!).getByRole('link').getAttribute('href')).toBe('/devices/dev-1#performance/storage');
    expect(rows[0]!.textContent).toContain('SRV-FILE01');
    expect(rows[0]!.textContent).toContain('Head office');
    expect(rows[0]!.textContent).toContain('D:');
    expect(rows[0]!.textContent).toContain('1.8 TB of 2 TB in use');
    expect(rows[0]!.textContent).toContain('+121.8 GB/month');
    expect(within(section).getByTestId('lifecycle-storage-tile-within90').textContent).toContain('1');
    expect(within(section).getByTestId('lifecycle-storage-tile-within180').textContent).toContain('0');
    expect(within(section).getByTestId('lifecycle-storage-tile-gathering').textContent).toContain('0');
    expect(section.textContent).not.toContain('volume');
  });

  it('no forecasts computed yet: says so, with no tiles and no list', () => {
    const s = storage({ forecastsComputedFor: null, within90: [], gatheringCount: 4 });
    render(<ReportPreview data={dataOf({ ...legacySummary(), storage: s })} />);
    const section = screen.getByTestId('lifecycle-storage');
    expect(section.textContent).toContain(
      'Storage forecasts are not available yet. Each drive needs about three weeks of daily history.',
    );
    expect(within(section).queryByTestId('lifecycle-storage-tile-within90')).toBeNull();
    expect(within(section).queryByTestId('lifecycle-storage-tile-gathering')).toBeNull();
    expect(within(section).queryAllByTestId('lifecycle-storage-row')).toHaveLength(0);
    expect(section.textContent).not.toContain('No drives are projected');
  });

  it('every list empty and three drives gathering: nothing projected, gathering tile reads 3', () => {
    const s = storage({ within90: [], gatheringCount: 3 });
    render(<ReportPreview data={dataOf({ ...legacySummary(), storage: s })} />);
    const section = screen.getByTestId('lifecycle-storage');
    expect(section.textContent).toContain('No drives are projected to fill within 180 days.');
    expect(within(section).getByTestId('lifecycle-storage-tile-gathering').textContent).toContain('3');
    expect(within(section).queryAllByTestId('lifecycle-storage-row')).toHaveLength(0);
  });

  it('only slow growers: still says nothing is projected to fill within 180 days, as the PDF does', () => {
    const s = storage({
      within90: [],
      fastestGrowers: [row({ volumeId: 'g1', projectedFullOn: '2028-03-01' })],
      totals: { within90: 0, within180: 0, fastestGrowers: 1 },
    });
    render(<ReportPreview data={dataOf({ ...legacySummary(), storage: s })} />);
    expect(screen.getByTestId('lifecycle-storage').textContent).toContain('No drives are projected to fill within 180 days.');
  });

  it('a capped list says how many more there are', () => {
    const rows = Array.from({ length: 25 }, (_, i) =>
      row({ volumeId: `vol-${i}`, deviceId: `dev-${i}`, deviceName: `PC-${i}` }));
    const s = storage({ within90: rows, totals: { within90: 30, within180: 0, fastestGrowers: 0 } });
    render(<ReportPreview data={dataOf({ ...legacySummary(), storage: s })} />);
    const section = screen.getByTestId('lifecycle-storage');
    expect(within(section).getAllByTestId('lifecycle-storage-row')).toHaveLength(25);
    expect(within(section).getByTestId('lifecycle-storage-tile-within90').textContent).toContain('30');
    expect(section.textContent).toContain('and 5 more.');
  });

  it('counts days from the run generated day, never the clock', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2031-06-01T12:00:00.000Z'));
    render(<ReportPreview data={dataOf({ ...legacySummary(), storage: storage() })} />);
    const r = screen.getByTestId('lifecycle-storage-row');
    expect(r.textContent).toContain('14 Jan 2027 (in 42 days)');
  });

  it('falls back to the run generatedAt when the summary has none', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2031-06-01T12:00:00.000Z'));
    const { generatedAt: _omit, ...noDate } = legacySummary();
    render(<ReportPreview data={dataOf({ ...noDate, storage: storage() })} />);
    expect(screen.getByTestId('lifecycle-storage-row').textContent).toContain('14 Jan 2027 (in 42 days)');
  });

  it('a stale projection reads now, never a negative day count', () => {
    const s = storage({ within90: [row({ projectedFullOn: '2026-11-30' })] });
    render(<ReportPreview data={dataOf({ ...legacySummary(), storage: s })} />);
    const r = screen.getByTestId('lifecycle-storage-row');
    expect(r.textContent).toContain('Full now');
    expect(r.textContent).not.toMatch(/in -\d/);
  });

  it('an estimated row carries the Estimated marker with its explanation', () => {
    const s = storage({ within90: [row({ estimated: true })] });
    render(<ReportPreview data={dataOf({ ...legacySummary(), storage: s })} />);
    const marker = within(screen.getByTestId('lifecycle-storage-row')).getByTestId('lifecycle-storage-estimated');
    expect(marker.textContent).toBe('Estimated');
    expect(marker.getAttribute('title')).toContain('based partly on system-drive measurements');
  });

  it('a row that is not estimated has no marker', () => {
    render(<ReportPreview data={dataOf({ ...legacySummary(), storage: storage() })} />);
    expect(within(screen.getByTestId('lifecycle-storage-row')).queryByTestId('lifecycle-storage-estimated')).toBeNull();
  });
});
