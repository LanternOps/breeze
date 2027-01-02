import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AuthContext } from '../../middleware/auth';
const m = vi.hoisted(() => ({ rows: vi.fn(), where: vi.fn() }));
vi.mock('../../db', () => ({
  db: {
    select: () => ({ from: () => ({ innerJoin: () => ({ where: m.where }) }) }),
  },
}));
vi.mock('./fleet', async (original) => ({
  ...(await original<typeof import('./fleet')>()),
  iterateFleetTimeRows: m.rows,
}));
import {
  evidenceDays,
  exportCurrentTimeCsv,
  exportHistoryTimeCsv,
  historyTimeQuerySchema,
  TIME_EVIDENCE_HEADER,
} from './exports';
const org = '11111111-1111-4111-8111-111111111111',
  device = '22222222-2222-4222-8222-222222222222';
const auth = {
  orgCondition: () => undefined,
  canAccessOrg: () => true,
} as unknown as AuthContext;
const row = {
  deviceId: device,
  hostname: '=SUM(1,2)',
  orgId: org,
  orgName: 'Customer',
  siteId: null,
  siteName: null,
  view: {
    state: 'not_reported',
    health: 'unknown',
    stale: false,
    receivedAt: null,
    collectedAt: null,
    findings: [],
    domain: null,
    status: null,
    config: null,
    timezone: null,
  },
};
async function* stream(rows: unknown[]) {
  yield* rows;
}
async function collect(generator: AsyncGenerator<string>) {
  let text = '';
  for await (const chunk of generator) text += chunk;
  return text;
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-28T12:00:00Z'));
  m.rows.mockReset().mockImplementation(() => stream([row]));
  m.where.mockReset().mockResolvedValue([]);
});
afterEach(() => vi.useRealTimers());
it('accepts 400 inclusive UTC dates; rejects invalid, inverted, expired, future or 401-day ranges', () => {
  expect(
    historyTimeQuerySchema.safeParse({ from: '2025-08-25', to: '2026-09-28' })
      .success,
  ).toBe(true);
  for (const range of [
    { from: '2025-08-24', to: '2026-09-28' },
    { from: '2026-09-29', to: '2026-09-29' },
    { from: '2026-09-28', to: '2026-09-27' },
    { from: '2026-02-30', to: '2026-09-28' },
    { from: '2025-08-23', to: '2025-08-23' },
  ])
    expect(historyTimeQuerySchema.safeParse(range).success).toBe(false);
  expect(evidenceDays('2026-09-27', '2026-09-28')).toEqual([
    '2026-09-27',
    '2026-09-28',
  ]);
});
it('states observation limits and neutralizes spreadsheet formulas', async () => {
  const text = await collect(exportCurrentTimeCsv({}, auth));
  expect(text.split('\r\n')[0]).toBe(TIME_EVIDENCE_HEADER);
  expect(text).toContain(`"'=SUM(1,2)"`);
  expect(text).toContain('"not_reported"');
});
it('ends both files with the display name and whether the device is removed, after the columns they had', async () => {
  m.rows.mockImplementation(() =>
    stream([
      { ...row, hostname: 'pc-1', displayName: 'Front desk', status: 'online' },
      { ...row, hostname: 'pc-2', displayName: '=1+1', status: 'decommissioned' },
      { ...row, hostname: 'pc-3', displayName: null, status: 'offline' },
    ]),
  );
  const day = '2026-09-28';
  const files = {
    current: await collect(exportCurrentTimeCsv({}, auth)),
    history: await collect(exportHistoryTimeCsv({}, { from: day, to: day }, auth)),
  };
  const table = (text: string) =>
    text.trim().split('\r\n').slice(1).map((line) => JSON.parse(`[${line}]`) as string[]);
  const before = {
    current: ['device_id', 'hostname', 'org_id', 'organization', 'site', 'state', 'health', 'stale', 'received_at', 'collected_at', 'finding_codes', 'domain_dns', 'domain_role', 'source', 'source_kind', 'sync_type', 'last_successful_sync_at', 'expected_timezone', 'timezone_windows_id'],
    history: ['device_id', 'hostname', 'org_id', 'organization', 'site', 'day', 'evidence_state', 'worst_health', 'finding_codes', 'source', 'source_kind', 'sync_type', 'last_successful_sync_at', 'snapshot_count', 'expected_timezone', 'timezone_windows_id'],
  };
  for (const file of ['current', 'history'] as const) {
    const [header, ...lines] = table(files[file]);
    expect(header, file).toEqual([...before[file], 'display_name', 'removed']);
    expect(lines.map((line) => line.length), file).toEqual(Array(3).fill(header!.length));
    expect(lines.map((line) => [line[1], ...line.slice(-2)]), file).toEqual([
      ['pc-1', 'Front desk', 'false'],
      ['pc-2', "'=1+1", 'true'],
      ['pc-3', '', 'false'],
    ]);
  }
});
it('lists gaps and preserves historical timezone and source', async () => {
  m.where.mockResolvedValue([
    {
      row: {
        deviceId: device,
        day: '2026-09-28',
        worstHealth: 'warning',
        findingCodes: ['sync_stale'],
        source: 'time.example.com',
        sourceKind: 'ntp_peer',
        syncType: 'NTP',
        lastSuccessfulSyncAt: new Date('2026-09-28T01:00:00Z'),
        snapshotCount: 4,
        expectedTimezone: 'America/New_York',
        timezoneWindowsId: 'Eastern Standard Time',
      },
    },
  ]);
  const text = await collect(
    exportHistoryTimeCsv(
      { orgId: org },
      { from: '2026-09-27', to: '2026-09-28' },
      auth,
    ),
  );
  expect(text).toContain('"2026-09-27","gap"');
  expect(text).toContain('"2026-09-28","observed","warning","sync_stale"');
  expect(text).toContain('America/New_York');
  expect(text).toContain('Eastern Standard Time');
});
it('exports every row in one pass rather than the currently displayed page', async () => {
  const rows = Array.from({ length: 101 }, (_, i) => ({
    ...row,
    deviceId: `${device.slice(0, -3)}${String(i).padStart(3, '0')}`,
  }));
  m.rows.mockImplementation(() => stream(rows));
  const text = await collect(exportCurrentTimeCsv({ page: 8, limit: 1 }, auth));
  expect(m.rows).toHaveBeenCalledTimes(1);
  for (const r of rows) expect(text).toContain(`"${r.deviceId}"`);
  await collect(
    exportHistoryTimeCsv({}, { from: '2026-09-28', to: '2026-09-28' }, auth),
  );
  // One device_time_daily query per 100-row chunk.
  expect(m.where).toHaveBeenCalledTimes(2);
});
it('does not invent devices or gaps for an empty accessible fleet', async () => {
  m.rows.mockImplementation(() => stream([]));
  const text = await collect(
    exportHistoryTimeCsv({}, { from: '2026-09-28', to: '2026-09-28' }, auth),
  );
  expect(text.trim().split('\r\n')).toHaveLength(2);
  expect(m.where).not.toHaveBeenCalled();
});
