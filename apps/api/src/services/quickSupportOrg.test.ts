const { ensureDefaultProfile } = vi.hoisted(() => ({ ensureDefaultProfile: vi.fn(async () => ({ id: 'default-profile' })) }));
vi.mock('./billingProfileService', () => ({ ensureDefaultProfile }));
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Each db.select(...) chain resolves to the next queued row array, so a test
// can script "org missing, then org present" without caring about the exact
// builder shape.
const selectResults: unknown[][] = [];
const insertCalls: Array<{ table: string; values: unknown }> = [];
const insertReturns: unknown[][] = [];
const updateCalls: Array<{ table: string; values: unknown }> = [];
const offboardingAborts: string[] = [];
const updateReturns: unknown[][] = [];

vi.mock('./tenantOffboarding', () => ({
  abortOrganizationOffboardingAroundStatusChange: vi.fn(
    async (orgId: string, applyStatusChange: () => Promise<unknown>) => {
      offboardingAborts.push(orgId);
      return { statusChange: await applyStatusChange(), abort: { aborted: false, uninstallsCancelled: 0 } };
    },
  ),
}));

function queueSelect(rows: unknown[]) {
  selectResults.push(rows);
}

vi.mock('../db', () => {
  const chain = () => {
    const result = selectResults.shift() ?? [];
    const builder: Record<string, unknown> = {};
    for (const method of ['from', 'where', 'orderBy']) {
      builder[method] = vi.fn(() => builder);
    }
    builder.limit = vi.fn(() => Promise.resolve(result));
    return builder;
  };

  const insert = vi.fn((table: { _tableName?: string }) => ({
    values: vi.fn((values: unknown) => {
      insertCalls.push({ table: table?._tableName ?? 'unknown', values });
      const rows = insertReturns.shift() ?? [];
      const thenable = {
        onConflictDoNothing: vi.fn(() => Promise.resolve(rows)),
        returning: vi.fn(() => Promise.resolve(rows)),
        then: (resolve: (v: unknown) => unknown) => Promise.resolve(rows).then(resolve),
      };
      return thenable;
    }),
  }));

  const update = vi.fn((table: { _tableName?: string }) => ({
    set: vi.fn((values: unknown) => {
      updateCalls.push({ table: table?._tableName ?? 'unknown', values });
      return { where: vi.fn(() => ({ returning: vi.fn(() => Promise.resolve(updateReturns.shift() ?? [{ id: 'restored' }])) })) };
    }),
  }));

  return {
    db: { select: vi.fn(chain), insert, update },
    withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  };
});

vi.mock('../db/schema', () => ({
  partners: {
    _tableName: 'partners',
    id: 'partners.id',
    currencyCode: 'partners.currency_code',
  },
  organizations: {
    _tableName: 'organizations',
    id: 'organizations.id',
    partnerId: 'organizations.partner_id',
    type: 'organizations.type',
    status: 'organizations.status',
    deletedAt: 'organizations.deleted_at',
    updatedAt: 'organizations.updated_at',
    // #3967 — the failure branch probes for whoever holds the slug.
    name: 'organizations.name',
    slug: 'organizations.slug',
  },
  sites: {
    _tableName: 'sites',
    id: 'sites.id',
    orgId: 'sites.org_id',
  },
}));

import { runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { getOrCreateQuickSupportOrg } from './quickSupportOrg';

const PARTNER_ID = '11111111-1111-4111-8111-111111111111';

beforeEach(() => {
  selectResults.length = 0;
  insertCalls.length = 0;
  insertReturns.length = 0;
  updateCalls.length = 0;
  updateReturns.length = 0;
  offboardingAborts.length = 0;
  vi.clearAllMocks();
});

describe('getOrCreateQuickSupportOrg', () => {
  it('returns an existing org and site without inserting anything', async () => {
    queueSelect([{ id: 'org-1', status: 'active', deletedAt: null }]); // org lookup hits
    queueSelect([{ id: 'site-1' }]); // site lookup hits

    const result = await getOrCreateQuickSupportOrg(PARTNER_ID);

    expect(result).toEqual({ orgId: 'org-1', siteId: 'site-1' });
    expect(insertCalls).toHaveLength(0);
  });

  it('lazily creates the hidden org and its default site', async () => {
    queueSelect([]); // org lookup misses
    queueSelect([{ currencyCode: 'CAD' }]); // partner currency lookup
    queueSelect([{ id: 'org-new' }]); // re-select after insert
    queueSelect([]); // site lookup misses
    insertReturns.push([]); // org insert (onConflictDoNothing)
    insertReturns.push([{ id: 'site-new' }]); // site insert returning

    const result = await getOrCreateQuickSupportOrg(PARTNER_ID);

    expect(result).toEqual({ orgId: 'org-new', siteId: 'site-new' });
    expect(ensureDefaultProfile).toHaveBeenCalledWith(PARTNER_ID, 'CAD', expect.anything());
    expect(insertCalls[0]?.table).toBe('organizations');
    expect(insertCalls[0]?.values).toMatchObject({
      partnerId: PARTNER_ID,
      currencyCode: 'CAD',
      type: 'quick_support',
      status: 'active',
    });
    expect(insertCalls[1]?.table).toBe('sites');
    expect(insertCalls[1]?.values).toMatchObject({ orgId: 'org-new' });
  });

  it('slugs with the full partner uuid so slugs cannot collide across partners', async () => {
    queueSelect([]);
    queueSelect([{ currencyCode: 'CAD' }]);
    queueSelect([{ id: 'org-new' }]);
    queueSelect([{ id: 'site-1' }]);
    insertReturns.push([]);

    await getOrCreateQuickSupportOrg(PARTNER_ID);

    expect(insertCalls[0]?.values).toMatchObject({ slug: `quick-support-${PARTNER_ID}` });
  });

  it('lets the re-select win when a concurrent create took the unique index', async () => {
    queueSelect([]); // our lookup missed
    queueSelect([{ currencyCode: 'CAD' }]); // partner currency lookup
    queueSelect([{ id: 'org-from-racer' }]); // the racer's row is visible now
    queueSelect([{ id: 'site-1' }]);
    insertReturns.push([]); // onConflictDoNothing swallowed our insert

    const result = await getOrCreateQuickSupportOrg(PARTNER_ID);

    expect(result.orgId).toBe('org-from-racer');
  });

  it('throws rather than returning a bogus id when provisioning cannot converge', async () => {
    queueSelect([]); // lookup misses
    queueSelect([{ currencyCode: 'CAD' }]); // partner currency lookup
    queueSelect([]); // re-select still misses
    queueSelect([]); // #3967 slug-holder probe finds nobody -> generic message
    insertReturns.push([]);

    await expect(getOrCreateQuickSupportOrg(PARTNER_ID)).rejects.toThrow(
      /quick support org provisioning failed/i,
    );
  });

  // #3967 — with organizations_partner_slug_uniq in place, an unconditional
  // onConflictDoNothing can be absorbing a SLUG conflict rather than the
  // quick-support partial index: another org of the partner holds the default
  // slug (for example a Quick Support org that was retyped to a customer org
  // before the type was protected). Creation then takes a free slug.
  it('provisions under a free slug when another org of the partner holds the default one', async () => {
    queueSelect([]); // lookup misses
    queueSelect([{ currencyCode: 'CAD' }]); // partner currency lookup
    queueSelect([]); // re-select misses: the default slug is taken
    queueSelect([{ id: 'org-retyped', name: 'Quick Support' }]); // slug holder
    queueSelect([{ id: 'org-new', status: 'active', deletedAt: null }]); // re-select after the second insert
    queueSelect([{ id: 'site-1' }]);
    insertReturns.push([]);
    insertReturns.push([]);

    const result = await getOrCreateQuickSupportOrg(PARTNER_ID);

    expect(result.orgId).toBe('org-new');
    const orgInserts = insertCalls.filter((call) => call.table === 'organizations');
    expect(orgInserts).toHaveLength(2);
    expect(orgInserts[0]?.values).toMatchObject({ slug: `quick-support-${PARTNER_ID}` });
    const second = (orgInserts[1]?.values as { slug: string; type: string }) ?? { slug: '', type: '' };
    expect(second.type).toBe('quick_support');
    expect(second.slug).toMatch(new RegExp(`^quick-support-${PARTNER_ID}-[0-9a-f]{8}$`));
  });

  it('names the organization holding the slug when a free slug does not converge either', async () => {
    queueSelect([]); // lookup misses
    queueSelect([{ currencyCode: 'CAD' }]); // partner currency lookup
    queueSelect([]); // re-select still misses
    queueSelect([{ id: 'org-squatter', name: 'Totally Legit Co' }]); // slug holder
    queueSelect([]); // re-select after the second insert still misses
    insertReturns.push([]);
    insertReturns.push([]);

    await expect(getOrCreateQuickSupportOrg(PARTNER_ID)).rejects.toThrow(
      new RegExp(
        `slug quick-support-${PARTNER_ID} is already held by organization org-squatter \\("Totally Legit Co"\\)`,
      ),
    );
  });

  it('leaves an active org untouched', async () => {
    queueSelect([{ id: 'org-1', status: 'active', deletedAt: null }]);
    queueSelect([{ id: 'site-1' }]);

    await getOrCreateQuickSupportOrg(PARTNER_ID);

    expect(updateCalls).toHaveLength(0);
    expect(offboardingAborts).toHaveLength(0);
  });

  it('restores a deleted org instead of handing back a row nobody can reach', async () => {
    queueSelect([{ id: 'org-dead', status: 'churned', deletedAt: new Date('2026-12-01T00:00:00Z') }]);
    queueSelect([{ id: 'site-1' }]);

    const result = await getOrCreateQuickSupportOrg(PARTNER_ID);

    // The caller records the reactivation in its own audit row.
    expect(result).toEqual({
      orgId: 'org-dead',
      siteId: 'site-1',
      reactivated: { priorStatus: 'churned', wasDeleted: true },
    });
    expect(insertCalls).toHaveLength(0);
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]).toMatchObject({
      table: 'organizations',
      values: { status: 'active', deletedAt: null },
    });
    // Never touches an offboarding drain from a member's request.
    expect(offboardingAborts).toEqual([]);
  });

  it('reports no reactivation for a live org', async () => {
    queueSelect([{ id: 'org-1', status: 'active', deletedAt: null }]);
    queueSelect([{ id: 'site-1' }]);

    const result = await getOrCreateQuickSupportOrg(PARTNER_ID);

    expect(result).toEqual({ orgId: 'org-1', siteId: 'site-1' });
  });

  it.each([['suspended'], ['churned']])(
    'reactivates a %s org',
    async (status) => {
      queueSelect([{ id: 'org-1', status, deletedAt: null }]);
      queueSelect([{ id: 'site-1' }]);

      await getOrCreateQuickSupportOrg(PARTNER_ID);

      expect(updateCalls[0]).toMatchObject({ values: { status: 'active', deletedAt: null } });
    },
  );

  it('throws rather than returning a dead id when the reactivation matches no row', async () => {
    queueSelect([{ id: 'org-1', status: 'suspended', deletedAt: null }]);
    updateReturns.push([]);

    await expect(getOrCreateQuickSupportOrg(PARTNER_ID)).rejects.toThrow(/could not be reactivated/);
  });

  it.each([['offboarding'], ['merging'], ['archived'], ['purging']])(
    'refuses, without writing, when the org is held by the %s lifecycle',
    async (status) => {
      queueSelect([{ id: 'org-1', status, deletedAt: null }]);

      await expect(getOrCreateQuickSupportOrg(PARTNER_ID)).rejects.toThrow(new RegExp(status));
      expect(updateCalls).toHaveLength(0);
    },
  );

  it('runs outside any request context and inside a system context', async () => {
    queueSelect([{ id: 'org-1', status: 'active', deletedAt: null }]);
    queueSelect([{ id: 'site-1' }]);

    await getOrCreateQuickSupportOrg(PARTNER_ID);

    // A brand-new org id is not in the caller's accessible_org_ids yet, so the
    // RLS INSERT policy would reject it under the request context.
    expect(runOutsideDbContext).toHaveBeenCalled();
    expect(withSystemDbAccessContext).toHaveBeenCalled();
  });
});
