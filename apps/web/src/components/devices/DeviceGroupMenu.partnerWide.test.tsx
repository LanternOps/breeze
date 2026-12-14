/**
 * Make partner-wide (#13184 W3b Task 3, spec decision 11): in the
 * all-organizations view, a caller who may create partner groups can copy an
 * organization group's rule into a new partner-wide group. The organization
 * group stays as it is.
 */
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';
import { DeviceGroupMenu } from './DeviceGroupMenu';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { i18n } from '@/lib/i18n';
import { showToast } from '../shared/Toast';

vi.mock('@/stores/auth', async (importOriginal) => ({ ...await importOriginal<typeof import('@/stores/auth')>(), fetchWithAuth: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const mockFetch = vi.mocked(fetchWithAuth);
const response = (body: unknown, status = 200) => ({ ok: status < 400, status, statusText: String(status), json: async () => body }) as Response;
const evaluated = { state: 'current', evaluatedAt: '2026-12-01T10:00:00Z', failedOrgs: 0 };
const windowsRule: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] };
const orgGroup = { id: 'g-org', orgId: 'org-1', ownerScope: 'organization', name: 'Windows desktops', description: 'Every Windows desktop', type: 'dynamic', filterConditions: windowsRule, evaluation: evaluated, createdByMe: true };

let groups: unknown[] = [];
let createResponse: Response = response({ data: { id: 'g-partner-new', name: 'Windows desktops', ownerScope: 'partner' } }, 201);

function groupRef(id: string): FilterConditionGroup {
  return { operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: id }] };
}

function signIn({ partnerWide = true, canWriteDevices = true }: { partnerWide?: boolean; canWriteDevices?: boolean } = {}) {
  const permissions = canWriteDevices ? [{ resource: 'devices', action: 'write' }] : [{ resource: 'devices', action: 'read' }];
  useAuthStore.setState({ user: { canManagePartnerWide: partnerWide, permissions } as never, tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'partner', partnerId: 'p-1' }))}.x` } as never });
}

function allOrganizationsView() {
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizationsLoaded: true, organizations: [{ id: 'org-1', partnerId: 'p-1', name: 'Customer One' } as never] });
}

function oneOrganizationView() {
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true, organizations: [{ id: 'org-1', partnerId: 'p-1', name: 'Customer One' } as never] });
}

async function openOn(groupId: string) {
  render(<DeviceGroupMenu value={groupRef(groupId)} onApply={vi.fn()} />);
  fireEvent.click(screen.getByTestId('device-group-menu-button'));
  await screen.findByTestId('device-group-menu-active');
}

const writes = () => mockFetch.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET');

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  groups = [orgGroup];
  createResponse = response({ data: { id: 'g-partner-new', name: 'Windows desktops', ownerScope: 'partner' } }, 201);
  mockFetch.mockImplementation(async (url, init) => {
    const path = String(url);
    if (init?.method === 'POST' && path === '/device-groups') return createResponse;
    if (path.startsWith('/device-groups')) return response({ data: groups, total: groups.length });
    return response({ data: [] });
  });
  signIn();
  allOrganizationsView();
});

describe('Make partner-wide', () => {
  it('is offered on an organization group in the all-organizations view', async () => {
    await openOn('g-org');
    expect(screen.getByTestId('device-group-menu-make-partner-wide')).toBeInTheDocument();
  });

  it('is not offered while one organization is selected', async () => {
    oneOrganizationView();
    await openOn('g-org');
    expect(screen.queryByTestId('device-group-menu-make-partner-wide')).not.toBeInTheDocument();
  });

  it('is not offered to a caller who may not create partner groups', async () => {
    signIn({ partnerWide: false });
    await openOn('g-org');
    expect(screen.queryByTestId('device-group-menu-make-partner-wide')).not.toBeInTheDocument();
  });

  it('is not offered to a caller without devices.write', async () => {
    signIn({ canWriteDevices: false });
    await openOn('g-org');
    expect(screen.queryByTestId('device-group-menu-make-partner-wide')).not.toBeInTheDocument();
  });

  it('is not offered on a partner group', async () => {
    groups = [{ ...orgGroup, id: 'g-p', orgId: null, partnerId: 'p-1', ownerScope: 'partner', createdByMe: false }];
    await openOn('g-p');
    expect(screen.queryByTestId('device-group-menu-make-partner-wide')).not.toBeInTheDocument();
  });

  it('is not offered on a static group', async () => {
    groups = [{ ...orgGroup, type: 'static', filterConditions: null }];
    await openOn('g-org');
    expect(screen.queryByTestId('device-group-menu-make-partner-wide')).not.toBeInTheDocument();
  });

  it('is not offered on a group limited to a site, whose partner-wide copy would match every site', async () => {
    groups = [{ ...orgGroup, siteId: 'site-1' }];
    await openOn('g-org');
    expect(screen.getByTestId('device-group-menu-active')).toBeInTheDocument();
    expect(screen.queryByTestId('device-group-menu-make-partner-wide')).not.toBeInTheDocument();
  });

  it.each([
    ['an orgId condition', { operator: 'AND', conditions: [{ field: 'orgId', operator: 'equals', value: 'org-1' }] }],
    ['a groupId condition nested in a sub-group', {
      operator: 'AND',
      conditions: [
        { field: 'osType', operator: 'equals', value: 'windows' },
        { operator: 'OR', conditions: [{ field: 'hostname', operator: 'contains', value: 'web' }, { field: 'groupId', operator: 'in', value: ['g-other'] }] },
      ],
    }],
  ])('is not offered when the rule has %s', async (_label, rule) => {
    groups = [{ ...orgGroup, filterConditions: rule }];
    await openOn('g-org');
    expect(screen.queryByTestId('device-group-menu-make-partner-wide')).not.toBeInTheDocument();
  });

  it('says the organization group stays, then creates a partner group with the same rule', async () => {
    await openOn('g-org');
    fireEvent.click(screen.getByTestId('device-group-menu-make-partner-wide'));
    const dialog = await screen.findByTestId('make-partner-wide-confirm');
    expect(within(dialog).getByText(i18n.t('devices:deviceGroupMenu.makePartnerWideMessage', { name: 'Windows desktops' }))).toBeInTheDocument();
    expect(writes()).toHaveLength(0);

    fireEvent.click(screen.getByTestId('make-partner-wide-confirm-button'));
    await waitFor(() => expect(writes()).toHaveLength(1));
    const [url, init] = writes()[0]!;
    expect(url).toBe('/device-groups');
    expect(init!.method).toBe('POST');
    expect(JSON.parse(String(init!.body))).toEqual({
      name: 'Windows desktops',
      description: 'Every Windows desktop',
      type: 'dynamic',
      ownerScope: 'partner',
      filterConditions: windowsRule,
    });
    await waitFor(() => expect(screen.queryByTestId('make-partner-wide-confirm')).not.toBeInTheDocument());
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('changes nothing when the confirmation is cancelled', async () => {
    await openOn('g-org');
    fireEvent.click(screen.getByTestId('device-group-menu-make-partner-wide'));
    await screen.findByTestId('make-partner-wide-confirm');
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common:actions.cancel') }));
    await waitFor(() => expect(screen.queryByTestId('make-partner-wide-confirm')).not.toBeInTheDocument());
    expect(writes()).toHaveLength(0);
  });

  it('reports a refused create and keeps the dialog open', async () => {
    createResponse = response({ error: 'Partner-wide groups require a dynamic filter' }, 400);
    await openOn('g-org');
    fireEvent.click(screen.getByTestId('device-group-menu-make-partner-wide'));
    fireEvent.click(await screen.findByTestId('make-partner-wide-confirm-button'));
    // The server's reason, not only the generic failure.
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Partner-wide groups require a dynamic filter' })));
    expect(screen.getByTestId('make-partner-wide-confirm')).toBeInTheDocument();
  });
});
