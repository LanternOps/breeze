import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '../../lib/i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { guardUnsavedWork } from '@/lib/unsavedWork';
import OrgSwitcher, { getOrgSwitchRedirect } from './OrgSwitcher';

const {
  selectOrganizationMock,
  selectAllOrgsMock,
  fetchOrganizationsMock,
  waitForPendingRefreshMock,
  navigateToMock,
  recordRecentOrgMock,
  summaryLookupMock,
  showToastMock,
  mockStoreRef,
  jwtClaimsRef,
} = vi.hoisted(() => ({
  navigateToMock: vi.fn().mockResolvedValue('soft'),
  recordRecentOrgMock: vi.fn(),
  summaryLookupMock: vi.fn(),
  showToastMock: vi.fn(),
  selectOrganizationMock: vi.fn(),
  selectAllOrgsMock: vi.fn(),
  fetchOrganizationsMock: vi.fn(),
  waitForPendingRefreshMock: vi.fn().mockResolvedValue(undefined),
  mockStoreRef: { current: null as any },
  jwtClaimsRef: { current: null as any },
}));

// The context-switch handler awaits waitForPendingRefresh() before navigating
// so an in-flight /auth/refresh can't be interrupted (the #950 login-bounce
// race, fixed in #953/#956/#958). Mock it to resolve immediately here.
vi.mock('@/stores/auth', () => ({
  waitForPendingRefresh: waitForPendingRefreshMock
}));

vi.mock('@/lib/authScope', () => ({ useJwtClaims: () => jwtClaimsRef.current }));

// The switch is a soft (view-transition) navigation now, never a reload.
vi.mock('@/lib/navigation', () => ({ navigateTo: navigateToMock }));
vi.mock('@/components/shared/Toast', () => ({ showToast: showToastMock }));
vi.mock('@/lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({ permissions: [{ resource: '*', action: '*' }], can: () => true }),
}));
vi.mock('./useOrgSummaryCache', () => ({ useOrgSummaryCache: summaryLookupMock }));

let mockStoreState: {
  currentOrgId: string | null;
  allOrgs: boolean;
  lastOrgId?: string | null;
  organizations: Array<{ id: string; partnerId: string; name: string; status: string; createdAt: string }>;
  isLoading: boolean;
  recentOrgIds: string[];
  serviceManagementMode: string;
};

vi.mock('@/stores/orgStore', () => {
  const buildStoreSnapshot = () => ({
    ...mockStoreRef.current,
    selectOrganization: selectOrganizationMock,
    selectAllOrgs: selectAllOrgsMock,
    fetchOrganizations: fetchOrganizationsMock,
    recordRecentOrg: recordRecentOrgMock,
  });
  const useOrgStore = vi.fn((selector?: (state: ReturnType<typeof buildStoreSnapshot>) => unknown) => {
    const snap = buildStoreSnapshot();
    return selector ? selector(snap) : snap;
  });
  (useOrgStore as unknown as { getState: () => ReturnType<typeof buildStoreSnapshot> }).getState = () => buildStoreSnapshot();
  return { useOrgStore };
});

function makeOrgs(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `org-${String.fromCharCode(97 + i)}`,
    partnerId: 'p1',
    name: `Org ${String.fromCharCode(65 + i)}`,
    status: 'active',
    createdAt: '2024-01-01',
  }));
}

function jwtClaims(scope: 'partner' | 'organization') {
  return { status: 'resolved', claims: { scope, orgId: null, partnerId: scope === 'partner' ? 'p1' : null } };
}

const originalMatchMedia = window.matchMedia;
function stubMatchMedia(matches: boolean) {
  window.matchMedia = vi.fn().mockReturnValue({
    matches,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
}

describe('getOrgSwitchRedirect', () => {
  it('redirects /devices/:id to /devices', () => {
    expect(getOrgSwitchRedirect('/devices/abc123')).toBe('/devices');
    expect(getOrgSwitchRedirect('/devices/abc123/')).toBe('/devices');
  });

  it('does not redirect from the device list itself', () => {
    expect(getOrgSwitchRedirect('/devices')).toBeNull();
    expect(getOrgSwitchRedirect('/devices/')).toBeNull();
  });

  it('does not redirect sibling device routes that share the prefix', () => {
    expect(getOrgSwitchRedirect('/devices/compare')).toBeNull();
    expect(getOrgSwitchRedirect('/devices/groups')).toBeNull();
  });

  it('does not redirect unrelated routes', () => {
    expect(getOrgSwitchRedirect('/')).toBeNull();
    expect(getOrgSwitchRedirect('/alerts/abc123')).toBeNull();
    expect(getOrgSwitchRedirect('/scripts/abc123')).toBeNull();
    expect(getOrgSwitchRedirect('/settings/organizations/abc123')).toBeNull();
  });
});

describe('OrgSwitcher (unified control)', () => {
  const originalLocation = window.location;

  beforeEach(() => {
    selectOrganizationMock.mockReset();
    selectAllOrgsMock.mockReset();
    fetchOrganizationsMock.mockReset();
    waitForPendingRefreshMock.mockClear();
    waitForPendingRefreshMock.mockResolvedValue(undefined);

    mockStoreState = {
      currentOrgId: 'org-a',
      allOrgs: false,
      organizations: makeOrgs(2),
      isLoading: false,
      recentOrgIds: [],
      serviceManagementMode: 'native'
    };
    jwtClaimsRef.current = jwtClaims('organization');
    recordRecentOrgMock.mockReset();
    summaryLookupMock.mockReset().mockReturnValue({ summary: undefined, status: 'idle' });
    showToastMock.mockReset();
    stubMatchMedia(true);
    mockStoreRef.current = mockStoreState;
  });

  function stubLocation(pathname: string) {
    const reloadMock = vi.fn();
    const hrefSetter = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      writable: true,
      value: {
        ...originalLocation,
        pathname,
        reload: reloadMock,
        set href(value: string) {
          hrefSetter(value);
        },
        get href() {
          return `http://localhost${pathname}`;
        }
      }
    });
    return { reloadMock, hrefSetter };
  }

  afterEach(() => {
    window.matchMedia = originalMatchMedia;
    Object.defineProperty(window, 'location', {
      configurable: true,
      writable: true,
      value: originalLocation
    });
  });

  function openDropdown() {
    const triggerButton = screen.getByTestId('org-switcher-trigger');
    fireEvent.click(triggerButton);
    return triggerButton;
  }

  function openDropdownAndClickOrg(orgName: string) {
    const triggerButton = openDropdown();
    const orgButtons = screen
      .getAllByRole('button')
      .filter((b) => b !== triggerButton && b.textContent?.includes(orgName));
    if (orgButtons.length === 0) {
      throw new Error(`No menu item for ${orgName} found`);
    }
    fireEvent.click(orgButtons[0]);
  }

  // #9027: a name click from a record page switches the working org and keeps
  // the user on the record instead of bouncing them to the (possibly empty)
  // list. Sub-item destinations keep their explicit targets.
  it.each(['/devices/abc123', '/organizations/org-z', '/tickets/t-1'])(
    'stays on the record when switching orgs by name from %s',
    async (path) => {
      const { reloadMock, hrefSetter } = stubLocation(path);

      render(<OrgSwitcher />);

      openDropdownAndClickOrg('Org B');

      expect(selectOrganizationMock).toHaveBeenCalledWith('org-b');
      // Navigation is gated behind await waitForPendingRefresh() (#950 race guard).
      await waitFor(() => expect(navigateToMock).toHaveBeenCalledWith(path, { replace: false }));
      expect(navigateToMock).not.toHaveBeenCalledWith('/devices', expect.anything());
      expect(reloadMock).not.toHaveBeenCalled();
      expect(hrefSetter).not.toHaveBeenCalled();
      expect(waitForPendingRefreshMock).toHaveBeenCalled();
    },
  );

  it('says that the organizations could not be loaded, and Retry asks again', async () => {
    mockStoreState = { ...mockStoreState, organizations: [], organizationsFailure: 'failed' } as typeof mockStoreState;
    mockStoreRef.current = mockStoreState;
    render(<OrgSwitcher />);
    fireEvent.click(screen.getByTestId('org-switcher-trigger'));
    expect(await screen.findByText('The organizations could not be loaded.')).toBeInTheDocument();
    expect(screen.queryByText('No organizations available')).toBeNull();
    fetchOrganizationsMock.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(fetchOrganizationsMock).toHaveBeenCalledTimes(1);
  });

  it('soft-navigates in place (no reload) when switching orgs from a non-detail page', async () => {
    const { reloadMock, hrefSetter } = stubLocation('/devices');

    render(<OrgSwitcher />);

    openDropdownAndClickOrg('Org B');

    expect(selectOrganizationMock).toHaveBeenCalledWith('org-b');
    await waitFor(() => expect(navigateToMock).toHaveBeenCalledWith('/devices', { replace: true }));
    expect(reloadMock).not.toHaveBeenCalled();
    expect(hrefSetter).not.toHaveBeenCalled();
    expect(waitForPendingRefreshMock).toHaveBeenCalled();
  });

  it('clears the switching spinner once the soft navigation settles (the island persists across it)', async () => {
    stubLocation('/devices');
    let settle: () => void = () => {};
    navigateToMock.mockImplementationOnce(() => new Promise<'soft'>((resolve) => { settle = () => resolve('soft'); }));

    render(<OrgSwitcher />);
    openDropdownAndClickOrg('Org B');

    const trigger = screen.getByTestId('org-switcher-trigger');
    await waitFor(() => expect(trigger).toHaveProperty('disabled', true));
    settle();
    await waitFor(() => expect(trigger).toHaveProperty('disabled', false));
  });

  it('does nothing when clicking the already-selected organization', () => {
    const { reloadMock, hrefSetter } = stubLocation('/devices/abc123');

    render(<OrgSwitcher />);

    openDropdownAndClickOrg('Org A');

    expect(selectOrganizationMock).not.toHaveBeenCalled();
    expect(selectAllOrgsMock).not.toHaveBeenCalled();
    expect(reloadMock).not.toHaveBeenCalled();
    expect(hrefSetter).not.toHaveBeenCalled();
    // #9027: no stay-on-record navigation either — nothing changed.
    expect(navigateToMock).not.toHaveBeenCalled();
  });

  it('opens on the breeze:open-org-switcher event and stops listening on unmount (#9318)', () => {
    stubLocation('/integrations');

    const { unmount } = render(<OrgSwitcher />);
    expect(screen.queryByTestId('org-option-all')).not.toBeInTheDocument();
    act(() => { window.dispatchEvent(new CustomEvent('breeze:open-org-switcher')); });
    expect(screen.getByTestId('org-option-all')).toBeInTheDocument();

    unmount();
    expect(() => window.dispatchEvent(new CustomEvent('breeze:open-org-switcher'))).not.toThrow();
  });

  it('renders a pinned "All organizations" fleet row with >1 org', () => {
    stubLocation('/devices');

    render(<OrgSwitcher />);
    openDropdown();

    const allRow = screen.getByTestId('org-option-all');
    expect(allRow.textContent).toContain('All organizations');
  });

  it('hides the fleet row for an org-scope user with a single org (their token cannot broaden)', () => {
    stubLocation('/devices');
    mockStoreState.organizations = makeOrgs(1);
    mockStoreRef.current = mockStoreState;

    render(<OrgSwitcher />);
    openDropdown();

    expect(screen.queryByTestId('org-option-all')).toBeNull();
  });

  it('offers the fleet row to a partner-scope user with a single org (#13077: partner-level audit rows)', () => {
    stubLocation('/devices');
    jwtClaimsRef.current = jwtClaims('partner');
    mockStoreState.organizations = makeOrgs(1);
    mockStoreRef.current = mockStoreState;

    render(<OrgSwitcher />);
    openDropdown();

    expect(screen.getByTestId('org-option-all')).toBeInTheDocument();
  });

  it('hides the fleet row for a partner-scope user with no orgs', () => {
    stubLocation('/devices');
    jwtClaimsRef.current = jwtClaims('partner');
    mockStoreState.organizations = [];
    mockStoreRef.current = mockStoreState;

    render(<OrgSwitcher />);
    openDropdown();

    expect(screen.queryByTestId('org-option-all')).toBeNull();
  });

  it('no longer renders the legacy Current/All-orgs scope pill', () => {
    stubLocation('/devices');

    render(<OrgSwitcher />);

    expect(screen.queryByTestId('org-scope-pill')).toBeNull();
    expect(screen.queryByTestId('org-scope-current')).toBeNull();
    expect(screen.queryByTestId('org-scope-all')).toBeNull();
  });

  it('clicking the fleet row clears the selection and soft-navigates', async () => {
    const { reloadMock } = stubLocation('/devices');

    render(<OrgSwitcher />);
    openDropdown();
    fireEvent.click(screen.getByTestId('org-option-all'));

    expect(selectAllOrgsMock).toHaveBeenCalled();
    await waitFor(() => expect(navigateToMock).toHaveBeenCalledWith('/devices', { replace: true }));
    expect(reloadMock).not.toHaveBeenCalled();
    expect(waitForPendingRefreshMock).toHaveBeenCalled();
  });

  it('clicking the fleet row while already in fleet view is a no-op', () => {
    const { reloadMock } = stubLocation('/devices');
    mockStoreState.currentOrgId = null;
    mockStoreState.allOrgs = true;
    mockStoreRef.current = mockStoreState;

    render(<OrgSwitcher />);
    openDropdown();
    fireEvent.click(screen.getByTestId('org-option-all'));

    expect(selectAllOrgsMock).not.toHaveBeenCalled();
    expect(reloadMock).not.toHaveBeenCalled();
  });

  it('label + data-scope reflect fleet view (explicit allOrgs)', () => {
    stubLocation('/devices');
    mockStoreState.currentOrgId = null;
    mockStoreState.allOrgs = true;
    mockStoreRef.current = mockStoreState;

    render(<OrgSwitcher />);

    expect(screen.getByTestId('org-switcher-label').textContent).toBe('All organizations');
    expect(screen.getByTestId('org-switcher-trigger').getAttribute('data-scope')).toBe('all');
  });

  it('label shows the org name and data-scope=org when one is selected', () => {
    stubLocation('/devices');

    render(<OrgSwitcher />);

    expect(screen.getByTestId('org-switcher-label').textContent).toBe('Org A');
    expect(screen.getByTestId('org-switcher-trigger').getAttribute('data-scope')).toBe('org');
  });

  it('keeps the org name in the mobile top bar, truncated rather than hidden (#9028)', () => {
    stubLocation('/devices');
    render(<OrgSwitcher />);
    const label = screen.getByTestId('org-switcher-label');
    expect(label.className).not.toMatch(/(^|\s)hidden(\s|$)/);
    expect(label.className).toContain('truncate');
  });

  it('trigger shrinks with its wrapper and the name collapses to icon-only on a phone (#11598)', () => {
    stubLocation('/devices');
    render(<OrgSwitcher />);
    // A <button> sizes to its content, not its container: without w-full/max-w-full
    // it stays at full text width and paints under the AI/docs icons.
    const trigger = screen.getByTestId('org-switcher-trigger');
    expect(trigger.className).toContain('w-full');
    expect(trigger.className).toContain('max-w-full');
    // Below sm the name stays in the accessible name (sr-only), not removed.
    expect(screen.getByTestId('org-switcher-label').className).toContain('max-sm:sr-only');
  });

  it('label shows the selection placeholder on a transient null (not fleet view)', () => {
    stubLocation('/devices');
    mockStoreState.currentOrgId = null;
    mockStoreState.allOrgs = false;
    mockStoreRef.current = mockStoreState;

    render(<OrgSwitcher />);

    expect(screen.getByTestId('org-switcher-label').textContent).toBe('Select organization');
  });

  it('keeps showing the user context on a catalog route (two-layer model: the page scope line explains the page)', () => {
    stubLocation('/scripts');

    render(<OrgSwitcher />);

    expect(screen.getByTestId('org-switcher-label').textContent).toBe('Org A');
    expect(screen.getByTestId('org-switcher-trigger')).not.toBeDisabled();
  });

  it('shows a search input for long org lists and filters by name', () => {
    stubLocation('/devices');
    mockStoreState.organizations = makeOrgs(8);
    mockStoreRef.current = mockStoreState;

    render(<OrgSwitcher />);
    openDropdown();

    const search = screen.getByTestId('org-switcher-search');
    fireEvent.change(search, { target: { value: 'Org H' } });

    // Scoped to the row: the pane now repeats the highlighted org's name.
    expect(within(screen.getByTestId('org-option-org-h')).getByText('Org H')).toBeInTheDocument();
    expect(screen.queryByText('Org B')).not.toBeInTheDocument();
    // The fleet row stays pinned regardless of the filter.
    expect(screen.getByTestId('org-option-all')).toBeInTheDocument();
  });

  it.each([['MacIntel', 'Cmd+O'], ['Win32', 'Ctrl+O'], ['Linux x86_64', 'Ctrl+O']])('on %s its title names %s', (platform, shortcut) => {
    stubLocation('/devices');
    const system = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue(platform);
    try {
      render(<OrgSwitcher />);
      expect(screen.getByTestId('org-switcher-trigger')).toHaveAttribute('title', `Select Organization (${shortcut})`);
    } finally {
      system.mockRestore();
    }
  });

  describe('the search field and the keyboard', () => {
    const openWithSearch = (query: string) => {
      mockStoreState.organizations = makeOrgs(8);
      mockStoreRef.current = mockStoreState;
      render(<OrgSwitcher />);
      openDropdown();
      const search = screen.getByTestId('org-switcher-search');
      search.focus();
      if (query) fireEvent.change(search, { target: { value: query } });
      return search;
    };

    it('Enter enters the first match', async () => {
      stubLocation('/alerts');
      fireEvent.keyDown(openWithSearch('org h'), { key: 'Enter' });
      await waitFor(() => expect(navigateToMock).toHaveBeenCalledWith('/alerts', { replace: true }));
      expect(selectOrganizationMock).toHaveBeenCalledWith('org-h');
      expect(screen.queryByTestId('org-switcher-panel')).toBeNull();
    });

    it('Enter enters the row that is marked: the first match, until the pointer moves to another', async () => {
      stubLocation('/alerts');
      const search = openWithSearch('org');
      // The list grew shorter under a pointer that rests: no row is marked by that.
      fireEvent.mouseEnter(screen.getByTestId('org-option-org-c'));
      expect(screen.getByTestId('org-option-org-a')).toHaveAttribute('data-highlighted', 'true');
      fireEvent.mouseMove(screen.getByTestId('org-option-org-c'));
      expect(screen.getByTestId('org-option-org-c')).toHaveAttribute('data-highlighted', 'true');
      fireEvent.keyDown(search, { key: 'Enter' });
      await waitFor(() => expect(selectOrganizationMock).toHaveBeenCalledWith('org-c'));
    });

    it('Enter on a record page stays on the record, as a click on the row does', async () => {
      stubLocation('/devices/abc123');
      fireEvent.keyDown(openWithSearch('Org H'), { key: 'Enter' });
      await waitFor(() => expect(navigateToMock).toHaveBeenCalledWith('/devices/abc123', { replace: false }));
    });

    it('Enter on the organization that is chosen already only closes the list', () => {
      stubLocation('/devices/abc123');
      fireEvent.keyDown(openWithSearch('Org A'), { key: 'Enter' });
      expect(screen.queryByTestId('org-switcher-panel')).toBeNull();
      expect(selectOrganizationMock).not.toHaveBeenCalled();
      expect(navigateToMock).not.toHaveBeenCalled();
      // Nothing else takes the focus of the field that went, as with Escape.
      expect(document.activeElement).toBe(screen.getByTestId('org-switcher-trigger'));
    });

    it.each([['no text', ''], ['only spaces', '  '], ['no match', 'zzz']])('Enter with %s does nothing', (_what, query) => {
      stubLocation('/alerts');
      fireEvent.keyDown(openWithSearch(query), { key: 'Enter' });
      expect(screen.getByTestId('org-switcher-panel')).toBeInTheDocument();
      expect(selectOrganizationMock).not.toHaveBeenCalled();
      expect(selectAllOrgsMock).not.toHaveBeenCalled();
    });

    // Safari reports the Enter that confirms a composition with key code 229 only.
    it.each([{ isComposing: true }, { keyCode: 229 }])('Enter that only confirms a composed text does nothing: %o', (composing) => {
      stubLocation('/alerts');
      fireEvent.keyDown(openWithSearch('Org H'), { key: 'Enter', ...composing });
      expect(selectOrganizationMock).not.toHaveBeenCalled();
    });

    it('a second Enter while it switches does nothing', async () => {
      stubLocation('/alerts');
      let settle: () => void = () => {};
      navigateToMock.mockImplementationOnce(() => new Promise<'soft'>((resolve) => { settle = () => resolve('soft'); }));
      fireEvent.keyDown(openWithSearch('Org H'), { key: 'Enter' });
      await waitFor(() => expect(navigateToMock).toHaveBeenCalledTimes(1));

      // The shortcut still opens the list while the trigger is disabled.
      fireEvent.keyDown(document, { key: 'o', metaKey: true });
      const again = screen.getByTestId('org-switcher-search');
      fireEvent.change(again, { target: { value: 'Org G' } });
      fireEvent.keyDown(again, { key: 'Enter' });
      expect(selectOrganizationMock).toHaveBeenCalledTimes(1);

      await act(async () => { settle(); });
      fireEvent.keyDown(again, { key: 'Enter' });
      await waitFor(() => expect(selectOrganizationMock).toHaveBeenLastCalledWith('org-g'));
    });

    it('asks before typed text is lost, and Stay keeps the organization', async () => {
      stubLocation('/alerts');
      const release = guardUnsavedWork({ dirty: () => true, question: () => 'Leave?' });
      const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
      try {
        fireEvent.keyDown(openWithSearch('Org H'), { key: 'Enter' });
        await waitFor(() => expect(ask).toHaveBeenCalledWith('Leave?'));
        expect(selectOrganizationMock).not.toHaveBeenCalled();
        expect(navigateToMock).not.toHaveBeenCalled();
        await waitFor(() => expect(screen.getByTestId('org-switcher-trigger')).toBeEnabled());
      } finally {
        ask.mockRestore();
        release();
      }
    });

    it('ArrowDown goes to the first match, not to "All organizations"', () => {
      stubLocation('/alerts');
      openWithSearch('Org H');
      fireEvent.keyDown(document, { key: 'ArrowDown' });
      expect(document.activeElement).toBe(screen.getByTestId('org-option-org-h'));
    });

    it('ArrowDown without text still starts at "All organizations"', () => {
      stubLocation('/alerts');
      openWithSearch('');
      fireEvent.keyDown(document, { key: 'ArrowDown' });
      expect(document.activeElement).toBe(screen.getByTestId('org-option-all'));
    });

    it('marks the match that Enter enters, also when the chosen organization matches too', () => {
      stubLocation('/alerts');
      mockStoreState.currentOrgId = 'org-c';
      openWithSearch('Org');
      expect(screen.getByTestId('org-option-org-a').getAttribute('data-highlighted')).toBe('true');
      expect(screen.getByTestId('org-option-org-c').getAttribute('data-highlighted')).toBeNull();
    });
  });

  it('shows an empty-filter message when nothing matches', () => {
    stubLocation('/devices');
    mockStoreState.organizations = makeOrgs(8);
    mockStoreRef.current = mockStoreState;

    render(<OrgSwitcher />);
    openDropdown();

    fireEvent.change(screen.getByTestId('org-switcher-search'), { target: { value: 'zzz' } });

    expect(screen.getByText('No organizations match')).toBeInTheDocument();
  });

  it('hides the search input for short org lists', () => {
    stubLocation('/devices');

    render(<OrgSwitcher />);
    openDropdown();

    expect(screen.queryByTestId('org-switcher-search')).toBeNull();
  });

  it('closes the dropdown with Escape and returns focus to the trigger', async () => {
    stubLocation('/devices');

    render(<OrgSwitcher />);

    const trigger = screen.getByTestId('org-switcher-trigger');
    fireEvent.click(trigger);
    expect(screen.getByTestId('org-switcher-panel')).toBeTruthy();

    fireEvent.keyDown(document, { key: 'Escape' });

    await waitFor(() => {
      expect(screen.queryByTestId('org-switcher-panel')).toBeNull();
    });
  });

  it('Cmd+O toggles the dropdown', () => {
    stubLocation('/devices');

    render(<OrgSwitcher />);

    expect(screen.queryByTestId('org-switcher-panel')).toBeNull();

    fireEvent.keyDown(document, { key: 'o', metaKey: true });
    expect(screen.getByTestId('org-switcher-panel')).toBeTruthy();

    fireEvent.keyDown(document, { key: 'o', metaKey: true });
    expect(screen.queryByTestId('org-switcher-panel')).toBeNull();
  });

  it('closes dropdown when clicking outside', async () => {
    stubLocation('/devices');

    render(<OrgSwitcher />);
    openDropdown();
    expect(screen.getByTestId('org-switcher-panel')).toBeTruthy();

    fireEvent.mouseDown(document.body);

    await waitFor(() => {
      expect(screen.queryByTestId('org-switcher-panel')).toBeNull();
    });
  });
  it('closes on a press into Help, which is a page in a frame', async () => {
    stubLocation('/devices');
    render(<><OrgSwitcher /><iframe title="Help" /></>);
    openDropdown();
    screen.getByTitle('Help').focus();
    fireEvent.blur(window);
    await waitFor(() => expect(screen.queryByTestId('org-switcher-panel')).toBeNull());
  });

  it('rows carry a status dot, not the badge', () => {
    stubLocation('/devices');
    mockStoreState.organizations[1].status = 'trial';
    render(<OrgSwitcher />);
    openDropdown();
    const row = screen.getByTestId('org-option-org-b');
    expect(within(row).getByTestId('org-status-dot').getAttribute('data-status')).toBe('trial');
    expect(within(row).queryByText('Trial')).toBeNull();
    expect(within(screen.getByTestId('org-option-org-a')).queryByTestId('org-status-dot')).toBeNull();
  });
  describe('Customer › Page columns (UI flow W02)', () => {
    it('opens with the current org highlighted and the pane showing it', () => {
      stubLocation('/devices');
      render(<OrgSwitcher />);
      openDropdown();
      expect(screen.getByTestId('org-option-org-a').getAttribute('data-highlighted')).toBe('true');
      expect(within(screen.getByTestId('org-switcher-pane')).getByText('Org A')).toBeTruthy();
      expect(screen.getByTestId('org-switcher-hint')).toBeTruthy();
      expect(summaryLookupMock).toHaveBeenLastCalledWith('org-a', true);
    });

    it('hovering a row moves the highlight and the pane follows', () => {
      stubLocation('/devices');
      render(<OrgSwitcher />);
      openDropdown();
      fireEvent.mouseMove(screen.getByTestId('org-option-org-b'));
      expect(within(screen.getByTestId('org-switcher-pane')).getByText('Org B')).toBeTruthy();
      expect(summaryLookupMock).toHaveBeenLastCalledWith('org-b', true);
    });

    it('Billing destination switches to the highlighted org and lands on its billing tab (no redirect bounce)', async () => {
      stubLocation('/devices/abc123');
      render(<OrgSwitcher />);
      openDropdown();
      fireEvent.mouseMove(screen.getByTestId('org-option-org-b'));
      fireEvent.click(screen.getByTestId('org-switcher-dest-billing'));

      expect(selectOrganizationMock).toHaveBeenCalledWith('org-b');
      expect(recordRecentOrgMock).toHaveBeenCalledWith('org-b');
      await waitFor(() =>
        expect(navigateToMock).toHaveBeenCalledWith('/organizations/org-b#billing', { replace: false }),
      );
      expect(screen.queryByTestId('org-switcher-panel')).toBeNull();
    });

    it("Devices destination calls applyOrgSwitch with '/devices'", async () => {
      stubLocation('/organizations/org-a');
      render(<OrgSwitcher />);
      openDropdown();
      fireEvent.mouseMove(screen.getByTestId('org-option-org-b'));
      fireEvent.click(screen.getByTestId('org-switcher-dest-devices'));
      expect(selectOrganizationMock).toHaveBeenCalledWith('org-b');
      await waitFor(() => expect(navigateToMock).toHaveBeenCalledWith('/devices', { replace: false }));
    });

    it('a destination for the current org is a plain navigation (no switch, no toast)', async () => {
      stubLocation('/devices');
      render(<OrgSwitcher />);
      openDropdown();
      fireEvent.click(screen.getByTestId('org-switcher-dest-sites'));
      await waitFor(() => expect(navigateToMock).toHaveBeenCalled());
      expect(navigateToMock.mock.calls[0][0]).toBe('/organizations/org-a#sites');
      expect(selectOrganizationMock).not.toHaveBeenCalled();
      expect(recordRecentOrgMock).not.toHaveBeenCalled();
      expect(showToastMock).not.toHaveBeenCalled();
    });

    it("a hash-only destination on the org's own record page sets the hash (the router does not fire hashchange)", async () => {
      stubLocation('/organizations/org-a');
      render(<OrgSwitcher />);
      openDropdown();
      fireEvent.click(screen.getByTestId('org-switcher-dest-sites'));
      // The stubbed location is a plain object, so the raw assigned value shows.
      await waitFor(() => expect(window.location.hash).toBe('sites'));
      expect(navigateToMock).not.toHaveBeenCalled();
      expect(selectOrganizationMock).not.toHaveBeenCalled();
      expect(showToastMock).not.toHaveBeenCalled();
    });

    it('keyboard: ArrowDown moves the highlight, ArrowRight enters the pane, ArrowLeft returns, activation navigates', async () => {
      stubLocation('/devices');
      render(<OrgSwitcher />);
      openDropdown();
      screen.getByTestId('org-option-org-a').focus();

      fireEvent.keyDown(document, { key: 'ArrowDown' });
      expect(document.activeElement).toBe(screen.getByTestId('org-option-org-b'));
      expect(within(screen.getByTestId('org-switcher-pane')).getByText('Org B')).toBeTruthy();

      fireEvent.keyDown(document, { key: 'ArrowRight' });
      expect(document.activeElement).toBe(screen.getByTestId('org-switcher-dest-overview'));
      fireEvent.keyDown(document, { key: 'ArrowDown' });
      expect(document.activeElement).toBe(screen.getByTestId('org-switcher-dest-devices'));
      fireEvent.keyDown(document, { key: 'ArrowLeft' });
      expect(document.activeElement).toBe(screen.getByTestId('org-option-org-b'));

      fireEvent.keyDown(document, { key: 'ArrowRight' });
      fireEvent.click(document.activeElement!);
      await waitFor(() =>
        expect(navigateToMock).toHaveBeenCalledWith('/organizations/org-b', { replace: false }),
      );
    });

    it('the list is one tab stop: only the highlighted row has tabIndex 0', () => {
      stubLocation('/devices');
      render(<OrgSwitcher />);
      openDropdown();
      expect(screen.getByTestId('org-option-org-a').tabIndex).toBe(0);
      expect(screen.getByTestId('org-option-org-b').tabIndex).toBe(-1);
      fireEvent.mouseMove(screen.getByTestId('org-option-org-b'));
      expect(screen.getByTestId('org-option-org-a').tabIndex).toBe(-1);
      expect(screen.getByTestId('org-option-org-b').tabIndex).toBe(0);
    });

    it('Recent lists the last switched-to orgs newest first, without the current org', () => {
      stubLocation('/devices');
      mockStoreState.organizations = makeOrgs(5);
      mockStoreState.recentOrgIds = ['org-a', 'org-c', 'org-b'];
      render(<OrgSwitcher />);
      openDropdown();
      const recent = within(screen.getByTestId('org-switcher-recent'));
      expect(recent.getAllByRole('button').map((b) => b.textContent)).toEqual(['Org C', 'Org B']);
      expect(screen.queryByTestId('org-recent-org-a')).toBeNull();
    });

    it('an org listed in Recent and in the main list is highlighted once (main row only)', () => {
      stubLocation('/devices');
      mockStoreState.recentOrgIds = ['org-b'];
      render(<OrgSwitcher />);
      openDropdown();
      fireEvent.mouseMove(screen.getByTestId('org-recent-org-b'));
      expect(document.querySelectorAll('[data-highlighted="true"]')).toHaveLength(1);
      expect(screen.getByTestId('org-option-org-b').getAttribute('data-highlighted')).toBe('true');
      expect(screen.getByTestId('org-recent-org-b').getAttribute('data-highlighted')).toBeNull();
    });

    it('Recent skips ids no longer in the list and hides while searching or empty', () => {
      stubLocation('/devices');
      mockStoreState.recentOrgIds = ['org-zzz', 'org-b'];
      const { unmount } = render(<OrgSwitcher />);
      openDropdown();
      const recent = within(screen.getByTestId('org-switcher-recent'));
      expect(recent.getAllByRole('button')).toHaveLength(1);
      expect(screen.getByTestId('org-recent-org-b')).toBeTruthy();
      unmount();

      mockStoreState.organizations = makeOrgs(8);
      render(<OrgSwitcher />);
      openDropdown();
      fireEvent.change(screen.getByTestId('org-switcher-search'), { target: { value: 'Org H' } });
      expect(screen.queryByTestId('org-switcher-recent')).toBeNull();
    });

    it('Recent is absent when there is nothing recent', () => {
      stubLocation('/devices');
      render(<OrgSwitcher />);
      openDropdown();
      expect(screen.queryByTestId('org-switcher-recent')).toBeNull();
    });

    it('a search that hides the highlighted org moves the highlight to the first match', () => {
      stubLocation('/devices');
      mockStoreState.organizations = makeOrgs(8);
      render(<OrgSwitcher />);
      openDropdown();
      fireEvent.change(screen.getByTestId('org-switcher-search'), { target: { value: 'Org H' } });
      expect(screen.getByTestId('org-option-org-h').getAttribute('data-highlighted')).toBe('true');
      expect(within(screen.getByTestId('org-switcher-pane')).getByText('Org H')).toBeTruthy();
    });

    it('narrow viewport renders a single column: no pane, no hint, rows still switch', async () => {
      stubLocation('/devices');
      stubMatchMedia(false);
      render(<OrgSwitcher />);
      openDropdownAndClickOrg('Org B');
      expect(selectOrganizationMock).toHaveBeenCalledWith('org-b');
      await waitFor(() => expect(navigateToMock).toHaveBeenCalled());
      expect(screen.queryByTestId('org-switcher-pane')).toBeNull();
      expect(screen.queryByTestId('org-switcher-hint')).toBeNull();
      expect(summaryLookupMock).toHaveBeenCalledWith(null, true);
    });
  });
});

describe('two customers whose names begin the same', () => {
  const NORTH = 'Association of Independent Municipal Waterworks, Northern Region';
  const SOUTH = 'Association of Independent Municipal Waterworks, Southern Region';

  function renderWith(currentOrgId: string | null) {
    stubMatchMedia(true);
    jwtClaimsRef.current = jwtClaims('partner');
    summaryLookupMock.mockReturnValue({ status: 'idle', summary: undefined });
    const [north, south] = makeOrgs(2);
    mockStoreRef.current = {
      currentOrgId, allOrgs: currentOrgId === null, isLoading: false, recentOrgIds: [], serviceManagementMode: 'native',
      organizations: [{ ...north, name: NORTH }, { ...south, name: SOUTH }],
    };
    render(<OrgSwitcher />);
  }
  afterEach(() => { window.matchMedia = originalMatchMedia; });

  it('shows the whole name in the list and in the head beside it', () => {
    renderWith(null);
    fireEvent.click(screen.getByTestId('org-switcher-trigger'));
    const names = [
      within(screen.getByTestId('org-option-org-b')).getByText(SOUTH),
      within(screen.getByTestId('org-switcher-pane')).getByText(NORTH),
    ];
    for (const name of names) {
      expect(name).toHaveClass('wrap-anywhere', 'min-w-0');
      expect(name).not.toHaveClass('truncate');
    }
  });

  it('gives the name in the top bar a title only while it is cut', () => {
    renderWith('org-a');
    const label = screen.getByTestId('org-switcher-label');
    fireEvent.pointerEnter(label);
    expect(label).not.toHaveAttribute('title');

    Object.defineProperty(label, 'scrollWidth', { configurable: true, value: 500 });
    Object.defineProperty(label, 'clientWidth', { configurable: true, value: 200 });
    fireEvent.pointerEnter(label);
    expect(label).toHaveAttribute('title', NORTH);
    expect(label).toHaveClass('truncate');
    // The button keeps its own hint, and its name is said once.
    expect(screen.getByTestId('org-switcher-trigger').title).toContain('+O');
    expect(screen.getByRole('button', { name: new RegExp(`^${NORTH}`) })).toBe(screen.getByTestId('org-switcher-trigger'));
  });
});
