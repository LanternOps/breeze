// Save the device conditions of the Alerts filter as a device group (#14888).
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';

import AlertsPage from './AlertsPage';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import { parseAlertsHash } from './alertsHash';
import type { DeviceGroupFormDialogProps } from '../devices/DeviceGroupFormDialog';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const h = vi.hoisted(() => ({ denied: [] as string[], dialog: null as unknown }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => !h.denied.includes(`${r}:${a}`) }),
  hasPermission: () => true,
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ currentOrgId: 'org-1', allOrgs: false, error: null, organizationsLoaded: true, organizations: [], sites: [] }),
}));
// The dialog has its own tests; here it shows what it was opened with.
vi.mock('../devices/DeviceGroupFormDialog', () => ({
  DeviceGroupFormDialog: (props: DeviceGroupFormDialogProps) => {
    h.dialog = props;
    return <button type="button" data-testid="group-dialog-save" onClick={() => props.onSaved({ id: 'g-new', name: 'New', type: 'dynamic' })} />;
  },
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown) => ({ ok: true, status: 200, json: async () => payload }) as unknown as Response;
const listCalls = () => fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('/alerts?')).map((u) => new URLSearchParams(u.split('?')[1]));

const SEVERITY = { field: 'severity', operator: 'in', value: ['critical', 'high'] };
const OS = { field: 'osType', operator: 'equals', value: 'windows' };
const EITHER = { operator: 'OR', conditions: [{ field: 'hostname', operator: 'contains', value: 'web' }, { field: 'custom.rack_no', operator: 'equals', value: '7' }] };
const onDevice = <T extends { field: string }>(c: T) => ({ ...c, field: `device.${c.field}` });
const link = (...conditions: unknown[]) => `#filters=${encodeListFilter({ operator: 'AND', conditions } as FilterConditionGroup)}`;
const DEVICE_PART = [onDevice(OS), { ...EITHER, conditions: EITHER.conditions.map(onDevice) }];

const go = (hash: string) => act(() => { window.location.hash = hash; window.dispatchEvent(new HashChangeEvent('hashchange')); });
async function open(hash: string) {
  window.location.hash = hash;
  render(<AlertsPage />);
  await screen.findByText('Disk full');
  fireEvent.click(screen.getByTestId('device-group-menu-button'));
  await screen.findByTestId('device-group-menu');
}
const save = () => fireEvent.click(screen.getByTestId('device-group-menu-save-as-group'));
const dialog = () => h.dialog as DeviceGroupFormDialogProps;

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  window.localStorage.clear();
  h.denied = [];
  h.dialog = null;
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url.startsWith('/alerts?')) {
      return json({
        data: [{ id: 'a1', title: 'Disk full', message: 'm', severity: 'high', status: 'active', deviceId: 'd1', deviceName: 'SRV-01', triggeredAt: '2026-08-24T16:00:00Z' }],
        pagination: { total: 1 },
      });
    }
    if (url.startsWith('/device-groups')) return json({ data: [{ id: 'g1', name: 'Servers', type: 'dynamic', orgId: 'org-1', deviceCount: 3 }] });
    return json({ data: [] });
  });
});

describe('Save device conditions as group (#14888)', () => {
  it('saves only the device subtree, prefix stripped', async () => {
    await open(link(SEVERITY, ...DEVICE_PART));
    expect(screen.getByTestId('device-group-menu-save-as-group')).toHaveTextContent('Save device conditions as group');
    save();
    expect(dialog().initialFilter).toEqual({ operator: 'AND', conditions: [OS, EITHER] });
    // What the list is asked for is the same rule.
    expect(JSON.parse(listCalls().at(-1)!.get('deviceFilter')!)).toEqual(dialog().initialFilter);
  });

  it('names the conditions and the search it leaves out', async () => {
    await open(`${link(SEVERITY, ...DEVICE_PART)}&q=disk`);
    save();
    expect(dialog().notSaved).toEqual(['Severity is any of Critical, High', 'Search: disk']);
  });

  it('replaces the subtree with the new group', async () => {
    await open(link(SEVERITY, ...DEVICE_PART));
    save();
    fireEvent.click(screen.getByTestId('group-dialog-save'));
    expect(screen.queryByTestId('group-dialog-save')).toBeNull();
    const group = { field: 'groupId', operator: 'equals', value: 'g-new' };
    expect(parseAlertsHash(window.location.hash).filter).toEqual({ operator: 'AND', conditions: [SEVERITY, onDevice(group)] });
    await waitFor(() => expect(JSON.parse(listCalls().at(-1)!.get('deviceFilter')!)).toEqual({ operator: 'AND', conditions: [group] }));
    expect(listCalls().at(-1)!.get('severity')).toBe('critical,high');
  });

  it('is absent when there is no device condition', async () => {
    await open(link(SEVERITY));
    expect(screen.queryByTestId('device-group-menu-save-as-group')).toBeNull();
  });

  it('is absent without devices.write', async () => {
    h.denied = ['devices:write'];
    await open(link(...DEVICE_PART));
    expect(screen.queryByTestId('device-group-menu-save-as-group')).toBeNull();
  });

  it('the dialog goes when the filter it was opened for does', async () => {
    await open(link(...DEVICE_PART));
    save();
    expect(screen.getByTestId('group-dialog-save')).toBeInTheDocument();
    go(link(SEVERITY));
    expect(screen.queryByTestId('group-dialog-save')).toBeNull();
  });
});

describe('a rule with two groups (#14888)', () => {
  const inGroup = (id: string) => ({ field: 'groupId', operator: 'equals', value: id });
  const [A, B] = ['aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000002'];
  const RULE = { operator: 'AND', conditions: [inGroup(A), OS, inGroup(B)] };
  const asked = () => JSON.parse(listCalls().at(-1)!.get('deviceFilter')!);

  beforeEach(() => {
    const before = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith('/device-groups')) {
        return json({ data: [{ id: 'g-both', name: 'In both', type: 'dynamic', orgId: 'org-1', ownerScope: 'organization', deviceCount: 3, filterConditions: RULE, updatedAt: '2026-12-01T09:00:00Z' }] });
      }
      if (url.startsWith('/alerts/summary')) return json({ total: 9, openBySeverity: { critical: 2, high: 1, medium: 0, low: 0, info: 0 } });
      return before(input, init);
    });
  });

  it.each([
    ['a quick filter', () => screen.getByTestId('alert-filter-quick-critical')],
    ['the severity strip', () => screen.getByTitle('View critical alerts')],
  ])('stays as it is when %s is pressed, and is not offered as an update', async (_name, target) => {
    await open('');
    fireEvent.click(await screen.findByTestId('device-group-menu-edit-rule-g-both'));
    await waitFor(() => expect(asked()).toEqual(RULE));
    fireEvent.click(target());
    await waitFor(() => expect(listCalls().at(-1)!.get('severity')).toBe('critical'));
    expect(asked()).toEqual(RULE);
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    expect(await screen.findByTestId('device-group-menu-editing')).toHaveTextContent('In both');
    expect(screen.queryByTestId('device-group-menu-update-group')).toBeNull();
  });

  it('"Update group" says what the list is narrowed by and the group does not store', async () => {
    const { id: site } = { id: 'bbbbbbbb-0000-4000-8000-000000000001' };
    const before = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (String(input).startsWith(`/orgs/sites/${site}`) ? json({ id: site, name: 'North Office', orgId: 'org-1' }) : before(input, init)));
    await open('');
    fireEvent.click(await screen.findByTestId('device-group-menu-edit-rule-g-both'));
    const status = { field: 'status', operator: 'equals', value: 'active' };
    go(`${link(...RULE.conditions.slice(1).map((c) => onDevice(c)), SEVERITY, status)}&q=disk&site=${site}`);
    await waitFor(() => expect(asked()).toEqual({ operator: 'AND', conditions: RULE.conditions.slice(1) }));
    await screen.findByText('Disk full');
    if (!screen.queryByTestId('device-group-menu')) fireEvent.click(screen.getByTestId('device-group-menu-button'));
    fireEvent.click(await screen.findByTestId('device-group-menu-update-group'));
    const left = within(await screen.findByTestId('update-group-confirm-not-saved'));
    expect(left.getAllByRole('listitem').map((el) => el.textContent)).toEqual(['Severity is any of Critical, High', 'Status is Active', 'Search: disk', 'Site: North Office']);
  });
});

describe('a save that answers late (#14888)', () => {
  it('leaves the filter alone that the list went on to', async () => {
    await open(link(...DEVICE_PART));
    save();
    const { onSaved } = dialog();
    const next = link(SEVERITY);
    go(next);
    act(() => onSaved({ id: 'g-new', name: 'New', type: 'dynamic' }));
    expect(window.location.hash).toBe(next);
  });
});

describe('Groups on Alerts (#14888)', () => {
  it('a group takes the place of the device conditions and keeps the rest', async () => {
    await open(link(SEVERITY, onDevice(OS)));
    fireEvent.click(await screen.findByTestId('device-group-menu-apply-g1'));
    expect(parseAlertsHash(window.location.hash).filter?.conditions).toEqual([SEVERITY, { field: 'device.groupId', operator: 'equals', value: 'g1' }]);
    expect(await screen.findByTestId('alert-filter-chip-device.groupId')).toHaveTextContent('Servers');
  });

  it('the default group of the Devices list is neither applied nor set here', async () => {
    window.localStorage.setItem('breeze.devices.defaultView', 'g1');
    await open('');
    await screen.findByTestId('device-group-menu-apply-g1');
    expect(window.location.hash).toBe('');
    expect(listCalls().every((p) => !p.has('deviceFilter'))).toBe(true);
    expect(screen.queryByTestId('device-group-menu-default-g1')).toBeNull();
  });
});
