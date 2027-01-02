import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyLocale } from '@/lib/i18n';
import deSettings from '@/locales/de-DE/settings.json';

const fetchWithAuth = vi.fn();
const de = deSettings.tdSynnexCatalogPanel;
const showToast = vi.fn();
const navigateTo = vi.fn();

vi.mock('../../stores/auth', () => ({ useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }), fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args) }));
vi.mock('../shared/Toast', () => ({ showToast: (...args: unknown[]) => showToast(...args) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));
vi.mock('../../lib/authScope', () => ({ loginPathWithNext: () => '/login?next=/settings/catalog' }));

import TdSynnexCatalogPanel from './TdSynnexCatalogPanel';
import { SEARCH_DEBOUNCE_MS } from '../shared/filter/SearchBox';

const jsonResponse = (payload: unknown, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const statusPayload = {
  data: {
    configured: true,
    enabled: true,
    environment: 'sandbox',
    region: 'US',
    baseUrl: 'https://digitalbridge.test',
    authType: 'api_key',
    credentials: { apiKey: '********', apiSecret: '********' },
    settings: {
      accountId: 'acct-1',
      testPath: '/health',
      searchPath: '/catalog/search',
      searchMethod: 'GET',
    },
    lastTestStatus: null,
  },
};

const product = {
  source: 'td_synnex_digital_bridge',
  sourceProductId: 'td-1',
  sku: 'SKU-1',
  manufacturerPartNumber: 'MPN-1',
  vendor: 'Lenovo',
  name: 'ThinkPad Dock',
  description: 'USB-C dock',
  cost: '100.00',
  currency: 'USD',
  availability: 5,
  warehouses: [],
  raw: {},
  lastRefreshedAt: '2026-06-18T00:00:00.000Z',
};

// Route fetch by URL (not call order) so the panel's extra GET /orgs/partners/me
// on mount can't shift a positional mock queue (the no-positional-mock lesson).
let statusResponse: Response;
let meResponse: Response;
let searchResponse: Response;
let importResponse: Response;
let testResponse: Response;
let configResponse: Response;
let enrichResponse: Response;

describe('TdSynnexCatalogPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    statusResponse = jsonResponse(statusPayload);
    meResponse = jsonResponse({ defaultMarkupPercent: null, autoTaxHardware: true, currencyCode: 'USD' });
    searchResponse = jsonResponse({ data: [] });
    importResponse = jsonResponse({ data: { id: 'catalog-1' } });
    testResponse = jsonResponse(statusPayload);
    configResponse = jsonResponse(statusPayload);
    enrichResponse = jsonResponse({
      data: {
        draft: {
          name: 'Dell Pro 14 Laptop (Ultra 5 235U, 16GB, 512GB SSD)',
          description: 'Dell Pro 14 business laptop with Intel Core Ultra 5 235U, 16 GB RAM, 512 GB SSD, and a 14" FHD+ non-touch display.',
          itemType: 'hardware',
          unitOfMeasure: 'each',
          taxable: true,
          taxCategory: null,
        },
        priceGuidance: 'Typical street price 900-1100 USD',
        provenance: {
          source: 'ai_enrich',
          model: 'test-model',
          query: 'Dell Pro 14',
          suggestion: {},
          enrichedAt: '2026-06-26T00:00:00.000Z',
          enrichedBy: 'user-1',
        },
      },
    });
    fetchWithAuth.mockImplementation((url: string) => {
      if (typeof url === 'string') {
        if (url.includes('/orgs/partners/me')) return Promise.resolve(meResponse);
        if (url.includes('/catalog/enrich')) return Promise.resolve(enrichResponse);
        if (url.includes('/td-synnex/search')) return Promise.resolve(searchResponse);
        if (url.includes('/td-synnex/import')) return Promise.resolve(importResponse);
        if (url.includes('/td-synnex/test')) return Promise.resolve(testResponse);
        if (url.includes('/td-synnex/config')) return Promise.resolve(configResponse);
        if (url.includes('/td-synnex/status')) return Promise.resolve(statusResponse);
      }
      return Promise.resolve(statusResponse);
    });
  });

  it('loads and renders masked credential status', async () => {
    render(<TdSynnexCatalogPanel />);

    expect(await screen.findByTestId('td-synnex-panel')).toBeTruthy();
    expect((screen.getByTestId('td-synnex-api-key') as HTMLInputElement).value).toBe('********');
    expect(screen.getByTestId('td-synnex-status-label').textContent).toContain('Configured');
  });

  it('saves configuration with runAction', async () => {
    render(<TdSynnexCatalogPanel />);
    await screen.findByTestId('td-synnex-panel');
    fireEvent.change(screen.getByTestId('td-synnex-base-url'), { target: { value: 'https://digitalbridge.example.test' } });
    fireEvent.click(screen.getByTestId('td-synnex-save'));

    await waitFor(() => {
      expect(fetchWithAuth).toHaveBeenCalledWith(
        '/catalog/distributors/td-synnex/config',
        expect.objectContaining({ method: 'PUT' })
      );
    });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('searches and renders pricing and availability', async () => {
    searchResponse = jsonResponse({ data: [product] });

    render(<TdSynnexCatalogPanel />);
    await screen.findByTestId('td-synnex-panel');
    fireEvent.change(screen.getByTestId('td-synnex-search-query'), { target: { value: 'dock' } });
    fireEvent.click(screen.getByTestId('td-synnex-search'));

    expect(await screen.findByText('ThinkPad Dock')).toBeTruthy();
    expect(screen.getByText('USD 100.00')).toBeTruthy();
    expect(screen.getByText('5')).toBeTruthy();
  });

  it('sends the search on Enter only: not while typing, on leaving the box or on clearing it', async () => {
    render(<TdSynnexCatalogPanel />);
    await screen.findByTestId('td-synnex-panel');
    const sent = () => fetchWithAuth.mock.calls.map((c) => String(c[0])).filter((url) => url.includes('/td-synnex/search?'));
    const box = screen.getByRole('textbox', { name: 'Search by SKU, manufacturer part number, or product name' });
    expect(box).toBe(screen.getByTestId('td-synnex-search-query'));
    fireEvent.change(box, { target: { value: 'do' } });
    fireEvent.change(box, { target: { value: 'dock' } });
    fireEvent.blur(box);
    // Longer than the pause after which the shared box sends elsewhere.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, SEARCH_DEBOUNCE_MS + 50)); });
    expect(sent()).toEqual([]);

    await act(async () => { fireEvent.keyDown(box, { key: 'Enter' }); });
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toContain('q=dock');

    await act(async () => { fireEvent.keyDown(box, { key: 'Escape' }); });
    expect(box).toHaveValue('');
    expect(sent()).toHaveLength(1);
  });

  describe('two searches, the first one slower', () => {
    const slowFirst = async () => {
      let answerFirst!: (r: Response) => void;
      const base = fetchWithAuth.getMockImplementation()!;
      fetchWithAuth.mockImplementation((url: string) => (
        url.includes('q=old') ? new Promise<Response>((resolve) => { answerFirst = resolve; }) : base(url)
      ));
      render(<TdSynnexCatalogPanel />);
      await screen.findByTestId('td-synnex-panel');
      const box = screen.getByTestId('td-synnex-search-query');
      fireEvent.change(box, { target: { value: 'old' } });
      fireEvent.keyDown(box, { key: 'Enter' });
      fireEvent.change(box, { target: { value: 'dock' } });
      return { box, answerFirst: (r: Response) => act(async () => answerFirst(r)) };
    };

    it('keeps the answer to the newer search when the older one arrives late', async () => {
      searchResponse = jsonResponse({ data: [product] });
      const { box, answerFirst } = await slowFirst();
      fireEvent.keyDown(box, { key: 'Enter' });
      await screen.findByText('ThinkPad Dock');

      await answerFirst(jsonResponse({ data: [{ ...product, sourceProductId: 'td-old', name: 'Old Dock' }] }));
      expect(screen.getByText('ThinkPad Dock')).toBeTruthy();
      expect(screen.queryByText('Old Dock')).toBeNull();
    });

    it('says nothing of an older search that fails late', async () => {
      searchResponse = jsonResponse({ data: [product] });
      const { box, answerFirst } = await slowFirst();
      fireEvent.keyDown(box, { key: 'Enter' });
      await screen.findByText('ThinkPad Dock');

      await answerFirst(jsonResponse({ error: 'boom' }, 500));
      expect(showToast).not.toHaveBeenCalled();
      expect(screen.getByText('ThinkPad Dock')).toBeTruthy();
    });

    it('goes on saying that it searches until the newer answer is there', async () => {
      const { box, answerFirst } = await slowFirst();
      const base = fetchWithAuth.getMockImplementation()!;
      fetchWithAuth.mockImplementation((url: string) => (url.includes('q=dock') ? new Promise<Response>(() => undefined) : base(url)));
      fireEvent.keyDown(box, { key: 'Enter' });
      await answerFirst(jsonResponse({ data: [] }));
      expect(screen.getByTestId('td-synnex-search')).toBeDisabled();
    });
  });

  it('imports a selected product and calls the imported callback', async () => {
    const onImported = vi.fn();
    searchResponse = jsonResponse({ data: [product] });

    render(<TdSynnexCatalogPanel onImported={onImported} />);
    await screen.findByTestId('td-synnex-panel');
    fireEvent.change(screen.getByTestId('td-synnex-search-query'), { target: { value: 'dock' } });
    fireEvent.click(screen.getByTestId('td-synnex-search'));
    fireEvent.click(await screen.findByTestId('td-synnex-import-open-td-1'));
    fireEvent.change(screen.getByTestId('td-synnex-import-price'), { target: { value: '125.00' } });
    fireEvent.click(screen.getByTestId('td-synnex-import-save'));

    await waitFor(() => {
      expect(fetchWithAuth).toHaveBeenCalledWith(
        '/catalog/distributors/td-synnex/import',
        expect.objectContaining({ method: 'POST' })
      );
    });
    expect(onImported).toHaveBeenCalledOnce();
  });

  it('surfaces an import failure and does not fire the imported callback', async () => {
    const onImported = vi.fn();
    searchResponse = jsonResponse({ data: [product] });
    importResponse = jsonResponse({ error: 'An item with this SKU already exists', code: 'DUPLICATE_SKU' }, 409);

    render(<TdSynnexCatalogPanel onImported={onImported} />);
    await screen.findByTestId('td-synnex-panel');
    fireEvent.change(screen.getByTestId('td-synnex-search-query'), { target: { value: 'dock' } });
    fireEvent.click(screen.getByTestId('td-synnex-search'));
    fireEvent.click(await screen.findByTestId('td-synnex-import-open-td-1'));
    fireEvent.change(screen.getByTestId('td-synnex-import-price'), { target: { value: '125.00' } });
    fireEvent.click(screen.getByTestId('td-synnex-import-save'));

    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });
    expect(onImported).not.toHaveBeenCalled();
  });

  it.each([
    ['a cost of 0 fills in no price', { cost: '0.00' }, 'USD', ''],
    ['the start price has the minor unit of the currency', { cost: '1333.00', currency: 'JPY' }, 'JPY', '1666.00'],
    ['a cost in another currency fills in no price', { currency: 'CAD' }, 'USD', ''],
    ['a cost whose currency cannot be compared fills in no price', { currency: 'USD' }, undefined, ''],
    ['a feed without a currency counts as the currency of the partner', { currency: null }, 'USD', '125.00'],
  ])('%s', async (_name, over, currencyCode, expected) => {
    searchResponse = jsonResponse({ data: [{ ...product, ...over }] });
    meResponse = jsonResponse({ defaultMarkupPercent: 25, autoTaxHardware: true, currencyCode });
    render(<TdSynnexCatalogPanel />);
    await screen.findByTestId('td-synnex-panel');
    fireEvent.change(screen.getByTestId('td-synnex-search-query'), { target: { value: 'dock' } });
    fireEvent.click(screen.getByTestId('td-synnex-search'));
    fireEvent.click(await screen.findByTestId('td-synnex-import-open-td-1'));
    expect((screen.getByTestId('td-synnex-import-price') as HTMLInputElement).value).toBe(expected);
    if (expected === '') expect((screen.getByTestId('td-synnex-import-markup') as HTMLInputElement).value).toBe('');
  });

  it('pre-fills the sell price from the partner default markup and shows the margin calc', async () => {
    searchResponse = jsonResponse({ data: [product] });
    meResponse = jsonResponse({ defaultMarkupPercent: 25, autoTaxHardware: true, currencyCode: 'USD' });

    render(<TdSynnexCatalogPanel />);
    await screen.findByTestId('td-synnex-panel');
    fireEvent.change(screen.getByTestId('td-synnex-search-query'), { target: { value: 'dock' } });
    fireEvent.click(screen.getByTestId('td-synnex-search'));
    fireEvent.click(await screen.findByTestId('td-synnex-import-open-td-1'));

    // cost 100 + 25% markup -> 125.00 sell price.
    expect((screen.getByTestId('td-synnex-import-price') as HTMLInputElement).value).toBe('125.00');
    const margin = screen.getByTestId('td-synnex-import-margin');
    expect(margin.textContent).toContain('Markup 25.0%');
    expect(margin.textContent).toContain('Margin 20.0%');
    expect(margin.textContent).toContain('Profit USD 25.00');
  });

  it('applies an AI enrich result to the description without changing the sell price', async () => {
    searchResponse = jsonResponse({ data: [product] });
    meResponse = jsonResponse({ defaultMarkupPercent: 25, autoTaxHardware: true, currencyCode: 'USD' });

    render(<TdSynnexCatalogPanel />);
    await screen.findByTestId('td-synnex-panel');
    fireEvent.change(screen.getByTestId('td-synnex-search-query'), { target: { value: 'dock' } });
    fireEvent.click(screen.getByTestId('td-synnex-search'));
    fireEvent.click(await screen.findByTestId('td-synnex-import-open-td-1'));

    // cost 100 + 25% markup -> 125.00 sell price (pre-fill must survive the enrich).
    expect((screen.getByTestId('td-synnex-import-price') as HTMLInputElement).value).toBe('125.00');

    fireEvent.change(screen.getByTestId('catalog-enrich-input-td-synnex-import'), { target: { value: 'Dell Pro 14' } });
    fireEvent.click(screen.getByTestId('catalog-enrich-btn-td-synnex-import'));

    await waitFor(() => {
      expect(fetchWithAuth).toHaveBeenCalledWith(
        '/catalog/enrich',
        expect.objectContaining({ method: 'POST' })
      );
    });

    await waitFor(() => {
      expect((screen.getByTestId('td-synnex-import-description') as HTMLTextAreaElement).value)
        .toContain('Dell Pro 14 business laptop');
    });
    // Name also refreshed from the cleaned-up draft.
    expect((screen.getByTestId('td-synnex-import-name') as HTMLInputElement).value)
      .toBe('Dell Pro 14 Laptop (Ultra 5 235U, 16GB, 512GB SSD)');
    // Pricing/margin logic stays intact — sell price unchanged by enrich.
    expect((screen.getByTestId('td-synnex-import-price') as HTMLInputElement).value).toBe('125.00');
  });

  it('says that the search failed when its answer is not JSON', async () => {
    searchResponse = new Response('<!doctype html>', { status: 200 });
    render(<TdSynnexCatalogPanel />);
    await screen.findByDisplayValue('https://digitalbridge.test');
    fireEvent.change(screen.getByTestId('td-synnex-search-query'), { target: { value: 'dock' } });
    fireEvent.click(screen.getByTestId('td-synnex-search'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ message: 'Received an invalid response from the server.', type: 'error' }));
  });

  it('treats an HTTP-200 { success:false } search body as a failure', async () => {
    searchResponse = jsonResponse({ success: false, error: 'Search backend down' }, 200);

    render(<TdSynnexCatalogPanel />);
    await screen.findByTestId('td-synnex-panel');
    fireEvent.change(screen.getByTestId('td-synnex-search-query'), { target: { value: 'dock' } });
    fireEvent.click(screen.getByTestId('td-synnex-search'));

    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });
    expect(screen.queryByText('ThinkPad Dock')).toBeNull();
  });

  describe('the taxable box', () => {
    const open = async () => {
      searchResponse = jsonResponse({ data: [product] });
      render(<TdSynnexCatalogPanel />);
      await screen.findByTestId('td-synnex-panel');
      fireEvent.change(screen.getByTestId('td-synnex-search-query'), { target: { value: 'dock' } });
      fireEvent.click(screen.getByTestId('td-synnex-search'));
      fireEvent.click(await screen.findByTestId('td-synnex-import-open-td-1'));
      return screen.getByTestId('td-synnex-import-taxable') as HTMLInputElement;
    };
    const sent = async () => {
      fireEvent.change(screen.getByTestId('td-synnex-import-price'), { target: { value: '125.00' } });
      fireEvent.click(screen.getByTestId('td-synnex-import-save'));
      const post = () => fetchWithAuth.mock.calls.find((c) => c[0] === '/catalog/distributors/td-synnex/import');
      await waitFor(() => expect(post()).toBeTruthy());
      const { item } = JSON.parse((post()![1] as { body: string }).body) as { item: { taxable?: boolean } };
      return 'taxable' in item ? { taxable: item.taxable } : {};
    };

    it.each([true, false])('shows and sends the partner setting %s', async (autoTaxHardware) => {
      meResponse = jsonResponse({ autoTaxHardware, currencyCode: 'USD' });
      const box = await open();
      expect(box).toHaveProperty('checked', autoTaxHardware);
      expect(box.indeterminate).toBe(false);
      expect(await sent()).toEqual({ taxable: autoTaxHardware });
    });

    it('is undecided and sends nothing when the setting was not read', async () => {
      meResponse = jsonResponse({ error: 'no' }, 500);
      const box = await open();
      expect(box.indeterminate).toBe(true);
      expect(await sent()).toEqual({});
    });

    it('sends what the user chose when the setting was not read', async () => {
      meResponse = jsonResponse({ error: 'no' }, 500);
      const box = await open();
      fireEvent.click(box);
      expect(box.indeterminate).toBe(false);
      expect(await sent()).toEqual({ taxable: box.checked });
    });

    it('takes the setting over when it arrives after the form was opened', async () => {
      let answer!: (res: Response) => void;
      meResponse = new Promise<Response>((resolve) => { answer = resolve; }) as unknown as Response;
      const box = await open();
      expect(box.indeterminate).toBe(true);
      answer(jsonResponse({ autoTaxHardware: false, currencyCode: 'USD' }));
      await waitFor(() => expect(box.indeterminate).toBe(false));
      expect(await sent()).toEqual({ taxable: false });
    });
  });

  describe('feed currency (multi-currency wave 3)', () => {
    const importBody = () => {
      const call = fetchWithAuth.mock.calls.find((c) => c[0] === '/catalog/distributors/td-synnex/import');
      expect(call).toBeTruthy();
      return JSON.parse((call![1] as { body: string }).body) as { product: { currency: string | null } };
    };

    const searchAndOpen = async (p: Omit<typeof product, 'currency'> & { currency: string | null }) => {
      searchResponse = jsonResponse({ data: [p] });
      render(<TdSynnexCatalogPanel />);
      await screen.findByTestId('td-synnex-panel');
      fireEvent.change(screen.getByTestId('td-synnex-search-query'), { target: { value: 'dock' } });
      fireEvent.click(screen.getByTestId('td-synnex-search'));
      fireEvent.click(await screen.findByTestId('td-synnex-import-open-td-1'));
    };

    it('hides the margin summary and names the cost currency when the feed currency differs from the partner currency', async () => {
      meResponse = jsonResponse({ defaultMarkupPercent: 25, autoTaxHardware: true, currencyCode: 'USD' });
      await searchAndOpen({ ...product, currency: 'CAD' });
      const guard = await screen.findByTestId('td-synnex-import-margin-unavailable');
      expect(guard.textContent).toContain('Cost in CAD');
      expect(screen.queryByTestId('td-synnex-import-margin')).toBeNull();
    });

    it('shows the margin summary in the partner currency when the feed currency matches', async () => {
      meResponse = jsonResponse({ defaultMarkupPercent: 25, autoTaxHardware: true, currencyCode: 'USD' });
      await searchAndOpen({ ...product, currency: 'usd' });
      const margin = await screen.findByTestId('td-synnex-import-margin');
      expect(margin.textContent).toContain('Profit USD 25.00');
      expect(screen.queryByTestId('td-synnex-import-margin-unavailable')).toBeNull();
    });

    it('posts the feed currency uppercased, never coerced to USD', async () => {
      await searchAndOpen({ ...product, currency: 'cad' });
      fireEvent.change(screen.getByTestId('td-synnex-import-price'), { target: { value: '125.00' } });
      fireEvent.click(screen.getByTestId('td-synnex-import-save'));
      await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/catalog/distributors/td-synnex/import', expect.objectContaining({ method: 'POST' })));
      expect(importBody().product.currency).toBe('CAD');
    });

    it('posts an explicit null currency when the feed gave none (key present, not dropped)', async () => {
      await searchAndOpen({ ...product, currency: null });
      fireEvent.change(screen.getByTestId('td-synnex-import-price'), { target: { value: '125.00' } });
      fireEvent.click(screen.getByTestId('td-synnex-import-save'));
      await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/catalog/distributors/td-synnex/import', expect.objectContaining({ method: 'POST' })));
      const body = importBody();
      expect(Object.prototype.hasOwnProperty.call(body.product, 'currency')).toBe(true);
      expect(body.product.currency).toBeNull();
    });
  });
});

describe('TdSynnexCatalogPanel: settings that were not read', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    statusResponse = jsonResponse({ error: 'Boom' }, 500);
    fetchWithAuth.mockImplementation((url: string) => {
      if (url.includes('/orgs/partners/me')) return Promise.resolve(jsonResponse({}));
      if (url.includes('/test')) return Promise.resolve(jsonResponse({ error: 'no' }, 422));
      return Promise.resolve(statusResponse);
    });
  });

  it('shows the error with Retry and no form, and Retry brings the stored values', async () => {
    render(<TdSynnexCatalogPanel />);
    expect(await screen.findByTestId('td-synnex-load-error')).toHaveTextContent('Boom');
    expect(screen.queryByTestId('td-synnex-save')).toBeNull();
    expect(screen.queryByTestId('td-synnex-base-url')).toBeNull();
    expect(screen.queryByTestId('td-synnex-status-label')).toBeNull();

    statusResponse = jsonResponse(statusPayload);
    fireEvent.click(screen.getByTestId('td-synnex-load-error-retry'));
    expect(await screen.findByTestId('td-synnex-api-key')).toHaveValue('********');
    expect(screen.queryByTestId('td-synnex-load-error')).toBeNull();
    expect(fetchWithAuth.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'PUT')).toHaveLength(0);
  });

  it('treats a 200 without settings as a failed read', async () => {
    statusResponse = jsonResponse({});
    render(<TdSynnexCatalogPanel />);
    expect(await screen.findByTestId('td-synnex-load-error')).toBeInTheDocument();
    expect(screen.queryByTestId('td-synnex-save')).toBeNull();
  });

  it.each([
    ['fails', () => jsonResponse({ error: 'Boom' }, 500)],
    ['succeeds', () => jsonResponse(statusPayload)],
  ])('keeps unsaved edits when the read after a failed test %s', async (_name, next) => {
    statusResponse = jsonResponse(statusPayload);
    render(<TdSynnexCatalogPanel />);
    fireEvent.change(await screen.findByTestId('td-synnex-region'), { target: { value: 'CA' } });
    statusResponse = next();
    fireEvent.click(screen.getByTestId('td-synnex-test'));
    await waitFor(() => expect(fetchWithAuth.mock.calls.filter(([u]) => String(u).includes('/status'))).toHaveLength(2));
    await waitFor(() => expect(screen.getByTestId('td-synnex-test')).toBeEnabled());
    expect(screen.getByTestId('td-synnex-region')).toHaveValue('CA');
  });
});

describe('TdSynnexCatalogPanel in another language', () => {
  afterEach(async () => { await act(() => applyLocale('en')); });

  const open = async (failing: string) => {
    fetchWithAuth.mockReset();
    showToast.mockReset();
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.includes(failing)) throw new Error('boom');
      if (url.includes('/orgs/partners/me')) return jsonResponse({ defaultMarkupPercent: null, autoTaxHardware: true, currencyCode: 'USD' });
      if (url.includes('/search')) return jsonResponse({ data: [product] });
      return jsonResponse(statusPayload);
    });
    render(<TdSynnexCatalogPanel />);
    await screen.findByTestId('td-synnex-panel');
    await act(async () => { await applyLocale('de-DE'); });
  };
  const openImport = async () => {
    fireEvent.change(screen.getByTestId('td-synnex-search-query'), { target: { value: 'dock' } });
    fireEvent.click(screen.getByTestId('td-synnex-search'));
    fireEvent.click(await screen.findByTestId('td-synnex-import-open-td-1'));
  };
  const lastToast = () => showToast.mock.calls.at(-1)?.[0].message;

  it.each([['td-synnex-save', '/config'], ['td-synnex-test', '/test']])('%s says in German that it failed', async (button, url) => {
    await open(url);
    fireEvent.click(screen.getByTestId(button));
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    expect(lastToast()).toBe(button.endsWith('save') ? de.tDSYNNEXSettingsFailedToSave : de.tDSYNNEXConnectionTestFailed);
  });

  it('a failed import and a price below cost are in German', async () => {
    await open('/import');
    await openImport();
    fireEvent.change(screen.getByTestId('td-synnex-import-price'), { target: { value: '90.00' } });
    expect(screen.getByTestId('td-synnex-import-margin').textContent).toMatch(/^Marge .* – Verkauf unter Einkaufspreis$/);
    fireEvent.click(screen.getByTestId('td-synnex-import-save'));
    await waitFor(() => expect(lastToast()).toBe(de.tDSYNNEXItemImportFailed));
  });
});
