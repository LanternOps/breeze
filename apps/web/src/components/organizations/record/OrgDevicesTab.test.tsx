import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import OrgDevicesTab from './OrgDevicesTab';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { useCustomFieldDefinitionsStore } from '@/stores/customFieldDefinitions';
import { navigateTo } from '@/lib/navigation';
import { FILTER_FIELDS } from '@/components/filters/filterFields';
import { EMPTY_LIST_HASH_STATE, writeListHash } from '@/components/shared/list/useListHashState';
import {
  LINKED_PROFILE_COLLAPSE_STORAGE_KEY,
  readLinkedProfileCollapsePreference,
  writeLinkedProfileCollapsePreference,
} from '@/lib/appearance';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const applyOrgSwitchMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/orgSwitch', () => ({ applyOrgSwitch: applyOrgSwitchMock }));

const granted = vi.hoisted(() => new Set<string>(['organizations:write']));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => granted.has('*:*') || granted.has(`${r}:${a}`) }),
}));

const listFetch = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: listFetch,
}));

const RECORD_ORG = 'org-record-1';
const OTHER_ORG = 'org-other-2';

function jsonResponse(payload: unknown, ok = true, status = ok ? 200 : 500): Response {
  return { ok, status, statusText: ok ? 'OK' : 'ERROR', json: vi.fn().mockResolvedValue(payload) } as unknown as Response;
}

// The tab is the shared device list for everyone since #13852 W3a4 (no preview check).
describe('OrgDevicesTab', () => {
  const summaryRow = (over: Record<string, unknown> = {}) => ({
    rowId: 'agent:00000000-0000-4000-8000-000000000001',
    id: '00000000-0000-4000-8000-000000000001',
    class: 'agent',
    orgId: RECORD_ORG,
    orgName: 'Acme',
    siteId: 'site-1',
    siteName: 'HQ',
    hostname: 'acme-laptop-01',
    displayName: null,
    status: 'online',
    os: 'windows',
    tags: [],
    ...over,
  });

  function serveQuery(rows: unknown[]) {
    const queries: Array<Record<string, any>> = [];
    listFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/devices/query') {
        const query = JSON.parse(String(init?.body));
        queries.push(query);
        return jsonResponse({
          data: rows,
          pagination: { page: 1, pageSize: query.pageSize, total: rows.length },
          appliedSort: null,
          evaluatedAt: new Date(0).toISOString(),
        });
      }
      return jsonResponse({ error: 'not found' }, false, 404);
    });
    return queries;
  }

  beforeEach(() => {
    window.localStorage.clear();
    applyOrgSwitchMock.mockReset();
    vi.mocked(navigateTo).mockReset();
    granted.clear();
    granted.add('organizations:write');
    listFetch.mockReset();
    window.history.replaceState(null, '', '/');
    useAuthStore.setState({
      user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
    } as never);
    useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizationsLoaded: true, organizations: [] } as never);
  });

  it('mounts the shared list for everyone, pinned to the record org, and makes no old-list reads', async () => {
    const queries = serveQuery([summaryRow()]);
    render(<OrgDevicesTab orgId={RECORD_ORG} orgName="Acme" />);
    expect(await screen.findByTestId('org-devices-list-v2')).toBeInTheDocument();
    expect((await screen.findAllByText('acme-laptop-01')).length).toBeGreaterThan(0);
    expect(queries[0]).toMatchObject({ scope: { orgIds: [RECORD_ORG] } });
    // The list's own read, never the old tab's whole-org GET /devices.
    expect(listFetch.mock.calls.some(([url]) => String(url).startsWith('/devices?'))).toBe(false);
  });

  it('keeps the Organization column off while the switcher is on All organizations, and draws the tab defaults', async () => {
    serveQuery([summaryRow()]);
    render(<OrgDevicesTab orgId={RECORD_ORG} orgName="Acme" />);
    await screen.findAllByText('acme-laptop-01');
    expect(screen.queryByTestId('org-devices-list-v2-table-sort-organization')).toBeNull();
    expect(screen.getByTestId('org-devices-list-v2-table-sort-os')).toBeInTheDocument();
    expect(screen.queryByTestId('org-devices-list-v2-table-sort-role')).toBeNull();
  });

  it('stays pinned to the record org while the switcher points at another org', async () => {
    useOrgStore.setState({ currentOrgId: OTHER_ORG, allOrgs: false } as never);
    const queries = serveQuery([summaryRow()]);
    render(<OrgDevicesTab orgId={RECORD_ORG} orgName="Acme" />);
    await screen.findAllByText('acme-laptop-01');
    expect(queries.length).toBeGreaterThan(0);
    for (const query of queries) expect(query.scope).toEqual({ orgIds: [RECORD_ORG] });
    expect(screen.queryByTestId('org-devices-list-v2-table-sort-organization')).toBeNull();
  });

  it('reads the filter options (custom fields, device groups, saved filters) for the record org, not the switcher org (#14214)', async () => {
    useOrgStore.setState({ currentOrgId: OTHER_ORG, allOrgs: false } as never);
    useCustomFieldDefinitionsStore.setState({ definitions: [], status: 'idle', byOrg: {} } as never);
    serveQuery([summaryRow()]);
    render(<OrgDevicesTab orgId={RECORD_ORG} orgName="Acme" />);
    await screen.findAllByText('acme-laptop-01');
    const optionPaths = ['/custom-fields', '/device-groups?ownerScope=all', '/filters'];
    const optionCalls = () => listFetch.mock.calls.filter(([url]) => optionPaths.includes(String(url)));
    await waitFor(() => {
      for (const path of optionPaths) expect(optionCalls().map(([url]) => url)).toContain(path);
    });
    // fetchWithAuth's `orgIdOverride` names the org the read runs in; without it
    // the read would run in the switcher's org.
    for (const [url, init] of optionCalls()) {
      expect((init as { orgIdOverride?: string } | undefined)?.orgIdOverride, String(url)).toBe(RECORD_ORG);
    }
  });

  it('keeps the list settings under org.devices', async () => {
    serveQuery([summaryRow()]);
    render(<OrgDevicesTab orgId={RECORD_ORG} orgName="Acme" />);
    await screen.findAllByText('acme-laptop-01');
    fireEvent.click(screen.getByTestId('org-devices-list-v2-columns-trigger'));
    fireEvent.click(within(screen.getByTestId('org-devices-list-v2-columns-option-role')).getByRole('checkbox'));
    await waitFor(() => expect(window.localStorage.getItem('breeze.list.u1.org.devices')).not.toBeNull());
  });

  it('shows the none-enrolled copy and Add device button when the org has no devices', async () => {
    serveQuery([]);
    render(<OrgDevicesTab orgId={RECORD_ORG} orgName="Acme" />);
    expect(await screen.findByTestId('org-devices-add')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('org-devices-add'));
    expect(applyOrgSwitchMock).toHaveBeenCalledWith(RECORD_ORG, 'Switched to Acme', '/devices#add-device');
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('just navigates (no switch, no "Switched to" toast) when the workspace already is this org', async () => {
    useOrgStore.setState({ currentOrgId: RECORD_ORG, allOrgs: false } as never);
    serveQuery([]);
    render(<OrgDevicesTab orgId={RECORD_ORG} orgName="Acme" />);
    fireEvent.click(await screen.findByTestId('org-devices-add'));
    expect(navigateTo).toHaveBeenCalledWith('/devices#add-device');
    expect(applyOrgSwitchMock).not.toHaveBeenCalled();
  });

  describe('device actions (#14310)', () => {
    const ROW_ID = 'agent:00000000-0000-4000-8000-000000000001';
    const optionReads = () =>
      listFetch.mock.calls.map(([url, init]) => ({ url: String(url), org: (init as { orgIdOverride?: string } | undefined)?.orgIdOverride }));

    beforeEach(() => {
      granted.add('*:*');
      useOrgStore.setState({ currentOrgId: OTHER_ORG, allOrgs: false } as never);
    });

    it('offers the Devices page bulk actions for ticked rows', async () => {
      serveQuery([summaryRow()]);
      render(<OrgDevicesTab orgId={RECORD_ORG} orgName="Acme" />);
      fireEvent.click(await screen.findByTestId(`org-devices-list-v2-table-select-${ROW_ID}`));
      const bar = await screen.findByTestId('org-devices-list-v2-bulk');
      for (const id of ['run-script', 'add-to-group', 'move-site']) {
        expect(within(bar).getByTestId(`org-devices-list-v2-bulk-action-${id}`), id).toBeInTheDocument();
      }
    });

    it("reads the record organization's sites and device groups for the filter value pickers", async () => {
      serveQuery([summaryRow()]);
      render(<OrgDevicesTab orgId={RECORD_ORG} orgName="Acme" />);
      await screen.findAllByText('acme-laptop-01');
      await waitFor(() => {
        // ownerScope=all on the support fetch so partner-wide groups can be named (#14022).
        expect(optionReads()).toContainEqual({ url: '/device-groups?ownerScope=all', org: RECORD_ORG });
        expect(optionReads().some(({ url, org }) => url.startsWith('/orgs/sites?') && org === RECORD_ORG)).toBe(true);
      });
    });

    it("lists the record organization's groups in the Device Group value picker", async () => {
      serveQuery([summaryRow()]);
      const base = listFetch.getMockImplementation()!;
      listFetch.mockImplementation(async (url: string, init?: RequestInit & { orgIdOverride?: string }) => {
        if (url !== '/device-groups?ownerScope=all') return base(url, init);
        return jsonResponse({
          data: init?.orgIdOverride === RECORD_ORG
            ? [{ id: 'g-record', name: 'Record Group', orgId: RECORD_ORG, type: 'static', deviceCount: 1 }]
            : [{ id: 'g-other', name: 'Other Group', orgId: OTHER_ORG, type: 'static', deviceCount: 1 }],
        });
      });
      window.history.replaceState(null, '', `/${writeListHash(
        '',
        {
          ...EMPTY_LIST_HASH_STATE,
          filter: { operator: 'AND', conditions: [{ field: 'groupId', operator: 'in', value: ['g-record'] }] },
        },
        { hashPrefix: 'devices' },
      )}`);
      render(<OrgDevicesTab orgId={RECORD_ORG} orgName="Acme" />);
      const chips = await screen.findByTestId('active-filter-chips');
      fireEvent.click(within(chips).getAllByRole('button')[0]!);
      expect(await screen.findByTestId(/-option-g-record$/)).toHaveTextContent('Record Group');
      expect(screen.queryByTestId(/-option-g-other$/)).toBeNull();
    });

    it.each([
      ['another organization', { currentOrgId: OTHER_ORG, allOrgs: false }],
      ['All organizations', { currentOrgId: null, allOrgs: true }],
    ])("saves the filter as a group in the record organization, with its rule fields, while the switcher is on %s", async (_name, switcher) => {
      useOrgStore.setState({
        ...switcher,
        organizationsLoaded: true,
        organizations: [{ id: OTHER_ORG, partnerId: 'p1', name: 'Other' }, { id: RECORD_ORG, partnerId: 'p1', name: 'Acme' }],
      } as never);
      const definition = (orgId: string, name: string) => ({ id: `f-${orgId}`, orgId, partnerId: null, name, fieldKey: name.toLowerCase(), type: 'text', options: null, required: false, defaultValue: null, deviceTypes: null });
      useCustomFieldDefinitionsStore.setState({ definitions: [], status: 'idle', byOrg: {} } as never);
      serveQuery([summaryRow()]);
      const base = listFetch.getMockImplementation()!;
      listFetch.mockImplementation(async (url: string, init?: RequestInit & { orgIdOverride?: string }) => {
        if (url === '/device-groups' && init?.method === 'POST') return jsonResponse({ data: { id: 'g-new', name: 'Windows', type: 'dynamic', orgId: RECORD_ORG } }, true, 201);
        // Each read answers its own field, so the form shows which read it used.
        // (The API answers every accessible organization's fields to both, #14348.)
        if (url === '/custom-fields') {
          return jsonResponse({ data: [init?.orgIdOverride === RECORD_ORG ? definition(RECORD_ORG, 'RecordField') : definition(OTHER_ORG, 'SwitcherField')] });
        }
        return base(url, init);
      });
      window.history.replaceState(null, '', `/${writeListHash(
        '',
        { ...EMPTY_LIST_HASH_STATE, filter: { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] } },
        { hashPrefix: 'devices' },
      )}`);
      render(<OrgDevicesTab orgId={RECORD_ORG} orgName="Acme" />);
      await screen.findAllByText('acme-laptop-01');
      fireEvent.click(screen.getByTestId('device-group-menu-button'));
      fireEvent.click(await screen.findByTestId('device-group-menu-save-as-group'));
      const dialog = await screen.findByTestId('device-group-form-dialog');

      expect(within(dialog).queryByTestId('group-form-owner-org')).toBeNull();
      // The rule builder's field picker.
      fireEvent.click(within(dialog).getByRole('button', { name: FILTER_FIELDS.find((f) => f.key === 'osType')!.label }));
      expect(await within(dialog).findByRole('button', { name: 'RecordField' })).toBeInTheDocument();

      fireEvent.change(within(dialog).getByTestId('group-name-input'), { target: { value: 'Windows' } });
      fireEvent.click(within(dialog).getByTestId('group-form-submit'));
      await waitFor(() => {
        const post = listFetch.mock.calls.find(([url, init]) => url === '/device-groups' && (init as RequestInit | undefined)?.method === 'POST');
        expect(post).toBeDefined();
        expect(JSON.parse(String((post![1] as RequestInit).body))).toMatchObject({ name: 'Windows', orgId: RECORD_ORG });
      });
    });

    it("runs a script from the record organization's script library", async () => {
      serveQuery([summaryRow()]);
      render(<OrgDevicesTab orgId={RECORD_ORG} orgName="Acme" />);
      fireEvent.click(await screen.findByTestId(`org-devices-list-v2-table-select-${ROW_ID}`));
      fireEvent.click(await screen.findByTestId('org-devices-list-v2-bulk-action-run-script'));
      await waitFor(() =>
        expect(optionReads().some(({ url }) => url.startsWith('/scripts?') && url.includes(`orgId=${RECORD_ORG}`))).toBe(true),
      );
    });

    it('leaves out Deploy software while the switcher points at another organization', async () => {
      serveQuery([summaryRow()]);
      render(<OrgDevicesTab orgId={RECORD_ORG} orgName="Acme" />);
      fireEvent.click(await screen.findByTestId(`org-devices-list-v2-table-select-${ROW_ID}`));
      await screen.findByTestId('org-devices-list-v2-bulk-action-run-script');
      fireEvent.click(screen.getByTestId('org-devices-list-v2-bulk-more'));
      expect(screen.queryByTestId('org-devices-list-v2-bulk-action-deploy-software')).toBeNull();
    });

    it('keeps Deploy software while the switcher is on All organizations', async () => {
      useOrgStore.setState({ currentOrgId: null, allOrgs: true } as never);
      serveQuery([summaryRow()]);
      render(<OrgDevicesTab orgId={RECORD_ORG} orgName="Acme" />);
      fireEvent.click(await screen.findByTestId(`org-devices-list-v2-table-select-${ROW_ID}`));
      await screen.findByTestId('org-devices-list-v2-bulk-action-run-script');
      fireEvent.click(screen.getByTestId('org-devices-list-v2-bulk-more'));
      expect(await screen.findByTestId('org-devices-list-v2-bulk-action-deploy-software')).toBeInTheDocument();
    });
  });

  // The tab folds multi-boot profiles by "Collapse linked inactive profiles", so
  // it offers the setting in the same "More actions" menu as the Devices page (#14506).
  describe('"Collapse linked inactive profiles" (#14506)', () => {
    const ACTIVE = '00000000-0000-4000-8000-000000000001';
    const INACTIVE = '00000000-0000-4000-8000-000000000002';
    const profiles = () => [
      summaryRow({ rowId: `agent:${ACTIVE}`, id: ACTIVE, hostname: 'mb-active', status: 'online', linkGroupId: 'mb-group-1' }),
      summaryRow({ rowId: `agent:${INACTIVE}`, id: INACTIVE, hostname: 'mb-inactive', status: 'offline', linkGroupId: 'mb-group-1' }),
    ];
    const inactiveRow = () => screen.queryByTestId(`org-devices-list-v2-table-row-agent:${INACTIVE}`);

    it('offers the setting in the tab\'s More actions menu; choosing it stores the setting and the list unfolds and folds again', async () => {
      writeLinkedProfileCollapsePreference('on');
      serveQuery(profiles());
      render(<OrgDevicesTab orgId={RECORD_ORG} orgName="Acme" />);
      expect(await screen.findByTestId(`org-devices-list-v2-table-row-agent:${ACTIVE}`)).toBeInTheDocument();
      expect(inactiveRow()).toBeNull();

      fireEvent.click(screen.getByTestId('devices-page-more'));
      const item = await screen.findByTestId('devices-page-collapse-linked');
      expect(item).toHaveAttribute('role', 'menuitemcheckbox');
      expect(item).toHaveTextContent('Collapse linked inactive profiles');
      expect(item).toHaveAttribute('aria-checked', 'true');
      fireEvent.click(item);
      expect(readLinkedProfileCollapsePreference()).toBe('off');
      expect(window.localStorage.getItem(LINKED_PROFILE_COLLAPSE_STORAGE_KEY)).toBe('off');
      expect(await screen.findByTestId(`org-devices-list-v2-table-row-agent:${INACTIVE}`)).toBeInTheDocument();

      fireEvent.click(screen.getByTestId('devices-page-more'));
      const again = await screen.findByTestId('devices-page-collapse-linked');
      expect(again).toHaveAttribute('aria-checked', 'false');
      fireEvent.click(again);
      expect(readLinkedProfileCollapsePreference()).toBe('on');
      await waitFor(() => expect(inactiveRow()).toBeNull());
    });
  });

  it('withholds "Add device" from a role that cannot mint an enrolment key', async () => {
    granted.clear();
    serveQuery([]);
    render(<OrgDevicesTab orgId={RECORD_ORG} orgName="Acme" />);
    expect(await screen.findByTestId('org-devices-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('org-devices-add')).toBeNull();
  });
});
