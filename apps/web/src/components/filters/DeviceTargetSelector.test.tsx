import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { DeviceOptionPage } from '@breeze/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '../../stores/auth';
import type { DeploymentTargetConfig, FilterConditionGroup } from '@breeze/shared';
import { DeviceTargetSelector } from './DeviceTargetSelector';

vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), fetchWithAuth: vi.fn() }));
vi.mock('../../hooks/useFilterPreview', () => ({
  useFilterPreview: () => ({ preview: null, loading: false, error: null, refresh: vi.fn() }),
}));
// The group dialog is exercised in DeviceGroupFormDialog.test.tsx; here it is
// a stand-in that records its props and lets the test save a group.
const dialogProps = vi.hoisted(() => ({ current: null as null | Record<string, unknown> }));
vi.mock('../devices/DeviceGroupFormDialog', () => ({
  DeviceGroupFormDialog: (props: Record<string, unknown>) => {
    dialogProps.current = props;
    return props.open ? <div data-testid="device-group-form-dialog-stub" /> : null;
  },
}));
const capabilities = vi.hoisted(() => ({ canCreatePartnerGroup: true }));
vi.mock('../devices/partnerGroups', () => ({
  usePartnerGroupCapabilities: () => ({
    canCreatePartnerGroup: capabilities.canCreatePartnerGroup,
    canWritePartnerGroups: capabilities.canCreatePartnerGroup,
  }),
}));

const fetchMock = vi.mocked(fetchWithAuth);

function optionPage(
  ids: string[],
  page: Partial<DeviceOptionPage['page']> = {},
): DeviceOptionPage {
  return {
    data: ids.map((id) => ({
      id,
      hostname: id,
      displayName: null,
      osType: 'windows',
      status: 'online',
      siteId: null,
      siteName: null,
    })),
    page: {
      nextCursor: null,
      returned: ids.length,
      total: ids.length,
      hasMore: false,
      observedAt: '2026-08-24T12:00:00.000Z',
      ...page,
    },
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  dialogProps.current = null;
  capabilities.canCreatePartnerGroup = true;
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(jsonResponse(optionPage(['device-a'])));
});

afterEach(() => vi.useRealTimers());

describe('DeviceTargetSelector device options', () => {
  it('uses only the server-backed options endpoint and searches server-side', async () => {
    vi.useFakeTimers();
    render(
      <DeviceTargetSelector
        value={{ type: 'devices', deviceIds: [] }}
        onChange={vi.fn()}
        modes={['manual']}
        groups={[]}
        sites={[]}
      />,
    );

    await act(async () => Promise.resolve());
    expect(fetchMock).toHaveBeenCalled();
    expect(fetchMock.mock.calls.every(([url]) => String(url).startsWith('/devices/options?'))).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => String(url).split('?')[0] === '/devices')).toBe(false);

    fireEvent.change(screen.getByRole('searchbox', { name: /search devices/i }), {
      target: { value: 'server-42' },
    });
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('search=server-42'))).toBe(true);
  });

  it('omits excluded device statuses from the Select Devices options', async () => {
    fetchMock.mockResolvedValue(jsonResponse({
      ...optionPage(['device-a']),
      data: [...optionPage(['device-a']).data, ...optionPage(['device-q']).data.map((device) => ({
        ...device,
        status: 'quarantined',
      }))],
    }));
    render(
      <DeviceTargetSelector
        value={{ type: 'devices', deviceIds: [] }}
        onChange={vi.fn()}
        modes={['manual']}
        groups={[]}
        sites={[]}
        excludeStatus="quarantined"
      />,
    );

    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) =>
      String(url).includes('excludeStatus=quarantined'),
    )).toBe(true));
    expect(await screen.findByText('device-a')).toBeInTheDocument();
    expect(screen.queryByText('device-q')).not.toBeInTheDocument();
  });

  it('reports unresolved selections as unsafe to submit', async () => {
    const onCanSubmitChange = vi.fn();
    render(
      <DeviceTargetSelector
        value={{ type: 'devices', deviceIds: ['missing-device'] }}
        onChange={vi.fn()}
        onCanSubmitChange={onCanSubmitChange}
        modes={['manual']}
        groups={[]}
        sites={[]}
      />,
    );

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/selected device.*could not be resolved/i));
    expect(onCanSubmitChange).toHaveBeenLastCalledWith(false);
  });

  it('exposes select-all only after explicitly exhaustive pagination completes', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(optionPage(['one'], {
        total: 2,
        hasMore: true,
        nextCursor: 'next',
      })))
      .mockResolvedValueOnce(jsonResponse(optionPage(['two'], {
        total: 2,
      })));

    render(
      <DeviceTargetSelector
        value={{ type: 'devices', deviceIds: [] }}
        onChange={vi.fn()}
        modes={['manual']}
        groups={[]}
        sites={[]}
        requireCompleteSet
      />,
    );

    await waitFor(() => expect(screen.getByRole('button', { name: /load more/i })).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /select all/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /load more/i }));
    await waitFor(() => expect(screen.getByRole('button', { name: /select all/i })).toBeInTheDocument());
  });
});

/**
 * Saved-filter requests the picker must no longer make. `POST /filters/preview`
 * is the permanent preview route and is the only `/filters` path allowed.
 */
function savedFilterRequests() {
  return fetchMock.mock.calls.filter(([url, init]) => {
    const path = String(url).split('?')[0]!;
    if (!path.startsWith('/filters')) return false;
    return !(path === '/filters/preview' && init?.method === 'POST');
  });
}

const webFilter: FilterConditionGroup = {
  operator: 'AND',
  conditions: [{ field: 'hostname', operator: 'contains', value: 'web' }],
};

describe('DeviceTargetSelector saved filters retired (#13184)', () => {
  it.each([
    ['all', { type: 'all' }],
    ['manual', { type: 'devices', deviceIds: [] }],
    ['groups', { type: 'groups', groupIds: [] }],
    ['filter', { type: 'filter', filter: webFilter }],
  ] as const)('makes no saved-filter request in %s mode', async (_mode, value) => {
    render(<DeviceTargetSelector value={value as DeploymentTargetConfig} onChange={vi.fn()} />);
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/device-groups'))).toBe(true));
    await act(async () => Promise.resolve());
    expect(savedFilterRequests()).toEqual([]);
  });

  it('renders a stored filter target unchanged and keeps it editable as a filter', async () => {
    const onChange = vi.fn();
    render(<DeviceTargetSelector value={{ type: 'filter', filter: webFilter }} onChange={onChange} />);
    const input = await screen.findByDisplayValue('web');
    fireEvent.change(input, { target: { value: 'web-2' } });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      type: 'filter',
      filter: expect.objectContaining({ conditions: [expect.objectContaining({ value: 'web-2' })] }),
    }));
  });
});

describe('DeviceTargetSelector Save as group (#13184)', () => {
  it('opens the group dialog with the current filter, pinned to the picker org', async () => {
    render(<DeviceTargetSelector value={{ type: 'filter', filter: webFilter }} onChange={vi.fn()} orgId="org-1" />);
    expect(screen.queryByTestId('device-group-form-dialog-stub')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('target-save-as-group'));
    expect(screen.getByTestId('device-group-form-dialog-stub')).toBeInTheDocument();
    expect(dialogProps.current).toMatchObject({
      open: true,
      mode: 'create',
      initialFilter: webFilter,
      organizationOnly: true,
      ownerOrgId: 'org-1',
    });
  });

  it('switches the target to the saved group by reference', async () => {
    const onChange = vi.fn();
    render(<DeviceTargetSelector value={{ type: 'filter', filter: webFilter }} onChange={onChange} groups={[]} />);
    fireEvent.click(screen.getByTestId('target-save-as-group'));
    const onSaved = dialogProps.current!.onSaved as (group: { id: string; name: string; type: string }) => void;
    act(() => onSaved({ id: 'group-new', name: 'Web servers', type: 'dynamic' }));
    expect(onChange).toHaveBeenLastCalledWith({ type: 'groups', groupIds: ['group-new'] });
    expect(screen.queryByTestId('device-group-form-dialog-stub')).not.toBeInTheDocument();
    // The groups tab is shown with the new group listed and checked once the
    // caller echoes the new value back.
    expect(screen.getByTestId('group-checkbox-group-new')).toBeInTheDocument();
  });

  it('is disabled until the filter has a condition with a value', () => {
    const empty: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: '' }] };
    render(<DeviceTargetSelector value={{ type: 'filter', filter: empty }} onChange={vi.fn()} />);
    expect(screen.getByTestId('target-save-as-group')).toBeDisabled();
  });

  it('is enabled for a rule made only of conditions that take no value (#14356)', () => {
    const noValue: FilterConditionGroup = { operator: 'AND', conditions: [
      { field: 'hostname', operator: 'isNull', value: '' },
      { operator: 'OR', conditions: [{ field: 'tags', operator: 'isEmpty', value: '' }] },
    ] };
    render(<DeviceTargetSelector value={{ type: 'filter', filter: noValue }} onChange={vi.fn()} />);
    expect(screen.getByTestId('target-save-as-group')).toBeEnabled();
  });

  it('stays disabled while every condition, nested ones included, is blank (#14356)', () => {
    const blank: FilterConditionGroup = { operator: 'AND', conditions: [
      { field: 'hostname', operator: 'contains', value: '  ' },
      { operator: 'OR', conditions: [{ field: 'tags', operator: 'hasAny', value: [] }] },
    ] };
    render(<DeviceTargetSelector value={{ type: 'filter', filter: blank }} onChange={vi.fn()} />);
    expect(screen.getByTestId('target-save-as-group')).toBeDisabled();
  });

  it('is not offered where the caller does not accept group targets', () => {
    render(<DeviceTargetSelector value={{ type: 'filter', filter: webFilter }} onChange={vi.fn()} modes={['all', 'filter']} />);
    expect(screen.queryByTestId('target-save-as-group')).not.toBeInTheDocument();
  });
});

describe('DeviceTargetSelector group owner scope (#13184 W4b)', () => {
  const groupRequests = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/device-groups'));

  function serveGroups(groups: unknown[]) {
    fetchMock.mockImplementation(async (url: string) =>
      String(url).startsWith('/device-groups') ? jsonResponse({ data: groups }) : jsonResponse(optionPage([])));
  }

  it('lists the partner groups, and never by organization, when groupOwnerScope is partner', async () => {
    serveGroups([{ id: 'p-1', name: 'All web servers', type: 'dynamic' }]);
    render(
      <DeviceTargetSelector
        value={{ type: 'groups', groupIds: [] }}
        onChange={vi.fn()}
        orgId="org-1"
        groupOwnerScope="partner"
      />,
    );
    expect(await screen.findByTestId('group-checkbox-p-1')).toBeInTheDocument();
    expect(groupRequests()).toEqual(['/device-groups?ownerScope=partner']);
  });

  it('says at a group that it holds more devices than one run takes, and at no other', async () => {
    serveGroups([
      { id: 'p-1', name: 'All computers', type: 'dynamic', deviceCount: 5000 },
      { id: 'p-2', name: 'Web servers', type: 'static', deviceCount: 500 },
    ]);
    const selector = (maxDevices?: number) => (
      <DeviceTargetSelector value={{ type: 'groups', groupIds: [] }} onChange={vi.fn()} groupOwnerScope="partner" maxDevices={maxDevices} />
    );
    const { rerender } = render(selector(500));
    expect(await screen.findByTestId('group-over-limit-p-1')).toHaveTextContent('More than the 500 devices one request reaches');
    expect(screen.queryByTestId('group-over-limit-p-2')).toBeNull();
    rerender(selector());
    expect(screen.queryByTestId('group-over-limit-p-1')).toBeNull();
  });

  it('lists the partner groups without the header-selected organization, so member counts span the partner', async () => {
    serveGroups([{ id: 'p-1', name: 'All web servers', type: 'dynamic' }]);
    render(<DeviceTargetSelector value={{ type: 'groups', groupIds: [] }} onChange={vi.fn()} groupOwnerScope="partner" />);
    await screen.findByTestId('group-checkbox-p-1');
    const groupCalls = fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/device-groups'));
    expect(groupCalls).toEqual([['/device-groups?ownerScope=partner', { skipOrgIdInjection: true }]]);
  });

  it('keeps the organization request unchanged by default', async () => {
    serveGroups([{ id: 'g-1', name: 'Front desk', type: 'static' }]);
    render(<DeviceTargetSelector value={{ type: 'groups', groupIds: [] }} onChange={vi.fn()} orgId="org-1" />);
    expect(await screen.findByTestId('group-checkbox-g-1')).toBeInTheDocument();
    expect(groupRequests()).toEqual(['/device-groups?orgId=org-1']);
    const groupCalls = fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/device-groups'));
    expect(groupCalls).toEqual([['/device-groups?orgId=org-1']]);
    expect(groupCalls[0]).toHaveLength(1);
  });

  it('shows a selected group that is not in the partner list as not available, reports it, and lets it be removed', async () => {
    serveGroups([{ id: 'p-1', name: 'All web servers', type: 'dynamic' }]);
    const onChange = vi.fn();
    const onUnavailable = vi.fn();
    render(
      <DeviceTargetSelector
        value={{ type: 'groups', groupIds: ['p-1', 'org-group'] }}
        onChange={onChange}
        groupOwnerScope="partner"
        onUnavailableGroupsChange={onUnavailable}
      />,
    );
    const unavailable = (await screen.findByTestId('group-checkbox-org-group')) as HTMLInputElement;
    expect(unavailable.checked).toBe(true);
    const reason = screen.getByTestId('group-unavailable-org-group');
    // The reason names the checkbox, and the row holds only phrasing content
    // (a <label> may not contain a <p> or <div>).
    expect(screen.getByRole('checkbox', { name: /^Not available as a target here/ })).toBe(unavailable);
    const row = unavailable.closest('label')!;
    expect(row.contains(reason)).toBe(true);
    expect(row.querySelector('p, div')).toBeNull();
    // Warning colour comes from the tokens, never the raw palette.
    expect(row.className).toContain('border-warning/40');
    expect(`${row.className} ${reason.className}`).not.toMatch(/amber-/);
    await waitFor(() => expect(onUnavailable).toHaveBeenLastCalledWith(['org-group']));

    fireEvent.click(unavailable);
    expect(onChange).toHaveBeenLastCalledWith({ type: 'groups', groupIds: ['p-1'] });
  });

  it('an organization target that names a deleted group shows it, and unticking it removes it (#14313)', async () => {
    serveGroups([{ id: 'g-1', name: 'Front desk', type: 'static' }]);
    const onChange = vi.fn();
    const onUnavailable = vi.fn();
    render(
      <DeviceTargetSelector
        value={{ type: 'groups', groupIds: ['g-1', 'deleted-group'] }}
        onChange={onChange}
        orgId="org-1"
        onUnavailableGroupsChange={onUnavailable}
      />,
    );
    const deleted = await screen.findByTestId('group-checkbox-deleted-group');
    expect(screen.getByTestId('group-unavailable-deleted-group')).toHaveTextContent('deleted-group');
    expect(screen.queryByTestId('group-unavailable-g-1')).not.toBeInTheDocument();
    fireEvent.click(deleted);
    expect(onChange).toHaveBeenLastCalledWith({ type: 'groups', groupIds: ['g-1'] });
    // The callback stays about partner groups.
    expect(onUnavailable).not.toHaveBeenCalled();
  });

  it('a list the caller provides is not judged for an organization target', () => {
    render(<DeviceTargetSelector value={{ type: 'groups', groupIds: ['g-1'] }} onChange={vi.fn()} orgId="org-1" groups={[]} />);
    expect(screen.queryByTestId('group-unavailable-g-1')).not.toBeInTheDocument();
  });

  it('does not offer the organization groups while the partner list loads after the owner changes', async () => {
    let releasePartner: (response: Response) => void = () => {};
    fetchMock.mockImplementation((url: string) => {
      if (String(url) === '/device-groups?ownerScope=partner') {
        return new Promise<Response>((resolve) => { releasePartner = resolve; });
      }
      if (String(url).startsWith('/device-groups')) {
        return Promise.resolve(jsonResponse({ data: [{ id: 'g-1', name: 'Front desk', type: 'static' }] }));
      }
      return Promise.resolve(jsonResponse(optionPage([])));
    });
    const value: DeploymentTargetConfig = { type: 'groups', groupIds: [] };
    const { rerender } = render(<DeviceTargetSelector value={value} onChange={vi.fn()} orgId="org-1" />);
    expect(await screen.findByTestId('group-checkbox-g-1')).toBeInTheDocument();

    rerender(<DeviceTargetSelector value={value} onChange={vi.fn()} orgId="org-1" groupOwnerScope="partner" />);
    expect(screen.queryByTestId('group-checkbox-g-1')).not.toBeInTheDocument();

    await act(async () => releasePartner(jsonResponse({ data: [{ id: 'p-1', name: 'All web servers', type: 'dynamic' }] })));
    expect(await screen.findByTestId('group-checkbox-p-1')).toBeInTheDocument();
  });

  it('reports no unavailable group exactly once when the owner scope goes back to organization', async () => {
    serveGroups([{ id: 'p-1', name: 'All web servers', type: 'dynamic' }]);
    const onUnavailable = vi.fn();
    const value: DeploymentTargetConfig = { type: 'groups', groupIds: ['p-1', 'org-group'] };
    const { rerender } = render(
      <DeviceTargetSelector value={value} onChange={vi.fn()} groupOwnerScope="partner" onUnavailableGroupsChange={onUnavailable} />,
    );
    await waitFor(() => expect(onUnavailable).toHaveBeenLastCalledWith(['org-group']));
    const before = onUnavailable.mock.calls.length;

    rerender(<DeviceTargetSelector value={value} onChange={vi.fn()} groupOwnerScope="organization" onUnavailableGroupsChange={onUnavailable} />);
    await waitFor(() => expect(onUnavailable.mock.calls.length).toBe(before + 1));
    expect(onUnavailable).toHaveBeenLastCalledWith([]);

    // Later renders in organization scope report nothing more.
    rerender(<DeviceTargetSelector value={{ ...value }} onChange={vi.fn()} groupOwnerScope="organization" onUnavailableGroupsChange={onUnavailable} />);
    await act(async () => Promise.resolve());
    expect(onUnavailable.mock.calls.length).toBe(before + 1);
  });

  it('reports no unavailable group exactly once on unmount', async () => {
    serveGroups([{ id: 'p-1', name: 'All web servers', type: 'dynamic' }]);
    const onUnavailable = vi.fn();
    const { unmount } = render(
      <DeviceTargetSelector
        value={{ type: 'groups', groupIds: ['org-group'] }}
        onChange={vi.fn()}
        groupOwnerScope="partner"
        onUnavailableGroupsChange={onUnavailable}
      />,
    );
    await waitFor(() => expect(onUnavailable).toHaveBeenLastCalledWith(['org-group']));
    const before = onUnavailable.mock.calls.length;
    unmount();
    expect(onUnavailable.mock.calls.length).toBe(before + 1);
    expect(onUnavailable).toHaveBeenLastCalledWith([]);
  });

  it('reports no unavailable group when every selected id is listed', async () => {
    serveGroups([{ id: 'p-1', name: 'All web servers', type: 'dynamic' }]);
    const onUnavailable = vi.fn();
    render(
      <DeviceTargetSelector
        value={{ type: 'groups', groupIds: ['p-1'] }}
        onChange={vi.fn()}
        groupOwnerScope="partner"
        onUnavailableGroupsChange={onUnavailable}
      />,
    );
    await screen.findByTestId('group-checkbox-p-1');
    await waitFor(() => expect(onUnavailable).toHaveBeenLastCalledWith([]));
    expect(screen.queryByTestId('group-unavailable-p-1')).not.toBeInTheDocument();
  });
});

describe('DeviceTargetSelector Save as group with partner groups (#13184 W4b)', () => {
  type SavedGroup = { id: string; name: string; type: string; ownerScope?: string; filterFieldsUsed?: string[] };
  const saveGroup = (group: SavedGroup) =>
    act(() => (dialogProps.current!.onSaved as (group: SavedGroup) => void)(group));

  it('opens the group dialog to create a partner-wide group, never pinned to an organization', () => {
    render(
      <DeviceTargetSelector
        value={{ type: 'filter', filter: webFilter }}
        onChange={vi.fn()}
        groups={[]}
        orgId="org-1"
        groupOwnerScope="partner"
      />,
    );
    fireEvent.click(screen.getByTestId('target-save-as-group'));
    expect(dialogProps.current).toMatchObject({ open: true, mode: 'create', initialFilter: webFilter, partnerOnly: true });
    expect(dialogProps.current!.organizationOnly).toBeUndefined();
    expect(dialogProps.current!.ownerOrgId).toBeUndefined();
  });

  it('is not offered to a user who cannot create partner-wide groups', () => {
    capabilities.canCreatePartnerGroup = false;
    render(<DeviceTargetSelector value={{ type: 'filter', filter: webFilter }} onChange={vi.fn()} groups={[]} groupOwnerScope="partner" />);
    expect(screen.queryByTestId('target-save-as-group')).not.toBeInTheDocument();
  });

  it('is still offered in organization mode without the partner-wide capability', () => {
    capabilities.canCreatePartnerGroup = false;
    render(<DeviceTargetSelector value={{ type: 'filter', filter: webFilter }} onChange={vi.fn()} groups={[]} />);
    expect(screen.getByTestId('target-save-as-group')).toBeInTheDocument();
  });

  it('switches the target to a saved partner-wide group', () => {
    const onChange = vi.fn();
    render(<DeviceTargetSelector value={{ type: 'filter', filter: webFilter }} onChange={onChange} groups={[]} groupOwnerScope="partner" />);
    fireEvent.click(screen.getByTestId('target-save-as-group'));
    saveGroup({ id: 'p-new', name: 'Web servers', type: 'dynamic', ownerScope: 'partner' });
    expect(onChange).toHaveBeenLastCalledWith({ type: 'groups', groupIds: ['p-new'] });
    expect(screen.getByTestId('group-checkbox-p-new')).toBeInTheDocument();
  });

  it('does not offer or select a saved organization group, keeps the filter and says why', () => {
    const onChange = vi.fn();
    render(<DeviceTargetSelector value={{ type: 'filter', filter: webFilter }} onChange={onChange} groups={[]} groupOwnerScope="partner" />);
    fireEvent.click(screen.getByTestId('target-save-as-group'));
    saveGroup({ id: 'org-new', name: 'Web servers', type: 'dynamic', ownerScope: 'organization' });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByTestId('target-saved-group-not-partner')).toHaveTextContent('Only partner-wide device groups can be targets here.');
    expect(screen.getByTestId('target-saved-group-not-partner').className).toContain('text-warning-ink');
    expect(screen.getByTestId('target-saved-group-not-partner').className).not.toMatch(/amber-/);
    fireEvent.click(screen.getByRole('button', { name: /Device Groups/i }));
    expect(screen.queryByTestId('group-checkbox-org-new')).not.toBeInTheDocument();
  });
});
