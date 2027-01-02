import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';

// The list of software policies: all of them, searched, filtered and sorted;
// what a person may do with one; and the windows of a policy.

const ACME = '11111111-1111-4111-8111-111111111111';
const GLOBEX = '22222222-2222-4222-8222-222222222222';
const h = vi.hoisted(() => ({
  user: { permissions: [] as { resource: string; action: string }[] },
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (sel?: (s: typeof h) => unknown) => (sel ? sel(h) : h),
}));
vi.mock('@/lib/authScope', async () => ({
  ...(await vi.importActual<typeof import('@/lib/authScope')>('@/lib/authScope')),
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', partnerId: 'p-1', orgId: null } }),
}));
vi.mock('../../stores/orgStore', () => {
  const state = {
    currentOrgId: null, allOrgs: true,
    organizations: [
      { id: '11111111-1111-4111-8111-111111111111', name: 'Acme' },
      { id: '22222222-2222-4222-8222-222222222222', name: 'Globex' },
    ],
  };
  return { useOrgStore: (sel?: (s: typeof state) => unknown) => (sel ? sel(state) : state) };
});
const showToast = vi.fn();
vi.mock('@/hooks/useOpensRecords', () => ({ useOpensRecords: () => ({ org: true, site: true }) }));
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

import ComplianceDashboard from './ComplianceDashboard';
import { findPolicy, inlineAction, openPolicyMenu, policyTable, pressPolicyAction, queryPolicy } from './policyListTestkit';
import { encodeListFilter } from '../shared/list/useListHashState';
import { fetchWithAuth } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;
const policy = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id, name, mode: 'blocklist', isActive: true, enforceMode: false, orgId: ACME, managedByLinkId: null,
  rules: { software: [{ name: 'Tool' }] }, updatedAt: '2026-10-01T00:00:00Z', ...over,
});

let stored: ReturnType<typeof policy>[];
let catalog: { id: string; name: string }[];
let coverage: () => Response;
let coverageRows: unknown[];
let write: (url: string, init: RequestInit) => Response | Promise<Response>;

beforeEach(() => {
  fetchMock.mockReset();
  showToast.mockReset();
  h.user.permissions = [{ resource: 'devices', action: '*' }];
  window.history.replaceState(null, '', '/software-policies');
  stored = [
    policy('pol-1', 'No Games', { enforceMode: true }),
    policy('pol-2', 'Office Tools', { mode: 'allowlist', orgId: GLOBEX }),
    policy('pol-3', 'Watch Only', { mode: 'audit', orgId: null, partnerId: 'p-1' }),
    policy('pol-4', 'Default Blocklist'),
  ];
  catalog = [];
  coverageRows = [];
  coverage = () => json({ data: { assignedDeviceCount: 7, appliesToDeviceCount: 7, overriddenBy: [] } });
  write = () => json({ success: true });
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method) return write(url, init);
    const query = new URLSearchParams(url.split('?')[1]);
    if (url.startsWith('/software-policies/compliance/overview')) return json({ total: 0, compliant: 0, violations: 0, unknown: 0 });
    if (url.startsWith('/software-policies/violations')) return json({ data: [] });
    if (url.endsWith('/coverage')) return coverage();
    if (url.startsWith('/software-policies?')) {
      const rows = stored.filter((p) => String(p.isActive) === query.get('isActive'));
      const offset = Number(query.get('offset') ?? 0);
      return json({ data: rows.slice(offset, offset + Math.min(Number(query.get('limit')), 200)), pagination: { total: rows.length } });
    }
    const one = /^\/software-policies\/([\w-]+)$/.exec(url);
    if (one) return json({ data: stored.find((p) => p.id === one[1]) });
    if (url.startsWith('/software/catalog?')) {
      const limit = Math.min(Number(query.get('limit') ?? 50), 100);
      const start = (Number(query.get('page') ?? 1) - 1) * limit;
      return json({ data: catalog.slice(start, start + limit), pagination: { page: Number(query.get('page') ?? 1), limit, total: catalog.length } });
    }
    if (url.startsWith('/edr/security-agents/coverage')) {
      return json({
        summary: [{ vendor: 'huntress', total: 1, counts: { covered: 0, gap: 1, vendor_only: 0, vendor_offline: 0, mismatched_org: 0, not_applicable: 0, pending: 0 } }],
        data: coverageRows, pagination: { limit: 200, offset: 0, total: coverageRows.length },
      });
    }
    return json({ data: [] });
  });
});
afterEach(async () => {
  window.history.replaceState(null, '', '/');
  await act(async () => { await i18n.changeLanguage('en'); });
});

const names = () => policyTable().getAllByTestId(/^software-policy-open-/).map((button) => button.textContent);
const search = (text: string) => fireEvent.change(screen.getByTestId('software-policies-filter-search'), { target: { value: text } });
const german = async () => { await loadLocale('de-DE'); await i18n.changeLanguage('de-DE'); };
/** A window takes the focus a frame after it opens; Escape works from there. */
const focusInDialog = async () => {
  const dialog = await screen.findByRole('dialog');
  await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement));
};
const escape = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

describe('the list of software policies', () => {
  it('finds the oldest of 450 policies, and a page of it shows 50', async () => {
    stored = Array.from({ length: 450 }, (_, i) => policy(`pol-${i}`, `Policy ${i}`));
    render(<ComplianceDashboard />);
    await findPolicy('Policy 0');
    expect(screen.getByTestId('software-policy-count')).toHaveTextContent('450');
    expect(screen.queryByTestId('software-policy-rows-note')).toBeNull();
    expect(names()).toHaveLength(50);
    search('Policy 449');
    await waitFor(() => expect(names()).toEqual(['Policy 449']));
  });

  it('searches name, mode and organization', async () => {
    render(<ComplianceDashboard />);
    await findPolicy('No Games');
    search('globex');
    await waitFor(() => expect(names()).toEqual(['Office Tools']));
    search('audit only');
    await waitFor(() => expect(names()).toEqual(['Watch Only']));
    search('nothing like it');
    expect(await screen.findByTestId('software-policies-state-no-match')).toBeInTheDocument();
  });

  it.each([
    [{ field: 'mode', operator: 'in', value: ['allowlist', 'audit'] }, ['Office Tools', 'Watch Only']],
    [{ field: 'owner', operator: 'equals', value: GLOBEX }, ['Office Tools']],
    [{ field: 'owner', operator: 'notIn', value: [GLOBEX, 'partner'] }, ['No Games', 'Default Blocklist']],
    [{ field: 'enforce', operator: 'equals', value: true }, ['No Games']],
  ])('lists what the filter %j of a link names', async (condition, expected) => {
    const filters = encodeListFilter({ operator: 'AND', conditions: [condition] } as never);
    window.history.replaceState(null, '', `/software-policies#${new URLSearchParams({ filters: filters! })}`);
    render(<ComplianceDashboard />);
    await waitFor(() => expect(names()).toEqual(expected));
  });

  it('shows no rows for a filter it does not know', async () => {
    const filters = encodeListFilter({ operator: 'AND', conditions: [{ field: 'colour', operator: 'equals', value: 'red' }] } as never);
    window.history.replaceState(null, '', `/software-policies#${new URLSearchParams({ filters: filters! })}`);
    render(<ComplianceDashboard />);
    await screen.findByTestId('policy-definitions');
    await waitFor(() => expect(screen.getByTestId('software-policies-filter-search')).toBeInTheDocument());
    expect(queryPolicy('No Games')).toBeNull();
  });

  it('sorts by name', async () => {
    render(<ComplianceDashboard />);
    await findPolicy('No Games');
    fireEvent.click(screen.getByTestId('software-policies-table-sort-name'));
    await waitFor(() => expect(names()).toEqual(['Default Blocklist', 'No Games', 'Office Tools', 'Watch Only']));
  });

  it('gives a default list and the modes the name of the language, and finds a default list under both names', async () => {
    await german();
    render(<ComplianceDashboard />);
    const row = (await findPolicy('Standard-Sperrliste')).closest('tr')!;
    expect(within(row).getByText('Sperrliste')).toBeInTheDocument();
    expect(queryPolicy('Default Blocklist')).toBeNull();
    search('Default Blocklist');
    await waitFor(() => expect(names()).toEqual(['Standard-Sperrliste']));
    search('Standard-Sperr');
    await waitFor(() => expect(names()).toEqual(['Standard-Sperrliste']));
    pressPolicyAction('deactivate', 'pol-4');
    expect(await screen.findByRole('dialog')).toHaveTextContent('Standard-Sperrliste');
  });

  it('opens the policy when its name is pressed', async () => {
    render(<ComplianceDashboard />);
    fireEvent.click(await findPolicy('Office Tools'));
    expect(await screen.findByText('Edit Software Policy')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Office Tools')).toBeEnabled();
  });

  it('shows a policy that a configuration policy manages, without a way to change it', async () => {
    stored = [policy('pol-5', 'Generated', { managedByLinkId: 'link-1' })];
    render(<ComplianceDashboard />);
    fireEvent.click(await findPolicy('Generated'));
    expect(await screen.findByTestId('software-policy-read-only')).toHaveTextContent('Change it in Configuration Policies.');
    expect(screen.getByDisplayValue('Generated')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Update Policy' })).toBeNull();
  });

  it('offers a person who may only read devices nothing that the server refuses', async () => {
    h.user.permissions = [{ resource: 'devices', action: 'read' }];
    render(<ComplianceDashboard />);
    fireEvent.click(await findPolicy('No Games'));
    expect(await screen.findByTestId('software-policy-read-only')).toHaveTextContent('needs the permission to write devices');
    expect(screen.queryByRole('button', { name: 'Create Policy' })).toBeNull();
    expect(screen.queryByTestId(/^software-policies-(menu|inline)-/)).toBeNull();
  });

  it('offers Edit and Deactivate, but no check or remediation, without the permission to execute', async () => {
    h.user.permissions = [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'write' }];
    render(<ComplianceDashboard />);
    await findPolicy('No Games');
    openPolicyMenu('pol-1');
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Edit', 'Deactivate']);
    expect(screen.queryByTestId('software-policies-inline-remediate-pol-1')).toBeNull();
  });

  it('opens all active policies from their number, whatever was searched before', async () => {
    render(<ComplianceDashboard />);
    await findPolicy('No Games');
    search('games');
    await waitFor(() => expect(names()).toEqual(['No Games']));
    fireEvent.click(screen.getByRole('button', { name: 'Show the active policies: 4' }));
    await waitFor(() => expect(names()).toHaveLength(4));
    expect(screen.getByTestId('software-policies-filter-search')).toHaveValue('');
  });

  it('says whose policy it is where two organizations have one of the same name', async () => {
    stored = [policy('pol-a', 'Default Blocklist'), policy('pol-b', 'Default Blocklist', { orgId: GLOBEX })];
    render(<ComplianceDashboard />);
    await waitFor(() => expect(names()).toHaveLength(2));
    expect([...(screen.getByTestId('violations-policy') as HTMLSelectElement).options].map((option) => option.text))
      .toEqual(['All policies', 'Default Blocklist (Acme)', 'Default Blocklist (Globex)']);
    pressPolicyAction('deactivate', 'pol-b');
    expect(await screen.findByRole('dialog')).toHaveTextContent('Deactivate Default Blocklist (Globex)?');
  });

  it('does not say that there are no policies when the inactive ones could not be read', async () => {
    stored = [];
    window.history.replaceState(null, '', '/software-policies#policyStatus=all');
    const serve = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      url.includes('isActive=false') ? json({}, 500) : serve(url, init));
    render(<ComplianceDashboard />);
    expect(await screen.findByTestId('software-policy-inactive-error')).toBeInTheDocument();
    expect(screen.queryByTestId('software-policies-empty')).toBeNull();
  });

  it('lists the policies when only the numbers of devices cannot be read, and shows no 0 for those', async () => {
    const serve = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      url.includes('/compliance/overview') ? json({}, 500) : serve(url, init));
    render(<ComplianceDashboard />);
    await findPolicy('No Games');
    expect(screen.getByTestId('software-policy-count')).toHaveTextContent('4');
    for (const id of ['checked', 'compliant', 'violating']) expect(screen.getByTestId(`software-devices-${id}`)).toHaveTextContent(/^–$/);
    expect(screen.getByText('Failed to load software policy data')).toBeInTheDocument();
  });

  it('opens no form from a link for a person who may not create a policy', async () => {
    h.user.permissions = [{ resource: 'devices', action: 'read' }];
    window.history.replaceState(null, '', '/software-policies?prefill=1&name=Steam');
    render(<ComplianceDashboard />);
    await findPolicy('No Games');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens the form of a link once the permissions are known', async () => {
    h.user.permissions = undefined as never;
    window.history.replaceState(null, '', '/software-policies?prefill=1&name=Steam');
    const { rerender } = render(<ComplianceDashboard />);
    await findPolicy('No Games');
    expect(screen.queryByRole('dialog')).toBeNull();
    h.user.permissions = [{ resource: 'devices', action: '*' }];
    rerender(<ComplianceDashboard prefill={undefined} />);
    expect(await screen.findByDisplayValue('Steam Policy')).toBeInTheDocument();
  });

  it('reads the pages again when a policy left while they were read', async () => {
    stored = Array.from({ length: 401 }, (_, i) => policy(`pol-${i}`, `Policy ${i}`));
    const serve = fetchMock.getMockImplementation()!;
    let left = false;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const answer = await serve(url, init);
      if (!left && url.includes('isActive=true')) { left = true; stored = stored.slice(1); }
      return answer;
    });
    render(<ComplianceDashboard />);
    await waitFor(() => expect(screen.getByTestId('software-policy-count')).toHaveTextContent('400'));
    search('Policy 200');
    await waitFor(() => expect(names()).toEqual(['Policy 200']));
  });

  it('keeps the page, its search and the list on screen while it is read again', async () => {
    render(<ComplianceDashboard />);
    await findPolicy('No Games');
    search('games');
    await waitFor(() => expect(names()).toEqual(['No Games']));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(names()).toEqual(['No Games']);
    expect(screen.getByTestId('software-policies-filter-search')).toHaveValue('games');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toHaveAttribute('aria-busy', 'false'));
  });
});

describe('the windows of a policy', () => {
  const openForm = async () => {
    render(<ComplianceDashboard />);
    fireEvent.click(await findPolicy('No Games'));
    return screen.findByRole('dialog', { name: 'Edit Software Policy' });
  };

  it('closes the form with Escape while nothing was changed', async () => {
    await openForm();
    escape();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it.each([['Escape', escape], ['Cancel', () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))]])(
    'asks before %s drops what was typed, and keeps it when the answer is no', async (_name, close) => {
      await openForm();
      fireEvent.change(screen.getByDisplayValue('No Games'), { target: { value: 'No Games at all' } });
      close();
      const question = await screen.findByTestId('settings-discard-dialog');
      fireEvent.click(within(question.closest('[role="dialog"]') as HTMLElement).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByTestId('settings-discard-dialog')).toBeNull());
      expect(screen.getByDisplayValue('No Games at all')).toBeInTheDocument();
      close();
      fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    });

  it('names the policy and its devices before it deactivates, says that it did, and does it once', async () => {
    render(<ComplianceDashboard />);
    await findPolicy('No Games');
    pressPolicyAction('deactivate', 'pol-1');
    const question = await screen.findByRole('dialog');
    expect(question).toHaveTextContent('Deactivate No Games?');
    expect(await within(question).findByText('Applies to 7 devices')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('confirm-deactivate-policy'));
    fireEvent.click(screen.getByTestId('confirm-deactivate-policy'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'No Games was deactivated' }));
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE').map(([url]) => url)).toEqual(['/software-policies/pol-1']);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('closes the question about deactivating with Escape, and changes nothing', async () => {
    render(<ComplianceDashboard />);
    await findPolicy('No Games');
    pressPolicyAction('deactivate', 'pol-1');
    await focusInDialog();
    escape();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
  });

  it('says why a policy was not deactivated, and keeps the question open', async () => {
    write = () => json({ error: 'The policy is in use' }, 409);
    render(<ComplianceDashboard />);
    await findPolicy('No Games');
    pressPolicyAction('deactivate', 'pol-1');
    fireEvent.click(await screen.findByTestId('confirm-deactivate-policy'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'The policy is in use' })));
    expect(screen.getByRole('dialog')).toHaveTextContent('Deactivate No Games?');
  });

  it('says how many devices Enforce and Auto-uninstall reach', async () => {
    await openForm();
    expect(await screen.findByText(/that enforcement and auto-uninstall reach: 7$/)).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Enforce (auto-remediate)'));
    expect(screen.queryByTestId('policy-enforce-reach')).toBeNull();
  });

  it('says so when that number cannot be read, and for a new policy where it comes from', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    coverage = () => json({}, 500);
    await openForm();
    await waitFor(() => expect(screen.getByTestId('policy-enforce-reach')).toHaveTextContent('could not be read'));
    escape();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Create Policy' }));
    fireEvent.click(screen.getByLabelText('Enforce (auto-remediate)'));
    expect(screen.getByTestId('policy-enforce-reach')).toHaveTextContent('reaches no device until a configuration policy assigns it');
    vi.restoreAllMocks();
  });

  it('offers every package of the catalog in a rule, not only the first page', async () => {
    catalog = Array.from({ length: 230 }, (_, i) => ({ id: `cat-${i}`, name: `Package ${i}` }));
    await openForm();
    const choice = screen.getByTestId('software-rule-catalog-0') as HTMLSelectElement;
    await waitFor(() => expect(within(choice).getByRole('option', { name: 'Package 229' })).toBeInTheDocument());
    expect(screen.queryByTestId('software-catalog-truncated')).toBeNull();
  });

  it('keeps the link of a rule selected when the catalog answers after the form opened', async () => {
    catalog = [{ id: 'cat-1', name: 'Package 1' }];
    stored = [policy('pol-1', 'No Games', { rules: { software: [{ name: 'Tool', catalogId: 'cat-1' }] } })];
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const serve = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/software/catalog?')) await held;
      return serve(url, init);
    });
    await openForm();
    const choice = screen.getByTestId('software-rule-catalog-0');
    expect(choice).toHaveDisplayValue('Linked package (not in this list)');
    await act(async () => { release(); });
    await waitFor(() => expect(choice).toHaveDisplayValue('Package 1'));
    fireEvent.blur(choice);
    // A save sends the rules only when one of them changed.
    fireEvent.change(screen.getByPlaceholderText('Reason'), { target: { value: 'New reason' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update Policy' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(true));
    const sent = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')![1]!;
    expect(JSON.parse(String(sent.body)).rules.software[0].catalogId).toBe('cat-1');
  });

  it('keeps the link of a rule in sight, and in the save, when its package is not in the list', async () => {
    stored = [policy('pol-1', 'No Games', { rules: { software: [{ name: 'Tool', catalogId: 'cat-gone' }] } })];
    await openForm();
    expect(screen.getByTestId('software-rule-catalog-0')).toHaveDisplayValue('Linked package (not in this list)');
    fireEvent.change(screen.getByPlaceholderText('Reason'), { target: { value: 'New reason' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update Policy' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(true));
    const sent = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')![1]!;
    expect(JSON.parse(String(sent.body)).rules.software[0].catalogId).toBe('cat-gone');
  });
});

it('names the organization of each device in the security agent coverage', async () => {
  coverageRows = [{ id: 'c-1', orgId: GLOBEX, deviceId: 'd-1', deviceName: 'Front desk', deviceHostname: 'front', vendor: 'huntress', state: 'gap', reasonCode: 'no_vendor_agent' }];
  render(<ComplianceDashboard />);
  const row = await screen.findByTestId('coverage-row');
  expect(within(row).getByRole('link', { name: 'Globex' })).toHaveAttribute('href', expect.stringContaining(GLOBEX));
});
