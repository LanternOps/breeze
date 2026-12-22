/**
 * A stored report gives the same rows after opening and saving it as before.
 * For a stored configuration of EVERY report type: open the real edit page,
 * save without an edit, and compare everything a generator reads.
 */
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
  ],
  software_inventory: [{}, { ...OLD_BUILDER_KEYS, filters: { deviceIds: [DEVICE], groupIds: [GROUP] } }],
  alert_summary: [
    {}, { ...OLD_BUILDER_KEYS }, { ...OLD_BUILDER_KEYS, ...PERIOD }, { filters: { severity: ['low'] } },
    { dateRange: {} }, { dateRange: { start: '2026-01-01T06:00:00.000Z' } }, { dateRange: { preset: 'custom' } },
  ],
  compliance: [{}, { ...OLD_BUILDER_KEYS, filters: { siteIds: [SITE], groupIds: [GROUP] } }],
  performance: [{}, { ...OLD_BUILDER_KEYS }, { ...OLD_BUILDER_KEYS, dateRange: { preset: 'last_90_days' } }],
  executive_summary: [{}, { ...OLD_BUILDER_KEYS }, { ...OLD_BUILDER_KEYS, ...PERIOD, filters: { siteIds: [SITE] } }],
  security_compliance_posture: [{ backupRequired: false, sites: [SITE], maxLocalAdmins: 4 }],
  hardware_lifecycle: [{ ...PERIOD, sites: [SITE] }],
  backup_status: [{ staleAfterHours: 48 }],
  threat_detection_review: [{ ...PERIOD }, {}],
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
      id: 'rep-1', name: 'Stored', type, schedule: 'weekly', format: 'csv', orgId: 'org-7', partnerId: null,
      config, lastGeneratedAt: null, createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
    };
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => ({
      ok: true, status: 200, json: async () => (url === '/reports/rep-1' && !init?.method ? report : { data: [] }),
    }));
    render(<ReportEditPage reportId="rep-1" />);
    await screen.findByDisplayValue('Stored');
    await screen.findByTestId('report-builder-submit');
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
    // Every key the stored config had is the same. The options form of a
    // curated type may write out a default the generator would apply anyway.
    const before = readByGenerator(type, config);
    const after = readByGenerator(type, body.config);
    expect(after).toMatchObject(before);
    for (const key of ['dateRange', 'filters', 'sites', 'period', 'asOf']) {
      if (key in before) expect(after[key]).toEqual(before[key]);
    }
    for (const key of ['dateRange', 'filters', 'sites']) if (!(key in before)) expect(after).not.toHaveProperty(key);
    // Rules that never applied stay as they were, never in `filters`.
    if ('legacyFilters' in config && type !== 'executive_summary') {
      expect(body.config).toMatchObject(OLD_BUILDER_KEYS);
    }
  });
});
