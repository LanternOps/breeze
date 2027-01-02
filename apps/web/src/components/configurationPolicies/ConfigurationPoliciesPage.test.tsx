import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const POLICY = {
  id: '22222222-2222-2222-2222-222222222222',
  name: 'Default Workstation Policy',
  status: 'active',
  orgId: '44444444-4444-4444-4444-444444444444',
  orgName: 'Fabrikam MSP',
  featureLinks: [{ id: 'link-1', featureType: 'patch' }],
};

const { fetchWithAuthMock } = vi.hoisted(() => ({ fetchWithAuthMock: vi.fn() }));
const authState = vi.hoisted(() => ({ user: null as null | { permissions: { resource: string; action: string }[] } }));

// The page reads the signed-in user's permissions for Copy (#12309); no user
// here, so the server would decide.
const viewer = vi.hoisted(() => ({ claims: { scope: 'partner', orgId: null, partnerId: 'partner-1' } as Record<string, unknown> }));
vi.mock('@/lib/authScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/authScope')>()),
  useJwtClaims: () => ({ status: 'resolved', claims: viewer.claims }),
}));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: fetchWithAuthMock,
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: authState.user, tokens: null }),
}));
const orgState = vi.hoisted(() => ({ value: { currentOrgId: null as string | null, organizations: [] as { id: string; name: string }[] } }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: unknown) => unknown) => selector(orgState.value),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

// Every user-visible string resolves to a NON-English-looking value, standing in
// for a translated locale. The delete-modal gate used to compare `modalMode`
// against i18n.t('…configurationPoliciesPage.delete'); that only matched because
// the en value happened to be the literal lowercase word "delete", so the modal
// silently never opened under fr/de/es/pt (#2950). Under this mock the old code
// fails and the fixed literal comparison passes.
vi.mock('@/lib/i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/i18n')>()),
  i18n: { t: (key: string, values?: object) => [`xx:${key}`, ...Object.values(values ?? {})].join(' ') },
}));

const { showToastMock } = vi.hoisted(() => ({ showToastMock: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: showToastMock }));

import ConfigurationPoliciesPage from './ConfigurationPoliciesPage';
import { runLogoutHooks } from '@/stores/logoutHooks';
import { parseListHash } from './policyListQuery';
import { inTable, ROW } from './policyListTestUtils';

describe('ConfigurationPoliciesPage delete flow (#2950)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchWithAuthMock.mockResolvedValue({ ok: true, json: async () => ({ data: [POLICY], pagination: { page: 1, limit: 25, total: 1 } }) });
  });

  it('opens the confirmation modal from the row Delete button under a translated locale', async () => {
    const user = userEvent.setup();
    render(<ConfigurationPoliciesPage />);

    await waitFor(() =>
      expect(inTable.getByTestId('config-policy-delete-button')).toBeInTheDocument(),
    );
    expect(screen.queryByTestId('config-policy-delete-modal')).toBeNull();

    await user.click(inTable.getByTestId('config-policy-delete-button'));

    const modal = screen.getByTestId('config-policy-delete-modal');
    // The modal names the policy being deleted (it also appears in the row).
    expect(modal).toHaveTextContent(POLICY.name);
  });

  it('cancels without issuing a DELETE', async () => {
    const user = userEvent.setup();
    render(<ConfigurationPoliciesPage />);

    await waitFor(() =>
      expect(inTable.getByTestId('config-policy-delete-button')).toBeInTheDocument(),
    );
    await user.click(inTable.getByTestId('config-policy-delete-button'));
    await user.click(within(screen.getByRole('dialog')).getAllByRole('button')[0]!);

    expect(screen.queryByTestId('config-policy-delete-modal')).toBeNull();
    expect(
      fetchWithAuthMock.mock.calls.some(([, init]) => init?.method === 'DELETE'),
    ).toBe(false);
  });

  it('confirms the delete against the selected policy id', async () => {
    const user = userEvent.setup();
    render(<ConfigurationPoliciesPage />);

    await waitFor(() =>
      expect(inTable.getByTestId('config-policy-delete-button')).toBeInTheDocument(),
    );
    await user.click(inTable.getByTestId('config-policy-delete-button'));
    await user.click(screen.getByTestId('config-policy-delete-confirm'));

    await waitFor(() =>
      expect(fetchWithAuthMock).toHaveBeenCalledWith(
        `/configuration-policies/${POLICY.id}`,
        { method: 'DELETE' },
      ),
    );
    // It worked: the question goes, and the list says so.
    await waitFor(() => expect(screen.queryByTestId('config-policy-delete-modal')).toBeNull());
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('surfaces a failed delete to the user instead of hiding it behind the modal', async () => {
    // The confirmation modal is `fixed inset-0 z-50` over an opaque scrim and
    // stays open on failure, so a page-level error banner in normal document
    // flow is painted BEHIND it — the user sees the button re-enable and
    // nothing else. runAction's toast is the only feedback that reaches them.
    const user = userEvent.setup();
    render(<ConfigurationPoliciesPage />);

    await waitFor(() =>
      expect(inTable.getByTestId('config-policy-delete-button')).toBeInTheDocument(),
    );
    await user.click(inTable.getByTestId('config-policy-delete-button'));

    fetchWithAuthMock.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({
        error: 'Partner-wide policies require full partner org access (orgAccess must be "all")',
      }),
    });
    await user.click(screen.getByTestId('config-policy-delete-confirm'));

    await waitFor(() => expect(showToastMock).toHaveBeenCalled());
    const toasted = showToastMock.mock.calls.map(([arg]) => arg);
    expect(toasted).toContainEqual(
      expect.objectContaining({ type: 'error' }),
    );
    // The server's actionable reason reaches the user, not a generic string.
    expect(toasted.some((t) => String(t.message).includes('orgAccess'))).toBe(true);
  });

  it('renders the feature badges the list endpoint now returns', async () => {
    render(<ConfigurationPoliciesPage />);

    await waitFor(() =>
      // Feature labels are translated now (#12306), so under this file's
      // stand-in locale the badge reads the label key, not English.
      expect(inTable.getByTestId('config-policy-feature-badge')).toHaveTextContent(
        'xx:policies:configurationPolicies.featureNames.patch.label',
      ),
    );
  });
});

describe('ConfigurationPoliciesPage delete blocked by children (#5080)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchWithAuthMock.mockResolvedValue({ ok: true, json: async () => ({ data: [POLICY], pagination: { page: 1, limit: 25, total: 1 } }) });
  });

  it('delete 409 POLICY_HAS_CHILDREN renders the children inside the confirm modal and keeps it open', async () => {
    const user = userEvent.setup();
    render(<ConfigurationPoliciesPage />);

    await waitFor(() =>
      expect(inTable.getByTestId('config-policy-delete-button')).toBeInTheDocument(),
    );
    await user.click(inTable.getByTestId('config-policy-delete-button'));

    fetchWithAuthMock.mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({
        error: 'POLICY_HAS_CHILDREN',
        children: [
          { id: 'child-1', name: 'Child A' },
          { id: 'child-2', name: 'Child B' },
        ],
      }),
    });
    await user.click(screen.getByTestId('config-policy-delete-confirm'));

    const list = await screen.findByTestId('config-policy-delete-children');
    expect(list).toHaveTextContent('Child A');
    expect(list).toHaveTextContent('Child B');
    // Stays open — a blocked delete is not silently closed like a success.
    expect(screen.getByTestId('config-policy-delete-modal')).toBeInTheDocument();
    // A DELETE was actually attempted (not a client-side short-circuit).
    expect(
      fetchWithAuthMock.mock.calls.some(([, init]) => init?.method === 'DELETE'),
    ).toBe(true);
  });

  it('clears the blocked-children state when the modal is cancelled', async () => {
    const user = userEvent.setup();
    render(<ConfigurationPoliciesPage />);

    await waitFor(() =>
      expect(inTable.getByTestId('config-policy-delete-button')).toBeInTheDocument(),
    );
    await user.click(inTable.getByTestId('config-policy-delete-button'));
    fetchWithAuthMock.mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({ error: 'POLICY_HAS_CHILDREN', children: [{ id: 'child-1', name: 'Child A' }] }),
    });
    await user.click(screen.getByTestId('config-policy-delete-confirm'));
    await screen.findByTestId('config-policy-delete-children');

    await user.click(within(screen.getByRole('dialog')).getAllByRole('button')[0]!);
    expect(screen.queryByTestId('config-policy-delete-modal')).toBeNull();

    // Reopening the modal (even on the same policy) must not show stale state.
    await user.click(inTable.getByTestId('config-policy-delete-button'));
    expect(screen.queryByTestId('config-policy-delete-children')).toBeNull();
  });
});

describe('ConfigurationPoliciesPage carries appliesTo to the list (#12306)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders the Applies to cell from the list response, not a placeholder', async () => {
    fetchWithAuthMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          {
            ...POLICY,
            appliesTo: {
              assignmentCount: 1,
              allOrganizations: false,
              targets: [
                { assignmentId: 'a-1', level: 'site', targetId: 's-1', name: 'Birch HQ', roleFilter: null, osFilter: null },
              ],
              childPolicyCount: 0,
            },
          },
        ],
        pagination: { page: 1, limit: 25, total: 1 },
      }),
    });
    render(<ConfigurationPoliciesPage />);
    const cell = await inTable.findByTestId('config-policy-applies-to-cell');
    expect(cell).toHaveTextContent('Birch HQ');
    expect(screen.queryByTestId('config-policy-not-applied-badge')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Server paging and server filters (plan W03d C4)
// ---------------------------------------------------------------------------

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

type RouteResult = { status?: number; body: unknown };
type Handler = (q: URLSearchParams) => RouteResult | Promise<RouteResult>;

const respond = ({ status = 200, body }: RouteResult) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

const rows = (n: number, prefix = 'Policy') =>
  Array.from({ length: n }, (_, i) => ({
    ...POLICY,
    id: `${prefix}-${i + 1}`,
    name: `${prefix} ${i + 1}`,
  }));

const page = (data: unknown[], total: number, pageNo = 1) => ({
  body: { data, pagination: { page: pageNo, limit: 25, total } },
});

function routeFetch(handler: Handler, onDelete?: () => void) {
  fetchWithAuthMock.mockImplementation(async (url: string, init?: { method?: string }) => {
    if (init?.method === 'DELETE') {
      onDelete?.();
      return respond({ body: {} });
    }
    if (url.startsWith('/configuration-policies/reach')) return respond({ body: { data: {} } });
    return respond(await handler(new URL(url, 'http://x').searchParams));
  });
}

const listCalls = () =>
  fetchWithAuthMock.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.startsWith('/configuration-policies?'))
    .map((url) => new URL(url, 'http://x').searchParams);
const mainCalls = () => listCalls().filter((q) => q.get('limit') !== '1');
const countCalls = () => listCalls().filter((q) => q.get('limit') === '1');

describe('ConfigurationPoliciesPage server paging and filters (W03d C4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    orgState.value = { currentOrgId: null, organizations: [] };
  });

  it('the org-filtered list asks for appliesToOrgId', async () => {
    orgState.value = {
      currentOrgId: ORG_A,
      organizations: [
        { id: ORG_A, name: 'Org A' },
        { id: ORG_B, name: 'Org B' },
      ],
    };
    routeFetch(() => page(rows(2), 2));
    render(<ConfigurationPoliciesPage />);
    await inTable.findAllByTestId(ROW);
    expect(mainCalls().length).toBeGreaterThan(0);
    for (const q of listCalls()) {
      expect(q.get('appliesToOrgId')).toBe(ORG_A);
      expect(q.has('orgId')).toBe(false);
    }
  });

  it('still sends the switcher org when there is no org select to show', async () => {
    orgState.value = { currentOrgId: ORG_A, organizations: [{ id: ORG_A, name: 'Org A' }] };
    routeFetch(() => page(rows(1), 1));
    render(<ConfigurationPoliciesPage />);
    await inTable.findAllByTestId(ROW);
    expect(screen.queryByTestId('config-policy-org-filter')).toBeNull();
    expect(mainCalls()[0]!.get('appliesToOrgId')).toBe(ORG_A);
  });

  it('the not-applied filter sends notApplied=true', async () => {
    const user = userEvent.setup();
    routeFetch(() => page(rows(1), 1));
    render(<ConfigurationPoliciesPage />);
    await inTable.findAllByTestId(ROW);
    expect(mainCalls().every((q) => !q.has('notApplied'))).toBe(true);

    await user.click(screen.getByTestId('config-policy-not-applied-filter'));
    await waitFor(() => expect(mainCalls().some((q) => q.get('notApplied') === 'true')).toBe(true));
    expect(mainCalls().at(-1)!.get('page')).toBe('1');
    expect(window.location.hash).toContain('notApplied=1');
  });

  it('paging and search go to the server', async () => {
    const user = userEvent.setup();
    routeFetch((q) =>
      q.get('search') === 'zeta' ? page(rows(1, 'Zeta'), 1) : page(rows(25), 60, Number(q.get('page'))),
    );
    render(<ConfigurationPoliciesPage />);
    await inTable.findAllByTestId(ROW);
    expect(inTable.getAllByTestId(ROW)).toHaveLength(25);

    await user.click(screen.getByTestId('config-policy-pager-next'));
    await waitFor(() => expect(mainCalls().some((q) => q.get('page') === '2')).toBe(true));
    expect(mainCalls().at(-1)!.get('limit')).toBe('25');

    await user.type(screen.getByTestId('config-policy-search'), 'zeta');
    await waitFor(() => expect(mainCalls().some((q) => q.get('search') === 'zeta')).toBe(true));
    // Search is debounced: the keystrokes did not each send a request.
    expect(mainCalls().filter((q) => q.has('search'))).toHaveLength(1);
    // And it resets to page 1.
    expect(mainCalls().at(-1)!.get('page')).toBe('1');
    expect(await inTable.findByText('Zeta 1')).toBeInTheDocument();
  });

  it("the totals come from the server's total", async () => {
    routeFetch((q) => {
      if (q.get('limit') === '1') {
        if (q.get('status') === 'active') return page(rows(1), 90);
        if (q.get('status') === 'inactive') return page(rows(1), 40);
      }
      return page(rows(25), 137);
    });
    render(<ConfigurationPoliciesPage />);
    await waitFor(() => expect(screen.getByTestId('config-policies-total-count')).toHaveTextContent('137'));
    await waitFor(() => expect(screen.getByTestId('config-policies-active-count')).toHaveTextContent('90'));
    expect(screen.getByTestId('config-policies-inactive-count')).toHaveTextContent('40');
    expect(countCalls()).toHaveLength(2);
  });

  it('the three cards count the same policies: a status filter does not change Total', async () => {
    window.location.hash = '#status=inactive';
    routeFetch((q) => {
      if (q.get('limit') === '1') return page(rows(1), q.get('status') === 'active' ? 90 : q.get('status') === 'inactive' ? 40 : 137);
      return page(rows(25), 40);
    });
    render(<ConfigurationPoliciesPage />);
    await waitFor(() => expect(screen.getByTestId('config-policies-total-count')).toHaveTextContent('137'));
    expect(screen.getByTestId('config-policies-active-count')).toHaveTextContent('90');
    expect(screen.getByTestId('config-policies-inactive-count')).toHaveTextContent('40');
  });

  it('a status change that ends after the filter changed reads the list of the new filter', async () => {
    const user = userEvent.setup();
    routeFetch(() => page(rows(1), 1));
    const base = fetchWithAuthMock.getMockImplementation()!;
    let finish = () => {};
    fetchWithAuthMock.mockImplementation((url: string, init?: { method?: string }) =>
      init?.method === 'PATCH'
        ? new Promise((resolve) => { finish = () => resolve(respond({ body: {} })); })
        : base(url, init));
    render(<ConfigurationPoliciesPage />);
    await user.click(await inTable.findByTestId('config-policy-row-more'));
    await user.click(await screen.findByTestId('config-policy-row-deactivate'));
    await user.click(await screen.findByTestId('config-policy-deactivate-confirm'));
    await user.click(screen.getByTestId('config-policies-inactive-card'));
    await waitFor(() => expect(mainCalls().at(-1)!.get('status')).toBe('inactive'));
    const before = mainCalls().length;
    finish();
    await waitFor(() => expect(mainCalls().length).toBeGreaterThan(before));
    expect(mainCalls().at(-1)!.get('status')).toBe('inactive');
  });

  it('a status change the server refuses is said, and leaves the row as it was', async () => {
    const user = userEvent.setup();
    routeFetch(() => page(rows(1), 1));
    const base = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation((url: string, init?: { method?: string }) =>
      init?.method === 'PATCH' ? Promise.resolve(respond({ status: 403, body: { error: 'This policy is read-only.' } })) : base(url, init));
    render(<ConfigurationPoliciesPage />);
    const row = (await inTable.findByTestId('config-policy-row-more')).closest('tr')!;
    const before = row.textContent;
    const reads = mainCalls().length;
    await user.click(inTable.getByTestId('config-policy-row-more'));
    await user.click(await screen.findByTestId('config-policy-row-deactivate'));
    await user.click(await screen.findByTestId('config-policy-deactivate-confirm'));
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringContaining('This policy is read-only.') })));
    expect(showToastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(inTable.getByTestId('config-policy-row-more').closest('tr')!.textContent).toBe(before);
    expect(mainCalls().length).toBe(reads);
  });

  it('a card opens the list its number counts, and keeps the other filters', async () => {
    const user = userEvent.setup();
    window.location.hash = '#q=lap';
    routeFetch(() => page(rows(2), 2));
    render(<ConfigurationPoliciesPage />);
    const card = await screen.findByTestId('config-policies-active-card');
    expect(parseListHash(new URL((card as HTMLAnchorElement).href).hash)).toMatchObject({ status: 'active', search: 'lap', page: 1 });
    await user.click(card);
    await waitFor(() => expect(mainCalls().at(-1)!.get('status')).toBe('active'));
    expect(mainCalls().at(-1)!.get('search')).toBe('lap');
    expect(parseListHash(new URL((screen.getByTestId('config-policies-total-card') as HTMLAnchorElement).href).hash).status).toBe('all');
  });

  it('asks for as many rows as the user chose and keeps the choice in the address', async () => {
    const user = userEvent.setup();
    routeFetch((q) => page(rows(Number(q.get('limit'))), 137));
    render(<ConfigurationPoliciesPage />);
    await user.selectOptions(await screen.findByTestId('config-policy-pager-size'), '50');
    await waitFor(() => expect(mainCalls().at(-1)!.get('limit')).toBe('50'));
    expect(window.location.hash).toContain('size=50');
  });

  it('a failed count read shows an em dash, never 0', async () => {
    routeFetch((q) => (q.get('limit') === '1' ? { status: 500, body: { error: 'boom' } } : page(rows(2), 2)));
    render(<ConfigurationPoliciesPage />);
    await inTable.findAllByTestId(ROW);
    await waitFor(() => expect(screen.getByTestId('config-policies-active-count')).toHaveTextContent('—'));
    expect(screen.getByTestId('config-policies-inactive-count')).toHaveTextContent('—');
    expect(screen.getByTestId('config-policies-total-count')).toHaveTextContent('2');
  });

  it('a slow earlier response never overwrites a newer one', async () => {
    const user = userEvent.setup();
    let releaseSlow: (r: RouteResult) => void = () => {};
    const slow = new Promise<RouteResult>((resolve) => {
      releaseSlow = resolve;
    });
    routeFetch((q) => {
      if (q.get('limit') === '1') return page([], 0);
      if (q.get('status') === 'active') return slow;
      if (q.get('status') === 'inactive') return page(rows(1, 'Newer'), 1);
      return page(rows(1, 'Initial'), 1);
    });
    render(<ConfigurationPoliciesPage />);
    await inTable.findByText('Initial 1');

    await user.selectOptions(screen.getByTestId('config-policy-status-filter'), 'active');
    await waitFor(() => expect(mainCalls().some((q) => q.get('status') === 'active')).toBe(true));
    await user.selectOptions(screen.getByTestId('config-policy-status-filter'), 'inactive');
    expect(await inTable.findByText('Newer 1')).toBeInTheDocument();

    releaseSlow(page(rows(1, 'Stale'), 1));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText('Stale 1')).toBeNull();
    expect(inTable.getByText('Newer 1')).toBeInTheDocument();
  });

  it('a 403 on the organization filter is an inline message, not a crash', async () => {
    orgState.value = {
      currentOrgId: ORG_A,
      organizations: [
        { id: ORG_A, name: 'Org A' },
        { id: ORG_B, name: 'Org B' },
      ],
    };
    routeFetch(() => ({ status: 403, body: { error: 'Access to this organization denied' } }));
    render(<ConfigurationPoliciesPage />);
    const msg = await screen.findByTestId('config-policies-org-filter-error');
    expect(msg).toHaveTextContent('orgFilterForbidden');
    // The filter row stays, so the user can pick another organization.
    expect(screen.getByTestId('config-policy-org-filter')).toBeInTheDocument();
  });

  it('moves to the last page when a delete leaves the current page past the end', async () => {
    const user = userEvent.setup();
    window.location.hash = '#page=2';
    let deleted = false;
    routeFetch(
      (q) => {
        if (q.get('limit') === '1') return page([], 0);
        if (!deleted) return page(rows(1, 'Last'), 26, 2);
        return q.get('page') === '2' ? page([], 25, 2) : page(rows(25), 25, 1);
      },
      () => {
        deleted = true;
      },
    );
    render(<ConfigurationPoliciesPage />);
    await inTable.findByText('Last 1');
    await user.click(inTable.getByTestId('config-policy-delete-button'));
    await user.click(screen.getByTestId('config-policy-delete-confirm'));
    await waitFor(() => expect(mainCalls().at(-1)!.get('page')).toBe('1'));
    expect(await inTable.findAllByTestId(ROW)).toHaveLength(25);
  });
});

describe('ConfigurationPoliciesPage empty state under the switcher org (W03d C4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
  });

  it('an org that only follows the switcher is named, not called a search without results', async () => {
    orgState.value = { currentOrgId: ORG_A, organizations: [{ id: ORG_A, name: 'Org A' }, { id: ORG_B, name: 'Org B' }] };
    routeFetch(() => page([], 0));
    render(<ConfigurationPoliciesPage />);
    expect(await screen.findByText('xx:policies:configurationPolicies.configPolicyList.noPolicyAppliesToOrg Org A')).toBeInTheDocument();
    expect(screen.queryByTestId('config-policies-no-match')).toBeNull();
  });

  it('the way to all policies reads the list for every organization', async () => {
    orgState.value = { currentOrgId: ORG_A, organizations: [{ id: ORG_A, name: 'Org A' }, { id: ORG_B, name: 'Org B' }] };
    routeFetch((q) => (q.get('appliesToOrgId') ? page([], 0) : page(rows(2), 2)));
    render(<ConfigurationPoliciesPage />);
    await userEvent.setup().click(await screen.findByTestId('config-policies-empty-show-all'));
    expect(await inTable.findAllByTestId(ROW)).toHaveLength(2);
    expect(window.location.hash).toBe('#org=all');
  });

  it('all organizations without any policy says that there are none yet', async () => {
    orgState.value = { currentOrgId: ORG_A, organizations: [{ id: ORG_A, name: 'Org A' }, { id: ORG_B, name: 'Org B' }] };
    window.location.hash = '#org=all';
    routeFetch(() => page([], 0));
    render(<ConfigurationPoliciesPage />);
    expect(await screen.findByText('xx:policies:configurationPolicies.configPolicyList.noPoliciesYet')).toBeInTheDocument();
    expect(screen.queryByTestId('config-policies-empty-show-all')).toBeNull();
  });

  it('an org the user chose in the filter is a filter', async () => {
    orgState.value = { currentOrgId: ORG_A, organizations: [{ id: ORG_A, name: 'Org A' }, { id: ORG_B, name: 'Org B' }] };
    window.location.hash = `#org=${ORG_B}`;
    routeFetch(() => page([], 0));
    render(<ConfigurationPoliciesPage />);
    await userEvent.setup().click(await screen.findByTestId('config-policies-no-match-clear-filters'));
    // Clear puts the filter back to following the switcher.
    await waitFor(() => expect(mainCalls().at(-1)!.get('appliesToOrgId')).toBe(ORG_A));
    expect(await screen.findByTestId('config-policies-empty')).toBeInTheDocument();
  });
});

describe('ConfigurationPoliciesPage failures name their cause (review round)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    orgState.value = { currentOrgId: ORG_A, organizations: [{ id: ORG_A, name: 'Org A' }, { id: ORG_B, name: 'Org B' }] };
  });

  it('a 403 that is not the org refusal says that access is missing, without Retry, and is not blamed on the filter', async () => {
    routeFetch(() => ({ status: 403, body: { error: 'Permission denied' } }));
    render(<ConfigurationPoliciesPage />);
    expect(await screen.findByTestId('config-policies-failed')).toBeInTheDocument();
    expect(screen.queryByTestId('config-policies-failed-retry')).toBeNull();
    expect(screen.queryByTestId('config-policies-org-filter-error')).toBeNull();
    expect(screen.queryByTestId('config-policies-empty')).toBeNull();
  });

  it('a refused org filter stands in place of the list, not beside an empty one', async () => {
    window.location.hash = `#org=${ORG_B}`;
    routeFetch(() => ({ status: 403, body: { error: 'Access to this organization denied' } }));
    render(<ConfigurationPoliciesPage />);
    expect(await screen.findByTestId('config-policies-org-filter-error')).toBeInTheDocument();
    expect(screen.queryByTestId('config-policies-no-match')).toBeNull();
    expect(screen.queryByTestId('config-policy-range-summary')).toBeNull();
    expect(screen.getByTestId('config-policy-org-filter')).toBeInTheDocument();
  });

  it.each([
    ['a server fault', () => ({ status: 500, body: {} })],
    ['an answer that is no list', () => ({ status: 200, body: { nope: true } })],
  ])('%s keeps the header and "New policy", with the error and Retry in place of the list', async (_name, failure) => {
    let answer: () => { status: number; body: unknown } = failure;
    routeFetch(() => answer() as never);
    render(<ConfigurationPoliciesPage />);
    await screen.findByTestId('config-policies-failed');
    expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /newPolicy/ })).toHaveAttribute('href', '/configuration-policies/new');
    expect(screen.queryByTestId('config-policies-empty')).toBeNull();
    expect(screen.queryByTestId('config-policy-range-summary')).toBeNull();
    answer = () => page(rows(1), 1) as never;
    await userEvent.setup().click(screen.getByTestId('config-policies-failed-retry'));
    expect(await inTable.findAllByTestId(ROW)).toHaveLength(1);
    expect(screen.queryByTestId('config-policies-failed')).toBeNull();
  });

  it('a failed read after a good one never shows the previous total', async () => {
    routeFetch((q) => (q.get('search') ? { status: 500, body: {} } : page(rows(25), 40)));
    render(<ConfigurationPoliciesPage />);
    await waitFor(() => expect(screen.getByTestId('config-policies-total-count')).toHaveTextContent('40'));
    window.location.hash = '#q=x';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await waitFor(() => expect(mainCalls().some((q) => q.get('search') === 'x')).toBe(true));
    await waitFor(() => expect(screen.queryByText('40')).toBeNull());
  });
});

describe('ConfigurationPoliciesPage never sends the switcher org as orgId (review round)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    orgState.value = { currentOrgId: ORG_A, organizations: [{ id: ORG_A, name: 'Org A' }, { id: ORG_B, name: 'Org B' }] };
  });

  it('the list and both count reads opt out of the ambient orgId injection', async () => {
    window.location.hash = `#org=${ORG_B}`;
    routeFetch(() => page(rows(1), 1));
    render(<ConfigurationPoliciesPage />);
    await inTable.findAllByTestId(ROW);
    const reads = fetchWithAuthMock.mock.calls.filter(([url]) => String(url).startsWith('/configuration-policies?'));
    expect(reads.length).toBeGreaterThanOrEqual(3);
    for (const [, init] of reads) expect(init).toEqual({ skipOrgIdInjection: true });
  });

  it('with that option the real orgId injection adds nothing', async () => {
    const { applyOrgId } = await vi.importActual<typeof import('../../stores/auth')>('../../stores/auth');
    const url = `/configuration-policies?page=1&limit=25&appliesToOrgId=${ORG_B}`;
    expect(applyOrgId(url, { skipOrgIdInjection: true, ambient: ORG_A })).not.toContain('orgId=' + ORG_A);
    // Without it, the switcher's org would be added and ANDed by the API.
    expect(applyOrgId(url, { ambient: ORG_A })).toContain(`orgId=${ORG_A}`);
  });
});

describe('ConfigurationPoliciesPage for a user who may not write policies', () => {
  it('offers an organization user no change to a policy of the MSP, and every change to their own', async () => {
    authState.user = { permissions: [{ resource: 'devices', action: 'write' }] };
    viewer.claims = { scope: 'organization', orgId: ORG_A, partnerId: null };
    list([
      { id: 'p-1', name: 'From the MSP', status: 'active', orgId: null, partnerId: 'x', updatedAt: '2026-01-01T00:00:00Z' },
      { id: 'p-2', name: 'Own', status: 'active', orgId: ORG_A, partnerId: null, updatedAt: '2026-01-01T00:00:00Z' },
    ]);
    render(<ConfigurationPoliciesPage />);
    const [msp, own] = await inTable.findAllByTestId(ROW);
    await within(own!).findByTestId('config-policy-edit-button');
    for (const id of ['config-policy-edit-button', 'config-policy-delete-button', 'config-policy-row-more']) {
      expect(within(msp!).queryByTestId(id), id).toBeNull();
      expect(within(own!).getByTestId(id), id).toBeInTheDocument();
    }
    viewer.claims = { scope: 'partner', orgId: null, partnerId: 'partner-1' };
    authState.user = null;
  });

  it('offers no Edit and no Delete in a row; the name still opens the policy', async () => {
    authState.user = { permissions: [{ resource: 'devices', action: 'read' }] };
    list([{ id: 'p-1', name: 'Baseline', status: 'active', orgId: null, partnerId: 'x', updatedAt: '2026-01-01T00:00:00Z' }]);
    const viewer = render(<ConfigurationPoliciesPage />);
    expect((await inTable.findByText('Baseline')).closest('a')).toHaveAttribute('href', '/configuration-policies/p-1');
    expect(screen.queryByTestId('config-policy-edit-button')).toBeNull();
    expect(screen.queryByTestId('config-policy-delete-button')).toBeNull();
    viewer.unmount();

    authState.user = { permissions: [{ resource: 'devices', action: 'write' }] };
    render(<ConfigurationPoliciesPage />);
    expect(await inTable.findByTestId('config-policy-edit-button')).toBeInTheDocument();
    expect(inTable.getByTestId('config-policy-delete-button')).toBeInTheDocument();
    authState.user = null;
  });

  const list = (rows: unknown[]) =>
    fetchWithAuthMock.mockResolvedValue({ ok: true, json: async () => ({ data: rows, pagination: { page: 1, limit: 25, total: rows.length } }) });
  const newLinks = () => [...document.querySelectorAll('a[href="/configuration-policies/new"]')];

  it('does not offer New Policy, in the header or in the empty list', async () => {
    authState.user = { permissions: [{ resource: 'devices', action: 'read' }] };
    list([]);
    const viewer = render(<ConfigurationPoliciesPage />);
    expect(await screen.findByTestId('config-policies-empty')).toBeInTheDocument();
    expect(newLinks()).toEqual([]);
    viewer.unmount();

    authState.user = { permissions: [{ resource: 'devices', action: 'write' }] };
    render(<ConfigurationPoliciesPage />);
    expect(await screen.findByTestId('config-policies-empty')).toBeInTheDocument();
    expect(newLinks()).toHaveLength(2);
    authState.user = null;
  });
});

describe('ConfigurationPoliciesPage shows only the rows of the question it asked last', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
  });
  const orgs = [{ id: ORG_A, name: 'Org A' }, { id: ORG_B, name: 'Org B' }];

  it('takes the rows of the former organization away while the new ones load', async () => {
    orgState.value = { currentOrgId: ORG_A, organizations: orgs };
    let answer: (r: RouteResult) => void = () => {};
    routeFetch((q) => {
      if (q.get('limit') === '1') return page([], 1);
      return q.get('appliesToOrgId') === ORG_B ? new Promise<RouteResult>((resolve) => { answer = resolve; }) : page(rows(2, 'Of A'), 60);
    });
    const view = render(<ConfigurationPoliciesPage />);
    await inTable.findByText('Of A 1');
    orgState.value = { currentOrgId: ORG_B, organizations: orgs };
    view.rerender(<ConfigurationPoliciesPage />);
    expect(screen.queryByText('Of A 1')).toBeNull();
    expect(screen.queryByTestId('config-policy-delete-button')).toBeNull();
    expect(await screen.findByTestId('config-policies-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('config-policy-pager')).toBeNull();
    answer(page(rows(1, 'Of B'), 1));
    expect(await inTable.findByText('Of B 1')).toBeInTheDocument();
  });

  it('keeps the pager, and the focus on it, while another page of the same list loads', async () => {
    const user = userEvent.setup();
    orgState.value = { currentOrgId: null, organizations: [] };
    let answer: (r: RouteResult) => void = () => {};
    routeFetch((q) => (q.get('page') === '2' ? new Promise<RouteResult>((resolve) => { answer = resolve; }) : page(rows(25, 'First'), 60)));
    render(<ConfigurationPoliciesPage />);
    await inTable.findByText('First 1');
    const next = screen.getByTestId('config-policy-pager-next');
    await user.click(next);
    expect(screen.queryByText('First 1')).toBeNull();
    expect(screen.getByTestId('config-policy-pager-next')).toBe(next);
    expect(next).toHaveFocus();
    answer(page(rows(25, 'Second'), 60, 2));
    expect(await inTable.findByText('Second 1')).toBeInTheDocument();
  });

  it('keeps the rows when the same list is read again', async () => {
    const user = userEvent.setup();
    orgState.value = { currentOrgId: null, organizations: [] };
    routeFetch(() => page(rows(1), 1));
    render(<ConfigurationPoliciesPage />);
    await user.click(await inTable.findByTestId('config-policy-row-more'));
    await user.click(await screen.findByTestId('config-policy-row-deactivate'));
    routeFetch((q) => (q.has('page') ? new Promise<RouteResult>(() => {}) : page([], 0)));
    const base = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation((url: string, init?: { method?: string }) =>
      init?.method === 'PATCH' ? Promise.resolve(respond({ body: {} })) : base(url, init));
    const reads = mainCalls().length;
    await user.click(await screen.findByTestId('config-policy-deactivate-confirm'));
    await waitFor(() => expect(mainCalls().length).toBeGreaterThan(reads));
    expect(inTable.getByText('Policy 1')).toBeInTheDocument();
  });
});

describe('ConfigurationPoliciesPage for a person who is limited to some sites', () => {
  const own = { ...POLICY, id: 'p-own', name: 'Own', orgId: ORG_A };
  const msp = { ...POLICY, id: 'p-msp', name: 'From the MSP', orgId: null };
  // These rows do not say who may change them, so the page has to know it from the session.
  let me: () => Promise<unknown>;
  const asked = () => fetchWithAuthMock.mock.calls.map(([url]) => String(url)).filter((url) => url === '/users/me' || /^\/configuration-policies\/p-/.test(url));
  const CHANGES = ['config-policy-edit-button', 'config-policy-delete-button', 'config-policy-copy-button', 'config-policy-row-more'];
  const newLinks = () => document.querySelectorAll('a[href="/configuration-policies/new"]');

  beforeEach(() => {
    vi.clearAllMocks();
    runLogoutHooks();
    window.location.hash = '';
    orgState.value = { currentOrgId: ORG_A, organizations: [{ id: ORG_A, name: 'Org A' }] };
    authState.user = { permissions: [{ resource: 'devices', action: 'write' }] };
    viewer.claims = { scope: 'organization', orgId: ORG_A, partnerId: null };
    me = async () => respond({ body: { siteRestricted: true } });
    routeFetch(() => page([msp, own], 2));
    const base = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation((url: string, init?: object) => (url === '/users/me' ? me() : base(url, init)));
  });
  afterEach(() => {
    viewer.claims = { scope: 'partner', orgId: null, partnerId: 'partner-1' };
    authState.user = null;
  });

  it('offers no change and no new policy, and says why', async () => {
    render(<ConfigurationPoliciesPage />);
    expect(await screen.findByTestId('config-policies-site-limited')).toHaveTextContent('configurationPoliciesPage.siteLimited');
    expect(await inTable.findAllByTestId(ROW)).toHaveLength(2);
    for (const id of CHANGES) expect(screen.queryByTestId(id), id).toBeNull();
    expect(newLinks()).toHaveLength(0);
    expect(asked()).toEqual(['/users/me']);
  });

  it('offers nothing before the list is there', async () => {
    me = () => new Promise(() => {});
    let answer: () => void = () => {};
    const base = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation((url: string, init?: object) => (url === '/users/me' ? me() : new Promise((resolve) => {
      const before = answer;
      answer = () => { before(); resolve(base(url, init)); };
    })));
    render(<ConfigurationPoliciesPage />);
    expect(newLinks()).toHaveLength(0);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledWith('/users/me'));
    act(() => answer());
    await waitFor(() => expect(newLinks().length).toBeGreaterThan(0));
  });

  it('takes back what it offered, and an open question, when the limit becomes known late', async () => {
    const user = userEvent.setup();
    let answer: (r: unknown) => void = () => {};
    me = () => new Promise((resolve) => { answer = resolve; });
    render(<ConfigurationPoliciesPage />);
    await user.click((await inTable.findAllByTestId('config-policy-delete-button'))[0]!);
    expect(screen.getByTestId('config-policy-delete-modal')).toBeInTheDocument();
    answer(respond({ body: { siteRestricted: true } }));
    expect(await screen.findByTestId('config-policies-site-limited')).toBeInTheDocument();
    expect(screen.queryByTestId('config-policy-delete-modal')).toBeNull();
    expect(screen.queryByTestId('config-policy-edit-button')).toBeNull();
    expect(newLinks()).toHaveLength(0);
  });

  it('offers every change to a person without the limit', async () => {
    me = async () => respond({ body: { siteRestricted: false } });
    render(<ConfigurationPoliciesPage />);
    expect(await inTable.findByTestId('config-policy-edit-button')).toBeInTheDocument();
    expect(screen.queryByTestId('config-policies-site-limited')).toBeNull();
    expect(newLinks().length).toBeGreaterThan(0);
  });

  it('leaves it to the server when that cannot be read', async () => {
    me = async () => respond({ status: 500, body: {} });
    render(<ConfigurationPoliciesPage />);
    expect(await inTable.findByTestId('config-policy-edit-button')).toBeInTheDocument();
  });

  it('asks nothing for a person of the MSP, who has no such limit', async () => {
    viewer.claims = { scope: 'partner', orgId: null, partnerId: 'partner-1' };
    render(<ConfigurationPoliciesPage />);
    expect((await inTable.findAllByTestId('config-policy-edit-button')).length).toBeGreaterThan(0);
    expect(asked()).toEqual([]);
  });
});

describe('ConfigurationPoliciesPage order and feature filter', () => {
  const header = (name: string) => inTable.getByRole('columnheader', { name: new RegExp(name) });
  const sortBy = (column: string) => inTable.getByTestId(`config-policies-table-sort-${column}`);
  const sortOf = (q: URLSearchParams) => [q.get('sort'), q.get('order')];

  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    orgState.value = { currentOrgId: null, organizations: [] };
    authState.user = null;
  });

  it('a click on a head asks the server for that order, from page 1, and a second one turns it round', async () => {
    const user = userEvent.setup();
    window.location.hash = '#page=3';
    routeFetch((q) => page(rows(25), 137, Number(q.get('page'))));
    render(<ConfigurationPoliciesPage />);
    await inTable.findAllByTestId(ROW);
    expect(mainCalls().at(-1)!.has('sort')).toBe(false);

    await user.click(sortBy('name'));
    await waitFor(() => expect(sortOf(mainCalls().at(-1)!)).toEqual(['name', 'asc']));
    expect(mainCalls().at(-1)!.get('page')).toBe('1');
    expect(parseListHash(window.location.hash)).toMatchObject({ page: 1, sort: { key: 'name', dir: 'asc' } });
    expect(header('common:labels.name')).toHaveAttribute('aria-sort', 'ascending');

    await user.click(sortBy('name'));
    await waitFor(() => expect(sortOf(mainCalls().at(-1)!)).toEqual(['name', 'desc']));
    expect(header('common:labels.name')).toHaveAttribute('aria-sort', 'descending');
  });

  it('offers an order for the name, the status, who manages it and the last change, and for no other column', async () => {
    const user = userEvent.setup();
    routeFetch(() => page(rows(2), 2));
    render(<ConfigurationPoliciesPage />);
    await inTable.findAllByTestId(ROW);
    const heads = inTable.getAllByTestId(/^config-policies-table-sort-/).map((head) => head.getAttribute('data-testid'));
    expect(heads).toEqual(['name', 'status', 'managedBy', 'updated'].map((id) => `config-policies-table-sort-${id}`));
    await user.click(sortBy('managedBy'));
    await waitFor(() => expect(sortOf(mainCalls().at(-1)!)).toEqual(['owner', 'asc']));
    await user.click(sortBy('updated'));
    await waitFor(() => expect(sortOf(mainCalls().at(-1)!)).toEqual(['updatedAt', 'asc']));
  });

  it('on a phone the order is chosen above the cards, and can be taken back', async () => {
    const user = userEvent.setup();
    routeFetch(() => page(rows(2), 2));
    render(<ConfigurationPoliciesPage />);
    const select = await screen.findByTestId('config-policies-cards-sort');
    await user.selectOptions(select, 'status:desc');
    await waitFor(() => expect(sortOf(mainCalls().at(-1)!)).toEqual(['status', 'desc']));
    await user.selectOptions(screen.getByTestId('config-policies-cards-sort'), '');
    await waitFor(() => expect(mainCalls().at(-1)!.has('sort')).toBe(false));
    expect(window.location.hash).not.toContain('sort');
  });

  it('keeps the head, the focus and the rows in place while the new order loads', async () => {
    const user = userEvent.setup();
    let answer: (r: RouteResult) => void = () => {};
    routeFetch((q) => (q.has('sort') ? new Promise<RouteResult>((resolve) => { answer = resolve; }) : page(rows(2, 'Before'), 2)));
    render(<ConfigurationPoliciesPage />);
    await inTable.findByText('Before 1');
    const head = sortBy('name');
    await user.click(head);
    expect(inTable.getByText('Before 1')).toBeInTheDocument();
    expect(screen.getByTestId('config-policies-table')).toHaveAttribute('aria-busy', 'true');
    expect(sortBy('name')).toBe(head);
    expect(head).toHaveFocus();
    answer(page(rows(2, 'After'), 2));
    expect(await inTable.findByText('After 1')).toBeInTheDocument();
    expect(screen.getByTestId('config-policies-table')).not.toHaveAttribute('aria-busy');
  });

  it('until the new order is there, the numbers are those of the rows on screen, and nobody turns the page', async () => {
    const user = userEvent.setup();
    window.location.hash = '#page=3';
    let answer: (r: RouteResult) => void = () => {};
    routeFetch((q) => (q.has('sort') ? new Promise<RouteResult>((resolve) => { answer = resolve; }) : page(rows(5, 'Last'), 55, Number(q.get('page')))));
    render(<ConfigurationPoliciesPage />);
    await inTable.findByText('Last 1');
    const range = screen.getByTestId('config-policy-range-summary').textContent;
    expect(range).toContain('51 55 55');
    await user.click(sortBy('name'));
    expect(screen.getByTestId('config-policy-range-summary').textContent).toBe(range);
    expect(screen.getByTestId('config-policies-cards').closest('[aria-busy="true"]')).not.toBeNull();
    await user.click(screen.getByTestId('config-policy-pager-prev'));
    expect(parseListHash(window.location.hash).page).toBe(1);
    answer(page(rows(25, 'Sorted'), 55));
    await inTable.findByText('Sorted 1');
    expect(screen.getByTestId('config-policy-range-summary')).toHaveTextContent('1 25 55');
    expect(screen.getByTestId('config-policies-cards').closest('[aria-busy="true"]')).toBeNull();
  });

  it('another order does not count the policies again; another filter does', async () => {
    const user = userEvent.setup();
    routeFetch((q) => page(rows(2), q.get('status') === 'active' ? 7 : 9));
    render(<ConfigurationPoliciesPage />);
    await waitFor(() => expect(screen.getByTestId('config-policies-active-count')).toHaveTextContent('7'));
    const counted = countCalls().length;
    await user.click(sortBy('name'));
    expect(screen.getByTestId('config-policies-active-count')).toHaveTextContent('7');
    expect(screen.getByTestId('config-policies-total-count')).toHaveTextContent('9');
    await waitFor(() => expect(mainCalls().at(-1)!.has('sort')).toBe(true));
    expect(countCalls()).toHaveLength(counted);
    await user.selectOptions(screen.getByTestId('config-policy-feature-filter'), 'patch');
    await waitFor(() => expect(countCalls()).toHaveLength(counted + 2));
  });

  it('a count that arrives after the order changed is still shown', async () => {
    const user = userEvent.setup();
    const counts: (() => void)[] = [];
    routeFetch((q) => (q.get('limit') === '1' ? new Promise<RouteResult>((resolve) => { counts.push(() => resolve(page([], 4))); }) : page(rows(2), 2)));
    render(<ConfigurationPoliciesPage />);
    await inTable.findAllByTestId(ROW);
    await user.click(sortBy('name'));
    await waitFor(() => expect(mainCalls().at(-1)!.has('sort')).toBe(true));
    counts.forEach((send) => send());
    await waitFor(() => expect(screen.getByTestId('config-policies-active-count')).toHaveTextContent('4'));
  });

  it('an order that cannot be read says so in place of the old rows, and Retry asks for it again', async () => {
    const user = userEvent.setup();
    let fail = true;
    routeFetch((q) => (q.has('sort') && fail ? { status: 500, body: {} } : page(rows(2, q.has('sort') ? 'Sorted' : 'Before'), 2)));
    render(<ConfigurationPoliciesPage />);
    await inTable.findByText('Before 1');
    await user.click(sortBy('name'));
    const failed = await screen.findByTestId('config-policies-failed');
    expect(screen.queryByText('Before 1')).toBeNull();
    fail = false;
    await user.click(within(failed).getByRole('button'));
    expect(await inTable.findByText('Sorted 1')).toBeInTheDocument();
    expect(sortOf(mainCalls().at(-1)!)).toEqual(['name', 'asc']);
  });

  it('a late answer of the former order does not replace the newer one', async () => {
    const user = userEvent.setup();
    const answers: Record<string, (r: RouteResult) => void> = {};
    routeFetch((q) => (q.has('sort') ? new Promise<RouteResult>((resolve) => { answers[q.get('order')!] = resolve; }) : page(rows(1, 'First'), 1)));
    render(<ConfigurationPoliciesPage />);
    await inTable.findByText('First 1');
    await user.click(sortBy('name'));
    await user.click(sortBy('name'));
    await waitFor(() => expect(answers.desc).toBeDefined());
    answers.desc!(page(rows(1, 'Down'), 1));
    await inTable.findByText('Down 1');
    answers.asc!(page(rows(1, 'Up'), 1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(inTable.getByText('Down 1')).toBeInTheDocument();
  });

  it('the feature filter asks the server, from page 1, and the cards count the same policies', async () => {
    const user = userEvent.setup();
    window.location.hash = '#page=2&sort=name.desc';
    routeFetch((q) => page(rows(25), 60, Number(q.get('page'))));
    render(<ConfigurationPoliciesPage />);
    await inTable.findAllByTestId(ROW);
    await user.selectOptions(screen.getByTestId('config-policy-feature-filter'), 'patch');
    await waitFor(() => expect(mainCalls().at(-1)!.get('featureType')).toBe('patch'));
    expect(mainCalls().at(-1)!.get('page')).toBe('1');
    expect(sortOf(mainCalls().at(-1)!)).toEqual(['name', 'desc']);
    expect(countCalls().slice(-2).map((q) => [q.get('status'), q.get('featureType')])).toEqual([['active', 'patch'], ['inactive', 'patch']]);
    // Which row comes first does not matter to a number.
    expect(countCalls().every((q) => !q.has('sort'))).toBe(true);
    expect(parseListHash(window.location.hash)).toMatchObject({ feature: 'patch', page: 1, sort: { key: 'name', dir: 'desc' } });
    // A card keeps both.
    const active = screen.getByTestId('config-policies-active-card') as HTMLAnchorElement;
    expect(parseListHash(new URL(active.href).hash)).toMatchObject({ status: 'active', feature: 'patch', sort: { key: 'name', dir: 'desc' } });
  });

  it('opens an address with an order and a feature as it was left', async () => {
    window.location.hash = '#feature=backup&sort=status.desc&page=2';
    routeFetch((q) => page(rows(25), 60, Number(q.get('page'))));
    render(<ConfigurationPoliciesPage />);
    await inTable.findAllByTestId(ROW);
    for (const q of mainCalls()) {
      expect([q.get('featureType'), ...sortOf(q), q.get('page')]).toEqual(['backup', 'status', 'desc', '2']);
    }
    expect(screen.getByTestId('config-policy-feature-filter')).toHaveValue('backup');
    expect(header('common:labels.status')).toHaveAttribute('aria-sort', 'descending');
  });

  it('an address with an unknown column and feature shows the normal list', async () => {
    window.location.hash = '#feature=nonsense&sort=secret.asc';
    routeFetch(() => page(rows(2), 2));
    render(<ConfigurationPoliciesPage />);
    expect(await inTable.findAllByTestId(ROW)).toHaveLength(2);
    expect([...mainCalls().at(-1)!.keys()]).toEqual(['page', 'limit']);
    expect(screen.getByTestId('config-policy-feature-filter')).toHaveValue('all');
  });

  it('no policy with the feature: says that none matches, and Clear filters keeps the order', async () => {
    const user = userEvent.setup();
    window.location.hash = '#feature=pam&sort=name.asc';
    routeFetch((q) => (q.has('featureType') ? page([], 0) : page(rows(2), 2)));
    render(<ConfigurationPoliciesPage />);
    await user.click(await screen.findByTestId('config-policies-no-match-clear-filters'));
    expect(await inTable.findAllByTestId(ROW)).toHaveLength(2);
    expect(mainCalls().at(-1)!.has('featureType')).toBe(false);
    expect(sortOf(mainCalls().at(-1)!)).toEqual(['name', 'asc']);
  });
});

describe('ConfigurationPoliciesPage reads from the list who may change a policy', () => {
  const MSP_REASON = 'policyHeader.readOnly.msp_managed_org_user.message';
  const own = { ...POLICY, id: 'p-own', name: 'Own', orgId: ORG_A, access: { canEdit: true, reason: null } };
  const msp = { ...POLICY, id: 'p-msp', name: 'From the MSP', orgId: null, access: { canEdit: false, reason: 'msp_managed_org_user' } };
  const detailReads = () => fetchWithAuthMock.mock.calls.map(([url]) => String(url)).filter((url) => /^\/configuration-policies\/p-/.test(url));

  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    orgState.value = { currentOrgId: ORG_A, organizations: [{ id: ORG_A, name: 'Org A' }] };
    authState.user = { permissions: [{ resource: 'devices', action: 'write' }] };
    viewer.claims = { scope: 'organization', orgId: ORG_A, partnerId: null };
  });
  afterEach(() => {
    viewer.claims = { scope: 'partner', orgId: null, partnerId: 'partner-1' };
    authState.user = null;
  });

  it('a policy they may not change offers no action that the server refuses, and says why', async () => {
    const user = userEvent.setup();
    routeFetch(() => page([msp, own], 2));
    render(<ConfigurationPoliciesPage />);
    const [mspRow, ownRow] = await inTable.findAllByTestId(ROW);
    expect(await within(ownRow!).findByTestId('config-policy-edit-button')).toBeInTheDocument();
    expect(within(ownRow!).queryByTestId('config-policy-view-only')).toBeNull();
    for (const id of ['config-policy-edit-button', 'config-policy-delete-button', 'config-policy-row-more']) {
      expect(within(mspRow!).queryByTestId(id), id).toBeNull();
    }
    await user.click(within(mspRow!).getByTestId('config-policy-view-only'));
    const items = within(await screen.findByRole('menu')).getAllByRole('menuitem');
    expect(items.map((item) => item.getAttribute('data-testid'))).toEqual(['edit', 'deactivate', 'delete'].map((id) => `config-policy-view-only-${id}`));
    for (const item of items) {
      expect(item).toHaveAttribute('aria-disabled', 'true');
      expect(item).toHaveAccessibleDescription(expect.stringContaining(MSP_REASON));
    }
    await user.click(items[2]!);
    expect(screen.queryByTestId('config-policy-delete-modal')).toBeNull();
  });

  it('believes the answer of the server over its own rule', async () => {
    viewer.claims = { scope: 'partner', orgId: null, partnerId: 'partner-1' };
    routeFetch(() => page([{ ...msp, access: { canEdit: false, reason: 'msp_managed_limited_access' } }], 1));
    render(<ConfigurationPoliciesPage />);
    expect(await inTable.findByTestId('config-policy-view-only')).toBeInTheDocument();
    expect(screen.queryByTestId('config-policy-edit-button')).toBeNull();
  });

  it('a limit to some sites is read from the list, without asking for a policy', async () => {
    routeFetch(() => page([msp, { ...own, access: { canEdit: false, reason: 'site_restricted' } }], 2));
    render(<ConfigurationPoliciesPage />);
    expect(await screen.findByTestId('config-policies-site-limited')).toBeInTheDocument();
    expect(document.querySelectorAll('a[href="/configuration-policies/new"]')).toHaveLength(0);
    expect(screen.queryByTestId('config-policy-edit-button')).toBeNull();
    expect(detailReads()).toEqual([]);
  });

  it('remembers the limit on a page that holds only policies of the MSP, and forgets it when the list says so', async () => {
    const user = userEvent.setup();
    let limited = true;
    const ofOwn = () => ({ ...own, access: limited ? { canEdit: false, reason: 'site_restricted' } : { canEdit: true, reason: null } });
    routeFetch((q) => page(q.get('status') === 'archived' ? [msp] : [msp, ofOwn()], 2));
    render(<ConfigurationPoliciesPage />);
    await screen.findByTestId('config-policies-site-limited');
    await user.selectOptions(screen.getByTestId('config-policy-status-filter'), 'archived');
    await waitFor(() => expect(inTable.getAllByTestId(ROW)).toHaveLength(1));
    expect(screen.getByTestId('config-policies-site-limited')).toBeInTheDocument();
    limited = false;
    await user.selectOptions(screen.getByTestId('config-policy-status-filter'), 'all');
    expect(await inTable.findByTestId('config-policy-edit-button')).toBeInTheDocument();
    expect(screen.queryByTestId('config-policies-site-limited')).toBeNull();
  });

  it('a row that cannot be understood does not take the known limit away', async () => {
    runLogoutHooks();
    const rows = () => page([{ ...own, access: 'later' }], 1);
    routeFetch(rows);
    const lists = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation((url: string, init?: object) => (url === '/users/me' ? Promise.resolve(respond({ body: { siteRestricted: true } })) : lists(url, init)));
    render(<ConfigurationPoliciesPage />);
    expect(await screen.findByTestId('config-policies-site-limited')).toBeInTheDocument();
    await inTable.findAllByTestId(ROW);
    expect(screen.getByTestId('config-policies-site-limited')).toBeInTheDocument();
    expect(document.querySelectorAll('a[href="/configuration-policies/new"]')).toHaveLength(0);
  });

  it('asks for no policy either when the list says that there is no such limit', async () => {
    routeFetch(() => page([msp, own], 2));
    render(<ConfigurationPoliciesPage />);
    expect(await inTable.findByTestId('config-policy-edit-button')).toBeInTheDocument();
    expect(detailReads()).toEqual([]);
  });

  it('a role that may only view says so once, above the list', async () => {
    authState.user = { permissions: [{ resource: 'devices', action: 'read' }] };
    routeFetch(() => page([msp, own], 2));
    render(<ConfigurationPoliciesPage />);
    await inTable.findAllByTestId(ROW);
    expect(screen.getByTestId('config-policies-view-only')).toHaveTextContent('policyHeader.readOnly.no_write_permission.message');
    expect(screen.queryByTestId('config-policy-view-only')).toBeNull();
  });
});
