import { describe, expect, it } from 'vitest';
import { eq, inArray, type SQL } from 'drizzle-orm';
import { PgDialect, type PgColumn } from 'drizzle-orm/pg-core';
import type { AuthContext } from '../middleware/auth';
import type { UserPermissions } from './permissions';
import {
  networkAssetScopeCondition,
  resolveNetworkAssetScope,
  type NetworkAssetScope,
} from './networkAssetScope';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const ORG_C = '33333333-3333-4333-8333-333333333333';
const SITE_A1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const SITE_A2 = 'aaaaaaaa-0000-4000-8000-000000000002';
const NIL_ORG = '00000000-0000-0000-0000-000000000000';

/** The org closures as the auth middleware builds them. `null` is system scope. */
function auth(scope: AuthContext['scope'], orgIds: string[] | null): AuthContext {
  return {
    scope,
    orgId: scope === 'organization' ? orgIds![0]! : null,
    accessibleOrgIds: orgIds,
    canAccessOrg: (id: string) => orgIds === null || orgIds.includes(id),
    orgCondition: (column: PgColumn) => {
      if (orgIds === null) return undefined;
      if (orgIds.length === 0) return eq(column, NIL_ORG);
      return orgIds.length === 1 ? eq(column, orgIds[0]!) : inArray(column, orgIds);
    },
  } as unknown as AuthContext;
}

const sitesOnly = (allowedSiteIds: unknown) => ({ allowedSiteIds }) as UserPermissions;

function resolved(...args: Parameters<typeof resolveNetworkAssetScope>) {
  const result = resolveNetworkAssetScope(...args);
  if (!result.ok) throw new Error(`refused: ${result.status} ${result.error}`);
  return result;
}

const render = (condition: SQL) => new PgDialect().sqlToQuery(condition);
const conditionOf = (scope: NetworkAssetScope) => render(networkAssetScopeCondition(scope));

const ORG_COLUMN = '"discovered_assets"."org_id"';
const SITE_COLUMN = '"discovered_assets"."site_id"';

describe('resolveNetworkAssetScope: organizations', () => {
  it('R1: refuses an organization of another partner to a partner user', () => {
    expect(resolveNetworkAssetScope(auth('partner', [ORG_A, ORG_B]), undefined, { orgId: ORG_C }))
      .toEqual({ ok: false, status: 403, error: 'Access to this organization denied' });
  });

  it('R1: refuses a sibling organization to an organization user', () => {
    expect(resolveNetworkAssetScope(auth('organization', [ORG_A]), undefined, { orgId: ORG_B }))
      .toEqual({ ok: false, status: 403, error: 'Access to this organization denied' });
  });

  it('gives an organization user that organization only, named or not', () => {
    for (const query of [{}, { orgId: ORG_A }]) {
      const { scope, restrictedToNothing } = resolved(auth('organization', [ORG_A]), undefined, query);
      expect(restrictedToNothing).toBe(false);
      const { sql: text, params } = conditionOf(scope);
      expect(text).toContain(ORG_COLUMN);
      expect(new Set(params)).toEqual(new Set([ORG_A]));
    }
  });

  it('gives a partner user every organization in reach when none is named', () => {
    const { scope, restrictedToNothing } = resolved(auth('partner', [ORG_A, ORG_B]), undefined, {});
    expect(scope).toMatchObject({ orgId: null, siteId: null, allowedSiteIds: undefined });
    expect(restrictedToNothing).toBe(false);
    const { sql: text, params } = conditionOf(scope);
    expect(text).toBe(`${ORG_COLUMN} in ($1, $2)`);
    expect(params).toEqual([ORG_A, ORG_B]);
  });

  it('narrows a partner user to the named organization and keeps the reach of the token beside it', () => {
    const { scope } = resolved(auth('partner', [ORG_A, ORG_B]), undefined, { orgId: ORG_B });
    expect(scope.orgId).toBe(ORG_B);
    const { sql: text, params } = conditionOf(scope);
    expect(text).toContain(`${ORG_COLUMN} = $`);
    expect(text).toContain(`${ORG_COLUMN} in (`);
    expect(text).not.toContain(' or ');
    expect(params).toContain(ORG_B);
    expect(params).not.toContain(ORG_C);
  });

  it('R2: a partner user with some organizations gets those only, and is refused another one', () => {
    const { scope } = resolved(auth('partner', [ORG_A]), undefined, {});
    expect(conditionOf(scope)).toMatchObject({ sql: `${ORG_COLUMN} = $1`, params: [ORG_A] });
    expect(resolveNetworkAssetScope(auth('partner', [ORG_A]), undefined, { orgId: ORG_B }))
      .toMatchObject({ ok: false, status: 403 });
  });

  it('a partner user with no organization matches none', () => {
    const { scope } = resolved(auth('partner', []), undefined, {});
    expect(conditionOf(scope)).toMatchObject({ sql: `${ORG_COLUMN} = $1`, params: [NIL_ORG] });
  });

  it('R7: system scope must name an organization, and gets that one', () => {
    expect(resolveNetworkAssetScope(auth('system', null), undefined, {}))
      .toEqual({ ok: false, status: 400, error: 'orgId is required for system scope' });
    // A site alone does not name the organization.
    expect(resolveNetworkAssetScope(auth('system', null), undefined, { siteId: SITE_A1 }))
      .toMatchObject({ ok: false, status: 400 });
    const { scope } = resolved(auth('system', null), undefined, { orgId: ORG_A });
    const { sql: text, params } = conditionOf(scope);
    expect(text).toContain(`${ORG_COLUMN} = $1`);
    expect(new Set(params)).toEqual(new Set([ORG_A]));
  });

  it.each(['organization', 'partner', 'system'] as const)('a malformed orgId is a 400 in %s scope', (scope) => {
    expect(resolveNetworkAssetScope(auth(scope, scope === 'system' ? null : [ORG_A]), undefined, { orgId: 'not-an-id' }))
      .toEqual({ ok: false, status: 400, error: 'Invalid orgId' });
  });
});

describe('resolveNetworkAssetScope: sites', () => {
  const user = auth('organization', [ORG_A]);

  it('R3: a caller limited to some sites gets those when no site is named', () => {
    const { scope, restrictedToNothing } = resolved(user, sitesOnly([SITE_A1]), {});
    expect(scope).toMatchObject({ siteId: null, allowedSiteIds: [SITE_A1] });
    expect(restrictedToNothing).toBe(false);
    const { sql: text, params } = conditionOf(scope);
    expect(text).toBe(`(${ORG_COLUMN} = $1 and ${SITE_COLUMN} in ($2))`);
    expect(params).toEqual([ORG_A, SITE_A1]);
  });

  it('R3: naming an own site is allowed, naming another one is refused', () => {
    const { scope } = resolved(user, sitesOnly([SITE_A1]), { siteId: SITE_A1 });
    expect(scope).toMatchObject({ siteId: SITE_A1, allowedSiteIds: [SITE_A1] });
    expect(resolveNetworkAssetScope(user, sitesOnly([SITE_A1]), { siteId: SITE_A2 }))
      .toEqual({ ok: false, status: 403, error: 'Access to this site denied' });
  });

  it('R3: every site of the list counts, not only the first', () => {
    const { scope } = resolved(user, sitesOnly([SITE_A1, SITE_A2]), {});
    expect(conditionOf(scope)).toMatchObject({
      sql: `(${ORG_COLUMN} = $1 and ${SITE_COLUMN} in ($2, $3))`,
      params: [ORG_A, SITE_A1, SITE_A2],
    });
    expect(resolveNetworkAssetScope(user, sitesOnly([SITE_A1, SITE_A2]), { siteId: SITE_A2 })).toMatchObject({ ok: true });
  });

  it('a site limit holds for a partner user too, beside the organizations', () => {
    const { scope } = resolved(auth('partner', [ORG_A, ORG_B]), sitesOnly([SITE_A1]), {});
    expect(conditionOf(scope)).toMatchObject({
      sql: `(${ORG_COLUMN} in ($1, $2) and ${SITE_COLUMN} in ($3))`,
      params: [ORG_A, ORG_B, SITE_A1],
    });
  });

  it('R4: an empty site list is restricted to nothing, and its condition matches nothing', () => {
    const { scope, restrictedToNothing } = resolved(user, sitesOnly([]), {});
    expect(restrictedToNothing).toBe(true);
    expect(conditionOf(scope).sql).toBe(`(${ORG_COLUMN} = $1 and false)`);
    expect(resolveNetworkAssetScope(user, sitesOnly([]), { siteId: SITE_A1 })).toMatchObject({ ok: false, status: 403 });
  });

  it.each([[null], ['a text'], [{ 0: SITE_A1 }]])('a site list that is not an array (%j) counts as no sites', (raw) => {
    const { scope, restrictedToNothing } = resolved(user, sitesOnly(raw), {});
    expect(scope.allowedSiteIds).toEqual([]);
    expect(restrictedToNothing).toBe(true);
    expect(resolveNetworkAssetScope(user, sitesOnly(raw), { siteId: SITE_A1 })).toMatchObject({ ok: false, status: 403 });
  });

  it('a caller without a site limit may name any site, always inside the organizations in reach', () => {
    for (const permissions of [undefined, sitesOnly(undefined)]) {
      const { scope, restrictedToNothing } = resolved(user, permissions, { siteId: SITE_A2 });
      expect(restrictedToNothing).toBe(false);
      expect(conditionOf(scope)).toMatchObject({
        sql: `(${ORG_COLUMN} = $1 and ${SITE_COLUMN} = $2)`,
        params: [ORG_A, SITE_A2],
      });
    }
  });
});

describe('networkAssetScopeCondition', () => {
  const base: NetworkAssetScope = {
    orgCondition: (column) => eq(column, ORG_A), orgId: null, siteId: null, allowedSiteIds: undefined,
  };

  it('applies the named site and the site limit together', () => {
    expect(conditionOf({ ...base, siteId: SITE_A2, allowedSiteIds: [SITE_A1] })).toMatchObject({
      sql: `(${ORG_COLUMN} = $1 and ${SITE_COLUMN} = $2 and ${SITE_COLUMN} in ($3))`,
      params: [ORG_A, SITE_A2, SITE_A1],
    });
  });

  it('applies orgId also when the organization condition gives nothing', () => {
    expect(conditionOf({ ...base, orgCondition: () => undefined, orgId: ORG_B }))
      .toMatchObject({ sql: `${ORG_COLUMN} = $1`, params: [ORG_B] });
  });

  it('throws without any organization, also when a site is named', () => {
    const none: NetworkAssetScope = { ...base, orgCondition: () => undefined };
    expect(() => networkAssetScopeCondition(none)).toThrow('network asset read requires an org scope');
    expect(() => networkAssetScopeCondition({ ...none, siteId: SITE_A1, allowedSiteIds: [SITE_A1] }))
      .toThrow('network asset read requires an org scope');
  });
});
