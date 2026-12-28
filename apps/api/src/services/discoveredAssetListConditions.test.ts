import { describe, expect, it } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { discoveredAssetListWhere } from './discoveredAssetListConditions';

const ORG = '11111111-1111-4111-8111-111111111111';
const SITE_A = '33333333-3333-4333-8333-333333333333';
const SITE_B = '44444444-4444-4444-8444-444444444444';
const DEVICE = '55555555-5555-4555-8555-555555555555';

const dialect = new PgDialect();

function compiledWhere(result: ReturnType<typeof discoveredAssetListWhere>) {
  if (result.kind !== 'where') throw new Error(`expected a WHERE, got ${result.kind}`);
  return result.where ? dialect.sqlToQuery(result.where as SQL) : undefined;
}

describe('discoveredAssetListWhere', () => {
  it('a named site outside the allowlist is refused, an empty allowlist included', () => {
    expect(discoveredAssetListWhere({ orgId: ORG, siteId: SITE_B }, { allowedSiteIds: [SITE_A] })).toEqual({ kind: 'site_denied' });
    expect(discoveredAssetListWhere({ orgId: ORG, siteId: SITE_A }, { allowedSiteIds: [] })).toEqual({ kind: 'site_denied' });
  });

  it('no site named and an empty allowlist matches nothing', () => {
    expect(discoveredAssetListWhere({ orgId: ORG }, { allowedSiteIds: [] })).toEqual({ kind: 'no_sites' });
  });

  it('no site named narrows a restricted caller to its allowed sites', () => {
    const where = compiledWhere(discoveredAssetListWhere({ orgId: ORG }, { allowedSiteIds: [SITE_A, SITE_B] }));
    expect(where?.sql).toBe('("discovered_assets"."org_id" = $1 and "discovered_assets"."site_id" in ($2, $3))');
    expect(where?.params).toEqual([ORG, SITE_A, SITE_B]);
  });

  it('a named site in the allowlist narrows to that site', () => {
    const where = compiledWhere(discoveredAssetListWhere({ orgId: ORG, siteId: SITE_A }, { allowedSiteIds: [SITE_A, SITE_B] }));
    expect(where?.sql).toBe('("discovered_assets"."org_id" = $1 and "discovered_assets"."site_id" = $2)');
    expect(where?.params).toEqual([ORG, SITE_A]);
  });

  it('an unrestricted caller: the organization alone, or nothing at all', () => {
    const org = compiledWhere(discoveredAssetListWhere({ orgId: ORG }, {}));
    expect(org?.sql).toBe('"discovered_assets"."org_id" = $1');
    expect(compiledWhere(discoveredAssetListWhere({ orgId: null }, undefined))).toBeUndefined();
  });

  it('approvalStatus, assetType and linkedDeviceId are each ANDed in', () => {
    const where = compiledWhere(discoveredAssetListWhere(
      { orgId: ORG, siteId: SITE_A, approvalStatus: 'approved', assetType: 'printer', linkedDeviceId: DEVICE },
      undefined,
    ));
    expect(where?.sql).toBe(
      '("discovered_assets"."org_id" = $1 and "discovered_assets"."site_id" = $2 and "discovered_assets"."approval_status" = $3'
      + ' and "discovered_assets"."asset_type" = $4 and "discovered_assets"."linked_device_id" = $5)',
    );
    expect(where?.params).toEqual([ORG, SITE_A, 'approved', 'printer', DEVICE]);
  });
});
