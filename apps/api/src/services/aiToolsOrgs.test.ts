const { ensureDefaultProfile } = vi.hoisted(() => ({ ensureDefaultProfile: vi.fn(async () => ({ id: 'default-profile' })) }));
vi.mock('./billingProfileService', () => ({ ensureDefaultProfile }));
import { notHoldingOrgCondition, notInHoldingOrgCondition } from './unassignedPool/selectorPredicate';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn() },
}));
const { managedOrgRefusal } = vi.hoisted(() => ({
  managedOrgRefusal: vi.fn(async (_orgId: string): Promise<{ error: string; code: string } | null> => null),
}));
vi.mock('./unassignedPool/protectedOrg', () => ({ managedOrgRefusal }));
vi.mock('./auditEvents', () => ({
  writeAuditEvent: vi.fn(),
  requestLikeFromSnapshot: vi.fn(() => ({})),
}));
// One ordered log of the revocation's transaction boundaries and the status
// write, so a test can say whether the status is written before or after the
// revocation commits.
const txLog = vi.hoisted(() => [] as string[]);
vi.mock('./tenantLifecycle', () => ({
  revokeOrganizationTenantAccess: vi.fn(async () => {
    txLog.push('revocation begins');
    txLog.push('revocation commits');
    return undefined;
  }),
  // The status write runs inside the revocation's transaction: the double runs
  // the callback it is handed between the two boundaries.
  revokeOrganizationTenantAccessAroundStatusChange: vi.fn(
    async (_orgId: string, applyStatusChange: () => Promise<unknown>) => {
      txLog.push('revocation begins');
      const statusChange = await applyStatusChange();
      txLog.push('revocation commits');
      return { statusChange, revocation: statusChange === undefined ? null : {} };
    }
  ),
  restoreOrganizationTenantAccess: vi.fn(async () => undefined),
}));
vi.mock('./tenantOffboarding', () => ({
  // #3996 — the status write is composed INTO the abort's transaction, so the
  // double here must actually run the callback it is handed (a stub returning
  // a canned result would make every update_org status test see no org row).
  abortOrganizationOffboardingAroundStatusChange: vi.fn(
    async (_orgId: string, applyStatusChange: () => Promise<unknown>) => {
      const statusChange = await applyStatusChange();
      txLog.push('status write');
      return { statusChange, abort: { aborted: false, uninstallsCancelled: 0 } };
    }
  ),
}));
// add_contact delegates to the shared contact CRUD service (#3258) rather than
// writing `contacts` directly — createContact's own correctness (trimming,
// role validation, site-in-org check, primary demotion/reprojection) is
// already covered by services/contacts/crud.test.ts, so here it is mocked at
// the boundary and these tests only assert the AI-tool WIRING: tenancy,
// input shaping, error-code surfacing, and audit parity with create_site.
// ContactValidationError is kept real so `instanceof` in the handler works.
vi.mock('./contacts/crud', async (orig) => {
  const actual = await orig<typeof import('./contacts/crud')>();
  return { ...actual, createContact: vi.fn() };
});
// The caller's live permission set, for the scheduled-report recipient rule.
const CALLER_PERMS = vi.hoisted(() => ({ permissions: [{ resource: 'reports', action: 'export' }] }));
vi.mock('./aiToolCallerPermissions', () => ({ aiCallerPermissions: vi.fn(async () => CALLER_PERMS) }));

import { and, eq, ilike, inArray, isNull, ne } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { organizations, sites } from '../db/schema';
import { writeAuditEvent } from './auditEvents';
import {
  revokeOrganizationTenantAccess,
  revokeOrganizationTenantAccessAroundStatusChange,
  restoreOrganizationTenantAccess,
} from './tenantLifecycle';
import { abortOrganizationOffboardingAroundStatusChange } from './tenantOffboarding';
import { registerOrgTools, slugifyOrgName, generateUniqueOrgSlug } from './aiToolsOrgs';
import { createContact, ContactValidationError } from './contacts/crud';
import { ContactReceivesScheduledReportsError } from './contacts/reportRecipientAddress';
import type { AiTool } from './aiTools';
import type { AuthContext } from '../middleware/auth';
import { validateToolInput } from './aiToolSchemas';

const mockCreateContact = createContact as unknown as ReturnType<typeof vi.fn>;

const mockDb = db as unknown as {
  select: ReturnType<typeof vi.fn>;
  insert: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
};

const ORG_1 = '11111111-1111-4111-8111-111111111111';
const ORG_2 = '22222222-2222-4222-8222-222222222222';
const OTHER_ORG = '99999999-9999-4999-8999-999999999999';
const SITE_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SITE_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PARTNER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

// ── DB chain mocks ───────────────────────────────────────────────────────────
// Select chains in this file are awaited at three different depths:
//   orgs list  → from().where().orderBy().limit()
//   sites list → from().where().orderBy()          (no limit)
//   slug read  → from().where()                    (awaited directly)
// One thenable chain object covers all three; results are consumed FIFO.
const selectQueue: unknown[][] = [];
const insertQueue: unknown[][] = [];
const updateQueue: unknown[][] = [];
const whereSpy = vi.fn();
const insertValuesSpy = vi.fn();
const updateSetSpy = vi.fn();

function makeSelectChain() {
  let consumed: unknown[] | null = null;
  const rows = () => {
    if (consumed === null) consumed = selectQueue.shift() ?? [];
    return consumed;
  };
  const chain: Record<string, unknown> = {};
  chain.from = vi.fn(() => chain);
  chain.where = vi.fn((cond: unknown) => {
    whereSpy(cond);
    return chain;
  });
  chain.orderBy = vi.fn(() => chain);
  chain.limit = vi.fn(() => chain);
  chain.offset = vi.fn(() => Promise.resolve(rows()));
  chain.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
    Promise.resolve(rows()).then(res, rej);
  return chain;
}

function primeDb() {
  mockDb.select.mockImplementation(() => makeSelectChain());
  mockDb.insert.mockImplementation((table: unknown) => ({
    values: (v: unknown) => {
      insertValuesSpy(table, v);
      return { returning: () => Promise.resolve(insertQueue.shift() ?? []) };
    },
  }));
  mockDb.update.mockImplementation(() => ({
    set: (u: unknown) => {
      updateSetSpy(u);
      return {
        where: (cond: unknown) => {
          whereSpy(cond);
          return { returning: () => Promise.resolve(updateQueue.shift() ?? []) };
        },
      };
    },
  }));
}

// ── Auth fixtures ────────────────────────────────────────────────────────────
function partnerAuth(overrides: Partial<AuthContext> = {}): AuthContext {
  const accessible = [ORG_1, ORG_2];
  return {
    user: { id: 'de305d54-75b4-431b-adb2-eb6b9e546014', email: 'tech@msp.example', name: 'Tech', isPlatformAdmin: false },
    token: {} as never,
    partnerId: PARTNER_ID,
    orgId: null,
    scope: 'partner',
    accessibleOrgIds: accessible,
    orgCondition: vi.fn(() => undefined),
    canAccessOrg: (id: string) => accessible.includes(id),
    ...overrides,
  } as unknown as AuthContext;
}

function orgAuth(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    user: { id: 'de305d54-75b4-431b-adb2-eb6b9e546015', email: 'user@customer.example', name: 'User', isPlatformAdmin: false },
    token: {} as never,
    partnerId: PARTNER_ID,
    orgId: ORG_1,
    scope: 'organization',
    accessibleOrgIds: [ORG_1],
    orgCondition: vi.fn(() => undefined),
    canAccessOrg: (id: string) => id === ORG_1,
    ...overrides,
  } as unknown as AuthContext;
}

function getTools(): { list: AiTool; manage: AiTool } {
  const reg = new Map<string, AiTool>();
  registerOrgTools(reg);
  const list = reg.get('list_organizations');
  const manage = reg.get('manage_organizations');
  if (!list || !manage) throw new Error('org tools not registered');
  return { list, manage };
}

beforeEach(() => {
  managedOrgRefusal.mockReset().mockResolvedValue(null);
  vi.clearAllMocks();
  txLog.length = 0;
  selectQueue.length = 0;
  insertQueue.length = 0;
  updateQueue.length = 0;
  primeDb();
});

// ── Registration ─────────────────────────────────────────────────────────────

describe('org tools registration', () => {
  it('registers list_organizations at tier 1 and manage_organizations at tier 2 with no device args', () => {
    const { list, manage } = getTools();
    expect(list.tier).toBe(1);
    expect(manage.tier).toBe(2);
    expect(list.deviceArgs).toEqual([]);
    expect(manage.deviceArgs).toEqual([]);
  });

  it('validates inputs through the shared Zod schema map', () => {
    expect(validateToolInput('manage_organizations', { action: 'create_org', name: 'Acme Dental' }).success).toBe(true);
    expect(validateToolInput('manage_organizations', { action: 'drop_all_orgs' }).success).toBe(false);
    expect(validateToolInput('manage_organizations', { action: 'update_org', orgId: 'not-a-uuid' }).success).toBe(false);
    // add_contact's roles/siteId fields are validated by the same shared schema
    // (isolated from orgId so each failure is unambiguously about ITS field).
    expect(
      validateToolInput('manage_organizations', { action: 'add_contact', name: 'Pat', roles: ['owner'] }).success
    ).toBe(false);
    expect(
      validateToolInput('manage_organizations', { action: 'add_contact', name: 'Pat', siteId: 'not-a-uuid' }).success
    ).toBe(false);
    expect(validateToolInput('list_organizations', { search: 'acme', limit: 10 }).success).toBe(true);
    expect(validateToolInput('list_organizations', { limit: 0 }).success).toBe(false);
  });
});

// ── list_organizations ───────────────────────────────────────────────────────

describe('list_organizations', () => {
  it('partner scope lists all accessible orgs with their sites grouped', async () => {
    selectQueue.push([
      { id: ORG_1, name: 'Acme Dental', slug: 'acme-dental', status: 'active' },
      { id: ORG_2, name: 'Beta Corp', slug: 'beta-corp', status: 'trial' },
    ]);
    selectQueue.push([
      { id: SITE_1, name: 'Main Office', orgId: ORG_1 },
      { id: SITE_2, name: 'Warehouse', orgId: ORG_2 },
    ]);

    const out = JSON.parse(await getTools().list.handler({}, partnerAuth()));
    expect(out.showing).toBe(2);
    expect(out.organizations).toHaveLength(2);
    expect(out.organizations[0]).toEqual({
      id: ORG_1, name: 'Acme Dental', slug: 'acme-dental', status: 'active',
      sites: [{ id: SITE_1, name: 'Main Office' }], siteCount: 1,
    });
    expect(out.organizations[1].sites).toEqual([{ id: SITE_2, name: 'Warehouse' }]);
    expect(out).toMatchObject({ limit: 25, offset: 0, hasMore: false, nextCursor: null });

    // The org query is narrowed to the caller's accessible orgs, and the hidden
    // 'quick_support' org is excluded (it stays inside accessibleOrgIds by design).
    expect(whereSpy.mock.calls[0]![0]).toEqual(
      and(
        isNull(organizations.deletedAt),
        ne(organizations.type, 'quick_support'),
        notHoldingOrgCondition(),
        inArray(organizations.id, [ORG_1, ORG_2])
      )
    );
  });

  it('applies the name-substring search filter', async () => {
    selectQueue.push([{ id: ORG_1, name: 'Acme Dental', slug: 'acme-dental', status: 'active' }]);
    selectQueue.push([]);

    await getTools().list.handler({ search: 'acme' }, partnerAuth());
    expect(whereSpy.mock.calls[0]![0]).toEqual(
      and(
        isNull(organizations.deletedAt),
        ne(organizations.type, 'quick_support'),
        notHoldingOrgCondition(),
        ilike(organizations.name, '%acme%'),
        inArray(organizations.id, [ORG_1, ORG_2])
      )
    );
  });

  it('org scope sees only its own org', async () => {
    selectQueue.push([{ id: ORG_1, name: 'Acme Dental', slug: 'acme-dental', status: 'active' }]);
    selectQueue.push([{ id: SITE_1, name: 'Main Office', orgId: ORG_1 }]);

    const out = JSON.parse(await getTools().list.handler({}, orgAuth()));
    expect(out.organizations).toHaveLength(1);
    expect(out.organizations[0].id).toBe(ORG_1);
    expect(out.organizations[0].siteCount).toBe(1);
    // The org query is pinned to the caller's own org id.
    expect(whereSpy.mock.calls[0]![0]).toEqual(
      and(
        isNull(organizations.deletedAt),
        ne(organizations.type, 'quick_support'),
        notHoldingOrgCondition(),
        eq(organizations.id, ORG_1)
      )
    );
  });

  it('org scope with no orgId returns empty without querying', async () => {
    const out = JSON.parse(await getTools().list.handler({}, orgAuth({ orgId: null })));
    expect(out).toEqual({ organizations: [], showing: 0, limit: 25, offset: 0, hasMore: false, nextCursor: null });
    expect(mockDb.select).not.toHaveBeenCalled();
  });

  it('partner scope with no accessible orgs returns empty without querying', async () => {
    const out = JSON.parse(
      await getTools().list.handler({}, partnerAuth({ accessibleOrgIds: [], canAccessOrg: () => false }))
    );
    expect(out).toEqual({ organizations: [], showing: 0, limit: 25, offset: 0, hasMore: false, nextCursor: null });
    expect(mockDb.select).not.toHaveBeenCalled();
  });

  it('site-restricted caller with an empty site allowlist gets orgs with no sites (single query)', async () => {
    selectQueue.push([{ id: ORG_1, name: 'Acme Dental', slug: 'acme-dental', status: 'active' }]);

    const out = JSON.parse(
      await getTools().list.handler({}, orgAuth({ allowedSiteIds: [] }))
    );
    expect(out.organizations[0].sites).toEqual([]);
    expect(mockDb.select).toHaveBeenCalledTimes(1);
  });

  // #6737: AuthContext types allowedSiteIds as `string[] | undefined`, but a
  // raw DB NULL leaking through would read `.length` off null and 500. A
  // non-array allowlist is an invariant breach — deny sites, never widen.
  it('fails closed (no crash, no sites) when allowedSiteIds is null', async () => {
    selectQueue.push([{ id: ORG_1, name: 'Acme Dental', slug: 'acme-dental', status: 'active' }]);

    const out = JSON.parse(
      await getTools().list.handler({}, orgAuth({ allowedSiteIds: null } as unknown as Partial<AuthContext>))
    );
    expect(out.organizations[0].sites).toEqual([]);
    expect(out.organizations[0].siteCount).toBe(0);
    expect(mockDb.select).toHaveBeenCalledTimes(1);
  });

  it('site-restricted caller only sees allowed sites', async () => {
    selectQueue.push([{ id: ORG_1, name: 'Acme Dental', slug: 'acme-dental', status: 'active' }]);
    selectQueue.push([{ id: SITE_1, name: 'Main Office', orgId: ORG_1 }]);

    await getTools().list.handler({}, orgAuth({ allowedSiteIds: [SITE_1] }));
    expect(whereSpy.mock.calls[1]![0]).toEqual(
      and(inArray(sites.orgId, [ORG_1]), inArray(sites.id, [SITE_1]))
    );
  });

  it('caps sites per org at 20 and reports the real siteCount', async () => {
    selectQueue.push([{ id: ORG_1, name: 'Acme Dental', slug: 'acme-dental', status: 'active' }]);
    selectQueue.push(
      Array.from({ length: 25 }, (_, i) => ({ id: `s${i}`, name: `Site ${i}`, orgId: ORG_1 }))
    );

    const out = JSON.parse(await getTools().list.handler({}, orgAuth()));
    expect(out.organizations[0].sites).toHaveLength(20);
    expect(out.organizations[0].siteCount).toBe(25);
  });

  it('over-fetches by one to report hasMore/nextCursor, and trims the page to `limit`', async () => {
    selectQueue.push(
      Array.from({ length: 26 }, (_, i) => ({ id: `org-${i}`, name: `Org ${i}`, slug: `org-${i}`, status: 'active' }))
    );
    selectQueue.push([]);

    const out = JSON.parse(await getTools().list.handler({}, partnerAuth()));
    expect(out.organizations).toHaveLength(25);
    expect(out.hasMore).toBe(true);
    expect(typeof out.nextCursor).toBe('string');
  });
});

// ── manage_organizations: create_org ─────────────────────────────────────────

describe('manage_organizations create_org', () => {
  it('rejects an organization-scoped caller with a clean authorization error', async () => {
    const out = JSON.parse(
      await getTools().manage.handler({ action: 'create_org', name: 'Sneaky Org' }, orgAuth())
    );
    expect(out.code).toBe('PARTNER_SCOPE_REQUIRED');
    expect(out.error).toMatch(/partner-scoped/i);
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it('rejects a partner-scoped caller with no partnerId', async () => {
    const out = JSON.parse(
      await getTools().manage.handler(
        { action: 'create_org', name: 'Orphan Org' },
        partnerAuth({ partnerId: null })
      )
    );
    expect(out.code).toBe('PARTNER_SCOPE_REQUIRED');
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it('creates the org under the caller partner with a default Main Office site (system db context)', async () => {
    selectQueue.push([{ currencyCode: 'CAD' }]); // partner currency read
    selectQueue.push([{ slug: 'existing-org' }]); // slug-uniqueness read
    insertQueue.push([{ id: ORG_1, name: 'Acme Dental', slug: 'acme-dental', status: 'active' }]);
    insertQueue.push([{ id: SITE_1, name: 'Main Office' }]);

    const out = JSON.parse(
      await getTools().manage.handler({ action: 'create_org', name: 'Acme Dental' }, partnerAuth())
    );

    expect(out.organization).toEqual({ id: ORG_1, name: 'Acme Dental', slug: 'acme-dental', status: 'active' });
    expect(out.defaultSite).toEqual({ id: SITE_1, name: 'Main Office' });
    expect(ensureDefaultProfile).toHaveBeenCalledWith(PARTNER_ID, 'CAD', expect.anything());

    // Org insert pinned to the CALLER's partner, slug derived from the name.
    expect(insertValuesSpy).toHaveBeenNthCalledWith(1, organizations, {
      partnerId: PARTNER_ID,
      currencyCode: 'CAD',
      name: 'Acme Dental',
      slug: 'acme-dental',
      type: 'customer',
      status: 'active',
    });
    // Default site insert for the new org.
    expect(insertValuesSpy).toHaveBeenNthCalledWith(2, sites, {
      orgId: ORG_1,
      name: 'Main Office',
      timezone: 'UTC',
    });
    // Tenant creation escapes the request RLS context.
    expect(runOutsideDbContext).toHaveBeenCalled();
    expect(withSystemDbAccessContext).toHaveBeenCalled();
    // Audit events for both created resources.
    expect(writeAuditEvent).toHaveBeenCalledTimes(2);
  });

  it('suffixes the slug when the base is already taken', async () => {
    selectQueue.push([{ currencyCode: 'CAD' }]);
    selectQueue.push([{ slug: 'acme-dental' }, { slug: 'acme-dental-2' }]);
    insertQueue.push([{ id: ORG_1, name: 'Acme Dental', slug: 'acme-dental-3', status: 'active' }]);
    insertQueue.push([{ id: SITE_1, name: 'Main Office' }]);

    await getTools().manage.handler({ action: 'create_org', name: 'Acme Dental' }, partnerAuth());
    expect(insertValuesSpy.mock.calls[0]![1]).toMatchObject({ slug: 'acme-dental-3' });
  });

  it('rejects a blank name', async () => {
    const out = JSON.parse(
      await getTools().manage.handler({ action: 'create_org', name: '   ' }, partnerAuth())
    );
    expect(out.error).toMatch(/name is required/i);
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  // #3967 — organizations_partner_slug_uniq is on (partner_id, lower(slug)),
  // so the reserved set has to be compared case-insensitively.
  it('treats a legacy mixed-case slug as taken', async () => {
    selectQueue.push([{ currencyCode: 'CAD' }]);
    selectQueue.push([{ slug: 'Acme-Dental' }]); // legacy row, mixed case
    insertQueue.push([{ id: ORG_1, name: 'Acme Dental', slug: 'acme-dental-2', status: 'active' }]);
    insertQueue.push([{ id: SITE_1, name: 'Main Office' }]);

    await getTools().manage.handler({ action: 'create_org', name: 'Acme Dental' }, partnerAuth());

    // A case-SENSITIVE `taken` set proposes 'acme-dental' here, which the index
    // then rejects with a 23505 the caller never asked for.
    expect(insertValuesSpy.mock.calls[0]![1]).toMatchObject({ slug: 'acme-dental-2' });
  });

  it('maps a lost slug race to a retryable conflict, not an opaque tool failure', async () => {
    selectQueue.push([{ currencyCode: 'CAD' }]);
    selectQueue.push([]);
    mockDb.insert.mockImplementationOnce(() => ({
      values: () => ({
        returning: () => Promise.reject(
          Object.assign(new Error('duplicate key value violates unique constraint'), {
            cause: { code: '23505', constraint_name: 'organizations_partner_slug_uniq' },
          })
        ),
      }),
    }));

    const out = JSON.parse(
      await getTools().manage.handler({ action: 'create_org', name: 'Acme Dental' }, partnerAuth())
    );

    expect(out.code).toBe('ORG_SLUG_CONFLICT');
    expect(out.error).toMatch(/claimed by another request/i);
  });

  it('does NOT claim a slug conflict for a unique violation on a different index', async () => {
    selectQueue.push([{ currencyCode: 'CAD' }]);
    selectQueue.push([]);
    mockDb.insert.mockImplementationOnce(() => ({
      values: () => ({
        returning: () => Promise.reject(
          Object.assign(new Error('duplicate key'), {
            cause: { code: '23505', constraint_name: 'organizations_partner_quick_support_uniq' },
          })
        ),
      }),
    }));

    // Rethrown, so it reaches the tool dispatcher's generic handler rather than
    // being mislabelled as a retryable slug race.
    const out = JSON.parse(
      await getTools().manage.handler({ action: 'create_org', name: 'Acme Dental' }, partnerAuth())
    );
    expect(out.code).not.toBe('ORG_SLUG_CONFLICT');
    expect(out.error).toMatch(/Operation failed/i);
  });
});

// ── manage_organizations: update_org ─────────────────────────────────────────

describe('manage_organizations update_org', () => {
  it('rejects an organization-scoped caller', async () => {
    const out = JSON.parse(
      await getTools().manage.handler(
        { action: 'update_org', orgId: ORG_1, name: 'Renamed' },
        orgAuth()
      )
    );
    expect(out.code).toBe('PARTNER_SCOPE_REQUIRED');
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it('denies a partner caller updating an org outside its accessible set', async () => {
    const out = JSON.parse(
      await getTools().manage.handler(
        { action: 'update_org', orgId: OTHER_ORG, name: 'Hijack' },
        partnerAuth()
      )
    );
    expect(out.error).toMatch(/not found or access denied/i);
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it('leaves the abort path untouched for a name-only patch (no status, no drain to end)', async () => {
    updateQueue.push([{ id: ORG_1, name: 'Renamed', slug: 'acme-dental', status: 'active' }]);
    await getTools().manage.handler({ action: 'update_org', orgId: ORG_1, name: 'Renamed' }, partnerAuth());
    expect(abortOrganizationOffboardingAroundStatusChange).not.toHaveBeenCalled();
  });

  it('patches name and returns the safe projection', async () => {
    updateQueue.push([{ id: ORG_1, name: 'Renamed', slug: 'acme-dental', status: 'active' }]);
    const out = JSON.parse(
      await getTools().manage.handler({ action: 'update_org', orgId: ORG_1, name: 'Renamed' }, partnerAuth())
    );
    expect(out.organization.name).toBe('Renamed');
    expect(updateSetSpy.mock.calls[0]![0]).toMatchObject({ name: 'Renamed' });
    expect(revokeOrganizationTenantAccess).not.toHaveBeenCalled();
    expect(restoreOrganizationTenantAccess).not.toHaveBeenCalled();
  });

  it('a suspension writes the status inside the revocation transaction, before it commits', async () => {
    updateQueue.push([{ id: ORG_1, name: 'Acme', slug: 'acme', status: 'suspended' }]);
    const out = JSON.parse(
      await getTools().manage.handler({ action: 'update_org', orgId: ORG_1, status: 'suspended' }, partnerAuth())
    );
    expect(out.organization.status).toBe('suspended');
    // A revocation that committed before the status write could leave an
    // active org with its credentials cut, or interleave with a concurrent
    // reactivation and leave a suspended org with live agents.
    expect(txLog).toEqual(['revocation begins', 'status write', 'revocation commits']);
  });

  it('scopes a suspension status write to the partner caller\'s own accessible orgs', async () => {
    // canAccessOrg says yes, but the caller's accessible set does not hold the
    // org: the status write runs in the revocation's system transaction, so its
    // WHERE must carry the caller's scope itself.
    updateQueue.push([]);
    const out = JSON.parse(
      await getTools().manage.handler(
        { action: 'update_org', orgId: ORG_1, status: 'suspended' },
        partnerAuth({ accessibleOrgIds: [ORG_2], canAccessOrg: () => true })
      )
    );
    expect(out.error).toMatch(/not found or access denied/i);
    const statusWhere = new PgDialect().sqlToQuery(whereSpy.mock.calls.at(-1)![0]);
    expect(statusWhere.sql).toMatch(/"organizations"\."partner_id" = /);
    expect(statusWhere.params).toContain(PARTNER_ID);
    expect(statusWhere.params).toContain(ORG_2);
  });

  it('suspending an org severs tenant access; reactivating restores it', async () => {
    updateQueue.push([{ id: ORG_1, name: 'Acme', slug: 'acme', status: 'suspended' }]);
    await getTools().manage.handler({ action: 'update_org', orgId: ORG_1, status: 'suspended' }, partnerAuth());
    expect(revokeOrganizationTenantAccessAroundStatusChange).toHaveBeenCalledWith(ORG_1, expect.any(Function));
    expect(revokeOrganizationTenantAccess).not.toHaveBeenCalled();
    // #3996 — this tool is a second writer of org status, so it carries the
    // same ordering contract as the PATCH route: the status write goes THROUGH
    // the abort (which locks the drain's uninstalls first and cancels them in
    // the same transaction), never before a separate abort call.
    expect(abortOrganizationOffboardingAroundStatusChange).toHaveBeenCalledWith(
      ORG_1,
      expect.any(Function)
    );

    updateQueue.push([{ id: ORG_1, name: 'Acme', slug: 'acme', status: 'active' }]);
    await getTools().manage.handler({ action: 'update_org', orgId: ORG_1, status: 'active' }, partnerAuth());
    expect(restoreOrganizationTenantAccess).toHaveBeenCalledWith(ORG_1);
  });

  it('rejects an invalid status and an empty patch', async () => {
    const bad = JSON.parse(
      await getTools().manage.handler({ action: 'update_org', orgId: ORG_1, status: 'deleted' }, partnerAuth())
    );
    expect(bad.error).toMatch(/status must be one of/i);

    const empty = JSON.parse(
      await getTools().manage.handler({ action: 'update_org', orgId: ORG_1 }, partnerAuth())
    );
    expect(empty.error).toMatch(/no updates provided/i);
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it('returns not-found when the update matches no row (deleted org / RLS deny)', async () => {
    updateQueue.push([]);
    const out = JSON.parse(
      await getTools().manage.handler({ action: 'update_org', orgId: ORG_1, name: 'Ghost' }, partnerAuth())
    );
    expect(out.error).toMatch(/not found or access denied/i);
  });
});

// ── manage_organizations: Breeze-managed orgs ────────────────────────────────

describe('manage_organizations on a Breeze-managed org (Quick Support / holding area)', () => {
  const QS_REFUSAL = {
    error: 'The Quick Support organization is managed by Breeze and cannot be changed here',
    code: 'ORG_PROTECTED',
  };

  it.each([
    [{ name: 'Renamed' }],
    [{ status: 'suspended' }],
  ])('update_org %o is refused with ORG_PROTECTED and writes nothing', async (patch) => {
    managedOrgRefusal.mockResolvedValue(QS_REFUSAL);
    const out = JSON.parse(
      await getTools().manage.handler({ action: 'update_org', orgId: ORG_1, ...patch }, partnerAuth())
    );
    expect(out.code).toBe('ORG_PROTECTED');
    expect(managedOrgRefusal).toHaveBeenCalledWith(ORG_1);
    expect(mockDb.update).not.toHaveBeenCalled();
    expect(revokeOrganizationTenantAccess).not.toHaveBeenCalled();
    expect(revokeOrganizationTenantAccessAroundStatusChange).not.toHaveBeenCalled();
  });

  it('create_site is refused with ORG_PROTECTED and inserts nothing', async () => {
    managedOrgRefusal.mockResolvedValue(QS_REFUSAL);
    const out = JSON.parse(
      await getTools().manage.handler({ action: 'create_site', orgId: ORG_2, name: 'Extra' }, partnerAuth())
    );
    expect(out.code).toBe('ORG_PROTECTED');
    expect(managedOrgRefusal).toHaveBeenCalledWith(ORG_2);
    expect(mockDb.insert).not.toHaveBeenCalled();
  });
});

// ── manage_organizations: create_site ────────────────────────────────────────

describe('manage_organizations create_site', () => {
  it('creates a site in an accessible org (partner scope) with optional address', async () => {
    insertQueue.push([{ id: SITE_2, name: 'Warehouse', orgId: ORG_2 }]);
    const address = { addressLine1: '1 Dock St', city: 'Springfield' };
    const out = JSON.parse(
      await getTools().manage.handler(
        { action: 'create_site', orgId: ORG_2, name: 'Warehouse', address },
        partnerAuth()
      )
    );
    expect(out.site).toEqual({ id: SITE_2, name: 'Warehouse', orgId: ORG_2 });
    expect(insertValuesSpy).toHaveBeenCalledWith(sites, {
      orgId: ORG_2,
      name: 'Warehouse',
      address,
    });
  });

  it('denies a partner caller targeting an org outside its accessible set', async () => {
    const out = JSON.parse(
      await getTools().manage.handler(
        { action: 'create_site', orgId: OTHER_ORG, name: 'Rogue Site' },
        partnerAuth()
      )
    );
    expect(out.error).toMatch(/access denied/i);
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it('org scope may create a site in its OWN org only', async () => {
    insertQueue.push([{ id: SITE_1, name: 'Branch', orgId: ORG_1 }]);
    const ok = JSON.parse(
      await getTools().manage.handler({ action: 'create_site', name: 'Branch' }, orgAuth())
    );
    expect(ok.site.orgId).toBe(ORG_1);
    expect(insertValuesSpy.mock.calls[0]![1]).toMatchObject({ orgId: ORG_1 });

    const denied = JSON.parse(
      await getTools().manage.handler(
        { action: 'create_site', orgId: ORG_2, name: 'Cross-org site' },
        orgAuth()
      )
    );
    expect(denied.error).toMatch(/cannot access another organization/i);
  });

  it('surfaces a 0-row insert (RLS deny) as an error instead of silent success', async () => {
    insertQueue.push([]);
    const out = JSON.parse(
      await getTools().manage.handler({ action: 'create_site', orgId: ORG_1, name: 'Phantom' }, partnerAuth())
    );
    expect(out.error).toMatch(/failed to create site/i);
  });

  it('requires a name', async () => {
    const out = JSON.parse(
      await getTools().manage.handler({ action: 'create_site', orgId: ORG_1 }, partnerAuth())
    );
    expect(out.error).toMatch(/name is required/i);
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  describe('device-page chat write default (#6675)', () => {
    it('a multi-org caller with no orgId creates the site in the page org', async () => {
      insertQueue.push([{ id: SITE_2, name: 'Branch', orgId: ORG_2 }]);
      const out = JSON.parse(
        await getTools().manage.handler(
          { action: 'create_site', name: 'Branch' },
          partnerAuth({ aiWriteDefaultOrgId: ORG_2 }),
        )
      );
      expect(out.site.orgId).toBe(ORG_2);
      expect(insertValuesSpy.mock.calls[0]![1]).toMatchObject({ orgId: ORG_2 });
    });

    it('an explicit accessible orgId still wins over the page org', async () => {
      insertQueue.push([{ id: SITE_1, name: 'Branch', orgId: ORG_1 }]);
      await getTools().manage.handler(
        { action: 'create_site', orgId: ORG_1, name: 'Branch' },
        partnerAuth({ aiWriteDefaultOrgId: ORG_2 }),
      );
      expect(insertValuesSpy.mock.calls[0]![1]).toMatchObject({ orgId: ORG_1 });
    });

    it('an explicit inaccessible orgId is refused even with a page org', async () => {
      const out = JSON.parse(
        await getTools().manage.handler(
          { action: 'create_site', orgId: OTHER_ORG, name: 'Rogue' },
          partnerAuth({ aiWriteDefaultOrgId: ORG_2 }),
        )
      );
      expect(out.error).toMatch(/access denied/i);
      expect(mockDb.insert).not.toHaveBeenCalled();
    });

    it('a page org the caller cannot access is no default', async () => {
      const out = JSON.parse(
        await getTools().manage.handler(
          { action: 'create_site', name: 'Branch' },
          partnerAuth({ aiWriteDefaultOrgId: OTHER_ORG }),
        )
      );
      expect(out.error).toMatch(/orgId is required/i);
      expect(mockDb.insert).not.toHaveBeenCalled();
    });

    it('a non-page chat still has to name the org (#6667)', async () => {
      const out = JSON.parse(
        await getTools().manage.handler({ action: 'create_site', name: 'Branch' }, partnerAuth())
      );
      expect(out.error).toMatch(/orgId is required: you have access to multiple organizations/);
      expect(mockDb.insert).not.toHaveBeenCalled();
    });
  });
});

// ── manage_organizations: add_contact ────────────────────────────────────────

describe('manage_organizations add_contact', () => {
  const CONTACT_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const PARTNER_USER_ID = 'de305d54-75b4-431b-adb2-eb6b9e546014';
  const ORG_USER_ID = 'de305d54-75b4-431b-adb2-eb6b9e546015';

  function contactRow(overrides: Record<string, unknown> = {}) {
    return {
      id: CONTACT_ID, orgId: ORG_1, siteId: null, name: 'Pat Lee', email: 'pat@customer.example',
      phone: null, mobile: null, title: null, roles: [], isPrimary: false, notes: null,
      createdAt: new Date(), updatedAt: new Date(),
      ...overrides,
    };
  }

  it('creates the contact through the shared CRUD service and audits it (no direct DB write here)', async () => {
    mockCreateContact.mockResolvedValueOnce(contactRow({ title: 'Office Manager', roles: ['billing'] }));

    const out = JSON.parse(
      await getTools().manage.handler(
        { action: 'add_contact', orgId: ORG_1, name: 'Pat Lee', email: 'pat@customer.example', title: 'Office Manager', roles: ['billing'] },
        partnerAuth()
      )
    );

    expect(out.contact.id).toBe(CONTACT_ID);
    expect(mockCreateContact).toHaveBeenCalledWith(
      db,
      {
        orgId: ORG_1, siteId: undefined, name: 'Pat Lee', email: 'pat@customer.example',
        phone: undefined, mobile: undefined, title: 'Office Manager', roles: ['billing'], isPrimary: false, createdVia: 'ai',
      },
      {
        userId: PARTNER_USER_ID,
        destinationSource: 'ai_tool',
        // The AI caller's own live authority judges a contact a report series would name.
        reportRecipientAuthority: { auth: expect.objectContaining({ user: expect.objectContaining({ id: PARTNER_USER_ID }) }), permissions: CALLER_PERMS },
      }
    );
    // Reaches the customer PII write through createContact, never a bare insert.
    expect(mockDb.insert).not.toHaveBeenCalled();

    expect(writeAuditEvent).toHaveBeenCalledTimes(1);
    const [, auditEntry] = (writeAuditEvent as ReturnType<typeof vi.fn>).mock.calls[0]!;
    // `details` pinned too (review finding): it was previously unasserted, so
    // { isPrimary, roles } silently going missing or drifting from the CRUD
    // service's real values would have gone undetected.
    expect(auditEntry).toMatchObject({
      orgId: ORG_1, action: 'contact.create', resourceType: 'contact',
      resourceId: CONTACT_ID, resourceName: 'Pat Lee',
      details: { isPrimary: false, roles: ['billing'] },
    });
  });

  it('answers a scheduled-report refusal as a structured tool error', async () => {
    mockCreateContact.mockRejectedValueOnce(new ContactReceivesScheduledReportsError('adds_recipient'));

    const out = JSON.parse(
      await getTools().manage.handler(
        { action: 'add_contact', orgId: ORG_1, name: 'Pat Lee', email: 'pat@customer.example', isPrimary: true },
        partnerAuth()
      )
    );
    expect(out.code).toBe('contact_receives_scheduled_reports');
    expect(writeAuditEvent).not.toHaveBeenCalled();
  });

  it('refuses to add a contact to the partner\'s Quick Support org', async () => {
    managedOrgRefusal.mockResolvedValueOnce({ error: 'The Quick Support organization is managed by Breeze and cannot be changed here', code: 'ORG_PROTECTED' });

    const out = JSON.parse(
      await getTools().manage.handler({ action: 'add_contact', orgId: ORG_1, name: 'Pat Lee' }, partnerAuth())
    );

    expect(out.code).toBe('ORG_PROTECTED');
    expect(managedOrgRefusal).toHaveBeenCalledWith(ORG_1);
    expect(mockCreateContact).not.toHaveBeenCalled();
  });

  it('passes optional site/contact fields through untouched, including isPrimary', async () => {
    mockCreateContact.mockResolvedValueOnce(
      contactRow({ siteId: SITE_1, phone: '555-0100', mobile: '555-0199', title: 'Manager', roles: ['site'], isPrimary: true })
    );

    await getTools().manage.handler(
      {
        action: 'add_contact', orgId: ORG_1, siteId: SITE_1, name: 'Site Contact',
        phone: '555-0100', mobile: '555-0199', title: 'Manager', roles: ['site'], isPrimary: true,
      },
      partnerAuth()
    );

    expect(mockCreateContact).toHaveBeenCalledWith(
      db,
      {
        orgId: ORG_1, siteId: SITE_1, name: 'Site Contact', email: undefined,
        phone: '555-0100', mobile: '555-0199', title: 'Manager', roles: ['site'], isPrimary: true, createdVia: 'ai',
      },
      { userId: PARTNER_USER_ID, destinationSource: 'ai_tool', reportRecipientAuthority: { auth: expect.anything(), permissions: CALLER_PERMS } }
    );
  });

  // Site axis (audit §1.2). The gate was written `auth.canAccessSite?.(siteId)
  // === false`, which fails OPEN whenever the closure is absent — a shape that
  // is one refactor away from being live, and that copy-pastes easily.
  it('denies a site-restricted caller filing a contact at another site', async () => {
    const out = JSON.parse(
      await getTools().manage.handler(
        { action: 'add_contact', orgId: ORG_1, siteId: SITE_2, name: 'Rogue Site Contact' },
        orgAuth({ allowedSiteIds: [SITE_1], canAccessSite: (s: string | null | undefined) => s === SITE_1 } as Partial<AuthContext>)
      )
    );
    expect(out.code).toBe('site-access-denied');
    expect(mockCreateContact).not.toHaveBeenCalled();
  });

  it('denies a site-restricted caller whose canAccessSite closure is absent (no fail-open)', async () => {
    const out = JSON.parse(
      await getTools().manage.handler(
        { action: 'add_contact', orgId: ORG_1, siteId: SITE_2, name: 'Rogue Site Contact' },
        orgAuth({ allowedSiteIds: [SITE_1] } as Partial<AuthContext>)
      )
    );
    expect(out.code).toBe('site-access-denied');
    expect(mockCreateContact).not.toHaveBeenCalled();
  });

  it('denies a site-targeted contact when allowedSiteIds is null (#6737, fail closed)', async () => {
    const out = JSON.parse(
      await getTools().manage.handler(
        { action: 'add_contact', orgId: ORG_1, siteId: SITE_1, name: 'Null Scope Contact' },
        orgAuth({ allowedSiteIds: null, canAccessSite: () => true } as unknown as Partial<AuthContext>)
      )
    );
    expect(out.code).toBe('site-access-denied');
    expect(mockCreateContact).not.toHaveBeenCalled();
  });

  it('still allows a site-restricted caller at an in-scope site', async () => {
    mockCreateContact.mockResolvedValueOnce(contactRow({ siteId: SITE_1, name: 'Site Contact' }));
    const out = JSON.parse(
      await getTools().manage.handler(
        { action: 'add_contact', orgId: ORG_1, siteId: SITE_1, name: 'Site Contact' },
        orgAuth({ allowedSiteIds: [SITE_1], canAccessSite: (s: string | null | undefined) => s === SITE_1 } as Partial<AuthContext>)
      )
    );
    expect(out.contact.siteId).toBe(SITE_1);
  });

  it('denies a partner caller targeting an org outside its accessible set', async () => {
    const out = JSON.parse(
      await getTools().manage.handler(
        { action: 'add_contact', orgId: OTHER_ORG, name: 'Rogue Contact' },
        partnerAuth()
      )
    );
    expect(out.error).toMatch(/access denied/i);
    expect(mockCreateContact).not.toHaveBeenCalled();
  });

  it('org scope may add a contact in its OWN org only', async () => {
    mockCreateContact.mockResolvedValueOnce(contactRow({ name: 'Local Contact', email: null }));
    const ok = JSON.parse(
      await getTools().manage.handler({ action: 'add_contact', name: 'Local Contact' }, orgAuth())
    );
    expect(ok.contact.orgId).toBe(ORG_1);
    expect(mockCreateContact).toHaveBeenCalledWith(
      db, expect.objectContaining({ orgId: ORG_1 }), expect.objectContaining({ userId: ORG_USER_ID, destinationSource: 'ai_tool' })
    );

    const denied = JSON.parse(
      await getTools().manage.handler(
        { action: 'add_contact', orgId: ORG_2, name: 'Cross-org contact' },
        orgAuth()
      )
    );
    expect(denied.error).toMatch(/cannot access another organization/i);
  });

  it('refuses a siteId outside a site-confined caller allowlist, before any write', async () => {
    // allowedSiteIds is app-layer only and RLS on `contacts` is the org axis,
    // so without this a site-confined org user could file a contact under any
    // sibling site through the AI tool.
    const out = JSON.parse(
      await getTools().manage.handler(
        { action: 'add_contact', orgId: ORG_1, siteId: SITE_2, name: 'Pat Lee' },
        orgAuth({ allowedSiteIds: [SITE_1], canAccessSite: (id) => id === SITE_1 })
      )
    );
    expect(out.code).toBe('site-access-denied');
    expect(out.error).toMatch(/site/i);
    expect(mockCreateContact).not.toHaveBeenCalled();
    expect(writeAuditEvent).not.toHaveBeenCalled();
  });

  it('still allows a confined caller their own site, and an org-level contact', async () => {
    const confined = orgAuth({ allowedSiteIds: [SITE_1], canAccessSite: (id?: string | null) => id === SITE_1 });
    mockCreateContact.mockResolvedValueOnce(contactRow({ siteId: SITE_1 }));
    const pinned = JSON.parse(
      await getTools().manage.handler(
        { action: 'add_contact', orgId: ORG_1, siteId: SITE_1, name: 'Pat Lee' }, confined
      )
    );
    expect(pinned.contact.siteId).toBe(SITE_1);

    mockCreateContact.mockResolvedValueOnce(contactRow());
    const orgLevel = JSON.parse(
      await getTools().manage.handler({ action: 'add_contact', orgId: ORG_1, name: 'Pat Lee' }, confined)
    );
    expect(orgLevel.contact.id).toBe(CONTACT_ID);
  });

  it('does not require a name — an email-only contact is passed through to createContact', async () => {
    mockCreateContact.mockResolvedValueOnce(contactRow({ name: null, email: 'nameless@customer.example' }));
    const out = JSON.parse(
      await getTools().manage.handler(
        { action: 'add_contact', orgId: ORG_1, email: 'nameless@customer.example' },
        partnerAuth()
      )
    );
    expect(out.contact.email).toBe('nameless@customer.example');
    expect(mockCreateContact).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ orgId: ORG_1, name: undefined, email: 'nameless@customer.example' }),
      expect.objectContaining({ userId: PARTNER_USER_ID, destinationSource: 'ai_tool' })
    );
  });

  // `name` is nullable (contacts.name) and contacts_identifiable_chk only
  // requires ONE of name/email/phone/mobile — createContact enforces that
  // invariant itself (code 'no-identifier'); the tool must surface it as a
  // structured error rather than let it become an uncaught 500.
  it('surfaces createContact\'s "no-identifier" refusal as a structured tool error, not a 500', async () => {
    mockCreateContact.mockRejectedValueOnce(
      new ContactValidationError('A contact needs at least one of name, email, phone, or mobile', 'no-identifier')
    );
    const out = JSON.parse(
      await getTools().manage.handler({ action: 'add_contact', orgId: ORG_1 }, partnerAuth())
    );
    expect(out.code).toBe('no-identifier');
    expect(out.error).toMatch(/at least one of name, email, phone, or mobile/i);
    expect(writeAuditEvent).not.toHaveBeenCalled();
  });

  it('surfaces a ContactValidationError from the CRUD service as a structured tool error', async () => {
    mockCreateContact.mockRejectedValueOnce(
      new ContactValidationError('Unknown contact role "owner" — expected one of billing, technical', 'invalid-role')
    );
    const out = JSON.parse(
      await getTools().manage.handler(
        { action: 'add_contact', orgId: ORG_1, name: 'Pat', roles: ['owner'] },
        partnerAuth()
      )
    );
    expect(out.code).toBe('invalid-role');
    expect(out.error).toMatch(/unknown contact role/i);
    expect(writeAuditEvent).not.toHaveBeenCalled();
  });

  it('hands the caller and their live permissions to the recipient rule for a primary or role-holding contact', async () => {
    mockCreateContact.mockResolvedValueOnce(contactRow());
    const auth = partnerAuth();
    await getTools().manage.handler(
      { action: 'add_contact', orgId: ORG_1, name: 'Pat', email: 'pat@customer.example', isPrimary: true },
      auth
    );
    const actor = mockCreateContact.mock.calls[0]![2] as { reportRecipientAuthority?: { auth: unknown; permissions: unknown } };
    expect(actor.reportRecipientAuthority?.auth).toBe(auth);
    expect(actor.reportRecipientAuthority?.permissions).toBe(CALLER_PERMS);
  });

  it('surfaces a scheduled-report recipient refusal as a structured tool error', async () => {
    const { ContactReceivesScheduledReportsError } = await import('./contacts/reportRecipientAddress');
    mockCreateContact.mockRejectedValueOnce(new ContactReceivesScheduledReportsError('adds_recipient'));
    const out = JSON.parse(
      await getTools().manage.handler(
        { action: 'add_contact', orgId: ORG_1, name: 'Pat', email: 'pat@customer.example', isPrimary: true },
        partnerAuth()
      )
    );
    expect(out.code).toBe('contact_receives_scheduled_reports');
    expect(out.error).toMatch(/recipient of a scheduled report/i);
    expect(writeAuditEvent).not.toHaveBeenCalled();
  });

  it('rethrows a non-validation error to the tool dispatcher\'s generic handler', async () => {
    mockCreateContact.mockRejectedValueOnce(new Error('connection reset'));
    const out = JSON.parse(
      await getTools().manage.handler(
        { action: 'add_contact', orgId: ORG_1, name: 'Pat' },
        partnerAuth()
      )
    );
    expect(out.error).toMatch(/operation failed/i);
  });
});

// ── slug helpers ─────────────────────────────────────────────────────────────

describe('slug helpers', () => {
  it('slugifies names like the accounting importer', () => {
    expect(slugifyOrgName('Acme Dental, LLC.')).toBe('acme-dental-llc');
    expect(slugifyOrgName('---')).toBe('org');
    expect(slugifyOrgName('Ünïcode & Co')).toBe('n-code-co');
  });

  it('appends numeric suffixes for taken slugs', () => {
    const taken = new Set(['acme', 'acme-2']);
    expect(generateUniqueOrgSlug('acme', taken)).toBe('acme-3');
    expect(generateUniqueOrgSlug('fresh', taken)).toBe('fresh');
  });
});
