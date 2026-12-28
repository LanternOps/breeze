/**
 * A manual "Check now" result against real Postgres (BREEZE-69). The agent
 * reports the average ping time in fractions of a millisecond; the column was an
 * INTEGER, so Postgres refused the write (22P02) and the answer was lost. Only a
 * real database rejects the parameter, so the mocked unit suite could not see it.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { getTestDb } from './setup';
import { createPartner, createOrganization, createSite } from './db-utils';
import { withSystemDbAccessContext } from '../../db';
import { discoveredAssets } from '../../db/schema';
import { applyProbeResult, buildProbeCommandId } from '../../services/assetProbe';

const MIGRATION = readFileSync(
  join(__dirname, '../../../migrations/2027-03-02-140000-discovered-assets-probe-response-real.sql'),
  'utf8',
);

async function seedPendingProbe() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const [asset] = await getTestDb().insert(discoveredAssets).values({
    orgId: org.id, siteId: site.id, ipAddress: '10.13.0.33', lastProbeStatus: 'pending', lastProbeAt: new Date(),
  }).returning({ id: discoveredAssets.id });
  const commandId = buildProbeCommandId(asset!.id);
  await getTestDb().update(discoveredAssets).set({ lastProbeRef: commandId }).where(eq(discoveredAssets.id, asset!.id));
  return { assetId: asset!.id, siteId: site.id, commandId };
}

describe('applyProbeResult against Postgres', () => {
  it('stores a fractional response time', async () => {
    const { assetId, siteId, commandId } = await seedPendingProbe();
    const applied = await withSystemDbAccessContext(() => applyProbeResult({
      commandId, assetId, expectedIp: '10.13.0.33', expectedSiteId: siteId, status: 'ok', responseMs: 1.952, error: null,
    }));
    expect(applied).toBe(true);
    const [row] = await getTestDb().select({ status: discoveredAssets.lastProbeStatus, ms: discoveredAssets.lastProbeResponseMs })
      .from(discoveredAssets).where(eq(discoveredAssets.id, assetId));
    expect(row!.status).toBe('ok');
    expect(row!.ms).toBeCloseTo(1.952, 3);
  });

  it('the migration keeps stored values and is a no-op when it runs again', async () => {
    const { assetId } = await seedPendingProbe();
    // All in one transaction that rolls back, so a failure cannot leave the
    // shared test schema with the old column type.
    const rollback = new Error('roll back');
    let stored: number | null | undefined;
    let dataType: string | undefined;
    await expect(getTestDb().transaction(async (tx) => {
      await tx.update(discoveredAssets).set({ lastProbeResponseMs: 12 }).where(eq(discoveredAssets.id, assetId));
      await tx.execute(sql.raw('ALTER TABLE public.discovered_assets ALTER COLUMN last_probe_response_ms TYPE integer'));
      await tx.execute(sql.raw(MIGRATION));
      await tx.execute(sql.raw(MIGRATION));
      const [row] = await tx.select({ ms: discoveredAssets.lastProbeResponseMs })
        .from(discoveredAssets).where(eq(discoveredAssets.id, assetId));
      stored = row?.ms;
      const [column] = await tx.execute<{ data_type: string }>(sql`
        SELECT data_type FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'discovered_assets' AND column_name = 'last_probe_response_ms'`);
      dataType = column?.data_type;
      throw rollback;
    })).rejects.toBe(rollback);
    expect(stored).toBe(12);
    expect(dataType).toBe('real');
  });
});
