/**
 * A stored report gives the same rows after opening and saving it as before.
 * For a stored configuration of EVERY report type: open the real edit page,
 * save without an edit, pass what it sends through the parser of
 * `PUT /reports/:id`, and compare everything a generator or the delivery reads.
 */
import { resolve } from 'node:path';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: Record<string, unknown>) => unknown) => selector({}),
    { getState: () => ({}) },
  ),
}));
vi.mock('./ReportDeviceScopeField', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./ReportDeviceScopeField')>()),
  ReportDeviceScopeField: () => null,
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import ReportEditPage from './ReportEditPage';
import type { ReportType } from './ReportsList';
import { useOrgStore } from '../../stores/orgStore';

/** The API's own modules (zod and dates only), so a request that the route
 *  refuses, or a key that it drops, fails here. Loaded by path: the web app
 *  has no compile-time dependency on the API. */
const fromApi = <T,>(path: string) =>
  import(/* @vite-ignore */ resolve(process.cwd(), '../api/src', path)) as Promise<T>;
type Parsed<T> = { success: true; data: T } | { success: false; error: unknown };
type PutBody = { config: Record<string, unknown>; schedule: string; format: string };
const { updateReportSchema, parseStoredReportConfig } = await fromApi<{
  updateReportSchema: { safeParse: (body: unknown) => Parsed<PutBody> };
  parseStoredReportConfig: (type: string, config: Record<string, unknown>) => Parsed<Record<string, unknown>>;
}>('routes/reports/schemas.ts');
const { resolveReportDateRange } = await fromApi<{
  resolveReportDateRange: (range: unknown, now: Date) => unknown;
}>('services/reportDateRange.ts');
const NOW = new Date('2026-12-01T00:00:00.000Z');

/** What `PUT /reports/:id` stores of a body: the route parses it twice. */
function stored(type: string, body: unknown): PutBody {
  const shape = updateReportSchema.safeParse(body);
  if (!shape.success) throw new Error(`The API refuses this save: ${JSON.stringify(shape.error)}`);
  const config = parseStoredReportConfig(type, shape.data.config);
  if (!config.success) throw new Error(`The API refuses this save: ${JSON.stringify(config.error)}`);
  return { ...shape.data, config: config.data };
}

const DELIVERY = { schedule: { time: '06:15', day: 'friday', date: '12' }, emailRecipients: ['ops@example.com'] };

const SITE = '11111111-1111-4111-8111-111111111111';
const GROUP = '22222222-2222-4222-8222-222222222222';
const DEVICE = '33333333-3333-4333-8333-333333333333';

/** What the old builder wrote beside the keys a generator reads. */
const OLD_BUILDER_KEYS = {
  builderType: 'alerts', dataSource: { platform: 'windows', severity: 'critical' }, columns: ['hostname'],
  filterConditions: [{ id: 'f1', logic: 'and', field: 'severity', operator: 'is', value: 'critical' }],
  groupBy: 'status', aggregation: { type: 'count' }, chartType: 'bar', exportFormats: ['csv', 'pdf'],
  saveTemplate: false, legacyFilters: { severity: ['critical', 'high'] },
};
const PERIOD = { dateRange: { preset: 'last_7_days' } };

// Record: a new report type does not compile until it has its cases here.
const CONFIGS: Record<ReportType, Record<string, unknown>[]> = {
  device_inventory: [
    {}, { ...OLD_BUILDER_KEYS }, { ...OLD_BUILDER_KEYS, filters: {} },
    { ...OLD_BUILDER_KEYS, filters: { osTypes: ['linux'], siteIds: [SITE], groupIds: [GROUP] }, ...PERIOD },
    { filters: { includeManualAssets: false } }, { filters: { includeManualAssets: true, siteIds: [SITE] } },
    { dateRange: null }, { dateRange: { preset: 'all_time' }, filters: null },
  ],
  software_inventory: [{}, { ...OLD_BUILDER_KEYS, filters: { deviceIds: [DEVICE], groupIds: [GROUP] } }, { filters: { siteIds: [SITE] } }],
  alert_summary: [
    {}, { ...OLD_BUILDER_KEYS }, { ...OLD_BUILDER_KEYS, ...PERIOD }, { filters: { severity: ['low'] } },
    { dateRange: {} }, { dateRange: { start: '2026-01-01T06:00:00.000Z' } }, { dateRange: { preset: 'custom' } },
    // Written by the assistant.
    { dateRange: null }, { dateRange: { preset: 'all_time' } }, { dateRange: { preset: 'all_time', start: null, end: null } },
    { dateRange: { preset: 'all_time', start: '2026-01-01' } }, { dateRange: { start: '2026-01-01', end: null } },
    { dateRange: { preset: 'last_7_days', start: '' } }, { filters: { severity: null }, dateRange: 'all' },
  ],
  compliance: [{}, { dateRange: null }, { ...OLD_BUILDER_KEYS, filters: { siteIds: [SITE], groupIds: [GROUP] } }],
  performance: [{}, { ...OLD_BUILDER_KEYS }, { ...OLD_BUILDER_KEYS, dateRange: { preset: 'last_90_days' } }, { dateRange: null }, { dateRange: { preset: 'all_time' } }],
  executive_summary: [{}, { dateRange: null }, { dateRange: { preset: 'all_time' } }, { ...OLD_BUILDER_KEYS }, { ...OLD_BUILDER_KEYS, ...PERIOD, filters: { siteIds: [SITE] } }],
  security_compliance_posture: [{ backupRequired: false, sites: [SITE], maxLocalAdmins: 4 }],
  hardware_lifecycle: [{ ...PERIOD, sites: [SITE] }],
  backup_status: [{ staleAfterHours: 48 }],
  threat_detection_review: [{ ...PERIOD }, {}, { dateRange: null }],
  endpoint_management_review: [{ ...PERIOD }],
  vulnerability_management: [{ ...PERIOD }, {}],
  identity_access_review: [{ ...PERIOD }],
  ticket_sla_performance: [{ period: { kind: 'last_quarter' } }],
  ticket_sla_attainment: [{ period: { kind: 'last_quarter' }, groupBy: 'priority' }],
  technician_time_billability: [{ period: { kind: 'last_quarter' } }],
  ar_aging: [{ asOf: '2026-08-31', groupBy: 'currency' }],
  ai_usage_by_client: [{ period: { kind: 'last_quarter' } }],
  mrr_renewals: [{ renewalHorizonDays: 60 }],
  quote_win_rate: [{ period: { kind: 'last_quarter' } }],
  client_profitability: [{ period: { kind: 'last_quarter' } }],
  // Written by the AI schedule; the API refuses an edit of either.
  ai_org_narrative: [{ ...PERIOD }],
  ai_fleet_design: [{ ...PERIOD }],
};

/** Keys no generator reads: delivery detail and the old builder's own state. */
const NOT_READ = new Set(['schedule', 'emailRecipients', ...Object.keys(OLD_BUILDER_KEYS)]);
/** Types whose generator does read `groupBy`. */
const READS_GROUP_BY = new Set<string>(['ticket_sla_attainment', 'technician_time_billability', 'ar_aging', 'ai_usage_by_client', 'mrr_renewals', 'quote_win_rate', 'client_profitability']);

const readByGenerator = (type: string, config: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(config).filter(([key]) => !NOT_READ.has(key) || (key === 'groupBy' && READS_GROUP_BY.has(type))));

const cases = Object.entries(CONFIGS).flatMap(([type, configs]) =>
  configs.map((config, index) => ({ type, config, label: `${type} #${index + 1}` })));

beforeEach(() => {
  fetchWithAuth.mockReset();
  useOrgStore.setState({ currentOrgId: null });
});
afterEach(() => useOrgStore.setState({ currentOrgId: null }));

describe('opening and saving a stored report changes nothing its generator reads', () => {
  it.each(cases)('$label', async ({ type, config }) => {
    const report = {
      id: 'rep-1', name: 'Stored', type, schedule: 'monthly', format: 'excel', orgId: 'org-7', partnerId: null,
      config: { ...DELIVERY, ...config }, lastGeneratedAt: null, createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
    };
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => ({
      ok: true, status: 200, json: async () => (url === '/reports/rep-1' && !init?.method ? report : { data: [] }),
    }));
    render(<ReportEditPage reportId="rep-1" />);
    await screen.findByDisplayValue('Stored');
    const submit = await screen.findByTestId('report-builder-submit');
    if (type === 'ai_org_narrative' || type === 'ai_fleet_design') {
      // The API refuses an edit of these: the page says so in place of sending one.
      expect(submit).toBeDisabled();
      expect(screen.getByTestId('report-builder-blocked')).toHaveTextContent('AI schedule');
      return;
    }
    // Opening it is not an edit: leaving again must not ask (SF9).
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    const leave = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leave);
    expect(leave.defaultPrevented).toBe(false);
    fireEvent.click(screen.getByTestId('report-builder-submit'));
    const put = () => fetchWithAuth.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'PUT');
    await waitFor(() => expect(put()).toBeDefined());
    const body = JSON.parse(String((put()![1] as RequestInit).body)) as { type: string; config: Record<string, unknown> };
    expect(body.type).toBe(type);
    const saved = stored(type, body);
    expect(saved).toMatchObject({ schedule: 'monthly', format: 'excel' });
    expect(saved.config).toMatchObject(DELIVERY);
    // A period that means "all time" is left out; any other one stays as it was.
    const all = { start: null, end: null };
    const before = readByGenerator(type, config);
    const after = readByGenerator(type, saved.config);
    if ('dateRange' in before) {
      const range = resolveReportDateRange(before.dateRange, NOW);
      expect(resolveReportDateRange(after.dateRange, NOW)).toEqual(range);
      if (JSON.stringify(range) === JSON.stringify(all)) expect(after).not.toHaveProperty('dateRange');
      delete before.dateRange;
    }
    // A filter without a list or a value limits nothing.
    if ('filters' in before) {
      const limits = Object.entries(before.filters ?? {}).filter(([, value]) => value !== null);
      if (limits.length > 0) before.filters = Object.fromEntries(limits);
      else delete before.filters;
    }
    // Every other key the stored config had is the same. The options form of a
    // curated type may write out a default the generator would apply anyway.
    expect(after).toMatchObject(before);
    for (const key of ['filters', 'sites', 'period', 'asOf']) {
      if (key in before) expect(after[key]).toEqual(before[key]);
    }
    for (const key of ['dateRange', 'filters', 'sites']) if (!(key in config)) expect(after).not.toHaveProperty(key);
    // Rules that never applied stay as they were, never in `filters`.
    if ('legacyFilters' in config && type !== 'executive_summary') {
      expect(body.config).toMatchObject(OLD_BUILDER_KEYS);
    }
  });
});
