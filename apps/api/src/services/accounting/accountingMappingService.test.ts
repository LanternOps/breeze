import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mirrors the mocking pattern established in accountingCustomerImport.test.ts:
// mock the db module, the connection/token seams, and the provider registry,
// then exercise the real matching logic against those mocks.
const {
  selectMock,
  insertMock,
  updateMock,
  deleteMock,
  getConnectionMock,
  resolveActiveConnectionMock,
  getValidAccessTokenMock,
  listRemoteCustomersMock,
  listRemoteItemsMock,
  listRemoteIncomeAccountsMock,
  upsertCustomerMock,
  upsertItemMock,
  captureExceptionMock,
  writeAuditEventMock,
  providerExtras,
  ReauthRequiredError,
} = vi.hoisted(() => {
  class ReauthRequiredError extends Error {
    constructor(message = 'reauth') { super(message); this.name = 'ReauthRequiredError'; }
  }
  return {
    selectMock: vi.fn(),
    insertMock: vi.fn(),
    updateMock: vi.fn(),
    deleteMock: vi.fn(),
    getConnectionMock: vi.fn(),
    resolveActiveConnectionMock: vi.fn(),
    getValidAccessTokenMock: vi.fn(),
    listRemoteCustomersMock: vi.fn(),
    listRemoteItemsMock: vi.fn(),
    listRemoteIncomeAccountsMock: vi.fn(),
    upsertCustomerMock: vi.fn(),
    upsertItemMock: vi.fn(),
    captureExceptionMock: vi.fn(),
    writeAuditEventMock: vi.fn(),
    // Optional provider hooks (e.g. getRemoteCustomer) a test opts into; cleared per test.
    providerExtras: {} as Record<string, unknown>,
    ReauthRequiredError,
  };
});

/**
 * Stands in for the real AsyncLocalStorage context stack. `runCtx` is the
 * `DbContextRunner` every entry point now takes: it records an ordered
 * enter/exit log AND the depth, so a test can prove BOTH that each DB phase ran
 * inside its own short context and that nothing was open across a provider
 * call. `hasDbAccessContext` in the db mock above reads the same depth, so the
 * real (unmocked) `dbContextGuard.assertNoAmbientDbContext` runs its real
 * logic.
 */
const redisMock = vi.hoisted(() => ({ set: vi.fn(), eval: vi.fn() }));
vi.mock('../redis', () => ({ getRedis: () => redisMock }));

const ctx = vi.hoisted(() => ({ depth: 0, events: [] as string[] }));
const runCtx = async <T>(fn: () => Promise<T>): Promise<T> => {
  ctx.depth++;
  ctx.events.push('ctx:enter');
  try {
    return await fn();
  } finally {
    ctx.events.push('ctx:exit');
    ctx.depth--;
  }
};

vi.mock('../../db', () => ({
  db: { select: selectMock, insert: insertMock, update: updateMock, delete: deleteMock },
  hasDbAccessContext: () => ctx.depth > 0,
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
}));

vi.mock('./accountingConnectionService', () => ({
  getConnection: getConnectionMock,
  resolveActiveConnection: resolveActiveConnectionMock,
  // The non-decrypting read of the same row: derived from the fixture above so
  // a test that changes the connection changes both reads.
  resolveActiveConnectionDestination: async (dbc: unknown, partnerId: string) => {
    const row = await resolveActiveConnectionMock(dbc, partnerId);
    return row
      ? {
        id: row.id, provider: row.provider, status: row.status,
        environment: row.environment, realmIdFingerprint: row.realmIdFingerprint ?? null,
      }
      : null;
  },
}));

vi.mock('./accountingTokens', () => ({
  getValidAccessToken: getValidAccessTokenMock,
  ReauthRequiredError,
}));

vi.mock('./providerRegistry', () => ({
  getAccountingProvider: () => ({
    listRemoteCustomers: listRemoteCustomersMock,
    listRemoteItems: listRemoteItemsMock,
    listRemoteIncomeAccounts: listRemoteIncomeAccountsMock,
    upsertCustomer: upsertCustomerMock,
    upsertItem: upsertItemMock,
    ...providerExtras,
  }),
  accountingProviderDisplayName: (id: string) => (id === 'xero' ? 'Xero' : 'QuickBooks'),
}));

vi.mock('../auditEvents', () => ({ writeAuditEvent: writeAuditEventMock, requestLikeFromSnapshot: () => ({}) }));

vi.mock('../tenantLifecycle', () => ({ restoreOrganizationTenantAccess: vi.fn() }));

vi.mock('../sentry', () => ({ captureException: captureExceptionMock }));

import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  organizations, sites, organizationExternalLinks, catalogItems, accountingEntityMappings, partners, catalogItemPrices,
} from '../../db/schema';
import { AccountingProviderError } from './accountingProviderError';
import {
  AccountingMappingError,
  listMappingProposals,
  listRemoteIncomeAccountsForPartner,
  normalizeMatchValue,
  saveMappingDecision,
  syncMappedEntity,
} from './accountingMappingService';

const PARTNER = 'p1';
const ORG_A = 'org-a';
const ORG_B = 'org-b';
const QUICK_SUPPORT_ORG = 'org-quick-support';
const ITEM_A = 'item-a';

function connectedConn(overrides: Record<string, unknown> = {}) {
  return {
    id: 'c1', partnerId: PARTNER, provider: 'quickbooks', realmId: 'r1', accessToken: 'stale-tok',
    realmIdFingerprint: 'fp1:k1:aa01',
    environment: 'sandbox', status: 'connected', defaultIncomeAccountRef: '79',
    // Matches stubReads' default org/partner currency ('USD'), so the Phase-B
    // create-time home-currency guard is satisfied unless a test opts out.
    homeCurrency: 'USD',
    ...overrides,
  };
}

// postgres.js surfaces a unique-violation as `.code === '23505'` with the index
// name on `.constraint_name` (see utils/pgErrors.ts, the shared detector this
// service uses to convert the DB's last-line defense into `mapping_conflict`).
function pgUniqueViolation(constraint: string) {
  return Object.assign(new Error(`duplicate key value violates unique constraint "${constraint}"`), {
    code: '23505',
    constraint_name: constraint,
  });
}

interface OrgRow {
  id: string; name: string; email?: string; taxId?: string | null; currencyCode?: string;
  /** `organizations.type` — defaults to 'customer' in `stubReads`. */
  type?: 'customer' | 'internal' | 'quick_support';
  billingAddressLine1?: string | null; billingAddressLine2?: string | null; billingAddressCity?: string | null;
  billingAddressRegion?: string | null; billingAddressPostalCode?: string | null; billingAddressCountry?: string | null;
}
interface LinkRow { orgId: string; system: string; externalId: string }
interface ItemRow {
  id: string; name: string; sku?: string | null; itemType?: string; taxable?: boolean; isActive?: boolean;
  description?: string | null;
}
interface MappingRow {
  id: string; breezeEntityType: string; breezeEntityId: string; remoteEntityType: string;
  remoteEntityId: string | null; remoteSyncToken?: string | null; linkStatus: string; syncStatus: string;
  lastError?: string | null;
}

/**
 * Recursively search a drizzle SQL condition tree for a literal param value.
 * Used to prove a `.where()` call actually carries the partner id, rather than
 * trusting that the code merely LOOKS like it filters by partner (see CLAUDE.md
 * "vacuous Drizzle assertions" guidance — assert the compiled condition, not the
 * source text).
 */
function conditionContainsValue(obj: unknown, value: string, seen = new Set<unknown>()): boolean {
  if (obj === value) return true;
  if (obj && typeof obj === 'object') {
    if (seen.has(obj)) return false;
    seen.add(obj);
    for (const v of Object.values(obj as Record<string, unknown>)) {
      if (conditionContainsValue(v, value, seen)) return true;
    }
  }
  return false;
}

/**
 * Which `organizations.type` predicate a compiled drizzle condition carries:
 * `'exclude'` for `type <> 'quick_support'`, `'only'` for `type =
 * 'quick_support'`, `null` for neither.
 *
 * Asserts the COMPILED SQL rather than walking the condition object, because
 * both cheaper checks are vacuous here:
 *  - a deep search for the string reaches `organizations.type`'s `enumValues`
 *    through the drizzle `Column -> Table` back-reference, so it matches a
 *    query that never filters on it at all;
 *  - a bound-`Param` search matches the value but neither the OPERATOR nor the
 *    COLUMN, so `eq(organizations.type, 'quick_support')` — the exact
 *    inversion of the fix — passes it just as happily as `ne`.
 * Reading the operator off the compiled SQL makes an inverted predicate and a
 * mis-targeted column both change the answer, and lets the stub model the two
 * real queries (the proposal list excludes the hidden org; the hidden-id lookup
 * selects only it) instead of guessing from the value alone.
 */
function quickSupportOrgTypePredicate(cond: unknown): 'exclude' | 'only' | null {
  if (!cond || typeof cond !== 'object') return null;
  let compiled: { sql: string; params: unknown[] };
  try {
    compiled = new PgDialect().sqlToQuery(cond as SQL);
  } catch {
    return null;
  }
  const match = /"type"\s*(<>|=)\s*\$(\d+)/.exec(compiled.sql);
  if (match) {
    if (compiled.params[Number(match[2]) - 1] !== 'quick_support') return null;
    return match[1] === '<>' ? 'exclude' : 'only';
  }
  // The hidden-org visibility list: `type not in (...)` / `type in (...)`.
  const list = /"type"\s*(not in|in)\s*\(((?:\$\d+(?:,\s*)?)+)\)/.exec(compiled.sql);
  if (!list) return null;
  const values = [...list[2]!.matchAll(/\$(\d+)/g)].map((m) => compiled.params[Number(m[1]) - 1]);
  if (!values.includes('quick_support')) return null;
  return list[1] === 'not in' ? 'exclude' : 'only';
}

// Mutable across a single test: `accounting_entity_mappings` reads/writes all
// share this array, so a syncMappedEntity call that persists a remote ref is
// immediately visible to the NEXT call in the same test (create-then-retry
// idempotency) without the test manually re-stubbing reads in between — the
// same behavior real Postgres gives for free.
let currentMappingRows: MappingRow[] = [];
let currentItemPrices: Array<{ itemId: string; partnerId: string; currencyCode: string; unitPrice: string }> = [];

/**
 * Stubs every `db.select().from(table).where(cond)` read the service issues.
 * Every read is required to carry the partner id in its compiled condition —
 * a query that doesn't throws, so partner scoping is enforced across the WHOLE
 * suite, not just in one dedicated test.
 */
function stubReads(opts: {
  orgs?: OrgRow[]; links?: LinkRow[]; items?: ItemRow[]; mappings?: MappingRow[];
  partnerCurrency?: string | null; itemPrices?: Array<{ itemId: string; currencyCode: string; unitPrice: string }>;
} = {}) {
  const orgRows = (opts.orgs ?? []).map((o) => ({
    deletedAt: null,
    type: 'customer' as const,
    billingContact: o.email ? { email: o.email } : null,
    taxId: null,
    currencyCode: 'USD',
    billingAddressLine1: null, billingAddressLine2: null, billingAddressCity: null,
    billingAddressRegion: null, billingAddressPostalCode: null, billingAddressCountry: null,
    ...o,
  }));
  const itemRows = (opts.items ?? []).map((i) => ({
    isActive: true, sku: null, itemType: 'service', taxable: true, description: null, ...i,
  }));
  const linkRows = opts.links ?? [];
  currentMappingRows = (opts.mappings ?? []).map((m) => ({ ...m }));
  const partnerCurrency = opts.partnerCurrency === undefined ? 'USD' : opts.partnerCurrency;
  const partnerRows = partnerCurrency === null ? [] : [{ id: PARTNER, currencyCode: partnerCurrency }];
  currentItemPrices = (opts.itemPrices ?? []).map((p) => ({ partnerId: PARTNER, ...p }));

  selectMock.mockImplementation(() => ({
    from: (table: unknown) => ({
      where: (cond: unknown) => {
        if (!conditionContainsValue(cond, PARTNER)) {
          throw new Error('query issued without partner scoping — every read must filter by partnerId');
        }
        let rows: unknown[];
        // The hidden per-partner `quick_support` org is a real row under the
        // partner, so every org read in this service has to exclude it the way
        // GET /orgs/organizations already does. The stub applies that predicate
        // ONLY when the compiled condition actually carries the literal — a
        // query that forgets `ne(organizations.type, 'quick_support')` sees the
        // hidden row exactly as Postgres would, so the assertion discriminates
        // instead of passing on a mock that filters for the code.
        if (table === organizations) {
          const typePredicate = quickSupportOrgTypePredicate(cond);
          if (typePredicate === 'exclude') rows = orgRows.filter((o) => o.type !== 'quick_support');
          else if (typePredicate === 'only') rows = orgRows.filter((o) => o.type === 'quick_support');
          else rows = orgRows;
        }
        else if (table === organizationExternalLinks) rows = linkRows;
        else if (table === catalogItems) rows = itemRows;
        else if (table === accountingEntityMappings) rows = currentMappingRows;
        else if (table === partners) rows = partnerRows;
        else if (table === catalogItemPrices) rows = currentItemPrices;
        else rows = [];
        return Promise.resolve(rows);
      },
    }),
  }));
}

const insertedValues: Array<Record<string, unknown>> = [];
function stubInsert() {
  let n = 0;
  insertMock.mockImplementation(() => ({
    values: (v: Record<string, unknown>) => {
      n++;
      const row = { id: `gen-${n}`, lastError: null, createdAt: new Date(), updatedAt: new Date(), ...v };
      const finalize = () => {
        insertedValues.push(row);
        if ('breezeEntityType' in row) currentMappingRows.push(row as unknown as MappingRow);
        return Promise.resolve([row]);
      };
      return {
        onConflictDoNothing: () => ({ returning: finalize }),
        returning: finalize,
      };
    },
  }));
}

/**
 * Stubs `db.update(accountingEntityMappings).set(patch).where(cond).returning()`.
 * Finds the target row by scanning `currentMappingRows` for the one whose `id`
 * literal appears in the compiled where-condition (the same technique
 * `conditionContainsValue` already uses for the partner-scoping guard) — this
 * proves the real code passed the row's OWN id, not just partnerId, and lets
 * an id that no longer matches (simulating a lost race) yield zero rows.
 */
function stubUpdate() {
  updateMock.mockImplementation(() => ({
    set: (patch: Record<string, unknown>) => ({
      where: (cond: unknown) => ({
        returning: () => {
          if (!conditionContainsValue(cond, PARTNER)) {
            throw new Error('update issued without partner scoping — every write must filter by partnerId');
          }
          const idx = currentMappingRows.findIndex((row) => conditionContainsValue(cond, row.id));
          if (idx === -1) return Promise.resolve([]);
          currentMappingRows[idx] = { ...currentMappingRows[idx], ...patch } as MappingRow;
          return Promise.resolve([currentMappingRows[idx]]);
        },
      }),
    }),
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of Object.keys(providerExtras)) delete providerExtras[k];
  redisMock.set.mockResolvedValue('OK');
  redisMock.eval.mockResolvedValue(1);
  ctx.depth = 0;
  ctx.events.length = 0;
  insertedValues.length = 0;
  stubInsert();
  stubUpdate();
  stubReads();
  getConnectionMock.mockResolvedValue(connectedConn());
  // Xero W01: the core resolves the partner's ONE active connection. Delegate to
  // the pre-existing getConnection fixture so every older test is unchanged.
  resolveActiveConnectionMock.mockImplementation((_db: unknown, partnerId: string) => getConnectionMock(_db, partnerId, 'quickbooks'));
  getValidAccessTokenMock.mockResolvedValue('fresh-token');
  listRemoteCustomersMock.mockResolvedValue([]);
  listRemoteItemsMock.mockResolvedValue([]);
  listRemoteIncomeAccountsMock.mockResolvedValue([]);
  upsertCustomerMock.mockResolvedValue({ id: 'qb-new', remoteVersion: '0' });
  upsertItemMock.mockResolvedValue({ id: 'qb-new-item', remoteVersion: '0' });
});

describe('normalizeMatchValue', () => {
  it('NFKC-normalizes, trims, collapses internal whitespace, and lowercases', () => {
    expect(normalizeMatchValue('  ACME   Inc  ')).toBe('acme inc');
  });

  it('treats null/undefined as empty string', () => {
    expect(normalizeMatchValue(null)).toBe('');
    expect(normalizeMatchValue(undefined)).toBe('');
  });
});

describe('listMappingProposals — org matching priority', () => {
  it('treats an existing QuickBooks organization link as a confirmed mapping', async () => {
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme' }],
      links: [{ orgId: ORG_A, system: 'quickbooks', externalId: 'qb-12' }],
    });
    listRemoteCustomersMock.mockResolvedValue([{ id: 'qb-12', displayName: 'Renamed in QBO' }]);

    const result = await listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx);

    expect(result).toContainEqual(expect.objectContaining({
      breezeEntityId: ORG_A, proposedRemoteId: 'qb-12', confidence: 'existing_link', linkStatus: 'confirmed',
    }));
    // The link is durably persisted as a mapping row, not just an ephemeral suggestion.
    expect(insertedValues).toContainEqual(expect.objectContaining({
      breezeEntityId: ORG_A, remoteEntityId: 'qb-12', linkStatus: 'confirmed', syncStatus: 'pending',
    }));
  });

  // #7134: the backfilled row had a remote id but no SyncToken, so every later
  // sync of an imported org failed before reaching QuickBooks.
  it('backfills an imported-customer mapping with the live SyncToken and currency from the listing', async () => {
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme' }],
      links: [{ orgId: ORG_A, system: 'quickbooks', externalId: 'qb-12' }],
    });
    listRemoteCustomersMock.mockResolvedValue([{ id: 'qb-12', displayName: 'Acme', remoteVersion: '4', currencyCode: 'USD' }]);

    await listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx);

    expect(insertedValues).toContainEqual(expect.objectContaining({
      breezeEntityId: ORG_A, remoteEntityId: 'qb-12', remoteSyncToken: '4', remoteCurrencyCode: 'USD',
    }));
  });

  it('reuses a pre-existing mapping row without re-inserting (ordinary suggestions are not persisted)', async () => {
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme' }],
      links: [{ orgId: ORG_A, system: 'quickbooks', externalId: 'qb-12' }],
      mappings: [{
        id: 'm1', breezeEntityType: 'org', breezeEntityId: ORG_A, remoteEntityType: 'Customer',
        remoteEntityId: 'qb-12', linkStatus: 'confirmed', syncStatus: 'synced', lastError: null,
      }],
    });
    listRemoteCustomersMock.mockResolvedValue([{ id: 'qb-12', displayName: 'Acme' }]);

    const result = await listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx);

    expect(result[0]).toMatchObject({
      proposedRemoteId: 'qb-12', proposedRemoteName: 'Acme', confidence: 'existing_link',
      linkStatus: 'confirmed', syncStatus: 'synced',
    });
    expect(insertMock).not.toHaveBeenCalled();
  });

  // A persisted row is a RECORDED DECISION, not a guess. Reporting
  // `existing_link` for a decision that links to nothing made the workbench
  // label the operator's own "Create new"/"Unlink" choice a "Suggested match".
  it.each([
    ['create_new' as const],
    ['unlinked' as const],
  ])('reports confidence "none" for a persisted %s row that links to no remote entity', async (linkStatus) => {
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme' }],
      mappings: [{
        id: 'm1', breezeEntityType: 'org', breezeEntityId: ORG_A, remoteEntityType: 'Customer',
        remoteEntityId: null, linkStatus, syncStatus: 'pending', lastError: null,
      }],
    });
    listRemoteCustomersMock.mockResolvedValue([{ id: 'qb-12', displayName: 'Acme' }]);

    const result = await listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx);

    expect(result[0]).toMatchObject({ confidence: 'none', linkStatus, proposedRemoteId: null });
  });

  it('prefers one exact email match over a name match', async () => {
    stubReads({ orgs: [{ id: ORG_A, name: 'Acme', email: 'billing@acme.test' }] });
    listRemoteCustomersMock.mockResolvedValue([
      { id: '1', displayName: 'Acme', email: 'other@acme.test' },
      { id: '2', displayName: 'Acme Holdings', email: 'BILLING@ACME.TEST' },
    ]);

    const result = await listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx);

    expect(result[0]).toMatchObject({ proposedRemoteId: '2', confidence: 'exact_email' });
  });

  it('marks duplicate exact names ambiguous instead of picking by array order', async () => {
    stubReads({ orgs: [{ id: ORG_A, name: 'Acme' }] });
    listRemoteCustomersMock.mockResolvedValue([
      { id: '1', displayName: 'Acme' },
      { id: '2', displayName: ' ACME ' },
    ]);

    const result = await listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx);

    expect(result[0]).toMatchObject({ proposedRemoteId: null, confidence: 'ambiguous' });
  });

  it('falls back to an exact normalized name match when there is no email', async () => {
    stubReads({ orgs: [{ id: ORG_A, name: 'Acme' }] });
    listRemoteCustomersMock.mockResolvedValue([{ id: '1', displayName: 'ACME' }]);

    const result = await listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx);

    expect(result[0]).toMatchObject({ proposedRemoteId: '1', confidence: 'exact_name' });
  });

  it('reports no match when nothing corresponds', async () => {
    stubReads({ orgs: [{ id: ORG_A, name: 'Acme' }] });
    listRemoteCustomersMock.mockResolvedValue([{ id: '1', displayName: 'Globex' }]);

    const result = await listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx);

    expect(result[0]).toMatchObject({ proposedRemoteId: null, proposedRemoteName: null, confidence: 'none' });
  });

  it('excludes an inactive remote customer from new suggestions', async () => {
    stubReads({ orgs: [{ id: ORG_A, name: 'Acme' }] });
    listRemoteCustomersMock.mockResolvedValue([{ id: '1', displayName: 'Acme', active: false }]);

    const result = await listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx);

    expect(result[0]).toMatchObject({ proposedRemoteId: null, confidence: 'none' });
  });

  it('excludes a remote customer already claimed by another Breeze entity mapping', async () => {
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme' }],
      mappings: [{
        id: 'm1', breezeEntityType: 'org', breezeEntityId: ORG_B, remoteEntityType: 'Customer',
        remoteEntityId: '1', linkStatus: 'confirmed', syncStatus: 'synced',
      }],
    });
    listRemoteCustomersMock.mockResolvedValue([{ id: '1', displayName: 'Acme' }]);

    const result = await listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx);

    // ORG_A would otherwise exact-name-match '1', but it is already claimed by ORG_B.
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ breezeEntityId: ORG_A, proposedRemoteId: null, confidence: 'none' });
  });

  it('excludes soft-deleted organizations from the proposal list entirely', async () => {
    // stubReads() with no orgs simulates the query-level `deletedAt IS NULL`
    // filter already having excluded the row — a soft-deleted org never
    // reaches the matching logic to begin with.
    stubReads({ orgs: [] });

    const result = await listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx);

    expect(result).toEqual([]);
  });

  it('excludes the hidden quick_support organization from the proposal list', async () => {
    // The per-partner 'quick_support' org holds ephemeral Quick Support
    // sessions. It is a real `organizations` row under the partner and is
    // inside `accessibleOrgIds` by design (RLS), so — exactly like GET
    // /orgs/organizations (routes/orgs.ts) — the mapping proposal query has to
    // exclude it, or the Integrations page offers "Quick Support" as a
    // QuickBooks Customer to map.
    stubReads({
      orgs: [
        { id: ORG_A, name: 'Acme' },
        { id: QUICK_SUPPORT_ORG, name: 'Quick Support', type: 'quick_support' },
      ],
    });
    listRemoteCustomersMock.mockResolvedValue([{ id: 'qb-1', displayName: 'Quick Support' }]);

    const result = await listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx);

    expect(result.map((p) => p.breezeEntityId)).toEqual([ORG_A]);
  });

  it('ignores a stale mapping row owned by the hidden quick_support org when computing claimed remote ids', async () => {
    // A mapping row confirmed against the hidden org BEFORE it was excluded
    // from the list still sits in `accounting_entity_mappings`. Dropping the
    // org from `orgs` without dropping its mapping row leaves the row claiming
    // a remote Customer that no visible org can ever be matched to — the hidden
    // org silently steals a candidate from a real one.
    stubReads({
      orgs: [
        { id: ORG_A, name: 'Acme' },
        { id: QUICK_SUPPORT_ORG, name: 'Quick Support', type: 'quick_support' },
      ],
      mappings: [orgMappingRow({
        id: 'm-stale-qs', breezeEntityId: QUICK_SUPPORT_ORG, remoteEntityId: 'qb-1', linkStatus: 'confirmed',
      })],
    });
    listRemoteCustomersMock.mockResolvedValue([{ id: 'qb-1', displayName: 'Acme' }]);

    const result = await listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx);

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ breezeEntityId: ORG_A, proposedRemoteId: 'qb-1', confidence: 'exact_name' });
  });

  it('does not backfill an imported-customer mapping row for the hidden quick_support org', async () => {
    // The tier-2 backfill loop walks `organization_external_links` rows, which
    // are keyed by org id independently of the org query — so an excluded org
    // would still get a durable `confirmed` mapping row WRITTEN for it, and
    // that row would then claim the remote id on every later call.
    stubReads({
      orgs: [
        { id: ORG_A, name: 'Acme' },
        { id: QUICK_SUPPORT_ORG, name: 'Quick Support', type: 'quick_support' },
      ],
      links: [{ orgId: QUICK_SUPPORT_ORG, system: 'quickbooks', externalId: 'qb-9' }],
    });
    listRemoteCustomersMock.mockResolvedValue([{ id: 'qb-9', displayName: 'Acme' }]);

    const result = await listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx);

    expect(insertedValues).toHaveLength(0);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ breezeEntityId: ORG_A, proposedRemoteId: 'qb-9' });
  });

  it('scopes every DB read to the partner (enforced by stubReads on every test in this suite)', async () => {
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme' }],
      links: [{ orgId: ORG_A, system: 'quickbooks', externalId: 'qb-1' }],
    });
    listRemoteCustomersMock.mockResolvedValue([]);
    // Would throw inside stubReads' where() if any query dropped partner scoping.
    await expect(listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx))
      .resolves.not.toThrow();
  });
});

describe('listMappingProposals — catalog item matching', () => {
  it('matches catalog items by unique exact SKU before name', async () => {
    stubReads({ items: [{ id: ITEM_A, name: 'Managed Service', sku: 'MS-1' }] });
    listRemoteItemsMock.mockResolvedValue([{ id: '9', displayName: 'Old Name', sku: 'ms-1' }]);

    const result = await listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'catalog_item' }, runCtx);

    expect(result[0]).toMatchObject({ proposedRemoteId: '9', confidence: 'exact_sku' });
  });

  it('falls back to exact name when SKU is absent', async () => {
    stubReads({ items: [{ id: ITEM_A, name: 'Managed Service' }] });
    listRemoteItemsMock.mockResolvedValue([{ id: '9', displayName: 'Managed Service' }]);

    const result = await listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'catalog_item' }, runCtx);

    expect(result[0]).toMatchObject({ proposedRemoteId: '9', confidence: 'exact_name' });
  });

  it('excludes an inactive remote item from new suggestions', async () => {
    stubReads({ items: [{ id: ITEM_A, name: 'Managed Service', sku: 'MS-1' }] });
    listRemoteItemsMock.mockResolvedValue([{ id: '9', displayName: 'Managed Service', sku: 'MS-1', active: false }]);

    const result = await listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'catalog_item' }, runCtx);

    expect(result[0]).toMatchObject({ proposedRemoteId: null, confidence: 'none' });
  });

  it('does not insert imported-customer mappings for catalog items (no link concept)', async () => {
    stubReads({ items: [{ id: ITEM_A, name: 'Managed Service', sku: 'MS-1' }] });
    listRemoteItemsMock.mockResolvedValue([{ id: '9', displayName: 'Managed Service', sku: 'MS-1' }]);

    await listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'catalog_item' }, runCtx);

    expect(insertMock).not.toHaveBeenCalled();
  });
});

describe('listMappingProposals — connection/token error mapping', () => {
  it('throws AccountingMappingError(not_connected, 404) when no connection exists', async () => {
    getConnectionMock.mockResolvedValue(null);
    await expect(listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx))
      .rejects.toMatchObject({ code: 'not_connected', status: 404 });
  });

  it('throws AccountingMappingError(not_connected, 404) when the connection is disconnected', async () => {
    getConnectionMock.mockResolvedValue(connectedConn({ status: 'disconnected' }));
    await expect(listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx))
      .rejects.toMatchObject({ code: 'not_connected', status: 404 });
  });

  it('throws AccountingMappingError(reauth_required, 409) when the connection needs reauth', async () => {
    getConnectionMock.mockResolvedValue(connectedConn({ status: 'reauth_required' }));
    await expect(listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx))
      .rejects.toMatchObject({ code: 'reauth_required', status: 409 });
  });

  it('maps a ReauthRequiredError from getValidAccessToken to a typed 409', async () => {
    getValidAccessTokenMock.mockRejectedValue(new ReauthRequiredError());
    await expect(listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx))
      .rejects.toMatchObject({ code: 'reauth_required', status: 409 });
  });

  it('maps a QBO API failure to a typed 502 without leaking the response body', async () => {
    const qboErr = Object.assign(new Error('QuickBooks customer query failed with 429'), {
      status: 429, body: 'SUPER-SECRET-UPSTREAM-BODY',
    });
    listRemoteCustomersMock.mockRejectedValue(qboErr);

    const err: unknown = await listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx)
      .catch((e: unknown) => e);

    expect(err).toMatchObject({ code: 'provider_error', status: 502 });
    expect((err as Error).message).not.toContain('SUPER-SECRET-UPSTREAM-BODY');
    expect(captureExceptionMock).toHaveBeenCalledWith(qboErr);
  });

  it('resolves and uses a freshly-refreshed access token, not the stale connection token', async () => {
    getValidAccessTokenMock.mockResolvedValue('fresh-token');
    await listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx);
    expect(listRemoteCustomersMock).toHaveBeenCalledWith(expect.objectContaining({ accessToken: 'fresh-token' }));
    expect(getValidAccessTokenMock).toHaveBeenCalled();
  });
});

describe('listRemoteIncomeAccountsForPartner', () => {
  it('returns income accounts fetched with a freshly-refreshed token', async () => {
    listRemoteIncomeAccountsMock.mockResolvedValue([{ id: '79', displayName: 'Services', accountType: 'Income' }]);

    const result = await listRemoteIncomeAccountsForPartner({ partnerId: PARTNER, provider: 'quickbooks' }, runCtx);

    expect(result).toEqual([{ id: '79', displayName: 'Services', accountType: 'Income' }]);
    expect(listRemoteIncomeAccountsMock).toHaveBeenCalledWith(expect.objectContaining({ accessToken: 'fresh-token' }));
  });

  it('throws AccountingMappingError(not_connected, 404) when no connection exists', async () => {
    getConnectionMock.mockResolvedValue(null);
    await expect(listRemoteIncomeAccountsForPartner({ partnerId: PARTNER, provider: 'quickbooks' }, runCtx))
      .rejects.toMatchObject({ code: 'not_connected', status: 404 });
  });

  it('maps a QBO failure to a typed 502', async () => {
    listRemoteIncomeAccountsMock.mockRejectedValue(new Error('boom'));
    await expect(listRemoteIncomeAccountsForPartner({ partnerId: PARTNER, provider: 'quickbooks' }, runCtx))
      .rejects.toMatchObject({ code: 'provider_error', status: 502 });
  });
});

// ---------------------------------------------------------------------------
// Task 4: saveMappingDecision / syncMappedEntity
// ---------------------------------------------------------------------------

function confirmOrg(remoteEntityId: string, overrides: Record<string, unknown> = {}) {
  return {
    partnerId: PARTNER, provider: 'quickbooks' as const, breezeEntityType: 'org' as const,
    breezeEntityId: ORG_A, decision: 'confirmed' as const, remoteEntityId, ...overrides,
  };
}
function createNewOrg(overrides: Record<string, unknown> = {}) {
  return {
    partnerId: PARTNER, provider: 'quickbooks' as const, breezeEntityType: 'org' as const,
    breezeEntityId: ORG_A, decision: 'create_new' as const, ...overrides,
  };
}
function unlinkOrg(overrides: Record<string, unknown> = {}) {
  return {
    partnerId: PARTNER, provider: 'quickbooks' as const, breezeEntityType: 'org' as const,
    breezeEntityId: ORG_A, decision: 'unlinked' as const, ...overrides,
  };
}
function syncOrg(overrides: Record<string, unknown> = {}) {
  return {
    partnerId: PARTNER, provider: 'quickbooks' as const, breezeEntityType: 'org' as const,
    breezeEntityId: ORG_A, ...overrides,
  };
}
function syncCatalogItem(overrides: Record<string, unknown> = {}) {
  return {
    partnerId: PARTNER, provider: 'quickbooks' as const, breezeEntityType: 'catalog_item' as const,
    breezeEntityId: ITEM_A, ...overrides,
  };
}
function orgMappingRow(overrides: Partial<MappingRow> = {}): MappingRow {
  return {
    id: 'm1', breezeEntityType: 'org', breezeEntityId: ORG_A, remoteEntityType: 'Customer',
    remoteEntityId: null, remoteSyncToken: null, linkStatus: 'create_new', syncStatus: 'pending', lastError: null,
    ...overrides,
  };
}
function itemMappingRow(overrides: Partial<MappingRow> = {}): MappingRow {
  return {
    id: 'm-item-1', breezeEntityType: 'catalog_item', breezeEntityId: ITEM_A, remoteEntityType: 'Item',
    remoteEntityId: null, remoteSyncToken: null, linkStatus: 'create_new', syncStatus: 'pending', lastError: null,
    ...overrides,
  };
}

describe('saveMappingDecision', () => {
  it('confirms a remote Customer only when it exists and is unclaimed', async () => {
    stubReads({ orgs: [{ id: ORG_A, name: 'Acme' }] });
    listRemoteCustomersMock.mockResolvedValue([{ id: 'qb-1', displayName: 'Acme', remoteVersion: '3' }]);

    const row = await saveMappingDecision(confirmOrg('qb-1'), runCtx);

    expect(row).toMatchObject({
      remoteEntityId: 'qb-1', remoteSyncToken: '3', linkStatus: 'confirmed', syncStatus: 'pending',
    });
  });

  it('persists remoteCurrencyCode from the live listing row when confirming an org mapping', async () => {
    stubReads({ orgs: [{ id: ORG_A, name: 'Acme' }] });
    listRemoteCustomersMock.mockResolvedValue([{ id: 'qb-1', displayName: 'Acme', remoteVersion: '3', currencyCode: 'EUR' }]);

    const row = await saveMappingDecision(confirmOrg('qb-1'), runCtx);

    expect(row).toMatchObject({ remoteCurrencyCode: 'EUR' });
  });

  it('confirming a catalog_item mapping never persists a remoteCurrencyCode (RemoteItem carries none)', async () => {
    stubReads({ items: [{ id: ITEM_A, name: 'Widget', sku: 'W-1' }] });
    listRemoteItemsMock.mockResolvedValue([{ id: 'qb-item-1', displayName: 'Widget', remoteVersion: '0' }]);

    const row = await saveMappingDecision({
      partnerId: PARTNER, provider: 'quickbooks', breezeEntityType: 'catalog_item',
      breezeEntityId: ITEM_A, decision: 'confirmed', remoteEntityId: 'qb-item-1',
    }, runCtx);

    expect(row).toMatchObject({ remoteEntityId: 'qb-item-1', remoteCurrencyCode: null });
  });

  it('rejects a remote ID already claimed by another Breeze entity', async () => {
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme' }],
      mappings: [{
        id: 'm-b', breezeEntityType: 'org', breezeEntityId: ORG_B, remoteEntityType: 'Customer',
        remoteEntityId: 'qb-1', linkStatus: 'confirmed', syncStatus: 'synced',
      }],
    });
    // Deliberately no remoteCustomers() setup (defaults to []): the app-layer
    // claim check must fire before the remote-existence check ever runs, or
    // this test would misdiagnose the failure as entity_not_found instead.

    await expect(saveMappingDecision(confirmOrg('qb-1'), runCtx)).rejects.toMatchObject({ code: 'mapping_conflict', status: 409 });
    expect(insertMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('does not accept a remote Item id when confirming an organization (wrong remote entity type)', async () => {
    stubReads({ orgs: [{ id: ORG_A, name: 'Acme' }] });
    listRemoteCustomersMock.mockResolvedValue([]); // 'qb-9' is an Item id, not a Customer

    await expect(saveMappingDecision(confirmOrg('qb-9'), runCtx)).rejects.toMatchObject({ code: 'entity_not_found', status: 404 });
    expect(listRemoteItemsMock).not.toHaveBeenCalled();
  });

  it('create_new stores a null remote id with a pending sync status and makes no QuickBooks call', async () => {
    stubReads({ orgs: [{ id: ORG_A, name: 'Acme' }] });

    const row = await saveMappingDecision(createNewOrg(), runCtx);

    expect(row).toMatchObject({ remoteEntityId: null, remoteSyncToken: null, linkStatus: 'create_new', syncStatus: 'pending' });
    expect(listRemoteCustomersMock).not.toHaveBeenCalled();
  });

  it('unlinked clears a previously confirmed remote id and token', async () => {
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme' }],
      mappings: [orgMappingRow({ remoteEntityId: 'qb-1', remoteSyncToken: '3', linkStatus: 'confirmed', syncStatus: 'synced' })],
    });

    const row = await saveMappingDecision(unlinkOrg(), runCtx);

    expect(row).toMatchObject({ remoteEntityId: null, remoteSyncToken: null, linkStatus: 'unlinked' });
  });

  // Phase C, Task 5 follow-up gate #2: an expired-grant partner (getValidAccessToken
  // throws ReauthRequiredError) must still be able to unlink/create_new a mapping,
  // since neither decision ever calls QuickBooks or needs a live token.
  it('unlinked succeeds even when getValidAccessToken would throw ReauthRequiredError (no live token resolved)', async () => {
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme' }],
      mappings: [orgMappingRow({ remoteEntityId: 'qb-1', remoteSyncToken: '3', linkStatus: 'confirmed', syncStatus: 'synced' })],
    });
    getValidAccessTokenMock.mockRejectedValue(new ReauthRequiredError());

    const row = await saveMappingDecision(unlinkOrg(), runCtx);

    expect(row).toMatchObject({ remoteEntityId: null, remoteSyncToken: null, linkStatus: 'unlinked' });
    expect(getValidAccessTokenMock).not.toHaveBeenCalled();
  });

  it('create_new also succeeds without resolving a live token (getValidAccessToken never called)', async () => {
    stubReads({ orgs: [{ id: ORG_A, name: 'Acme' }] });
    getValidAccessTokenMock.mockRejectedValue(new ReauthRequiredError());

    const row = await saveMappingDecision(createNewOrg(), runCtx);

    expect(row).toMatchObject({ remoteEntityId: null, linkStatus: 'create_new' });
    expect(getValidAccessTokenMock).not.toHaveBeenCalled();
  });

  it('confirmed still requires a live token — a reauth_required grant is rejected as 409', async () => {
    stubReads({ orgs: [{ id: ORG_A, name: 'Acme' }] });
    getValidAccessTokenMock.mockRejectedValue(new ReauthRequiredError());

    await expect(saveMappingDecision(confirmOrg('qb-1'), runCtx)).rejects.toMatchObject({ code: 'reauth_required', status: 409 });
  });

  it('throws entity_not_found for a Breeze org id that does not belong to this partner', async () => {
    stubReads({ orgs: [] });
    await expect(saveMappingDecision(confirmOrg('qb-1'), runCtx)).rejects.toMatchObject({ code: 'entity_not_found', status: 404 });
  });

  it('throws entity_not_found for the hidden quick_support org (never pushable as a QuickBooks Customer)', async () => {
    // Defense in depth for the list filter above: hiding the row from the
    // proposal list is not enough on its own, because the decision route takes
    // the org id from the request body. A stale mapping row (or a hand-rolled
    // call) must not be able to push the hidden org to QuickBooks.
    stubReads({ orgs: [{ id: ORG_A, name: 'Quick Support', type: 'quick_support' }] });
    listRemoteCustomersMock.mockResolvedValue([{ id: 'qb-1', displayName: 'Quick Support', remoteVersion: '0' }]);

    await expect(saveMappingDecision(confirmOrg('qb-1'), runCtx)).rejects.toMatchObject({ code: 'entity_not_found', status: 404 });
  });

  it('does not let a stale quick_support mapping row block a real org from confirming that remote id', async () => {
    // The counterpart to the proposal-list fix: `buildOrgProposals` now offers
    // 'qb-1' to Acme because the hidden org's claim is ignored, so the confirm
    // path has to honour that same suggestion. Left unfiltered, the conflict
    // scan would answer the suggestion with a 409 and the workbench would
    // propose a mapping that can never be saved.
    stubReads({
      orgs: [
        { id: ORG_A, name: 'Acme' },
        { id: QUICK_SUPPORT_ORG, name: 'Quick Support', type: 'quick_support' },
      ],
      mappings: [orgMappingRow({
        id: 'm-stale-qs', breezeEntityId: QUICK_SUPPORT_ORG, remoteEntityId: 'qb-1', linkStatus: 'confirmed',
      })],
    });
    listRemoteCustomersMock.mockResolvedValue([{ id: 'qb-1', displayName: 'Acme', remoteVersion: '0' }]);

    const row = await saveMappingDecision(confirmOrg('qb-1'), runCtx);

    expect(row).toMatchObject({ breezeEntityId: ORG_A, remoteEntityId: 'qb-1', linkStatus: 'confirmed' });
  });

  it('rejects create_new for the hidden quick_support org (it would CREATE a QuickBooks Customer)', async () => {
    stubReads({ orgs: [{ id: ORG_A, name: 'Quick Support', type: 'quick_support' }] });

    await expect(saveMappingDecision(createNewOrg(), runCtx)).rejects.toMatchObject({ code: 'entity_not_found', status: 404 });
  });

  it('still allows UNLINKING a stale quick_support mapping — the only way left to clear one', async () => {
    // `unlinked` is purely local: it writes `remoteEntityId: null` and never
    // calls QuickBooks (see saveMappingDecision's doc comment). Applying the
    // hidden-org exclusion to it too would 404 the one API path that can clear
    // a mapping row confirmed before the exclusion existed — the row would be
    // unreachable from the workbench AND unremovable through the API.
    stubReads({
      orgs: [{ id: ORG_A, name: 'Quick Support', type: 'quick_support' }],
      mappings: [orgMappingRow({ breezeEntityId: ORG_A, remoteEntityId: 'qb-1', linkStatus: 'confirmed' })],
    });

    const row = await saveMappingDecision(unlinkOrg(), runCtx);

    expect(row).toMatchObject({ linkStatus: 'unlinked', remoteEntityId: null });
  });

  it('converts a 23505 unique violation on the mapping insert into mapping_conflict (DB is the last-line defense)', async () => {
    stubReads({ orgs: [{ id: ORG_A, name: 'Acme' }] }); // no existing mapping row -> insert path
    listRemoteCustomersMock.mockResolvedValue([{ id: 'qb-1', displayName: 'Acme', remoteVersion: '0' }]);
    insertMock.mockImplementationOnce(() => ({
      values: () => ({
        returning: () => Promise.reject(pgUniqueViolation('accounting_entity_mappings_remote_uniq')),
      }),
    }));

    await expect(saveMappingDecision(confirmOrg('qb-1'), runCtx)).rejects.toMatchObject({ code: 'mapping_conflict', status: 409 });
  });

  it('re-confirming an existing mapping updates it by id+partnerId instead of inserting a duplicate row', async () => {
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme' }],
      mappings: [orgMappingRow({ id: 'm-existing', linkStatus: 'suggested', syncStatus: 'pending' })],
    });
    listRemoteCustomersMock.mockResolvedValue([{ id: 'qb-2', displayName: 'Acme', remoteVersion: '1' }]);

    const row = await saveMappingDecision(confirmOrg('qb-2'), runCtx);

    expect(row).toMatchObject({ id: 'm-existing', remoteEntityId: 'qb-2', linkStatus: 'confirmed' });
    expect(insertMock).not.toHaveBeenCalled();
    expect(updateMock).toHaveBeenCalled();
  });
});

describe('mapping response presentation', () => {
  it('returns validated remote names and confidence for confirm and clears them on unlink/create_new', async () => {
    stubReads({ orgs: [{ id: ORG_A, name: 'Local Acme' }] });
    listRemoteCustomersMock.mockResolvedValue([{ id: 'qb-1', displayName: 'Remote Acme', remoteVersion: '0' }]);
    await expect(saveMappingDecision(confirmOrg('qb-1'), runCtx)).resolves.toMatchObject({
      confidence: 'existing_link', proposedRemoteName: 'Remote Acme',
    });
    await expect(saveMappingDecision(unlinkOrg(), runCtx)).resolves.toMatchObject({
      confidence: 'none', proposedRemoteName: null,
    });
    await expect(saveMappingDecision(createNewOrg(), runCtx)).resolves.toMatchObject({
      confidence: 'none', proposedRemoteName: null,
    });
  });

  it.each(['org', 'catalog_item'] as const)('returns the synced %s name and confidence', async (kind) => {
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme' }], items: [{ id: ITEM_A, name: 'Managed Service' }],
      mappings: [kind === 'org' ? orgMappingRow() : itemMappingRow()],
      itemPrices: [{ itemId: ITEM_A, currencyCode: 'USD', unitPrice: '10.00' }],
    });
    await expect(syncMappedEntity(kind === 'org' ? syncOrg() : syncCatalogItem(), runCtx)).resolves.toMatchObject({
      confidence: 'existing_link', proposedRemoteName: kind === 'org' ? 'Acme' : 'Managed Service',
    });
  });
});

describe('syncMappedEntity', () => {
  it('refuses a concurrent sync before reading or calling QuickBooks', async () => {
    redisMock.set.mockResolvedValueOnce(null);
    await expect(syncMappedEntity(syncOrg(), runCtx)).rejects.toMatchObject({ code: 'sync_in_progress', status: 409 });
    expect(selectMock).not.toHaveBeenCalled();
    expect(upsertCustomerMock).not.toHaveBeenCalled();
    expect(redisMock.eval).not.toHaveBeenCalled();
  });

  it('releases only its own lease after a preflight refusal', async () => {
    stubReads({ mappings: [] });
    await expect(syncMappedEntity(syncOrg(), runCtx)).rejects.toMatchObject({ code: 'mapping_not_ready' });
    expect(redisMock.set).toHaveBeenCalledWith(
      'accounting-mapping-sync:p1:quickbooks:org:org-a', expect.any(String), 'PX', 300000, 'NX',
    );
    expect(redisMock.eval).toHaveBeenCalledWith(
      expect.stringContaining("redis.call('get', KEYS[1]) == ARGV[1]"),
      1, 'accounting-mapping-sync:p1:quickbooks:org:org-a', redisMock.set.mock.calls[0]?.[1],
    );
  });

  it.each(['currency_mismatch', 'income_account_required', 'item_price_required'] as const)(
    'commits %s as lastError without changing syncStatus before throwing', async (code) => {
      const isOrg = code === 'currency_mismatch';
      getConnectionMock.mockResolvedValue(connectedConn({
        defaultIncomeAccountRef: code === 'income_account_required' ? null : '79',
      }));
      stubReads({
        orgs: [{ id: ORG_A, name: 'Acme', currencyCode: 'EUR' }],
        items: [{ id: ITEM_A, name: 'Managed Service' }],
        mappings: [isOrg ? orgMappingRow() : itemMappingRow()],
        itemPrices: [],
      });
      const committed: MappingRow[][] = [];
      const transactionalCtx = async <T>(fn: () => Promise<T>): Promise<T> => {
        const before = currentMappingRows.map((row) => ({ ...row }));
        try {
          const result = await runCtx(fn);
          committed.push(currentMappingRows.map((row) => ({ ...row })));
          return result;
        } catch (err) {
          currentMappingRows = before;
          throw err;
        }
      };
      const err = await syncMappedEntity(isOrg ? syncOrg() : syncCatalogItem(), transactionalCtx).catch((e: unknown) => e);
      expect(err).toMatchObject({ code, status: 409 });
      expect(currentMappingRows[0]).toMatchObject({ syncStatus: 'pending', lastError: (err as Error).message });
      expect(committed.at(-1)?.[0]?.lastError).toBe((err as Error).message);
      expect(upsertCustomerMock).not.toHaveBeenCalled();
      expect(upsertItemMock).not.toHaveBeenCalled();
      expect(getValidAccessTokenMock).not.toHaveBeenCalled();
    },
  );

  it('throws mapping_not_ready when no mapping decision has been made yet', async () => {
    stubReads({ orgs: [{ id: ORG_A, name: 'Acme' }], mappings: [] });

    await expect(syncMappedEntity(syncOrg(), runCtx)).rejects.toMatchObject({ code: 'mapping_not_ready', status: 409 });
    expect(upsertCustomerMock).not.toHaveBeenCalled();
  });

  it('refuses to sync an unlinked mapping', async () => {
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme' }],
      mappings: [orgMappingRow({ linkStatus: 'unlinked' })],
    });

    await expect(syncMappedEntity(syncOrg(), runCtx)).rejects.toMatchObject({ code: 'mapping_not_ready', status: 409 });
    expect(upsertCustomerMock).not.toHaveBeenCalled();
  });

  it('throws entity_not_found when the mapped org no longer resolves for this partner', async () => {
    stubReads({
      orgs: [],
      mappings: [orgMappingRow({ linkStatus: 'create_new' })],
    });

    await expect(syncMappedEntity(syncOrg(), runCtx)).rejects.toMatchObject({ code: 'entity_not_found', status: 404 });
    expect(upsertCustomerMock).not.toHaveBeenCalled();
  });

  it('blocks Item creation until an income account is configured', async () => {
    getConnectionMock.mockResolvedValue(connectedConn({ defaultIncomeAccountRef: null }));
    stubReads({
      items: [{ id: ITEM_A, name: 'Managed Service', sku: 'MS-1' }],
      mappings: [itemMappingRow()],
      itemPrices: [{ itemId: ITEM_A, currencyCode: 'USD', unitPrice: '125.50' }],
    });

    await expect(syncMappedEntity(syncCatalogItem(), runCtx)).rejects.toMatchObject({ code: 'income_account_required', status: 409 });
    expect(upsertItemMock).not.toHaveBeenCalled();
  });

  it('does not require an income account to sparse-update an already-confirmed Item', async () => {
    getConnectionMock.mockResolvedValue(connectedConn({ defaultIncomeAccountRef: null }));
    stubReads({
      items: [{ id: ITEM_A, name: 'Managed Service', sku: 'MS-1' }],
      mappings: [itemMappingRow({ linkStatus: 'confirmed', remoteEntityId: 'qb-item-1', remoteSyncToken: '2' })],
      itemPrices: [{ itemId: ITEM_A, currencyCode: 'USD', unitPrice: '125.50' }],
    });
    upsertItemMock.mockResolvedValueOnce({ id: 'qb-item-1', remoteVersion: '3' });

    const row = await syncMappedEntity(syncCatalogItem(), runCtx);

    expect(row).toMatchObject({ remoteEntityId: 'qb-item-1', remoteSyncToken: '3', syncStatus: 'synced' });
  });

  it('throws item_price_required when the catalog item has no price row in the partner currency', async () => {
    stubReads({
      items: [{ id: ITEM_A, name: 'Managed Service', sku: 'MS-1' }],
      mappings: [itemMappingRow()],
      itemPrices: [],
    });

    await expect(syncMappedEntity(syncCatalogItem(), runCtx)).rejects.toMatchObject({ code: 'item_price_required', status: 409 });
    expect(upsertItemMock).not.toHaveBeenCalled();
  });

  it('create_new sync creates once and retries as a sparse update carrying the persisted SyncToken', async () => {
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme' }],
      mappings: [orgMappingRow({ linkStatus: 'create_new', remoteEntityId: null, remoteSyncToken: null })],
    });
    upsertCustomerMock.mockResolvedValueOnce({ id: 'qb-new', remoteVersion: '0' });

    const first = await syncMappedEntity(syncOrg(), runCtx);

    expect(first).toMatchObject({
      remoteEntityId: 'qb-new', remoteSyncToken: '0', linkStatus: 'confirmed', syncStatus: 'synced',
    });
    expect(upsertCustomerMock.mock.calls[0]?.[2]).toBeNull(); // first call is a CREATE: no existing ref

    upsertCustomerMock.mockResolvedValueOnce({ id: 'qb-new', remoteVersion: '1' });
    const second = await syncMappedEntity(syncOrg(), runCtx);

    // The second call must carry the FIRST call's persisted id+SyncToken as a
    // sparse update, proving persistRemoteRef's write is what the retry reads.
    expect(upsertCustomerMock.mock.calls[1]?.[2]).toMatchObject({ remoteEntityId: 'qb-new', remoteSyncToken: '0' });
    expect(second).toMatchObject({ remoteEntityId: 'qb-new', remoteSyncToken: '1' });
  });

  it.each(['shipping', 'billing-fallback', 'shipping-only'])('imports an empty org address and site address (%s)', async (scenario) => {
    const hasShipping = scenario !== 'billing-fallback';
    stubReads({ orgs: [{ id: ORG_A, name: 'Acme' }], mappings: [orgMappingRow({
      linkStatus: 'confirmed', remoteEntityId: 'qb-1', remoteSyncToken: '3',
    })] });
    const writes: Array<{ table: unknown; patch: Record<string, unknown>; condition: SQL }> = [];
    const mappingUpdate = updateMock.getMockImplementation()!;
    updateMock.mockImplementation((table) => table === accountingEntityMappings ? mappingUpdate(table) : ({
      set: (patch: Record<string, unknown>) => ({ where: (condition: SQL) => {
        writes.push({ table, patch, condition });
        return { returning: async () => [{ id: ORG_A }] };
      } }),
    }));
    upsertCustomerMock.mockResolvedValueOnce({ id: 'qb-1', remoteVersion: '4',
      billAddr: scenario === 'shipping-only' ? undefined : { line1: '1 Billing St', city: 'Austin', country: 'United States' },
      shipAddr: hasShipping ? { line1: '2 Shipping St', country: 'US' } : undefined,
    });

    await syncMappedEntity(syncOrg(), runCtx);

    if (scenario !== 'shipping-only') {
      expect(writes.find((w) => w.table === organizations)?.patch).toMatchObject({
        billingAddressLine1: '1 Billing St', billingAddressCity: 'Austin', billingAddressCountry: null,
      });
    }
    expect(writes.find((w) => w.table === sites)?.patch).toMatchObject({ address: {
      addressLine1: hasShipping ? '2 Shipping St' : '1 Billing St',
      ...(hasShipping ? {} : { city: 'Austin' }), country: hasShipping ? 'US' : 'United States',
    } });
    expect(writeAuditEventMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      orgId: ORG_A, details: { source: 'quickbooks', message: 'Address imported from QuickBooks' },
    }));
    for (const write of writes) {
      const query = new PgDialect().sqlToQuery(write.condition);
      expect(query.params).toContain(PARTNER);
      expect(query.params).toContain(ORG_A);
    }
    const orgGuard = new PgDialect().sqlToQuery(writes[0]!.condition).sql;
    for (const column of ['line1', 'line2', 'city', 'region', 'postal_code', 'country']) {
      expect(orgGuard).toContain(`coalesce(trim("organizations"."billing_address_${column}"), '') = ''`);
    }
    const siteGuard = new PgDialect().sqlToQuery(writes[1]!.condition).sql;
    expect(siteGuard).toContain('order by created_at, id limit 1');
    expect(siteGuard).toContain('not exists (select 1 from jsonb_each_text');
    expect(siteGuard).toContain("coalesce(trim(entry.value), '') <> ''");
  });

  it.each(['billingAddressLine1', 'billingAddressLine2', 'billingAddressCity', 'billingAddressRegion', 'billingAddressPostalCode', 'billingAddressCountry'])('preserves an existing %s', async (field) => {
    stubReads({ orgs: [{ id: ORG_A, name: 'Acme', [field]: 'existing' }], mappings: [orgMappingRow({
      linkStatus: 'confirmed', remoteEntityId: 'qb-1', remoteSyncToken: '3',
    })] });
    upsertCustomerMock.mockResolvedValueOnce({ id: 'qb-1', remoteVersion: '4', billAddr: { line1: 'Remote' } });
    await syncMappedEntity(syncOrg(), runCtx);
    expect(updateMock.mock.calls.every(([table]) => table === accountingEntityMappings)).toBe(true);
  });

  it('does not touch the site or emit an import audit if a concurrent org edit prevents the guarded update', async () => {
    stubReads({ orgs: [{ id: ORG_A, name: 'Acme' }], mappings: [orgMappingRow({
      linkStatus: 'confirmed', remoteEntityId: 'qb-1', remoteSyncToken: '3',
    })] });
    const mappingUpdate = updateMock.getMockImplementation()!;
    updateMock.mockImplementation((table) => table === accountingEntityMappings ? mappingUpdate(table) : ({
      set: () => ({ where: () => ({ returning: async () => [] }) }),
    }));
    upsertCustomerMock.mockResolvedValueOnce({ id: 'qb-1', remoteVersion: '4', billAddr: { line1: 'Remote' } });
    await expect(syncMappedEntity(syncOrg(), runCtx)).resolves.toMatchObject({ syncStatus: 'synced' });
    expect(updateMock).not.toHaveBeenCalledWith(sites);
    expect(writeAuditEventMock).not.toHaveBeenCalled();
  });

  it('does not write addresses or import audits when QuickBooks has no address', async () => {
    stubReads({ orgs: [{ id: ORG_A, name: 'Acme' }], mappings: [orgMappingRow({
      linkStatus: 'confirmed', remoteEntityId: 'qb-1', remoteSyncToken: '3',
    })] });
    await syncMappedEntity(syncOrg(), runCtx);
    expect(updateMock.mock.calls.every(([table]) => table === accountingEntityMappings)).toBe(true);
    expect(writeAuditEventMock).not.toHaveBeenCalled();
  });

  it('create_new sync persists remoteCurrencyCode from the create response for an org', async () => {
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme' }],
      mappings: [orgMappingRow({ linkStatus: 'create_new', remoteEntityId: null, remoteSyncToken: null })],
    });
    upsertCustomerMock.mockResolvedValueOnce({ id: 'qb-new', remoteVersion: '0', currencyCode: 'USD' });

    const row = await syncMappedEntity(syncOrg(), runCtx);

    expect(row).toMatchObject({ remoteCurrencyCode: 'USD' });
  });

  it('never persists a remoteCurrencyCode for a catalog_item sync (Item upsert response carries none)', async () => {
    stubReads({
      items: [{ id: ITEM_A, name: 'Managed Service', sku: 'MS-1' }],
      mappings: [itemMappingRow()],
      itemPrices: [{ itemId: ITEM_A, currencyCode: 'USD', unitPrice: '125.50' }],
    });
    upsertItemMock.mockResolvedValueOnce({ id: 'qb-item-1', remoteVersion: '0' });

    const row = await syncMappedEntity(syncCatalogItem(), runCtx);

    expect(row).toMatchObject({ remoteCurrencyCode: null });
  });

  it.each([
    ['service', 'Service'],
    ['hardware', 'NonInventory'],
    ['software', 'NonInventory'],
  ] as const)('maps catalog itemType %s to QuickBooks type %s and passes unitPrice as a decimal string', async (itemType, qboType) => {
    stubReads({
      items: [{ id: ITEM_A, name: 'Widget', sku: 'W-1', itemType, taxable: false, isActive: true }],
      mappings: [itemMappingRow()],
      itemPrices: [{ itemId: ITEM_A, currencyCode: 'USD', unitPrice: '125.50' }],
    });
    upsertItemMock.mockResolvedValueOnce({ id: 'qb-item-1', remoteVersion: '0' });

    await syncMappedEntity(syncCatalogItem(), runCtx);

    expect(upsertItemMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        type: qboType, unitPrice: '125.50', currencyCode: 'USD', sku: 'W-1', taxable: false, active: true,
        incomeAccountRef: '79',
      }),
      null,
    );
  });

  it('maps org billing contact email, address, currency, and tax id onto the customer payload', async () => {
    // Realm home currency matches the org's stamped EUR, so the create-time
    // currency guard passes and this stays a payload-shape assertion.
    getConnectionMock.mockResolvedValue(connectedConn({ homeCurrency: 'EUR' }));
    stubReads({
      orgs: [{
        id: ORG_A, name: 'Acme', email: 'ap@acme.test', taxId: 'TAX-123', currencyCode: 'EUR',
        billingAddressLine1: '1 Main St', billingAddressCity: 'Springfield', billingAddressCountry: 'US',
      }],
      mappings: [orgMappingRow()],
    });
    upsertCustomerMock.mockResolvedValueOnce({ id: 'qb-new', remoteVersion: '0' });

    await syncMappedEntity(syncOrg(), runCtx);

    expect(upsertCustomerMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        displayName: 'Acme', billingEmail: 'ap@acme.test', taxId: 'TAX-123', currencyCode: 'EUR',
        billAddr: expect.objectContaining({ line1: '1 Main St', city: 'Springfield', country: 'US' }),
      }),
      null,
    );
  });

  it('clears a prior lastError and marks synced on a successful sync', async () => {
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme' }],
      mappings: [orgMappingRow({
        linkStatus: 'confirmed', remoteEntityId: 'qb-1', remoteSyncToken: '3', syncStatus: 'error', lastError: 'previous failure',
      })],
    });
    upsertCustomerMock.mockResolvedValueOnce({ id: 'qb-1', remoteVersion: '4' });

    const row = await syncMappedEntity(syncOrg(), runCtx);

    expect(row).toMatchObject({ syncStatus: 'synced', lastError: null, remoteSyncToken: '4' });
  });

  it('records sync_status=error with a sanitized message on a provider failure (e.g. a stale SyncToken) and rethrows a typed 502', async () => {
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme' }],
      mappings: [orgMappingRow({
        linkStatus: 'confirmed', remoteEntityId: 'qb-1', remoteSyncToken: '3', syncStatus: 'synced',
      })],
    });
    const staleTokenErr = Object.assign(new Error('Stale Object Error: SUPER-SECRET-UPSTREAM-BODY'), { status: 400 });
    upsertCustomerMock.mockRejectedValueOnce(staleTokenErr);

    const err: unknown = await syncMappedEntity(syncOrg(), runCtx).catch((e: unknown) => e);

    expect(err).toMatchObject({ code: 'provider_error', status: 502 });
    expect((err as Error).message).not.toContain('SUPER-SECRET-UPSTREAM-BODY');
    expect(captureExceptionMock).toHaveBeenCalled();
    const persisted = currentMappingRows.find((r) => r.id === 'm1');
    expect(persisted).toMatchObject({ syncStatus: 'error', remoteEntityId: 'qb-1' }); // prior ref survives the failure
    expect(persisted?.lastError).not.toContain('SUPER-SECRET-UPSTREAM-BODY');
  });

  it.each([
    ['quickbooks', 400, 'QuickBooks rejected the customer sync (HTTP 400)'],
    ['quickbooks', undefined, 'QuickBooks rejected the customer sync'],
    ['xero', 400, 'Xero rejected the customer sync (HTTP 400)'],
    ['xero', undefined, 'Xero rejected the customer sync'],
  ] as const)('labels the sanitized sync failure with the connection\'s provider (%s, HTTP %s) (Xero W01)', async (provider, status, expected) => {
    getConnectionMock.mockResolvedValue(connectedConn({ provider }));
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme' }],
      mappings: [orgMappingRow({ linkStatus: 'confirmed', remoteEntityId: 'qb-1', remoteSyncToken: '3', syncStatus: 'synced' })],
    });
    upsertCustomerMock.mockRejectedValueOnce(Object.assign(new Error('upstream body'), status === undefined ? {} : { status }));

    const err: unknown = await syncMappedEntity(syncOrg({ provider }), runCtx).catch((e: unknown) => e);

    expect(upsertCustomerMock).toHaveBeenCalledTimes(1);
    expect(err).toMatchObject({ code: 'provider_error', status: 502, message: expected });
    expect(currentMappingRows.find((r) => r.id === 'm1')?.lastError).toBe(expected);
  });

  // ---------------------------------------------------------------------------
  // Review round 3 — DB-context phase split (#1105 / lost-sync-state class).
  // ---------------------------------------------------------------------------

  it('refuses to run inside an ambient DB access context (the caller must close it first)', async () => {
    stubReads({ orgs: [{ id: ORG_A, name: 'Acme' }], mappings: [orgMappingRow()] });

    await expect(runCtx(() => syncMappedEntity(syncOrg(), runCtx)))
      .rejects.toThrow(/no ambient DB access context/i);
    expect(upsertCustomerMock).not.toHaveBeenCalled();
  });

  it('calls QuickBooks with NO context open, then marks the error in a FRESH one that commits before the throw', async () => {
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme' }],
      mappings: [orgMappingRow({ linkStatus: 'confirmed', remoteEntityId: 'qb-1', remoteSyncToken: '3', syncStatus: 'synced' })],
    });
    let depthAtProviderCall = -1;
    upsertCustomerMock.mockImplementationOnce(async () => {
      depthAtProviderCall = ctx.depth;
      ctx.events.push('provider');
      throw Object.assign(new Error('boom'), { status: 500 });
    });

    await expect(syncMappedEntity(syncOrg(), runCtx)).rejects.toMatchObject({ code: 'provider_error' });

    // The whole point: nothing was held across the QuickBooks call, and the
    // error marker ran in a context OPENED AFTER it — so it is a real
    // transaction that commits, not a savepoint the throw below rolls back.
    expect(depthAtProviderCall).toBe(0);
    expect(ctx.events).toEqual(['ctx:enter', 'ctx:exit', 'provider', 'ctx:enter', 'ctx:exit']);
    expect(ctx.depth).toBe(0);
  });

  it('persists a successful remote ref in its own short context, opened after the provider call', async () => {
    stubReads({ orgs: [{ id: ORG_A, name: 'Acme' }], mappings: [orgMappingRow()] });
    upsertCustomerMock.mockImplementationOnce(async () => {
      ctx.events.push('provider');
      return { id: 'qb-new', remoteVersion: '0' };
    });

    await syncMappedEntity(syncOrg(), runCtx);

    expect(ctx.events).toEqual(['ctx:enter', 'ctx:exit', 'provider', 'ctx:enter', 'ctx:exit']);
  });

  // --- create-time home-currency guard (multi-currency §11) ------------------
  //
  // QuickBooks stamps CurrencyRef at CREATE time from the realm default and it
  // is immutable afterwards, so a create whose Breeze-side currency differs
  // from the realm home currency produces a permanently unusable entity: the
  // Phase-C invoice-push guard then 409s that org forever. These prove the
  // guard fires BEFORE the provider is touched, on both entity types, and that
  // it does NOT gate an update of an already-linked entity.

  it('refuses to create a QuickBooks Customer for an org whose currency is not the realm home currency', async () => {
    getConnectionMock.mockResolvedValue(connectedConn({ homeCurrency: 'USD' }));
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme', currencyCode: 'EUR' }],
      mappings: [orgMappingRow({ linkStatus: 'create_new', remoteEntityId: null })],
    });

    const err: unknown = await syncMappedEntity(syncOrg(), runCtx).catch((e: unknown) => e);

    expect(err).toMatchObject({ code: 'currency_mismatch', status: 409 });
    expect((err as Error).message).toContain('EUR');
    expect((err as Error).message).toContain('USD');
    expect(upsertCustomerMock).not.toHaveBeenCalled();
    // A pre-flight refusal never attempted a sync, so the row must not be
    // marked errored (same rule the income_account_required guard follows).
    expect(currentMappingRows.find((r) => r.id === 'm1')).toMatchObject({ syncStatus: 'pending' });
  });

  it('refuses to create a QuickBooks Customer when the connection has no captured home currency', async () => {
    getConnectionMock.mockResolvedValue(connectedConn({ homeCurrency: null }));
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme', currencyCode: 'USD' }],
      mappings: [orgMappingRow({ linkStatus: 'create_new', remoteEntityId: null })],
    });

    await expect(syncMappedEntity(syncOrg(), runCtx)).rejects.toMatchObject({ code: 'currency_mismatch', status: 409 });
    expect(upsertCustomerMock).not.toHaveBeenCalled();
  });

  it('creates a QuickBooks Customer when the org currency matches the realm home currency', async () => {
    getConnectionMock.mockResolvedValue(connectedConn({ homeCurrency: 'usd' })); // case-insensitive
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme', currencyCode: 'USD' }],
      mappings: [orgMappingRow({ linkStatus: 'create_new', remoteEntityId: null })],
    });
    upsertCustomerMock.mockResolvedValueOnce({ id: 'qb-new', remoteVersion: '0' });

    await expect(syncMappedEntity(syncOrg(), runCtx)).resolves.toMatchObject({ remoteEntityId: 'qb-new', syncStatus: 'synced' });
    expect(upsertCustomerMock).toHaveBeenCalled();
  });

  describe('the connection is re-read right before the provider write', () => {
    const linkedOrg = () => stubReads({
      orgs: [{ id: ORG_A, name: 'Acme', currencyCode: 'USD' }],
      mappings: [orgMappingRow({ linkStatus: 'confirmed', remoteEntityId: 'qb-1', remoteSyncToken: '3' })],
    });

    it('stops the write when the connection is disconnected while the sync is in flight', async () => {
      linkedOrg();
      // The token step runs after the prep read; the operator disconnects then.
      getValidAccessTokenMock.mockImplementationOnce(async () => {
        getConnectionMock.mockResolvedValue(null);
        return 'still-fresh-token';
      });

      await expect(syncMappedEntity(syncOrg(), runCtx)).rejects.toMatchObject({ code: 'not_connected', status: 404 });
      expect(upsertCustomerMock).not.toHaveBeenCalled();
    });

    it('stops the write when the connection was replaced by a new one mid-sync', async () => {
      linkedOrg();
      getValidAccessTokenMock.mockImplementationOnce(async () => {
        getConnectionMock.mockResolvedValue(connectedConn({ id: 'c-new' }));
        return 'still-fresh-token';
      });

      await expect(syncMappedEntity(syncOrg(), runCtx)).rejects.toMatchObject({ code: 'not_connected' });
      expect(upsertCustomerMock).not.toHaveBeenCalled();
    });

    it('stops the write when the connection needs reconnecting by then', async () => {
      linkedOrg();
      getValidAccessTokenMock.mockImplementationOnce(async () => {
        getConnectionMock.mockResolvedValue(connectedConn({ status: 'reauth_required' }));
        return 'still-fresh-token';
      });

      await expect(syncMappedEntity(syncOrg(), runCtx)).rejects.toMatchObject({ code: 'reauth_required', status: 409 });
      expect(upsertCustomerMock).not.toHaveBeenCalled();
    });

    it('stops the write when the same connection was reconnected to another company mid-sync', async () => {
      linkedOrg();
      // A same-provider reconnect updates the partner's row in place: same id,
      // still connected, but a different company behind it.
      getValidAccessTokenMock.mockImplementationOnce(async () => {
        getConnectionMock.mockResolvedValue(connectedConn({ realmId: 'r2', realmIdFingerprint: 'fp1:k1:bb02' }));
        return 'still-fresh-token';
      });

      await expect(syncMappedEntity(syncOrg(), runCtx)).rejects.toMatchObject({ code: 'not_connected', status: 404 });
      expect(upsertCustomerMock).not.toHaveBeenCalled();
    });

    it('stops the write when the same connection was reconnected to another environment mid-sync', async () => {
      linkedOrg();
      getValidAccessTokenMock.mockImplementationOnce(async () => {
        getConnectionMock.mockResolvedValue(connectedConn({ environment: 'production' }));
        return 'still-fresh-token';
      });

      await expect(syncMappedEntity(syncOrg(), runCtx)).rejects.toMatchObject({ code: 'not_connected', status: 404 });
      expect(upsertCustomerMock).not.toHaveBeenCalled();
    });

    it('stops the write when the company changed and neither side has a fingerprint to compare', async () => {
      getConnectionMock.mockResolvedValue(connectedConn({ realmIdFingerprint: null }));
      linkedOrg();
      getValidAccessTokenMock.mockImplementationOnce(async () => {
        getConnectionMock.mockResolvedValue(connectedConn({ realmId: 'r2', realmIdFingerprint: null }));
        return 'still-fresh-token';
      });

      await expect(syncMappedEntity(syncOrg(), runCtx)).rejects.toMatchObject({ code: 'not_connected', status: 404 });
      expect(upsertCustomerMock).not.toHaveBeenCalled();
    });

    it('stops the write when the fallback realm read cannot decrypt the row', async () => {
      linkedOrg();
      // The fingerprints differ (a key rotation, or another company), so the
      // re-read falls back to the decrypted realm; that read fails. A doubt
      // about which company the row points at must stop the write.
      getValidAccessTokenMock.mockImplementationOnce(async () => {
        resolveActiveConnectionMock
          .mockResolvedValueOnce(connectedConn({ realmIdFingerprint: 'fp1:k2:cc03' }))
          .mockRejectedValueOnce(new Error('Failed to decrypt the stored value'));
        return 'still-fresh-token';
      });

      await expect(syncMappedEntity(syncOrg(), runCtx)).rejects.toThrow();
      expect(upsertCustomerMock).not.toHaveBeenCalled();
    });

    it('stops the write when only the captured side has a fingerprint and the company changed', async () => {
      linkedOrg();
      getValidAccessTokenMock.mockImplementationOnce(async () => {
        getConnectionMock.mockResolvedValue(connectedConn({ realmId: 'r2', realmIdFingerprint: null }));
        return 'still-fresh-token';
      });

      await expect(syncMappedEntity(syncOrg(), runCtx)).rejects.toMatchObject({ code: 'not_connected', status: 404 });
      expect(upsertCustomerMock).not.toHaveBeenCalled();
    });

    it('stops the write when only the current row has a fingerprint and the company changed', async () => {
      getConnectionMock.mockResolvedValue(connectedConn({ realmIdFingerprint: null }));
      linkedOrg();
      getValidAccessTokenMock.mockImplementationOnce(async () => {
        getConnectionMock.mockResolvedValue(connectedConn({ realmId: 'r2', realmIdFingerprint: 'fp1:k1:bb02' }));
        return 'still-fresh-token';
      });

      await expect(syncMappedEntity(syncOrg(), runCtx)).rejects.toMatchObject({ code: 'not_connected', status: 404 });
      expect(upsertCustomerMock).not.toHaveBeenCalled();
    });

    it('still writes when only the fingerprint key changed for the same company', async () => {
      linkedOrg();
      // A key rotation re-fingerprints the same realm under the new key.
      getValidAccessTokenMock.mockImplementationOnce(async () => {
        getConnectionMock.mockResolvedValue(connectedConn({ realmIdFingerprint: 'fp1:k2:cc03' }));
        return 'still-fresh-token';
      });
      upsertCustomerMock.mockResolvedValueOnce({ id: 'qb-1', remoteVersion: '4' });

      await expect(syncMappedEntity(syncOrg(), runCtx)).resolves.toMatchObject({ remoteEntityId: 'qb-1', syncStatus: 'synced' });
      expect(upsertCustomerMock).toHaveBeenCalledOnce();
    });

    it('writes when the connection is still connected, outside any DB context', async () => {
      linkedOrg();
      upsertCustomerMock.mockImplementationOnce(async () => {
        expect(ctx.depth).toBe(0);
        return { id: 'qb-1', remoteVersion: '4' };
      });

      await expect(syncMappedEntity(syncOrg(), runCtx)).resolves.toMatchObject({ remoteEntityId: 'qb-1', syncStatus: 'synced' });
      expect(upsertCustomerMock).toHaveBeenCalledOnce();
    });
  });

  it('still updates an already-linked Customer whose currency differs from the realm (CurrencyRef is fixed at create)', async () => {
    getConnectionMock.mockResolvedValue(connectedConn({ homeCurrency: 'USD' }));
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme', currencyCode: 'EUR' }],
      mappings: [orgMappingRow({ linkStatus: 'confirmed', remoteEntityId: 'qb-1', remoteSyncToken: '3' })],
    });
    upsertCustomerMock.mockResolvedValueOnce({ id: 'qb-1', remoteVersion: '4' });

    await expect(syncMappedEntity(syncOrg(), runCtx)).resolves.toMatchObject({ remoteEntityId: 'qb-1', syncStatus: 'synced' });
    expect(upsertCustomerMock).toHaveBeenCalled();
  });

  it('refuses to create a QuickBooks Item priced in a currency other than the realm home currency', async () => {
    getConnectionMock.mockResolvedValue(connectedConn({ homeCurrency: 'USD' }));
    stubReads({
      items: [{ id: ITEM_A, name: 'Managed Service', sku: 'MS-1' }],
      mappings: [itemMappingRow({ linkStatus: 'create_new', remoteEntityId: null })],
      partnerCurrency: 'EUR',
      itemPrices: [{ itemId: ITEM_A, currencyCode: 'EUR', unitPrice: '125.50' }],
    });

    await expect(syncMappedEntity(syncCatalogItem(), runCtx)).rejects.toMatchObject({ code: 'currency_mismatch', status: 409 });
    expect(upsertItemMock).not.toHaveBeenCalled();
  });

  it('still updates an already-linked Item whose partner currency differs from the realm', async () => {
    getConnectionMock.mockResolvedValue(connectedConn({ homeCurrency: 'USD' }));
    stubReads({
      items: [{ id: ITEM_A, name: 'Managed Service', sku: 'MS-1' }],
      mappings: [itemMappingRow({ linkStatus: 'confirmed', remoteEntityId: 'qb-item-1', remoteSyncToken: '2' })],
      partnerCurrency: 'EUR',
      itemPrices: [{ itemId: ITEM_A, currencyCode: 'EUR', unitPrice: '125.50' }],
    });
    upsertItemMock.mockResolvedValueOnce({ id: 'qb-item-1', remoteVersion: '3' });

    await expect(syncMappedEntity(syncCatalogItem(), runCtx)).resolves.toMatchObject({ syncStatus: 'synced' });
  });

  it('surfaces a non-retry-safe error with the remote id in Sentry metadata when persisting a successful remote create fails', async () => {
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme' }],
      mappings: [orgMappingRow({ linkStatus: 'create_new', remoteEntityId: null })],
    });
    upsertCustomerMock.mockResolvedValueOnce({ id: 'qb-created', remoteVersion: '0' });
    // Simulate the mapping row vanishing between read and write (0 rows on the
    // persist UPDATE) — the remote entity now exists in QuickBooks but Breeze
    // could not record it, so a blind retry risks a duplicate QBO Customer.
    updateMock.mockImplementationOnce(() => ({
      set: () => ({ where: () => ({ returning: () => Promise.resolve([]) }) }),
    }));

    const err: unknown = await syncMappedEntity(syncOrg(), runCtx).catch((e: unknown) => e);

    expect(err).toMatchObject({ code: 'record_failed', status: 502 });
    expect(currentMappingRows[0]).toMatchObject({ syncStatus: 'error', lastError: (err as Error).message });
    expect((err as Error).message).toContain('qb-created');
    expect((err as Error).message.toLowerCase()).toContain('do not retry');
    expect(captureExceptionMock).toHaveBeenCalledWith(
      expect.any(Error), undefined, expect.objectContaining({ remote_entity_id: 'qb-created' }),
    );
  });
});

describe('resolveConnection targets (Xero W01)', () => {
  it('no target: returns the partner\'s active connection whatever its provider', async () => {
    resolveActiveConnectionMock.mockResolvedValue(connectedConn({ id: 'c1', provider: 'quickbooks' }));
    const { resolveConnection } = await import('./accountingMappingService');
    await expect(resolveConnection('p1')).resolves.toMatchObject({ id: 'c1' });
  });

  it('provider target that does not match the active connection is not_connected, named after the TARGET provider', async () => {
    resolveActiveConnectionMock.mockResolvedValue(connectedConn({ id: 'c1', provider: 'quickbooks' }));
    const { resolveConnection } = await import('./accountingMappingService');
    await expect(resolveConnection('p1', { provider: 'xero' })).rejects.toMatchObject({
      code: 'not_connected', status: 404, message: 'Xero is not connected for this partner',
    });
  });

  it('connectionId target that no longer matches the active row is not_connected (the destination is never reinterpreted)', async () => {
    resolveActiveConnectionMock.mockResolvedValue(connectedConn({ id: 'c-new', provider: 'quickbooks' }));
    const { resolveConnection } = await import('./accountingMappingService');
    await expect(resolveConnection('p1', { connectionId: 'c-old' })).rejects.toMatchObject({ code: 'not_connected' });
  });

  describe('a connectionId target that carries the company a job was verified against', () => {
    const verified = { provider: 'quickbooks', environment: 'sandbox', realmId: 'r1' } as const;

    it('resolves while the connection still points at that company', async () => {
      resolveActiveConnectionMock.mockResolvedValue(connectedConn());
      const { resolveConnection } = await import('./accountingMappingService');
      await expect(resolveConnection('p1', { connectionId: 'c1', destination: verified })).resolves.toMatchObject({ id: 'c1' });
    });

    it.each([
      ['another company (same row, reconnected in place)', { realmId: 'r2', realmIdFingerprint: 'fp1:k1:bb02' }],
      ['another environment', { environment: 'production' }],
      ['another provider', { provider: 'xero' }],
    ])('is not_connected once the same row points at %s', async (_case, moved) => {
      resolveActiveConnectionMock.mockResolvedValue(connectedConn(moved));
      const { resolveConnection } = await import('./accountingMappingService');
      await expect(resolveConnection('p1', { connectionId: 'c1', destination: verified }))
        .rejects.toMatchObject({ code: 'not_connected', status: 404 });
    });
  });

  it('no row at all keeps the QuickBooks wording for a quickbooks route and a neutral one otherwise', async () => {
    resolveActiveConnectionMock.mockResolvedValue(null);
    const { resolveConnection } = await import('./accountingMappingService');
    await expect(resolveConnection('p1', { provider: 'quickbooks' })).rejects.toMatchObject({ message: 'QuickBooks is not connected for this partner' });
    await expect(resolveConnection('p1')).rejects.toMatchObject({ message: 'No accounting system is connected for this partner' });
  });

  it('reauth_required keeps its exact QuickBooks message', async () => {
    resolveActiveConnectionMock.mockResolvedValue(connectedConn({ provider: 'quickbooks', status: 'reauth_required' }));
    const { resolveConnection } = await import('./accountingMappingService');
    await expect(resolveConnection('p1')).rejects.toMatchObject({ code: 'reauth_required', message: 'QuickBooks needs to be reconnected' });
  });
});

// ---------------------------------------------------------------------------
// Rate limiting (Xero W01 Task 14): a provider throttle is `rate_limited`/429
// with retryAfterMs — never the generic provider_error/502, never a Sentry
// event — so routes answer 429 + Retry-After and workers delay the job.
// ---------------------------------------------------------------------------

describe('rate limiting (Xero W01 Task 14)', () => {
  const throttle = (retryAfterMs?: number) => new AccountingProviderError({
    kind: 'rate_limited', provider: 'quickbooks', operation: 'QuickBooks customer query', httpStatus: 429, retryAfterMs,
    logBody: 'SUPER-SECRET-UPSTREAM-BODY',
  });

  it('a throttled provider list call is rate_limited 429 with retryAfterMs, not provider_error, and raises no Sentry event', async () => {
    listRemoteCustomersMock.mockRejectedValue(throttle(30_000));

    const err: unknown = await listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(AccountingMappingError);
    expect(err).toMatchObject({ code: 'rate_limited', status: 429, retryAfterMs: 30_000 });
    expect((err as Error).message).toBe('QuickBooks is rate limiting requests; try again shortly');
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it('a throttled token refresh is re-typed rate_limited 429 (default 60s when no Retry-After)', async () => {
    getValidAccessTokenMock.mockRejectedValue(throttle());

    await expect(listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx))
      .rejects.toMatchObject({ code: 'rate_limited', status: 429, retryAfterMs: 60_000 });
  });

  it('a throttled upsert follows the transient persistence path (row marked error) minus Sentry, and throws rate_limited', async () => {
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme' }],
      mappings: [orgMappingRow({ linkStatus: 'confirmed', remoteEntityId: 'qb-1', remoteSyncToken: '3', syncStatus: 'synced' })],
    });
    upsertCustomerMock.mockRejectedValueOnce(throttle(12_000));

    const err: unknown = await syncMappedEntity(syncOrg(), runCtx).catch((e: unknown) => e);

    expect(err).toMatchObject({ code: 'rate_limited', status: 429, retryAfterMs: 12_000 });
    expect(captureExceptionMock).not.toHaveBeenCalled();
    const persisted = currentMappingRows.find((r) => r.id === 'm1');
    expect(persisted).toMatchObject({
      syncStatus: 'error', remoteEntityId: 'qb-1', lastError: 'QuickBooks is rate limiting requests; sync again if this does not clear shortly',
    });
    // The Redis sync lease is released, so the delayed retry is not refused sync_in_progress.
    expect(redisMock.eval).toHaveBeenCalledWith(expect.stringContaining("redis.call('del'"), 1, expect.any(String), expect.any(String));
  });

  it('callProviderOrThrow passes an already-typed rate_limited AccountingMappingError through unchanged', async () => {
    const typed = new AccountingMappingError('rate_limited', 429, 'QuickBooks is rate limiting requests; try again shortly', { retryAfterMs: 9_000 });
    listRemoteCustomersMock.mockRejectedValue(typed);

    const err: unknown = await listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx)
      .catch((e: unknown) => e);

    expect(err).toBe(typed);
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it('callProviderOrThrow still wraps any OTHER AccountingMappingError as provider_error 502 (unchanged)', async () => {
    listRemoteCustomersMock.mockRejectedValue(new AccountingMappingError('sync_in_progress', 409, 'busy'));

    await expect(listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx))
      .rejects.toMatchObject({ code: 'provider_error', status: 502 });
    expect(captureExceptionMock).toHaveBeenCalled();
  });

  // ---- F1/F2 (PR #7197 review): source carried + truthful wording + cause ----
  const sourced = (throttleSource: 'local' | 'limiter_unavailable') => new AccountingProviderError({
    kind: 'rate_limited', provider: 'quickbooks', operation: 'QuickBooks customer query', retryAfterMs: 5_000, throttleSource,
  });

  it('a LOCAL throttle on a provider list call is worded as Breeze pacing, with source and cause', async () => {
    const original = sourced('local');
    listRemoteCustomersMock.mockRejectedValue(original);

    const err = await listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx)
      .catch((e: unknown) => e) as AccountingMappingError;

    expect(err).toMatchObject({
      code: 'rate_limited', status: 429, throttleSource: 'local', message: 'Breeze is pacing requests to QuickBooks; try again shortly',
    });
    expect(err.cause).toBe(original);
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it('a limiter_unavailable throttle on the token refresh is worded as Breeze\'s, with source and cause', async () => {
    const original = sourced('limiter_unavailable');
    getValidAccessTokenMock.mockRejectedValue(original);

    const err = await listMappingProposals({ partnerId: PARTNER, provider: 'quickbooks', entityType: 'org' }, runCtx)
      .catch((e: unknown) => e) as AccountingMappingError;

    expect(err).toMatchObject({
      code: 'rate_limited', throttleSource: 'limiter_unavailable', message: 'Breeze could not reach its rate limiter; try again shortly',
    });
    expect(err.cause).toBe(original);
  });

  it('a LOCAL throttle on upsert persists the Breeze-pacing marker and throws with source and cause', async () => {
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme' }],
      mappings: [orgMappingRow({ linkStatus: 'confirmed', remoteEntityId: 'qb-1', remoteSyncToken: '3', syncStatus: 'synced' })],
    });
    const original = sourced('local');
    upsertCustomerMock.mockRejectedValueOnce(original);

    const err = await syncMappedEntity(syncOrg(), runCtx).catch((e: unknown) => e) as AccountingMappingError;

    const message = 'Breeze is pacing requests to QuickBooks; sync again if this does not clear shortly';
    expect(err).toMatchObject({ code: 'rate_limited', throttleSource: 'local', message });
    expect(err.cause).toBe(original);
    expect(currentMappingRows.find((r) => r.id === 'm1')).toMatchObject({ syncStatus: 'error', lastError: message });
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it('AccountingMappingError carries retryAfterMs only when given', () => {
    expect(new AccountingMappingError('rate_limited', 429, 'x', { retryAfterMs: 1_000 }).retryAfterMs).toBe(1_000);
    expect(new AccountingMappingError('provider_error', 502, 'x').retryAfterMs).toBeUndefined();
  });
});

describe('provider refusals the user resolves (Xero W03)', () => {
  const refusal = (providerCode: string) =>
    new AccountingProviderError({ kind: 'validation', provider: 'xero', operation: 'Xero contact update', httpStatus: 400, providerCode });

  beforeEach(() => {
    getConnectionMock.mockResolvedValue(connectedConn({ provider: 'xero' }));
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme' }],
      mappings: [orgMappingRow({ linkStatus: 'confirmed', remoteEntityId: 'xc-1', remoteSyncToken: null, syncStatus: 'synced' })],
    });
  });

  it('duplicate_name on a CREATE → 409 link-instead advice with the name in details, persisted, no Sentry (Review Focus 2)', async () => {
    // No remote ref yet: Breeze was creating, so linking to the existing record is the right advice.
    stubReads({
      orgs: [{ id: ORG_A, name: 'Acme' }],
      mappings: [orgMappingRow({ linkStatus: 'create_new', remoteEntityId: null, remoteSyncToken: null })],
    });
    upsertCustomerMock.mockRejectedValueOnce(refusal('duplicate_name'));
    const err: unknown = await syncMappedEntity(syncOrg({ provider: 'xero' }), runCtx).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'duplicate_name', status: 409, details: { remoteName: 'Acme' },
      message: 'Xero already has a customer named "Acme" — link this organization to it instead of creating a new one',
    });
    expect(captureExceptionMock).not.toHaveBeenCalled();
    expect(currentMappingRows.find((r) => r.id === 'm1')).toMatchObject({ syncStatus: 'error', lastError: (err as Error).message });
  });

  it('duplicate_name on an UPDATE → 409 rename advice, NO details (a Link-it would orphan the linked record)', async () => {
    // beforeEach's row is already linked to xc-1: the rename collided with a different, unlinked contact.
    upsertCustomerMock.mockRejectedValueOnce(refusal('duplicate_name'));
    const err: unknown = await syncMappedEntity(syncOrg({ provider: 'xero' }), runCtx).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'duplicate_name', status: 409,
      message: 'Xero already has a different customer named "Acme" — rename this organization or that Xero customer, then sync again',
    });
    expect((err as AccountingMappingError).details).toBeUndefined();
    expect(captureExceptionMock).not.toHaveBeenCalled();
    expect(currentMappingRows.find((r) => r.id === 'm1')).toMatchObject({ syncStatus: 'error', lastError: (err as Error).message });
  });

  it('remote_archived → 409 remote_archived', async () => {
    upsertCustomerMock.mockRejectedValueOnce(refusal('remote_archived'));
    const err: unknown = await syncMappedEntity(syncOrg({ provider: 'xero' }), runCtx).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'remote_archived', status: 409,
      message: 'The Xero customer for "Acme" is archived — restore it in Xero, then sync again',
    });
    expect(captureExceptionMock).not.toHaveBeenCalled();
    expect(currentMappingRows.find((r) => r.id === 'm1')).toMatchObject({ syncStatus: 'error', lastError: (err as Error).message });
  });

  it('remote_missing → 409 remote_missing (a mapped record deleted in the provider)', async () => {
    upsertCustomerMock.mockRejectedValueOnce(new AccountingProviderError({ kind: 'not_found', provider: 'xero', operation: 'Xero contact update', httpStatus: 404, providerCode: 'remote_missing' }));
    await expect(syncMappedEntity(syncOrg({ provider: 'xero' }), runCtx)).rejects.toMatchObject({
      code: 'remote_missing', status: 409,
      message: 'The Xero customer linked to "Acme" no longer exists — unlink it and map it again',
    });
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it('a bare not_found (e.g. QuickBooks 610) is still the sanitized 502 — QuickBooks unchanged', async () => {
    getConnectionMock.mockResolvedValue(connectedConn({ provider: 'quickbooks' }));
    upsertCustomerMock.mockRejectedValueOnce(new AccountingProviderError({ kind: 'not_found', provider: 'quickbooks', operation: 'QuickBooks customer upsert', httpStatus: 400, providerCode: '610' }));
    await expect(syncMappedEntity(syncOrg(), runCtx)).rejects.toMatchObject({ code: 'provider_error', status: 502 });
  });

  it('duplicate_key (two provider records claim this item) → 409 mapping_conflict', async () => {
    upsertCustomerMock.mockRejectedValueOnce(refusal('duplicate_key'));
    await expect(syncMappedEntity(syncOrg({ provider: 'xero' }), runCtx)).rejects.toMatchObject({ code: 'mapping_conflict', status: 409 });
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it('insufficient_scope → 409 provider_permission (Review Focus 5)', async () => {
    upsertCustomerMock.mockRejectedValueOnce(refusal('insufficient_scope'));
    await expect(syncMappedEntity(syncOrg({ provider: 'xero' }), runCtx)).rejects.toMatchObject({
      code: 'provider_permission', status: 409,
      message: 'Xero did not grant Breeze access to this data — reconnect Xero and approve every requested permission',
    });
  });

  // #7292: a provider 400 validation verdict with no neutral refusal code was a
  // retryable 502 — five attempts, five Sentry events, none of which could succeed.
  it('a QuickBooks validation fault (e.g. 6240 duplicate name) is a terminal 409 provider_rejected, reported once (#7292)', async () => {
    getConnectionMock.mockResolvedValue(connectedConn({ provider: 'quickbooks' }));
    const qboErr = new AccountingProviderError({
      kind: 'validation', provider: 'quickbooks', operation: 'QuickBooks customer upsert', httpStatus: 400,
      providerCode: '6240', providerMessage: 'Duplicate Name Exists Error',
    });
    upsertCustomerMock.mockRejectedValueOnce(qboErr);
    const err: unknown = await syncMappedEntity(syncOrg(), runCtx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AccountingMappingError);
    expect(err).toMatchObject({
      code: 'provider_rejected', status: 409,
      message: 'QuickBooks rejected the customer sync (HTTP 400: Duplicate Name Exists Error) — check this organization\'s details in Breeze, then sync again',
    });
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(captureExceptionMock).toHaveBeenCalledWith(qboErr, undefined, expect.objectContaining({ service: 'accountingMappingService' }));
    expect(currentMappingRows.find((r) => r.id === 'm1')).toMatchObject({ syncStatus: 'error', lastError: (err as Error).message });
  });

  it('a code-less Xero 400 validation error (e.g. a name of only "<>") is a terminal 409 provider_rejected (#7292)', async () => {
    upsertCustomerMock.mockRejectedValueOnce(new AccountingProviderError({
      kind: 'validation', provider: 'xero', operation: 'Xero contact update', httpStatus: 400,
      providerMessage: 'The Name field is mandatory.',
    }));
    const err: unknown = await syncMappedEntity(syncOrg({ provider: 'xero' }), runCtx).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'provider_rejected', status: 409,
      message: 'Xero rejected the customer sync (HTTP 400: The Name field is mandatory.) — check this organization\'s details in Breeze, then sync again',
    });
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(currentMappingRows.find((r) => r.id === 'm1')).toMatchObject({ syncStatus: 'error', lastError: (err as Error).message });
  });

  it('a code-less catalog-item validation error names the catalog item (#7292)', async () => {
    getConnectionMock.mockResolvedValue(connectedConn({ provider: 'quickbooks' }));
    stubReads({
      items: [{ id: ITEM_A, name: 'Managed Service', sku: 'MS-1' }],
      mappings: [itemMappingRow({ linkStatus: 'confirmed', remoteEntityId: 'qb-item-1', remoteSyncToken: '2' })],
      itemPrices: [{ itemId: ITEM_A, currencyCode: 'USD', unitPrice: '125.50' }],
    });
    upsertItemMock.mockRejectedValueOnce(new AccountingProviderError({
      kind: 'validation', provider: 'quickbooks', operation: 'QuickBooks item upsert', httpStatus: 400,
    }));
    await expect(syncMappedEntity(syncCatalogItem(), runCtx)).rejects.toMatchObject({
      code: 'provider_rejected', status: 409,
      message: 'QuickBooks rejected the item sync (HTTP 400) — check this catalog item\'s details in Breeze, then sync again',
    });
  });

  it.each([
    ['a 5xx', new AccountingProviderError({ kind: 'transient', provider: 'xero', operation: 'Xero contact update', httpStatus: 503 })],
    ['a timeout (no status)', new AccountingProviderError({ kind: 'transient', provider: 'xero', operation: 'Xero contact update' })],
    ['a validation error with no HTTP status (a local guard, not a provider verdict)', new AccountingProviderError({ kind: 'validation', provider: 'xero', operation: 'call context' })],
    ['a raw 400 that is not a typed provider error', Object.assign(new Error('upstream body'), { status: 400 })],
  ])('%s stays the retryable 502 provider_error (#7292)', async (_label, providerErr) => {
    upsertCustomerMock.mockRejectedValueOnce(providerErr);
    await expect(syncMappedEntity(syncOrg({ provider: 'xero' }), runCtx)).rejects.toMatchObject({ code: 'provider_error', status: 502 });
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  });

  it('a listing refused for scope → 409 provider_permission, not a 502', async () => {
    listRemoteItemsMock.mockRejectedValueOnce(refusal('insufficient_scope'));
    await expect(listMappingProposals({ partnerId: PARTNER, provider: 'xero', entityType: 'catalog_item' }, runCtx))
      .rejects.toMatchObject({ code: 'provider_permission', status: 409 });
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });
});

describe('confirm reads one record when the provider can (Xero W03)', () => {
  it('uses getRemoteCustomer instead of listing every customer', async () => {
    const getRemoteCustomer = vi.fn().mockResolvedValue({ id: 'xc-1', displayName: 'Acme', remoteVersion: '2026-09-27T10:00:00.000Z', currencyCode: 'GBP' });
    providerExtras.getRemoteCustomer = getRemoteCustomer;
    stubReads({ orgs: [{ id: ORG_A, name: 'Acme' }] });
    const row = await saveMappingDecision(confirmOrg('xc-1'), runCtx);
    expect(getRemoteCustomer).toHaveBeenCalledWith(expect.objectContaining({ id: expect.any(String) }), 'xc-1');
    expect(listRemoteCustomersMock).not.toHaveBeenCalled();
    expect(row).toMatchObject({ remoteEntityId: 'xc-1', remoteSyncToken: '2026-09-27T10:00:00.000Z', remoteCurrencyCode: 'GBP' });
  });
  it('a null single read is entity_not_found (404)', async () => {
    providerExtras.getRemoteCustomer = vi.fn().mockResolvedValue(null);
    stubReads({ orgs: [{ id: ORG_A, name: 'Acme' }] });
    await expect(saveMappingDecision(confirmOrg('xc-9'), runCtx)).rejects.toMatchObject({ code: 'entity_not_found', status: 404 });
  });
  it('uses getRemoteItem for a catalog item', async () => {
    const getRemoteItem = vi.fn().mockResolvedValue({ id: 'xi-1', displayName: 'Widget', remoteVersion: '2026-09-27T10:00:00.000Z' });
    providerExtras.getRemoteItem = getRemoteItem;
    stubReads({ items: [{ id: ITEM_A, name: 'Widget', sku: 'W-1' }] });
    await saveMappingDecision({
      partnerId: PARTNER, provider: 'quickbooks', breezeEntityType: 'catalog_item', breezeEntityId: ITEM_A, decision: 'confirmed', remoteEntityId: 'xi-1',
    }, runCtx);
    expect(getRemoteItem).toHaveBeenCalledWith(expect.anything(), 'xi-1');
    expect(listRemoteItemsMock).not.toHaveBeenCalled();
  });
});

describe('operator messages name the connected provider (Xero W03)', () => {
  it('entity_not_found names Xero for a Xero connection', async () => {
    getConnectionMock.mockResolvedValue(connectedConn({ provider: 'xero' }));
    stubReads({ orgs: [{ id: ORG_A, name: 'Acme' }] });
    listRemoteCustomersMock.mockResolvedValue([]);
    await expect(saveMappingDecision(confirmOrg('xc-9', { provider: 'xero' }), runCtx))
      .rejects.toMatchObject({ code: 'entity_not_found', message: 'Xero Customer xc-9 was not found' });
  });
  it('no string literal in the mapping or import service names QuickBooks', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    for (const file of ['accountingMappingService.ts', 'accountingCustomerImport.ts']) {
      const code = readFileSync(join(__dirname, file), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/.*$/gm, '$1');
      expect({ file, hits: code.match(/.*QuickBooks.*/g) ?? [] }).toEqual({ file, hits: [] });
    }
  });
});
