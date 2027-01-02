import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { getTableColumns } from 'drizzle-orm';
import { softwareDeployments } from '../db/schema/software';
import { getTenantExportPolicyRegistry } from './tenantExportPolicyRegistry';

/**
 * `software_deployments.request_id` (#13183): the id that joins the per-org
 * deployments one fleet request created. The export-policy suites that would
 * catch a missing classification need a live database (Integration Tests
 * only), so the column is pinned here in Test API: the Drizzle schema, the
 * export policy and the migration agree on it.
 */
const MIGRATION = '../../migrations/2027-02-25-120000-software-deployments-request-id.sql';

describe('software_deployments.request_id', () => {
  it('is in the Drizzle schema', () => {
    const names = Object.values(getTableColumns(softwareDeployments) as Record<string, { name: string }>)
      .map((column) => column.name);
    expect(names).toContain('request_id');
  });

  it('is an included column of the tenant export policy', () => {
    const policy = getTenantExportPolicyRegistry()['software_deployments'];
    expect(policy?.columns['request_id']?.decision).toBe('include');
  });

  it('is added by an idempotent migration with a plain (not unique) partial index', () => {
    const migration = readFileSync(new URL(MIGRATION, import.meta.url), 'utf8');
    expect(migration).toMatch(/ADD COLUMN IF NOT EXISTS request_id uuid\b/);
    expect(migration).toMatch(
      /CREATE INDEX IF NOT EXISTS software_deployments_request_id_idx\s+ON software_deployments \(request_id\) WHERE request_id IS NOT NULL/,
    );
    // One org can hold two rows of one request (platform split), and org merge
    // can bring two orgs' rows into one: never unique.
    expect(migration).not.toMatch(/CREATE\s+UNIQUE|UNIQUE\s*\(/i);
    expect(migration).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/im);
  });
});
