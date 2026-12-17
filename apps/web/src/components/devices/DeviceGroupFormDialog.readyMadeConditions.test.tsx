import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { DeviceGroupFormDialog } from './DeviceGroupFormDialog';
import { QUICK_ADD_CHIPS } from './QuickAddChips';
import { legacyRulesToFilterConditions } from './filterMigration';
import { defaultFilterValue } from './defaultFilterValue';
import { FILTER_FIELDS } from '../filters/filterFields';
import { getDefaultValue } from '../filters/ConditionRow';
import { osQuickFilters } from '../security/securityDeviceList';
import { COMPLIANCE_STATUS_CONDITIONS } from '../patches/patchDeviceList';
import { softwareInstalledPreset } from '../software/softwareDeviceList';
import { QUARANTINED_PRESET } from '../admin/QuarantinedDevices';
import { ONLINE_PRESET } from '../remote/RemoteDeviceLauncherPage';
import { DASHBOARD_METRICS, metricHref, type MetricKey } from '../dashboard/dashboardLinks';
import { devicesUrlForRole, siteDevicesHref } from '../contracts/deviceCoverageLinks';
import { parseListHash } from '../shared/list/useListHashState';
import { conditionIsComplete } from '@/lib/filterConditionCompleteness';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { useCustomFieldDefinitionsStore } from '@/stores/customFieldDefinitions';

// #14356: every ready-made condition that can reach the group dialog's create
// mode ("Save as group" / "New group" on the Devices list, Save as group in a
// target picker) counts as complete with the dialog's own field list, so the
// dialog saves it. Sources are enumerated from their definitions.

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/stores/auth')>(),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/hooks/useFilterPreview', () => ({
  useFilterPreview: () => ({ preview: null, loading: false, error: null, refresh: vi.fn() }),
}));

const mockFetch = vi.mocked(fetchWithAuth);
const response = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const settle = () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
const CATALOG = new Set(FILTER_FIELDS.map((f) => f.key));
const ORG = '00000000-0000-4000-8000-000000000001';
const SITE = '00000000-0000-4000-8000-000000000002';

/** The conditions of a link into the Devices list, as the list reads them from the URL. */
function linkConditions(href: string | null): FilterCondition[] {
  if (!href || !href.startsWith('/devices')) return [];
  const hash = href.slice(href.indexOf('#'));
  const filter = href.includes('#') ? parseListHash(hash).filter : null;
  return (filter?.conditions ?? []).filter((c): c is FilterCondition => !('conditions' in c));
}

const dashboardData = { devices: { byStatus: { online: 3, offline: 2, maintenance: 1, quarantined: 1 } } } as never;

const SOURCES: Record<string, FilterCondition[]> = {
  'quick chips (QUICK_ADD_CHIPS)': QUICK_ADD_CHIPS.map((chip) => chip.condition),
  'OS quick filters (osQuickFilters)': osQuickFilters({ windows: 'Windows', macos: 'macOS', linux: 'Linux' }).map((q) => q.condition),
  // Patch chips on page fields never reach the dialog (the toolbar holds back a filter that uses page fields).
  'patch compliance chips on catalog fields (COMPLIANCE_STATUS_CONDITIONS)':
    Object.values(COMPLIANCE_STATUS_CONDITIONS).filter((c) => CATALOG.has(c.field)),
  'Quarantined preset via Open in Devices': QUARANTINED_PRESET.conditions as FilterCondition[],
  'Remote launcher preset via Open in Devices': ONLINE_PRESET.conditions as FilterCondition[],
  'software preset via Open in Devices': softwareInstalledPreset('Chrome', 'Google').openInDevicesFilter.conditions as FilterCondition[],
  'dashboard links into Devices (DASHBOARD_METRICS)': (Object.keys(DASHBOARD_METRICS) as MetricKey[])
    .flatMap((key) => linkConditions(metricHref(key, dashboardData))),
  'contract coverage links': [...linkConditions(siteDevicesHref(ORG, SITE)), ...linkConditions(devicesUrlForRole('server', ORG))],
};

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({
    user: { canManagePartnerWide: true } as never,
    tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'partner', partnerId: 'partner-1' }))}.x` } as never,
  });
  useOrgStore.setState({
    currentOrgId: ORG, allOrgs: false, organizationsLoaded: true,
    organizations: [{ id: ORG, partnerId: 'partner-1', name: 'Customer One' } as never],
  });
  useCustomFieldDefinitionsStore.setState({ definitions: [], status: 'loaded' as never });
  mockFetch.mockImplementation(async (_url, options) =>
    options?.method === 'POST' ? response({ data: { id: 'group-1', name: 'G' } }, 201) : response({ data: [], total: 0 }));
});

describe('ready-made conditions the group dialog receives (#14356)', () => {
  it('finds conditions in every source', () => {
    for (const [name, conditions] of Object.entries(SOURCES)) expect(conditions.length, name).toBeGreaterThan(0);
  });

  it.each(Object.entries(SOURCES))('the dialog saves a group from the %s', async (_name, conditions) => {
    const rule: FilterConditionGroup = { operator: 'AND', conditions };
    const onSaved = vi.fn();
    render(<DeviceGroupFormDialog open mode="create" devices={[]} organizationOnly ownerOrgId={ORG}
      initialFilter={rule} onClose={vi.fn()} onSaved={onSaved} />);
    await settle();
    await userEvent.type(screen.getByTestId('group-name-input'), 'Ready made');
    await userEvent.click(screen.getByTestId('group-form-submit'));

    await waitFor(() => {
      expect(screen.queryByTestId('group-form-error')?.textContent ?? null).toBeNull();
      expect(onSaved).toHaveBeenCalled();
    });
    const [, init] = mockFetch.mock.calls.find(([, options]) => options?.method === 'POST')!;
    expect(JSON.parse(String(init?.body)).filterConditions).toEqual(rule);
  });
});

describe('values a condition starts with in the filter builders (#14356)', () => {
  // A new row starts blank where its input shows blank (text, lists, dates); any
  // value it starts with must already count as complete.
  const startsBlank = (v: unknown) =>
    v === '' || (Array.isArray(v) && v.length === 0) || (typeof v === 'object' && v !== null && 'name' in v && (v as { name: string }).name === '');
  const cases = FILTER_FIELDS.flatMap((field) => field.operators.map((op) => [field.key, op, field] as const));

  it.each(cases)('%s %s starts blank or complete in the Devices filter drawer', (_key, op, field) => {
    const value = defaultFilterValue(field, op);
    const condition = { field: field.key, operator: op, value } as FilterCondition;
    expect(startsBlank(value) || conditionIsComplete(condition, field), JSON.stringify(value)).toBe(true);
  });

  it.each(cases.filter(([key]) => key !== 'software.version'))('%s %s starts blank or complete in the rule builder', (_key, op, field) => {
    const value = getDefaultValue(field.type, op, field.enumValues);
    const condition = { field: field.key, operator: op, value } as FilterCondition;
    expect(startsBlank(value) || conditionIsComplete(condition, field), JSON.stringify(value)).toBe(true);
  });
});

describe('legacy group rules converted into the builder (#14356)', () => {
  it.each([
    [{ id: '1', field: 'os', operator: 'is', value: 'windows' }],
    [{ id: '2', field: 'site', operator: 'is_not', value: SITE }],
    [{ id: '3', field: 'tag', operator: 'contains', value: 'prod' }],
    [{ id: '4', field: 'hostname', operator: 'matches', value: '^web' }],
  ] as const)('a %o rule with a value converts to a complete condition', (rule) => {
    const [condition] = legacyRulesToFilterConditions([rule as never]).conditions as FilterCondition[];
    expect(conditionIsComplete(condition!, FILTER_FIELDS.find((f) => f.key === condition!.field))).toBe(true);
  });
});
