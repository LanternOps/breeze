import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import SoftwareCatalog from './SoftwareCatalog';
import { fetchWithAuth } from '../../stores/auth';
import { putSelection, takeSelection } from '../../lib/selectionHandoff';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ tokens: null, user: undefined }),
    { getState: () => ({ tokens: null }) },
  ),
}));

const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

// DeploymentWizard / SoftwareVersionManager / the deployments-tab components
// pull in their own fetches; stub them out so these tests exercise only the
// catalog's own logic. Probes echo the props we need to assert on.
vi.mock('./DeploymentWizard', () => ({
  default: (props: {
    initialCatalogId?: string;
    initialCatalogName?: string;
    initialDeviceIds?: string[];
    onViewDeployment?: (id: string) => void;
  }) => (
    <div data-testid="wizard" data-asked-name={props.initialCatalogName}>
      wizard:{props.initialCatalogId ?? 'none'};devices:
      {(props.initialDeviceIds ?? []).join('|') || 'none'}
      <button
        type="button"
        data-testid="wizard-view-deployment"
        onClick={() => props.onViewDeployment?.('dep-42')}
      >
        view
      </button>
    </div>
  ),
}));
vi.mock('./SoftwareVersionManager', () => ({
  default: ({ catalogId, builtinReadOnly }: { catalogId: string; builtinReadOnly?: boolean }) => (
    <div data-testid="version-manager-probe" data-builtin-readonly={String(Boolean(builtinReadOnly))}>
      versions:{catalogId}
    </div>
  ),
}));
vi.mock('./DeploymentList', () => ({
  default: (props: { onSelectDeployment?: (id: string) => void }) => (
    <div data-testid="deployment-list-probe">
      <button
        type="button"
        data-testid="select-deployment"
        onClick={() => props.onSelectDeployment?.('dep-7')}
      >
        select
      </button>
    </div>
  ),
}));
vi.mock('./DeploymentProgress', () => ({
  default: (props: { deploymentId: string; onBack?: () => void }) => (
    <div data-testid="deployment-progress-probe">
      progress:{props.deploymentId}
      <button type="button" data-testid="progress-back" onClick={() => props.onBack?.()}>
        back
      </button>
    </div>
  ),
}));

// #6958 PR D: the built-in packages panel renders for partner scope only.
const ownerScope = vi.hoisted(() => ({ isPartnerScope: false }));
vi.mock('../../hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ({
    isPartnerScope: ownerScope.isPartnerScope,
    defaultOwnerScope: 'organization',
  }),
}));

const perms = vi.hoisted(() => ({
  can: (_resource: string, _action: string): boolean => true,
  // `undefined` while the account's permissions are still loading.
  list: [] as unknown[] | undefined,
}));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: perms.list, can: (r: string, a: string) => perms.can(r, a) }),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const jsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

const ITEM = {
  id: 'cat-1',
  orgId: 'org-1',
  name: 'TestApp',
  vendor: 'Acme',
  category: 'utility',
  description: 'A test package',
  createdAt: '2026-06-14T00:00:00Z'
};

describe('SoftwareCatalog scope note (#12053)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    showToast.mockReset();
  });

  it('says the library is for deploying and is not the list of apps Breeze keeps current', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [] }));
    render(<SoftwareCatalog />);
    const note = await screen.findByTestId('software-library-scope-note');
    expect(note).toHaveTextContent(/not a list of software Breeze keeps up to date/i);
    expect(note).toHaveTextContent(/patch sources/i);
  });
});

describe('SoftwareCatalog category filter select accessible name (#7156)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    showToast.mockReset();
  });

  it('gives the category filter select a real accessible name', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [] }));
    render(<SoftwareCatalog />);
    expect(await screen.findByRole('combobox', { name: 'Category' })).toBeInTheDocument();
  });
});

describe('SoftwareCatalog package-manager badges', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    showToast.mockReset();
  });

  it('badges a card with the package managers its install methods use', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        data: [
          {
            ...ITEM,
            versionCount: 0,
            methodCount: 2,
            methodKinds: ['winget', 'homebrew_cask'],
          },
        ],
      }),
    );

    render(<SoftwareCatalog />);
    await waitFor(() => expect(screen.getByText('TestApp')).toBeInTheDocument());

    const badges = screen.getByTestId('package-manager-badges');
    expect(badges.textContent).toMatch(/winget/);
    expect(badges.textContent).toMatch(/brew/);
  });

  it('collapses both Homebrew kinds into a single brew badge', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        data: [
          {
            ...ITEM,
            methodCount: 2,
            methodKinds: ['homebrew_cask', 'homebrew_formula'],
          },
        ],
      }),
    );

    render(<SoftwareCatalog />);
    await waitFor(() => expect(screen.getByText('TestApp')).toBeInTheDocument());

    expect(screen.getAllByText('brew')).toHaveLength(1);
    expect(screen.queryByText('winget')).not.toBeInTheDocument();
  });

  it('renders no badge row for a package with no install methods', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [ITEM] }));

    render(<SoftwareCatalog />);
    await waitFor(() => expect(screen.getByText('TestApp')).toBeInTheDocument());

    expect(screen.queryByTestId('package-manager-badges')).not.toBeInTheDocument();
  });
});

describe('SoftwareCatalog source filter (#12052)', () => {
  const WINGET = { ...ITEM, id: 'w', name: 'WingetApp', versionCount: 0, methodKinds: ['winget'] };
  const BREW = { ...ITEM, id: 'b', name: 'BrewApp', versionCount: 0, methodKinds: ['homebrew_cask'] };
  const FILE = { ...ITEM, id: 'f', name: 'InstallerApp', versionCount: 2, methodKinds: [] };

  beforeEach(() => {
    fetchMock.mockReset();
    showToast.mockReset();
    window.location.hash = '';
  });

  it('filters the library by source and records it in the URL hash', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [WINGET, BREW, FILE] }));
    render(<SoftwareCatalog />);
    await waitFor(() => expect(screen.getByText('WingetApp')).toBeInTheDocument());

    fireEvent.change(screen.getByRole('combobox', { name: 'Source' }), {
      target: { value: 'winget' },
    });

    expect(screen.getByText('WingetApp')).toBeInTheDocument();
    expect(screen.queryByText('BrewApp')).not.toBeInTheDocument();
    expect(screen.queryByText('InstallerApp')).not.toBeInTheDocument();
    expect(window.location.hash).toBe('#catalog&source=winget');

    fireEvent.change(screen.getByRole('combobox', { name: 'Source' }), {
      target: { value: 'installer' },
    });
    expect(screen.getByText('InstallerApp')).toBeInTheDocument();
    expect(screen.queryByText('WingetApp')).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole('combobox', { name: 'Source' }), {
      target: { value: 'all' },
    });
    expect(screen.getByText('BrewApp')).toBeInTheDocument();
    expect(window.location.hash).toBe('#catalog');
  });

  it('applies a source carried in the hash on first load', async () => {
    window.location.hash = '#catalog&source=brew';
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [WINGET, BREW, FILE] }));
    render(<SoftwareCatalog />);

    await waitFor(() => expect(screen.getByText('BrewApp')).toBeInTheDocument());
    expect(screen.queryByText('WingetApp')).not.toBeInTheDocument();
  });

  it('only offers sources that exist in the library', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [WINGET] }));
    render(<SoftwareCatalog />);
    await waitFor(() => expect(screen.getByText('WingetApp')).toBeInTheDocument());

    const options = Array.from(
      screen.getByRole('combobox', { name: 'Source' }).querySelectorAll('option'),
    ).map((o) => o.getAttribute('value'));
    expect(options).toEqual(['all', 'winget']);
  });
});

describe('SoftwareCatalog delete', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    showToast.mockReset();
  });

  it('deletes a package via DELETE /software/catalog/:id and removes it from the list', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ data: [ITEM] })) // GET /software/catalog
      .mockResolvedValueOnce(jsonResponse({ success: true, id: ITEM.id })); // DELETE

    render(<SoftwareCatalog />);
    await waitFor(() => expect(screen.getByText('TestApp')).toBeInTheDocument());

    fireEvent.click(screen.getByText('TestApp'));

    // Footer "Delete" opens the confirm modal.
    const deleteButtons = await screen.findAllByRole('button', { name: /Delete/ });
    fireEvent.click(deleteButtons[0]);

    expect(await screen.findByText('Delete package?')).toBeInTheDocument();

    // Confirm: the last "Delete" button is the one inside the confirm dialog.
    const confirmButtons = screen.getAllByRole('button', { name: /^Delete$/ });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);

    // The item's own orgId must ride on the DELETE so a partner/system user in
    // "All organizations" mode (no ambient orgId injected by fetchWithAuth) can
    // still resolve which org's package to remove — otherwise the API answers
    // "orgId is required for this scope" (resolveScopedOrgId).
    await waitFor(() =>
      expect(fetchMock).toHaveBeenLastCalledWith('/software/catalog/cat-1?orgId=org-1', { method: 'DELETE' })
    );

    // Success toast + item removed from the grid.
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    await waitFor(() => expect(screen.queryByText('TestApp')).not.toBeInTheDocument());
  });

  it('deletes an org-less (partner-scoped) package with no orgId query param', async () => {
    // A package the loader mapped with no orgId (DB org_id NULL) must DELETE to
    // the bare URL — appending ?orgId=undefined would break the request. Guards
    // against collapsing the conditional into an unconditional template.
    const { orgId, ...orgLessItem } = ITEM;
    void orgId;
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ data: [orgLessItem] })) // GET /software/catalog
      .mockResolvedValueOnce(jsonResponse({ success: true, id: ITEM.id })); // DELETE

    render(<SoftwareCatalog />);
    await waitFor(() => expect(screen.getByText('TestApp')).toBeInTheDocument());

    fireEvent.click(screen.getByText('TestApp'));
    const deleteButtons = await screen.findAllByRole('button', { name: /Delete/ });
    fireEvent.click(deleteButtons[0]);
    expect(await screen.findByText('Delete package?')).toBeInTheDocument();

    const confirmButtons = screen.getAllByRole('button', { name: /^Delete$/ });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);

    await waitFor(() =>
      expect(fetchMock).toHaveBeenLastCalledWith('/software/catalog/cat-1', { method: 'DELETE' })
    );
  });

  it('does not call the API when the delete is cancelled', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [ITEM] }));

    render(<SoftwareCatalog />);
    await waitFor(() => expect(screen.getByText('TestApp')).toBeInTheDocument());

    fireEvent.click(screen.getByText('TestApp'));
    const deleteButtons = await screen.findAllByRole('button', { name: /Delete/ });
    fireEvent.click(deleteButtons[0]);
    expect(await screen.findByText('Delete package?')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByText('Delete package?')).not.toBeInTheDocument());
    // Only the initial catalog GET happened — no DELETE.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Still present (in the card and the still-open detail modal).
    expect(screen.getAllByText('TestApp').length).toBeGreaterThan(0);
  });
});

const BUILTIN_ITEM = {
  id: 'builtin-huntress',
  name: 'Huntress EDR Agent',
  vendor: 'Huntress',
  category: 'security',
  description: 'Managed detection and response agent.',
  createdAt: '2026-06-26T00:00:00Z',
  integrationProvider: 'huntress',
  partnerId: 'partner-1'
};

/** Route the catalog + readiness fetches by URL so test order is robust. */
function routeBuiltin(items: unknown[], huntress?: unknown, s1?: unknown) {
  fetchMock.mockImplementation((url: string) => {
    if (url === '/software/catalog') return Promise.resolve(jsonResponse({ data: items }));
    if (url.startsWith('/huntress/integration')) return Promise.resolve(jsonResponse({ data: huntress ?? null }));
    if (url.startsWith('/s1/integration')) return Promise.resolve(jsonResponse({ data: s1 ?? null }));
    return Promise.resolve(jsonResponse({ data: null }));
  });
}

const HUNTRESS_READY = { isActive: true, hasAccountKey: true, lastSyncOrgs: 2 };

describe('SoftwareCatalog built-in packages', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    showToast.mockReset();
  });

  it('renders the shared "Built-in" pill and a Ready pill for a ready Huntress package', async () => {
    routeBuiltin([BUILTIN_ITEM], HUNTRESS_READY);

    render(<SoftwareCatalog />);

    const card = await screen.findByTestId('catalog-card-builtin-huntress');
    // Same pill as a keyed built-in (Control D / NextDNS), not a provider-coloured one.
    expect(within(card).getByTestId('builtin-pill')).toHaveTextContent(/^Built-in$/);
    expect(within(card).getByTestId('builtin-icon')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/^Ready$/)).toBeInTheDocument());
    // The Huntress card no longer shows any installer-upload cue.
    expect(screen.queryByText(/Upload installer/i)).not.toBeInTheDocument();
  });

  it('opens the readiness detail with one header (Built-in pill, name once) and no Delete control', async () => {
    routeBuiltin([BUILTIN_ITEM], HUNTRESS_READY);

    render(<SoftwareCatalog />);
    await waitFor(() => expect(screen.getByText('Huntress EDR Agent')).toBeInTheDocument());

    fireEvent.click(screen.getByText('Huntress EDR Agent'));

    expect(await screen.findByTestId('builtin-detail-pill')).toHaveTextContent(/^Built-in$/);
    expect(screen.getAllByRole('heading', { name: 'Huntress EDR Agent' })).toHaveLength(1);
    expect(screen.queryByText(/Managed built-in/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Delete$/ })).not.toBeInTheDocument();
  });

  it('surfaces the account-key next step in the detail panel when Huntress is incomplete', async () => {
    routeBuiltin([BUILTIN_ITEM], { isActive: true, hasAccountKey: false, lastSyncOrgs: 2 });

    render(<SoftwareCatalog />);
    await waitFor(() => expect(screen.getByText('Huntress EDR Agent')).toBeInTheDocument());

    fireEvent.click(screen.getByText('Huntress EDR Agent'));

    expect(await screen.findByText(/Next step: Account key configured/i)).toBeInTheDocument();
  });

  it('preselects the package into the deploy wizard when Deploy is clicked', async () => {
    routeBuiltin([BUILTIN_ITEM], HUNTRESS_READY);

    render(<SoftwareCatalog />);
    await waitFor(() => expect(screen.getByText('Huntress EDR Agent')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /^Deploy$/ }));
    expect(await screen.findByTestId('wizard')).toHaveTextContent('wizard:builtin-huntress');
    expect(screen.getByTestId('wizard')).toHaveAttribute('data-asked-name', 'Huntress EDR Agent');
  });

  it('disables Deploy with an upload hint for a SentinelOne package that has no version', async () => {
    const s1NoVersion = {
      id: 'builtin-s1',
      name: 'SentinelOne Agent',
      vendor: 'SentinelOne',
      category: 'security',
      description: 'EDR agent.',
      createdAt: '2026-06-26T00:00:00Z',
      integrationProvider: 'sentinelone',
      partnerId: 'partner-1',
      versionCount: 0
    };
    routeBuiltin([s1NoVersion], undefined, { isActive: true });

    render(<SoftwareCatalog />);
    await waitFor(() => expect(screen.getByText('SentinelOne Agent')).toBeInTheDocument());

    expect(screen.getByText(/Upload installer to enable deploy/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Deploy$/ })).toBeDisabled();
  });

  it('enables Deploy for a SentinelOne package once a version is uploaded', async () => {
    const s1WithVersion = {
      id: 'builtin-s1b',
      name: 'SentinelOne Agent',
      vendor: 'SentinelOne',
      category: 'security',
      description: 'EDR agent.',
      createdAt: '2026-06-26T00:00:00Z',
      integrationProvider: 'sentinelone',
      partnerId: 'partner-1',
      versionCount: 1
    };
    routeBuiltin([s1WithVersion], undefined, { isActive: true });

    render(<SoftwareCatalog />);
    await waitFor(() => expect(screen.getByText('SentinelOne Agent')).toBeInTheDocument());

    expect(screen.queryByText(/Upload installer to enable deploy/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Deploy$/ })).not.toBeDisabled();
  });
});

const SUMMARY = { active: 2, scheduled: 1, completedLast7d: 3, failedLast7d: 4 };

/** Route catalog + summary fetches by URL so hash-driven mounts are order-robust. */
function routeDeployments() {
  fetchMock.mockImplementation((url: string) => {
    if (url === '/software/catalog') return Promise.resolve(jsonResponse({ data: [ITEM] }));
    if (url === '/software/deployments/summary')
      return Promise.resolve(jsonResponse({ data: SUMMARY }));
    return Promise.resolve(jsonResponse({ data: null }));
  });
}

const setHash = (hash: string) =>
  window.history.replaceState(null, '', window.location.pathname + (hash ? `#${hash}` : ''));

describe('SoftwareCatalog deployments tab (hash-driven)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    showToast.mockReset();
    setHash('');
  });

  it('defaults to the catalog tab and switches to Deployments on tab click', async () => {
    routeDeployments();
    render(<SoftwareCatalog />);
    await waitFor(() => expect(screen.getByText('TestApp')).toBeInTheDocument());
    expect(screen.queryByTestId('deployment-list-probe')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('software-tab-deployments'));

    expect(await screen.findByTestId('deployment-list-probe')).toBeInTheDocument();
    expect(window.location.hash).toBe('#deployments');
    // Catalog grid is hidden while the Deployments tab is active.
    expect(screen.queryByText('TestApp')).not.toBeInTheDocument();
  });

  it('deep link #deployments renders summary cards and the deployment list', async () => {
    routeDeployments();
    setHash('deployments');
    render(<SoftwareCatalog />);

    expect(await screen.findByTestId('deployment-list-probe')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId('deployment-summary-cards')).toBeInTheDocument(),
    );
    expect(screen.getByTestId('deployment-summary-active')).toHaveTextContent('2');
    expect(screen.getByTestId('deployment-summary-scheduled')).toHaveTextContent('1');
    expect(screen.getByTestId('deployment-summary-completed-7d')).toHaveTextContent('3');
    expect(screen.getByTestId('deployment-summary-failed-7d')).toHaveTextContent('4');
  });

  it('deep link #deployment=<id> renders that deployment progress view; back returns to the list', async () => {
    routeDeployments();
    setHash('deployment=dep-7');
    render(<SoftwareCatalog />);

    expect(await screen.findByTestId('deployment-progress-probe')).toHaveTextContent(
      'progress:dep-7',
    );

    fireEvent.click(screen.getByTestId('progress-back'));
    expect(await screen.findByTestId('deployment-list-probe')).toBeInTheDocument();
    expect(window.location.hash).toBe('#deployments');
  });

  it('selecting a deployment in the list navigates to its progress view via the hash', async () => {
    routeDeployments();
    setHash('deployments');
    render(<SoftwareCatalog />);
    await screen.findByTestId('deployment-list-probe');

    fireEvent.click(screen.getByTestId('select-deployment'));

    expect(await screen.findByTestId('deployment-progress-probe')).toHaveTextContent(
      'progress:dep-7',
    );
    expect(window.location.hash).toBe('#deployment=dep-7');
  });

  it('consumes #deploy=<ids> (#2866): opens the wizard with the devices pre-selected and clears the hash', async () => {
    routeDeployments();
    setHash('deploy=dev-a,dev-b');
    render(<SoftwareCatalog />);

    const wizard = await screen.findByTestId('wizard');
    // No package preselected — the user picks it first; devices carried over.
    expect(wizard).toHaveTextContent('wizard:none');
    expect(wizard).toHaveTextContent('devices:dev-a|dev-b');
    // Hash consumed so a refresh doesn't re-open the wizard.
    expect(window.location.hash).toBe('');
  });

  it('consumes #versions=<catalogId> (#6960 W04 deep link): opens that package on its Versions tab and clears the hash', async () => {
    routeDeployments();
    setHash('versions=cat-1');
    render(<SoftwareCatalog />);

    expect(await screen.findByTestId('version-manager-probe')).toHaveTextContent('versions:cat-1');
    expect(window.location.hash).toBe('');
  });

  it('#versions=<id> outside the loaded page is fetched by id and opened', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url === '/software/catalog') return Promise.resolve(jsonResponse({ data: [ITEM] }));
      if (url === '/software/catalog/cat-far')
        return Promise.resolve(jsonResponse({ data: { ...ITEM, id: 'cat-far', name: 'SentinelOne Agent', integrationProvider: 'sentinelone' } }));
      return Promise.resolve(jsonResponse({ data: null }));
    });
    setHash('versions=cat-far');
    render(<SoftwareCatalog />);

    expect(await screen.findByTestId('version-manager-probe')).toHaveTextContent('versions:cat-far');
    expect(window.location.hash).toBe('');
  });

  it('#versions=<unknown id> opens nothing and is cleared (by-id lookup 404s)', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url === '/software/catalog') return Promise.resolve(jsonResponse({ data: [ITEM] }));
      if (url === '/software/catalog/cat-unknown') return Promise.resolve(jsonResponse({ error: 'Catalog item not found' }, false, 404));
      return Promise.resolve(jsonResponse({ data: null }));
    });
    setHash('versions=cat-unknown');
    render(<SoftwareCatalog />);
    await waitFor(() => expect(screen.getByText('TestApp')).toBeInTheDocument());
    // Wait for the fallback lookup itself, then let its response settle.
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/software/catalog/cat-unknown'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(window.location.hash).toBe('');
    expect(screen.queryByTestId('version-manager-probe')).not.toBeInTheDocument();
  });

  it('wizard "View deployment" closes the modal and jumps to that deployment', async () => {
    routeDeployments();
    setHash('deploy=dev-a');
    render(<SoftwareCatalog />);
    await screen.findByTestId('wizard');

    fireEvent.click(screen.getByTestId('wizard-view-deployment'));

    expect(screen.queryByTestId('wizard')).not.toBeInTheDocument();
    expect(await screen.findByTestId('deployment-progress-probe')).toHaveTextContent(
      'progress:dep-42',
    );
    expect(window.location.hash).toBe('#deployment=dep-42');
  });
});

// ---------------------------------------------------------------------------
// #6958 PR D: Breeze-pinned DNS built-ins (builtin_package_key rows).
// ---------------------------------------------------------------------------
const KEYED_ITEM = {
  id: 'cat-ctrld',
  orgId: null,
  partnerId: 'partner-1',
  builtinPackageKey: 'controld_windows',
  name: 'Control D (Windows)',
  vendor: 'Control D',
  category: 'security',
  description: '',
  createdAt: '2026-10-24T00:00:00Z',
  versionCount: 1,
};
const BUILTIN_ROWS = [
  {
    key: 'controld_windows',
    name: 'Control D (Windows)',
    vendor: 'Control D',
    os: 'windows',
    version: '1.5.8',
    fileType: 'zip',
    requiredVars: ['controld_provisioning_code'],
    uninstallCommand: 'C:\\ControlD\\ctrld.exe uninstall',
    catalogId: 'cat-ctrld',
    archived: false,
  },
];

function routeKeyed(items: unknown[]) {
  fetchMock.mockImplementation((url: string) => {
    if (url === '/software/catalog') return Promise.resolve(jsonResponse({ data: items }));
    if (url === '/software/builtin-packages') return Promise.resolve(jsonResponse({ data: BUILTIN_ROWS }));
    return Promise.resolve(jsonResponse({ data: null }));
  });
}

describe('SoftwareCatalog DNS built-ins (#6958)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    showToast.mockReset();
    ownerScope.isPartnerScope = false;
    window.location.hash = '';
  });

  it('partner scope: renders the Built-in packages panel below the package cards', async () => {
    ownerScope.isPartnerScope = true;
    routeKeyed([ITEM]);
    render(<SoftwareCatalog />);
    const panel = await screen.findByTestId('builtin-packages-panel');
    expect(fetchMock).toHaveBeenCalledWith('/software/builtin-packages');
    // The partner's own packages come first; the built-ins on offer must not push them down.
    const card = screen.getByTestId('catalog-card-cat-1');
    expect(card.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('partner scope: an empty library still shows the panel, after the empty state', async () => {
    ownerScope.isPartnerScope = true;
    routeKeyed([]);
    render(<SoftwareCatalog />);
    const panel = await screen.findByTestId('builtin-packages-panel');
    const empty = screen.getByText(/No software packages yet/i);
    expect(empty.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('org scope: no panel and no built-in packages fetch', async () => {
    routeKeyed([ITEM]);
    render(<SoftwareCatalog />);
    await waitFor(() => expect(screen.getByText('TestApp')).toBeInTheDocument());
    expect(screen.queryByTestId('builtin-packages-panel')).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain('/software/builtin-packages');
  });

  it('a keyed card wears the Built-in pill and no ownership badge', async () => {
    ownerScope.isPartnerScope = true;
    routeKeyed([KEYED_ITEM]);
    render(<SoftwareCatalog />);
    const card = await screen.findByTestId('catalog-card-cat-ctrld');
    expect(within(card).getByTestId('builtin-pill')).toHaveTextContent(/^Built-in$/);
    expect(within(card).getByTestId('builtin-icon')).toBeInTheDocument();
    expect(card.querySelector('[data-testid="scope-badge"]')).toBeNull();
  });

  it('the keyed detail shows required variables and the uninstall command, with no Delete', async () => {
    ownerScope.isPartnerScope = true;
    routeKeyed([KEYED_ITEM]);
    render(<SoftwareCatalog />);
    fireEvent.click(await screen.findByTestId('catalog-card-cat-ctrld'));
    const detail = await screen.findByTestId('builtin-catalog-detail');
    await waitFor(() => expect(detail.textContent).toContain('controld_provisioning_code'));
    expect(detail.textContent).toContain('C:\\ControlD\\ctrld.exe uninstall');
    expect(screen.getByTestId('builtin-detail-pill')).toHaveTextContent(/^Built-in$/);
    expect(screen.queryByRole('button', { name: /^Delete$/ })).not.toBeInTheDocument();
  });

  it('the keyed Versions tab opens the version manager read-only', async () => {
    ownerScope.isPartnerScope = true;
    routeKeyed([KEYED_ITEM]);
    render(<SoftwareCatalog />);
    fireEvent.click(await screen.findByTestId('catalog-card-cat-ctrld'));
    fireEvent.click(await screen.findByRole('button', { name: 'Versions' }));
    expect(await screen.findByTestId('version-manager-probe')).toHaveAttribute('data-builtin-readonly', 'true');
  });

  it('a plain package still opens the version manager editable', async () => {
    routeKeyed([ITEM]);
    render(<SoftwareCatalog />);
    fireEvent.click(await screen.findByText('TestApp'));
    fireEvent.click(await screen.findByRole('button', { name: 'Versions' }));
    expect(await screen.findByTestId('version-manager-probe')).toHaveAttribute('data-builtin-readonly', 'false');
  });

  it('the keyed detail copies the uninstall command', async () => {
    ownerScope.isPartnerScope = true;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    routeKeyed([KEYED_ITEM]);
    render(<SoftwareCatalog />);
    fireEvent.click(await screen.findByTestId('catalog-card-cat-ctrld'));
    fireEvent.click(await screen.findByTestId('builtin-detail-copy-uninstall'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('C:\\ControlD\\ctrld.exe uninstall'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
  });

  it('a failed copy of the uninstall command is reported, not swallowed', async () => {
    ownerScope.isPartnerScope = true;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
    });
    routeKeyed([KEYED_ITEM]);
    render(<SoftwareCatalog />);
    fireEvent.click(await screen.findByTestId('catalog-card-cat-ctrld'));
    fireEvent.click(await screen.findByTestId('builtin-detail-copy-uninstall'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
  });

  it('the panel lists only built-ins that are not catalog cards yet: Huntress and SentinelOne to connect, not Control D', async () => {
    ownerScope.isPartnerScope = true;
    routeKeyed([KEYED_ITEM]);
    render(<SoftwareCatalog />);
    expect(await screen.findByTestId('builtin-package-row-huntress')).toBeInTheDocument();
    expect(screen.getByTestId('builtin-package-row-sentinelone')).toBeInTheDocument();
    expect(screen.queryByTestId('builtin-package-row-controld_windows')).not.toBeInTheDocument();
  });

  it('a truncated catalog page never offers "connect": the integration package may be on a page that was not loaded', async () => {
    ownerScope.isPartnerScope = true;
    fetchMock.mockImplementation((url: string) => {
      // The list endpoint pages at 50; total > data means rows exist that this page does not show.
      if (url === '/software/catalog')
        return Promise.resolve(jsonResponse({ data: [KEYED_ITEM], pagination: { page: 1, limit: 50, total: 51 } }));
      if (url === '/software/builtin-packages')
        return Promise.resolve(jsonResponse({ data: [{ ...BUILTIN_ROWS[0], key: 'nextdns_windows', name: 'NextDNS CLI (Windows)', catalogId: null }] }));
      return Promise.resolve(jsonResponse({ data: null }));
    });
    render(<SoftwareCatalog />);
    expect(await screen.findByTestId('builtin-package-row-nextdns_windows')).toBeInTheDocument();
    expect(screen.queryByTestId('builtin-package-row-huntress')).not.toBeInTheDocument();
    expect(screen.queryByTestId('builtin-package-row-sentinelone')).not.toBeInTheDocument();
  });

  it('a complete catalog page (total equals the rows returned) does offer the missing integrations', async () => {
    ownerScope.isPartnerScope = true;
    fetchMock.mockImplementation((url: string) => {
      if (url === '/software/catalog')
        return Promise.resolve(jsonResponse({ data: [KEYED_ITEM], pagination: { page: 1, limit: 50, total: 1 } }));
      if (url === '/software/builtin-packages') return Promise.resolve(jsonResponse({ data: BUILTIN_ROWS }));
      return Promise.resolve(jsonResponse({ data: null }));
    });
    render(<SoftwareCatalog />);
    expect(await screen.findByTestId('builtin-package-row-huntress')).toBeInTheDocument();
  });

  it('the panel drops Huntress once its package is a catalog card', async () => {
    ownerScope.isPartnerScope = true;
    routeKeyed([KEYED_ITEM, BUILTIN_ITEM]);
    render(<SoftwareCatalog />);
    expect(await screen.findByTestId('builtin-package-row-sentinelone')).toBeInTheDocument();
    expect(screen.queryByTestId('builtin-package-row-huntress')).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// #13852 W3a3: the device list hands its selection over by reference
// (#deploy=@<nonce>); "all matching" is resolved here on the server.
// ---------------------------------------------------------------------------
describe('SoftwareCatalog deploy hand-off by reference (#13852)', () => {
  const QUERY = {
    scope: { orgIds: ['org-1'] },
    class: 'agent',
    filter: { operator: 'AND', conditions: [{ field: 'software.installed', operator: 'contains', value: 'chrome' }] },
    page: 1,
    pageSize: 50,
  };

  const RESOLUTION = {
    eligibleIds: ['dev-1', 'dev-2', 'dev-3'],
    eligibleCount: 3,
    maxTargets: 500,
    overCap: false,
    blockReason: null,
    skipped: { notAgent: 2 },
    deviceReportedFields: ['software.installed'],
  };

  let targetsBodies: unknown[];

  function routeWithTargets(resolution: unknown = RESOLUTION, ok = true) {
    targetsBodies = [];
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/devices/query/targets') {
        targetsBodies.push(JSON.parse(String(init?.body)));
        return Promise.resolve(jsonResponse(ok ? resolution : { error: 'Query timed out' }, ok, ok ? 200 : 503));
      }
      if (url === '/software/catalog') return Promise.resolve(jsonResponse({ data: [ITEM] }));
      return Promise.resolve(jsonResponse({ data: null }));
    });
  }

  beforeEach(() => {
    fetchMock.mockReset();
    showToast.mockReset();
    window.sessionStorage.clear();
    perms.can = () => true;
    perms.list = [];
  });

  it('says the selection is gone when a stored selection holds no devices', async () => {
    routeWithTargets();
    setHash(`deploy=@${putSelection({ mode: 'ids', ids: [] })}`);
    render(<SoftwareCatalog />);
    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith({
        type: 'warning',
        message: 'The device selection is no longer available. Select the devices again on the Devices page.',
      }),
    );
    expect(screen.queryByTestId('wizard')).not.toBeInTheDocument();
  });

  it('resolves a matching selection while the account\'s permissions are still loading', async () => {
    perms.can = () => false;
    perms.list = undefined;
    routeWithTargets();
    setHash(`deploy=@${putSelection({ mode: 'matching', query: QUERY, excluded: [] })}`);
    render(<SoftwareCatalog />);
    expect(await screen.findByTestId('software-deploy-matching-confirm')).toBeInTheDocument();
    expect(targetsBodies).toHaveLength(1);
  });

  it('opens the wizard with every id of a stored selection and deletes it', async () => {
    routeWithTargets();
    const ids = Array.from({ length: 600 }, (_, i) => `dev-${i}`);
    const nonce = putSelection({ mode: 'ids', ids });
    setHash(`deploy=@${nonce}`);
    render(<SoftwareCatalog />);

    const wizard = await screen.findByTestId('wizard');
    expect(wizard).toHaveTextContent(`devices:${ids.join('|')}`);
    expect(window.location.hash).toBe('');
    expect(takeSelection(nonce)).toBeNull();
    expect(targetsBodies).toEqual([]);
  });

  it('resolves an "all matching" selection through /devices/query/targets for deploy-software and confirms before opening the wizard', async () => {
    routeWithTargets();
    const nonce = putSelection({ mode: 'matching', query: QUERY, excluded: ['agent:dev-9'] });
    setHash(`deploy=@${nonce}`);
    render(<SoftwareCatalog />);

    const dialog = await screen.findByTestId('software-deploy-matching-confirm');
    expect(targetsBodies).toEqual([{ query: QUERY, excluded: ['agent:dev-9'], action: 'deploy-software' }]);
    expect(within(dialog).getByTestId('software-deploy-matching-eligible')).toHaveTextContent('3');
    expect(within(dialog).getByTestId('software-deploy-matching-skipped-notAgent')).toBeInTheDocument();
    expect(within(dialog).getByTestId('software-deploy-matching-device-reported')).toBeInTheDocument();
    expect(screen.queryByTestId('wizard')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('software-deploy-matching-confirm-button'));
    expect(await screen.findByTestId('wizard')).toHaveTextContent('devices:dev-1|dev-2|dev-3');
    expect(window.location.hash).toBe('');
  });

  it('keeps the wizard closed when the resolved set is over the cap', async () => {
    routeWithTargets({ ...RESOLUTION, eligibleIds: [], eligibleCount: 3214, overCap: true });
    setHash(`deploy=@${putSelection({ mode: 'matching', query: QUERY, excluded: [] })}`);
    render(<SoftwareCatalog />);

    expect(await screen.findByTestId('software-deploy-matching-blocked')).toBeInTheDocument();
    const confirm = screen.getByTestId('software-deploy-matching-confirm-button');
    expect(confirm).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(confirm);
    expect(screen.queryByTestId('wizard')).not.toBeInTheDocument();
  });

  it('says the selection is gone when the nonce has nothing stored', async () => {
    routeWithTargets();
    setHash(`deploy=@${'f'.repeat(32)}`);
    render(<SoftwareCatalog />);

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith({
        type: 'warning',
        message: 'The device selection is no longer available. Select the devices again on the Devices page.',
      }),
    );
    expect(screen.queryByTestId('wizard')).not.toBeInTheDocument();
    expect(window.location.hash).toBe('');
  });

  it('says why when the server cannot resolve the selection', async () => {
    routeWithTargets(undefined, false);
    setHash(`deploy=@${putSelection({ mode: 'matching', query: QUERY, excluded: [] })}`);
    render(<SoftwareCatalog />);

    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'Query timed out' }));
    expect(screen.queryByTestId('wizard')).not.toBeInTheDocument();
    expect(screen.queryByTestId('software-deploy-matching-confirm')).not.toBeInTheDocument();
  });

  it('does not resolve a matching selection for an account that cannot deploy', async () => {
    perms.can = () => false;
    routeWithTargets();
    setHash(`deploy=@${putSelection({ mode: 'matching', query: QUERY, excluded: [] })}`);
    render(<SoftwareCatalog />);

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'Your account cannot deploy software.' }),
    );
    expect(targetsBodies).toEqual([]);
  });
});
