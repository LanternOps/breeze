import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { eq, type SQL } from 'drizzle-orm';
import { devices } from '../db/schema';
import {
  EFFECTIVE_PATCH_DESCRIPTION_SQL,
  EFFECTIVE_PATCH_TITLE_SQL,
  EFFECTIVE_PATCH_VENDOR_SQL,
  catalogEffectiveDescriptionSql,
  catalogEffectiveIdentitySql,
  groupedCatalogEffectiveValuesSql,
} from './patchReportedAttributes';

const dialect = new PgDialect();
const text = (fragment: SQL) => dialect.sqlToQuery(fragment).sql;
const scope: SQL[] = [eq(devices.orgId, '00000000-0000-0000-0000-000000000001')];

describe('description', () => {
  it('is the device row\'s own report, never the shared catalog column', () => {
    expect(text(EFFECTIVE_PATCH_DESCRIPTION_SQL)).toContain('"device_patches"."reported_description"');
    expect(text(EFFECTIVE_PATCH_DESCRIPTION_SQL)).not.toContain('"patches"."description"');
  });

  it('on a catalog row comes only from devices in the caller\'s scope', () => {
    const scoped = text(catalogEffectiveDescriptionSql(scope));
    expect(scoped).toContain('"device_patches"."reported_description"');
    expect(scoped).not.toContain('"patches"."description"');
    expect(text(catalogEffectiveDescriptionSql(null))).not.toContain('"patches"."description"');
  });
});

describe('title and vendor of a curated row', () => {
  it('come from the row\'s curated catalog entry, not the shared catalog columns', () => {
    for (const fragment of [EFFECTIVE_PATCH_TITLE_SQL, EFFECTIVE_PATCH_VENDOR_SQL]) {
      const sqlText = text(fragment);
      expect(sqlText).toContain('FROM third_party_package_catalog tpc WHERE tpc.id = "patches"."curated_catalog_id"');
    }
    expect(text(EFFECTIVE_PATCH_TITLE_SQL)).toContain('tpc.friendly_name');
    expect(text(EFFECTIVE_PATCH_VENDOR_SQL)).toContain('tpc.vendor');
  });

  it('apply to the catalog-row form, with or without a device scope', () => {
    for (const deviceScope of [scope, null]) {
      const identity = catalogEffectiveIdentitySql(deviceScope);
      expect(text(identity.title)).toContain('tpc.friendly_name');
      expect(text(identity.title)).toContain('"patches"."curated_catalog_id"');
      expect(text(identity.vendor)).toContain('tpc.vendor');
      expect(text(identity.vendor)).toContain('"patches"."curated_catalog_id"');
    }
  });
});

describe('vendor of a row no curated entry describes', () => {
  // The shared vendor of an uncurated row is never written by an agent report
  // any more; any value there is what an earlier release copied from some
  // tenant's device. A tenant's view falls back to nothing instead, even when
  // its own report carries no vendor.
  const elseBranch = (fragment: SQL) => text(fragment).split(/\bELSE\b/)[1] ?? '';

  it('on a device row is the device\'s own report, never the shared column', () => {
    expect(elseBranch(EFFECTIVE_PATCH_VENDOR_SQL)).toContain('"device_patches"."reported_vendor"');
    expect(elseBranch(EFFECTIVE_PATCH_VENDOR_SQL)).not.toContain('"patches"."vendor"');
  });

  it('on a catalog row read with a device scope is from the scope\'s reports only, never the shared column', () => {
    const vendor = catalogEffectiveIdentitySql(scope).vendor;
    expect(elseBranch(vendor)).toContain('"device_patches"."reported_vendor"');
    expect(elseBranch(vendor)).not.toContain('"patches"."vendor"');
  });

  it('keeps the shared title as the uncurated fallback (see the writer-side tests in routes/agents/patches.test.ts)', () => {
    expect(elseBranch(EFFECTIVE_PATCH_TITLE_SQL)).toContain('"patches"."title"');
  });
});

describe('grouped catalog-row values (GET /patches)', () => {
  const grouped = groupedCatalogEffectiveValuesSql();
  const latest = (column: string) =>
    `(array_agg(${column} ORDER BY "device_patches"."last_checked_at" DESC NULLS LAST, "device_patches"."id" DESC)\n    FILTER (WHERE ${column} IS NOT NULL))[1]`;

  it('read the most recently checked report among the grouped device rows, as the correlated form orders them', () => {
    expect(text(grouped.packageId)).toContain(latest('"device_patches"."reported_package_id"'));
    expect(text(grouped.version)).toContain(latest('"device_patches"."available_version"'));
    expect(text(grouped.releaseDate)).toContain(latest('"device_patches"."reported_release_date"::text'));
    expect(text(grouped.description)).toBe(latest('"device_patches"."reported_description"'));
    // No subquery of their own over device rows: the grouped query's join and
    // WHERE are the tenant boundary.
    expect(text(catalogEffectiveDescriptionSql(scope))).toContain('FROM "device_patches"');
    for (const fragment of Object.values(grouped)) expect(text(fragment)).not.toContain('FROM "device_patches"');
  });

  it('keep the curated entry\'s title and vendor and never read the shared description or uncurated vendor', () => {
    expect(text(grouped.title)).toContain('tpc.friendly_name');
    expect(text(grouped.vendor)).toContain('tpc.vendor');
    const elseBranch = (fragment: SQL) => text(fragment).split(/\bELSE\b/)[1] ?? '';
    expect(elseBranch(grouped.vendor)).not.toContain('"patches"."vendor"');
    expect(elseBranch(grouped.title)).toContain('"patches"."title"');
    expect(text(grouped.description)).not.toContain('"patches"."description"');
    expect(text(grouped.requiresReboot)).toBe('COALESCE(BOOL_OR("device_patches"."reported_requires_reboot"), "patches"."requires_reboot")');
  });
});
