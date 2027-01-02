import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import SoftwareCatalog from './SoftwareCatalog';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { putSelection, takeSelection } from '../../lib/selectionHandoff';

const account = vi.hoisted(() => ({ user: undefined as { canManagePartnerWide?: boolean } | undefined }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  waitForPendingRefresh: async () => {},
  useAuthStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ tokens: null, user: account.user }),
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
    changedPackage?: { id: string; name: string; vendor: string };
    onViewDeployment?: (id: string) => void;
  }) => (
    <div data-testid="wizard" data-asked-name={props.initialCatalogName} data-changed-name={props.changedPackage?.name}>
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
const addModal = vi.hoisted(() => ({ onCreated: undefined as ((pkg: Record<string, unknown>) => void) | undefined }));
vi.mock('./AddPackageModal', () => ({
  default: (props: { onCreated: (pkg: Record<string, unknown>) => void }) => {
    addModal.onCreated = props.onCreated;
    return null;
  },
}));
vi.mock('./SoftwareVersionManager', () => ({
  default: ({ catalogId, builtinReadOnly, canWrite }: { catalogId: string; builtinReadOnly?: boolean; canWrite?: boolean }) => (
    <div data-testid="version-manager-probe" data-builtin-readonly={String(Boolean(builtinReadOnly))} data-can-write={String(canWrite)}>
      versions:{catalogId}
    </div>
  ),
}));
vi.mock('./DeploymentList', () => ({
  default: (props: { onSelectDeployment?: (id: string, orgId?: string) => void }) => (
    <div data-testid="deployment-list-probe">
      <button
        type="button"
        data-testid="select-deployment"
        onClick={() => props.onSelectDeployment?.('dep-7', 'org-1')}
      >
        select
      </button>
    </div>
  ),
}));
vi.mock('./fleetDeployment/FleetRequestView', () => ({
  default: (props: { requestId: string; onSelectDeployment?: (id: string, orgId: string) => void }) => (
    <div data-testid="fleet-request-probe">
      request:{props.requestId}
      <button type="button" data-testid="select-fleet-deployment" onClick={() => props.onSelectDeployment?.('dep-9', 'org-2')}>
        select
      </button>
    </div>
  ),
}));
vi.mock('./DeploymentProgress', () => ({
  default: (props: { deploymentId: string; orgId?: string; onBack?: () => void }) => (
    <div data-testid="deployment-progress-probe" data-org={props.orgId}>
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
// The deployments are read for one organization.
beforeEach(() => useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false } as never));
// The library's search, filters and open package stand in the address.
beforeEach(() => window.history.replaceState(null, '', '/software'));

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

type Row = Record<string, unknown>;

const isCatalogRead = (url: string) => url.startsWith('/software/catalog?');
const hasSource = (item: Row, source: string) =>
  source === 'installer'
    ? Number(item.versionCount ?? 0) > 0
    : ((item.methodKinds as string[] | undefined) ?? []).some((kind) => (source === 'winget' ? kind === 'winget' : kind.startsWith('homebrew')));

/** GET /software/catalog as the route answers it: filter, page, total, categories. */
function catalogAnswer(url: string, items: Row[]) {
  const params = new URLSearchParams(url.split('?')[1]);
  const search = params.get('search')?.toLowerCase();
  const matching = items.filter((item) =>
    (!search || [item.name, item.vendor, item.description].some((text) => String(text ?? '').toLowerCase().includes(search)))
    && (!params.has('category') || item.category === params.get('category'))
    && (!params.has('source') || hasSource(item, params.get('source')!))
    && (params.get('integrationsOnly') !== 'true' || Boolean(item.integrationProvider)));
  const page = Number(params.get('page') ?? 1);
  const limit = Number(params.get('limit') ?? 50);
  return {
    data: matching.slice((page - 1) * limit, page * limit),
    pagination: { page, limit, total: matching.length },
    ...(params.get('includeCategories') === 'true'
      ? { categories: [...new Set(items.map((item) => item.category).filter(Boolean))].sort() }
      : {}),
  };
}

/** Serves `items()` as the library; every other request gets an empty answer. */
function serveCatalog(items: () => Row[], other?: (url: string, init?: RequestInit) => Response | undefined) {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
    other?.(url, init) ?? jsonResponse(isCatalogRead(url) ? catalogAnswer(url, items()) : { data: null }));
}
/** The reads of the list on screen, not the one of integration packages and categories. */
const listReads = () => fetchMock.mock.calls.map(([url]) => String(url))
  .filter((url) => isCatalogRead(url) && !url.includes('integrationsOnly'))
  .map((url) => Object.fromEntries(new URLSearchParams(url.split('?')[1])));

describe('SoftwareCatalog scope note (#12053)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    showToast.mockReset();
  });

  it('says the library is for deploying and is not the list of apps Breeze keeps current', async () => {
    serveCatalog(() => []);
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
    serveCatalog(() => []);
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
    serveCatalog(() => [
          {
            ...ITEM,
            versionCount: 0,
            methodCount: 2,
            methodKinds: ['winget', 'homebrew_cask'],
          },
    ]);

    render(<SoftwareCatalog />);
    await waitFor(() => expect(screen.getByText('TestApp')).toBeInTheDocument());

    const badges = screen.getByTestId('package-manager-badges');
    expect(badges.textContent).toMatch(/winget/);
    expect(badges.textContent).toMatch(/brew/);
  });

  it('collapses both Homebrew kinds into a single brew badge', async () => {
    serveCatalog(() => [
          {
            ...ITEM,
            methodCount: 2,
            methodKinds: ['homebrew_cask', 'homebrew_formula'],
          },
    ]);

    render(<SoftwareCatalog />);
    await waitFor(() => expect(screen.getByText('TestApp')).toBeInTheDocument());

    expect(screen.getByTestId('package-manager-badges')).toHaveTextContent(/^brew$/);
  });

  it('renders no badge row for a package with no install methods', async () => {
    serveCatalog(() => [ITEM]);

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

  it('asks the server for one source and records it in the URL hash', async () => {
    serveCatalog(() => [WINGET, BREW, FILE]);
    render(<SoftwareCatalog />);
    await waitFor(() => expect(screen.getByText('WingetApp')).toBeInTheDocument());

    fireEvent.change(screen.getByRole('combobox', { name: 'Source' }), {
      target: { value: 'winget' },
    });

    expect(await screen.findByText('WingetApp')).toBeInTheDocument();
    expect(listReads().at(-1)).toEqual({ page: '1', limit: '50', source: 'winget' });
    expect(screen.queryByText('BrewApp')).not.toBeInTheDocument();
    expect(screen.queryByText('InstallerApp')).not.toBeInTheDocument();
    expect(window.location.hash).toBe('#catalog&source=winget');

    fireEvent.change(screen.getByRole('combobox', { name: 'Source' }), {
      target: { value: 'installer' },
    });
    expect(await screen.findByText('InstallerApp')).toBeInTheDocument();
    expect(screen.queryByText('WingetApp')).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole('combobox', { name: 'Source' }), {
      target: { value: 'all' },
    });
    expect(await screen.findByText('BrewApp')).toBeInTheDocument();
    expect(window.location.hash).toBe('#catalog');
  });

  it('applies a source carried in the hash on first load', async () => {
    window.location.hash = '#catalog&source=brew';
    serveCatalog(() => [WINGET, BREW, FILE]);
    render(<SoftwareCatalog />);

    await waitFor(() => expect(screen.getByText('BrewApp')).toBeInTheDocument());
    expect(screen.queryByText('WingetApp')).not.toBeInTheDocument();
  });

  it('offers every source, whatever the page on screen holds', async () => {
    serveCatalog(() => [WINGET]);
    render(<SoftwareCatalog />);
    await waitFor(() => expect(screen.getByText('WingetApp')).toBeInTheDocument());

    const options = Array.from(
      screen.getByRole('combobox', { name: 'Source' }).querySelectorAll('option'),
    ).map((o) => o.getAttribute('value'));
    expect(options).toEqual(['all', 'winget', 'brew', 'installer']);
  });
});

describe('SoftwareCatalog finds everything in the library (#14905)', () => {
  /** 120 packages; the last one is the only one of its category. */
  const LIBRARY: Row[] = Array.from({ length: 120 }, (_, i) => ({
    ...ITEM, id: `p${i}`, name: `Package ${String(i).padStart(3, '0')}`, category: i === 119 ? 'application' : 'browser',
  }));
  const cards = () => screen.queryAllByTestId(/^catalog-card-/).map((card) => card.dataset.testid!.replace('catalog-card-', ''));
  const search = (value: string) => fireEvent.change(screen.getByRole('searchbox'), { target: { value } });

  beforeEach(() => {
    fetchMock.mockReset();
    showToast.mockReset();
    ownerScope.isPartnerScope = false;
    window.location.hash = '';
  });

  it('pages through the library and shows its total', async () => {
    serveCatalog(() => LIBRARY);
    render(<SoftwareCatalog />);
    expect(await screen.findByTestId('software-library-pager-range')).toHaveTextContent('1–50 of 120');
    fireEvent.click(screen.getByTestId('software-library-pager-page-3'));
    await waitFor(() => expect(cards()).toEqual(LIBRARY.slice(100).map((item) => item.id)));
  });

  it('keeps the pager and its focus while a page loads, and goes back after a page that failed', async () => {
    let answer: ((value: Response) => void) | undefined;
    fetchMock.mockImplementation((url: string) => url.includes('page=2')
      ? new Promise((resolve) => { answer = resolve; })
      : Promise.resolve(jsonResponse(isCatalogRead(url) ? catalogAnswer(url, LIBRARY) : { data: null })));
    render(<SoftwareCatalog />);
    const next = await screen.findByTestId('software-library-pager-next');
    next.focus();
    fireEvent.click(next);
    expect(cards()).toEqual([]);
    expect(screen.getByTestId('software-library-pager-next')).toBe(next);
    expect(next).toHaveFocus();
    expect(next).not.toBeDisabled();
    expect(next).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(next);
    expect(listReads()).toHaveLength(2);

    answer!(jsonResponse({}, false));
    await screen.findByTestId('software-library-error');
    await waitFor(() => expect(next).toHaveFocus());
    fireEvent.click(screen.getByTestId('software-library-pager-prev'));
    await waitFor(() => expect(cards()).toHaveLength(50));

    // The pager of one search is not that of the next.
    fetchMock.mockImplementation(() => new Promise(() => {}));
    search('Package 1');
    await waitFor(() => expect(listReads().at(-1)).toMatchObject({ search: 'Package 1' }));
    expect(screen.queryByTestId('software-library-pager-next')).not.toBeInTheDocument();
  });

  it('searches the whole library on the server, from page 1, once typing pauses', async () => {
    serveCatalog(() => LIBRARY);
    render(<SoftwareCatalog />);
    fireEvent.click(await screen.findByTestId('software-library-pager-page-2'));
    await waitFor(() => expect(cards()).toHaveLength(50));
    search('pack');
    search(' PACKAGE 119 ');
    await waitFor(() => expect(cards()).toEqual(['p119']));
    expect(listReads()).toHaveLength(3);
    expect(listReads().at(-1)).toEqual({ page: '1', limit: '50', search: 'PACKAGE 119' });
  });

  it('offers a category that no package of the page has, and finds its package', async () => {
    serveCatalog(() => LIBRARY);
    render(<SoftwareCatalog />);
    await waitFor(() => expect(cards()).toHaveLength(50));
    expect(await screen.findByRole('option', { name: 'Application' })).toBeInTheDocument();
    fireEvent.change(screen.getByRole('combobox', { name: 'Category' }), { target: { value: 'application' } });
    await waitFor(() => expect(cards()).toEqual(['p119']));
  });

  it('does not call a package without a category a utility', async () => {
    serveCatalog(() => [{ ...ITEM, category: null }]);
    render(<SoftwareCatalog />);
    expect(await screen.findByTestId('catalog-card-cat-1')).not.toHaveTextContent('Utility');
  });

  it('tells no match from an empty library, and clears every filter', async () => {
    window.location.hash = '#catalog&source=brew';
    serveCatalog(() => LIBRARY);
    render(<SoftwareCatalog />);
    fireEvent.click(await screen.findByTestId('software-library-no-match-clear-filters'));
    await waitFor(() => expect(cards()).toHaveLength(50));
    expect(window.location.hash).toBe('#catalog');
    expect(screen.queryByText(/No software packages yet/i)).not.toBeInTheDocument();
  });

  it('shows a failed read as an error with Retry, never as none', async () => {
    let fail = true;
    serveCatalog(() => [ITEM], (url) => (isCatalogRead(url) && !url.includes('integrationsOnly') && fail ? jsonResponse({}, false) : undefined));
    render(<SoftwareCatalog />);
    const retry = await screen.findByTestId('software-library-error-retry');
    expect(screen.queryByText(/No software packages yet/i)).not.toBeInTheDocument();
    fail = false;
    fireEvent.click(retry);
    expect(await screen.findByTestId('catalog-card-cat-1')).toBeInTheDocument();
  });

  it('says so when the categories could not be read, and reads them again', async () => {
    let fail = true;
    serveCatalog(() => LIBRARY, (url) => (url.includes('includeCategories') && fail ? jsonResponse({}, false) : undefined));
    render(<SoftwareCatalog />);
    const retry = await screen.findByTestId('software-library-categories-error-retry');
    fail = false;
    fireEvent.click(retry);
    expect(await screen.findByRole('option', { name: 'Application' })).toBeInTheDocument();
  });

  it('knows an integration package that is on another page: it is not offered again, and its state is read', async () => {
    ownerScope.isPartnerScope = true;
    const s1 = { ...ITEM, id: 's1', name: 'Zz SentinelOne', category: 'security', integrationProvider: 'sentinelone', versionCount: 1 };
    serveCatalog(() => [...LIBRARY, s1], (url) =>
      url === '/software/builtin-packages' ? jsonResponse({ data: [] }) : undefined);
    render(<SoftwareCatalog />);
    expect(await screen.findByTestId('builtin-package-row-huntress')).toBeInTheDocument();
    expect(screen.queryByTestId('builtin-package-row-sentinelone')).not.toBeInTheDocument();
    expect(cards()).not.toContain('s1');
    expect(fetchMock).toHaveBeenCalledWith('/s1/integration');
  });

  it('gives the wizard the name of the package that was pressed, also when the list shows others by then', async () => {
    serveCatalog(() => LIBRARY);
    render(<SoftwareCatalog />);
    const card = await screen.findByTestId('catalog-card-p3');
    fireEvent.click(within(card).getByRole('button', { name: /^Deploy$/ }));
    fireEvent.change(screen.getByRole('searchbox', { hidden: true }), { target: { value: 'Package 119' } });
    await waitFor(() => expect(cards()).toEqual(['p119']));
    expect(screen.getByTestId('wizard')).toHaveTextContent('wizard:p3');
    expect(screen.getByTestId('wizard')).toHaveAttribute('data-asked-name', 'Package 003');
  });

  it('shows a new package wherever it belongs in the list', async () => {
    const items = [...LIBRARY];
    serveCatalog(() => items);
    render(<SoftwareCatalog />);
    await waitFor(() => expect(cards()).toHaveLength(50));
    fireEvent.change(screen.getByRole('combobox', { name: 'Category' }), { target: { value: 'application' } });
    items.push({ ...ITEM, id: 'new', name: 'Zz New' });
    act(() => addModal.onCreated!({ id: 'new', name: 'Zz New', vendor: '', category: 'utility', description: '', createdAt: '', versionCount: 0 }));
    await waitFor(() => expect(cards()).toEqual(['new']));
    expect(screen.getByRole('searchbox')).toHaveValue('Zz New');
  });
});

describe('SoftwareCatalog delete', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    showToast.mockReset();
  });

  it('deletes a package via DELETE /software/catalog/:id and removes it from the list', async () => {
    let deleted = false;
    serveCatalog(() => (deleted ? [] : [ITEM]), (_url, init) => {
      if (init?.method !== 'DELETE') return undefined;
      deleted = true;
      return jsonResponse({ success: true, id: ITEM.id });
    });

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
      expect(fetchMock).toHaveBeenCalledWith('/software/catalog/cat-1?orgId=org-1', { method: 'DELETE' })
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
    serveCatalog(() => [orgLessItem], (_url, init) =>
      init?.method === 'DELETE' ? jsonResponse({ success: true, id: ITEM.id }) : undefined);

    render(<SoftwareCatalog />);
    await waitFor(() => expect(screen.getByText('TestApp')).toBeInTheDocument());

    fireEvent.click(screen.getByText('TestApp'));
    const deleteButtons = await screen.findAllByRole('button', { name: /Delete/ });
    fireEvent.click(deleteButtons[0]);
    expect(await screen.findByText('Delete package?')).toBeInTheDocument();

    const confirmButtons = screen.getAllByRole('button', { name: /^Delete$/ });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/software/catalog/cat-1', { method: 'DELETE' })
    );
  });

  it('does not call the API when the delete is cancelled', async () => {
    serveCatalog(() => [ITEM]);

    render(<SoftwareCatalog />);
    await waitFor(() => expect(screen.getByText('TestApp')).toBeInTheDocument());

    fireEvent.click(screen.getByText('TestApp'));
    const deleteButtons = await screen.findAllByRole('button', { name: /Delete/ });
    fireEvent.click(deleteButtons[0]);
    expect(await screen.findByText('Delete package?')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByText('Delete package?')).not.toBeInTheDocument());
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toEqual([]);
    // Still present (in the card and the still-open detail modal).
    expect(screen.getAllByText('TestApp').length).toBeGreaterThan(0);
  });
});

describe('SoftwareCatalog edit', () => {
  const FULL = { ...ITEM, isManaged: false, websiteUrl: 'https://acme.example', iconUrl: null };
  let rows: Row[];
  let answer: (body: Row) => Response | Promise<Response>;
  const patches = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH')
    .map(([url, init]) => [url, JSON.parse(String(init?.body))]);
  const dialog = () => screen.getByTestId('edit-package-dialog');
  const type = (label: string, value: string) =>
    fireEvent.change(within(dialog()).getByLabelText(label), { target: { value } });
  const openFromCard = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Edit TestApp' }));
    await screen.findByTestId('edit-package-dialog');
  };

  beforeEach(() => {
    fetchMock.mockReset();
    showToast.mockReset();
    account.user = undefined;
    perms.can = () => true;
    rows = [FULL];
    answer = (body) => {
      rows = [{ ...rows[0], ...body }];
      return jsonResponse({ data: rows[0] });
    };
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      init?.method === 'PATCH'
        ? answer(JSON.parse(String(init.body)))
        : jsonResponse(isCatalogRead(url) ? catalogAnswer(url, rows) : { data: null }));
  });

  it('sends only what was changed, for the organization of the package, and shows it in the list', async () => {
    render(<SoftwareCatalog />);
    await openFromCard();
    expect(screen.getByTestId('edit-package-save')).toBeDisabled();
    type('Name', '  Test App ');
    fireEvent.click(screen.getByTestId('edit-package-save'));
    expect(await screen.findByText('Test App')).toBeInTheDocument();
    expect(patches()).toEqual([['/software/catalog/cat-1?orgId=org-1', { name: 'Test App' }]]);
    expect(screen.queryByTestId('edit-package-dialog')).toBeNull();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: expect.stringContaining('Test App') }));
  });

  it('leaves a stored text with outer blanks alone until it is changed', async () => {
    rows = [{ ...FULL, description: 'Stored text\n' }];
    render(<SoftwareCatalog />);
    await openFromCard();
    expect(screen.getByTestId('edit-package-save')).toBeDisabled();
    type('Name', 'Test App');
    fireEvent.click(screen.getByTestId('edit-package-save'));
    await waitFor(() => expect(patches()).toEqual([['/software/catalog/cat-1?orgId=org-1', { name: 'Test App' }]]));
  });

  it('offers every field of the route, and can empty the texts', async () => {
    render(<SoftwareCatalog />);
    await openFromCard();
    type('Vendor', '');
    type('Description', 'New text');
    type('Category', 'media');
    type('Website', 'https://acme.example/app');
    type('Icon address', 'https://acme.example/icon.png');
    fireEvent.click(within(dialog()).getByLabelText('Managed package'));
    fireEvent.click(screen.getByTestId('edit-package-save'));
    await waitFor(() => expect(patches()).toEqual([['/software/catalog/cat-1?orgId=org-1', {
      vendor: '', description: 'New text', category: 'media', websiteUrl: 'https://acme.example/app',
      iconUrl: 'https://acme.example/icon.png', isManaged: true,
    }]]));
  });

  it('shows the new values in the open record at once, before the list is read again', async () => {
    render(<SoftwareCatalog />);
    fireEvent.click(await screen.findByText('TestApp'));
    fireEvent.click(await screen.findByTestId('package-edit'));
    await screen.findByTestId('edit-package-dialog');
    const reads = listReads().length;
    const read = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url, init) =>
      isCatalogRead(String(url)) ? new Promise<Response>(() => {}) : read(url, init));
    type('Name', 'Test App');
    type('Description', 'New text');
    fireEvent.click(screen.getByTestId('edit-package-save'));
    expect(await screen.findByRole('heading', { name: 'Test App' })).toBeInTheDocument();
    // The list is asked for again right after, and here it never answers.
    await waitFor(() => expect(listReads().length).toBe(reads + 1));
    expect(screen.queryByText('TestApp')).toBeNull();
    expect(screen.getAllByText('New text')).toHaveLength(2);
  });

  it('gives an open deploy wizard the new name', async () => {
    let send: () => void = () => {};
    const saved = answer;
    answer = (body) => new Promise<Response>((resolve) => { send = () => resolve(saved(body) as Response); });
    render(<SoftwareCatalog />);
    await openFromCard();
    type('Name', 'Test App');
    fireEvent.click(screen.getByTestId('edit-package-save'));
    act(() => {
      window.location.hash = '#deploy=7d8e6a52-1111-4222-8333-944445555666';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    const wizard = await screen.findByTestId('wizard');
    await act(async () => { send(); });
    expect(wizard).toHaveAttribute('data-changed-name', 'Test App');
  });

  it('refuses a missing name and an address that is no web address, and says that an address cannot be removed', async () => {
    render(<SoftwareCatalog />);
    await openFromCard();
    type('Name', ' ');
    expect(screen.getByTestId('edit-package-save')).toBeDisabled();
    expect(dialog()).toHaveTextContent(/Name/);
    type('Name', 'TestApp');
    type('Website', 'javascript:alert(1)');
    expect(dialog()).toHaveTextContent('Enter an address that starts with https:// or http://');
    expect(screen.getByTestId('edit-package-save')).toBeDisabled();
    type('Website', '');
    expect(dialog()).toHaveTextContent(/can be changed, but not removed/);
    expect(screen.getByTestId('edit-package-save')).toBeDisabled();
    expect(patches()).toEqual([]);
  });

  it('says what a new name means for flows, tied to the field, and only while the name differs', async () => {
    render(<SoftwareCatalog />);
    await openFromCard();
    const name = within(dialog()).getByLabelText('Name');
    expect(name).not.toHaveAccessibleDescription();
    type('Vendor', 'Other');
    expect(name).not.toHaveAccessibleDescription();
    type('Name', 'Test App');
    expect(name).toHaveAccessibleDescription(/Flows compare this name with the installed software\. While no installed software has the new name, a flow installs the package again on each run\./);
    type('Name', 'TestApp');
    expect(name).not.toHaveAccessibleDescription();
  });

  it('closes beside the dialog and with Escape only while nothing was changed', async () => {
    render(<SoftwareCatalog />);
    const beside = () => fireEvent.click(screen.getByRole('dialog').parentElement!);
    const escape = () => fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    for (const leave of [beside, escape]) {
      await openFromCard();
      type('Description', 'New text');
      leave();
      expect(within(dialog()).getByLabelText('Description')).toHaveValue('New text');
      type('Description', FULL.description as string);
      leave();
      expect(screen.queryByTestId('edit-package-dialog')).toBeNull();
    }
    await openFromCard();
    type('Description', 'New text');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('edit-package-dialog')).toBeNull();
  });

  it('stays open while it saves', async () => {
    let send!: () => void;
    const saved = answer;
    answer = (body) => new Promise<Response>((resolve) => { send = () => resolve(saved(body) as Response); });
    render(<SoftwareCatalog />);
    await openFromCard();
    type('Name', 'Test App');
    fireEvent.click(screen.getByTestId('edit-package-save'));
    await waitFor(() => expect(patches()).toHaveLength(1));
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('dialog').parentElement!);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(dialog()).toBeInTheDocument();
    await act(async () => { send(); });
    expect(screen.queryByTestId('edit-package-dialog')).toBeNull();
  });

  it('shows what a newer list says, not the saved edit', async () => {
    answer = (body) => {
      const mine = { ...rows[0], ...body };
      // Somebody else changes the package before the list is read again.
      rows = [{ ...mine, name: 'Newer Name' }];
      return jsonResponse({ data: mine });
    };
    render(<SoftwareCatalog />);
    await openFromCard();
    type('Name', 'Test App');
    fireEvent.click(screen.getByTestId('edit-package-save'));
    expect(await screen.findByText('Newer Name')).toBeInTheDocument();
    expect(screen.queryByText('Test App')).toBeNull();
  });

  it('keeps the typed text and says why when the server refuses', async () => {
    answer = () => jsonResponse({ error: 'No' }, false, 403);
    render(<SoftwareCatalog />);
    await openFromCard();
    type('Name', 'Test App');
    fireEvent.click(screen.getByTestId('edit-package-save'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(within(dialog()).getByLabelText('Name')).toHaveValue('Test App');
    expect(screen.getByTestId('edit-package-save')).toBeEnabled();
  });

  it('says that the result is not known when no answer came, and reads the library again', async () => {
    answer = () => Promise.reject(new TypeError('Failed to fetch'));
    render(<SoftwareCatalog />);
    await openFromCard();
    const reads = listReads().length;
    type('Name', 'Test App');
    fireEvent.click(screen.getByTestId('edit-package-save'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringMatching(/not known/i) })));
    await waitFor(() => expect(listReads().length).toBe(reads + 1));
  });

  it.each([
    ['read alone', [], []],
    ['write', ['write'], ['Add Package', 'Edit TestApp', 'Delete']],
    ['execute', ['execute'], ['Bulk Deploy', 'Deploy', 'Deploy in the record']],
  ])('offers what the account may do: %s', async (_name, granted, offered) => {
    perms.can = (resource, action) => resource === 'devices' && ['read', ...granted].includes(action);
    render(<SoftwareCatalog />);
    const card = await screen.findByTestId(/^catalog-card-/);
    const shown = (name: string, within_: HTMLElement) => within(within_).queryByRole('button', { name }) !== null;
    const seen = ['Add Package', 'Bulk Deploy'].filter((name) => shown(name, document.body));
    for (const name of ['Edit TestApp', 'Deploy']) if (shown(name, card)) seen.push(name);
    fireEvent.click(screen.getByText('TestApp'));
    const record = await screen.findByRole('dialog');
    if (shown('Delete', record)) seen.push('Delete');
    if (shown('Deploy', record)) seen.push('Deploy in the record');
    expect(seen.sort()).toEqual([...offered].sort());
    fireEvent.click(within(record).getByRole('button', { name: 'Versions' }));
    expect(screen.getByTestId('version-manager-probe')).toHaveAttribute('data-can-write', String(granted.includes('write')));
  });

  it('shows no Edit without the permission to change software', async () => {
    perms.can = (resource, action) => !(resource === 'devices' && action === 'write');
    render(<SoftwareCatalog />);
    fireEvent.click(await screen.findByText('TestApp'));
    await screen.findByRole('dialog');
    expect(screen.queryByTestId('package-edit')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit TestApp' })).toBeNull();
  });

  it.each([
    ['an integration package', { integrationProvider: 'huntress' }],
    ['a package of an integration this page has no name for', { integrationProvider: 'bitdefender' }],
    ['a Breeze package', { builtinPackageKey: 'controld_windows' }],
  ])('shows no Edit for %s', async (_kind, extra) => {
    rows = [{ ...FULL, orgId: null, partnerId: 'partner-1', ...extra }];
    render(<SoftwareCatalog />);
    fireEvent.click(await screen.findByText('TestApp'));
    await screen.findByRole('dialog');
    expect(screen.queryByTestId('package-edit')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit TestApp' })).toBeNull();
  });

  it('says why a package shared by all organizations has no Edit, and offers it with the right to change it', async () => {
    rows = [{ ...FULL, orgId: null, partnerId: 'partner-1' }];
    account.user = { canManagePartnerWide: false };
    const { unmount } = render(<SoftwareCatalog />);
    fireEvent.click(await screen.findByText('TestApp'));
    expect(await screen.findByTestId('package-edit-blocked')).toHaveTextContent(/only be changed by a full-access partner admin/i);
    expect(screen.queryByTestId('package-edit')).toBeNull();
    unmount();
    account.user = { canManagePartnerWide: true };
    render(<SoftwareCatalog />);
    await openFromCard();
    type('Name', 'Test App');
    fireEvent.click(screen.getByTestId('edit-package-save'));
    await waitFor(() => expect(patches()).toEqual([['/software/catalog/cat-1', { name: 'Test App' }]]));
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
    if (isCatalogRead(url)) return Promise.resolve(jsonResponse(catalogAnswer(url, items as Row[])));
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

const TOTALS: Record<string, number> = { in_progress: 2, pending: 1, completed: 3, failed: 4 };

/** Route catalog + summary fetches by URL so hash-driven mounts are order-robust. */
function routeDeployments() {
  fetchMock.mockImplementation((url: string) => {
    if (isCatalogRead(url)) return Promise.resolve(jsonResponse(catalogAnswer(url, [ITEM])));
    if (url.startsWith('/software/deployments?')) {
      const status = new URLSearchParams(url.split('?')[1]).get('status') ?? '';
      return Promise.resolve(jsonResponse({ data: [], pagination: { total: TOTALS[status] ?? 0 } }));
    }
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
    expect(screen.getByTestId('deployment-summary-in_progress')).toHaveTextContent('2');
    expect(screen.getByTestId('deployment-summary-pending')).toHaveTextContent('1');
    expect(screen.getByTestId('deployment-summary-completed')).toHaveTextContent('3');
    expect(screen.getByTestId('deployment-summary-failed')).toHaveTextContent('4');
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

  it('keeps the filters of the deployment list in the address, also after a deployment was opened from it', async () => {
    routeDeployments();
    setHash('deployments&status=failed&page=2');
    render(<SoftwareCatalog />);
    fireEvent.click(await screen.findByTestId('select-deployment'));
    expect(window.location.hash).toBe('#deployment=dep-7&org=org-1');
    fireEvent.click(await screen.findByTestId('progress-back'));
    expect(await screen.findByTestId('deployment-list-probe')).toBeInTheDocument();
    expect(window.location.hash).toBe('#deployments&status=failed&page=2');
  });

  it('a deployment of a fleet request opens with its organization, again after a reload, and Back returns to the request', async () => {
    routeDeployments();
    setHash('fleet-request=req-1');
    const first = render(<SoftwareCatalog />);
    fireEvent.click(await screen.findByTestId('select-fleet-deployment'));
    expect(await screen.findByTestId('deployment-progress-probe')).toHaveTextContent('progress:dep-9');
    expect(screen.getByTestId('deployment-progress-probe')).toHaveAttribute('data-org', 'org-2');

    // The address alone opens the same deployment.
    const link = window.location.hash;
    first.unmount();
    setHash('');
    setHash(link.slice(1));
    render(<SoftwareCatalog />);
    expect(await screen.findByTestId('deployment-progress-probe')).toHaveAttribute('data-org', 'org-2');

    fireEvent.click(screen.getByTestId('progress-back'));
    expect(await screen.findByTestId('fleet-request-probe')).toHaveTextContent('request:req-1');
    expect(window.location.hash).toBe('#fleet-request=req-1');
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
    expect(window.location.hash).toBe('#deployment=dep-7&org=org-1');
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

  describe('a link that names the devices\' organization', () => {
    const org = (id: string, name: string) => ({ id, name, status: 'active' }) as never;
    const headerOrg = (currentOrgId: string | null) =>
      useOrgStore.setState({
        currentOrgId, allOrgs: currentOrgId === null, organizationsLoaded: true, error: null,
        organizations: [org('org-header', 'Header Org'), org('org-device', 'Device Org')],
      });
    afterEach(() => useOrgStore.setState({ currentOrgId: null, allOrgs: false, organizations: [], organizationsLoaded: false }));

    it.each([['another organization', 'org-header'], ['All organizations', null]])(
      'moves the header there from %s before it opens the wizard with the device',
      async (_name, header) => {
        routeDeployments();
        headerOrg(header);
        setHash('deploy=dev-a&org=org-device');
        render(<SoftwareCatalog />);
        expect(await screen.findByTestId('wizard')).toHaveTextContent('devices:dev-a');
        expect(useOrgStore.getState().currentOrgId).toBe('org-device');
        expect(window.location.hash).toBe('');
        expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Switched to Device Org' });
      },
    );

    it('waits for the list of organizations', async () => {
      routeDeployments();
      headerOrg('org-header');
      useOrgStore.setState({ organizationsLoaded: false, organizations: [] });
      setHash('deploy=dev-a&org=org-device');
      render(<SoftwareCatalog />);
      await screen.findByText('TestApp');
      expect(screen.queryByTestId('wizard')).toBeNull();
      act(() => headerOrg('org-header'));
      expect(await screen.findByTestId('wizard')).toHaveTextContent('devices:dev-a');
    });

    it('opens no wizard for an organization the user cannot open, and says so', async () => {
      routeDeployments();
      headerOrg('org-header');
      setHash('deploy=dev-a&org=org-hidden');
      render(<SoftwareCatalog />);
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' })));
      expect(screen.queryByTestId('wizard')).toBeNull();
      expect(useOrgStore.getState().currentOrgId).toBe('org-header');
      expect(window.location.hash).toBe('');
    });
  });

  it('#versions=<catalogId> (#6960 W04 deep link) opens that package on its Versions tab, and stands for a reload', async () => {
    routeDeployments();
    setHash('versions=cat-1');
    render(<SoftwareCatalog />);

    expect(await screen.findByTestId('version-manager-probe')).toHaveTextContent('versions:cat-1');
    expect(window.location.hash).toBe('#versions=cat-1');
  });

  it('#versions=<id> outside the loaded page is fetched by id and opened', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (isCatalogRead(url)) return Promise.resolve(jsonResponse(catalogAnswer(url, [ITEM])));
      if (url === '/software/catalog/cat-far')
        return Promise.resolve(jsonResponse({ data: { ...ITEM, id: 'cat-far', name: 'SentinelOne Agent', integrationProvider: 'sentinelone' } }));
      return Promise.resolve(jsonResponse({ data: null }));
    });
    setHash('versions=cat-far');
    render(<SoftwareCatalog />);

    expect(await screen.findByTestId('version-manager-probe')).toHaveTextContent('versions:cat-far');
    expect(window.location.hash).toBe('#versions=cat-far');
  });

  it('#versions=<unknown id> opens nothing and is cleared (by-id lookup 404s)', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (isCatalogRead(url)) return Promise.resolve(jsonResponse(catalogAnswer(url, [ITEM])));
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
    expect(window.location.hash).toBe('#catalog');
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
    if (isCatalogRead(url)) return Promise.resolve(jsonResponse(catalogAnswer(url, items as Row[])));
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

  it('never offers "connect" while it is not known which integration packages the library holds', async () => {
    ownerScope.isPartnerScope = true;
    serveCatalog(() => [KEYED_ITEM], (url) => {
      if (url.includes('integrationsOnly')) return jsonResponse({}, false);
      return url === '/software/builtin-packages'
        ? jsonResponse({ data: [{ ...BUILTIN_ROWS[0], key: 'nextdns_windows', name: 'NextDNS CLI (Windows)', catalogId: null }] })
        : undefined;
    });
    render(<SoftwareCatalog />);
    expect(await screen.findByTestId('builtin-package-row-nextdns_windows')).toBeInTheDocument();
    expect(await screen.findByTestId('software-library-categories-error')).toBeInTheDocument();
    expect(screen.queryByTestId('builtin-package-row-huntress')).not.toBeInTheDocument();
    expect(screen.queryByTestId('builtin-package-row-sentinelone')).not.toBeInTheDocument();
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
      if (isCatalogRead(url)) return Promise.resolve(jsonResponse(catalogAnswer(url, [ITEM])));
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

describe('SoftwareCatalog — make partner-wide (#15261)', () => {
  beforeEach(() => {
    account.user = { canManagePartnerWide: true };
    perms.can = () => true;
    perms.list = [];
    fetchMock.mockReset();
    showToast.mockReset();
  });
  afterEach(() => { account.user = undefined; });

  const open = async (item: Row) => {
    fetchMock.mockImplementation(async (url: string) =>
      isCatalogRead(url)
        ? jsonResponse({ data: [item], total: 1 })
        : jsonResponse({ data: { ...item, orgId: null, partnerId: 'partner-1' } }),
    );
    render(<SoftwareCatalog />);
    fireEvent.click(await screen.findByText('TestApp'));
    await screen.findByRole('dialog');
  };
  const posts = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('make-partner-wide'));

  it('asks first, then posts for the package’s own organization', async () => {
    await open(ITEM);
    fireEvent.click(screen.getByTestId('package-make-partner-wide'));
    expect(screen.getByTestId('package-make-partner-wide-dialog')).toHaveTextContent(/cannot be undone/i);
    expect(posts()).toHaveLength(0);

    fireEvent.click(screen.getByTestId('package-make-partner-wide-confirm'));

    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toEqual([
      '/software/catalog/cat-1/make-partner-wide?orgId=org-1',
      { method: 'POST' },
    ]);
    await waitFor(() => expect(screen.queryByTestId('package-make-partner-wide-dialog')).toBeNull());
  });

  it('is not offered without the partner-wide right', async () => {
    account.user = { canManagePartnerWide: false };
    await open(ITEM);
    expect(screen.getByTestId('package-edit')).toBeInTheDocument();
    expect(screen.queryByTestId('package-make-partner-wide')).toBeNull();
  });

  it('is not offered for a package that is already partner-wide', async () => {
    await open({ ...ITEM, orgId: null, partnerId: 'partner-1' });
    expect(screen.queryByTestId('package-make-partner-wide')).toBeNull();
  });
});
