import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Mutable state the mocked hooks/store read from, so each test can vary the
// partner-scope / capability combination this page sees.
const state = vi.hoisted(() => ({
  canManagePartnerWide: undefined as boolean | undefined,
  isPartnerScope: true,
  defaultOwnerScope: 'organization' as 'organization' | 'partner',
  currentOrgId: 'org-1' as string | null,
  organizations: [] as Array<{ id: string; name: string }>,
  allOrgs: false,
  partnerId: 'partner-1',
  permissions: [] as { resource: string; action: string }[],
}));


vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: { user: { canManagePartnerWide?: boolean; permissions: typeof state.permissions } }) => unknown) =>
      selector({ user: { canManagePartnerWide: state.canManagePartnerWide, permissions: state.permissions } }),
    { getState: () => ({ tokens: null }) },
  ),
}));

vi.mock('../../hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ({
    isPartnerScope: state.isPartnerScope,
    defaultOwnerScope: state.defaultOwnerScope,
  }),
}));

vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (
    selector: (s: Record<string, unknown>) => unknown,
  ) => selector({
    currentOrgId: state.currentOrgId,
    organizations: state.organizations,
    allOrgs: state.allOrgs,
    organizationsLoaded: state.organizations.length > 0,
    error: null,
  }),
}));

vi.mock('../../lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'unresolved' }),
  getJwtClaims: () => ({ scope: 'partner', orgId: null, partnerId: state.partnerId }),
  loginPathWithNext: () => '/login',
}));

const showToast = vi.hoisted(() => vi.fn());
// runAction.ts imports the same resolved module, so this intercepts its toasts.
vi.mock('../shared/Toast', () => ({
  showToast: (...args: unknown[]) => showToast(...args),
}));

import { fetchWithAuth } from '../../stores/auth';
import CustomFieldsPage from './CustomFieldsPage';
import { leavingAsks } from '@/__tests__/leavingAsks';

const fetchMock = vi.mocked(fetchWithAuth);

const jsonResponse = (payload: unknown, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    statusText: 'OK',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const PARTNER_WIDE_FIELD = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', orgId: null, partnerId: 'partner-1',
  name: 'Asset Tag', fieldKey: 'asset_tag', type: 'text', options: null,
  required: false, defaultValue: null, deviceTypes: null, scriptWrite: false,
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
};

const tableRow = (id: string) => screen.findByTestId(`custom-fields-table-row-${id}`);
const openMenu = async (id: string) => fireEvent.click(within(await tableRow(id)).getByTestId(`custom-fields-menu-${id}`));

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  window.localStorage.clear();
  state.permissions = [{ resource: 'devices', action: 'write' }];
  state.canManagePartnerWide = undefined;
  state.isPartnerScope = true;
  state.defaultOwnerScope = 'organization';
  state.currentOrgId = 'org-1';
  state.organizations = [];
  state.allOrgs = false;
  state.partnerId = 'partner-1';
  fetchMock.mockImplementation(async (url: string, opts?: RequestInit) => {
    if (String(url) === '/custom-fields' && !opts?.method) {
      return jsonResponse({ data: [PARTNER_WIDE_FIELD], total: 1 });
    }
    return jsonResponse({ data: PARTNER_WIDE_FIELD }, 201);
  });
});

describe('CustomFieldsPage partner-wide gating (#2135 step 6)', () => {
  it('shows All organizations exactly once on a partner-wide row (column only, no name badge)', async () => {
    render(<CustomFieldsPage />);
    const row = await tableRow(PARTNER_WIDE_FIELD.id);
    expect(row.textContent!.match(/All organizations/g)).toHaveLength(1);
  });

  it('toasts success when a create succeeds', async () => {
    state.canManagePartnerWide = true;
    render(<CustomFieldsPage />);
    fireEvent.click(await screen.findByRole('button', { name: /add custom field/i }));
    fireEvent.change(await screen.findByPlaceholderText('e.g., Asset Tag'), {
      target: { value: 'Contract Tier' },
    });
    fireEvent.click(screen.getByRole('button', { name: /create field/i }));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })),
    );
  });

  it('asks nothing about a field that was just saved, while the list is read again', async () => {
    state.canManagePartnerWide = true;
    render(<CustomFieldsPage />);
    fireEvent.click(await screen.findByRole('button', { name: /add custom field/i }));
    fireEvent.change(await screen.findByPlaceholderText('e.g., Asset Tag'), { target: { value: 'Contract Tier' } });
    expect(leavingAsks()).toBe(true);
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url, opts) => (url === '/custom-fields' && !opts?.method ? new Promise(() => {}) : answer(url, opts)));
    fireEvent.click(screen.getByRole('button', { name: /create field/i }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    expect(leavingAsks()).toBe(false);
  });

  it('toasts success when a delete succeeds', async () => {
    state.canManagePartnerWide = true;
    render(<CustomFieldsPage />);
    await openMenu(PARTNER_WIDE_FIELD.id);
    fireEvent.click(await screen.findByTestId(`custom-fields-action-delete-${PARTNER_WIDE_FIELD.id}`));
    fireEvent.click(await screen.findByRole('button', { name: /delete field/i }));
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })),
    );
  });

  it('hides Edit and Delete on a partner-wide row from a user who cannot manage partner-wide state', async () => {
    state.canManagePartnerWide = false;
    render(<CustomFieldsPage />);
    expect(within(await tableRow(PARTNER_WIDE_FIELD.id)).queryAllByRole('button')).toEqual([]);
  });

  it('shows Edit and Delete on a partner-wide row to a user who can manage partner-wide state', async () => {
    state.canManagePartnerWide = true;
    render(<CustomFieldsPage />);
    expect(within(await tableRow(PARTNER_WIDE_FIELD.id)).getByRole('button', { name: /^Edit: / })).toBeInTheDocument();
    await openMenu(PARTNER_WIDE_FIELD.id);
    expect(await screen.findByTestId(`custom-fields-action-delete-${PARTNER_WIDE_FIELD.id}`)).toBeInTheDocument();
  });

  it('does not offer the partner-wide owner option to a user who cannot manage it', async () => {
    state.canManagePartnerWide = false;
    render(<CustomFieldsPage />);
    fireEvent.click(await screen.findByRole('button', { name: /add custom field/i }));
    expect(screen.queryByTestId('custom-field-owner-partner')).toBeNull();
    expect(screen.queryByTestId('custom-field-owner-org')).toBeNull();
  });

  it('offers both owner options to a partner-scope user who can manage partner-wide state', async () => {
    state.canManagePartnerWide = true;
    render(<CustomFieldsPage />);
    fireEvent.click(await screen.findByRole('button', { name: /add custom field/i }));
    expect(screen.getByTestId('custom-field-owner-partner')).toBeInTheDocument();
    expect(screen.getByTestId('custom-field-owner-org')).toBeInTheDocument();
  });

  it('treats an undefined canManagePartnerWide as capable (pre-field session)', async () => {
    state.canManagePartnerWide = undefined;
    render(<CustomFieldsPage />);
    fireEvent.click(await screen.findByRole('button', { name: /add custom field/i }));
    expect(screen.getByTestId('custom-field-owner-partner')).toBeInTheDocument();
  });

  // The actual live bug (#3257 Phase 0): a partner-scope tech with
  // orgAccess='selected' (canManagePartnerWide: false) got a 403 from the
  // plain create modal because it never sent an ownership key, defaulting
  // every create to partner-wide. The fix must send an explicit orgId for
  // these users, not fall back to sending nothing.
  it('sends an explicit orgId (not partner-wide) when a non-capable partner-scope user creates a field', async () => {
    state.canManagePartnerWide = false;
    state.currentOrgId = 'org-selected-1';
    render(<CustomFieldsPage />);

    fireEvent.click(await screen.findByRole('button', { name: /add custom field/i }));
    fireEvent.change(await screen.findByPlaceholderText('e.g., Asset Tag'), {
      target: { value: 'Contract Tier' },
    });

    const submit = screen.getByRole('button', { name: /create field/i });
    fireEvent.click(submit);

    await waitFor(() => {
      const createCall = fetchMock.mock.calls.find(
        ([url, opts]) => url === '/custom-fields' && (opts as RequestInit | undefined)?.method === 'POST',
      );
      expect(createCall).toBeTruthy();
      const body = JSON.parse(String((createCall![1] as RequestInit).body));
      expect(body.orgId).toBe('org-selected-1');
      expect(body.partnerId).toBeUndefined();
    });
  });

  it('sends an explicit partnerId (not orgId) when a capable partner-scope user submits with All organizations selected', async () => {
    state.canManagePartnerWide = true;
    state.defaultOwnerScope = 'partner';
    state.partnerId = 'partner-xyz';
    render(<CustomFieldsPage />);

    fireEvent.click(await screen.findByRole('button', { name: /add custom field/i }));
    // Default selection follows defaultOwnerScope ('partner' here); confirm
    // it's actually selected rather than relying on the default alone.
    fireEvent.click(screen.getByTestId('custom-field-owner-partner'));
    fireEvent.change(await screen.findByPlaceholderText('e.g., Asset Tag'), {
      target: { value: 'Contract Tier' },
    });
    fireEvent.click(screen.getByRole('button', { name: /create field/i }));

    await waitFor(() => {
      const createCall = fetchMock.mock.calls.find(
        ([url, opts]) => url === '/custom-fields' && (opts as RequestInit | undefined)?.method === 'POST',
      );
      expect(createCall).toBeTruthy();
      const body = JSON.parse(String((createCall![1] as RequestInit).body));
      expect(body.partnerId).toBe('partner-xyz');
      expect(body.orgId).toBeUndefined();
    });
  });

  it('sends an explicit orgId (not partnerId) when a capable partner-scope user submits with the default org-owned option', async () => {
    state.canManagePartnerWide = true;
    state.defaultOwnerScope = 'organization';
    state.currentOrgId = 'org-9';
    render(<CustomFieldsPage />);

    fireEvent.click(await screen.findByRole('button', { name: /add custom field/i }));
    fireEvent.change(await screen.findByPlaceholderText('e.g., Asset Tag'), {
      target: { value: 'Contract Tier' },
    });
    fireEvent.click(screen.getByRole('button', { name: /create field/i }));

    await waitFor(() => {
      const createCall = fetchMock.mock.calls.find(
        ([url, opts]) => url === '/custom-fields' && (opts as RequestInit | undefined)?.method === 'POST',
      );
      expect(createCall).toBeTruthy();
      const body = JSON.parse(String((createCall![1] as RequestInit).body));
      expect(body.orgId).toBe('org-9');
      expect(body.partnerId).toBeUndefined();
    });
  });

  it('sends neither ownership key for an org-scope user (the route derives orgId from auth context)', async () => {
    state.isPartnerScope = false;
    render(<CustomFieldsPage />);

    fireEvent.click(await screen.findByRole('button', { name: /add custom field/i }));
    fireEvent.change(await screen.findByPlaceholderText('e.g., Asset Tag'), {
      target: { value: 'Contract Tier' },
    });
    fireEvent.click(screen.getByRole('button', { name: /create field/i }));

    await waitFor(() => {
      const createCall = fetchMock.mock.calls.find(
        ([url, opts]) => url === '/custom-fields' && (opts as RequestInit | undefined)?.method === 'POST',
      );
      expect(createCall).toBeTruthy();
      const body = JSON.parse(String((createCall![1] as RequestInit).body));
      expect(body.orgId).toBeUndefined();
      expect(body.partnerId).toBeUndefined();
    });
  });

  // Without an organization the route would create the field for all of them.
  it('does not send a create for one organization while no organization is known', async () => {
    state.canManagePartnerWide = false;
    state.currentOrgId = null;
    render(<CustomFieldsPage />);

    fireEvent.click(await screen.findByRole('button', { name: /add custom field/i }));
    fireEvent.change(await screen.findByPlaceholderText('e.g., Asset Tag'), {
      target: { value: 'Contract Tier' },
    });
    fireEvent.click(screen.getByRole('button', { name: /create field/i }));

    // There is no picker here, so the message must not ask to choose.
    expect(await screen.findByText(/The organization could not be determined/)).toBeInTheDocument();
    expect(screen.queryByTestId('custom-field-owner-org-select')).toBeNull();
    expect(fetchMock.mock.calls.some(([, opts]) => (opts as RequestInit | undefined)?.method === 'POST')).toBe(false);
  });

  it('with all organizations in view, asks which organization and creates the field for that one', async () => {
    state.canManagePartnerWide = true;
    state.defaultOwnerScope = 'partner';
    state.currentOrgId = null;
    state.allOrgs = true;
    state.organizations = [{ id: 'org-2', name: 'Globex' }, { id: 'org-1', name: 'Acme' }];
    render(<CustomFieldsPage />);

    fireEvent.click(await screen.findByRole('button', { name: /add custom field/i }));
    expect(screen.queryByTestId('custom-field-owner-org-select')).toBeNull();
    fireEvent.click(screen.getByTestId('custom-field-owner-org'));
    fireEvent.change(screen.getByPlaceholderText('e.g., Asset Tag'), { target: { value: 'Contract Tier' } });
    fireEvent.click(screen.getByRole('button', { name: /create field/i }));
    expect(await screen.findByText('Choose the organization this field is for.')).toBeInTheDocument();
    const posts = () => fetchMock.mock.calls.filter(([, opts]) => (opts as RequestInit | undefined)?.method === 'POST');
    expect(posts()).toHaveLength(0);

    fireEvent.change(screen.getByTestId('custom-field-owner-org-select'), { target: { value: 'org-2' } });
    fireEvent.click(screen.getByRole('button', { name: /create field/i }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    const body = JSON.parse(String((posts()[0]![1] as RequestInit).body));
    expect(body).toMatchObject({ ownerScope: 'organization', orgId: 'org-2' });
    expect(body).not.toHaveProperty('partnerId');
  });
});

describe('CustomFieldsPage dropdown choices — legacy string[] shape (#3257 Phase 0)', () => {
  // Rows created before the shared {label,value} shape existed may still
  // store choices as a bare string[] — the route's customFieldChoiceSchema
  // union still accepts it for exactly this reason. Opening such a row for
  // edit without normalizing left every choice input blank, and the raw
  // length-only guard at submit didn't catch it, so saving silently wiped
  // the dropdown's choices.
  const LEGACY_DROPDOWN_FIELD = {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', orgId: 'org-1', partnerId: null,
    name: 'Region', fieldKey: 'region', type: 'dropdown',
    options: { choices: ['East', 'West'] },
    required: false, defaultValue: null, deviceTypes: null, scriptWrite: false,
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  };

  beforeEach(() => {
    fetchMock.mockImplementation(async (url: string, opts?: RequestInit) => {
      if (String(url) === '/custom-fields' && !opts?.method) {
        return jsonResponse({ data: [LEGACY_DROPDOWN_FIELD], total: 1 });
      }
      return jsonResponse({ data: LEGACY_DROPDOWN_FIELD }, 200);
    });
  });

  it('populates choice label/value from legacy string entries when editing', async () => {
    render(<CustomFieldsPage />);
    fireEvent.click(within(await tableRow(LEGACY_DROPDOWN_FIELD.id)).getByRole('button', { name: /^Edit: / }));

    const labelInputs = await screen.findAllByPlaceholderText('Label');
    const valueInputs = screen.getAllByPlaceholderText('Value');
    expect(labelInputs.map((i) => (i as HTMLInputElement).value)).toEqual(['East', 'West']);
    expect(valueInputs.map((i) => (i as HTMLInputElement).value)).toEqual(['East', 'West']);
  });

  it('does not wipe legacy choices on save when they are untouched', async () => {
    render(<CustomFieldsPage />);
    fireEvent.click(within(await tableRow(LEGACY_DROPDOWN_FIELD.id)).getByRole('button', { name: /^Edit: / }));
    await screen.findAllByPlaceholderText('Label');
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));

    await waitFor(() => {
      const patchCall = fetchMock.mock.calls.find(
        ([url, opts]) => String(url).startsWith('/custom-fields/') && (opts as RequestInit | undefined)?.method === 'PATCH',
      );
      expect(patchCall).toBeTruthy();
      const body = JSON.parse(String((patchCall![1] as RequestInit).body));
      expect(body.options.choices).toEqual([
        { label: 'East', value: 'East' },
        { label: 'West', value: 'West' },
      ]);
    });
  });
});

describe('CustomFieldsPage organization column (#7122)', () => {
  const ORG_FIELD = { ...PARTNER_WIDE_FIELD, id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', orgId: 'org-2', partnerId: null, name: 'Contract Tier', fieldKey: 'contract_tier' };

  it('shows the owning organization name for org-owned fields and All organizations for partner-wide ones', async () => {
    state.organizations = [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Globex' }];
    fetchMock.mockImplementation(async () => jsonResponse({ data: [PARTNER_WIDE_FIELD, ORG_FIELD], total: 2 }));
    render(<CustomFieldsPage />);
    expect(await tableRow(PARTNER_WIDE_FIELD.id)).toHaveTextContent('All organizations');
    expect(within(await tableRow(ORG_FIELD.id)).getByText('Globex')).toBeInTheDocument();
    expect(within(await tableRow(ORG_FIELD.id)).queryByRole('link')).toBeNull();
  });

  it('leads from the name to the organization for someone who may open it', async () => {
    state.permissions = [{ resource: 'organizations', action: 'read' }];
    state.organizations = [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Globex' }];
    fetchMock.mockImplementation(async () => jsonResponse({ data: [ORG_FIELD], total: 1 }));
    render(<CustomFieldsPage />);
    expect(within(await tableRow(ORG_FIELD.id)).getByRole('link', { name: 'Globex' })).toHaveAttribute('href', '/organizations/org-2');
  });
});

describe('CustomFieldsPage limits that contradict each other', () => {
  it('says so and sends nothing', async () => {
    state.isPartnerScope = false;
    render(<CustomFieldsPage />);
    fireEvent.click(await screen.findByRole('button', { name: /add custom field/i }));
    fireEvent.change(await screen.findByPlaceholderText('e.g., Asset Tag'), { target: { value: 'Rack units' } });
    fireEvent.click(screen.getByRole('button', { name: /^Number/ }));
    fireEvent.change(screen.getByLabelText(/^Minimum Value/), { target: { value: '9' } });
    fireEvent.change(screen.getByLabelText(/^Maximum Value/), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: /create field/i }));
    expect(await screen.findByText('The minimum cannot be larger than the maximum.')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, opts]) => (opts as RequestInit | undefined)?.method === 'POST')).toBe(false);
  });
});
