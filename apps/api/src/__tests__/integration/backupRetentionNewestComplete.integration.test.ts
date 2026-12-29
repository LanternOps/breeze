/**
 * Retention keeps the newest complete backup of every selection (device,
 * configuration, policy link, mode, and the database or machine) until a newer
 * complete one of the same selection exists, as long as the policy still
 * covers it. In addition to the last restore point of the device and
 * configuration (backupRetentionRestorable.integration.test.ts).
 *
 * Real Postgres and the real `cleanupExpiredSnapshots`. The list of snapshots
 * is read as an organization user reads it.
 */
import { getTestDb } from './setup';

import { eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  backupJobs, backupProfiles, backupSnapshotAttestations, backupSnapshots, configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies,
  deviceGroupMemberships, deviceGroups, devices, restoreJobs,
} from '../../db/schema';
import { cleanupExpiredSnapshots } from '../../jobs/backupRetention';
import { resolveRetentionBlockers } from '../../services/backupRetentionBlockers';
import { loadDeviceBackupPolicies } from '../../services/backupSelectionPolicies';
import { resolveBackupConfigForDevice } from '../../services/featureConfigResolver';
import {
  addBackupPolicy, addDestination, addDevice, addSnapshot, DAY, daysLater, FILES, HYPER_V, nameOf, namesLeft, seedRetentionTenant,
  SQL_SERVER, sqlDatabase, virtualMachine, type RetentionTenant, type SnapshotOptions,
} from './backupRetentionFixtures';

/** What the snapshot list says keeps each snapshot past its expiry, by name. */
async function listed(t: RetentionTenant, deviceIds = [t.deviceId], narrowed = true, only?: string) {
  const rows = (await getTestDb().select().from(backupSnapshots).where(eq(backupSnapshots.orgId, t.orgId)))
    .filter(row => !only || nameOf(row.snapshotId) === only);
  const blockers = await withDbAccessContext({
    scope: 'organization', orgId: t.orgId, accessibleOrgIds: [t.orgId], accessiblePartnerIds: [], userId: null, currentPartnerId: t.partnerId,
  }, () => resolveRetentionBlockers(t.orgId, deviceIds, narrowed ? { listedSnapshots: rows } : {}));
  const names = (ids: ReadonlySet<string> | undefined) => rows.filter(row => ids?.has(row.id)).map(row => nameOf(row.snapshotId)).sort();
  return { restorePoint: names(blockers!.keptRestorePointIds), complete: names(blockers!.keptCompleteIds) };
}

/** Two cleanup runs give the same result; the list marks the same snapshots before and after. */
async function cleanUp(t: RetentionTenant, deviceId = t.deviceId) {
  const before = await listed(t, [deviceId]);
  expect(await listed(t, [deviceId], false)).toEqual(before);
  const result = await cleanupExpiredSnapshots(t.orgId);
  expect(result.failed).toBe(0);
  const left = await namesLeft(deviceId);
  expect(await listed(t, [deviceId])).toEqual(before);
  await cleanupExpiredSnapshots(t.orgId);
  expect(await namesLeft(deviceId)).toEqual(left);
  return { left, marked: before.complete, result };
}

/** Records that the server checked the snapshot and found it as attested. */
async function attest(row: typeof backupSnapshots.$inferSelect) {
  await getTestDb().insert(backupSnapshotAttestations).values({
    orgId: row.orgId, deviceId: row.deviceId, jobId: row.jobId, snapshotDbId: row.id, providerSnapshotId: row.snapshotId, storageIdentity: row.storageIdentity!,
    keyLayout: 'legacy_flat', verificationMode: 'server_fetched', acceptedVia: 'agent_result', resultReceivedAt: new Date(), formatVersion: 1,
    statement: '{}', statementSha256: 'b'.repeat(64), manifestKey: `snapshots/${row.snapshotId}/manifest.json`, manifestSha256: 'a'.repeat(64), manifestSize: 1, status: 'pending',
  });
  await getTestDb().update(backupSnapshotAttestations).set({ status: 'verified', verifiedAt: new Date() }).where(eq(backupSnapshotAttestations.snapshotDbId, row.id));
  await getTestDb().update(backupSnapshots).set({ integrityStatus: 'attested' }).where(eq(backupSnapshots.id, row.id));
}

/** A live partial backup: the restore point retention keeps for the device and configuration anyway. */
const livePartial = (t: RetentionTenant, link: string | null) =>
  addSnapshot(t, 'partial', { ageDays: 1, expired: false, status: 'partial', link });

describe('the newest complete backup of a selection', () => {
  it('is kept while only another selection of the same destination has live backups', async () => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t, { selections: { ...FILES, ...SQL_SERVER } });
    await addSnapshot(t, 'sql', { ageDays: 1, expired: false, link, mode: 'mssql', metadata: sqlDatabase('App') });
    await addSnapshot(t, 'files', { ageDays: 40, expired: true, link });
    await addSnapshot(t, 'older', { ageDays: 41, expired: true, link });

    const { left, marked, result } = await cleanUp(t);

    expect(left).toEqual(['sql', 'files']);
    expect(marked).toEqual(['files']);
    expect(result).toMatchObject({ deleted: 1, skippedNewestComplete: 1 });
  });

  it('is kept when only partial backups are newer', async () => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t);
    await livePartial(t, link);
    await addSnapshot(t, 'partial2', { ageDays: 35, expired: true, status: 'partial', link });
    await addSnapshot(t, 'complete', { ageDays: 40, expired: true, link });
    await addSnapshot(t, 'older', { ageDays: 41, expired: true, link });

    const { left, marked } = await cleanUp(t);

    expect(left).toEqual(['partial', 'complete']);
    expect(marked).toEqual(['complete']);
  });

  it.each(['completed', 'completed_with_errors'] as const)('goes once a newer %s backup exists', async status => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t);
    await addSnapshot(t, 'newer', { ageDays: 1, expired: false, status, link });
    await addSnapshot(t, 'old', { ageDays: 40, expired: true, link });

    expect(await cleanUp(t)).toMatchObject({ left: ['newer'], marked: [] });
  });

  it.each([true, false])('the closing backup of a large backup in parts replaces it, also a partial one, once checked (%s)', async checked => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t);
    await livePartial(t, link);
    await addSnapshot(t, 'closing', { ageDays: 2, expired: false, status: 'partial', link,
      snapshot: { coverageKind: 'selection_complete', seedPromotedAt: checked ? new Date() : null } });
    await addSnapshot(t, 'old', { ageDays: 40, expired: true, link });

    expect((await cleanUp(t)).marked).toEqual(checked ? [] : ['old']);
    expect((await namesLeft(t.deviceId)).includes('old')).toBe(!checked);
  });

  it('is kept for each selection when every snapshot has expired', async () => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t, { selections: { ...FILES, system_image: { enabled: true }, ...HYPER_V } });
    await addSnapshot(t, 'partial', { ageDays: 30, expired: true, status: 'partial', link });
    await addSnapshot(t, 'image', { ageDays: 31, expired: true, link, mode: 'system_image', snapshot: { backupType: 'system_image' } });
    await addSnapshot(t, 'image2', { ageDays: 32, expired: true, link, mode: 'system_image', snapshot: { backupType: 'system_image' } });
    await addSnapshot(t, 'files', { ageDays: 33, expired: true, link });
    await addSnapshot(t, 'files2', { ageDays: 34, expired: true, link });
    await addSnapshot(t, 'vm', { ageDays: 35, expired: true, link, mode: 'hyperv', metadata: virtualMachine('dc01') });

    const { left, marked } = await cleanUp(t);

    expect(left).toEqual(['partial', 'image', 'files', 'vm']);
    expect(marked).toEqual(['files', 'image', 'vm']);
    expect((await listed(t)).restorePoint).toEqual(['partial']);
  });

  it.each([
    ['did not match its integrity record', { integrityStatus: 'attestation_failed' }],
    ['is in a layout this server cannot read', { keyLayout: 'device_scoped' }],
  ])('stays when the newer complete backup %s', async (_label, snapshot) => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t);
    await livePartial(t, link);
    await addSnapshot(t, 'unusable', { ageDays: 2, expired: false, link, snapshot });
    await addSnapshot(t, 'complete', { ageDays: 40, expired: true, link });

    expect(await cleanUp(t)).toMatchObject({ left: ['partial', 'unusable', 'complete'], marked: ['complete'] });
  });

  it('is not one that cannot be restored itself', async () => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t);
    await livePartial(t, link);
    await addSnapshot(t, 'refused', { ageDays: 40, expired: true, link, snapshot: { integrityStatus: 'attestation_failed' } });

    expect(await cleanUp(t)).toMatchObject({ left: ['partial'], marked: [] });
  });

  it('a hold or a snapshot in use still answers first', async () => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t);
    await livePartial(t, link);
    await addSnapshot(t, 'held', { ageDays: 40, expired: true, link, snapshot: { legalHold: true } });

    const { left, result } = await cleanUp(t);

    expect(left).toEqual(['partial', 'held']);
    expect(result).toMatchObject({ skippedLegalHold: 1, skippedNewestComplete: 0 });
  });
});

describe('the version limit', () => {
  it('leaves the newest complete backup behind newer partial ones, and nothing else', async () => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t, { retention: { maxVersions: 1 } });
    await livePartial(t, link);
    await addSnapshot(t, 'partial2', { ageDays: 2, expired: false, status: 'partial', link });
    await addSnapshot(t, 'complete', { ageDays: 3, expired: false, link });
    await addSnapshot(t, 'older', { ageDays: 4, expired: false, link });

    const { left, result } = await cleanUp(t);

    expect(left).toEqual(['partial', 'complete']);
    expect(result).toMatchObject({ prunedByMaxVersions: 2, skippedNewestComplete: 1 });
  });

  it('leaves the files and the system image of a server whose databases alone fill it, night after night', async () => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t, {
      selections: { ...FILES, ...SQL_SERVER, system_image: { enabled: true } }, retention: { maxVersions: 5 },
    });
    const databases = ['A', 'B', 'C', 'D', 'E'];
    for (const night of [1, 2, 3]) {
      if (night > 1) await daysLater(t.orgId, 1);
      // The databases finish last, as on a real server.
      await addSnapshot(t, `files${night}`, { ageDays: 0.5, expired: false, link });
      await addSnapshot(t, `image${night}`, { ageDays: 0.4, expired: false, link, mode: 'system_image', snapshot: { backupType: 'system_image' } });
      for (const [i, db] of databases.entries()) {
        await addSnapshot(t, `${db}${night}`, { ageDays: 0.3 - i / 100, expired: false, link, mode: i ? null : 'mssql', metadata: sqlDatabase(db) });
      }
      expect((await cleanUp(t)).left).toEqual([...[...databases].reverse().map((db) => `${db}${night}`), `image${night}`, `files${night}`]);
    }
  });

  it('counts no slot for an expired one that is kept', async () => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t, { retention: { maxVersions: 2 } });
    await livePartial(t, link);
    await addSnapshot(t, 'complete', { ageDays: 10, expired: true, link });
    // A monthly restore point outlives the newer daily one.
    await addSnapshot(t, 'monthly', { ageDays: 20, expired: false, status: 'partial', link });

    expect((await cleanUp(t)).left).toEqual(['partial', 'complete', 'monthly']);
  });
});

describe('databases and virtual machines', () => {
  // Only the first job of a run carries the mode; the others name neither mode nor targets.
  it('keeps the newest full backup of each database', async () => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t, { selections: SQL_SERVER });
    await addSnapshot(t, 'a1', { ageDays: 1, expired: false, link, mode: 'mssql', metadata: sqlDatabase('A') });
    await addSnapshot(t, 'b1', { ageDays: 40, expired: true, link, mode: null, metadata: sqlDatabase('B') });
    await addSnapshot(t, 'a2', { ageDays: 41, expired: true, link, mode: 'mssql', metadata: sqlDatabase('A') });
    await addSnapshot(t, 'b2', { ageDays: 42, expired: true, link, mode: null, metadata: sqlDatabase('B') });
    await addSnapshot(t, 'x1', { ageDays: 43, expired: true, link, mode: null, metadata: sqlDatabase('A', 'full', 'SQLEXPRESS') });

    expect(await cleanUp(t)).toMatchObject({ left: ['a1', 'b1', 'x1'], marked: ['b1', 'x1'] });
  });

  it('keeps the newest backup of each virtual machine, whatever its method', async () => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t, { selections: null, settings: { backupMode: 'hyperv' } });
    await addSnapshot(t, 'dc1', { ageDays: 1, expired: false, link, mode: null, metadata: virtualMachine('dc', 'hyperv_checkpoint') });
    await addSnapshot(t, 'web1', { ageDays: 40, expired: true, link, mode: null, metadata: virtualMachine('web') });
    await addSnapshot(t, 'dc2', { ageDays: 41, expired: true, link, mode: null, metadata: virtualMachine('dc') });

    expect(await cleanUp(t)).toMatchObject({ left: ['dc1', 'web1'], marked: ['web1'] });
  });

  it('a differential or log backup neither replaces a full one nor is kept itself', async () => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t, { selections: SQL_SERVER });
    await addSnapshot(t, 'log', { ageDays: 1, expired: false, link, mode: 'mssql', metadata: sqlDatabase('A', 'log') });
    await addSnapshot(t, 'diff', { ageDays: 39, expired: true, link, mode: 'mssql', metadata: sqlDatabase('A', 'differential') });
    await addSnapshot(t, 'full', { ageDays: 40, expired: true, link, mode: 'mssql', metadata: sqlDatabase('A') });

    expect(await cleanUp(t)).toMatchObject({ left: ['log', 'full'], marked: ['full'] });
  });

  it('a backup that does not say what it holds keeps the ordinary rule', async () => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t, { selections: SQL_SERVER });
    await addSnapshot(t, 'unknown', { ageDays: 1, expired: false, link, mode: 'mssql', snapshot: { backupType: 'database' } });
    await addSnapshot(t, 'known', { ageDays: 40, expired: true, link, mode: 'mssql', metadata: sqlDatabase('A') });
    await addSnapshot(t, 'unknown2', { ageDays: 41, expired: true, link, mode: null, snapshot: { backupType: 'database' } });

    expect(await cleanUp(t)).toMatchObject({ left: ['unknown', 'known'], marked: ['known'] });
  });

  it('a database or machine the policy leaves out keeps the ordinary rule', async () => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t, { selections: {
      mssql: { enabled: true, backupType: 'full', excludeDatabases: ['Old'] }, hyperv: { enabled: true, excludeVms: ['retired'] },
    } });
    await addSnapshot(t, 'app', { ageDays: 1, expired: false, link, mode: 'mssql', metadata: sqlDatabase('App') });
    await addSnapshot(t, 'olddb', { ageDays: 40, expired: true, link, mode: null, metadata: sqlDatabase('Old') });
    await addSnapshot(t, 'oldvm', { ageDays: 41, expired: true, link, mode: null, metadata: virtualMachine('retired') });

    expect(await cleanUp(t)).toMatchObject({ left: ['app'], marked: [] });
  });

  it('a backup started by hand for one database is not a run of the selection', async () => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t, { selections: SQL_SERVER });
    const byHand = { mode: null, link, job: { type: 'manual' as const, modeTargets: { onDemand: true } } };
    await addSnapshot(t, 'hand', { ...byHand, ageDays: 1, expired: false, metadata: sqlDatabase('A') });
    await addSnapshot(t, 'run', { ageDays: 40, expired: true, link, mode: 'mssql', metadata: sqlDatabase('A') });
    await addSnapshot(t, 'handB', { ...byHand, ageDays: 41, expired: true, metadata: sqlDatabase('B') });

    expect(await cleanUp(t)).toMatchObject({ left: ['hand', 'run'], marked: ['run'] });
  });
});

/** The policies read for many devices are the ones the resolver finds for each. */
async function matchesResolver(deviceIds: string[]) {
  await withSystemDbAccessContext(async () => {
    const loaded = await loadDeviceBackupPolicies(deviceIds);
    for (const id of deviceIds) {
      const policy = await resolveBackupConfigForDevice(id);
      const found = loaded.get(id)!.inForce;
      expect(found && [found.featureLinkId, found.configId, found.settings]).toEqual(policy && [policy.featureLinkId, policy.configId, policy.settings]);
    }
  });
}

describe('as long as the selection exists', () => {
  type Change = (t: RetentionTenant, policy: Awaited<ReturnType<typeof addBackupPolicy>>) => Promise<unknown>;
  const db = getTestDb;
  const unassign: Change = (_t, { policyId }) => db().delete(configPolicyAssignments).where(eq(configPolicyAssignments.configPolicyId, policyId));
  const status = (value: 'inactive' | 'archived'): Change => (_t, { policyId }) =>
    db().update(configurationPolicies).set({ status: value }).where(eq(configurationPolicies.id, policyId));
  const selections = (value: unknown): Change => (_t, { profileId }) =>
    db().update(backupProfiles).set({ selections: value }).where(eq(backupProfiles.id, profileId!));

  const destination = (configId: string | null, linkId: string) => db().execute(sql`
    update config_policy_backup_settings set destination_config_id = ${configId} where feature_link_id = ${linkId}`);
  const paused = (change: Change): Change => async (t, policy) => { await change(t, policy); await status('inactive')(t, policy); };
  const otherInForce = (value: Record<string, unknown>): Change => async (t, policy) => {
    await db().update(configPolicyAssignments).set({ level: 'organization', targetId: t.orgId }).where(eq(configPolicyAssignments.configPolicyId, policy.policyId));
    await addBackupPolicy(t, { selections: value });
  };
  const imagesOnly = { system_image: { enabled: true } };

  it.each<[string, boolean, Change]>([
    ['the policy link is deleted', false, (_t, { linkId }) => db().delete(configPolicyFeatureLinks).where(eq(configPolicyFeatureLinks.id, linkId))],
    ['the policy is not assigned any more', false, unassign],
    ['the policy is archived', false, status('archived')],
    ['the policy no longer matches the device', false, (_t, { policyId }) =>
      db().update(configPolicyAssignments).set({ osFilter: ['linux'] }).where(eq(configPolicyAssignments.configPolicyId, policyId))],
    ['another policy without files takes over', false, otherInForce(imagesOnly)],
    ['another policy with files takes over', true, otherInForce(FILES)],
    ['the policy backs up to another destination', false, async (t, { linkId }) => destination(await addDestination(t), linkId)],
    ['the profile no longer covers files', false, selections(SQL_SERVER)],
    ['every mode of the profile is switched off', false, selections({ file: { enabled: false } })],
    ['the profile has no mode', false, selections({})],
    ['the device is decommissioned', false, t => db().update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, t.deviceId))],
    ['the device is a session device', false, t => db().update(devices).set({ isEphemeral: true }).where(eq(devices.id, t.deviceId))],
    ['the policy is paused', true, status('inactive')],
    ['the policy is paused and not assigned any more', false, paused(unassign)],
    ['the policy is paused and its files left out', false, paused(selections(SQL_SERVER))],
    ['the policy is paused and backs up to another destination', false, paused(async (t, { linkId }) => destination(await addDestination(t), linkId))],
    ['the policy is paused, and another one with files is in force', true, paused(otherInForce(FILES))],
    ['the policy is paused, and another one without files is in force', false, paused(otherInForce(imagesOnly))],
    ['the profile cannot be read', true, selections('unreadable')],
    ['the files of the profile have no path', true, selections({ file: { enabled: true, paths: [] } })],
    ['the destination cannot be resolved', true, (_t, { linkId }) => destination(null, linkId)],
    ['the destination cannot be resolved and files are left out', false, async (t, policy) => { await destination(null, policy.linkId); await selections(SQL_SERVER)(t, policy); }],
  ])('%s: kept %s', async (_label, kept, change) => {
    const t = await seedRetentionTenant();
    const policy = await addBackupPolicy(t);
    await livePartial(t, policy.linkId);
    await addSnapshot(t, 'complete', { ageDays: 40, expired: true, link: policy.linkId });
    await addSnapshot(t, 'older', { ageDays: 41, expired: true, link: policy.linkId });
    await change(t, policy);
    await matchesResolver([t.deviceId]);

    expect(await cleanUp(t)).toMatchObject(kept
      ? { left: ['partial', 'complete'], marked: ['complete'] }
      : { left: ['partial'], marked: [] });
  });

  it('a custom selection becomes a profile with the same mode: kept until the profile has made a complete backup', async () => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t, { selections: null, settings: { backupMode: 'file' } });
    await addSnapshot(t, 'custom', { ageDays: 40, expired: true, link, mode: null });
    await livePartial(t, link);
    const [profile] = await db().insert(backupProfiles).values({ orgId: t.orgId, name: 'Files', selections: FILES }).returning();
    await db().transaction(async tx => {
      await tx.execute(sql`update config_policy_feature_links set feature_policy_id = ${profile!.id} where id = ${link}`);
      await tx.execute(sql`update config_policy_backup_settings set backup_profile_id = ${profile!.id} where feature_link_id = ${link}`);
    });
    expect(await cleanUp(t)).toMatchObject({ left: ['partial', 'custom'], marked: ['custom'] });
    await addSnapshot(t, 'profile', { ageDays: 0, expired: false, link });
    expect(await cleanUp(t)).toMatchObject({ left: ['profile', 'partial'], marked: [] });
  });

  it('a system image of a custom selection is told from its files, also when the snapshot is typed as files', async () => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t, { selections: { ...FILES, system_image: { enabled: true } } });
    await livePartial(t, link);
    await addSnapshot(t, 'image', { ageDays: 39, expired: true, link, mode: null, snapshot: { layoutManifest: { platform: 'windows' } } });
    await addSnapshot(t, 'files', { ageDays: 40, expired: true, link, mode: null });
    expect(await cleanUp(t)).toMatchObject({ left: ['partial', 'image', 'files'], marked: ['files', 'image'] });
  });

  it('a policy of the partner, through a group, a site or the organization', async () => {
    const t = await seedRetentionTenant();
    const destination = await addDestination(t, { isDefault: true });
    const [group] = await db().insert(deviceGroups).values({ orgId: t.orgId, siteId: t.siteId, name: 'Servers', type: 'static' }).returning();
    const deviceIds: string[] = [];
    const imageOnly = { system_image: { enabled: true } };
    for (const [level, targetId, mode] of [['partner', t.partnerId, 'file'], ['organization', t.orgId, 'file'],
      ['site', t.siteId, 'system_image'], ['device_group', group!.id, 'file']] as const) {
      const deviceId = await addDevice(t);
      deviceIds.push(deviceId);
      if (level === 'device_group') await db().insert(deviceGroupMemberships).values({ deviceId, groupId: group!.id, orgId: t.orgId });
      const { linkId: link } = await addBackupPolicy(t, { partnerWide: level === 'partner', destination: null,
        selections: mode === 'file' ? FILES : imageOnly, assign: { level: level as 'site', targetId } });
      const run = { ...t, deviceId, configId: destination };
      await addSnapshot(run, `partial-${level}`, { ageDays: 1, expired: false, status: 'partial', link, mode });
      await addSnapshot(run, `complete-${level}`, { ageDays: 40, expired: true, link, mode });
    }
    await matchesResolver([...deviceIds, t.deviceId]);
    // The closest level wins: for the first three devices only the site's policy applies.
    expect((await listed(t, deviceIds)).complete).toEqual(['complete-device_group', 'complete-site']);
    await cleanupExpiredSnapshots(t.orgId);
    expect((await Promise.all(deviceIds.map(namesLeft))).map(names => names.length)).toEqual([1, 1, 2, 2]);
  });

  it('the policy of the partner alone', async () => {
    const t = await seedRetentionTenant();
    const configId = await addDestination(t, { isDefault: true });
    const { linkId: link } = await addBackupPolicy(t, { partnerWide: true, destination: null, assign: { level: 'partner', targetId: t.partnerId } });
    const run = { ...t, configId };
    await livePartial(run, link);
    await addSnapshot(run, 'complete', { ageDays: 40, expired: true, link });
    await matchesResolver([t.deviceId]);

    expect(await cleanUp(run)).toMatchObject({ left: ['partial', 'complete'], marked: ['complete'] });
  });
});

describe('over several runs, today\'s rule decides as if the kept backup were gone', () => {
  it('the last restore point stays the one that was live last', async () => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t, { selections: { ...FILES, ...SQL_SERVER } });
    await addSnapshot(t, 'files', { ageDays: 10, expired: false, status: 'partial', link });
    await addSnapshot(t, 'sql', { ageDays: 9, expired: true, link, mode: 'mssql', metadata: sqlDatabase('App') });
    expect((await cleanUp(t)).left).toEqual(['sql', 'files']);
    await daysLater(t.orgId, 30);
    expect((await cleanUp(t)).left).toEqual(['sql', 'files']);
    expect(await listed(t)).toEqual({ restorePoint: ['files'], complete: ['sql'] });
    // The page of one snapshot says the same as the list.
    expect(await listed(t, [t.deviceId], true, 'sql')).toEqual({ restorePoint: [], complete: ['sql'] });
    expect(await listed(t, [t.deviceId], true, 'files')).toEqual({ restorePoint: ['files'], complete: [] });
  });

  it.each([
    ['a legal hold', { legalHold: true }],
    ['an immutability window', { isImmutable: true, immutableUntil: new Date(Date.now() + 400 * DAY) }],
  ])('%s set on it later gives it no version slot', async (_label, protection) => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t, { retention: { maxVersions: 2 } });
    const kept = await addSnapshot(t, 'complete', { ageDays: 9, expired: true, link });
    await addSnapshot(t, 'partial', { ageDays: 10, expired: false, status: 'partial', link });
    await addSnapshot(t, 'partial2', { ageDays: 11, expired: false, status: 'partial', link });
    expect((await cleanUp(t)).left).toEqual(['complete', 'partial', 'partial2']);
    await getTestDb().update(backupSnapshots).set(protection).where(eq(backupSnapshots.id, kept.id));
    expect((await cleanUp(t)).left).toEqual(['complete', 'partial', 'partial2']);
  });

  it('one kept behind the version limit takes no slot once the newer ones have gone', async () => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t, { retention: { maxVersions: 1 } });
    await addSnapshot(t, 'partial', { ageDays: 1, expired: false, status: 'partial', link });
    await addSnapshot(t, 'complete', { ageDays: 3, expired: false, link });
    const held = await addSnapshot(t, 'older', { ageDays: 4, expired: false, status: 'partial', link, snapshot: { legalHold: true } });
    expect((await cleanUp(t)).left).toEqual(['partial', 'complete', 'older']);
    await getTestDb().delete(backupSnapshots).where(sql`snapshot_id like 'partial--%' and org_id = ${t.orgId}`);
    await getTestDb().update(backupSnapshots).set({ legalHold: false }).where(eq(backupSnapshots.id, held.id));
    expect((await cleanUp(t)).left).toEqual(['complete', 'older']);
  });

  it.each([true, false])('it does not release a part of a large backup, an ordinary complete one does (kept only by the rule: %s)', async kept => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t);
    await livePartial(t, link);
    await addSnapshot(t, 'complete', { ageDays: 5, expired: kept, link });
    expect((await cleanUp(t)).left).toEqual(['partial', 'complete']);
    await addSnapshot(t, 'part', { ageDays: 6, expired: null, status: 'checkpointed', link,
      snapshot: { coverageKind: 'seed_checkpoint', seedPromotedAt: new Date(), captureEndedAt: new Date(Date.now() - 6 * DAY) } });
    await cleanupExpiredSnapshots(t.orgId);
    expect((await namesLeft(t.deviceId)).includes('part')).toBe(kept);
  });

  it('in the run in which it expires it still releases a part, as it did before', async () => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t);
    await livePartial(t, link);
    await addSnapshot(t, 'complete', { ageDays: 5, expired: true, link });
    // Listed before the part, by its place in a series.
    await addSnapshot(t, 'older', { ageDays: 50, expired: true, link, snapshot: { seedOrdinal: 1 } });
    await addSnapshot(t, 'part', { ageDays: 6, expired: null, status: 'checkpointed', link,
      snapshot: { coverageKind: 'seed_checkpoint', seedOrdinal: 2, seedPromotedAt: new Date(), captureEndedAt: new Date(Date.now() - 6 * DAY) } });
    expect((await cleanUp(t)).left).toEqual(['partial', 'complete']);
  });

  it('it does not end the protection of the backup that a large backup in parts builds on', async () => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t);
    await livePartial(t, link);
    const newer = await addSnapshot(t, 'newer', { ageDays: 40, expired: true, link, job: { storageIdentity: `local::/tmp/${t.configId}` } });
    const base = await addSnapshot(t, 'base', { ageDays: 50, expired: false, link });
    await attest(newer);
    await getTestDb().insert(backupJobs).values({ orgId: t.orgId, configId: t.configId, deviceId: t.deviceId, featureLinkId: link, backupMode: 'file',
      status: 'checkpointed', seedOrdinal: 1, baseSnapshotId: base.snapshotId, storageIdentity: base.storageIdentity });
    expect((await cleanUp(t)).left).toEqual(['partial', 'newer', 'base']);
    await daysLater(t.orgId, 3);
    await getTestDb().update(backupSnapshots).set({ expiresAt: new Date(Date.now() + DAY) }).where(sql`snapshot_id like 'partial--%' and org_id = ${t.orgId}`);
    expect(await cleanupExpiredSnapshots(t.orgId)).toMatchObject({ skippedPinned: 1 });
    expect(await namesLeft(t.deviceId)).toEqual(['partial', 'newer', 'base']);
  });

  it('it goes with the next run once replaced, or once no policy covers it', async () => {
    const t = await seedRetentionTenant();
    const { linkId: link, policyId } = await addBackupPolicy(t, { selections: { ...FILES, ...HYPER_V }, retention: { maxVersions: 1 } });
    await livePartial(t, link);
    await addSnapshot(t, 'live', { ageDays: 3, expired: false, link });
    await addSnapshot(t, 'vm', { ageDays: 40, expired: true, link, mode: 'hyperv', metadata: virtualMachine('dc') });
    expect((await cleanUp(t)).left).toEqual(['partial', 'live', 'vm']);
    await addSnapshot(t, 'newer', { ageDays: 0, expired: false, link });
    expect((await cleanUp(t)).left).toEqual(['newer', 'vm']);
    await getTestDb().delete(configPolicyAssignments).where(eq(configPolicyAssignments.configPolicyId, policyId));
    expect((await cleanUp(t)).left).toEqual(['newer']);
  });

  it('is the last restore point when nothing else can be restored', async () => {
    const t = await seedRetentionTenant();
    const { linkId: link, policyId } = await addBackupPolicy(t);
    await livePartial(t, link);
    await addSnapshot(t, 'complete', { ageDays: 40, expired: true, link });
    await cleanUp(t);
    await getTestDb().update(backupSnapshots).set({ integrityStatus: 'attestation_failed' }).where(sql`snapshot_id like 'partial--%' and org_id = ${t.orgId}`);
    await getTestDb().delete(configPolicyAssignments).where(eq(configPolicyAssignments.configPolicyId, policyId));
    expect((await cleanUp(t)).left).toEqual(['partial', 'complete']);
    expect(await listed(t)).toEqual({ restorePoint: ['complete'], complete: [] });
  });
});

describe('the mark of a kept backup', () => {
  const markOf = async (id: string) => (await getTestDb().select({ metadata: backupSnapshots.metadata }).from(backupSnapshots).where(eq(backupSnapshots.id, id)))[0]!.metadata as {
    snapshotProtection?: { newestCompleteSince?: string };
  } | null;

  it.each<[string, SnapshotOptions, Record<string, unknown>]>([
    ['past its expiry', { ageDays: 40, expired: true }, {}],
    ['past the version count', { ageDays: 3, expired: false }, { maxVersions: 1 }],
  ])('is written once, beside what the metadata says already (%s)', async (_label, options, retention) => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t, { retention });
    const partial = await livePartial(t, link);
    const kept = await addSnapshot(t, 'complete', { ...options, link, metadata: { note: 'x', snapshotProtection: { legalHoldSource: 'manual' } } });

    expect(await cleanupExpiredSnapshots(t.orgId)).toMatchObject({ skippedNewestComplete: 1, failed: 0 });
    const first = await markOf(kept.id);
    expect(first).toEqual({ note: 'x', snapshotProtection: { legalHoldSource: 'manual', newestCompleteSince: expect.any(String) } });
    expect(await markOf(partial.id)).toEqual({});
    expect(await cleanupExpiredSnapshots(t.orgId)).toMatchObject({ skippedNewestComplete: 1, failed: 0 });
    expect(await markOf(kept.id)).toEqual(first);
  });

  it.each([null, [], 'text', { snapshotProtection: 'newestCompleteSince' }, { snapshotProtection: ['newestCompleteSince'] }])('is written over metadata of another shape (%j)', async metadata => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t);
    await livePartial(t, link);
    const kept = await addSnapshot(t, 'complete', { ageDays: 40, expired: true, link, snapshot: { metadata } });
    expect(await cleanupExpiredSnapshots(t.orgId)).toMatchObject({ skippedNewestComplete: 1, failed: 0 });
    expect((await markOf(kept.id))?.snapshotProtection?.newestCompleteSince).toEqual(expect.any(String));
  });

  it('a backup whose mark cannot be written stays, and the cleanup of the others goes on', async () => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t, { assign: { level: 'organization', targetId: t.orgId } });
    const other = { ...t, deviceId: await addDevice(t) };
    for (const [device, name] of [[t, 'broken'], [other, 'complete']] as const) {
      await livePartial(device, link);
      await addSnapshot(device, name, { ageDays: 40, expired: true, link });
      await addSnapshot(device, 'older', { ageDays: 50, expired: true, link });
    }
    const db = getTestDb();
    await db.execute(sql`create function test_refuse_mark() returns trigger language plpgsql as $$ begin raise exception 'refused by the test'; end $$`);
    try {
      await db.execute(sql`create trigger test_refuse_mark before update on backup_snapshots for each row
        when (new.snapshot_id like 'broken--%') execute function test_refuse_mark()`);
      expect(await cleanupExpiredSnapshots(t.orgId)).toMatchObject({ failed: 1, deleted: 2, skippedNewestComplete: 1 });
    } finally {
      await db.execute(sql`drop function test_refuse_mark() cascade`);
    }
    expect(await namesLeft(t.deviceId)).toEqual(['partial', 'broken']);
    expect(await namesLeft(other.deviceId)).toEqual(['partial', 'complete']);
    expect(await cleanupExpiredSnapshots(t.orgId)).toMatchObject({ failed: 0, deleted: 0, skippedNewestComplete: 2 });
  });
});

it('a backup that something else holds is not marked, and counts as before', async () => {
  const t = await seedRetentionTenant();
  const { linkId: link } = await addBackupPolicy(t, { retention: { maxVersions: 2 } });
  await livePartial(t, link);
  const inUse = await addSnapshot(t, 'complete', { ageDays: 9, expired: true, link });
  await addSnapshot(t, 'older', { ageDays: 10, expired: false, status: 'partial', link });
  await getTestDb().insert(restoreJobs).values({ orgId: t.orgId, deviceId: t.deviceId, snapshotId: inUse.id, restoreType: 'full', status: 'running' });
  expect(await cleanupExpiredSnapshots(t.orgId)).toMatchObject({ skippedPinned: 1, skippedNewestComplete: 0, prunedByMaxVersions: 1 });
  expect(await namesLeft(t.deviceId)).toEqual(['partial', 'complete']);
});

describe('what changes between listing and retirement', () => {
  /**
   * Holds the row of the old complete backup, so that cleanup lists everything
   * and then waits for it. `change` runs in between.
   */
  async function whileWaiting(t: RetentionTenant, rowId: string, change: () => Promise<unknown>) {
    let run: ReturnType<typeof cleanupExpiredSnapshots>;
    await getTestDb().transaction(async tx => {
      await tx.execute(sql`select id from backup_snapshots where id = ${rowId} for update`);
      run = cleanupExpiredSnapshots(t.orgId);
      await expect.poll(async () => (await getTestDb().execute(sql`
        select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%backup_snapshots%'
      `)).length, { timeout: 10_000, interval: 20 }).toBeGreaterThan(0);
      await change();
    });
    return run!;
  }

  async function replaced() {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t);
    await livePartial(t, link);
    const newer = await addSnapshot(t, 'newer', { ageDays: 2, expired: false, link });
    const old = await addSnapshot(t, 'old', { ageDays: 40, expired: true, link });
    return { t, newer, old, link };
  }

  it('nothing: the replaced backup goes', async () => {
    const { t, old } = await replaced();
    expect(await whileWaiting(t, old.id, async () => {})).toMatchObject({ deleted: 1, skippedNewestComplete: 0 });
    expect(await namesLeft(t.deviceId)).toEqual(['partial', 'newer']);
  });

  it.each<[string, (newer: typeof backupSnapshots.$inferSelect) => Promise<unknown>]>([
    ['deleted', newer => getTestDb().delete(backupSnapshots).where(eq(backupSnapshots.id, newer.id))],
    ['refused', newer => getTestDb().update(backupSnapshots).set({ integrityStatus: 'attestation_failed' }).where(eq(backupSnapshots.id, newer.id))],
    ['found to be partial', newer => getTestDb().update(backupJobs).set({ status: 'partial' }).where(eq(backupJobs.id, newer.jobId))],
    ['found to be older', newer => getTestDb().update(backupSnapshots).set({ timestamp: new Date(Date.now() - 50 * DAY) }).where(eq(backupSnapshots.id, newer.id))],
    ['moved to another selection', newer => getTestDb().update(backupJobs).set({ backupMode: 'system_image' }).where(eq(backupJobs.id, newer.jobId))],
  ])('the newer complete backup is %s: the old one stays', async (_label, change) => {
    const { t, newer, old } = await replaced();
    expect(await whileWaiting(t, old.id, () => change(newer))).toMatchObject({ deleted: 0, failed: 0, skippedNewestComplete: 1 });
    expect(await namesLeft(t.deviceId)).toContain('old');
  });

  it.each(['snapshot', 'job'])('the newer complete backup is locked (%s): the old one stays for the next run, without waiting', async what => {
    const { t, newer } = await replaced();
    await getTestDb().transaction(async tx => {
      await tx.execute(what === 'job'
        ? sql`select id from backup_jobs where id = ${newer.jobId} for update`
        : sql`select id from backup_snapshots where id = ${newer.id} for update`);
      expect(await cleanupExpiredSnapshots(t.orgId)).toMatchObject({ deleted: 0, failed: 0, skippedNewestComplete: 1 });
    });
    expect(await cleanupExpiredSnapshots(t.orgId)).toMatchObject({ deleted: 1 });
    expect(await namesLeft(t.deviceId)).toEqual(['partial', 'newer']);
  });

  it('the policy is assigned again: the backup stays', async () => {
    const t = await seedRetentionTenant();
    const { linkId: link, policyId } = await addBackupPolicy(t, { assign: null });
    await livePartial(t, link);
    const old = await addSnapshot(t, 'old', { ageDays: 40, expired: true, link });
    expect(await whileWaiting(t, old.id, () => getTestDb().insert(configPolicyAssignments)
      .values({ configPolicyId: policyId, level: 'device', targetId: t.deviceId }))).toMatchObject({ deleted: 0, skippedNewestComplete: 1 });
  });

  it('the listed backup itself became complete: it stays', async () => {
    const t = await seedRetentionTenant();
    const { linkId: link } = await addBackupPolicy(t);
    await livePartial(t, link);
    const late = await addSnapshot(t, 'late', { ageDays: 30, expired: true, status: 'partial', link });
    await addSnapshot(t, 'old', { ageDays: 40, expired: false, link });
    expect(await whileWaiting(t, late.id, () => getTestDb().update(backupJobs).set({ status: 'completed' })
      .where(eq(backupJobs.id, late.jobId)))).toMatchObject({ deleted: 0, skippedNewestComplete: 1 });
    expect(await namesLeft(t.deviceId)).toEqual(['partial', 'late', 'old']);
  });
});

it('the list resolves many devices in as many statements as two', async () => {
  const t = await seedRetentionTenant();
  const { linkId: link } = await addBackupPolicy(t, { assign: { level: 'organization', targetId: t.orgId } });
  const deviceIds = [t.deviceId];
  while (deviceIds.length < 12) deviceIds.push(await addDevice(t));
  for (const deviceId of deviceIds) {
    await addSnapshot({ ...t, deviceId }, 'partial', { ageDays: 1, expired: false, status: 'partial', link });
    await addSnapshot({ ...t, deviceId }, 'complete', { ageDays: 40, expired: true, link });
  }
  const { db } = await import('../../db');
  const count = (ids: string[]) => withDbAccessContext({
    scope: 'organization', orgId: t.orgId, accessibleOrgIds: [t.orgId], accessiblePartnerIds: [], userId: null, currentPartnerId: t.partnerId,
  }, async () => {
    const scans = async () => Number((await db.execute<{ n: string }>(sql`
      select sum(seq_scan + coalesce(idx_scan, 0)) as n from pg_stat_xact_user_tables where relname = 'config_policy_assignments'`))[0]!.n);
    const before = await scans();
    const blockers = await resolveRetentionBlockers(t.orgId, ids);
    return { scans: await scans() - before, kept: blockers!.keptCompleteIds!.size };
  });
  const two = await count(deviceIds.slice(0, 2));
  const all = await count(deviceIds);
  expect([two.kept, all.kept]).toEqual([2, 12]);
  expect(all.scans).toBe(two.scans);
});

