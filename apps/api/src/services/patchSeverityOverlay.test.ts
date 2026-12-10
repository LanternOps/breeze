import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import {
  DEVICE_CLASSIFIED_PATCH_SOURCES,
  EFFECTIVE_PATCH_CATEGORY_SQL,
  EFFECTIVE_PATCH_SEVERITY_SQL,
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
