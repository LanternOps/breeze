import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    delete: vi.fn(),
    update: vi.fn(),
    transaction: vi.fn(),
  },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(),
  createPax8ClientForIntegration: vi.fn(),
  getProductDependencies: vi.fn(),
  contextDepth: 0,
  contextExits: 0,
}));

vi.mock('../db', () => ({
  db: mocks.db,
  runOutsideDbContext: mocks.runOutsideDbContext,
  withDbAccessContext: mocks.withDbAccessContext,
}));

vi.mock('../db/schema', () => new Proxy({
  pax8Orders: {
    id: 'pax8_orders.id',
    integrationId: 'pax8_orders.integration_id',
    partnerId: 'pax8_orders.partner_id',
    orgId: 'pax8_orders.org_id',
    status: 'pax8_orders.status',
    source: 'pax8_orders.source',
    updatedAt: 'pax8_orders.updated_at',
  },
  pax8OrderLines: {
    id: 'pax8_order_lines.id',
    orderId: 'pax8_order_lines.order_id',
    partnerId: 'pax8_order_lines.partner_id',
    orgId: 'pax8_order_lines.org_id',
    action: 'pax8_order_lines.action',
    sortOrder: 'pax8_order_lines.sort_order',
    authorizedBaselineQuantity: 'pax8_order_lines.authorized_baseline_quantity',
  },
  pax8CompanyMappings: {
    partnerId: 'pax8_company_mappings.partner_id',
    orgId: 'pax8_company_mappings.org_id',
    ignored: 'pax8_company_mappings.ignored',
  },
  pax8SubscriptionSnapshots: {
    id: 'pax8_subscription_snapshots.id',
    integrationId: 'pax8_subscription_snapshots.integration_id',
    partnerId: 'pax8_subscription_snapshots.partner_id',
    orgId: 'pax8_subscription_snapshots.org_id',
    pax8SubscriptionId: 'pax8_subscription_snapshots.pax8_subscription_id',
    productId: 'pax8_subscription_snapshots.product_id',
  },
  pax8ContractLineLinks: {
    integrationId: 'pax8_contract_line_links.integration_id',
    partnerId: 'pax8_contract_line_links.partner_id',
    orgId: 'pax8_contract_line_links.org_id',
    subscriptionSnapshotId: 'pax8_contract_line_links.subscription_snapshot_id',
    contractLineId: 'pax8_contract_line_links.contract_line_id',
  },
  contractLines: {
    id: 'contract_lines.id',
    orgId: 'contract_lines.org_id',
    lineType: 'contract_lines.line_type',
    manualQuantity: 'contract_lines.manual_quantity',
  },
  pax8Integrations: {
    id: 'pax8_integrations.id',
    partnerId: 'pax8_integrations.partner_id',
    isActive: 'pax8_integrations.is_active',
  },
  pax8ProductMappings: {
    integrationId: 'pax8_product_mappings.integration_id',
    partnerId: 'pax8_product_mappings.partner_id',
    pax8ProductId: 'pax8_product_mappings.pax8_product_id',
    catalogItemId: 'pax8_product_mappings.catalog_item_id',
    productName: 'pax8_product_mappings.product_name',
    vendorSkuId: 'pax8_product_mappings.vendor_sku_id',
    metadata: 'pax8_product_mappings.metadata',
  },
  catalogItems: {
    id: 'catalog_items.id',
    partnerId: 'catalog_items.partner_id',
    name: 'catalog_items.name',
    sku: 'catalog_items.sku',
    description: 'catalog_items.description',
    billingFrequency: 'catalog_items.billing_frequency',
    commitmentTermMonths: 'catalog_items.commitment_term_months',
    isActive: 'catalog_items.is_active',
  },
}, {
  get(target, prop) {
    if (prop in target) return target[prop as keyof typeof target];
    return {};
  },
  // Vitest checks named exports with `in` before resolving them.
  has() {
    return true;
  },
}));

vi.mock('./pax8SyncService', () => ({
  createPax8ClientForIntegration: mocks.createPax8ClientForIntegration,
}));

import {
  addOrderLine,
  buildDedupeKey,
  getOrderWithLines,
  getOrCreateDraftOrder,
  listPax8Products,
  listPax8Orders,
  listPax8OrdersPage,
  listPax8ProductsPage,
  removeOrderLine,
  updateOrderLine,
  validateDirectOrderLinesForSubmit,
} from './pax8OrderService';

const baseOrder = {
  id: 'ord-1',
  integrationId: 'i1',
  partnerId: 'p1',
  orgId: 'o1',
  pax8CompanyId: 'co-1',
  status: 'draft',
};

const baseSnapshot = {
  id: 'snap-1',
  integrationId: 'i1',
  partnerId: 'p1',
  orgId: 'o1',
  pax8SubscriptionId: 'sub-1',
  productId: 'prod-1',
  quantity: '10.00',
};

function queryChain(rows: unknown[]) {
  const chain: Record<string, unknown> = {};
  chain.from = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.innerJoin = vi.fn(() => chain);
  chain.leftJoin = vi.fn(() => chain);
  chain.for = vi.fn(() => chain);
  chain.orderBy = vi.fn(() => chain);
  chain.limit = vi.fn(async () => rows);
  chain.then = (resolve: (value: unknown[]) => unknown, reject: (error: unknown) => unknown) =>
    Promise.resolve(rows).then(resolve, reject);
  return chain;
}

describe('listPax8Orders', () => {
  it('lists a bounded org history with stable ordering and partner/org predicates', async () => {
    const chain = selectRowsOnce([{ ...baseOrder }]);

    await expect(listPax8Orders({ partnerId: 'p1', orgId: 'o1' })).resolves.toHaveLength(1);

    expect(chain.where).toHaveBeenCalledWith(expect.objectContaining({
      queryChunks: expect.any(Array),
    }));
    expect(chain.orderBy).toHaveBeenCalledTimes(1);
    expect(containsValue(vi.mocked(chain.orderBy as any).mock.calls[0], 'pax8_orders.updated_at')).toBe(true);
    expect(containsValue(vi.mocked(chain.orderBy as any).mock.calls[0], 'pax8_orders.id')).toBe(true);
    expect(chain.limit).toHaveBeenCalledWith(100);
    expect(containsValue(vi.mocked(chain.where as any).mock.calls[0]?.[0], 'p1')).toBe(true);
    expect(containsValue(vi.mocked(chain.where as any).mock.calls[0]?.[0], 'o1')).toBe(true);
  });

  it('limits the partner-wide view to nonterminal actionable orders', async () => {
    const chain = selectRowsOnce([{ ...baseOrder }]);

    await listPax8Orders({ partnerId: 'p1', accessibleOrgIds: ['o1'] });

    const where = vi.mocked(chain.where as any).mock.calls[0]?.[0];
    expect(containsValue(where, 'completed')).toBe(true);
    expect(containsValue(where, 'cancelled')).toBe(true);
    expect(containsValue(where, 'o1')).toBe(true);
  });

  it('fails closed for a partner member with no accessible organizations', async () => {
    const chain = selectRowsOnce([]);

    await listPax8Orders({ partnerId: 'p1', accessibleOrgIds: [] });

    expect(containsValue(vi.mocked(chain.where as any).mock.calls[0]?.[0], false)).toBe(true);
  });
});

function containsValue(value: unknown, expected: unknown, seen = new WeakSet<object>()): boolean {
  if (value === expected) return true;
  if (!value || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  return Object.values(value).some((nested) => containsValue(nested, expected, seen));
}

function queryChainByPredicate(rowsWithoutDirectFilter: unknown[], rowsWithDirectFilter: unknown[]) {
  let rows = rowsWithoutDirectFilter;
  const chain: Record<string, unknown> = {};
  chain.from = vi.fn(() => chain);
  chain.where = vi.fn((condition: unknown) => {
    rows = containsValue(condition, 'direct') ? rowsWithDirectFilter : rowsWithoutDirectFilter;
    return chain;
  });
  chain.limit = vi.fn(async () => rows);
  chain.then = (resolve: (value: unknown[]) => unknown, reject: (error: unknown) => unknown) =>
    Promise.resolve(rows).then(resolve, reject);
  return chain;
}

function selectRowsOnce(rows: unknown[]) {
  const chain = queryChain(rows);
  mocks.db.select.mockReturnValueOnce(chain);
  return chain;
}

function mockCompanyMappingLookup(mapping: Record<string, unknown> | null) {
  return selectRowsOnce(mapping ? [{
    orgId: 'o1',
    status: 'Active',
    metadata: {
      contacts: [{ types: [
        { type: 'Admin', primary: true },
        { type: 'Billing', primary: true },
        { type: 'Technical', primary: true },
      ] }],
    },
    ...mapping,
  }] : []);
}

function mockOrder(overrides: Record<string, unknown> = {}) {
  return selectRowsOnce([{ ...baseOrder, ...overrides }]);
}

function mockSubscriptionSnapshot(overrides: Record<string, unknown> = {}) {
  selectRowsOnce([{ ...baseSnapshot, ...overrides }]);
  selectRowsOnce([{ contractLineId: 'contract-line-1', manualQuantity: '10.00' }]);
}

function mockDependencies(dependencies: Record<string, unknown>) {
  mocks.getProductDependencies.mockResolvedValueOnce(dependencies);
  mocks.createPax8ClientForIntegration.mockResolvedValueOnce({
    integration: { id: 'i1', partnerId: 'p1' },
    client: { getProductDependencies: mocks.getProductDependencies },
  });
}

function insertReturningOnce(rows: unknown[]) {
  const returning = vi.fn(async () => rows);
  const values = vi.fn(() => ({ returning }));
  mocks.db.insert.mockReturnValueOnce({ values });
  return { values, returning };
}

function insertRejectingOnce(error: unknown) {
  const returning = vi.fn(async () => { throw error; });
  const values = vi.fn(() => ({ returning }));
  mocks.db.insert.mockReturnValueOnce({ values });
}

function deleteReturningOnce(rows: unknown[]) {
  const returning = vi.fn(async () => rows);
  const where = vi.fn(() => ({ returning }));
  mocks.db.delete.mockReturnValueOnce({ where });
  return { where, returning };
}

beforeEach(() => {
  vi.useRealTimers();
  mocks.db.select.mockReset();
  mocks.db.insert.mockReset();
  mocks.db.delete.mockReset();
  mocks.db.update.mockReset();
  mocks.db.transaction.mockReset();
  mocks.runOutsideDbContext.mockReset();
  mocks.withDbAccessContext.mockReset();
  mocks.createPax8ClientForIntegration.mockReset();
  mocks.getProductDependencies.mockReset();
  mocks.contextDepth = 0;
  mocks.contextExits = 0;
  mocks.runOutsideDbContext.mockImplementation((fn: () => unknown) => fn());
  mocks.withDbAccessContext.mockImplementation(async (_context: unknown, fn: () => unknown) => {
    mocks.contextDepth += 1;
    try {
      return await fn();
    } finally {
      mocks.contextDepth -= 1;
      mocks.contextExits += 1;
    }
  });
  mocks.db.transaction.mockImplementation((fn: (tx: { insert: typeof mocks.db.insert }) => unknown) =>
    fn({ insert: mocks.db.insert, select: mocks.db.select } as never));
});

describe('listPax8Products', () => {
  it('lists a bounded stable set from the active partner integration and active catalog', async () => {
    const rows = [{ pax8ProductId: 'prod-1', catalogItemId: 'cat-1', catalogName: 'M365' }];
    const chain = queryChain(rows);
    chain.innerJoin = vi.fn(() => chain);
    mocks.db.select.mockReturnValueOnce(chain);

    await expect(listPax8Products({ partnerId: 'p1' })).resolves.toEqual(rows);

    expect(chain.innerJoin).toHaveBeenCalledTimes(2);
    expect(chain.orderBy).toHaveBeenCalled();
    expect(chain.limit).toHaveBeenCalledWith(200);
    const where = vi.mocked(chain.where as any).mock.calls[0]?.[0];
    expect(containsValue(where, 'p1')).toBe(true);
    expect(containsValue(where, true)).toBe(true);
  });
});

/** A page read: the rows first, then the count. */
function pageReads(rows: unknown[], total: number) {
  const chains = [rows, [{ total }]].map((answer) => {
    const chain: Record<string, any> = {};
    for (const step of ['from', 'innerJoin', 'leftJoin', 'where', 'orderBy', 'limit', 'offset']) chain[step] = vi.fn(() => chain);
    chain.then = (resolve: (value: unknown[]) => unknown, reject: (error: unknown) => unknown) =>
      Promise.resolve(answer).then(resolve, reject);
    mocks.db.select.mockReturnValueOnce(chain);
    return chain;
  });
  return { rows: chains[0]!, count: chains[1]! };
}

describe('listPax8OrdersPage', () => {
  it('reads one page by time and id, and counts with the same conditions', async () => {
    const reads = pageReads([{ ...baseOrder }], 241);

    await expect(listPax8OrdersPage({ partnerId: 'p1', orgId: 'o1', page: 3, limit: 50 }))
      .resolves.toEqual({ rows: [{ ...baseOrder }], total: 241 });

    expect(reads.rows.limit).toHaveBeenCalledWith(50);
    expect(reads.rows.offset).toHaveBeenCalledWith(100);
    expect(containsValue(reads.rows.orderBy.mock.calls[0], 'pax8_orders.updated_at')).toBe(true);
    expect(containsValue(reads.rows.orderBy.mock.calls[0], 'pax8_orders.id')).toBe(true);
    expect(containsValue(reads.count.where.mock.calls[0][0], 'o1')).toBe(true);
    expect(reads.count.where.mock.calls[0][0]).toEqual(reads.rows.where.mock.calls[0][0]);
  });

  it('keeps rows and count to the organizations of the caller', async () => {
    const some = pageReads([], 0);
    await listPax8OrdersPage({ partnerId: 'p1', accessibleOrgIds: ['o1'], page: 1, limit: 10 });
    const none = pageReads([], 0);
    await listPax8OrdersPage({ partnerId: 'p1', accessibleOrgIds: [], page: 1, limit: 10 });

    for (const read of [some.rows, some.count]) expect(containsValue(read.where.mock.calls[0][0], 'o1')).toBe(true);
    for (const read of [none.rows, none.count]) expect(containsValue(read.where.mock.calls[0][0], false)).toBe(true);
  });
});

describe('listPax8ProductsPage', () => {
  it('searches name, product name and SKU with the wildcards escaped, and counts the same', async () => {
    const reads = pageReads([{ pax8ProductId: 'prod-1' }], 7);

    await expect(listPax8ProductsPage({ partnerId: 'p1', search: '50%_a', page: 2, limit: 5 }))
      .resolves.toEqual({ rows: [{ pax8ProductId: 'prod-1' }], total: 7 });

    const where = reads.rows.where.mock.calls[0][0];
    expect(containsValue(where, '%50\\%\\_a%')).toBe(true);
    for (const column of ['catalog_items.name', 'pax8_product_mappings.product_name', 'catalog_items.sku', 'pax8_product_mappings.vendor_sku_id']) {
      expect(containsValue(where, column), column).toBe(true);
    }
    expect(reads.count.where.mock.calls[0][0]).toEqual(where);
    expect(reads.count.innerJoin).toHaveBeenCalledTimes(2);
    expect(reads.rows.limit).toHaveBeenCalledWith(5);
    expect(reads.rows.offset).toHaveBeenCalledWith(5);
  });

  it('reads the named products only', async () => {
    const reads = pageReads([], 0);
    await listPax8ProductsPage({ partnerId: 'p1', productIds: ['prod-9'], page: 1, limit: 100 });
    expect(containsValue(reads.rows.where.mock.calls[0][0], 'prod-9')).toBe(true);
  });
});

describe('getOrCreateDraftOrder', () => {
  it('throws 409 when the org has no Pax8 company mapping', async () => {
    mockCompanyMappingLookup(null);

    await expect(getOrCreateDraftOrder({ partnerId: 'p1', orgId: 'o1', actorUserId: 'u1' }))
      .rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining('not mapped to a Pax8 company'),
      });
  });

  it.each([
    ['contact evidence is absent', { metadata: null }],
    ['the company is inactive', { status: 'Inactive' }],
    ['the primary admin contact is missing', { metadata: { contacts: [{ types: [
      { type: 'Billing', primary: true }, { type: 'Technical', primary: true },
    ] }] } }],
    ['the primary billing contact is missing', { metadata: { contacts: [{ types: [
      { type: 'Admin', primary: true }, { type: 'Technical', primary: true },
    ] }] } }],
    ['the primary technical contact is missing', { metadata: { contacts: [{ types: [
      { type: 'Admin', primary: true }, { type: 'Billing', primary: true },
    ] }] } }],
  ])('fails closed before creating a draft when %s', async (_name, mapping) => {
    mockCompanyMappingLookup({ pax8CompanyId: 'co-1', integrationId: 'i1', ...mapping });
    selectRowsOnce([]);
    insertReturningOnce([{ ...baseOrder, id: 'should-not-create' }]);

    await expect(getOrCreateDraftOrder({ partnerId: 'p1', orgId: 'o1', actorUserId: 'u1' }))
      .rejects.toMatchObject({ status: 422, message: expect.stringContaining('ready') });
    expect(mocks.db.insert).not.toHaveBeenCalled();
  });

  it('reuses the existing open draft rather than creating a second one', async () => {
    mockCompanyMappingLookup({ pax8CompanyId: 'co-1', integrationId: 'i1' });
    selectRowsOnce([{ ...baseOrder, id: 'ord-existing' }]);

    const order = await getOrCreateDraftOrder({ partnerId: 'p1', orgId: 'o1', actorUserId: 'u1' });

    expect(order.id).toBe('ord-existing');
    expect(mocks.db.insert).not.toHaveBeenCalled();
  });

  it('does not reuse an awaiting-details quote order as the direct draft', async () => {
    mockCompanyMappingLookup({ pax8CompanyId: 'co-1', integrationId: 'i1' });
    mocks.db.select.mockReturnValueOnce(queryChainByPredicate(
      [{ ...baseOrder, id: 'quote-order', source: 'quote', status: 'awaiting_details' }],
      [],
    ));
    mockCompanyMappingLookup({ pax8CompanyId: 'co-1', integrationId: 'i1' });
    insertReturningOnce([{ ...baseOrder, id: 'direct-order', source: 'direct' }]);

    const order = await getOrCreateDraftOrder({ partnerId: 'p1', orgId: 'o1', actorUserId: 'u1' });

    expect(order.id).toBe('direct-order');
  });

  it('returns the winning direct draft when its insert loses the unique-index race', async () => {
    mockCompanyMappingLookup({ pax8CompanyId: 'co-1', integrationId: 'i1' });
    selectRowsOnce([]);
    mockCompanyMappingLookup({ pax8CompanyId: 'co-1', integrationId: 'i1' });
    insertRejectingOnce({ cause: { code: '23505', constraint_name: 'pax8_orders_one_mutable_direct_per_org_uq' } });
    selectRowsOnce([{ ...baseOrder, id: 'winning-order', source: 'direct' }]);

    const order = await getOrCreateDraftOrder({ partnerId: 'p1', orgId: 'o1', actorUserId: 'u1' });

    expect(order.id).toBe('winning-order');
  });

  it('creates a direct draft with a stable per-order dedupe key', async () => {
    mockCompanyMappingLookup({ pax8CompanyId: 'co-1', integrationId: 'i1' });
    selectRowsOnce([]);
    mockCompanyMappingLookup({ pax8CompanyId: 'co-1', integrationId: 'i1' });
    const insert = insertReturningOnce([{ ...baseOrder, id: 'created-order' }]);

    await getOrCreateDraftOrder({ partnerId: 'p1', orgId: 'o1', actorUserId: 'u1' });

    expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({
      integrationId: 'i1',
      partnerId: 'p1',
      orgId: 'o1',
      pax8CompanyId: 'co-1',
      status: 'draft',
      source: 'direct',
      createdBy: 'u1',
      dedupeKey: expect.stringMatching(/^order:[0-9a-f-]{36}$/),
    }));
  });

  it('rechecks company readiness under a share lock in the draft insert transaction', async () => {
    mockCompanyMappingLookup({ pax8CompanyId: 'co-1', integrationId: 'i1' });
    selectRowsOnce([]);
    const finalMapping = mockCompanyMappingLookup({
      pax8CompanyId: 'co-1', integrationId: 'i1', status: 'Inactive',
    });
    insertReturningOnce([{ ...baseOrder, id: 'should-not-create' }]);

    await expect(getOrCreateDraftOrder({ partnerId: 'p1', orgId: 'o1', actorUserId: 'u1' }))
      .rejects.toMatchObject({ status: 422, message: expect.stringContaining('ready') });

    expect(finalMapping.for).toHaveBeenCalledWith('share');
    expect(mocks.db.insert).not.toHaveBeenCalled();
  });
});

describe('addOrderLine', () => {
  it('rejects public line additions to quote-staged orders even while mutable', async () => {
    mockOrder({ source: 'quote', status: 'awaiting_details' });

    await expect(addOrderLine({
      partnerId: 'p1', orderId: 'ord-1', action: 'new_subscription',
      pax8ProductId: 'prod-1', catalogItemId: 'catalog-1', billingTerm: 'Monthly', quantity: '1.00',
    })).rejects.toMatchObject({ status: 409, message: expect.stringContaining('quote') });

    expect(mocks.db.insert).not.toHaveBeenCalled();
  });

  it('rejects a future cancellation date at authoring time', async () => {
    vi.setSystemTime(new Date('2026-07-14T23:59:59Z'));
    mockOrder();

    await expect(addOrderLine({
      partnerId: 'p1', orderId: 'ord-1', action: 'cancel',
      targetSubscriptionId: 'sub-1', cancelDate: '2026-07-15',
    })).rejects.toMatchObject({ status: 422, message: expect.stringContaining('future') });

    expect(mocks.createPax8ClientForIntegration).not.toHaveBeenCalled();
  });

  it('rejects a normalized-but-invalid UTC cancellation date', async () => {
    mockOrder();

    await expect(addOrderLine({
      partnerId: 'p1', orderId: 'ord-1', action: 'cancel',
      targetSubscriptionId: 'sub-1', cancelDate: '2026-02-30',
    })).rejects.toMatchObject({ status: 422, message: expect.stringContaining('valid UTC') });

    expect(mocks.createPax8ClientForIntegration).not.toHaveBeenCalled();
  });

  it('rejects caller-supplied contract linkage for a direct new subscription', async () => {
    mockOrder();

    await expect(addOrderLine({
      partnerId: 'p1', orderId: 'ord-1', action: 'new_subscription',
      pax8ProductId: 'prod-1', catalogItemId: 'catalog-1', billingTerm: 'Monthly', quantity: '1.00',
      contractLineId: 'untrusted-line',
    })).rejects.toMatchObject({ status: 422, message: expect.stringContaining('contract line') });
  });
  it('fails closed before staging a direct line when company contact evidence is absent', async () => {
    mocks.db.select.mockImplementation((selection?: Record<string, unknown>) => {
      let rows: unknown[] = [];
      const chain: Record<string, any> = {};
      chain.from = vi.fn((table: unknown) => {
        rows = Object.prototype.hasOwnProperty.call(selection ?? {}, 'maxSortOrder')
          ? [{ maxSortOrder: null }]
          : containsValue(table, 'pax8_company_mappings.ignored')
            ? [{ orgId: 'o1', pax8CompanyId: 'co-1', integrationId: 'i1', status: 'Active', metadata: null }]
            : [{ ...baseOrder, source: 'direct' }];
        return chain;
      });
      chain.where = vi.fn(() => chain);
      chain.for = vi.fn(() => chain);
      chain.limit = vi.fn(async () => rows);
      chain.then = (resolve: (value: unknown[]) => unknown, reject: (error: unknown) => unknown) =>
        Promise.resolve(rows).then(resolve, reject);
      return chain;
    });
    insertReturningOnce([{ id: 'should-not-stage' }]);

    await expect(addOrderLine({
      partnerId: 'p1', orderId: 'ord-1', action: 'new_subscription',
      pax8ProductId: 'prod-1', billingTerm: 'Monthly', quantity: '1.00',
    })).rejects.toMatchObject({ status: 422, message: expect.stringContaining('ready') });
    expect(mocks.db.insert).not.toHaveBeenCalled();
  });

  it('rechecks direct-order readiness under a share lock in the final line transaction', async () => {
    mockOrder({ source: 'direct' });
    mockCompanyMappingLookup({ pax8CompanyId: 'co-1', integrationId: 'i1' });
    selectRowsOnce([{ pax8ProductId: 'prod-1', catalogItemId: 'catalog-1' }]);
    mockOrder({ source: 'direct' });
    const finalMapping = mockCompanyMappingLookup({
      pax8CompanyId: 'co-1', integrationId: 'i1', metadata: null,
    });
    insertReturningOnce([{ id: 'should-not-stage' }]);

    await expect(addOrderLine({
      partnerId: 'p1', orderId: 'ord-1', action: 'new_subscription',
      pax8ProductId: 'prod-1', catalogItemId: 'catalog-1', billingTerm: 'Monthly', quantity: '1.00',
    })).rejects.toMatchObject({ status: 422, message: expect.stringContaining('ready') });

    expect(finalMapping.for).toHaveBeenCalledWith('share');
    expect(mocks.db.insert).not.toHaveBeenCalled();
  });

  it('rejects a change_quantity whose commitment forbids a decrease', async () => {
    mockOrder();
    mockSubscriptionSnapshot({ quantity: '0.00', quantityKnown: false });
    mockDependencies({
      commitments: [{
        id: 'c1',
        allowForQuantityDecrease: false,
        allowForQuantityIncrease: true,
        allowForEarlyCancellation: false,
      }],
    });

    await expect(addOrderLine({
      partnerId: 'p1',
      orderId: 'ord-1',
      action: 'change_quantity',
      targetSubscriptionId: 'sub-1',
      quantity: '5.00',
    })).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('decrease'),
    });

    expect(mocks.runOutsideDbContext).toHaveBeenCalled();
  });

  it('uses the active commitment for a decrease instead of an unrelated permissive commitment', async () => {
    mockOrder();
    mockSubscriptionSnapshot({ raw: { commitmentTermId: 'blocked' } });
    mockDependencies({
      commitments: [
        { id: 'allowed', allowForQuantityDecrease: true, allowForQuantityIncrease: true, allowForEarlyCancellation: true },
        { id: 'blocked', allowForQuantityDecrease: false, allowForQuantityIncrease: true, allowForEarlyCancellation: true },
      ],
    });
    insertReturningOnce([{ id: 'wrongly-authorized-line' }]);

    await expect(addOrderLine({
      partnerId: 'p1', orderId: 'ord-1', action: 'change_quantity',
      targetSubscriptionId: 'sub-1', quantity: '5.00',
    })).rejects.toMatchObject({ status: 422, message: expect.stringContaining('decrease') });
  });

  it('rejects a change_quantity whose commitment forbids an increase', async () => {
    mockOrder();
    mockSubscriptionSnapshot({ quantity: '100.00' });
    mockDependencies({
      commitments: [{
        id: 'c1',
        allowForQuantityDecrease: true,
        allowForQuantityIncrease: false,
        allowForEarlyCancellation: false,
      }],
    });

    await expect(addOrderLine({
      partnerId: 'p1',
      orderId: 'ord-1',
      action: 'change_quantity',
      targetSubscriptionId: 'sub-1',
      quantity: '11.00',
    })).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('increase'),
    });
  });

  it('uses a nested active commitment for an increase instead of an unrelated permissive commitment', async () => {
    mockOrder();
    mockSubscriptionSnapshot({ raw: { commitment: { id: 'blocked' } } });
    mockDependencies({
      commitments: [
        { id: 'allowed', allowForQuantityDecrease: true, allowForQuantityIncrease: true, allowForEarlyCancellation: true },
        { id: 'blocked', allowForQuantityDecrease: true, allowForQuantityIncrease: false, allowForEarlyCancellation: true },
      ],
    });
    insertReturningOnce([{ id: 'wrongly-authorized-line' }]);

    await expect(addOrderLine({
      partnerId: 'p1', orderId: 'ord-1', action: 'change_quantity',
      targetSubscriptionId: 'sub-1', quantity: '11.00',
    })).rejects.toMatchObject({ status: 422, message: expect.stringContaining('increase') });
  });

  it('fails closed when multiple commitments exist but the active one is unknown', async () => {
    mockOrder();
    mockSubscriptionSnapshot({ raw: {} });
    mockDependencies({
      commitments: [
        { id: 'allowed', allowForQuantityDecrease: true, allowForQuantityIncrease: true, allowForEarlyCancellation: true },
        { id: 'blocked', allowForQuantityDecrease: false, allowForQuantityIncrease: false, allowForEarlyCancellation: false },
      ],
    });
    insertReturningOnce([{ id: 'wrongly-authorized-line' }]);

    await expect(addOrderLine({
      partnerId: 'p1', orderId: 'ord-1', action: 'change_quantity',
      targetSubscriptionId: 'sub-1', quantity: '5.00',
    })).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('active commitment'),
    });
  });

  it('fails closed when the snapshot contains conflicting active commitment ids', async () => {
    mockOrder();
    mockSubscriptionSnapshot({
      raw: {
        commitmentTermId: 'allowed',
        commitment: { id: 'blocked' },
      },
    });
    mockDependencies({
      commitments: [
        { id: 'allowed', allowForQuantityDecrease: true, allowForQuantityIncrease: true, allowForEarlyCancellation: true },
        { id: 'blocked', allowForQuantityDecrease: false, allowForQuantityIncrease: false, allowForEarlyCancellation: false },
      ],
    });
    insertReturningOnce([{ id: 'wrongly-authorized-line' }]);

    await expect(addOrderLine({
      partnerId: 'p1', orderId: 'ord-1', action: 'change_quantity',
      targetSubscriptionId: 'sub-1', quantity: '5.00',
    })).rejects.toMatchObject({ status: 422, message: expect.stringContaining('ambiguous') });

    expect(mocks.db.insert).not.toHaveBeenCalled();
  });

  it('fails closed when duplicate dependency entries match the active commitment id', async () => {
    mockOrder();
    mockSubscriptionSnapshot({ raw: { commitmentTermId: 'c1' } });
    mockDependencies({
      commitments: [
        { id: 'c1', allowForQuantityDecrease: true, allowForQuantityIncrease: true, allowForEarlyCancellation: true },
        { id: 'c1', allowForQuantityDecrease: false, allowForQuantityIncrease: false, allowForEarlyCancellation: false },
      ],
    });
    insertReturningOnce([{ id: 'wrongly-authorized-line' }]);

    await expect(addOrderLine({
      partnerId: 'p1', orderId: 'ord-1', action: 'change_quantity',
      targetSubscriptionId: 'sub-1', quantity: '5.00',
    })).rejects.toMatchObject({ status: 422, message: expect.stringContaining('ambiguous') });

    expect(mocks.db.insert).not.toHaveBeenCalled();
  });

  it('rejects a line targeting a subscription in a different org', async () => {
    mockOrder();
    mockSubscriptionSnapshot({ orgId: 'OTHER-ORG' });

    await expect(addOrderLine({
      partnerId: 'p1',
      orderId: 'ord-1',
      action: 'cancel',
      targetSubscriptionId: 'sub-1',
    })).rejects.toMatchObject({ status: 403 });

    expect(mocks.createPax8ClientForIntegration).not.toHaveBeenCalled();
  });

  it('refuses to modify an order that is not draft/awaiting_details', async () => {
    mockOrder({ status: 'submitting' });

    await expect(addOrderLine({
      partnerId: 'p1',
      orderId: 'ord-1',
      action: 'cancel',
      targetSubscriptionId: 'sub-1',
    })).rejects.toMatchObject({ status: 409 });
  });

  it('returns 404 when the partner-scoped order does not exist', async () => {
    selectRowsOnce([]);

    await expect(addOrderLine({
      partnerId: 'p1',
      orderId: 'ord-1',
      action: 'cancel',
      targetSubscriptionId: 'sub-1',
    })).rejects.toMatchObject({ status: 404 });
  });

  it('returns 404 when the target subscription does not exist', async () => {
    mockOrder();
    selectRowsOnce([]);

    await expect(addOrderLine({
      partnerId: 'p1',
      orderId: 'ord-1',
      action: 'cancel',
      targetSubscriptionId: 'sub-1',
    })).rejects.toMatchObject({ status: 404 });
  });

  it('fails closed when the exact linked manual contract line has no Breeze quantity', async () => {
    mockOrder();
    selectRowsOnce([{ ...baseSnapshot, quantity: '0.00', quantityKnown: false }]);
    selectRowsOnce([{ contractLineId: 'contract-line-1', manualQuantity: null }]);

    await expect(addOrderLine({
      partnerId: 'p1', orderId: 'ord-1', action: 'change_quantity',
      targetSubscriptionId: 'sub-1', quantity: '5.00',
    })).rejects.toMatchObject({ status: 422, message: expect.stringContaining('manual contract quantity') });

    expect(mocks.createPax8ClientForIntegration).not.toHaveBeenCalled();
  });

  it('fails closed at submit validation for a legacy change line without an authorization baseline', async () => {
    selectRowsOnce([{ contractLineId: 'contract-line-1', manualQuantity: '10.00' }]);

    await expect(validateDirectOrderLinesForSubmit(
      { ...baseOrder, source: 'direct' } as never,
      [{
        id: 'line-1', action: 'change_quantity', targetSubscriptionId: 'sub-1',
        contractLineId: 'contract-line-1', authorizedBaselineQuantity: null,
      } as never],
    )).rejects.toMatchObject({ status: 409, message: expect.stringContaining('baseline') });
  });

  it('fails closed at submit when the linked Breeze quantity changed since authorization', async () => {
    selectRowsOnce([{ contractLineId: 'contract-line-1', manualQuantity: '20.00' }]);

    await expect(validateDirectOrderLinesForSubmit(
      { ...baseOrder, source: 'direct' } as never,
      [{
        id: 'line-1', action: 'change_quantity', targetSubscriptionId: 'sub-1',
        contractLineId: 'contract-line-1', authorizedBaselineQuantity: '10.00',
      } as never],
    )).rejects.toMatchObject({ status: 409, message: expect.stringContaining('changed') });
  });

  it('rejects a same-org but unrelated caller contract line and never stages it', async () => {
    mockOrder();
    mockSubscriptionSnapshot();

    await expect(addOrderLine({
      partnerId: 'p1', orderId: 'ord-1', action: 'cancel', targetSubscriptionId: 'sub-1',
      contractLineId: 'same-org-unrelated-line',
    })).rejects.toMatchObject({ status: 422, message: expect.stringContaining('does not match') });

    expect(mocks.createPax8ClientForIntegration).not.toHaveBeenCalled();
    expect(mocks.db.insert).not.toHaveBeenCalled();
  });

  it('rejects an unmapped or mismatched direct product/catalog tuple', async () => {
    mockOrder();
    selectRowsOnce([]);

    await expect(addOrderLine({
      partnerId: 'p1', orderId: 'ord-1', action: 'new_subscription',
      pax8ProductId: 'prod-1', catalogItemId: 'unrelated-catalog', billingTerm: 'Monthly', quantity: '1.00',
    })).rejects.toMatchObject({ status: 422, message: expect.stringContaining('mapped') });

    expect(mocks.db.insert).not.toHaveBeenCalled();
  });

  it('rejects when the exact subscription link changes before the final insert', async () => {
    mockOrder();
    mockSubscriptionSnapshot();
    mockDependencies({ commitments: [{
      id: 'c1', allowForQuantityDecrease: true, allowForQuantityIncrease: true, allowForEarlyCancellation: true,
    }] });
    mockOrder();
    selectRowsOnce([{ contractLineId: 'replacement-line', manualQuantity: '10.00' }]);
    insertReturningOnce([{ id: 'wrong-line' }]);

    await expect(addOrderLine({
      partnerId: 'p1', orderId: 'ord-1', action: 'change_quantity',
      targetSubscriptionId: 'sub-1', quantity: '11.00',
    })).rejects.toMatchObject({ status: 409, message: expect.stringContaining('linkage changed') });

    expect(mocks.db.insert).not.toHaveBeenCalled();
  });

  it('rejects an early cancellation forbidden by the commitment', async () => {
    mockOrder();
    mockSubscriptionSnapshot();
    mockDependencies({
      commitments: [{
        id: 'c1',
        allowForQuantityDecrease: true,
        allowForQuantityIncrease: true,
        allowForEarlyCancellation: false,
      }],
    });

    await expect(addOrderLine({
      partnerId: 'p1',
      orderId: 'ord-1',
      action: 'cancel',
      targetSubscriptionId: 'sub-1',
    })).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('cancellation'),
    });
  });

  it('uses a vendor-cased nested commitment id for cancellation authorization', async () => {
    mockOrder();
    mockSubscriptionSnapshot({ raw: { commitmentTerm: { commitmentTermID: 'blocked' } } });
    mockDependencies({
      commitments: [
        { id: 'allowed', allowForQuantityDecrease: true, allowForQuantityIncrease: true, allowForEarlyCancellation: true },
        { id: 'blocked', allowForQuantityDecrease: true, allowForQuantityIncrease: true, allowForEarlyCancellation: false },
      ],
    });
    insertReturningOnce([{ id: 'wrongly-authorized-line' }]);

    await expect(addOrderLine({
      partnerId: 'p1', orderId: 'ord-1', action: 'cancel', targetSubscriptionId: 'sub-1',
    })).rejects.toMatchObject({ status: 422, message: expect.stringContaining('cancellation') });
  });

  it('closes every partner DB context before awaiting the dependency HTTP call', async () => {
    mockOrder({ source: 'direct' });
    mockCompanyMappingLookup({ pax8CompanyId: 'co-1', integrationId: 'i1' });
    mockSubscriptionSnapshot({ raw: { commitmentId: 'c1' } });
    let resolveDependencies!: (value: { commitments: Array<Record<string, unknown>> }) => void;
    let clientLookupDepth = -1;
    mocks.createPax8ClientForIntegration.mockImplementationOnce(async () => {
      clientLookupDepth = mocks.contextDepth;
      return { integration: { id: 'i1', partnerId: 'p1' }, client: { getProductDependencies: mocks.getProductDependencies } };
    });
    let httpDepth = -1;
    let contextExitsAtHttp = -1;
    mocks.getProductDependencies.mockImplementationOnce(() => {
      httpDepth = mocks.contextDepth;
      contextExitsAtHttp = mocks.contextExits;
      return new Promise((resolve) => { resolveDependencies = resolve; });
    });
    mockOrder({ source: 'direct' });
    const finalMapping = mockCompanyMappingLookup({ pax8CompanyId: 'co-1', integrationId: 'i1' });
    selectRowsOnce([{ contractLineId: 'contract-line-1', manualQuantity: '10.00' }]);
    selectRowsOnce([{ maxSortOrder: null }]);
    const insert = insertReturningOnce([{ id: 'line-1', orderId: 'ord-1', partnerId: 'p1', orgId: 'o1', action: 'change_quantity' }]);

    const pending = addOrderLine({
      partnerId: 'p1', orderId: 'ord-1', action: 'change_quantity',
      targetSubscriptionId: 'sub-1', quantity: '5.00',
    });
    await vi.waitFor(() => expect(mocks.getProductDependencies).toHaveBeenCalledTimes(1));

    const insertStartedBeforeHttpResolved = mocks.db.insert.mock.calls.length > 0;
    resolveDependencies({
      commitments: [{ id: 'c1', allowForQuantityDecrease: true, allowForQuantityIncrease: true, allowForEarlyCancellation: true }],
    });
    await expect(pending).resolves.toMatchObject({ id: 'line-1' });

    expect(clientLookupDepth).toBe(1);
    expect(httpDepth).toBe(0);
    expect(contextExitsAtHttp).toBe(5);
    expect(insertStartedBeforeHttpResolved).toBe(false);
    expect(mocks.contextDepth).toBe(0);
    expect(mocks.contextExits).toBe(6);
    expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({
      contractLineId: 'contract-line-1',
      authorizedBaselineQuantity: '10.00',
    }));
    expect(finalMapping.for).toHaveBeenCalledWith('share');
    for (const [context] of mocks.withDbAccessContext.mock.calls) {
      expect(context).toMatchObject({
        scope: 'partner',
        accessiblePartnerIds: ['p1'],
        currentPartnerId: 'p1',
      });
    }
  });

  it('rejects a new subscription without a product', async () => {
    mockOrder();

    await expect(addOrderLine({
      partnerId: 'p1',
      orderId: 'ord-1',
      action: 'new_subscription',
      billingTerm: 'Monthly',
      quantity: '1.00',
    })).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('product'),
    });
  });

  it('rejects a billing term that does not exactly match the shared vocabulary', async () => {
    mockOrder();

    await expect(addOrderLine({
      partnerId: 'p1',
      orderId: 'ord-1',
      action: 'new_subscription',
      pax8ProductId: 'prod-1',
      billingTerm: 'monthly' as never,
      quantity: '1.00',
    })).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('billing term'),
    });
  });

  it('rejects a new subscription with a non-positive quantity', async () => {
    mockOrder();

    await expect(addOrderLine({
      partnerId: 'p1',
      orderId: 'ord-1',
      action: 'new_subscription',
      pax8ProductId: 'prod-1',
      billingTerm: 'Monthly',
      quantity: '0',
    })).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('greater than zero'),
    });
  });

  it('rejects a change_quantity without a target subscription', async () => {
    mockOrder();

    await expect(addOrderLine({
      partnerId: 'p1',
      orderId: 'ord-1',
      action: 'change_quantity',
      quantity: '5.00',
    })).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('target subscription'),
    });
  });

  it('rejects a cancel action that includes a quantity', async () => {
    mockOrder();

    await expect(addOrderLine({
      partnerId: 'p1',
      orderId: 'ord-1',
      action: 'cancel',
      targetSubscriptionId: 'sub-1',
      quantity: '1.00',
    })).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('must not include a quantity'),
    });
  });

  it('inserts a valid new subscription line with order tenancy fields', async () => {
    mockOrder({ status: 'awaiting_details' });
    selectRowsOnce([{ pax8ProductId: 'prod-1', catalogItemId: 'catalog-1' }]);
    mockOrder({ status: 'awaiting_details' });
    selectRowsOnce([{ pax8ProductId: 'prod-1', catalogItemId: 'catalog-1' }]);
    selectRowsOnce([{ maxSortOrder: null }]);
    const insert = insertReturningOnce([{
      id: 'line-1',
      orderId: 'ord-1',
      partnerId: 'p1',
      orgId: 'o1',
      action: 'new_subscription',
    }]);

    const line = await addOrderLine({
      partnerId: 'p1',
      orderId: 'ord-1',
      action: 'new_subscription',
      pax8ProductId: 'prod-1',
      catalogItemId: 'catalog-1',
      billingTerm: 'Annual',
      quantity: '2.00',
      provisioningDetails: [{ key: 'domain', values: ['example.com'] }],
    });

    expect(line.id).toBe('line-1');
    expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({
      orderId: 'ord-1',
      partnerId: 'p1',
      orgId: 'o1',
      action: 'new_subscription',
      submitState: 'pending',
      sortOrder: 0,
    }));
  });

  it('allocates distinct deterministic positions for consecutive direct lines', async () => {
    mockOrder();
    selectRowsOnce([{ pax8ProductId: 'prod-1', catalogItemId: 'catalog-1' }]);
    mockOrder();
    selectRowsOnce([{ pax8ProductId: 'prod-1', catalogItemId: 'catalog-1' }]);
    selectRowsOnce([{ maxSortOrder: null }]);
    mockOrder();
    selectRowsOnce([{ pax8ProductId: 'prod-2', catalogItemId: 'catalog-2' }]);
    mockOrder();
    selectRowsOnce([{ pax8ProductId: 'prod-2', catalogItemId: 'catalog-2' }]);
    selectRowsOnce([{ maxSortOrder: 0 }]);
    const firstInsert = insertReturningOnce([{ id: 'line-1' }]);
    const secondInsert = insertReturningOnce([{ id: 'line-2' }]);

    await addOrderLine({
      partnerId: 'p1', orderId: 'ord-1', action: 'new_subscription',
      pax8ProductId: 'prod-1', catalogItemId: 'catalog-1', billingTerm: 'Monthly', quantity: '1.00',
    });
    await addOrderLine({
      partnerId: 'p1', orderId: 'ord-1', action: 'new_subscription',
      pax8ProductId: 'prod-2', catalogItemId: 'catalog-2', billingTerm: 'Monthly', quantity: '2.00',
    });

    expect(firstInsert.values).toHaveBeenCalledWith(expect.objectContaining({ sortOrder: 0 }));
    expect(secondInsert.values).toHaveBeenCalledWith(expect.objectContaining({ sortOrder: 1 }));
  });

  it('rejects when the order becomes immutable before the final insert', async () => {
    mockOrder({ status: 'draft' });
    selectRowsOnce([{ pax8ProductId: 'prod-1', catalogItemId: 'catalog-1' }]);
    const finalOrderQuery = mockOrder({ status: 'submitting' });
    insertReturningOnce([{ id: 'wrongly-inserted-line' }]);

    await expect(addOrderLine({
      partnerId: 'p1',
      orderId: 'ord-1',
      action: 'new_subscription',
      pax8ProductId: 'prod-1',
      catalogItemId: 'catalog-1',
      billingTerm: 'Monthly',
      quantity: '1.00',
    })).rejects.toMatchObject({ status: 409 });

    expect(mocks.db.insert).not.toHaveBeenCalled();
    expect(finalOrderQuery.for).toHaveBeenCalledWith('update');
  });
});

describe('removeOrderLine', () => {
  it('rejects removal from a quote-staged order even while mutable', async () => {
    mockOrder({ source: 'quote', status: 'awaiting_details' });

    await expect(removeOrderLine({ partnerId: 'p1', orderId: 'ord-1', lineId: 'line-1' }))
      .rejects.toMatchObject({ status: 409, message: expect.stringContaining('quote') });
    expect(mocks.db.delete).not.toHaveBeenCalled();
  });
  it('refuses to remove a line from an immutable order', async () => {
    mockOrder({ status: 'ready' });

    await expect(removeOrderLine({ partnerId: 'p1', orderId: 'ord-1', lineId: 'line-1' }))
      .rejects.toMatchObject({ status: 409 });
  });

  it('rejects without deleting when the order becomes immutable before deletion', async () => {
    const transitioningOrder = { ...baseOrder, status: 'draft' };
    const lockedOrderQuery = selectRowsOnce([transitioningOrder]);
    mocks.withDbAccessContext.mockImplementationOnce(async (_context: unknown, fn: () => unknown) => {
      transitioningOrder.status = 'submitting';
      return fn();
    });
    deleteReturningOnce([{ id: 'wrongly-deleted-line' }]);

    await expect(removeOrderLine({ partnerId: 'p1', orderId: 'ord-1', lineId: 'line-1' }))
      .rejects.toMatchObject({ status: 409 });

    expect(mocks.db.delete).not.toHaveBeenCalled();
    expect(lockedOrderQuery.for).toHaveBeenCalledWith('update');
  });

  it('deletes only the partner and order-scoped line', async () => {
    mockOrder();
    deleteReturningOnce([{ id: 'line-1' }]);

    await expect(removeOrderLine({ partnerId: 'p1', orderId: 'ord-1', lineId: 'line-1' }))
      .resolves.toEqual({ removed: true });
  });
});

describe('updateOrderLine', () => {
  function updateReturningOnce(rows: unknown[]) {
    const returning = vi.fn(async () => rows);
    const where = vi.fn(() => ({ returning }));
    const set = vi.fn(() => ({ where }));
    mocks.db.update.mockReturnValueOnce({ set });
    return { set, where, returning };
  }

  it('locks the mutable parent and updates only editable new-subscription details', async () => {
    const orderQuery = mockOrder({ status: 'awaiting_details' });
    const lineQuery = selectRowsOnce([{
      id: 'line-1', orderId: 'ord-1', partnerId: 'p1', orgId: 'o1',
      action: 'new_subscription', quantity: '2.00', billingTerm: 'Annual',
    }]);
    const update = updateReturningOnce([{ id: 'line-1', commitmentTermId: 'commit-2' }]);

    await expect(updateOrderLine({
      partnerId: 'p1', orderId: 'ord-1', lineId: 'line-1',
      commitmentTermId: 'commit-2',
      provisioningDetails: [{ key: 'domain', values: ['acme.example'] }],
    })).resolves.toMatchObject({ id: 'line-1' });

    expect(orderQuery.for).toHaveBeenCalledWith('update');
    expect(lineQuery.for).toHaveBeenCalledWith('update');
    expect(update.set).toHaveBeenCalledWith({
      commitmentTermId: 'commit-2',
      provisioningDetails: [{ key: 'domain', values: ['acme.example'] }],
    });
  });

  it('rejects an immutable-order race before writing', async () => {
    mockOrder({ status: 'submitting' });

    await expect(updateOrderLine({
      partnerId: 'p1', orderId: 'ord-1', lineId: 'line-1', provisioningDetails: [],
    })).rejects.toMatchObject({ status: 409 });
    expect(mocks.db.update).not.toHaveBeenCalled();
  });

  it('rejects editing a non-new-subscription line', async () => {
    mockOrder({ status: 'draft' });
    selectRowsOnce([{
      id: 'line-1', orderId: 'ord-1', partnerId: 'p1', orgId: 'o1', action: 'cancel',
    }]);

    await expect(updateOrderLine({
      partnerId: 'p1', orderId: 'ord-1', lineId: 'line-1', provisioningDetails: [],
    })).rejects.toMatchObject({ status: 422 });
    expect(mocks.db.update).not.toHaveBeenCalled();
  });
});

describe('getOrderWithLines', () => {
  it('returns a partner-scoped order and its partner-scoped lines', async () => {
    mockOrder();
    selectRowsOnce([{ id: 'line-1', orderId: 'ord-1', partnerId: 'p1' }]);

    await expect(getOrderWithLines({ partnerId: 'p1', orderId: 'ord-1' }))
      .resolves.toMatchObject({
        order: { id: 'ord-1' },
        lines: [{ id: 'line-1' }],
      });
  });

  it('returns 404 when the partner-scoped order does not exist', async () => {
    selectRowsOnce([]);

    await expect(getOrderWithLines({ partnerId: 'p1', orderId: 'ord-1' }))
      .rejects.toMatchObject({ status: 404 });
  });
});

describe('buildDedupeKey', () => {
  it('is stable for the same order', () => {
    expect(buildDedupeKey('ord-1')).toBe(buildDedupeKey('ord-1'));
    expect(buildDedupeKey('ord-1')).toBe('order:ord-1');
  });
});
