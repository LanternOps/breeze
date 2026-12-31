/**
 * Parts of later backups must not slow the pages of an organization that has
 * none (#14633). Every backup read leaves parts out by looking up two sets
 * that span all organizations. Planned here on real Postgres with parts
 * stored: each set comes from its own partial index, never from all parts.
 */
import './setup';
import { sql, type SQL } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { laterSeriesSql } from '../../services/backupSeedBlock';
import { laterCheckpointSql, laterSeriesOwners, unpromotedPartSql } from '../../services/backupSeedProtection';
import { seedWriteTenant } from './backupWriteFixtures';
import { getTestDb } from './setup';

type Plan = { 'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; Alias?: string; Plans?: Plan[] };

/** How the plan reads the table under this alias. */
async function readsOf(query: SQL, alias: string) {
  const [row] = await getTestDb().execute<{ 'QUERY PLAN': [{ Plan: Plan }] }>(sql`explain (format json) ${query}`);
  const reads: string[] = [];
  const visit = (node: Plan): void => {
    if (node.Alias === alias) reads.push(node['Index Name'] ?? node.Plans?.[0]?.['Index Name'] ?? node['Node Type']);
    node.Plans?.forEach(visit);
  };
  visit(row!['QUERY PLAN'][0].Plan);
  return reads;
}

it('reads the parts of every organization from their own indexes', async () => {
  const busy = await seedWriteTenant();
  const other = await seedWriteTenant();
  await getTestDb().transaction(async tx => {
    await tx.execute(sql`set local session_replication_role = replica`);
    // 100 later series of 100 parts each. No final part waits.
    await tx.execute(sql`
      with parts as (
        insert into backup_jobs (org_id, device_id, config_id, status, type, storage_identity, snapshot_id,
          base_snapshot_id, seed_series_id, seed_ordinal, seed_slice_kind)
        select ${busy.orgId}, ${busy.deviceId}, ${busy.configId}, 'checkpointed', 'scheduled', 's3::plans',
          'plan-' || s || '-' || n, 'plan-' || s || '-' || (n - 1), md5(s::text)::uuid, n, 'reconcile'
        from generate_series(1, 100) s, generate_series(1, 100) n
        returning *
      )
      insert into backup_snapshots (org_id, job_id, device_id, config_id, snapshot_id, storage_identity,
        seed_series_id, seed_ordinal, coverage_kind, seed_promoted_at)
      select org_id, id, device_id, config_id, snapshot_id, storage_identity, seed_series_id, seed_ordinal, 'seed_checkpoint', now()
      from parts`);
  });
  await getTestDb().execute(sql`analyze backup_jobs, backup_snapshots`);

  const jobs = sql`select count(*) from backup_jobs where org_id = ${other.orgId}
    and not ${laterCheckpointSql()} and not ${unpromotedPartSql()}`;
  expect(await readsOf(jobs, 'part')).toEqual(['backup_snapshots_waiting_part_idx']);
  const pins = await readsOf(jobs, 'pin');
  pins.push(...await readsOf(jobs, 'pin_1'));
  expect(pins).toEqual(['backup_jobs_later_series_idx', 'backup_jobs_later_series_idx']);

  const series = sql`select id from backup_seed_series where org_id = ${other.orgId} and ${laterSeriesSql(laterSeriesOwners)}`;
  expect(await readsOf(series, 'pin')).toEqual(['backup_jobs_later_series_idx']);
});
