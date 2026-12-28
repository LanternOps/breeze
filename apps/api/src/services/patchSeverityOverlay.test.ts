import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import {
  DEVICE_CLASSIFIED_PATCH_SOURCES,
  EFFECTIVE_PATCH_CATEGORY_SQL,
  EFFECTIVE_PATCH_SEVERITY_SQL,
  GROUPED_CATALOG_EFFECTIVE_PATCH_CATEGORY_SQL,
  GROUPED_CATALOG_EFFECTIVE_PATCH_SEVERITY_SQL,
  catalogEffectivePatchCategorySql,
  effectivePatchSeverityFor,
} from './patchSeverityOverlay';

const dialect = new PgDialect();

describe('sources classified by each device', () => {
  it('are every source except third-party', () => {
    expect([...DEVICE_CLASSIFIED_PATCH_SOURCES].sort()).toEqual(['apple', 'custom', 'linux', 'microsoft']);
  });

  it('are where the effective severity and category skip the shared values', () => {
    for (const fragment of [EFFECTIVE_PATCH_SEVERITY_SQL, EFFECTIVE_PATCH_CATEGORY_SQL]) {
      const text = dialect.sqlToQuery(fragment).sql;
      expect(text).toContain(`IN ('microsoft', 'apple', 'linux', 'custom') THEN NULL`);
      expect(text).toContain('"patches"."source"');
    }
  });

  it('apply the same rule to raw-SQL readers with table aliases', () => {
    const text = dialect.sqlToQuery(effectivePatchSeverityFor(sql`p.source`, sql`p.severity`, sql`dp.reported_severity`)).sql;
    expect(text).toBe(
      `COALESCE((CASE WHEN p.source::text IN ('microsoft', 'apple', 'linux', 'custom') THEN NULL ELSE NULLIF(p.severity::text, 'unknown') END), dp.reported_severity::text, 'unknown')::patch_severity`,
    );
  });
});

describe('grouped catalog-row severity and category (GET /patches)', () => {
  const text = (fragment: Parameters<typeof dialect.sqlToQuery>[0]) => dialect.sqlToQuery(fragment).sql;

  it('reads the trusted shared value first, then the grouped device rows, and carries no scoping of its own', () => {
    const severity = text(GROUPED_CATALOG_EFFECTIVE_PATCH_SEVERITY_SQL);
    expect(severity).toMatch(/^COALESCE\(\(CASE WHEN "patches"."source"::text IN/);
    expect(severity).toContain('MIN(');
    expect(severity).toContain('"device_patches"."reported_severity"');
    expect(severity).not.toContain('SELECT');
    const category = text(GROUPED_CATALOG_EFFECTIVE_PATCH_CATEGORY_SQL);
    expect(category).toMatch(/^COALESCE\(\(CASE WHEN "patches"."source"::text IN/);
    expect(category).not.toContain('SELECT');
  });

  it('picks the category with the same feature-wins aggregate as the correlated form', () => {
    const grouped = text(GROUPED_CATALOG_EFFECTIVE_PATCH_CATEGORY_SQL);
    const correlated = text(catalogEffectivePatchCategorySql([sql`true`]));
    const pick = /CASE\s+WHEN bool_or\(lower\("device_patches"."reported_category"\)[\s\S]*?\)\)\[1\]\s+END/;
    expect(grouped.match(pick)?.[0]).toBeDefined();
    expect(grouped.match(pick)?.[0]).toBe(correlated.match(pick)?.[0]);
    // Rows with no category stay out of the most-recent pick.
    expect(grouped).toContain('FILTER (WHERE "device_patches"."reported_category" IS NOT NULL)');
    expect(grouped).toContain('ORDER BY "device_patches"."last_checked_at" DESC NULLS LAST, "device_patches"."id" DESC');
  });
});
