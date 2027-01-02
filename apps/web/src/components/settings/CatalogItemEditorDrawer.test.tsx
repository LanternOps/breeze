import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetPartnerCurrencyCache } from '../../lib/usePartnerCurrency';

import { i18n, loadLocale } from '@/lib/i18n';
import CatalogItemEditorDrawer from './CatalogItemEditorDrawer';
import type { CatalogItem } from '../../lib/api/catalog';
import * as catalogApi from '../../lib/api/catalog';
import * as authScope from '../../lib/authScope';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { PageWithGuard, asksBeforeLeaving } from './unsavedFormsFixture';

// Keep the real presentation helpers + constants; stub only the network calls.
vi.mock('../../lib/api/catalog', async (importActual) => {
  const actual = await importActual<typeof import('../../lib/api/catalog')>();
  return {
    ...actual,
    getCatalogItem: vi.fn(),
    listCatalog: vi.fn(),
    setOrgPriceOverride: vi.fn(),
    removeOrgPriceOverride: vi.fn(),
    setItemPrice: vi.fn(),
    removeItemPrice: vi.fn(),
    createCatalogItem: vi.fn(),
    updateCatalogItem: vi.fn(),
    setBundleComponents: vi.fn(),
    uploadCatalogItemImage: vi.fn(),
    importCatalogItemImageFromUrl: vi.fn(),
    deleteCatalogItemImageRequest: vi.fn(),
  };
});
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
// Raw fetches the drawer makes outside the catalog client: GET /catalog?limit=1 for the partner currency
// (partner currency, via usePartnerCurrency) and the product-image preview.
vi.mock('../../stores/auth', async (importActual) => {
  const actual = await importActual<typeof import('../../stores/auth')>();
  return { ...actual, fetchWithAuth: vi.fn() };
});
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
// The button's own search is tested beside it; here it hands over one result.
vi.mock('../catalog/CatalogEnrichButton', async (importActual) => ({
  ...(await importActual<object>()),
  default: ({ onApply }: { onApply: (r: unknown) => void }) => (
    <button
      type="button"
      data-testid="ai-fill"
      onClick={() => onApply({ draft: { name: 'Laptop', description: null, itemType: 'hardware' }, estimatedCost: null, provenance: {} })}
    />
  ),
}));
const refused = vi.hoisted(() => new Set<string>());
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: (resource: string, action: string) => !refused.has(`${resource}:${action}`) }) }));
const orgs = vi.hoisted(() => ({ all: [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Beta' }] }));
vi.mock('@/stores/orgStore', () => ({
  useOrgStore: () => ({ organizations: orgs.all }),
}));
// Per-org pricing is gated on partner scope, read from the JWT claims (not from
// useOrgStore().partners, which is system-scope-only — #1368). Default to a
// partner-scope user; individual tests override the scope as needed.
vi.mock('../../lib/authScope', async (importActual) => {
  const actual = await importActual<typeof import('../../lib/authScope')>();
  return { ...actual, getJwtClaims: vi.fn(), useJwtClaims: () => ({ status: 'resolved', claims: authScope.getJwtClaims() }) };
});

const getMock = vi.mocked(catalogApi.getCatalogItem);
const listMock = vi.mocked(catalogApi.listCatalog);
const setMock = vi.mocked(catalogApi.setOrgPriceOverride);
const delMock = vi.mocked(catalogApi.removeOrgPriceOverride);
const claimsMock = vi.mocked(authScope.getJwtClaims);
const rawFetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: 'OK', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

/** Partner currency fetch (+ image preview 404). Never 'USD' by default so a
 *  USD fallback anywhere in the drawer shows up as a failing assertion. */
const seedPartner = (currencyCode: string | null = 'EUR') => {
  rawFetchMock.mockImplementation(async (url) => {
    const u = String(url);
    if (u === '/catalog?limit=1') return currencyCode ? json({ data: [], partnerCurrencyCode: currencyCode }) : json(null, false);
    return json(null, false, 404);
  });
};

const item = (over: Partial<CatalogItem> = {}): CatalogItem => ({
  id: 'item-1', partnerId: 'p-1', itemType: 'service', name: 'Managed WS', sku: null, description: null,
  billingType: 'one_time', billingFrequency: null, commitmentTermMonths: null, costBasis: null, costCurrency: 'EUR', markupPercent: null, unitOfMeasure: 'each',
  taxable: false, taxCategory: null, isBundle: false, isActive: true, createdAt: '', updatedAt: '',
  prices: [{ currencyCode: 'EUR', unitPrice: '100.00' }], ...over,
});

const priceRow = (currencyCode: string, unitPrice: string) => ({ id: `pr-${currencyCode}`, itemId: 'item-1', currencyCode, unitPrice });

const detail = (overrides: Array<{ orgId: string; unitPrice: string; currencyCode?: string }>) =>
  json({ data: { item: item(), prices: [priceRow('EUR', '100.00')], components: [], overrides: overrides.map((o, i) => ({ id: `ov-${i}`, catalogItemId: 'item-1', currencyCode: 'EUR', ...o })) } });

describe('CatalogItemEditorDrawer — per-org pricing (#1368)', () => {
  beforeEach(() => {
    resetPartnerCurrencyCache(); // module-level cache must not leak the previous test's partner currency
    vi.clearAllMocks();
    refused.clear();
    orgs.all = [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Beta' }];
    listMock.mockResolvedValue(json({ data: [], nextCursor: null }));
    seedPartner('EUR');
    // Default: a partner-scope user (the audience for per-org pricing).
    claimsMock.mockReturnValue({ scope: 'partner', partnerId: 'p-1', orgId: null });
    getMock.mockResolvedValue(detail([{ orgId: 'org-1', unitPrice: '80.00' }]));
    setMock.mockResolvedValue(json({ data: { id: 'ov-new', catalogItemId: 'item-1', orgId: 'org-2', currencyCode: 'EUR', unitPrice: '70.00' } }));
    delMock.mockResolvedValue(json({ data: { id: 'ov-0', catalogItemId: 'item-1', orgId: 'org-1', unitPrice: '80.00' } }));
  });

  const renderDrawer = (props: Partial<React.ComponentProps<typeof CatalogItemEditorDrawer>> = {}) =>
    render(<CatalogItemEditorDrawer open item={item()} onClose={vi.fn()} onSaved={vi.fn()} {...props} />);

  it('loads and lists existing overrides for an existing item', async () => {
    renderDrawer();
    await waitFor(() => expect(screen.getByTestId('catalog-org-pricing')).toBeInTheDocument());
    const row = await screen.findByTestId('catalog-override-row-org-1');
    expect(row).toHaveTextContent('Acme');
    expect(screen.getByTestId('catalog-override-price-org-1')).toHaveTextContent('€80.00');
    expect(screen.getByRole('link', { name: 'Acme' })).toHaveAttribute('href', '/organizations/org-1');
  });

  it('the name of an organization is text for a person who may not open it', async () => {
    refused.add('organizations:read');
    renderDrawer();
    expect(await screen.findByTestId('catalog-override-row-org-1')).toHaveTextContent('Acme');
    expect(screen.queryByRole('link', { name: 'Acme' })).toBeNull();
  });

  it('many prices can be sorted by organization and have pages', async () => {
    orgs.all = Array.from({ length: 60 }, (_, i) => ({ id: `org-${i + 1}`, name: `Client ${String(i + 1).padStart(2, '0')}` }));
    getMock.mockResolvedValue(detail(orgs.all.map((o) => ({ orgId: o.id, unitPrice: '80.00' }))));
    renderDrawer();
    fireEvent.change(await screen.findByTestId('catalog-overrides-sort'), { target: { value: 'organization:desc' } });
    const shown = screen.getAllByTestId(/^catalog-override-row-/);
    expect(shown.length).toBeLessThan(60);
    expect(shown[0]).toHaveTextContent('Client 60');
    fireEvent.click(screen.getByTestId('catalog-overrides-pager-next'));
    expect(screen.getAllByTestId(/^catalog-override-row-/)[0]).not.toHaveTextContent('Client 60');
  });

  it('sets a new override (PUT with a numeric price + currency) and a removable existing one (DELETE)', async () => {
    renderDrawer();
    await screen.findByTestId('catalog-override-row-org-1');
    await screen.findByTestId('catalog-form-price-row-EUR');

    // Only orgs without an override are offered (org-1 already has one). The
    // mocked org list carries no currencyCode, so the override currency falls
    // back to the partner's (EUR) — never a hard-coded USD.
    fireEvent.change(screen.getByTestId('catalog-override-org'), { target: { value: 'org-2' } });
    expect(screen.getByTestId('catalog-override-currency')).toHaveValue('EUR');
    fireEvent.change(screen.getByTestId('catalog-override-price-input'), { target: { value: '70' } });
    fireEvent.click(screen.getByTestId('catalog-override-add'));
    await waitFor(() => expect(setMock).toHaveBeenCalledWith('item-1', 'org-2', 70, 'EUR'));

    fireEvent.click(screen.getByTestId('catalog-override-remove-org-1'));
    await waitFor(() => expect(delMock).toHaveBeenCalledWith('item-1', 'org-1'));
  });

  it('hides the section for a new (unsaved) item', async () => {
    renderDrawer({ item: null });
    await waitFor(() => expect(screen.getByTestId('catalog-item-editor')).toBeInTheDocument());
    expect(screen.queryByTestId('catalog-org-pricing')).not.toBeInTheDocument();
  });

  it('hides the section for a bundle (price derives from components)', async () => {
    getMock.mockResolvedValue(json({ data: { item: item({ isBundle: true }), components: [], overrides: [] } }));
    renderDrawer({ item: item({ isBundle: true }) });
    await waitFor(() => expect(screen.getByTestId('catalog-bundle-builder')).toBeInTheDocument());
    expect(screen.queryByTestId('catalog-org-pricing')).not.toBeInTheDocument();
  });

  it('hides the section for an org-scope (non-partner) user', async () => {
    claimsMock.mockReturnValue({ scope: 'organization', partnerId: null, orgId: 'org-1' });
    renderDrawer();
    await waitFor(() => expect(screen.getByTestId('catalog-item-editor')).toBeInTheDocument());
    expect(screen.queryByTestId('catalog-org-pricing')).not.toBeInTheDocument();
  });

  it('hides the section for a partner-scope user with a null partnerId', async () => {
    claimsMock.mockReturnValue({ scope: 'partner', partnerId: null, orgId: null });
    renderDrawer();
    await waitFor(() => expect(screen.getByTestId('catalog-item-editor')).toBeInTheDocument());
    expect(screen.queryByTestId('catalog-org-pricing')).not.toBeInTheDocument();
  });
});

// #1944 — a failed detail load must NOT masquerade as "this bundle has no
// components": empty `components` saved back would wipe the real bundle.
describe('CatalogItemEditorDrawer — detail load failure (#1944)', () => {
  const toastMock = vi.mocked(showToast);
  const createMock = vi.mocked(catalogApi.createCatalogItem);
  const updateMock = vi.mocked(catalogApi.updateCatalogItem);
  const bundleMock = vi.mocked(catalogApi.setBundleComponents);

  beforeEach(() => {
    resetPartnerCurrencyCache(); // module-level cache must not leak the previous test's partner currency
    vi.clearAllMocks();
    listMock.mockResolvedValue(json({ data: [], nextCursor: null }));
    seedPartner('EUR');
    claimsMock.mockReturnValue({ scope: 'partner', partnerId: 'p-1', orgId: null });
    updateMock.mockResolvedValue(json({ data: item({ isBundle: true }) }));
    createMock.mockResolvedValue(json({ data: item({ isBundle: true }) }));
    bundleMock.mockResolvedValue(json({ data: {} }));
  });

  const renderBundle = () =>
    render(
      <CatalogItemEditorDrawer
        open
        item={item({ isBundle: true })}
       
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

  it('shows the error with Retry in the editor, and Retry reads the bundle', async () => {
    getMock.mockResolvedValueOnce(json(null, false)); // status 500
    renderBundle();
    expect(await screen.findByTestId('catalog-detail-error')).toBeInTheDocument();
    expect(screen.getByTestId('catalog-bundle-load-error')).toBeInTheDocument();
    expect(screen.queryByTestId('catalog-bundle-add')).not.toBeInTheDocument();
    expect(toastMock).not.toHaveBeenCalled();

    getMock.mockResolvedValueOnce(json({ data: {
      item: item({ isBundle: true }), prices: [priceRow('EUR', '100.00')], overrides: [],
      components: [{ componentItemId: 'c-1', componentName: 'Archived part', quantity: '2', showOnInvoice: false }],
    } }));
    fireEvent.click(screen.getByTestId('catalog-detail-error-retry'));
    // The component is not among the active items; its name comes with the bundle.
    expect(await screen.findByTestId('catalog-bundle-item-0')).toHaveTextContent('Archived part');
    expect(screen.queryByTestId('catalog-detail-error')).not.toBeInTheDocument();
  });

  it('does not say that every organization pays the base price when that was not read', async () => {
    getMock.mockResolvedValueOnce(json(null, false));
    render(<CatalogItemEditorDrawer open item={item()} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByTestId('catalog-org-pricing-unknown')).toBeInTheDocument();
    expect(screen.queryByTestId('catalog-org-pricing-empty')).not.toBeInTheDocument();
    expect(screen.queryByTestId('catalog-override-org')).not.toBeInTheDocument();

    getMock.mockResolvedValueOnce(detail([{ orgId: 'org-1', unitPrice: '80.00' }]));
    fireEvent.click(screen.getByTestId('catalog-detail-error-retry'));
    expect(await screen.findByTestId('catalog-override-row-org-1')).toBeInTheDocument();
  });

  it('says nothing about own prices while they are being read, and keeps a bundle from being saved', async () => {
    getMock.mockReturnValue(new Promise(() => {}));
    const { unmount } = render(<CatalogItemEditorDrawer open item={item()} onClose={vi.fn()} onSaved={vi.fn()} />);
    await screen.findByTestId('catalog-org-pricing');
    expect(screen.queryByTestId('catalog-org-pricing-empty')).not.toBeInTheDocument();
    unmount();
    renderBundle();
    await screen.findByTestId('catalog-form-price-row-EUR');
    expect(screen.getByTestId('catalog-form-save')).toBeDisabled();
  });

  it('a retry keeps a price typed while the detail was missing', async () => {
    getMock.mockResolvedValueOnce(json(null, false));
    render(<CatalogItemEditorDrawer open item={item()} onClose={vi.fn()} onSaved={vi.fn()} />);
    await screen.findByTestId('catalog-detail-error');
    await screen.findByTestId('catalog-form-price-row-EUR');
    fireEvent.change(screen.getByTestId('catalog-form-price-0'), { target: { value: '123' } });
    getMock.mockResolvedValueOnce(detail([]));
    fireEvent.click(screen.getByTestId('catalog-detail-error-retry'));
    await screen.findByTestId('catalog-org-pricing-empty');
    expect(screen.getByTestId('catalog-form-price-0')).toHaveValue('123');
  });

  it('offers every active item as a component, page after page', async () => {
    getMock.mockResolvedValue(json({ data: { item: item({ isBundle: true }), prices: [], components: [], overrides: [] } }));
    listMock.mockImplementation(async (q) => (q?.cursor
      ? json({ data: [item({ id: 'c-2', name: 'Second page' })], nextCursor: null })
      : json({ data: [item({ id: 'c-1', name: 'First page' })], nextCursor: 'c-1' })));
    renderBundle();
    await screen.findByTestId('catalog-bundle-empty');
    fireEvent.click(screen.getByTestId('catalog-bundle-add'));
    await waitFor(() => expect(screen.getByTestId('catalog-bundle-item-0')).toHaveTextContent('Second page'));
    expect(screen.getByTestId('catalog-bundle-item-0')).toHaveTextContent('First page');
  });

  it('names each control of a component by its row', async () => {
    getMock.mockResolvedValue(json({ data: {
      item: item({ isBundle: true }), prices: [], overrides: [],
      components: [{ componentItemId: 'c-1', componentName: 'Router', quantity: '2', showOnInvoice: false }],
    } }));
    renderBundle();
    expect(await screen.findByTestId('catalog-bundle-item-0')).toHaveAccessibleName('Component 1');
    fireEvent.click(screen.getByTestId('catalog-bundle-add'));
    expect(screen.getByTestId('catalog-bundle-item-1')).toHaveAccessibleName('Component 2');
    expect(screen.getByTestId('catalog-bundle-qty-0')).toHaveAccessibleName('Quantity: Router');
    expect(screen.getByTestId('catalog-bundle-remove-0')).toHaveAccessibleName('Remove component: Router');
    expect(screen.getByTestId('catalog-bundle-showoninvoice-0')).toHaveAccessibleName('Show this line on the invoice: Router');
    // Without an item yet, the row has its number.
    expect(screen.getByTestId('catalog-bundle-remove-1')).toHaveAccessibleName('Remove component: Component 2');
  });

  it('names the price of each currency and the fields of the image', async () => {
    getMock.mockResolvedValue(detail([]));
    render(<CatalogItemEditorDrawer open item={item()} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByTestId('catalog-form-price-0')).toHaveAccessibleName('Unit price: EUR');
    expect(screen.getByTestId('catalog-form-image-input')).toHaveAccessibleName('Product image');
    expect(screen.getByTestId('catalog-form-image-url')).toHaveAccessibleName('Address of the product image');
  });

  it('names the organization of a new price', async () => {
    getMock.mockResolvedValue(detail([]));
    render(<CatalogItemEditorDrawer open item={item()} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByTestId('catalog-override-org')).toHaveAccessibleName('Organization for the override price');
  });

  it('says so when the items to choose from cannot be read', async () => {
    getMock.mockResolvedValue(json({ data: { item: item({ isBundle: true }), prices: [], components: [], overrides: [] } }));
    listMock.mockResolvedValueOnce(json(null, false));
    renderBundle();
    fireEvent.click(await screen.findByTestId('catalog-bundle-choices-error-retry'));
    await waitFor(() => expect(screen.queryByTestId('catalog-bundle-choices-error')).not.toBeInTheDocument());
  });

  it('treats a malformed (no data) body as a failure, not an empty bundle', async () => {
    getMock.mockResolvedValue(json({ notData: true }));
    renderBundle();
    expect(await screen.findByTestId('catalog-bundle-load-error')).toBeInTheDocument();
    expect(screen.queryByTestId('catalog-bundle-empty')).not.toBeInTheDocument();
  });

  it('treats a rejected detail fetch as a failure', async () => {
    getMock.mockRejectedValue(new Error('network'));
    renderBundle();
    expect(await screen.findByTestId('catalog-bundle-load-error')).toBeInTheDocument();
  });

  it('disables Save and never calls setBundleComponents after a failed bundle load', async () => {
    getMock.mockResolvedValue(json(null, false));
    renderBundle();
    await screen.findByTestId('catalog-bundle-load-error');

    const saveBtn = screen.getByTestId('catalog-form-save') as HTMLButtonElement;
    expect(saveBtn).toBeDisabled();

    // Even if invoked directly (e.g. enabled by other state), the guard holds.
    fireEvent.click(saveBtn);
    await waitFor(() => expect(screen.getByTestId('catalog-bundle-load-error')).toBeInTheDocument());
    expect(bundleMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('still saves normally when the detail load succeeds (no false positive)', async () => {
    getMock.mockResolvedValue(
      json({ data: { item: item({ isBundle: true }), prices: [priceRow('EUR', '100.00')], components: [{ componentItemId: 'c-1', quantity: '2', showOnInvoice: false }], overrides: [] } }),
    );
    render(
      <CatalogItemEditorDrawer
        open
        item={item({ isBundle: true })}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    // Loaded component renders, no error banner.
    await screen.findByTestId('catalog-bundle-row-0');
    expect(screen.queryByTestId('catalog-bundle-load-error')).not.toBeInTheDocument();

    await screen.findByTestId('catalog-form-price-row-EUR');
    const saveBtn = screen.getByTestId('catalog-form-save') as HTMLButtonElement;
    await waitFor(() => expect(saveBtn).not.toBeDisabled());
    fireEvent.click(saveBtn);
    await waitFor(() => expect(bundleMock).toHaveBeenCalled());
    expect(bundleMock).toHaveBeenCalledWith('item-1', [
      { componentItemId: 'c-1', quantity: 2, showOnInvoice: false },
    ]);
  });
});

// Product image "Import from URL" — the server downloads + validates the remote
// bytes (SSRF-guarded, 5 MB cap), so the client just posts the URL. Mirrors the
// quote line/image-block URL source.
describe('CatalogItemEditorDrawer — product image from URL', () => {
  const importUrlMock = vi.mocked(catalogApi.importCatalogItemImageFromUrl);
  const toastMock = vi.mocked(showToast);

  beforeEach(() => {
    resetPartnerCurrencyCache(); // module-level cache must not leak the previous test's partner currency
    vi.clearAllMocks();
    listMock.mockResolvedValue(json({ data: [], nextCursor: null }));
    seedPartner('EUR');
    claimsMock.mockReturnValue({ scope: 'partner', partnerId: 'p-1', orgId: null });
    getMock.mockResolvedValue(json({ data: { item: item(), prices: [], components: [], overrides: [] } }));
  });

  const renderDrawer = () =>
    render(<CatalogItemEditorDrawer open item={item()} onClose={vi.fn()} onSaved={vi.fn()} />);

  it('posts the URL to the import endpoint and reports success', async () => {
    importUrlMock.mockResolvedValue(json({ data: { imageId: 'img-1' } }));
    renderDrawer();
    await screen.findByTestId('catalog-form-image-url');

    fireEvent.change(screen.getByTestId('catalog-form-image-url'), { target: { value: 'https://cdn.example.com/p.png' } });
    fireEvent.click(screen.getByTestId('catalog-form-image-url-btn'));

    await waitFor(() => expect(importUrlMock).toHaveBeenCalledWith('item-1', 'https://cdn.example.com/p.png'));
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ message: 'Image imported' })));
  });

  it('disables Import from URL until a URL is entered', async () => {
    renderDrawer();
    await screen.findByTestId('catalog-form-image-url-btn');
    expect(screen.getByTestId('catalog-form-image-url-btn')).toBeDisabled();
    fireEvent.change(screen.getByTestId('catalog-form-image-url'), { target: { value: 'https://x/y.png' } });
    expect(screen.getByTestId('catalog-form-image-url-btn')).toBeEnabled();
  });

  it('a failed import toasts an error', async () => {
    importUrlMock.mockResolvedValue(json(null, false));
    renderDrawer();
    await screen.findByTestId('catalog-form-image-url');

    fireEvent.change(screen.getByTestId('catalog-form-image-url'), { target: { value: 'https://internal/p.png' } });
    fireEvent.click(screen.getByTestId('catalog-form-image-url-btn'));

    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
  });

  it('hides the image controls for a new (unsaved) item until it is saved', async () => {
    render(<CatalogItemEditorDrawer open item={null} onClose={vi.fn()} onSaved={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('catalog-item-editor')).toBeInTheDocument());
    expect(screen.queryByTestId('catalog-form-image-url')).not.toBeInTheDocument();
    expect(screen.getByTestId('catalog-form-image-hint')).toBeInTheDocument();
  });
});

// Multi-currency wave 3 (#3775): sell prices live in a per-currency price book.
// The partner currency comes ONLY from the catalog's own answer (a billing role may not read the partner) — no USD fallback.
describe('CatalogItemEditorDrawer — price book + cost currency', () => {
  const createMock = vi.mocked(catalogApi.createCatalogItem);
  const updateMock = vi.mocked(catalogApi.updateCatalogItem);
  const setPriceMock = vi.mocked(catalogApi.setItemPrice);
  const removePriceMock = vi.mocked(catalogApi.removeItemPrice);

  beforeEach(() => {
    resetPartnerCurrencyCache(); // module-level cache must not leak the previous test's partner currency
    vi.clearAllMocks();
    listMock.mockResolvedValue(json({ data: [], nextCursor: null }));
    seedPartner('EUR');
    claimsMock.mockReturnValue({ scope: 'partner', partnerId: 'p-1', orgId: null });
    createMock.mockResolvedValue(json({ data: item({ id: 'new-1' }) }));
    updateMock.mockResolvedValue(json({ data: item() }));
    setPriceMock.mockResolvedValue(json({ data: priceRow('CAD', '12.00') }));
    removePriceMock.mockResolvedValue(json({ data: { ok: true } }));
  });

  const renderDrawer = (props: Partial<React.ComponentProps<typeof CatalogItemEditorDrawer>> = {}) =>
    render(<CatalogItemEditorDrawer open item={item()} onClose={vi.fn()} onSaved={vi.fn()} {...props} />);

  it('renders one price row per detail.prices row for an existing item', async () => {
    getMock.mockResolvedValue(json({ data: {
      item: item(), prices: [priceRow('CAD', '140.00'), priceRow('EUR', '100.00')], components: [], overrides: [],
    } }));
    renderDrawer();
    await screen.findByTestId('catalog-form-price-row-CAD');
    expect(screen.getByTestId('catalog-form-price-row-EUR')).toBeInTheDocument();
    expect(screen.getByTestId('catalog-form-price-0')).toHaveValue('140.00');
    expect(screen.getByTestId('catalog-form-price-1')).toHaveValue('100.00');
    expect(screen.getByTestId('catalog-form-cost-currency')).toHaveValue('EUR');
  });

  it('seeds a new item with a single row in the partner currency (EUR, never USD) and disables Create until it resolves', async () => {
    let resolvePartner!: (r: Response) => void;
    rawFetchMock.mockImplementation((url) => {
      if (String(url) === '/catalog?limit=1') return new Promise<Response>((res) => { resolvePartner = res; });
      return Promise.resolve(json(null, false, 404));
    });
    renderDrawer({ item: null });
    await screen.findByTestId('catalog-form-price-book-loading');
    fireEvent.change(screen.getByTestId('catalog-form-name'), { target: { value: 'Thing' } });
    expect(screen.getByTestId('catalog-form-save')).toBeDisabled();
    expect(screen.queryByTestId('catalog-form-price-row-USD')).not.toBeInTheDocument();

    resolvePartner(json({ data: [], partnerCurrencyCode: 'EUR' }));
    await screen.findByTestId('catalog-form-price-row-EUR');
    expect(screen.queryByTestId('catalog-form-price-row-USD')).not.toBeInTheDocument();
    expect(screen.getByTestId('catalog-form-cost-currency')).toHaveValue('EUR');

    fireEvent.change(screen.getByTestId('catalog-form-price-0'), { target: { value: '25' } });
    await waitFor(() => expect(screen.getByTestId('catalog-form-save')).toBeEnabled());
    fireEvent.click(screen.getByTestId('catalog-form-save'));
    await waitFor(() => expect(createMock).toHaveBeenCalled());
    const body = createMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(body).toMatchObject({ name: 'Thing', prices: [{ currencyCode: 'EUR', unitPrice: 25 }], costCurrency: 'EUR' });
    expect(body).not.toHaveProperty('unitPrice');
  });

  it('"Add currency" adds an EUR row under a GBP partner; the added row is posted on create', async () => {
    seedPartner('GBP');
    renderDrawer({ item: null });
    await screen.findByTestId('catalog-form-price-row-GBP');
    fireEvent.change(screen.getByTestId('catalog-form-price-add'), { target: { value: 'EUR' } });
    await screen.findByTestId('catalog-form-price-row-EUR');
    fireEvent.change(screen.getByTestId('catalog-form-name'), { target: { value: 'Thing' } });
    fireEvent.change(screen.getByTestId('catalog-form-price-0'), { target: { value: '10' } });
    fireEvent.change(screen.getByTestId('catalog-form-price-1'), { target: { value: '12' } });
    fireEvent.click(screen.getByTestId('catalog-form-save'));
    await waitFor(() => expect(createMock).toHaveBeenCalled());
    expect(createMock.mock.calls[0]![0]).toMatchObject({
      prices: [{ currencyCode: 'GBP', unitPrice: 10 }, { currencyCode: 'EUR', unitPrice: 12 }],
      costCurrency: 'GBP',
    });
  });

  it('shows the "cost in X — margin unavailable" copy when the cost currency differs from the partner currency', async () => {
    renderDrawer({ item: null });
    await screen.findByTestId('catalog-form-price-row-EUR');
    fireEvent.change(screen.getByTestId('catalog-form-price-0'), { target: { value: '100' } });
    fireEvent.change(screen.getByTestId('catalog-form-cost'), { target: { value: '50' } });
    expect(screen.getByTestId('catalog-form-margin')).toHaveTextContent('50.0%');
    fireEvent.change(screen.getByTestId('catalog-form-cost-currency'), { target: { value: 'CAD' } });
    expect(screen.getByTestId('catalog-form-margin')).toHaveTextContent('Cost in CAD — margin unavailable');
  });

  it('edit: PATCHes non-price fields (costCurrency included, no unitPrice) and diffs rows via setItemPrice / removeItemPrice', async () => {
    getMock.mockResolvedValue(json({ data: {
      item: item(), prices: [priceRow('CAD', '140.00'), priceRow('EUR', '100.00')], components: [], overrides: [],
    } }));
    renderDrawer();
    await screen.findByTestId('catalog-form-price-row-CAD');
    // change CAD, leave EUR untouched, remove nothing yet, add GBP, then remove CAD? — keep it
    // simple: bump CAD, add GBP, remove EUR.
    fireEvent.change(screen.getByTestId('catalog-form-price-0'), { target: { value: '150' } });
    fireEvent.change(screen.getByTestId('catalog-form-price-add'), { target: { value: 'GBP' } });
    await screen.findByTestId('catalog-form-price-row-GBP');
    fireEvent.change(screen.getByTestId('catalog-form-price-2'), { target: { value: '90' } });
    fireEvent.click(screen.getByTestId('catalog-form-price-remove-EUR'));
    fireEvent.change(screen.getByTestId('catalog-form-cost-currency'), { target: { value: 'CAD' } });

    fireEvent.click(screen.getByTestId('catalog-form-save'));
    await waitFor(() => expect(removePriceMock).toHaveBeenCalledWith('item-1', 'EUR'));
    const patch = updateMock.mock.calls[0]![1] as Record<string, unknown>;
    expect(patch).toMatchObject({ name: 'Managed WS', costCurrency: 'CAD' });
    expect(patch).not.toHaveProperty('unitPrice');
    expect(patch).not.toHaveProperty('prices');
    expect(setPriceMock).toHaveBeenCalledWith('item-1', 'CAD', 150);
    expect(setPriceMock).toHaveBeenCalledWith('item-1', 'GBP', 90);
    expect(setPriceMock).not.toHaveBeenCalledWith('item-1', 'EUR', expect.anything());
    expect(setPriceMock).toHaveBeenCalledTimes(2);
  });

  it('blocks save with an empty price book and surfaces a partner-currency load failure with retry', async () => {
    seedPartner(null);
    renderDrawer({ item: null });
    await screen.findByTestId('catalog-form-price-book-error');
    expect(screen.getByTestId('catalog-form-save')).toBeDisabled();

    seedPartner('EUR');
    fireEvent.click(screen.getByText('Retry'));
    await screen.findByTestId('catalog-form-price-row-EUR');

    fireEvent.click(screen.getByTestId('catalog-form-price-remove-EUR'));
    await screen.findByTestId('catalog-form-price-book-empty');
    fireEvent.change(screen.getByTestId('catalog-form-name'), { target: { value: 'Thing' } });
    expect(screen.getByTestId('catalog-form-save')).toBeDisabled();
    expect(createMock).not.toHaveBeenCalled();
  });
});

// Billing axis (#8339): quoteService takes a quote line's recurrence from the catalog item, so the
// drawer must send billingType, billingFrequency and commitmentTermMonths or a monthly service is
// quoted as a one-off.
describe('CatalogItemEditorDrawer — billing type (#8339)', () => {
  const createMock = vi.mocked(catalogApi.createCatalogItem);
  const updateMock = vi.mocked(catalogApi.updateCatalogItem);

  beforeEach(() => {
    resetPartnerCurrencyCache();
    vi.clearAllMocks();
    listMock.mockResolvedValue(json({ data: [], nextCursor: null }));
    seedPartner('EUR');
    claimsMock.mockReturnValue({ scope: 'partner', partnerId: 'p-1', orgId: null });
    getMock.mockResolvedValue(detail([]));
    createMock.mockResolvedValue(json({ data: item({ id: 'new-1' }) }));
    updateMock.mockResolvedValue(json({ data: item() }));
  });

  it('posts billingType, frequency and term when creating a recurring monthly item', async () => {
    render(<CatalogItemEditorDrawer open item={null} onClose={vi.fn()} onSaved={vi.fn()} />);

    fireEvent.change(await screen.findByTestId('catalog-form-name'), { target: { value: 'Managed IT - Essentials' } });
    // The drawer seeds one partner-currency price row once the currency resolves.
    fireEvent.change(await screen.findByTestId('catalog-form-price-0'), { target: { value: '65.00' } });
    fireEvent.click(screen.getByTestId('catalog-form-billing-recurring'));
    fireEvent.change(screen.getByTestId('catalog-form-billing-frequency'), { target: { value: 'monthly' } });
    fireEvent.change(screen.getByTestId('catalog-form-commitment-term'), { target: { value: '12' } });

    const saveBtn = screen.getByTestId('catalog-form-save') as HTMLButtonElement;
    await waitFor(() => expect(saveBtn).not.toBeDisabled());
    fireEvent.click(saveBtn);

    await waitFor(() => expect(createMock).toHaveBeenCalled());
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ billingType: 'recurring', billingFrequency: 'monthly', commitmentTermMonths: 12 }),
    );
  });

  it('clears frequency and term when the item is one-time', async () => {
    render(
      <CatalogItemEditorDrawer
        open
        item={item({ billingType: 'recurring', billingFrequency: 'monthly', commitmentTermMonths: 12 })}
       
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    await screen.findByTestId('catalog-form-price-row-EUR');
    fireEvent.click(screen.getByTestId('catalog-form-billing-one_time'));

    const saveBtn = screen.getByTestId('catalog-form-save') as HTMLButtonElement;
    await waitFor(() => expect(saveBtn).not.toBeDisabled());
    fireEvent.click(saveBtn);

    await waitFor(() => expect(updateMock).toHaveBeenCalled());
    expect(updateMock).toHaveBeenCalledWith(
      'item-1',
      expect.objectContaining({ billingType: 'one_time', billingFrequency: null, commitmentTermMonths: null }),
    );
  });

  it('prefills frequency and term from an existing recurring item', async () => {
    render(
      <CatalogItemEditorDrawer
        open
        item={item({ billingType: 'recurring', billingFrequency: 'annual', commitmentTermMonths: 24 })}
       
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const freq = (await screen.findByTestId('catalog-form-billing-frequency')) as HTMLSelectElement;
    expect(freq.value).toBe('annual');
    expect((screen.getByTestId('catalog-form-commitment-term') as HTMLInputElement).value).toBe('24');
  });
});

describe('CatalogItemEditorDrawer — taxable', () => {
  const createMock = vi.mocked(catalogApi.createCatalogItem);
  const updateMock = vi.mocked(catalogApi.updateCatalogItem);

  beforeEach(() => {
    resetPartnerCurrencyCache();
    vi.clearAllMocks();
    listMock.mockResolvedValue(json({ data: [], nextCursor: null }));
    seedPartner('EUR');
    claimsMock.mockReturnValue({ scope: 'partner', partnerId: 'p-1', orgId: null });
    getMock.mockResolvedValue(detail([]));
    createMock.mockResolvedValue(json({ data: item({ id: 'new-1' }) }));
    updateMock.mockResolvedValue(json({ data: item() }));
  });

  /** What the server holds, `edited` unless said otherwise: the row of the list can be older. */
  const open = async (edited: CatalogItem | null, stored = edited) => {
    if (stored) getMock.mockResolvedValue(stands(stored));
    render(<CatalogItemEditorDrawer open item={edited} onClose={vi.fn()} onSaved={vi.fn()} />);
    await screen.findByTestId('catalog-form-price-row-EUR');
    return screen.getByTestId<HTMLInputElement>('catalog-form-taxable');
  };
  const stands = (stored: CatalogItem) => json({ data: { item: stored, prices: [priceRow('EUR', '100.00')], components: [], overrides: [] } });
  const save = async (mock: typeof createMock | typeof updateMock) => {
    await waitFor(() => expect(screen.getByTestId('catalog-form-save')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('catalog-form-save'));
    await waitFor(() => expect(mock).toHaveBeenCalled());
    return mock.mock.calls[0]!.at(-1) as Record<string, unknown>;
  };
  const fillNew = () => {
    fireEvent.change(screen.getByTestId('catalog-form-name'), { target: { value: 'Widget' } });
    fireEvent.change(screen.getByTestId('catalog-form-price-0'), { target: { value: '10' } });
  };

  it.each([true, false])('shows the stored value (%s), and an edit of another field does not send it', async (taxable) => {
    const box = await open(item({ taxable }));
    expect(box.checked).toBe(taxable);
    fireEvent.change(screen.getByTestId('catalog-form-name'), { target: { value: 'Renamed' } });
    expect(await save(updateMock)).not.toHaveProperty('taxable');
  });

  it('sends it when it was changed', async () => {
    const box = await open(item({ taxable: true }));
    fireEvent.click(box);
    expect((await save(updateMock)).taxable).toBe(false);
  });

  it('does not send a value that was changed back', async () => {
    const box = await open(item({ taxable: true }));
    fireEvent.click(box);
    fireEvent.click(box);
    expect(await save(updateMock)).not.toHaveProperty('taxable');
  });

  it('starts a new item as the API does, and sends only another choice', async () => {
    const box = await open(null);
    expect(box.checked).toBe(true);
    fillNew();
    expect(await save(createMock)).not.toHaveProperty('taxable');
  });

  it('creates an item that is not taxable', async () => {
    const box = await open(null);
    fillNew();
    fireEvent.click(box);
    expect((await save(createMock)).taxable).toBe(false);
  });

  it('says where it is used, and what a bundle does with it', async () => {
    await open(item());
    expect(screen.getByTestId('catalog-form-taxable-hint')).toHaveTextContent(
      'Lines on quotes and invoices keep their value; the next invoice from a contract takes the item’s new value.',
    );
    fireEvent.click(screen.getByTestId('catalog-form-bundle'));
    expect(screen.getByTestId('catalog-form-taxable-hint')).toHaveTextContent(/always taxable/i);
  });

  it('reads the list again once the item was saved, and sends a box set back after the components failed', async () => {
    const onSaved = vi.fn();
    const onClose = vi.fn();
    vi.mocked(catalogApi.setBundleComponents).mockResolvedValue(json({ error: 'no' }, false));
    getMock.mockResolvedValue(stands(item({ isBundle: true, taxable: true })));
    render(<CatalogItemEditorDrawer open item={item({ isBundle: true, taxable: true })} onClose={onClose} onSaved={onSaved} />);
    const box = screen.getByTestId<HTMLInputElement>('catalog-form-taxable');
    fireEvent.click(box);
    expect((await save(updateMock)).taxable).toBe(false);
    await waitFor(() => expect(catalogApi.setBundleComponents).toHaveBeenCalled());
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(box);
    await waitFor(() => expect(screen.getByTestId('catalog-form-save')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('catalog-form-save'));
    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(2));
    expect(updateMock.mock.calls[1]![1]).toHaveProperty('taxable', true);
  });

  it('says in the language of the reader why the components were refused', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    try {
      vi.mocked(catalogApi.setBundleComponents).mockResolvedValue(json({ error: 'nested', code: 'BUNDLE_NESTED' }, false));
      getMock.mockResolvedValue(stands(item({ isBundle: true, taxable: true })));
      const box = await open(item({ isBundle: true, taxable: true }));
      fireEvent.click(box);
      await save(updateMock);
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: 'Eine Bundle-Komponente kann nicht selbst ein Bundle sein.' }),
      ));
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('opens with the stored value when the row of the list is older', async () => {
    const box = await open(item({ taxable: true }), item({ taxable: false }));
    await waitFor(() => expect(box.checked).toBe(false));
  });

  it('keeps a choice made before the stored value arrived', async () => {
    let answer!: (r: Response) => void;
    getMock.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const box = await open(item({ taxable: true }), null);
    fireEvent.click(box);
    await act(async () => answer(stands(item({ taxable: true }))));
    expect(box.checked).toBe(false);
  });

  it('does not take a saved choice back when the detail was read before the save', async () => {
    let answer!: (r: Response) => void;
    getMock.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    vi.mocked(catalogApi.setItemPrice).mockResolvedValue(json({ error: 'no' }, false));
    const box = await open(item({ taxable: true }), null);
    fireEvent.click(box);
    fireEvent.change(screen.getByTestId('catalog-form-price-0'), { target: { value: '55.00' } });
    expect((await save(updateMock)).taxable).toBe(false);
    await waitFor(() => expect(catalogApi.setItemPrice).toHaveBeenCalled());
    await act(async () => answer(stands(item({ taxable: true }))));
    fireEvent.click(box);
    fireEvent.click(screen.getByTestId('catalog-form-save'));
    await waitFor(() => expect(updateMock).toHaveBeenCalledTimes(2));
    expect(updateMock.mock.calls[1]![1]).toHaveProperty('taxable', true);
  });

  it('starts a new item from the default after an item that is not taxable', async () => {
    const props = { onClose: vi.fn(), onSaved: vi.fn() };
    const { rerender } = render(<CatalogItemEditorDrawer open item={item({ taxable: false })} {...props} />);
    expect(screen.getByTestId<HTMLInputElement>('catalog-form-taxable').checked).toBe(false);
    rerender(<CatalogItemEditorDrawer open={false} item={null} {...props} />);
    rerender(<CatalogItemEditorDrawer open item={null} {...props} />);
    await screen.findByTestId('catalog-form-price-row-EUR');
    expect(screen.getByTestId<HTMLInputElement>('catalog-form-taxable').checked).toBe(true);
    fillNew();
    expect(await save(createMock)).not.toHaveProperty('taxable');
  });

  it.each([true, false])('leaves the box as it is when the AI fills the form (%s)', async (taxable) => {
    const box = await open(null);
    if (!taxable) fireEvent.click(box);
    fireEvent.click(screen.getByTestId('ai-fill'));
    expect(screen.getByTestId('catalog-form-name')).toHaveValue('Laptop');
    expect(box.checked).toBe(taxable);
  });
});

describe('CatalogItemEditorDrawer — closing with unsaved changes', () => {
  beforeEach(() => {
    resetPartnerCurrencyCache();
    vi.clearAllMocks();
    listMock.mockResolvedValue(json({ data: [], nextCursor: null }));
    seedPartner('EUR');
    claimsMock.mockReturnValue({ scope: 'partner', partnerId: 'p-1', orgId: null });
    getMock.mockResolvedValue(detail([]));
  });

  const open = async (edited: CatalogItem | null = item()) => {
    const onClose = vi.fn();
    render(<PageWithGuard><CatalogItemEditorDrawer open item={edited} onClose={onClose} onSaved={vi.fn()} /></PageWithGuard>);
    await screen.findByTestId('catalog-form-price-row-EUR');
    if (edited) await screen.findByTestId('catalog-override-org');
    return onClose;
  };
  const question = () => screen.queryByTestId('settings-discard-dialog');

  const ways: Array<[string, () => void]> = [
    ['Escape', () => fireEvent.keyDown(screen.getByTestId('catalog-form-name'), { key: 'Escape' })],
    ['Cancel', () => fireEvent.click(screen.getByTestId('catalog-form-cancel'))],
    ['the close button', () => fireEvent.click(screen.getByTestId('catalog-item-editor-close'))],
    ['a click outside', () => fireEvent.click(screen.getByTestId('catalog-item-editor-backdrop'))],
  ];

  it.each(ways)('%s asks before a typed name is dropped', async (_way, close) => {
    const onClose = await open();
    fireEvent.change(screen.getByTestId('catalog-form-name'), { target: { value: 'Renamed' } });
    close();
    expect(question()).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('catalog-form-name')).toHaveValue('Renamed');
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each(ways)('%s closes an item nobody changed at once', async (_way, close) => {
    const onClose = await open();
    close();
    expect(question()).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes a new item nobody typed in at once, although its currency was filled in', async () => {
    const onClose = await open(null);
    fireEvent.click(screen.getByTestId('catalog-form-cancel'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a price', 'catalog-form-price-0', '55'],
    ['a cost', 'catalog-form-cost', '20'],
    ['an organization price that was not set yet', 'catalog-override-price-input', '70'],
    ['an image address that was not imported yet', 'catalog-form-image-url', 'https://example.com/a.png'],
  ])('asks for %s, and not once it is put back', async (_what, field, value) => {
    const onClose = await open();
    const before = (screen.getByTestId(field) as HTMLInputElement).value;
    fireEvent.change(screen.getByTestId(field), { target: { value } });
    expect(asksBeforeLeaving()).toBe(true);
    fireEvent.click(screen.getByTestId('catalog-form-cancel'));
    expect(question()).toBeInTheDocument();
    fireEvent.click(within(question()!.closest('[role="dialog"]') as HTMLElement).getByRole('button', { name: 'Cancel' }));
    fireEvent.change(screen.getByTestId(field), { target: { value: before } });
    expect(asksBeforeLeaving()).toBe(false);
    fireEvent.click(screen.getByTestId('catalog-form-cancel'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not ask after a save', async () => {
    vi.mocked(catalogApi.updateCatalogItem).mockResolvedValue(json({ data: item({ name: 'Renamed' }) }));
    const onClose = await open();
    fireEvent.change(screen.getByTestId('catalog-form-name'), { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByTestId('catalog-form-save'));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(question()).toBeNull();
  });

  it('says that organization prices and the image do not wait for Save', async () => {
    await open();
    for (const section of ['catalog-org-pricing', 'catalog-form-image']) {
      expect(screen.getByTestId(section)).toHaveTextContent('Saved at once, not with “Save changes”.');
    }
  });
});
