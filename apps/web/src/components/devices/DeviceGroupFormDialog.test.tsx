import { i18n } from '@/lib/i18n';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';
import { confirmLeave } from '@/lib/unsavedWork';
import { DeviceGroupFormDialog, filterWindowShorterThanLag } from './DeviceGroupFormDialog';
import { fieldLabel } from '../filters/filterFields';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { useCustomFieldDefinitionsStore } from '@/stores/customFieldDefinitions';
import { runAction } from '@/lib/runAction';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/stores/auth')>(),
  fetchWithAuth: vi.fn(),
}));
const previewed = vi.hoisted(() => ({ filter: null as unknown }));
vi.mock('@/hooks/useFilterPreview', () => ({
  useFilterPreview: (filter: unknown, options?: { enabled?: boolean }) => {
    if (options?.enabled) previewed.filter = filter;
    return { preview: null, loading: false, error: null, incomplete: false, refresh: vi.fn() };
  },
}));
vi.mock('@/lib/runAction', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/runAction')>();
  return { ...actual, runAction: vi.fn(actual.runAction) };
});

const mockFetch = vi.mocked(fetchWithAuth);
const response = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const webFilter: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'web' }] };

function auth(scope = 'partner', canManagePartnerWide = true) {
  useAuthStore.setState({
    user: { canManagePartnerWide } as never,
    tokens: { accessToken: `x.${btoa(JSON.stringify({ scope, partnerId: 'partner-1' }))}.x` } as never,
  });
}

function serve(saved: unknown = { id: 'saved-group', name: 'Saved' }) {
  mockFetch.mockImplementation(async (_url, options) => {
    if (options?.method === 'POST' || options?.method === 'PATCH') return response({ data: saved }, options.method === 'POST' ? 201 : 200);
    return response({ data: [], total: 0 });
  });
}

// The shared Dialog moves focus to its first control on the next animation
// frame; let that run before typing, as a user's first key would.
const settle = () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));

const savedCall = (method: string) => mockFetch.mock.calls.find(([, options]) => options?.method === method);

beforeEach(() => {
  vi.clearAllMocks();
  auth();
  useOrgStore.setState({
    currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true,
    organizations: [{ id: 'org-1', partnerId: 'partner-1', name: 'Customer One' } as never],
  });
  useCustomFieldDefinitionsStore.setState({ definitions: [], status: 'loaded' as never });
});

describe('DeviceGroupFormDialog', () => {
  it('creates a partner group through runAction with owner, rule and description', async () => {
    serve();
    const onSaved = vi.fn();
    render(<DeviceGroupFormDialog open mode="create" onClose={vi.fn()} onSaved={onSaved} />);
    await settle();
    await userEvent.click(screen.getByTestId('group-owner-scope-partner'));
    await userEvent.type(screen.getByTestId('group-name-input'), 'All web servers');
    await userEvent.type(screen.getByTestId('group-description-input'), 'Every web server we manage');
    await userEvent.type(screen.getByTestId('value-text-input'), 'web');
    await userEvent.click(screen.getByTestId('group-form-submit'));

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ id: 'saved-group', name: 'Saved' }));
    expect(vi.mocked(runAction)).toHaveBeenCalled();
    const [url, init] = savedCall('POST')!;
    expect(url).toBe('/device-groups');
    expect(JSON.parse(String(init?.body))).toEqual({
      ownerScope: 'partner',
      name: 'All web servers',
      description: 'Every web server we manage',
      type: 'dynamic',
      filterConditions: webFilter,
    });
  });

  it('caps the description at the API limit of 1000 characters', () => {
    serve();
    render(<DeviceGroupFormDialog open mode="create" onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByTestId('group-description-input')).toHaveAttribute('maxLength', '1000');
  });

  it('prefills the rule builder from initialFilter as a dynamic group', () => {
    serve();
    render(<DeviceGroupFormDialog open mode="create" initialFilter={{ operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'db' }] }} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByTestId('value-text-input')).toHaveValue('db');
    expect(screen.getByRole('button', { name: 'Dynamic' })).toHaveAttribute('aria-pressed', 'true');
  });

  it.each(['orgId', 'groupId'])('disables the partner owner with its reason when the filter uses %s', (field) => {
    serve();
    render(<DeviceGroupFormDialog open mode="create" initialFilter={{ operator: 'AND', conditions: [{ field, operator: 'equals', value: 'x' }] }} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByTestId('group-owner-scope-partner')).toBeDisabled();
    expect(screen.getByTestId('group-owner-scope-partner-reason')).toBeInTheDocument();
    expect(screen.getByTestId('group-owner-scope-organization')).toBeChecked();
  });

  it('lists the list state that is not saved with the group', () => {
    serve();
    render(<DeviceGroupFormDialog open mode="create" notSaved={['Search text', 'Sort']} onClose={vi.fn()} onSaved={vi.fn()} />);
    const list = screen.getByTestId('group-form-not-saved');
    expect(list).toHaveTextContent('Search text');
    expect(list).toHaveTextContent('Sort');
  });

  it('PATCHes the group in edit mode and sends a changed description', async () => {
    serve({ id: 'group-1', name: 'Web' });
    const onSaved = vi.fn();
    render(<DeviceGroupFormDialog open mode="edit"
      group={{ id: 'group-1', orgId: 'org-1', ownerScope: 'organization', name: 'Web', type: 'dynamic', description: 'Old text', filterConditions: webFilter }}
      onClose={vi.fn()} onSaved={onSaved} />);
    await settle();
    expect(screen.getByTestId('group-description-input')).toHaveValue('Old text');
    await userEvent.clear(screen.getByTestId('group-description-input'));
    await userEvent.type(screen.getByTestId('group-description-input'), 'New text');
    await userEvent.click(screen.getByTestId('group-form-submit'));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const [url, init] = savedCall('PATCH')!;
    expect(url).toBe('/device-groups/group-1');
    expect(JSON.parse(String(init?.body))).toEqual({ name: 'Web', description: 'New text', type: 'dynamic', filterConditions: webFilter });
  });

  it('clears a description emptied in edit mode with null and leaves an unchanged one out', async () => {
    serve({ id: 'group-1', name: 'Web' });
    const group = { id: 'group-1', orgId: 'org-1', ownerScope: 'organization' as const, name: 'Web', type: 'dynamic' as const, description: 'Old text', filterConditions: webFilter };
    const { unmount } = render(<DeviceGroupFormDialog open mode="edit" group={group} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.click(screen.getByTestId('group-form-submit'));
    await waitFor(() => expect(savedCall('PATCH')).toBeDefined());
    expect(JSON.parse(String(savedCall('PATCH')![1]?.body))).not.toHaveProperty('description');
    unmount();

    vi.clearAllMocks(); serve({ id: 'group-1', name: 'Web' });
    render(<DeviceGroupFormDialog open mode="edit" group={group} onClose={vi.fn()} onSaved={vi.fn()} />);
    await settle();
    await userEvent.clear(screen.getByTestId('group-description-input'));
    await userEvent.click(screen.getByTestId('group-form-submit'));
    await waitFor(() => expect(savedCall('PATCH')).toBeDefined());
    expect(JSON.parse(String(savedCall('PATCH')![1]?.body))).toMatchObject({ description: null });
  });

  it('shows the server refusal in the dialog and keeps it open', async () => {
    mockFetch.mockImplementation(async (_url, options) => options?.method === 'POST'
      ? response({ error: 'A group with this name already exists' }, 409)
      : response({ data: [] }));
    const onSaved = vi.fn();
    render(<DeviceGroupFormDialog open mode="create" onClose={vi.fn()} onSaved={onSaved} />);
    await settle();
    await userEvent.type(screen.getByTestId('group-name-input'), 'Web');
    await userEvent.click(screen.getByTestId('group-form-submit'));
    expect(await screen.findByTestId('group-form-error')).toHaveTextContent('A group with this name already exists');
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('does not submit a form it is rendered inside when the group is saved', async () => {
    serve();
    const outerSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
    const onSaved = vi.fn();
    render(
      <form onSubmit={outerSubmit}>
        <DeviceGroupFormDialog open mode="create" onClose={vi.fn()} onSaved={onSaved} />
      </form>,
    );
    await settle();
    await userEvent.type(screen.getByTestId('group-name-input'), 'All web servers');
    await userEvent.click(screen.getByTestId('group-form-submit'));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(savedCall('POST')?.[0]).toBe('/device-groups');
    expect(outerSubmit).not.toHaveBeenCalled();
  });

  it('says in the user language that the group needs a name', async () => {
    serve();
    render(<DeviceGroupFormDialog open mode="create" onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.click(screen.getByTestId('group-form-submit'));
    expect(await screen.findByTestId('group-form-error')).toHaveTextContent(i18n.t('devices:deviceGroupForm.nameRequired'));
    expect(i18n.exists('devices:deviceGroupForm.nameRequired')).toBe(true);
    expect(savedCall('POST')).toBeUndefined();
  });

  it('treats a name of only spaces as missing and does not submit', async () => {
    serve();
    render(<DeviceGroupFormDialog open mode="create" onClose={vi.fn()} onSaved={vi.fn()} />);
    await settle();
    await userEvent.type(screen.getByTestId('group-name-input'), '   ');
    await userEvent.click(screen.getByTestId('group-form-submit'));
    expect(await screen.findByTestId('group-form-error')).toHaveTextContent(i18n.t('devices:deviceGroupForm.nameRequired'));
    expect(savedCall('POST')).toBeUndefined();
  });

  it('says in the user language that a dynamic group needs a condition', async () => {
    serve();
    render(<DeviceGroupFormDialog open mode="create" initialFilter={{ operator: 'AND', conditions: [] }} onClose={vi.fn()} onSaved={vi.fn()} />);
    await settle();
    await userEvent.type(screen.getByTestId('group-name-input'), 'Web');
    await userEvent.click(screen.getByTestId('group-form-submit'));
    expect(await screen.findByTestId('group-form-error')).toHaveTextContent(i18n.t('devices:deviceGroupForm.conditionRequired'));
    expect(i18n.exists('devices:deviceGroupForm.conditionRequired')).toBe(true);
    expect(savedCall('POST')).toBeUndefined();
  });

  it('renders in the shared Dialog', () => {
    serve();
    render(<DeviceGroupFormDialog open mode="create" onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('picks a Device Group condition from the org groups by name and saves its id (#13448)', async () => {
    mockFetch.mockImplementation(async (url, options) => {
      if (options?.method === 'PATCH') return response({ data: { id: 'group-1', name: 'Web' } });
      if (url === '/device-groups') return response({ data: [
        { id: 'group-1', orgId: 'org-1', ownerScope: 'organization', name: 'Web' },
        { id: 'group-a', orgId: 'org-1', ownerScope: 'organization', name: 'Servers' },
        { id: 'group-b', orgId: 'org-2', ownerScope: 'organization', name: 'Other org' },
        { id: 'group-p', orgId: null, ownerScope: 'partner', name: 'Partner wide' },
      ], total: 4 });
      return response({ data: [], total: 0 });
    });
    const onSaved = vi.fn();
    render(<DeviceGroupFormDialog open mode="edit"
      group={{ id: 'group-1', orgId: 'org-1', ownerScope: 'organization', name: 'Web', type: 'dynamic',
        filterConditions: { operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: '' }] } }}
      onClose={vi.fn()} onSaved={onSaved} />);
    await settle();

    await waitFor(() => expect(screen.getByRole('option', { name: 'Servers' })).toBeInTheDocument());
    expect(screen.queryByTestId('value-text-input')).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Web' })).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Other org' })).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Partner wide' })).not.toBeInTheDocument();
    await userEvent.selectOptions(screen.getByTestId('value-enum-select'), 'Servers');
    await userEvent.click(screen.getByTestId('group-form-submit'));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(JSON.parse(String(savedCall('PATCH')![1]?.body)).filterConditions).toEqual(
      { operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: 'group-a' }] },
    );
  });

  it('offers groups only once the owner organization is chosen (#13448)', async () => {
    mockFetch.mockImplementation(async (url) => response(url === '/device-groups'
      ? { data: [
        { id: 'group-a', orgId: 'org-1', ownerScope: 'organization', name: 'Servers' },
        { id: 'group-b', orgId: 'org-2', ownerScope: 'organization', name: 'Other org' },
      ], total: 2 }
      : { data: [], total: 0 }));
    useOrgStore.setState({ currentOrgId: null, allOrgs: true });
    render(<DeviceGroupFormDialog open mode="create" organizationOnly
      initialFilter={{ operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: '' }] }}
      onClose={vi.fn()} onSaved={vi.fn()} />);
    await settle();
    await waitFor(() => expect(mockFetch.mock.calls.some(([url]) => url === '/device-groups')).toBe(true));
    await settle();
    expect(screen.queryByRole('option', { name: 'Servers' })).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Other org' })).not.toBeInTheDocument();

    await userEvent.selectOptions(screen.getByTestId('group-form-owner-org'), 'org-1');
    expect(await screen.findByRole('option', { name: 'Servers' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Other org' })).not.toBeInTheDocument();
  });

  it('shows the lag hint for a window shorter than 15 minutes only', () => {
    serve();
    const rule = (amount: number) => ({ operator: 'AND' as const, conditions: [{ field: 'lastSeenAt', operator: 'withinLast' as const, value: { amount, unit: 'minutes' as const } }] });
    const { rerender } = render(<DeviceGroupFormDialog open mode="create" initialFilter={rule(5)} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByTestId('group-rule-lag-hint')).toBeInTheDocument();
    rerender(<DeviceGroupFormDialog open={false} mode="create" onClose={vi.fn()} onSaved={vi.fn()} />);
    rerender(<DeviceGroupFormDialog open mode="create" initialFilter={rule(30)} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.queryByTestId('group-rule-lag-hint')).not.toBeInTheDocument();
  });
});

describe('the review hint beside the rule', () => {
  const open = (initialFilter: FilterConditionGroup) => {
    serve();
    render(<DeviceGroupFormDialog open mode="create" initialFilter={initialFilter} onClose={vi.fn()} onSaved={vi.fn()} />);
  };
  const and = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
  const text = (fields: string) =>
    `Scripts, automations and software deployments run on a device of this group only after it is admitted in the group's review list: the rule uses ${fields}, which the device reports itself.`;

  it('names the fields the device reports itself, each once and at any level', () => {
    open(and(
      { field: 'hostname', operator: 'contains', value: 'web' },
      { field: 'osType', operator: 'equals', value: 'windows' },
      { operator: 'OR', conditions: [
        { field: 'software.installed', operator: 'contains', value: { name: 'Chrome' } as never },
        { field: 'hostname', operator: 'contains', value: 'www' },
      ] },
    ));
    expect(screen.getByTestId('group-rule-review-hint'))
      .toHaveTextContent(text(`${fieldLabel('hostname')}, ${fieldLabel('software.installed')}`));
  });

  it('names a custom field by its name', () => {
    useCustomFieldDefinitionsStore.setState({
      definitions: [{ id: 'cf-1', name: 'Rack number', fieldKey: 'rack_number', type: 'text', options: null, deviceTypes: null } as never],
      status: 'loaded' as never,
    });
    open(and({ field: 'custom.rack_number', operator: 'equals', value: '7' }));
    expect(screen.getByTestId('group-rule-review-hint')).toHaveTextContent(text('Rack number'));
  });

  it('is absent for a rule on what Breeze controls, and for a condition without a value yet', () => {
    open(and(
      { field: 'osType', operator: 'equals', value: 'windows' },
      { field: 'hostname', operator: 'contains', value: '' },
    ));
    expect(screen.queryByTestId('group-rule-review-hint')).not.toBeInTheDocument();
  });

  describe('on a rule that refers to another group', () => {
    const refersTo = async (source: string, ...more: FilterConditionGroup['conditions']) => {
      mockFetch.mockImplementation(async (url) => response({
        data: String(url).startsWith('/device-groups')
          ? [{ id: 'g-kiosks', name: 'Kiosks', type: 'dynamic', orgId: 'org-1', execution: { source, memberCount: 3 } }]
          : [],
      }));
      render(<DeviceGroupFormDialog open mode="create" organizationOnly
        initialFilter={and({ field: 'groupId', operator: 'equals', value: 'g-kiosks' }, ...more)} onClose={vi.fn()} onSaved={vi.fn()} />);
      await screen.findByRole('option', { name: 'Kiosks' });
    };

    it('names that group when it is reviewed, without a request of its own', async () => {
      await refersTo('admissions');
      expect(screen.getByTestId('group-rule-review-hint')).toHaveTextContent(
        "Scripts, automations and software deployments run on a device of this group only after it is admitted in the group's review list: the rule refers to a reviewed group (Kiosks).");
      expect(mockFetch.mock.calls.filter(([url]) => /execution-verdicts|g-kiosks/.test(String(url)))).toEqual([]);
    });

    it('names the fields when the rule has both', async () => {
      await refersTo('admissions', { field: 'hostname', operator: 'contains', value: 'web' });
      expect(screen.getByTestId('group-rule-review-hint')).toHaveTextContent(text(fieldLabel('hostname')));
    });

    it('is absent when that group is an ordinary one', async () => {
      await refersTo('members');
      expect(screen.queryByTestId('group-rule-review-hint')).not.toBeInTheDocument();
    });
  });

  it('comes with the value that completes the condition and goes for a manual group', async () => {
    serve();
    render(<DeviceGroupFormDialog open mode="create" organizationOnly onClose={vi.fn()} onSaved={vi.fn()} />);
    await settle();
    await userEvent.click(screen.getByRole('button', { name: 'Dynamic' }));
    expect(screen.queryByTestId('group-rule-review-hint')).not.toBeInTheDocument();
    await userEvent.type(screen.getByTestId('value-text-input'), 'w');
    expect(screen.getByTestId('group-rule-review-hint')).toHaveTextContent(text(fieldLabel('hostname')));
    await userEvent.click(screen.getByRole('button', { name: 'Static' }));
    expect(screen.queryByTestId('group-rule-review-hint')).not.toBeInTheDocument();
  });
});

describe('DeviceGroupFormDialog for a user limited to sites', () => {
  const sites = [{ id: 'site-1', name: 'Berlin' }, { id: 'site-2', name: 'Hamburg' }];
  function serveSites(limited: boolean, list = sites) {
    mockFetch.mockImplementation(async (url, options) => {
      if (options?.method === 'POST') return response({ data: { id: 'saved-group', name: 'Saved' } }, 201);
      if (String(url).startsWith('/orgs/sites')) return response({ data: list, ...(limited ? { limitedToSites: true } : {}) });
      return response({ data: [], total: 0 });
    });
  }
  const open = (props = {}) => {
    auth('organization', false);
    render(<DeviceGroupFormDialog open mode="create" onClose={vi.fn()} onSaved={vi.fn()} {...props} />);
  };

  it('asks for one of their sites, does not save without it, and sends it', async () => {
    serveSites(true);
    open();
    const site = await screen.findByLabelText('Site');
    expect([...site.querySelectorAll('option')].map((o) => o.textContent)).toEqual(['Select a site', 'Berlin', 'Hamburg']);
    await settle();
    await userEvent.type(screen.getByTestId('group-name-input'), 'Front desk');
    await userEvent.click(screen.getByTestId('group-form-submit'));
    expect(await screen.findByText('Choose the site of the group.')).toBeInTheDocument();
    expect(savedCall('POST')).toBeUndefined();

    await userEvent.selectOptions(site, 'site-2');
    await userEvent.click(screen.getByTestId('group-form-submit'));
    await waitFor(() => expect(savedCall('POST')).toBeDefined());
    expect(JSON.parse(String(savedCall('POST')![1]?.body))).toMatchObject({ name: 'Front desk', siteId: 'site-2' });
  });

  it('chooses the only site by itself and offers only its devices', async () => {
    serveSites(true, [sites[0]!]);
    open();
    expect(await screen.findByLabelText('Site')).toHaveValue('site-1');
    await waitFor(() => expect(mockFetch.mock.calls.some(([url]) => String(url).startsWith('/devices/options') && String(url).includes('siteId=site-1'))).toBe(true));
  });

  it('counts in the preview only the devices of the chosen site', async () => {
    serveSites(true);
    open({ initialFilter: webFilter });
    await userEvent.selectOptions(await screen.findByLabelText('Site'), 'site-2');
    expect(previewed.filter).toEqual({
      operator: 'AND', conditions: [{ field: 'siteId', operator: 'equals', value: 'site-2' }, webFilter],
    });
  });

  it('says that the sites could not be read, and Retry reads them', async () => {
    let fail = true;
    mockFetch.mockImplementation(async (url) => {
      if (String(url).startsWith('/orgs/sites')) return fail ? response({ error: 'busy' }, 500) : response({ data: sites, limitedToSites: true });
      return response({ data: [], total: 0 });
    });
    open();
    const failed = await screen.findByTestId('group-form-sites-error');
    fail = false;
    await userEvent.click(within(failed).getByRole('button', { name: /retry|try again/i }));
    expect(await screen.findByLabelText('Site')).toBeInTheDocument();
    expect(screen.queryByTestId('group-form-sites-error')).toBeNull();
  });

  it('says that access is missing, without Retry, when the server refuses the sites', async () => {
    mockFetch.mockImplementation(async (url) => String(url).startsWith('/orgs/sites')
      ? response({ error: 'Insufficient permissions' }, 403) : response({ data: [], total: 0 }));
    open();
    const refused = await screen.findByTestId('group-form-sites-error');
    expect(refused).toHaveTextContent('Access denied');
    expect(within(refused).queryByRole('button')).toBeNull();
  });

  it('does not ask a user who may use every site', async () => {
    serveSites(false);
    open();
    await waitFor(() => expect(mockFetch.mock.calls.some(([url]) => String(url).startsWith('/orgs/sites'))).toBe(true));
    await settle();
    expect(screen.queryByLabelText('Site')).toBeNull();
  });
});

describe('DeviceGroupFormDialog from a target picker (organizationOnly)', () => {
  it('creates an organization group in the pinned org with no owner choice, even in the All-organizations view', async () => {
    serve();
    useOrgStore.setState({
      currentOrgId: null, allOrgs: true, organizationsLoaded: true,
      organizations: [
        { id: 'org-1', partnerId: 'partner-1', name: 'Customer One' } as never,
        { id: 'org-2', partnerId: 'partner-1', name: 'Customer Two' } as never,
      ],
    });
    const onSaved = vi.fn();
    render(<DeviceGroupFormDialog open mode="create" organizationOnly ownerOrgId="org-2" initialFilter={webFilter} onClose={vi.fn()} onSaved={onSaved} />);
    await settle();
    expect(screen.queryByTestId('group-owner-scope')).not.toBeInTheDocument();
    expect(screen.queryByTestId('group-form-owner-org')).not.toBeInTheDocument();
    await userEvent.type(screen.getByTestId('group-name-input'), 'Web');
    await userEvent.click(screen.getByTestId('group-form-submit'));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const [, init] = savedCall('POST')!;
    expect(JSON.parse(String(init?.body))).toEqual({ orgId: 'org-2', name: 'Web', type: 'dynamic', filterConditions: webFilter });
  });

  it('reads the rule fields and groups for the pinned org while the switcher is on another org', async () => {
    useCustomFieldDefinitionsStore.setState({ definitions: [], status: 'idle' as never, byOrg: {} });
    mockFetch.mockImplementation(async (url, options) => {
      const pinned = options?.orgIdOverride === 'org-2';
      if (url === '/device-groups') return response({ data: [pinned
        ? { id: 'group-b', orgId: 'org-2', ownerScope: 'organization', name: 'Pinned org group' }
        : { id: 'group-a', orgId: 'org-1', ownerScope: 'organization', name: 'Switcher org group' }], total: 1 });
      return response({ data: [], total: 0 });
    });
    // Only this dialog's reads: the field store re-reads on the setup's own switcher changes.
    mockFetch.mockClear();
    render(<DeviceGroupFormDialog open mode="create" ownerOrgId="org-2"
      initialFilter={{ operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: '' }] }}
      onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByRole('option', { name: 'Pinned org group' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Switcher org group' })).not.toBeInTheDocument();
    for (const path of ['/custom-fields', '/device-groups']) {
      const reads = mockFetch.mock.calls.filter(([url]) => url === path);
      expect(reads.length, path).toBeGreaterThan(0);
      for (const [, options] of reads) expect(options?.orgIdOverride, path).toBe('org-2');
    }
  });

  it('names no organization in its reads when the owner is the switcher org or none is pinned', async () => {
    serve();
    const { unmount } = render(<DeviceGroupFormDialog open mode="create" ownerOrgId="org-1" initialFilter={webFilter} onClose={vi.fn()} onSaved={vi.fn()} />);
    await settle();
    unmount();
    render(<DeviceGroupFormDialog open mode="create" initialFilter={webFilter} onClose={vi.fn()} onSaved={vi.fn()} />);
    await settle();
    expect(mockFetch.mock.calls.filter(([url]) => url === '/device-groups')).toHaveLength(2);
    for (const [url, options] of mockFetch.mock.calls) expect(options?.orgIdOverride, String(url)).toBeUndefined();
  });

  it('without a pinned org, hides the partner-wide choice and keeps the organization picker in the All-organizations view', async () => {
    serve();
    useOrgStore.setState({
      currentOrgId: null, allOrgs: true, organizationsLoaded: true,
      organizations: [{ id: 'org-1', partnerId: 'partner-1', name: 'Customer One' } as never],
    });
    render(<DeviceGroupFormDialog open mode="create" organizationOnly initialFilter={webFilter} onClose={vi.fn()} onSaved={vi.fn()} />);
    await settle();
    expect(screen.queryByTestId('group-owner-scope')).not.toBeInTheDocument();
    await userEvent.selectOptions(screen.getByTestId('group-form-owner-org'), 'org-1');
    await userEvent.type(screen.getByTestId('group-name-input'), 'Web');
    await userEvent.click(screen.getByTestId('group-form-submit'));
    await waitFor(() => expect(savedCall('POST')).toBeDefined());
    const body = JSON.parse(String(savedCall('POST')![1]?.body));
    expect(body.orgId).toBe('org-1');
    expect(body.ownerScope).toBeUndefined();
  });
});

describe('DeviceGroupFormDialog from a partner-wide target picker (partnerOnly)', () => {
  it('creates a partner-wide dynamic group with no owner choice and no organization picker', async () => {
    serve({ id: 'p-new', name: 'Web', ownerScope: 'partner' });
    useOrgStore.setState({
      currentOrgId: null, allOrgs: true, organizationsLoaded: true,
      organizations: [{ id: 'org-1', partnerId: 'partner-1', name: 'Customer One' } as never],
    });
    const onSaved = vi.fn();
    render(<DeviceGroupFormDialog open mode="create" partnerOnly initialFilter={webFilter} onClose={vi.fn()} onSaved={onSaved} />);
    await settle();
    expect(screen.queryByTestId('group-owner-scope')).not.toBeInTheDocument();
    expect(screen.queryByTestId('group-form-owner-org')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Static$/i })).not.toBeInTheDocument();
    await userEvent.type(screen.getByTestId('group-name-input'), 'Web');
    await userEvent.click(screen.getByTestId('group-form-submit'));

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ id: 'p-new', name: 'Web', ownerScope: 'partner' }));
    const [, init] = savedCall('POST')!;
    expect(JSON.parse(String(init?.body))).toEqual({ ownerScope: 'partner', name: 'Web', type: 'dynamic', filterConditions: webFilter });
  });

  it('starts partner-wide even where the default owner is the focused organization', async () => {
    serve();
    render(<DeviceGroupFormDialog open mode="create" partnerOnly initialFilter={webFilter} onClose={vi.fn()} onSaved={vi.fn()} />);
    await settle();
    await userEvent.type(screen.getByTestId('group-name-input'), 'Web');
    await userEvent.click(screen.getByTestId('group-form-submit'));
    await waitFor(() => expect(savedCall('POST')).toBeDefined());
    const body = JSON.parse(String(savedCall('POST')![1]?.body));
    expect(body.ownerScope).toBe('partner');
    expect(body.orgId).toBeUndefined();
  });

  it('disables Save and says why when the rule names a field a partner-wide group refuses', async () => {
    serve();
    const groupRule: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'groupId', operator: 'equals', value: 'g-1' }] };
    render(<DeviceGroupFormDialog open mode="create" partnerOnly initialFilter={groupRule} onClose={vi.fn()} onSaved={vi.fn()} />);
    await settle();
    await userEvent.type(screen.getByTestId('group-name-input'), 'Group members');
    expect(screen.getByTestId('group-form-submit')).toBeDisabled();
    const reason = screen.getByTestId('group-form-partner-refused');
    expect(reason.textContent).toBe(i18n.t('devices:deviceGroupForm.partnerRefusedReason'));
    // The reason describes the disabled Save button, in the warning ink token.
    expect(reason.id).not.toBe('');
    expect(screen.getByTestId('group-form-submit').getAttribute('aria-describedby')?.split(' ')).toContain(reason.id);
    expect(reason.className).toContain('text-warning-ink');
    expect(reason.className).not.toMatch(/amber-/);
    expect(savedCall('POST')).toBeUndefined();
  });

  it('enables Save once the refused condition is removed from the rule inside the dialog', async () => {
    serve();
    const mixedRule: FilterConditionGroup = {
      operator: 'AND',
      conditions: [
        { field: 'hostname', operator: 'contains', value: 'web' },
        { field: 'groupId', operator: 'equals', value: 'g-1' },
      ],
    };
    render(<DeviceGroupFormDialog open mode="create" partnerOnly initialFilter={mixedRule} onClose={vi.fn()} onSaved={vi.fn()} />);
    await settle();
    await userEvent.type(screen.getByTestId('group-name-input'), 'Web servers');
    expect(screen.getByTestId('group-form-submit')).toBeDisabled();
    expect(screen.getByTestId('group-form-partner-refused')).toBeInTheDocument();

    const removeButtons = screen.getAllByTitle(i18n.t('common:filters.removeCondition'));
    expect(removeButtons).toHaveLength(2);
    await userEvent.click(removeButtons[1]!);

    expect(screen.queryByTestId('group-form-partner-refused')).not.toBeInTheDocument();
    expect(screen.getByTestId('group-form-submit')).toBeEnabled();
    expect(screen.getByTestId('group-form-submit').getAttribute('aria-describedby') ?? '').toBe('');
  });
});

describe('filterWindowShorterThanLag', () => {
  const at = (operator: string, value: unknown) => ({ operator: 'AND' as const, conditions: [{ field: 'lastSeenAt', operator, value }] }) as FilterConditionGroup;
  it.each([
    ['withinLast 14 minutes', at('withinLast', { amount: 14, unit: 'minutes' }), true],
    ['notWithinLast 1 minute', at('notWithinLast', { amount: 1, unit: 'minutes' }), true],
    ['withinLast 15 minutes', at('withinLast', { amount: 15, unit: 'minutes' }), false],
    ['withinLast 1 hour', at('withinLast', { amount: 1, unit: 'hours' }), false],
    ['nested withinLast 2 minutes', { operator: 'AND', conditions: [{ operator: 'OR', conditions: [{ field: 'lastSeenAt', operator: 'withinLast', value: { amount: 2, unit: 'minutes' } }] }] } as FilterConditionGroup, true],
    ['a non-time rule', at('equals', 'x'), false],
    ['no filter', null, false],
  ])('%s → %s', (_label, filter, expected) => {
    expect(filterWindowShorterThanLag(filter)).toBe(expected);
  });
});

describe('what was typed', () => {
  const question = () => screen.queryByTestId('settings-discard-dialog');
  const open = async (props: Partial<React.ComponentProps<typeof DeviceGroupFormDialog>> = {}) => {
    const onClose = vi.fn();
    const onSaved = vi.fn();
    const view = render(<DeviceGroupFormDialog open mode="create" onClose={onClose} onSaved={onSaved} {...props} />);
    await settle();
    return { onClose, onSaved, ...view };
  };
  const held = () => {
    const leave = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const stays = !confirmLeave();
    const asked = leave.mock.calls.length;
    leave.mockRestore();
    return { stays, asked };
  };

  it.each([
    ['a new group', {}],
    ['a new group from a filter', { initialFilter: webFilter }],
    ['a dynamic group', { mode: 'edit', group: { id: 'g1', orgId: 'org-1', name: 'Web', type: 'dynamic', filterConditions: webFilter } }],
    ['a static group', { mode: 'edit', group: { id: 'g1', orgId: 'org-1', name: 'Servers', type: 'static', deviceIds: ['gone'] } }],
  ] as const)('%s closes without a question while nothing is changed', async (_name, props) => {
    serve();
    const { onClose } = await open(props as never);
    await waitFor(() => expect(screen.getByTestId('group-form-submit')).toBeEnabled());
    expect(held()).toEqual({ stays: false, asked: 0 });
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(question()).toBeNull();
  });

  it.each(['Escape', 'Cancel', 'Close'])('asks once before %s drops it, and holds the page', async (way) => {
    serve();
    const { onClose } = await open();
    await userEvent.type(screen.getByTestId('group-description-input'), 'Every web server');
    expect(held()).toEqual({ stays: true, asked: 1 });
    if (way === 'Escape') await userEvent.keyboard('{Escape}');
    else await userEvent.click(screen.getByRole('button', { name: way }));
    expect(onClose).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId('settings-discard-confirm'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a changed rule asks too', async () => {
    serve();
    const { onClose } = await open({ initialFilter: webFilter });
    await userEvent.type(screen.getByTestId('value-text-input'), '-01');
    await userEvent.keyboard('{Escape}');
    expect(question()).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('a saved group is not asked about while the page reads its list again', async () => {
    serve();
    const { onSaved, onClose } = await open();
    await userEvent.type(screen.getByTestId('group-name-input'), 'Servers');
    await userEvent.click(screen.getByTestId('group-form-submit'));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(held().stays).toBe(false);
    await userEvent.keyboard('{Escape}');
    expect(question()).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps the text after a refusal, and asks', async () => {
    mockFetch.mockImplementation(async (_url, options) =>
      options?.method === 'POST' ? response({ error: 'Name is taken' }, 409) : response({ data: [], total: 0 }));
    const { onClose } = await open();
    await userEvent.type(screen.getByTestId('group-name-input'), 'Servers');
    await userEvent.click(screen.getByTestId('group-form-submit'));
    await screen.findByTestId('group-form-error');
    await userEvent.keyboard('{Escape}');
    expect(question()).toBeInTheDocument();
    expect(screen.getByTestId('group-name-input')).toHaveValue('Servers');
    expect(onClose).not.toHaveBeenCalled();
  });
});
