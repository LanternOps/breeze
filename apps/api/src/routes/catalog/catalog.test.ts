import { describe, it, expect, vi, beforeEach } from 'vitest';

const { dbSelectResults, authContextState } = vi.hoisted(() => ({
  dbSelectResults: [] as Array<Array<{ currencyCode: string }>>,
  authContextState: { depth: 0, opened: 0 },
}));

// Mock the service layer — routes are thin; we assert wiring, validation, error mapping.
vi.mock('../../services/catalogService', () => ({
  createCatalogItem: vi.fn(),
  updateCatalogItem: vi.fn(),
  archiveCatalogItem: vi.fn(),
  listCatalogItems: vi.fn(),
  listCatalogItemsPage: vi.fn(),
  getCatalogItem: vi.fn(),
  getCatalogCurrency: vi.fn(async () => 'EUR'),
  setItemPrice: vi.fn(),
  removeItemPrice: vi.fn(),
  listItemPrices: vi.fn(),
  setOrgPriceOverride: vi.fn(),
  removeOrgPriceOverride: vi.fn(),
  resolvePrice: vi.fn(),
  setBundleComponents: vi.fn(),
  computeBundleEconomics: vi.fn(),
  CatalogServiceError: class CatalogServiceError extends Error {
    constructor(msg: string, public status = 400, public code?: string) { super(msg); }
  }
}));

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(() => Promise.resolve(dbSelectResults.shift() ?? [])),
        })),
      })),
    })),
  },
}));

vi.mock('../../services/catalogImageStorage', () => ({
  writeCatalogItemImage: vi.fn(),
  readCatalogItemImage: vi.fn(),
  deleteCatalogItemImage: vi.fn(),
  fetchImageFromUrl: vi.fn(),
  sniffImageMime: vi.fn(),
  MAX_CATALOG_IMAGE_SIZE_BYTES: 5 * 1024 * 1024,
  CATALOG_IMAGE_WEBP_REJECTED_MESSAGE: "WebP images can't be used in quote PDFs — please upload a PNG or JPEG image instead.",
}));

vi.mock('../../services/tdSynnexDigitalBridge', () => ({
  getTdSynnexDigitalBridgeStatus: vi.fn(),
  saveTdSynnexDigitalBridgeConfig: vi.fn(),
  testTdSynnexDigitalBridgeConnection: vi.fn(),
  searchTdSynnexProducts: vi.fn(),
  importTdSynnexCatalogItem: vi.fn(),
  TdSynnexDigitalBridgeError: class TdSynnexDigitalBridgeError extends Error {
    constructor(msg: string, public status = 400, public code?: string) { super(msg); }
  }
}));

vi.mock('../../services/tdSynnexEcExpress', () => ({
  REGION_ENDPOINTS: { US: 'https://ws.synnex.com/webservice/pnaserviceV05' },
  getEcExpressStatus: vi.fn(),
  saveEcExpressConfig: vi.fn(),
  testEcExpressConnection: vi.fn(),
  lookupEcExpressProducts: vi.fn(),
  importEcExpressCatalogItem: vi.fn(),
  TdSynnexEcExpressError: class TdSynnexEcExpressError extends Error {
    public readonly status: number;
    constructor(msg: string, public code = 'EC_PROVIDER_ERROR') {
      super(msg);
      const statusMap: Record<string, number> = {
        EC_AUTH_FAILED: 422,
        EC_NOT_CONFIGURED: 404,
        EC_NO_RESULTS: 404,
        EC_DUPLICATE_SKU: 409,
        EC_PROVIDER_ERROR: 502,
        EC_PARTNER_REQUIRED: 400,
        EC_DISABLED: 400,
        EC_CREDENTIALS_INVALID: 400,
        EC_UNSUPPORTED_REGION: 400,
      };
      this.status = statusMap[code] ?? 400;
    }
  }
}));

// Mock auth middleware to inject a partner-scoped actor with catalog perms.
vi.mock('../../middleware/auth', () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set('auth', { user: { id: 'u1' }, partnerId: 'p1', orgId: null, scope: 'partner', partnerOrgAccess: 'all', accessibleOrgIds: null });
    await next();
  },
  requireScope: () => async (_c: any, next: any) => next(),
  requirePermission: () => async (_c: any, next: any) => next(),
  requireMfa: () => async (_c: any, next: any) => next(),
  withAuthDbAccessContext: async (_auth: any, fn: () => Promise<unknown>) => {
    authContextState.depth += 1;
    authContextState.opened += 1;
    try { return await fn(); } finally { authContextState.depth -= 1; }
  },
  // #2190 — the import routes rebuild the request DbAccessContext from `auth`
  // and pass it into the (mocked) import services; the value only needs to exist.
  dbAccessContextFromAuth: (auth: any) => ({
    scope: auth?.scope ?? 'partner',
    currentPartnerId: auth?.partnerId ?? null,
    accessibleOrgIds: auth?.accessibleOrgIds ?? null,
    userId: auth?.user?.id ?? null
  })
}));

import { catalogRoutes } from './index';
import * as svc from '../../services/catalogService';
import * as imgSvc from '../../services/catalogImageStorage';
import * as tdSvc from '../../services/tdSynnexDigitalBridge';
import * as ecSvc from '../../services/tdSynnexEcExpress';

beforeEach(() => {
  dbSelectResults.length = 0;
});

function app() {
  // catalogRoutes already applies authMiddleware internally
  return catalogRoutes;
}

describe('catalog routes', () => {
  beforeEach(() => vi.clearAllMocks());

  it('POST /catalog creates an item', async () => {
    (svc.createCatalogItem as any).mockResolvedValue({ id: 'c1', name: 'X' });
    const res = await app().request('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ itemType: 'service', name: 'Onsite hour', unitPrice: 150 })
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.id).toBe('c1');
    expect(svc.createCatalogItem).toHaveBeenCalledOnce();
  });

  it('POST /catalog rejects invalid body (negative price)', async () => {
    const res = await app().request('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ itemType: 'service', name: 'X', unitPrice: -1 })
    });
    expect(res.status).toBe(400);
    expect(svc.createCatalogItem).not.toHaveBeenCalled();
  });

  it('GET /catalog lists items', async () => {
    (svc.listCatalogItems as any).mockResolvedValue([{ id: 'c1' }]);
    const res = await app().request('/', { method: 'GET' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(1);
  });

  it('GET /catalog?page answers one page with the number of matches', async () => {
    (svc.listCatalogItemsPage as any).mockResolvedValue({ rows: [{ id: 'c1' }], total: 230 });
    const res = await app().request('/?page=2&limit=50&search=lap&sort=margin&dir=desc', { method: 'GET' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: [{ id: 'c1' }], nextCursor: null, partnerCurrencyCode: 'EUR', pagination: { page: 2, limit: 50, total: 230 },
    });
    expect(svc.listCatalogItemsPage).toHaveBeenCalledWith(
      expect.objectContaining({ page: 2, limit: 50, search: 'lap', sort: 'margin', dir: 'desc' }), expect.anything());
    expect(svc.listCatalogItems).not.toHaveBeenCalled();
  });

  it('GET /catalog names the currency of the partner, with and without pages', async () => {
    (svc.listCatalogItems as any).mockResolvedValue([]);
    (svc.listCatalogItemsPage as any).mockResolvedValue({ rows: [], total: 0 });
    for (const path of ['/?limit=1', '/?page=1']) {
      const res = await app().request(path);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ partnerCurrencyCode: 'EUR' });
    }
    expect((svc as any).getCatalogCurrency).toHaveBeenCalledWith(expect.objectContaining({ partnerId: 'p1' }));
  });

  it('GET /catalog refuses an unknown order', async () => {
    expect((await app().request('/?page=1&sort=taxCategory', { method: 'GET' })).status).toBe(400);
  });

  it.each(['type', 'sku', 'cost'])('GET /catalog takes the order by %s', async (sort) => {
    (svc.listCatalogItemsPage as any).mockResolvedValue({ items: [], total: 0 });
    expect((await app().request(`/?page=1&sort=${sort}&dir=desc`, { method: 'GET' })).status).toBe(200);
    expect((svc.listCatalogItemsPage as any).mock.calls.at(-1)[0]).toMatchObject({ sort, dir: 'desc' });
  });

  it('GET /catalog gives a cursor in id order, and none in relevance order', async () => {
    (svc.listCatalogItems as any).mockResolvedValue([{ id: 'c1' }]);
    expect(await (await app().request('/?limit=1&search=x')).json()).toMatchObject({ nextCursor: 'c1', hasMore: true });
    expect(await (await app().request('/?limit=1&search=x&order=relevance')).json()).toMatchObject({ nextCursor: null, hasMore: true });
    expect(await (await app().request('/?limit=2&search=x&order=relevance')).json()).toMatchObject({ hasMore: false });
    expect((await app().request('/?order=relevance&cursor=11111111-1111-4111-8111-111111111111')).status).toBe(400);
  });

  it('maps CatalogServiceError to its status code', async () => {
    (svc.createCatalogItem as any).mockRejectedValue(new (svc as any).CatalogServiceError('dupe', 409, 'DUPLICATE_SKU'));
    const res = await app().request('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ itemType: 'service', name: 'X', unitPrice: 1 })
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe('DUPLICATE_SKU');
  });
});

describe('catalog item image routes', () => {
  const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  beforeEach(() => vi.clearAllMocks());

  it('POST /:id/image uploads a sniffed image (ownership-checked)', async () => {
    (svc.getCatalogItem as any).mockResolvedValue({ item: { id: ID } });
    (imgSvc.sniffImageMime as any).mockReturnValue('image/png');
    (imgSvc.writeCatalogItemImage as any).mockResolvedValue({ id: 'img1', byteSize: 4, sha256: 'x' });
    const form = new FormData();
    form.append('file', new File([new Uint8Array([1, 2, 3, 4])], 'p.png', { type: 'image/png' }));
    const res = await app().request(`/${ID}/image`, { method: 'POST', body: form });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.imageId).toBe('img1');
    expect(svc.getCatalogItem).toHaveBeenCalledWith(ID, expect.anything());
    expect(imgSvc.writeCatalogItemImage).toHaveBeenCalledWith(ID, 'p1', 'image/png', expect.anything());
  });

  it('POST /:id/image rejects an unsniffable file (415)', async () => {
    (svc.getCatalogItem as any).mockResolvedValue({ item: { id: ID } });
    (imgSvc.sniffImageMime as any).mockReturnValue(null);
    const form = new FormData();
    form.append('file', new File([new Uint8Array([0, 0])], 'x.txt', { type: 'text/plain' }));
    const res = await app().request(`/${ID}/image`, { method: 'POST', body: form });
    expect(res.status).toBe(415);
    expect(imgSvc.writeCatalogItemImage).not.toHaveBeenCalled();
  });

  // #4521 — catalog item images reach quote PDFs (pdfkit, PNG/JPEG only) via line
  // thumbnails, so WebP — a format sniffImageMime happily recognizes — must be
  // rejected explicitly, distinct from the generic "unsniffable" 415 above.
  it('POST /:id/image rejects a sniffed WebP with the clear PDF-specific message (415)', async () => {
    (svc.getCatalogItem as any).mockResolvedValue({ item: { id: ID } });
    (imgSvc.sniffImageMime as any).mockReturnValue('image/webp');
    const form = new FormData();
    form.append('file', new File([new Uint8Array([1, 2, 3, 4])], 'p.webp', { type: 'image/webp' }));
    const res = await app().request(`/${ID}/image`, { method: 'POST', body: form });
    expect(res.status).toBe(415);
    const body = await res.json();
    expect(body.error).toBe(imgSvc.CATALOG_IMAGE_WEBP_REJECTED_MESSAGE);
    expect(imgSvc.writeCatalogItemImage).not.toHaveBeenCalled();
  });

  it('POST /:id/image 404s when the item is not the partner’s', async () => {
    (svc.getCatalogItem as any).mockRejectedValue(new (svc as any).CatalogServiceError('not found', 404, 'NOT_FOUND'));
    const form = new FormData();
    form.append('file', new File([new Uint8Array([1])], 'p.png', { type: 'image/png' }));
    const res = await app().request(`/${ID}/image`, { method: 'POST', body: form });
    expect(res.status).toBe(404);
    expect(imgSvc.writeCatalogItemImage).not.toHaveBeenCalled();
  });

  it('POST /:id/image/from-url downloads and stores the image (ownership-checked)', async () => {
    (svc.getCatalogItem as any).mockResolvedValue({ item: { id: ID } });
    (imgSvc.fetchImageFromUrl as any).mockResolvedValue({ mime: 'image/png', buffer: Buffer.from([1, 2, 3, 4]) });
    (imgSvc.writeCatalogItemImage as any).mockResolvedValue({ id: 'img1', byteSize: 4, sha256: 'x' });
    const res = await app().request(`/${ID}/image/from-url`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/p.png' })
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.imageId).toBe('img1');
    expect(imgSvc.fetchImageFromUrl).toHaveBeenCalledWith('https://example.com/p.png');
    expect(imgSvc.writeCatalogItemImage).toHaveBeenCalledWith(ID, 'p1', 'image/png', expect.anything());
  });

  it('POST /:id/image/from-url reads and writes in short contexts and downloads outside them', async () => {
    const seen: Record<string, number> = {};
    (svc.getCatalogItem as any).mockImplementation(async () => { seen.read = authContextState.depth; return { item: { id: ID } }; });
    (imgSvc.fetchImageFromUrl as any).mockImplementation(async () => {
      seen.fetch = authContextState.depth;
      return { mime: 'image/png', buffer: Buffer.from([1, 2, 3, 4]) };
    });
    (imgSvc.writeCatalogItemImage as any).mockImplementation(async () => {
      seen.write = authContextState.depth;
      return { id: 'img1', byteSize: 4, sha256: 'x' };
    });
    authContextState.opened = 0;
    const res = await app().request(`/${ID}/image/from-url`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/p.png' })
    });
    expect(res.status).toBe(200);
    expect(seen).toEqual({ read: 1, fetch: 0, write: 1 });
    expect(authContextState.opened).toBe(2);
  });

  it('POST /:id/image/from-url answers 504 (and stores nothing) when the download runs out of time', async () => {
    const { ResponseDeadlineError } = await import('../../services/urlSafety');
    (svc.getCatalogItem as any).mockResolvedValue({ item: { id: ID } });
    for (const err of [new ResponseDeadlineError(20_000), new Error('request timed out after 10000ms')]) {
      (imgSvc.fetchImageFromUrl as any).mockRejectedValueOnce(err);
      const res = await app().request(`/${ID}/image/from-url`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://cdn.example/p.png' })
      });
      expect(res.status).toBe(504);
    }
    expect(imgSvc.writeCatalogItemImage).not.toHaveBeenCalled();
  });

  it('POST /:id/image/from-url returns 400 (and does not store) when the download fails/blocked', async () => {
    (svc.getCatalogItem as any).mockResolvedValue({ item: { id: ID } });
    (imgSvc.fetchImageFromUrl as any).mockRejectedValue(new Error('blocked address'));
    const res = await app().request(`/${ID}/image/from-url`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://internal.example/p.png' })
    });
    expect(res.status).toBe(400);
    expect(imgSvc.writeCatalogItemImage).not.toHaveBeenCalled();
  });

  it('POST /:id/image/from-url rejects a WebP download with the clear PDF-specific message (415)', async () => {
    (svc.getCatalogItem as any).mockResolvedValue({ item: { id: ID } });
    (imgSvc.fetchImageFromUrl as any).mockRejectedValue(new Error(imgSvc.CATALOG_IMAGE_WEBP_REJECTED_MESSAGE));
    const res = await app().request(`/${ID}/image/from-url`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/p.webp' })
    });
    expect(res.status).toBe(415);
    const body = await res.json();
    expect(body.error).toBe(imgSvc.CATALOG_IMAGE_WEBP_REJECTED_MESSAGE);
    expect(imgSvc.writeCatalogItemImage).not.toHaveBeenCalled();
  });

  it('POST /:id/image/from-url rejects an invalid url body (400, no download)', async () => {
    const res = await app().request(`/${ID}/image/from-url`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'not-a-url' })
    });
    expect(res.status).toBe(400);
    expect(imgSvc.fetchImageFromUrl).not.toHaveBeenCalled();
    expect(imgSvc.writeCatalogItemImage).not.toHaveBeenCalled();
  });

  it('GET /:id/image serves the bytes', async () => {
    (svc.getCatalogItem as any).mockResolvedValue({ item: { id: ID } });
    (imgSvc.readCatalogItemImage as any).mockResolvedValue({ data: Buffer.from([1, 2, 3]), mime: 'image/png', byteSize: 3 });
    const res = await app().request(`/${ID}/image`, { method: 'GET' });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/png');
  });

  it('GET /:id/image 404s when there is no image', async () => {
    (svc.getCatalogItem as any).mockResolvedValue({ item: { id: ID } });
    (imgSvc.readCatalogItemImage as any).mockResolvedValue(null);
    const res = await app().request(`/${ID}/image`, { method: 'GET' });
    expect(res.status).toBe(404);
  });

  it('DELETE /:id/image removes the image', async () => {
    (svc.getCatalogItem as any).mockResolvedValue({ item: { id: ID } });
    (imgSvc.deleteCatalogItemImage as any).mockResolvedValue(undefined);
    const res = await app().request(`/${ID}/image`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.ok).toBe(true);
    expect(imgSvc.deleteCatalogItemImage).toHaveBeenCalledWith(ID);
  });
});

describe('catalog TD SYNNEX distributor routes', () => {
  beforeEach(() => vi.clearAllMocks());

  it('GET /distributors/td-synnex/status returns masked integration status', async () => {
    (tdSvc.getTdSynnexDigitalBridgeStatus as any).mockResolvedValue({
      configured: true,
      enabled: true,
      credentials: { apiKey: '********', apiSecret: '********' }
    });
    const res = await app().request('/distributors/td-synnex/status', { method: 'GET' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.credentials.apiKey).toBe('********');
    expect(tdSvc.getTdSynnexDigitalBridgeStatus).toHaveBeenCalledOnce();
  });

  it('PUT /distributors/td-synnex/config validates and saves config', async () => {
    (tdSvc.saveTdSynnexDigitalBridgeConfig as any).mockResolvedValue({ configured: true, enabled: true });
    const res = await app().request('/distributors/td-synnex/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        environment: 'sandbox',
        region: 'US',
        baseUrl: 'https://example.test',
        authType: 'api_key',
        credentials: { apiKey: 'key', apiSecret: 'secret' },
        settings: { searchPath: '/catalog/search', searchMethod: 'GET' }
      })
    });
    expect(res.status).toBe(200);
    expect(tdSvc.saveTdSynnexDigitalBridgeConfig).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: 'https://example.test' }),
      expect.anything()
    );
  });

  it('PUT /distributors/td-synnex/config rejects invalid baseUrl', async () => {
    const res = await app().request('/distributors/td-synnex/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'not-a-url' })
    });
    expect(res.status).toBe(400);
    expect(tdSvc.saveTdSynnexDigitalBridgeConfig).not.toHaveBeenCalled();
  });

  it('PUT /distributors/td-synnex/config rejects internal or non-HTTPS baseUrl values', async () => {
    const res = await app().request('/distributors/td-synnex/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        environment: 'sandbox',
        region: 'US',
        baseUrl: 'http://127.0.0.1:8080',
        authType: 'api_key',
        credentials: { apiKey: 'key' },
        settings: { searchPath: '/catalog/search', searchMethod: 'GET' }
      })
    });
    expect(res.status).toBe(400);
    expect(tdSvc.saveTdSynnexDigitalBridgeConfig).not.toHaveBeenCalled();
  });

  it('PUT /distributors/td-synnex/config rejects absolute endpoint paths', async () => {
    const res = await app().request('/distributors/td-synnex/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled: true,
        environment: 'sandbox',
        region: 'US',
        baseUrl: 'https://example.test',
        authType: 'api_key',
        credentials: { apiKey: 'key' },
        settings: { searchPath: 'https://evil.example/search', searchMethod: 'GET' }
      })
    });
    expect(res.status).toBe(400);
    expect(tdSvc.saveTdSynnexDigitalBridgeConfig).not.toHaveBeenCalled();
  });

  it('GET /distributors/td-synnex/search forwards query and limit', async () => {
    (tdSvc.searchTdSynnexProducts as any).mockResolvedValue([{ sourceProductId: 'td-1', name: 'Dock' }]);
    const res = await app().request('/distributors/td-synnex/search?q=dock&limit=10', { method: 'GET' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0].name).toBe('Dock');
    expect(tdSvc.searchTdSynnexProducts).toHaveBeenCalledWith({ q: 'dock', limit: 10 }, expect.anything());
  });

  it('POST /distributors/td-synnex/import creates a catalog item from a provider product', async () => {
    (tdSvc.importTdSynnexCatalogItem as any).mockResolvedValue({ id: 'catalog-1', name: 'Dock' });
    const product = {
      source: 'td_synnex_digital_bridge',
      sourceProductId: 'td-1',
      sku: 'SKU-1',
      manufacturerPartNumber: 'MPN-1',
      vendor: 'Vendor',
      name: 'Dock',
      description: null,
      cost: '100.00',
      currency: 'USD',
      availability: 4,
      warehouses: [],
      raw: {},
      lastRefreshedAt: new Date().toISOString()
    };
    const res = await app().request('/distributors/td-synnex/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ product, item: { name: 'Dock', sku: 'SKU-1', unitPrice: 125, costBasis: 100, taxable: true } })
    });
    expect(res.status).toBe(200);
    expect(tdSvc.importTdSynnexCatalogItem).toHaveBeenCalledOnce();
  });

  it('maps provider errors to their status code', async () => {
    (tdSvc.searchTdSynnexProducts as any).mockRejectedValue(
      new (tdSvc as any).TdSynnexDigitalBridgeError('missing endpoint', 400, 'TD_SYNNEX_ENDPOINT_NOT_CONFIGURED')
    );
    const res = await app().request('/distributors/td-synnex/search?q=dock', { method: 'GET' });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('TD_SYNNEX_ENDPOINT_NOT_CONFIGURED');
  });

  it('maps a duplicate-SKU CatalogServiceError from import to a 409', async () => {
    // import drops its own pre-check and relies on createCatalogItem's unique
    // index, which surfaces a CatalogServiceError the distributor route must map.
    (tdSvc.importTdSynnexCatalogItem as any).mockRejectedValue(
      new (svc as any).CatalogServiceError('An item with this SKU already exists', 409, 'DUPLICATE_SKU')
    );
    const product = {
      source: 'td_synnex_digital_bridge', sourceProductId: 'td-1', sku: 'SKU-1',
      manufacturerPartNumber: null, vendor: null, name: 'Dock', description: null,
      cost: '100.00', currency: 'USD', availability: null, warehouses: [], raw: {},
      lastRefreshedAt: new Date().toISOString()
    };
    const res = await app().request('/distributors/td-synnex/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ product, item: { name: 'Dock', sku: 'SKU-1', unitPrice: 125, taxable: true } })
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe('DUPLICATE_SKU');
  });

  it('rejects an oversized raw provider blob on import', async () => {
    const product = {
      source: 'td_synnex_digital_bridge', sourceProductId: 'td-1', sku: 'SKU-1',
      manufacturerPartNumber: null, vendor: null, name: 'Dock', description: null,
      cost: '100.00', currency: 'USD', availability: null, warehouses: [],
      raw: { blob: 'x'.repeat(200_001) },
      lastRefreshedAt: new Date().toISOString()
    };
    const res = await app().request('/distributors/td-synnex/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ product, item: { name: 'Dock', unitPrice: 125, taxable: true } })
    });
    expect(res.status).toBe(400);
    expect(tdSvc.importTdSynnexCatalogItem).not.toHaveBeenCalled();
  });
});

const ITEM_ID = '11111111-1111-1111-1111-111111111111';
const ORG_ID = '22222222-2222-2222-2222-222222222222';

describe('catalog pricing routes', () => {
  beforeEach(() => vi.clearAllMocks());

  it('PUT /:id/pricing/:orgId sets an override', async () => {
    (svc.setOrgPriceOverride as any).mockResolvedValue({ id: 'pr1', orgId: ORG_ID, unitPrice: '99.00' });
    const res = await app().request(`/${ITEM_ID}/pricing/${ORG_ID}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unitPrice: 99 })
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.unitPrice).toBe('99.00');
    expect(svc.setOrgPriceOverride).toHaveBeenCalledWith(ITEM_ID, ORG_ID, { unitPrice: 99 }, expect.anything());
  });

  it('PUT /:id/pricing/:orgId rejects a non-UUID id param (400, no service call)', async () => {
    const res = await app().request(`/not-a-uuid/pricing/${ORG_ID}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unitPrice: 99 })
    });
    expect(res.status).toBe(400);
    expect(svc.setOrgPriceOverride).not.toHaveBeenCalled();
  });

  it('PUT /:id/pricing/:orgId rejects a negative unitPrice body (400, no service call)', async () => {
    const res = await app().request(`/${ITEM_ID}/pricing/${ORG_ID}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unitPrice: -5 })
    });
    expect(res.status).toBe(400);
    expect(svc.setOrgPriceOverride).not.toHaveBeenCalled();
  });

  it('maps an ORG_DENIED CatalogServiceError to 403 through handleServiceError', async () => {
    (svc.setOrgPriceOverride as any).mockRejectedValue(
      new (svc as any).CatalogServiceError('Organization not accessible', 403, 'ORG_DENIED')
    );
    const res = await app().request(`/${ITEM_ID}/pricing/${ORG_ID}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unitPrice: 99 })
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe('ORG_DENIED');
  });

  it('DELETE /:id/pricing/:orgId removes an override', async () => {
    (svc.removeOrgPriceOverride as any).mockResolvedValue({ ok: true });
    const res = await app().request(`/${ITEM_ID}/pricing/${ORG_ID}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.ok).toBe(true);
    expect(svc.removeOrgPriceOverride).toHaveBeenCalledWith(ITEM_ID, ORG_ID, expect.anything());
  });

  it('DELETE /:id/pricing/:orgId rejects a non-UUID orgId param (400)', async () => {
    const res = await app().request(`/${ITEM_ID}/pricing/not-a-uuid`, { method: 'DELETE' });
    expect(res.status).toBe(400);
    expect(svc.removeOrgPriceOverride).not.toHaveBeenCalled();
  });

  it('PUT /:id/prices/:currencyCode sets an item price with normalized currency', async () => {
    (svc.setItemPrice as any).mockResolvedValue({ itemId: ITEM_ID, currencyCode: 'EUR', unitPrice: '10.00' });
    const res = await app().request(`/${ITEM_ID}/prices/eur`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unitPrice: 10 }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: { itemId: ITEM_ID, currencyCode: 'EUR', unitPrice: '10.00' },
    });
    expect(svc.setItemPrice).toHaveBeenCalledWith(
      ITEM_ID,
      'EUR',
      { unitPrice: 10 },
      expect.anything(),
    );
  });

  it('PUT /:id/prices/:currencyCode rejects an unsupported currency', async () => {
    const res = await app().request(`/${ITEM_ID}/prices/zzz`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unitPrice: 10 }),
    });
    expect(res.status).toBe(400);
    expect(svc.setItemPrice).not.toHaveBeenCalled();
  });

  it('DELETE /:id/prices/:currencyCode removes an item price', async () => {
    (svc.removeItemPrice as any).mockResolvedValue(undefined);
    const res = await app().request(`/${ITEM_ID}/prices/eur`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { ok: true } });
    expect(svc.removeItemPrice).toHaveBeenCalledWith(ITEM_ID, 'EUR', expect.anything());
  });

  it('GET /:id/prices lists item prices', async () => {
    const rows = [{ itemId: ITEM_ID, currencyCode: 'USD', unitPrice: '12.00' }];
    (svc.listItemPrices as any).mockResolvedValue(rows);
    const res = await app().request(`/${ITEM_ID}/prices`, { method: 'GET' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: rows });
    expect(svc.listItemPrices).toHaveBeenCalledWith(ITEM_ID, expect.anything());
  });

  // Post-merge review #6: the contract editor gates Add / previews the price on
  // the SERVER's resolution (org override → price book), never on item.prices.
  it('GET /:id/resolve returns the resolver result for an org + normalized currency', async () => {
    const resolved = { unitPrice: '37.00', currencyCode: 'EUR', costBasis: null, costCurrency: 'USD', marginAvailable: false, taxable: true, taxCategory: null, source: 'org_override' };
    (svc.resolvePrice as any).mockResolvedValue(resolved);
    const res = await app().request(`/${ITEM_ID}/resolve?currencyCode=eur&orgId=${ORG_ID}`, { method: 'GET' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: resolved });
    expect(svc.resolvePrice).toHaveBeenCalledWith(ITEM_ID, 'EUR', ORG_ID, expect.anything());
  });

  it('GET /:id/resolve without orgId resolves the base price book', async () => {
    (svc.resolvePrice as any).mockResolvedValue({ unitPrice: '42.00', source: 'price_book' });
    const res = await app().request(`/${ITEM_ID}/resolve?currencyCode=EUR`, { method: 'GET' });
    expect(res.status).toBe(200);
    expect(svc.resolvePrice).toHaveBeenCalledWith(ITEM_ID, 'EUR', null, expect.anything());
  });

  it('GET /:id/resolve maps a price-book gap to the typed 409', async () => {
    (svc.resolvePrice as any).mockRejectedValue(new (svc as any).CatalogServiceError('No price', 409, 'NO_PRICE_FOR_CURRENCY'));
    const res = await app().request(`/${ITEM_ID}/resolve?currencyCode=EUR&orgId=${ORG_ID}`, { method: 'GET' });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('NO_PRICE_FOR_CURRENCY');
  });

  it('GET /:id/resolve requires a supported currencyCode and a UUID orgId (400, no service call)', async () => {
    expect((await app().request(`/${ITEM_ID}/resolve`, { method: 'GET' })).status).toBe(400);
    expect((await app().request(`/${ITEM_ID}/resolve?currencyCode=zzz`, { method: 'GET' })).status).toBe(400);
    expect((await app().request(`/${ITEM_ID}/resolve?currencyCode=EUR&orgId=nope`, { method: 'GET' })).status).toBe(400);
    expect(svc.resolvePrice).not.toHaveBeenCalled();
  });
});

describe('catalog bundle routes', () => {
  beforeEach(() => vi.clearAllMocks());

  it('PUT /:id/components sets bundle components', async () => {
    (svc.setBundleComponents as any).mockResolvedValue({ item: { id: ITEM_ID }, components: [], overrides: [] });
    const components = [{ componentItemId: ORG_ID, quantity: 2 }];
    const res = await app().request(`/${ITEM_ID}/components`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ components })
    });
    expect(res.status).toBe(200);
    // route passes through `.components`, not the whole body
    expect(svc.setBundleComponents).toHaveBeenCalledWith(
      ITEM_ID,
      [{ componentItemId: ORG_ID, quantity: 2, showOnInvoice: false }],
      expect.anything(),
      undefined
    );
  });

  it('PUT /:id/components forwards allocationCurrency and 400s when an allocation has no currency (#3775 review #7)', async () => {
    (svc.setBundleComponents as any).mockResolvedValue({ item: { id: ITEM_ID }, components: [], overrides: [] });
    const components = [{ componentItemId: ORG_ID, quantity: 2, revenueAllocation: 10 }];
    const missing = await app().request(`/${ITEM_ID}/components`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ components })
    });
    expect(missing.status).toBe(400);
    expect(svc.setBundleComponents).not.toHaveBeenCalled();

    const res = await app().request(`/${ITEM_ID}/components`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ components, allocationCurrency: 'eur' })
    });
    expect(res.status).toBe(200);
    expect(svc.setBundleComponents).toHaveBeenCalledWith(
      ITEM_ID,
      [{ componentItemId: ORG_ID, quantity: 2, showOnInvoice: false, revenueAllocation: 10 }],
      expect.anything(),
      'EUR'
    );
  });

  it('PUT /:id/components rejects a component with a non-UUID componentItemId (400)', async () => {
    const res = await app().request(`/${ITEM_ID}/components`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ components: [{ componentItemId: 'nope', quantity: 1 }] })
    });
    expect(res.status).toBe(400);
    expect(svc.setBundleComponents).not.toHaveBeenCalled();
  });

  it('maps a NOT_A_BUNDLE CatalogServiceError to 400 on PUT /:id/components', async () => {
    (svc.setBundleComponents as any).mockRejectedValue(
      new (svc as any).CatalogServiceError('Item is not a bundle', 400, 'NOT_A_BUNDLE')
    );
    const res = await app().request(`/${ITEM_ID}/components`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ components: [] })
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('NOT_A_BUNDLE');
  });

  it('GET /:id/economics returns the economics payload', async () => {
    dbSelectResults.push([{ currencyCode: 'USD' }]);
    (svc.computeBundleEconomics as any).mockResolvedValue({ headlinePrice: '100.00', totalCost: '75.00', margin: '25.00' });
    const res = await app().request(`/${ITEM_ID}/economics`, { method: 'GET' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.margin).toBe('25.00');
    expect(svc.computeBundleEconomics).toHaveBeenCalledWith(ITEM_ID, 'USD', null, expect.anything());
  });

  it('GET /:id/economics forwards a valid orgId query param', async () => {
    dbSelectResults.push([{ currencyCode: 'CAD' }]);
    (svc.computeBundleEconomics as any).mockResolvedValue({ headlinePrice: '100.00' });
    const res = await app().request(`/${ITEM_ID}/economics?orgId=${ORG_ID}`, { method: 'GET' });
    expect(res.status).toBe(200);
    expect(svc.computeBundleEconomics).toHaveBeenCalledWith(ITEM_ID, 'CAD', ORG_ID, expect.anything());
  });

  it('GET /:id/economics uses an explicit normalized currencyCode', async () => {
    (svc.computeBundleEconomics as any).mockResolvedValue({ headlinePrice: '100.00' });
    const res = await app().request(`/${ITEM_ID}/economics?currencyCode=eur&orgId=${ORG_ID}`, { method: 'GET' });
    expect(res.status).toBe(200);
    expect(svc.computeBundleEconomics).toHaveBeenCalledWith(ITEM_ID, 'EUR', ORG_ID, expect.anything());
  });

  it('GET /:id/economics returns 404 when the default currency owner is missing', async () => {
    dbSelectResults.push([]);
    const res = await app().request(`/${ITEM_ID}/economics`, { method: 'GET' });
    expect(res.status).toBe(404);
    expect(svc.computeBundleEconomics).not.toHaveBeenCalled();
  });

  it('GET /:id/economics rejects a non-UUID orgId query param (400)', async () => {
    const res = await app().request(`/${ITEM_ID}/economics?orgId=not-a-uuid`, { method: 'GET' });
    expect(res.status).toBe(400);
    expect(svc.computeBundleEconomics).not.toHaveBeenCalled();
  });
});

describe('catalog EC Express distributor routes', () => {
  beforeEach(() => vi.clearAllMocks());

  it('GET /distributors/td-synnex-ec/status returns masked status', async () => {
    (ecSvc.getEcExpressStatus as any).mockResolvedValue({ configured: true, enabled: true });
    const res = await app().request('/distributors/td-synnex-ec/status', { method: 'GET' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.configured).toBe(true);
    expect(ecSvc.getEcExpressStatus).toHaveBeenCalledOnce();
  });

  it('POST /distributors/td-synnex-ec/test returns 200 with the masked status', async () => {
    (ecSvc.testEcExpressConnection as any).mockResolvedValue({
      configured: true,
      enabled: true,
      region: 'US',
      credentials: { email: '********', password: '********', customerNo: '********' },
      lastTestStatus: 'success',
      lastTestAt: new Date().toISOString(),
      lastTestError: null,
    });
    const res = await app().request('/distributors/td-synnex-ec/test', { method: 'POST' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.lastTestStatus).toBe('success');
    expect(ecSvc.testEcExpressConnection).toHaveBeenCalledOnce();
  });

  it('PUT /distributors/td-synnex-ec/config rejects an invalid region enum value with 400', async () => {
    const res = await app().request('/distributors/td-synnex-ec/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ region: 'XX', enabled: true })
    });
    expect(res.status).toBe(400);
    expect(ecSvc.saveEcExpressConfig).not.toHaveBeenCalled();
  });

  it('GET /distributors/td-synnex-ec/lookup surfaces EC_AUTH_FAILED as 422', async () => {
    (ecSvc.lookupEcExpressProducts as any).mockRejectedValue(
      new (ecSvc as any).TdSynnexEcExpressError('TD SYNNEX authentication failed', 'EC_AUTH_FAILED')
    );
    const res = await app().request('/distributors/td-synnex-ec/lookup?q=8938995', { method: 'GET' });
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.code).toBe('EC_AUTH_FAILED');
  });

  const validEcProduct = {
    source: 'td_synnex_ec_express',
    synnexSku: '8938995',
    mfgPartNo: 'DOCK-1',
    manufacturer: 'HPE Aruba',
    status: 'ACTIVE',
    name: 'TD Dock',
    description: 'A dock',
    currency: 'USD',
    cost: 100.0,
    msrp: 125.0,
    discount: null,
    totalQty: 5,
    weight: 1.2,
    parcelShippable: 'Y',
    warehouses: [],
    raw: {},
  };

  it('POST /distributors/td-synnex-ec/import creates a catalog item from EC product', async () => {
    (ecSvc.importEcExpressCatalogItem as any).mockResolvedValue({ id: 'catalog-ec-1', name: 'TD Dock' });
    const product = validEcProduct;
    const res = await app().request('/distributors/td-synnex-ec/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        product,
        item: { name: 'TD Dock', sku: '8938995', unitPrice: 125.00, costBasis: 100.00, taxable: true }
      })
    });
    expect(res.status).toBe(200);
    expect(ecSvc.importEcExpressCatalogItem).toHaveBeenCalledOnce();
    const body = await res.json();
    expect(body.data.id).toBe('catalog-ec-1');
  });

  it('POST /distributors/td-synnex-ec/import preserves manufacturer through ecProductSchema (not stripped as an unknown key)', async () => {
    (ecSvc.importEcExpressCatalogItem as any).mockResolvedValue({ id: 'catalog-ec-2', name: 'TD Dock' });
    const res = await app().request('/distributors/td-synnex-ec/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        product: validEcProduct,
        item: { name: 'TD Dock', sku: '8938995', unitPrice: 125.00, costBasis: 100.00, taxable: true }
      })
    });
    expect(res.status).toBe(200);
    const call = (ecSvc.importEcExpressCatalogItem as any).mock.calls.at(-1)![0];
    expect(call.product.manufacturer).toBe('HPE Aruba');
  });

  it('POST /distributors/td-synnex-ec/import rejects manufacturer longer than 255 chars with 400', async () => {
    const res = await app().request('/distributors/td-synnex-ec/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        product: { ...validEcProduct, manufacturer: 'x'.repeat(256) },
        item: { name: 'TD Dock', sku: '8938995', unitPrice: 125.00, costBasis: 100.00, taxable: true }
      })
    });
    expect(res.status).toBe(400);
    expect(ecSvc.importEcExpressCatalogItem).not.toHaveBeenCalled();
  });

  it('POST /distributors/td-synnex-ec/import rejects invalid item (missing name) with 400', async () => {
    const res = await app().request('/distributors/td-synnex-ec/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        product: { synnexSKU: '8938995' },
        item: { unitPrice: 125.00 }
      })
    });
    expect(res.status).toBe(400);
    expect(ecSvc.importEcExpressCatalogItem).not.toHaveBeenCalled();
  });

  it('maps EC_DUPLICATE_SKU CatalogServiceError from import to 409', async () => {
    (ecSvc.importEcExpressCatalogItem as any).mockRejectedValue(
      new (svc as any).CatalogServiceError('An item with this SKU already exists', 409, 'DUPLICATE_SKU')
    );
    const product = validEcProduct;
    const res = await app().request('/distributors/td-synnex-ec/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        product,
        item: { name: 'TD Dock', sku: '8938995', unitPrice: 125.00, taxable: true }
      })
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe('DUPLICATE_SKU');
  });
});
