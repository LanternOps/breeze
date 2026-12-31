/**
 * discovered_assets_partner_export_idx serves the partner API's reads of one
 * site's approved network equipment. A partial index serves a query only when
 * the query's filter implies the index predicate, so the predicate must hold
 * every asset type the routes ask for. The migration that builds it replaces an
 * index that lacked three of them.
 */
import './setup';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { splitSqlStatements } from '../../db/autoMigrate';
import { createMigratedScratchDatabase, type ScratchDatabase } from './policyPredicateScratchDatabase';

const NEW = 'discovered_assets_partner_export_idx';
const OLD = 'discovered_assets_partner_export_site_idx';
const migration = readFileSync(path.join(__dirname, '../../../migrations/2027-03-05-150700-discovered-assets-partner-export-idx.sql'), 'utf8');
const route = (name: string) => readFileSync(path.join(__dirname, `../../routes/partnerApi/${name}.ts`), 'utf8');
/** Every asset type list the route's SQL asks for, as written. */
const typeLists = (name: string) => [...route(name).matchAll(/asset_type IN \(([^)]*)\)/g)].map((m) => m[1]!);

let scratch: ScratchDatabase;
let owner: Sql;
let site: { id: string; org_id: string };

const equipment = (types: string) => `
  SELECT a.id, a.asset_type FROM public.discovered_assets a
   WHERE a.org_id = '${site.org_id}' AND a.site_id = '${site.id}'
     AND a.approval_status = 'approved' AND a.asset_type IN (${types})
   ORDER BY a.id LIMIT 500`;
const migrate = async () => {
  for (const statement of splitSqlStatements(migration)) await owner.unsafe(statement);
};
/** The two indexes that exist, and whether each is valid. */
const indexes = async () => Object.fromEntries((await owner<{ name: string; valid: boolean }[]>`
  SELECT c.relname AS name, i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
   WHERE c.relname IN (${NEW}, ${OLD})`).map((r) => [r.name, r.valid]));

beforeAll(async () => {
  scratch = await createMigratedScratchDatabase('breeze_test_asset_idx');
  owner = scratch.owner;
  site = (await owner<{ id: string; org_id: string }[]>`SELECT id, org_id FROM sites LIMIT 1`)[0]!;
  // Twenty of each type and approval status.
  await owner`
    INSERT INTO discovered_assets (org_id, site_id, ip_address, asset_type, approval_status)
    SELECT ${site.org_id}, ${site.id}, '10.0.0.0'::inet + (row_number() OVER ())::int, t, s
      FROM unnest(enum_range(NULL::discovered_asset_type)) t, unnest(enum_range(NULL::discovered_asset_approval_status)) s,
           generate_series(1, 20)`;
}, 600_000);
afterAll(async () => { await scratch?.drop(); }, 60_000);

describe('the partner API index on discovered_assets', () => {
  it.each(['relationships', 'inventory'])('serves every equipment read of %s.ts', async (name) => {
    const lists = typeLists(name);
    expect(lists.length).toBeGreaterThan(0);
    for (const types of lists) {
      await owner.begin(async (tx) => {
        await tx`SET LOCAL enable_seqscan = off`; // the test table is too small to prefer an index
        expect(JSON.stringify(await tx.unsafe(`EXPLAIN (FORMAT JSON) ${equipment(types)}`))).toContain(NEW);
      });
    }
  });
});

describe('the migration', () => {
  beforeEach(async () => {
    await owner.unsafe(`DROP INDEX IF EXISTS ${NEW}`);
    await owner.unsafe(`CREATE INDEX IF NOT EXISTS ${OLD} ON discovered_assets (org_id, site_id, id)
      WHERE approval_status = 'approved' AND asset_type IN ('router', 'switch', 'firewall', 'access_point', 'nas')`);
  });

  it('replaces the old index, and applies again without a change', async () => {
    expect(await indexes()).toEqual({ [OLD]: true });
    await migrate();
    expect(await indexes()).toEqual({ [NEW]: true });
    await migrate();
    expect(await indexes()).toEqual({ [NEW]: true });
  });

  it('rebuilds an INVALID index an interrupted build left', async () => {
    // As an interrupted build leaves it: a reader older than the build holds up its last step.
    const reader = await owner.reserve();
    const builder = await owner.reserve();
    try {
      await reader`BEGIN ISOLATION LEVEL REPEATABLE READ`;
      await reader`SELECT 1 FROM discovered_assets LIMIT 1`;
      await builder`SET statement_timeout = '1s'`;
      await expect(builder.unsafe(splitSqlStatements(migration).find((s) => s.includes('CREATE INDEX CONCURRENTLY'))!)).rejects.toMatchObject({ code: '57014' });
    } finally {
      await reader`ROLLBACK`;
      await builder`RESET statement_timeout`;
      reader.release();
      builder.release();
    }
    expect(await indexes()).toEqual({ [OLD]: true, [NEW]: false });
    await migrate();
    expect(await indexes()).toEqual({ [NEW]: true });
  });
});
