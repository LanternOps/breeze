/** Progressive seeding (#13550). Only fixtures write series until the dispatch wave. */
import './setup';

import { randomUUID } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { isPgForeignKeyViolation, isPgUniqueViolation, pgErrorCode, pgErrorNode } from '@breeze/shared/pgErrors';
import { closeDb, db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { backupConfigs } from '../../db/schema';
import { deleteDeviceCascade, type DeviceDeletionTx } from '../../services/deviceDeletion';
import { moveDeviceOrgInTransaction } from '../../services/deviceOrgMove/moveDeviceOrgInTransaction';
import { executeOrgMerge } from '../../services/orgMerge';
import { cascadeDeleteOrg } from '../../services/tenantCascade';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

afterAll(() => closeDb());

const admin = (query: SQL) => getTestDb().execute(query);
const insertId = async (query: SQL) => (await getTestDb().execute<{ id: string }>(query))[0]!.id;

function orgContext(orgId: string): DbAccessContext {
  return { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null };
}

async function selection(partnerId: string) {
  const { id: orgId } = await createOrganization({ partnerId });
  const { id: siteId } = await createSite({ orgId });
  const { id: deviceId } = await createDevice({ orgId, siteId });
  const [config] = await getTestDb().insert(backupConfigs).values({
    orgId, name: `seed-${randomUUID()}`, type: 'file', provider: 'local',
    providerConfig: { path: '/tmp/seed' },
  }).returning({ id: backupConfigs.id });
  return { orgId, siteId, deviceId, configId: config!.id };
}
type Selection = Awaited<ReturnType<typeof selection>>;

function openSeries({ orgId, deviceId, configId }: Selection) {
  return sql`
    INSERT INTO backup_seed_series
      (org_id, device_id, config_id, storage_identity, layout_fingerprint, filter_fingerprint, phase)
    VALUES (${orgId}, ${deviceId}, ${configId}, 'local::/tmp/seed', ${'a'.repeat(64)}, ${'b'.repeat(64)}, 'inventorying')
    RETURNING id`;
}

// Exercise both directions of the series/snapshot cycle on every lifecycle path.
async function checkpoint(s: Selection) {
  const series = await insertId(openSeries(s));
  const job = await insertId(sql`
    INSERT INTO backup_jobs (org_id, device_id, config_id, status, seed_series_id, seed_ordinal, seed_slice_kind, seed_base_epoch)
    VALUES (${s.orgId}, ${s.deviceId}, ${s.configId}, 'checkpointed', ${series}, 1, 'seed', 0)
    RETURNING id`);
  const snapshot = await insertId(sql`
    INSERT INTO backup_snapshots
      (org_id, device_id, config_id, job_id, snapshot_id, storage_identity, backup_type, seed_series_id, seed_ordinal, coverage_kind)
    VALUES (${s.orgId}, ${s.deviceId}, ${s.configId}, ${job}, ${randomUUID()}, 'local::/tmp/seed', 'file', ${series}, 1, 'seed_checkpoint')
    RETURNING id`);
  await admin(sql`
    UPDATE backup_seed_series SET phase = 'seeding', pending_snapshot_db_id = ${snapshot}
    WHERE id = ${series}`);
  return { series, job, snapshot };
}
type Checkpoint = Awaited<ReturnType<typeof checkpoint>>;

async function assertLinks({ series, job, snapshot }: Checkpoint, orgId: string, moved: boolean) {
  expect(await admin(sql`SELECT org_id, pending_snapshot_db_id FROM backup_seed_series WHERE id = ${series}`))
    .toEqual(moved ? [] : [{ org_id: orgId, pending_snapshot_db_id: snapshot }]);
  const expected = [{ org_id: orgId, seed_series_id: moved ? null : series }];
  expect(await admin(sql`SELECT org_id, seed_series_id FROM backup_jobs WHERE id = ${job}`)).toEqual(expected);
  expect(await admin(sql`SELECT org_id, seed_series_id FROM backup_snapshots WHERE id = ${snapshot}`)).toEqual(expected);
}

describe('backup_seed_series tenancy and lifecycle', () => {
  it('hides another org’s series and refuses an otherwise valid insert into that org', async () => {
    const partner = await createPartner();
    const a = await selection(partner.id);
    const b = await selection(partner.id);
    const context = orgContext(a.orgId);
    await expect(withDbAccessContext(context, () => db.execute(openSeries(b))))
      .rejects.toSatisfy((err: unknown) => pgErrorCode(err) === '42501'
        && /row-level security/i.test(String(pgErrorNode(err)?.message)));
    const own = await insertId(openSeries(a));
    const other = await insertId(openSeries(b));
    expect(await withDbAccessContext(context, () => db.execute(sql`
      SELECT id FROM backup_seed_series WHERE id IN (${own}, ${other})`))).toEqual([{ id: own }]);
  });

  it('rejects cross-org pointers in both directions even with RLS bypassed', async () => {
    const partner = await createPartner();
    const a = await checkpoint(await selection(partner.id));
    const b = await checkpoint(await selection(partner.id));
    for (const query of [
      sql`UPDATE backup_seed_series SET base_snapshot_db_id = ${b.snapshot} WHERE id = ${a.series}`,
      sql`UPDATE backup_seed_series SET pending_snapshot_db_id = ${b.snapshot} WHERE id = ${a.series}`,
      sql`UPDATE backup_jobs SET seed_series_id = ${b.series} WHERE id = ${a.job}`,
      sql`UPDATE backup_snapshots SET seed_series_id = ${b.series} WHERE id = ${a.snapshot}`,
    ]) {
      await expect(admin(query)).rejects.toSatisfy((err: unknown) => isPgForeignKeyViolation(err));
    }
  });

  it('allows only one open series for a legacy selection with NULL link and mode', async () => {
    const s = await selection((await createPartner()).id);
    const first = await insertId(openSeries(s));
    await expect(admin(openSeries(s))).rejects.toSatisfy((err: unknown) => isPgUniqueViolation(err));
    await admin(sql`UPDATE backup_seed_series SET phase = 'superseded', closed_at = now() WHERE id = ${first}`);
    expect(await insertId(openSeries(s))).not.toBe(first);
  });

  it('clears only the pending pointer when its snapshot is deleted', async () => {
    const s = await selection((await createPartner()).id);
    const { snapshot, series } = await checkpoint(s);
    await admin(sql`DELETE FROM backup_snapshots WHERE id = ${snapshot}`);
    expect(await admin(sql`SELECT org_id, pending_snapshot_db_id FROM backup_seed_series WHERE id = ${series}`))
      .toEqual([{ org_id: s.orgId, pending_snapshot_db_id: null }]);
  });

  it('repoints the linked series, job and snapshot together on org merge', async () => {
    const { id: partnerId } = await createPartner();
    const actor = await createUser({ partnerId });
    const source = await selection(partnerId);
    const target = await createOrganization({ partnerId });
    const links = await checkpoint(source);
    vi.stubEnv('ORG_MERGE_FENCE_DRAIN_MS', '0');
    try {
      await executeOrgMerge({
        loserOrgId: source.orgId, survivorOrgId: target.id, partnerId,
        performedBy: actor.id, performedByEmail: actor.email,
      });
    } finally {
      vi.unstubAllEnvs();
    }
    await assertLinks(links, target.id, false);
  });

  it.each(['raw', 'app'])('drops only the series and detaches moved history on a %s device move', async (path) => {
    const { id: partnerId } = await createPartner();
    const actor = await createUser({ partnerId });
    const source = await selection(partnerId);
    const target = await selection(partnerId);
    const links = await checkpoint(source);
    const untouched = await checkpoint(target);
    await withDbAccessContext({
      scope: 'partner', orgId: null, accessibleOrgIds: [source.orgId, target.orgId],
      accessiblePartnerIds: [partnerId], userId: actor.id,
    }, async () => {
      if (path === 'raw') {
        await db.execute(sql`UPDATE devices SET org_id = ${target.orgId}, site_id = ${target.siteId}
          WHERE id = ${source.deviceId}`);
      } else {
        await db.transaction((tx) => moveDeviceOrgInTransaction(tx, {
          deviceId: source.deviceId, sourceOrgId: source.orgId, targetOrgId: target.orgId,
          targetSiteId: target.siteId, targetOrgName: 'target', deviceLinkGroupId: null,
          acceptCurrencyMismatch: false, actor: { userId: actor.id, allowedSiteIds: undefined },
          stepUp: null, via: 'generic_move',
        }));
      }
    });
    await assertLinks(links, target.orgId, true);
    await assertLinks(untouched, target.orgId, false);
  });

  it.each(['device', 'org'])('erases all linked records during %s deletion', async (scope) => {
    const { id: partnerId } = await createPartner();
    const s = await selection(partnerId);
    const { series, job, snapshot } = await checkpoint(s);
    if (scope === 'device') {
      await withSystemDbAccessContext(() => db.transaction(async (tx) => {
        await deleteDeviceCascade(tx as unknown as DeviceDeletionTx, s.deviceId);
      }));
    } else {
      const actor = await createUser({ partnerId });
      await cascadeDeleteOrg(s.orgId, actor.id);
      expect(await admin(sql`SELECT id FROM organizations WHERE id = ${s.orgId}`)).toHaveLength(0);
    }
    expect(await admin(sql`SELECT id FROM devices WHERE id = ${s.deviceId}`)).toHaveLength(0);
    expect(await admin(sql`SELECT id FROM backup_seed_series WHERE id = ${series}`)).toHaveLength(0);
    expect(await admin(sql`SELECT id FROM backup_jobs WHERE id = ${job}`)).toHaveLength(0);
    expect(await admin(sql`SELECT id FROM backup_snapshots WHERE id = ${snapshot}`)).toHaveLength(0);
  });
});
