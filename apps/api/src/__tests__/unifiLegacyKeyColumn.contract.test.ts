/**
 * #12279 step 1: no production file reads or writes the legacy column
 * `unifi_integrations.api_key_encrypted`. It stays in the database for one
 * release, for v0.133.0 instances, and is then dropped, so a new user of it would
 * break at the drop. Drizzle access is impossible (the field left the schema);
 * this scan pins raw SQL. `unifi_integration_keys.api_key_encrypted` is the live
 * column and is not matched. The rotation registry still lists the legacy column
 * by design (services/encryptedColumnRegistry.ts); it is data, not SQL.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { getTableColumns } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { unifiIntegrations } from '../db/schema/unifi';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const SCAN_ROOTS = ['apps/api/src', 'apps/api/scripts', 'ee'].map((p) => join(REPO_ROOT, p));

/** Names both in prose and as rotation data, never in SQL: a rotation re-seals the column until the drop. */
const REGISTRY = 'apps/api/src/services/encryptedColumnRegistry.ts';

/** One SQL statement that names the table as a target or source, and then the column. */
const LEGACY_COLUMN = /\b(?:update|into|from|join)\s+(?:public\.)?"?unifi_integrations"?\b[^;`]{0,400}?\bapi_key_encrypted\b|\bselect\b[^;`]{0,400}?\bapi_key_encrypted\b[^;`]{0,400}?\bfrom\s+(?:public\.)?"?unifi_integrations"?\b/i;

function productionFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return ['node_modules', 'dist', '__tests__', '.tsbuild'].includes(e.name) ? [] : productionFiles(path);
    return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [path] : [];
  });
}

describe('unifi_integrations.api_key_encrypted is unused (#12279)', () => {
  it('is not in the Drizzle table', () => {
    expect(Object.values(getTableColumns(unifiIntegrations)).map((c) => c.name)).not.toContain('api_key_encrypted');
  });

  it('no production file names it in raw SQL', () => {
    const files = SCAN_ROOTS.flatMap(productionFiles);
    expect(files.length).toBeGreaterThan(500);
    expect(files.filter((f) => LEGACY_COLUMN.test(readFileSync(f, 'utf8'))).map((f) => relative(REPO_ROOT, f)).filter((f) => f !== REGISTRY)).toEqual([]);
  });

  it('the scan matches the legacy column and not the live one', () => {
    for (const hit of [
      'UPDATE unifi_integrations SET api_key_encrypted = $1',
      'INSERT INTO unifi_integrations (id, partner_id, api_key_encrypted) VALUES ($1, $2, $3)',
      'SELECT id, api_key_encrypted FROM public.unifi_integrations',
    ]) expect(LEGACY_COLUMN.test(hit), hit).toBe(true);
    for (const miss of [
      'SELECT api_key_encrypted FROM unifi_integration_keys',
      'UPDATE unifi_integration_keys SET api_key_encrypted = $1',
      'SELECT id FROM unifi_integrations WHERE is_active',
    ]) expect(LEGACY_COLUMN.test(miss), miss).toBe(false);
  });
});
