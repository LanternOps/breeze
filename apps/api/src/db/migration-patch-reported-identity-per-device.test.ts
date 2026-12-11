import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Static check of 2027-02-14-140000-patch-reported-identity-per-device.sql.
 *
 * Once a shared `patches` row is marked as described by the curated catalog,
 * readers take its title and vendor as authoritative
 * (services/patchReportedAttributes.ts). The backfill that marks existing rows
 * therefore also copies the catalog's name and vendor onto them, the way ingest
 * does for a curated match (routes/agents/patches.ts). The runtime behaviour is
 * covered against Postgres by replaying the file; this pins the statement text.
 */
const MIGRATION = '2027-02-14-140000-patch-reported-identity-per-device.sql';
const source = readFileSync(join(__dirname, '../../migrations', MIGRATION), 'utf8');
const withoutComments = source.replace(/--[^\n]*/g, '');
const updates = withoutComments.match(/UPDATE\s+patches\s+p\b[\s\S]*?;/g) ?? [];
const setClause = (statement: string) => statement.match(/\bSET\b([\s\S]*?)\bFROM\b/)?.[1] ?? '';
/** The statements that mark rows (set `curated_catalog_id`). */
const backfills = updates.filter((statement) => /curated_catalog_id\s*=\s*c\.id/.test(setClause(statement)));
/** The statement that brings rows already marked in line with their catalog entry. */
const refreshes = updates.filter((statement) => !backfills.includes(statement));

describe(MIGRATION, () => {
  it('marks rows in two backfill statements, the exact package id and the winget-prefixed one', () => {
    expect(backfills).toHaveLength(2);
    expect(backfills[0]).toMatch(/p\.external_id\s*=\s*c\.package_id/);
    expect(backfills[1]).toMatch(/p\.external_id\s*=\s*'winget:'\s*\|\|\s*c\.package_id/);
  });

  it.each([0, 1])('backfill %i copies the catalog title and vendor onto the row it marks', (index) => {
    const statement = backfills[index]!;
    const set = setClause(statement);
    expect(set).toMatch(/curated_catalog_id\s*=\s*c\.id/);
    expect(set).toMatch(/\btitle\s*=\s*c\.friendly_name/);
    expect(set).toMatch(/\bvendor\s*=\s*COALESCE\(\s*c\.vendor\s*,\s*p\.vendor\s*\)/);
  });

  it('brings every already-marked row in line with its catalog entry, touching only rows that differ', () => {
    expect(refreshes).toHaveLength(1);
    const statement = refreshes[0]!;
    expect(setClause(statement)).not.toMatch(/curated_catalog_id/);
    expect(setClause(statement)).toMatch(/\btitle\s*=\s*c\.friendly_name/);
    expect(statement).toMatch(/p\.curated_catalog_id\s*=\s*c\.id/);
    expect(statement).toMatch(/IS DISTINCT FROM c\.friendly_name/);
  });

  it('elects system scope before the first write', () => {
    const election = withoutComments.indexOf("set_config('breeze.scope', 'system', true)");
    expect(election).toBeGreaterThanOrEqual(0);
    expect(election).toBeLessThan(withoutComments.search(/\bUPDATE\b/));
  });
});
