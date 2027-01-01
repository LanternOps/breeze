import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceFactsAnswer, FilterConditionGroup } from '@breeze/shared';

import DeviceGroupsPage from './DeviceGroupsPage';
import { DeviceGroupFormDialog } from './DeviceGroupFormDialog';
import { forgetDeviceFacts } from './facts/useDeviceFacts';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useCustomFieldDefinitionsStore } from '../../stores/customFieldDefinitions';

// The device facts in the group rule builder (#15690): offered once the server
// takes them in groups, and named in a stored rule whatever it says.

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('../../hooks/useFilterPreview', () => ({
  useFilterPreview: () => ({ preview: null, loading: false, error: undefined, refresh: vi.fn() }),
}));

const mockFetch = vi.mocked(fetchWithAuth);
const response = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
const DRIFTING: FilterConditionGroup = {
  operator: 'AND',
  conditions: [{ field: 'onedrive.reported', operator: 'equals', value: true }, { field: 'onedrive.driftCount', operator: 'greaterThan', value: 0 }],
};
const GROUP = { id: 'group-1', name: 'Drifting', type: 'dynamic' as const, orgId: 'org-1', filterConditions: DRIFTING };

/** `families` null: a server without the endpoint. */
function serve(families: DeviceFactsAnswer['families'] | null, groups: unknown[] = [GROUP]) {
  mockFetch.mockImplementation(async (url) => {
    const path = String(url).split('?')[0];
    if (path === '/devices/query/fields') {
      return families
        ? response({ families, searchAlso: [], limits: { projections: 3, exportProjectionColumns: 24, classAllSort: false } })
        : response({ error: 'not found' }, 404);
    }
    if (path === '/device-groups') return response({ data: groups, total: groups.length });
    return response({ data: [], total: 0 });
  });
}
const factsRead = () => waitFor(() => expect(mockFetch.mock.calls.some(([url]) => url === '/devices/query/fields')).toBe(true));
const offeredFacts = async () => {
  fireEvent.click((await screen.findAllByTestId('condition-field-button'))[0]!);
  const fields = await screen.findAllByTestId(/^condition-field-(?!button)/);
  return fields.map((el) => el.getAttribute('data-testid')!.slice('condition-field-'.length)).filter((key) => /^(onedrive|securityStatus)\./.test(key));
};
const names = () => screen.getAllByTestId('condition-field-button').map((button) => button.textContent);

beforeEach(() => {
  window.history.replaceState(null, '', '/devices/groups');
  vi.clearAllMocks();
  forgetDeviceFacts();
  useCustomFieldDefinitionsStore.setState({ definitions: [], status: 'idle' });
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } } as never);
  useOrgStore.setState({
    currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true, error: null,
    organizations: [{ id: 'org-1', partnerId: 'p-1', name: 'Customer One' } as never],
  });
});

const CLOSED: Array<[string, DeviceFactsAnswer['families'] | null]> = [
  ['a server without the endpoint', null],
  ['a server that keeps groups closed', { onedrive: { list: true, group: false } }],
];

describe.each(CLOSED)('%s', (_name, families) => {
  it("a stored rule reads by name on the group's card", async () => {
    serve(families);
    render(<DeviceGroupsPage />);
    await screen.findByText('Drifting');
    await factsRead();
    expect(await screen.findByText(/^OneDrive report .* Yes$/)).toBeInTheDocument();
    expect(screen.getByText(/^Library drift .* 0$/)).toBeInTheDocument();
  });

  it('the form of that group names its facts and offers no other', async () => {
    serve(families);
    render(<DeviceGroupFormDialog open mode="edit" group={GROUP} onClose={vi.fn()} onSaved={vi.fn()} />);
    await factsRead();
    await waitFor(() => expect(names()).toEqual(['OneDrive report', 'Library drift']));
    expect(await offeredFacts()).toEqual(['onedrive.reported', 'onedrive.driftCount']);
  });

  it('a new group is offered none', async () => {
    serve(families);
    render(<DeviceGroupFormDialog open mode="create" initialFilter={{ operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'a' }] }} onClose={vi.fn()} onSaved={vi.fn()} />);
    await factsRead();
    expect(await offeredFacts()).toEqual([]);
  });
});

it('a server that takes the facts in groups: a new group is offered them under their heading', async () => {
  serve({ onedrive: { list: true, group: true } });
  render(<DeviceGroupFormDialog open mode="create" initialFilter={DRIFTING} onClose={vi.fn()} onSaved={vi.fn()} />);
  await waitFor(() => expect(names()).toEqual(['OneDrive report', 'Library drift']));
  expect(await offeredFacts()).toHaveLength(10);
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByText('OneDrive')).toBeInTheDocument();
});
