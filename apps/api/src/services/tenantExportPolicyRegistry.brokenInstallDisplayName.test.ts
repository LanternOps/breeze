import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { getTableColumns } from 'drizzle-orm';
import { deviceBrokenInstalls } from '../db/schema/patchOutcomes';
import { getTenantExportPolicyRegistry } from './tenantExportPolicyRegistry';

/**
 * `device_broken_installs.display_name` (#14618 item 3): the app's name as known when the record
 * opened. The export-policy suites that would catch a missing classification need a live database
 * (Integration Tests only), so the column is pinned here in Test API: the Drizzle schema, the export
 * policy and the migration agree on it.
 */
const MIGRATION = '../../migrations/2027-02-28-200000-broken-install-display-name.sql';

describe('device_broken_installs.display_name', () => {
  it('is in the Drizzle schema', () => {
    const names = Object.values(getTableColumns(deviceBrokenInstalls) as Record<string, { name: string }>)
      .map((column) => column.name);
    expect(names).toContain('display_name');
  });

  it('is an included column of the tenant export policy', () => {
    const policy = getTenantExportPolicyRegistry()['device_broken_installs'];
    expect(policy?.columns['display_name']?.decision).toBe('include');
  });

  it('is added by an idempotent migration whose backfill runs under system scope', () => {
    const migration = readFileSync(new URL(MIGRATION, import.meta.url), 'utf8');
    expect(migration).toMatch(/ADD COLUMN IF NOT EXISTS display_name text\b/);
    expect(migration).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/im);
    const elect = migration.indexOf(`set_config('breeze.scope', 'system', true)`);
    const write = migration.search(/^\s*UPDATE\b/m);
    expect(elect).toBeGreaterThan(-1);
    expect(write).toBeGreaterThan(elect);
    // Only unnamed records, and only when a name is found: a re-run changes nothing.
    expect(migration).toContain('r.display_name IS NULL');
    expect(migration).toContain('found.name IS NOT NULL');
    // Never the shared patch title (another tenant's report for an uncurated package).
    expect(migration).not.toMatch(/\bp\.title\b/);
    // The device's reported package id carries the agent's provider prefix (`winget:Zoom.Zoom`).
    expect(migration).toMatch(/lower\(dp\.reported_package_id\) IN \(lower\(r\.package_id\), 'winget:' \|\| lower\(r\.package_id\)\)/);
  });
});
