import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { YARA_BUILTIN_RULE_SET_ID } from '@breeze/shared';

const { fetchWithAuth, showToast, ownerScope } = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  showToast: vi.fn(),
  ownerScope: { isPartnerScope: false, defaultOwnerScope: 'organization' as 'organization' | 'partner' },
}));

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));
vi.mock('../../shared/Toast', () => ({ showToast }));
vi.mock('@/hooks/useDefaultOwnerScope', () => ({ useDefaultOwnerScope: () => ownerScope }));

import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { encodeListFilter } from '../../shared/list/useListHashState';
import DetectionRulesPage from './DetectionRulesPage';

const json = (status: number, payload: unknown) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  }) as unknown as Response;

function summary(over: Record<string, unknown>) {
  return {
    id: 'set-1',
    orgId: 'org-a',
    partnerId: null,
    name: 'Org set',
    description: null,
    source: 'custom',
    isBuiltin: false,
    enabled: true,
    autoQuarantine: false,
    currentVersion: 2,
    publishedVersion: 2,
    publishedSha256: 'a'.repeat(64),
    publishedAt: '2026-10-20T00:00:00.000Z',
    publishedEngine: 'yara-x',
    stale: false,
    ruleCount: 3,
    createdAt: '2026-10-20T00:00:00.000Z',
    updatedAt: '2026-10-20T00:00:00.000Z',
    ...over,
  };
}

const SETS = [
  summary({ id: YARA_BUILTIN_RULE_SET_ID, orgId: null, isBuiltin: true, name: 'Breeze built-in', source: 'builtin' }),
  summary({ id: 'set-partner', orgId: null, partnerId: 'p-1', name: 'MSP wide' }),
  summary({ id: 'set-stale', name: 'Broken', stale: true }),
  summary({ id: 'set-new', name: 'Fresh', publishedVersion: 0, currentVersion: 0, ruleCount: 0 }),
  summary({ id: 'set-off', name: 'Off', enabled: false }),
];

function routeFetch(listResponse: Response = json(200, { data: SETS })) {
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/security/yara/rule-sets' && (!init?.method || init.method === 'GET')) return listResponse;
    const m = url.match(/^\/security\/yara\/rule-sets\/([^/?]+)$/);
    if (m && (!init?.method || init.method === 'GET')) {
      const set = SETS.find((s) => s.id === m[1]) ?? SETS[2];
      return json(200, { data: { ...set, rules: [] } });
    }
    if (url === '/security/yara/rule-sets' && init?.method === 'POST') {
      return json(201, { data: summary({ id: 'set-created', name: 'Created' }) });
    }
    return json(404, { error: 'not found' });
  });
}

async function settle() {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const signIn = (...actions: string[]) =>
  useAuthStore.setState({ user: { id: 'u', permissions: actions.map((action) => ({ resource: 'devices', action })) } } as never);
/** The names of the rows on screen, in their order. */
const names = () =>
  within(screen.getByTestId('rule-set-list-table')).getAllByRole('link').filter((a) => a.getAttribute('href')?.startsWith('#')).map((a) => a.textContent);
const filterHash = (field: string, operator: string, value: unknown) =>
  `#filters=${encodeURIComponent(encodeListFilter({ operator: 'AND', conditions: [{ field, operator, value }] } as never))}`;

describe('DetectionRulesPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    signIn('read', 'write', 'execute');
    useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: ORG_A, name: 'Contoso' }, { id: ORG_B, name: 'Fabrikam' }] } as never);
    ownerScope.isPartnerScope = false;
    ownerScope.defaultOwnerScope = 'organization';
    window.location.hash = '';
  });
  afterEach(() => {
    window.location.hash = '';
  });

  it('asks before a new rule set, a rule or a list of indicators is lost to another view', async () => {
    routeFetch();
    render(<DetectionRulesPage />);
    await settle();
    const kept = async (field: string, text: string) => {
      expect(await screen.findByTestId('settings-discard-confirm')).toBeInTheDocument();
      expect(screen.getByTestId(field)).toHaveValue(text);
    };
    fireEvent.click(screen.getByTestId('rule-set-new'));
    fireEvent.change(screen.getByTestId('rule-set-create-name'), { target: { value: 'My set' } });
    act(() => { window.location.hash = '#set-partner'; });
    await kept('rule-set-create-name', 'My set');
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));

    fireEvent.click(await screen.findByTestId('rule-add'));
    fireEvent.change(screen.getByTestId('rule-editor-source'), { target: { value: 'rule a {}' } });
    fireEvent.click(screen.getByTestId('rule-editor-cancel'));
    await kept('rule-editor-source', 'rule a {}');
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByTestId('rule-editor-source')).toBeNull());

    fireEvent.click(screen.getByTestId('rule-set-tab-import'));
    fireEvent.change(await screen.findByTestId('ioc-label'), { target: { value: 'Case 7' } });
    fireEvent.click(screen.getByTestId('rule-set-tab-test'));
    await kept('ioc-label', 'Case 7');
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await waitFor(() => expect(window.location.hash).toBe('#set-partner/test'));
  });

  it('renders one row per rule set with owner and status badges', async () => {
    routeFetch();
    render(<DetectionRulesPage />);
    await settle();

    expect(screen.getByTestId(`rule-set-list-table-row-${YARA_BUILTIN_RULE_SET_ID}`)).toBeInTheDocument();
    expect(
      screen.getByTestId(`rule-set-list-table-row-${YARA_BUILTIN_RULE_SET_ID}`).querySelector('[data-testid="rule-set-badge-builtin"]'),
    ).not.toBeNull();
    expect(
      screen.getByTestId('rule-set-list-table-row-set-partner').querySelector('[data-testid="rule-set-badge-all-orgs"]'),
    ).not.toBeNull();
    expect(
      screen.getByTestId('rule-set-list-table-row-set-stale').querySelector('[data-testid="rule-set-badge-errors"]'),
    ).not.toBeNull();
    expect(
      screen.getByTestId('rule-set-list-table-row-set-new').querySelector('[data-testid="rule-set-badge-unpublished"]'),
    ).not.toBeNull();
    expect(
      screen.getByTestId('rule-set-list-table-row-set-off').querySelector('[data-testid="rule-set-badge-disabled"]'),
    ).not.toBeNull();
    // A healthy org set carries none of the status badges.
    const healthy = screen.getByTestId('rule-set-list-table-row-set-partner');
    expect(healthy.querySelector('[data-testid="rule-set-badge-errors"]')).toBeNull();
    expect(healthy.querySelector('[data-testid="rule-set-badge-unpublished"]')).toBeNull();
    expect(healthy.querySelector('[data-testid="rule-set-badge-disabled"]')).toBeNull();
  });

  it('the name of a set is a link to it, and a click opens the set', async () => {
    routeFetch();
    render(<DetectionRulesPage />);
    await settle();

    const link = within(screen.getByTestId('rule-set-list-table')).getByRole('link', { name: 'Broken' });
    expect(link).toHaveAttribute('href', '#set-stale');
    fireEvent.click(link);
    expect(window.location.hash).toBe('#set-stale');
    await settle();
    expect(screen.getByTestId('rule-set-editor')).toBeInTheDocument();
  });

  it('loading with #<id> opens that set', async () => {
    window.location.hash = '#set-partner';
    routeFetch();
    render(<DetectionRulesPage />);
    await settle();

    expect(screen.getByTestId('rule-set-editor')).toBeInTheDocument();
    expect(fetchWithAuth).toHaveBeenCalledWith('/security/yara/rule-sets/set-partner');
  });

  it('a set in the address with keys of the list after it opens the set, and its address stays clean', async () => {
    window.location.hash = '#set-partner&size=50';
    routeFetch();
    const page = render(<DetectionRulesPage />);
    await settle();
    expect(screen.getByTestId('rule-set-editor')).toBeInTheDocument();
    page.unmount();
    window.location.hash = '#set-partner';
    render(<DetectionRulesPage />);
    await settle();
    expect(window.location.hash).toBe('#set-partner');
  });

  it('a 403 list renders AccessDenied with no retry', async () => {
    routeFetch(json(403, { error: 'Forbidden' }));
    render(<DetectionRulesPage />);
    await settle();

    expect(screen.getByTestId('detection-rules-denied')).toBeInTheDocument();
    expect(screen.queryByTestId('rule-set-list-state-retry')).toBeNull();
  });

  it('a 500 list is retryable, not a permission state', async () => {
    routeFetch(json(500, { error: 'boom' }));
    render(<DetectionRulesPage />);
    await settle();

    expect(screen.queryByTestId('detection-rules-denied')).toBeNull();
    expect(screen.getByTestId('rule-set-list-state-retry')).toBeInTheDocument();
  });

  it('an org-scope user gets no "All orgs" owner option', async () => {
    routeFetch();
    render(<DetectionRulesPage />);
    await settle();

    fireEvent.click(screen.getByTestId('rule-set-new'));
    expect(screen.getByTestId('rule-set-create-form')).toBeInTheDocument();
    expect(screen.queryByTestId('rule-set-create-owner-partner')).toBeNull();
  });

  it('a partner-scope user can create an "All orgs" set', async () => {
    ownerScope.isPartnerScope = true;
    ownerScope.defaultOwnerScope = 'partner';
    routeFetch();
    render(<DetectionRulesPage />);
    await settle();

    fireEvent.click(screen.getByTestId('rule-set-new'));
    expect(screen.getByTestId('rule-set-create-owner-partner')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('rule-set-create-name'), { target: { value: 'Advisory 42' } });
    fireEvent.click(screen.getByTestId('rule-set-create-owner-partner'));
    fireEvent.click(screen.getByTestId('rule-set-create-submit'));
    await settle();

    const post = fetchWithAuth.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
    expect(post).toBeDefined();
    expect(JSON.parse((post![1] as RequestInit).body as string)).toEqual({ name: 'Advisory 42', ownerScope: 'partner' });
    await waitFor(() => expect(window.location.hash).toBe('#set-created'));
  });

  it('the search looks in the name and the description, and is in the address', async () => {
    routeFetch(json(200, { data: [...SETS, summary({ id: 'set-text', name: 'Other', description: 'From the MSP forum' })] }));
    render(<DetectionRulesPage />);
    await settle();
    fireEvent.change(screen.getByLabelText('Search rule sets by name or description'), { target: { value: 'msp' } });
    await waitFor(() => expect(names()).toEqual(['MSP wide', 'Other']));
    expect(window.location.hash).toContain('q=msp');
  });

  it.each([
    ['disabled', ['Off']],
    ['errors', ['Broken']],
    ['unpublished', ['Fresh']],
  ])('a link with the status %s opens the list of those sets', async (status, expected) => {
    window.location.hash = filterHash('status', 'in', [status]);
    routeFetch();
    render(<DetectionRulesPage />);
    await settle();
    expect(screen.queryByTestId('rule-set-editor')).toBeNull();
    expect(names()).toEqual(expected);
  });

  it('a set that has errors and is not published is found by either', async () => {
    const both = [summary({ id: 'set-both', name: 'Both', stale: true, publishedVersion: 0 }), summary({ id: 'set-ok', name: 'Fine' })];
    for (const status of ['errors', 'unpublished']) {
      window.location.hash = filterHash('status', 'equals', status);
      routeFetch(json(200, { data: both }));
      const page = render(<DetectionRulesPage />);
      await settle();
      expect(names()).toEqual(['Both']);
      page.unmount();
    }
    window.location.hash = filterHash('status', 'notIn', ['errors', 'disabled']);
    routeFetch(json(200, { data: both }));
    render(<DetectionRulesPage />);
    await settle();
    expect(names()).toEqual(['Fine']);
  });

  it.each([
    [['builtin'], ['Breeze built-in']],
    [['partner'], ['MSP wide']],
    [[ORG_B], ['Fabrikam set']],
  ])('filters by the owner %j', async (owner, expected) => {
    window.location.hash = filterHash('owner', 'in', owner);
    routeFetch(json(200, { data: [SETS[0], SETS[1], summary({ id: 'a', orgId: ORG_A, name: 'Contoso set' }), summary({ id: 'b', orgId: ORG_B, name: 'Fabrikam set' })] }));
    render(<DetectionRulesPage />);
    await settle();
    expect(names()).toEqual(expected);
  });

  it('a filter this list does not know holds the list instead of showing every set', async () => {
    window.location.hash = filterHash('severity', 'equals', 'high');
    routeFetch();
    render(<DetectionRulesPage />);
    await settle();
    expect(screen.getByTestId('rule-set-list-state-unreadable')).toBeInTheDocument();
  });

  it('sorts by the number of rules, and the order is in the address', async () => {
    routeFetch(json(200, { data: [summary({ id: 'a', name: 'Ten', ruleCount: 10 }), summary({ id: 'b', name: 'Nine', ruleCount: 9 })] }));
    render(<DetectionRulesPage />);
    await settle();
    expect(names()).toEqual(['Ten', 'Nine']);
    fireEvent.click(screen.getByTestId('rule-set-list-table-sort-rules'));
    await waitFor(() => expect(names()).toEqual(['Nine', 'Ten']));
    expect(window.location.hash).toContain('sort=rules.asc');
  });

  it('the way back from a set leads to the list as it was', async () => {
    routeFetch();
    render(<DetectionRulesPage />);
    await settle();
    fireEvent.change(screen.getByLabelText('Search rule sets by name or description'), { target: { value: 'msp' } });
    await waitFor(() => expect(names()).toEqual(['MSP wide']));
    fireEvent.click(within(screen.getByTestId('rule-set-list-table')).getByRole('link', { name: 'MSP wide' }));
    await settle();
    expect(window.location.hash).toBe('#set-partner');
    fireEvent.click(await screen.findByTestId('rule-set-back'));
    await settle();
    expect(names()).toEqual(['MSP wide']);
    expect(window.location.hash).toContain('q=msp');
  });

  const search = (value: string) =>
    fireEvent.change(screen.getByLabelText('Search rule sets by name or description'), { target: { value } });

  it('the way back from a set that was just made leads to the list as it was', async () => {
    routeFetch();
    render(<DetectionRulesPage />);
    await settle();
    search('msp');
    await waitFor(() => expect(names()).toEqual(['MSP wide']));
    fireEvent.click(screen.getByTestId('rule-set-new'));
    fireEvent.change(screen.getByTestId('rule-set-create-name'), { target: { value: 'Created' } });
    fireEvent.click(screen.getByTestId('rule-set-create-submit'));
    await waitFor(() => expect(window.location.hash).toBe('#set-created'));
    await settle();
    fireEvent.click(await screen.findByTestId('rule-set-back'));
    await settle();
    expect(window.location.hash).toContain('q=msp');
  });

  it('the way back leads to the newest state of the list, also after Back and Forward', async () => {
    routeFetch();
    render(<DetectionRulesPage />);
    await settle();
    search('msp');
    await waitFor(() => expect(names()).toEqual(['MSP wide']));
    fireEvent.click(within(screen.getByTestId('rule-set-list-table')).getByRole('link', { name: 'MSP wide' }));
    await settle();
    act(() => window.history.back());
    await screen.findByTestId('rule-set-list-table');
    search('broken');
    await waitFor(() => expect(names()).toEqual(['Broken']));
    act(() => window.history.forward());
    fireEvent.click(await screen.findByTestId('rule-set-back'));
    await settle();
    expect(window.location.hash).toContain('q=broken');
  });

  it('after a set was deleted, the list is as it was', async () => {
    routeFetch();
    render(<DetectionRulesPage />);
    await settle();
    search('msp');
    await waitFor(() => expect(names()).toEqual(['MSP wide']));
    fireEvent.click(within(screen.getByTestId('rule-set-list-table')).getByRole('link', { name: 'MSP wide' }));
    fireEvent.click(await screen.findByTestId('rule-set-delete'));
    const read = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => (init?.method === 'DELETE' ? json(200, { success: true }) : read(url, init)));
    fireEvent.click(await screen.findByTestId('rule-set-confirm-delete'));
    await screen.findByTestId('rule-set-list-table');
    await settle();
    expect(window.location.hash).toContain('q=msp');
  });

  it('a new rule set that was given up for a link does not open again on the way back', async () => {
    routeFetch();
    render(<DetectionRulesPage />);
    await settle();
    fireEvent.click(screen.getByTestId('rule-set-new'));
    fireEvent.change(screen.getByTestId('rule-set-create-name'), { target: { value: 'My set' } });
    fireEvent.click(within(screen.getByTestId('rule-set-list-table')).getByRole('link', { name: 'MSP wide' }));
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    fireEvent.click(await screen.findByTestId('rule-set-back'));
    await screen.findByTestId('rule-set-list-table');
    expect(screen.queryByTestId('rule-set-create-form')).toBeNull();
  });

  it('a changed description that was given up for another tab is gone', async () => {
    window.location.hash = '#set-partner';
    routeFetch();
    render(<DetectionRulesPage />);
    fireEvent.click(await screen.findByTestId('rule-set-edit-details'));
    fireEvent.change(screen.getByTestId('rule-set-description-input'), { target: { value: 'New text' } });
    fireEvent.click(screen.getByTestId('rule-set-tab-test'));
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(window.location.hash).toBe('#set-partner/test'));
    await settle();
    expect(screen.queryByTestId('rule-set-description-input')).toBeNull();
  });

  it('someone without access to all organizations makes a set for one organization', async () => {
    useAuthStore.setState((s) => ({ user: { ...s.user, canManagePartnerWide: false } }) as never);
    ownerScope.isPartnerScope = true;
    ownerScope.defaultOwnerScope = 'partner';
    routeFetch();
    render(<DetectionRulesPage />);
    await settle();
    fireEvent.click(screen.getByTestId('rule-set-new'));
    expect(screen.queryByTestId('rule-set-create-owner-partner')).toBeNull();
    fireEvent.change(screen.getByTestId('rule-set-create-name'), { target: { value: 'Mine' } });
    expect(screen.getByTestId('rule-set-create-submit')).toBeDisabled();
    fireEvent.change(screen.getByTestId('rule-set-create-org'), { target: { value: ORG_A } });
    fireEvent.click(screen.getByTestId('rule-set-create-submit'));
    await settle();
    const post = fetchWithAuth.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
    expect(JSON.parse((post![1] as RequestInit).body as string)).toEqual({ name: 'Mine', ownerScope: 'organization', orgId: ORG_A });
  });

  it('after a switch of the organization, neither the rows nor a late answer of the former one stay', async () => {
    let late!: (r: Response) => void;
    fetchWithAuth.mockImplementationOnce(() => new Promise<Response>((r) => { late = r; }));
    render(<DetectionRulesPage />);
    await settle();
    fetchWithAuth.mockResolvedValue(json(200, { data: [summary({ id: 'n', name: 'New one' })] }));
    act(() => useOrgStore.setState({ currentOrgId: ORG_B, allOrgs: false } as never));
    await waitFor(() => expect(names()).toEqual(['New one']));
    late(json(200, { data: [summary({ id: 'o', name: 'Old one' })] }));
    await settle();
    expect(names()).toEqual(['New one']);
  });

  it('offers no new rule set to someone who may only read', async () => {
    signIn('read');
    routeFetch();
    render(<DetectionRulesPage />);
    await settle();
    expect(screen.getByTestId('rule-set-list')).toBeInTheDocument();
    expect(screen.queryByTestId('rule-set-new')).toBeNull();
  });

  it('says that there is no rule set yet, and how to make one', async () => {
    routeFetch(json(200, { data: [] }));
    render(<DetectionRulesPage />);
    await settle();
    fireEvent.click(within(screen.getByTestId('rule-set-list-empty')).getByRole('button', { name: 'New rule set' }));
    expect(screen.getByTestId('rule-set-create-form')).toBeInTheDocument();
  });
});
