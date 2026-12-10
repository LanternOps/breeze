/**
 * `discovered_assets_linked_device_idx`: the partial index on
 * `discovered_assets(linked_device_id) WHERE linked_device_id IS NOT NULL` that
 * serves the device-to-asset lookups a device move and a device deletion make
 * while they hold the device row (services/deviceAssetLockOrder.ts). Without it
 * each lookup reads every asset row of the table under a device lock.
 *
 * Pinned here: the migration and the schema declare the same index, and the
 * statements the move and the deletion ship plan onto it as `breeze_app`.
 */
import './setup';

import { describe, expect, it } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { discoveredAssets } from '../../db/schema';
import {
  detachLinkedDiscoveredAssetsOutsideOrg,
  lockLinkedDiscoveredAssets,
} from '../../services/deviceAssetLockOrder';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { explainAsBreezeApp, seedSkewedRows } from './explainAsBreezeApp';
import { getTestDb } from './setup';

const INDEX = 'discovered_assets_linked_device_idx';
const sys = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

/** The exact statement a lock-order helper sends, captured instead of run. */
async function statementOf(run: (executor: { execute(query: SQL): Promise<unknown> }) => Promise<void>): Promise<SQL> {
  let captured: SQL | undefined;
  await run({ execute: async (query) => { captured = query; return []; } });
  return captured!;
}

/** One org with a device, 2,000 unlinked assets and a handful linked to the device. */
async function seed() {
  const f = await sys(async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const other = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const device = await createDevice({ orgId: org.id, siteId: site!.id });
    return { partner, org, other, site: site!, device };
  });
  const rows = Array.from({ length: 2000 }, (_, i) => ({
    orgId: f.org.id,
    siteId: f.site.id,
    ipAddress: `10.${70 + Math.floor(i / 65025)}.${Math.floor(i / 255) % 255}.${(i % 255) + 1}`,
    assetType: 'workstation' as const,
    linkedDeviceId: i < 4 ? f.device.id : null,
    linkSource: i < 4 ? ('auto' as const) : null,
  }));
  await seedSkewedRows(discoveredAssets, rows);
  await getTestDb().execute(sql`ANALYZE discovered_assets`);
  return f;
}

describe(INDEX, () => {
  it('the migration and the schema declare the same partial index, and it is valid', async () => {
    const rows = await getTestDb().execute<{ indexdef: string; valid: boolean }>(sql`
      SELECT pg_get_indexdef(i.indexrelid) AS indexdef, i.indisvalid AS valid
        FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
       WHERE i.indrelid = 'public.discovered_assets'::regclass AND c.relname = ${INDEX}
    `);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.valid).toBe(true);
    expect(rows[0]!.indexdef).toMatch(/USING btree \(linked_device_id\) WHERE \(linked_device_id IS NOT NULL\)$/);
    const declared = getTableConfig(discoveredAssets).indexes.find((i) => i.config.name === INDEX);
    expect(declared).toBeDefined();
    expect(declared!.config.unique).toBe(false);
    expect(declared!.config.columns.map((c) => ('name' in c ? c.name : null))).toEqual(['linked_device_id']);
    expect(new PgDialect().sqlToQuery(declared!.config.where!).sql).toBe('linked_device_id IS NOT NULL');
  });

  it('the move\'s link clear finds the device\'s assets through the index', async () => {
    const f = await seed();
    const statement = await statementOf((executor) => detachLinkedDiscoveredAssetsOutsideOrg(executor, f.device.id, f.other.id));
    const plan = await explainAsBreezeApp({ orgId: f.org.id, sql: statement });
    expect(plan.usesIndex(INDEX), plan.plan).toBe(true);
    expect(plan.hasSeqScan, plan.plan).toBe(false);
  });

  it('the deletion\'s asset lock finds the device\'s assets through the index', async () => {
    const f = await seed();
    const statement = await statementOf((executor) => lockLinkedDiscoveredAssets(executor, f.device.id));
    const plan = await explainAsBreezeApp({ orgId: f.org.id, sql: statement });
    expect(plan.usesIndex(INDEX), plan.plan).toBe(true);
    expect(plan.hasSeqScan, plan.plan).toBe(false);
  });
});
