/** The library's search, category and open package stand in the address: a reload, Back and a sent link keep them. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  waitForPendingRefresh: async () => {},
  useAuthStore: Object.assign((selector: (s: unknown) => unknown) => selector({ tokens: null, user: undefined }), { getState: () => ({ tokens: null }) }),
}));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));
vi.mock('./DeploymentWizard', () => ({ default: ({ initialCatalogId }: { initialCatalogId?: string }) => <div data-testid="wizard">{initialCatalogId}</div> }));
vi.mock('./AddPackageModal', () => ({ default: ({ onCreated }: { onCreated: (pkg: unknown) => void }) => <button data-testid="created" onClick={() => onCreated({ id: 'cat-a', name: 'Alpha' })} /> }));
vi.mock('./SoftwareVersionManager', () => ({
  default: ({ catalogId, onBusyChange }: { catalogId: string; onBusyChange?: (busy: boolean) => void }) => (
    <div data-testid="versions">
      {catalogId}
      <button data-testid="upload-starts" onClick={() => onBusyChange?.(true)} />
      <button data-testid="upload-ends" onClick={() => onBusyChange?.(false)} />
    </div>
  ),
}));
vi.mock('./DeploymentList', () => ({ default: () => <div data-testid="deployments" /> }));
vi.mock('./DeploymentSummaryCards', () => ({ default: () => null }));
vi.mock('../../hooks/useDefaultOwnerScope', () => ({ useDefaultOwnerScope: () => ({ isPartnerScope: false, defaultOwnerScope: 'organization' }) }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => account }));
const account = vi.hoisted(() => ({ permissions: [] as unknown[] | undefined, can: (_resource: string, _action: string): boolean => true }));

import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import SoftwareCatalog from './SoftwareCatalog';

const row = (id: string, name: string, category: string) => ({ id, orgId: 'org-1', name, vendor: 'V', category, description: '', createdAt: '2026-06-14T00:00:00Z' });
const ALPHA = row('cat-a', 'Alpha', 'browser');
const BETA = row('cat-b', 'Beta', 'utility');
const FAR = row('cat-far', 'Far Away', 'media');

let total: number | undefined;
let byId: (id: string) => Response | Promise<Response>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const listReads = () => vi.mocked(fetchWithAuth).mock.calls.map(([url]) => String(url))
  .filter((url) => url.startsWith('/software/catalog?') && !url.includes('integrationsOnly'))
  .map((url) => new URLSearchParams(url.split('?')[1]));

beforeEach(() => {
  showToast.mockReset();
  total = undefined;
  Object.assign(account, { permissions: [], can: () => true });
  window.history.replaceState(null, '', '/software');
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizations: [{ id: 'org-1', name: 'Acme Dental' }] } as never);
  byId = (id) => (id === FAR.id ? json({ data: FAR }) : json({ error: 'Catalog item not found' }, 404));
  vi.mocked(fetchWithAuth).mockReset();
  vi.mocked(fetchWithAuth).mockImplementation(async (url) => {
    const path = String(url);
    if (path.startsWith('/software/catalog/')) return byId(path.split('/').at(-1)!);
    const params = new URLSearchParams(path.split('?')[1]);
    const search = params.get('search')?.toLowerCase() ?? '';
    const data = [ALPHA, BETA].filter((item) => item.name.toLowerCase().includes(search) && (!params.has('category') || params.get('category') === item.category));
    return json({ data, pagination: { total: total ?? data.length }, categories: ['browser', 'utility'] });
  });
});

const search = () => screen.getByRole('searchbox') as HTMLInputElement;
const reload = () => { cleanup(); vi.mocked(fetchWithAuth).mockClear(); render(<SoftwareCatalog />); };
const go = (hash: string) => act(async () => {
  window.history.pushState(null, '', `/software${hash}`);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
});

describe('search and category', () => {
  it('are kept after a reload, in the controls and in what is asked', async () => {
    render(<SoftwareCatalog />);
    await screen.findByTestId('catalog-card-cat-b');
    fireEvent.change(search(), { target: { value: 'alp ' } });
    await waitFor(() => expect(window.location.hash).toBe('#catalog&search=alp'));
    // The typed text stays as typed.
    expect(search().value).toBe('alp ');
    fireEvent.change(screen.getByRole('combobox', { name: 'Category' }), { target: { value: 'browser' } });
    expect(window.location.hash).toBe('#catalog&search=alp&category=browser');

    reload();
    await screen.findByTestId('catalog-card-cat-a');
    expect(search().value).toBe('alp');
    expect(screen.getByRole('combobox', { name: 'Category' })).toHaveValue('browser');
    expect(screen.queryByTestId('catalog-card-cat-b')).toBeNull();
    expect(listReads().at(-1)!.get('search')).toBe('alp');
    expect(listReads().at(-1)!.get('category')).toBe('browser');
  });

  it('are still there after a look at the deployments', async () => {
    await go('#catalog&search=alp&category=browser');
    render(<SoftwareCatalog />);
    await screen.findByTestId('catalog-card-cat-a');
    fireEvent.click(screen.getByTestId('software-tab-deployments'));
    await screen.findByTestId('deployments');
    fireEvent.click(screen.getByTestId('software-tab-catalog'));
    expect(window.location.hash).toBe('#catalog&search=alp&category=browser');
    expect(search().value).toBe('alp');
    expect(screen.getByTestId('catalog-card-cat-a')).toBeInTheDocument();
  });

  it('follow the address when it changes, also after typing', async () => {
    render(<SoftwareCatalog />);
    await screen.findByTestId('catalog-card-cat-b');
    fireEvent.change(search(), { target: { value: 'alp' } });
    await waitFor(() => expect(window.location.hash).toBe('#catalog&search=alp'));
    await go('#catalog&search=bet');
    expect(search().value).toBe('bet');
    await go('');
    expect(search().value).toBe('');
    await waitFor(() => expect(screen.getByTestId('catalog-card-cat-a')).toBeInTheDocument());
  });
});

describe('the open package', () => {
  it('has an address with its tab: a reload opens it again, and closing it leaves the list as it was', async () => {
    await go('#catalog&search=alp');
    render(<SoftwareCatalog />);
    fireEvent.click(await screen.findByTestId('catalog-card-cat-a'));
    expect(window.location.hash).toBe('#catalog&search=alp&package=cat-a');
    fireEvent.click(screen.getByRole('button', { name: 'Versions' }));
    expect(window.location.hash).toBe('#catalog&search=alp&package=cat-a&packageTab=versions');

    reload();
    expect(await screen.findByTestId('versions')).toHaveTextContent('cat-a');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(window.location.hash).toBe('#catalog&search=alp'));
  });

  it('closes when the person goes back', async () => {
    render(<SoftwareCatalog />);
    fireEvent.click(await screen.findByTestId('catalog-card-cat-a'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await go('#catalog');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('is read by its id when the page of the list does not hold it', async () => {
    await go('#catalog&package=cat-far');
    render(<SoftwareCatalog />);
    expect(await screen.findByRole('dialog')).toHaveTextContent('Far Away');
  });

  it('is said to be gone when it is, and leaves the address', async () => {
    await go('#catalog&search=alp&package=cat-gone');
    render(<SoftwareCatalog />);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: 'This package is not in the library of Acme Dental. If it belongs to another organization, choose that one at the top of the page and open the link again.' }));
    expect(window.location.hash).toBe('#catalog&search=alp');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('is called gone from the whole library when all organizations are in view', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: true } as never);
    await go('#catalog&package=cat-gone');
    render(<SoftwareCatalog />);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: 'This package is not in the library' }));
  });

  it('is not called gone when it could not be read, and can be read again', async () => {
    byId = () => json({ error: 'boom' }, 500);
    await go('#catalog&package=cat-far');
    render(<SoftwareCatalog />);
    expect(await screen.findByTestId('software-package-error')).toHaveTextContent('The package could not be loaded');
    expect(window.location.hash).toBe('#catalog&package=cat-far');
    expect(showToast).not.toHaveBeenCalled();
    byId = () => json({ data: FAR });
    fireEvent.click(screen.getByRole('button', { name: /retry|try again/i }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('Far Away');
    expect(screen.queryByTestId('software-package-error')).toBeNull();
  });

  it('never opens one that answers after another was opened', async () => {
    let late!: (response: Response) => void;
    byId = () => new Promise((resolve) => { late = resolve; });
    await go('#catalog&package=cat-far');
    render(<SoftwareCatalog />);
    await waitFor(() => expect(late).toBeDefined());
    await go('#catalog&package=cat-b');
    expect(await screen.findByRole('dialog')).toHaveTextContent('Beta');
    await act(async () => { late(json({ data: FAR })); });
    expect(screen.getByRole('dialog')).toHaveTextContent('Beta');
    expect(showToast).not.toHaveBeenCalled();
  });

  it('gives way to the wizard when Deploy is pressed in it', async () => {
    render(<SoftwareCatalog />);
    fireEvent.click(await screen.findByTestId('catalog-card-cat-a'));
    const buttons = screen.getAllByRole('button', { name: 'Deploy' });
    fireEvent.click(buttons[buttons.length - 1]!);
    expect(screen.getByTestId('wizard')).toHaveTextContent('cat-a');
    await waitFor(() => expect(window.location.hash).toBe(''));
    expect(screen.getByTestId('wizard')).toHaveTextContent('cat-a');
  });
});

describe('the history of the page', () => {
  it('Back closes the package and keeps what was typed just before it was opened', async () => {
    window.history.replaceState({ index: 0, scrollX: 0, scrollY: 0 }, '', '/software#catalog');
    render(<SoftwareCatalog />);
    await screen.findByTestId('catalog-card-cat-a');
    fireEvent.change(search(), { target: { value: 'alp' } });
    fireEvent.click(screen.getByTestId('catalog-card-cat-a'));
    expect(window.location.hash).toBe('#catalog&search=alp&package=cat-a');
    // Without a state the router ignores the entry: Back from another page would show that page's content.
    await waitFor(() => expect(window.history.state).not.toBeNull());
    act(() => window.history.back());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe('#catalog&search=alp');
    expect(search().value).toBe('alp');
  });

  it('leads back to the deployments after a package was added from there', async () => {
    await go('#deployments');
    render(<SoftwareCatalog />);
    const before = window.history.length;
    fireEvent.click(screen.getByTestId('created'));
    expect(window.location.hash).toBe('#catalog&search=Alpha');
    expect(window.history.length).toBe(before + 1);
  });
});

describe('a package that cannot be read', () => {
  it('does not open by itself when a later search holds it', async () => {
    byId = () => json({ error: 'boom' }, 500);
    await go('#catalog&search=bet&package=cat-a');
    render(<SoftwareCatalog />);
    await screen.findByTestId('software-package-error');
    fireEvent.change(search(), { target: { value: 'alp' } });
    await screen.findByTestId('catalog-card-cat-a');
    await act(async () => {});
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByTestId('software-package-error')).toBeNull();
    expect(window.location.hash).toBe('#catalog&search=alp');
    expect(vi.mocked(fetchWithAuth).mock.calls.filter(([url]) => url === '/software/catalog/cat-a')).toHaveLength(1);
  });

  it.each([[403, "You don't have permission to view this."], [400, 'This package is not in the library']])('leaves the address when a reload cannot help (%i)', async (status, message) => {
    byId = () => json({ error: 'no' }, status);
    await go('#catalog&package=cat-far');
    render(<SoftwareCatalog />);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'warning', message }));
    expect(window.location.hash).toBe('#catalog');
  });
});

it('a question about a deletion cannot be left while the deletion runs', async () => {
  const reads = vi.mocked(fetchWithAuth).getMockImplementation()!;
  let answer!: (response: Response) => void;
  vi.mocked(fetchWithAuth).mockImplementation((url, init) => (init?.method === 'DELETE' ? new Promise((resolve) => { answer = resolve; }) : reads(url, init)));
  render(<SoftwareCatalog />);
  fireEvent.click(await screen.findByTestId('catalog-card-cat-a'));
  fireEvent.click(await screen.findByRole('button', { name: /^Delete/ }));
  fireEvent.click(screen.getByTestId('package-delete-confirm'));
  await waitFor(() => expect(answer).toBeDefined());
  fireEvent.keyDown(screen.getByTestId('package-delete-confirm'), { key: 'Escape' });
  expect(screen.getByTestId('package-delete-confirm')).toBeInTheDocument();
  await act(async () => { answer(json({ success: true })); });
  expect(screen.queryByTestId('package-delete-confirm')).toBeNull();
});

describe('the page of the library', () => {
  it('and its size stand in the address, and a filter starts at page 1 again', async () => {
    total = 75;
    render(<SoftwareCatalog />);
    fireEvent.change(await screen.findByTestId('software-library-pager-size'), { target: { value: '25' } });
    fireEvent.click(await screen.findByTestId('software-library-pager-last'));
    expect(window.location.hash).toBe('#catalog&page=3&size=25');

    reload();
    await waitFor(() => expect(listReads().at(-1)?.get('page')).toBe('3'));
    expect(listReads().at(-1)!.get('limit')).toBe('25');
    expect(screen.getByTestId('software-library-pager-size')).toHaveValue('25');
    fireEvent.change(screen.getByRole('combobox', { name: 'Category' }), { target: { value: 'browser' } });
    expect(window.location.hash).toBe('#catalog&category=browser&size=25');
  });

  it('is the last one when the address names one that is no longer there', async () => {
    const answer = vi.mocked(fetchWithAuth).getMockImplementation()!;
    vi.mocked(fetchWithAuth).mockImplementation(async (url, init) =>
      (new URLSearchParams(String(url).split('?')[1]).get('page') === '9' ? json({ data: [], pagination: { total: 60 }, categories: [] }) : answer(url, init)));
    total = 60;
    await go('#catalog&page=9');
    render(<SoftwareCatalog />);
    expect(await screen.findByTestId('catalog-card-cat-a')).toBeInTheDocument();
    expect(window.location.hash).toBe('#catalog&page=2');
  });
});

describe('closing a package', () => {
  it('leaves no entry behind that Back would stop at', async () => {
    window.history.pushState({ index: 0, scrollX: 0, scrollY: 0 }, '', '/devices');
    window.history.pushState({ index: 1, scrollX: 0, scrollY: 0 }, '', '/software#catalog');
    render(<SoftwareCatalog />);
    for (const id of ['cat-a', 'cat-b', 'cat-a']) {
      fireEvent.click(await screen.findByTestId(`catalog-card-${id}`));
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      expect(screen.queryByRole('dialog')).toBeNull();
      await waitFor(() => expect(window.location.hash).toBe('#catalog'));
    }
    act(() => window.history.back());
    await waitFor(() => expect(window.location.pathname).toBe('/devices'));
  });

  it('stays on the page when a link had opened it', async () => {
    window.history.pushState({ index: 0, scrollX: 0, scrollY: 0 }, '', '/devices');
    window.history.pushState({ index: 1, scrollX: 0, scrollY: 0 }, '', '/software#catalog&package=cat-a');
    render(<SoftwareCatalog />);
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(window.location.pathname + window.location.hash).toBe('/software#catalog');
  });
});

describe('while a version is uploaded or saved', () => {
  const uploading = async () => {
    window.history.replaceState({ index: 0, scrollX: 0, scrollY: 0 }, '', '/software#catalog');
    render(<SoftwareCatalog />);
    fireEvent.click(await screen.findByTestId('catalog-card-cat-a'));
    fireEvent.click(screen.getByRole('button', { name: 'Versions' }));
    fireEvent.click(screen.getByTestId('upload-starts'));
  };
  const ways: [string, () => void][] = [
    ['X', () => fireEvent.click(screen.getByRole('button', { name: 'Close' }))],
    ['Escape', () => fireEvent.keyDown(screen.getByTestId('versions'), { key: 'Escape' })],
    ['the Details tab', () => fireEvent.click(screen.getByRole('button', { name: 'Details' }))],
    ['Back', () => act(() => window.history.back())],
  ];

  it.each(ways)('%s asks first; Stay goes on with it, Leave leaves', async (_way, leave) => {
    await uploading();
    leave();
    expect(await screen.findByTestId('versions-leave')).toHaveTextContent('still being uploaded or saved');
    fireEvent.click(screen.getByRole('button', { name: 'Stay' }));
    expect(screen.queryByTestId('versions-leave')).toBeNull();
    expect(screen.getByTestId('versions')).toBeInTheDocument();
    await waitFor(() => expect(window.location.hash).toBe('#catalog&package=cat-a&packageTab=versions'));

    leave();
    fireEvent.click(await screen.findByTestId('versions-leave-confirm'));
    await waitFor(() => expect(screen.queryByTestId('versions')).toBeNull());
  });

  it('the question goes when the work is done, and nothing is asked after it', async () => {
    await uploading();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await screen.findByTestId('versions-leave');
    fireEvent.click(screen.getByTestId('upload-ends'));
    expect(screen.queryByTestId('versions-leave')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('devices sent here to deploy to', () => {
  const REFUSED = { type: 'error', message: expect.stringContaining('deploy') };

  it.each(['#deploy=dev-a', '#deploy=dev-a&org=org-2'])('%s opens no wizard for a person who may not deploy, and says so', async (hash) => {
    account.can = (_resource, action) => action !== 'execute';
    useOrgStore.setState({ organizationsLoaded: true, organizations: [{ id: 'org-1', name: 'Acme Dental' }, { id: 'org-2', name: 'Birch' }] } as never);
    await go(hash);
    render(<SoftwareCatalog />);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(REFUSED));
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('wizard')).toBeNull();
    expect(useOrgStore.getState().currentOrgId).toBe('org-1');
    expect(window.location.hash).toBe('');
  });

  it('says it as soon as the permissions are read', async () => {
    Object.assign(account, { permissions: undefined, can: () => false });
    await go('#deploy=dev-a');
    const page = render(<SoftwareCatalog />);
    expect(await screen.findByTestId('wizard')).toBeInTheDocument();
    account.permissions = [];
    page.rerender(<SoftwareCatalog />);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(REFUSED));
    expect(screen.queryByTestId('wizard')).toBeNull();
  });
});
