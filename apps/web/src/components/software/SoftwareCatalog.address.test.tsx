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
vi.mock('./SoftwareVersionManager', () => ({ default: ({ catalogId }: { catalogId: string }) => <div data-testid="versions">{catalogId}</div> }));
vi.mock('./DeploymentList', () => ({ default: () => <div data-testid="deployments" /> }));
vi.mock('./DeploymentSummaryCards', () => ({ default: () => null }));
vi.mock('../../hooks/useDefaultOwnerScope', () => ({ useDefaultOwnerScope: () => ({ isPartnerScope: false, defaultOwnerScope: 'organization' }) }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));

import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import SoftwareCatalog from './SoftwareCatalog';

const row = (id: string, name: string, category: string) => ({ id, orgId: 'org-1', name, vendor: 'V', category, description: '', createdAt: '2026-06-14T00:00:00Z' });
const ALPHA = row('cat-a', 'Alpha', 'browser');
const BETA = row('cat-b', 'Beta', 'utility');
const FAR = row('cat-far', 'Far Away', 'media');

let byId: (id: string) => Response | Promise<Response>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const listReads = () => vi.mocked(fetchWithAuth).mock.calls.map(([url]) => String(url))
  .filter((url) => url.startsWith('/software/catalog?') && !url.includes('integrationsOnly'))
  .map((url) => new URLSearchParams(url.split('?')[1]));

beforeEach(() => {
  showToast.mockReset();
  window.history.replaceState(null, '', '/software');
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false } as never);
  byId = (id) => (id === FAR.id ? json({ data: FAR }) : json({ error: 'Catalog item not found' }, 404));
  vi.mocked(fetchWithAuth).mockReset();
  vi.mocked(fetchWithAuth).mockImplementation(async (url) => {
    const path = String(url);
    if (path.startsWith('/software/catalog/')) return byId(path.split('/').at(-1)!);
    const params = new URLSearchParams(path.split('?')[1]);
    const search = params.get('search')?.toLowerCase() ?? '';
    const data = [ALPHA, BETA].filter((item) => item.name.toLowerCase().includes(search) && (!params.has('category') || params.get('category') === item.category));
    return json({ data, pagination: { total: data.length }, categories: ['browser', 'utility'] });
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
    expect(window.location.hash).toBe('#catalog&search=alp');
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
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: 'This package is not in the library' }));
    expect(window.location.hash).toBe('#catalog&search=alp');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('is not called gone when it could not be read', async () => {
    byId = () => json({ error: 'boom' }, 500);
    await go('#catalog&package=cat-far');
    render(<SoftwareCatalog />);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'The package could not be loaded. Reload the page to try again.' }));
    expect(window.location.hash).toBe('#catalog&package=cat-far');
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
    expect(window.location.hash).toBe('#catalog');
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
  it('is not asked for again while the person goes on in the list', async () => {
    byId = () => json({ error: 'boom' }, 500);
    await go('#catalog&package=cat-far');
    render(<SoftwareCatalog />);
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    fireEvent.change(search(), { target: { value: 'alp' } });
    await waitFor(() => expect(listReads().at(-1)!.get('search')).toBe('alp'));
    await screen.findByTestId('catalog-card-cat-a');
    await act(async () => {});
    expect(vi.mocked(fetchWithAuth).mock.calls.filter(([url]) => url === '/software/catalog/cat-far')).toHaveLength(1);
    expect(showToast).toHaveBeenCalledTimes(1);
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
