import './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { getTestDb } from './setup';
import { createOrganization, createPartner } from './db-utils';
import { countBackupVerifications, listBackupVerifications } from '../../routes/backup/verificationService';
import { listRecoveryReadiness } from '../../routes/backup/readinessCalculator';

describe('backup verification current-site visibility', () => {
  it('filters verification and readiness rows before limit and follows a current site move', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const siteA = randomUUID();
    const siteB = randomUUID();
    const visibleDevice = randomUUID();
    const hiddenDevice = randomUUID();
    const configId = randomUUID();
    const visibleJob = randomUUID();
    const hiddenJob = randomUUID();

    await getTestDb().execute(sql`
      INSERT INTO sites (id, org_id, name) VALUES
        (${siteA}, ${org.id}, 'Visible'),
        (${siteB}, ${org.id}, 'Hidden')
    `);
    await getTestDb().execute(sql`
      INSERT INTO devices (id, org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version) VALUES
        (${visibleDevice}, ${org.id}, ${siteA}, ${`agent-${randomUUID()}`}, 'visible-host', 'windows', '11', 'amd64', '2.0.0'),
        (${hiddenDevice}, ${org.id}, ${siteB}, ${`agent-${randomUUID()}`}, 'hidden-host', 'windows', '11', 'amd64', '2.0.0')
    `);
    await getTestDb().execute(sql`
      INSERT INTO backup_configs (id, org_id, name, type, provider, provider_config)
        VALUES (${configId}, ${org.id}, 'Site scope', 'file', 'local', '{}'::jsonb)
    `);
    await getTestDb().execute(sql`
      INSERT INTO backup_jobs (id, org_id, config_id, device_id, status, type) VALUES
        (${visibleJob}, ${org.id}, ${configId}, ${visibleDevice}, 'completed', 'manual'),
        (${hiddenJob}, ${org.id}, ${configId}, ${hiddenDevice}, 'completed', 'manual')
    `);
    await getTestDb().execute(sql`
      INSERT INTO backup_verifications (
        org_id, device_id, backup_job_id, verification_type, status, started_at, completed_at, details
      ) VALUES
        (${org.id}, ${visibleDevice}, ${visibleJob}, 'integrity', 'passed', now() - interval '1 hour', now() - interval '1 hour', '{"simulated":true,"restorePath":"/private/visible","failedFiles":["secret.txt"],"commandId":"internal-command"}'::jsonb),
        (${org.id}, ${hiddenDevice}, ${hiddenJob}, 'integrity', 'failed', now(), now(), '{"path":"hidden"}'::jsonb)
    `);
    await getTestDb().execute(sql`
      INSERT INTO recovery_readiness (org_id, device_id, readiness_score, risk_factors, calculated_at) VALUES
        (${org.id}, ${visibleDevice}, 90, '[]'::jsonb, now()),
        (${org.id}, ${hiddenDevice}, 10, '[{"code":"hidden-risk","severity":"high","message":"hidden"}]'::jsonb, now())
    `);

    const visible = await listBackupVerifications(org.id, { allowedSiteIds: [siteA], limit: 1 });
    expect(visible).toHaveLength(1);
    expect(visible[0]?.deviceId).toBe(visibleDevice);
    expect(visible[0]?.details).toEqual({ simulated: true });
    expect(JSON.stringify(visible[0])).not.toContain('restorePath');
    expect(JSON.stringify(visible[0])).not.toContain('failedFiles');
    expect(JSON.stringify(visible[0])).not.toContain('internal-command');
    expect(await listBackupVerifications(org.id, { allowedSiteIds: [] })).toEqual([]);

    const readiness = await listRecoveryReadiness(org.id, [siteA]);
    expect(readiness.map((row) => row.deviceId)).toEqual([visibleDevice]);

    await getTestDb().execute(sql`UPDATE devices SET site_id = ${siteB} WHERE id = ${visibleDevice}`);
    expect(await listBackupVerifications(org.id, { allowedSiteIds: [siteA], limit: 1 })).toEqual([]);
    expect(await listRecoveryReadiness(org.id, [siteA])).toEqual([]);
  });

  it('drops a failure that a later passed check of the same job replaces', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const [site, otherSite, dev, otherDev, configId, job, otherJob] = Array.from({ length: 7 }, () => randomUUID());
    const db = getTestDb();
    await db.execute(sql`INSERT INTO sites (id, org_id, name) VALUES (${site}, ${org.id}, 'A'), (${otherSite}, ${org.id}, 'B')`);
    await db.execute(sql`
      INSERT INTO devices (id, org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version) VALUES
        (${dev}, ${org.id}, ${site}, ${`agent-${randomUUID()}`}, 'a', 'windows', '11', 'amd64', '2.0.0'),
        (${otherDev}, ${org.id}, ${otherSite}, ${`agent-${randomUUID()}`}, 'b', 'windows', '11', 'amd64', '2.0.0')`);
    await db.execute(sql`
      INSERT INTO backup_configs (id, org_id, name, type, provider, provider_config)
        VALUES (${configId}, ${org.id}, 'C', 'file', 'local', '{}'::jsonb)`);
    await db.execute(sql`
      INSERT INTO backup_jobs (id, org_id, config_id, device_id, status, type) VALUES
        (${job}, ${org.id}, ${configId}, ${dev}, 'completed', 'manual'),
        (${otherJob}, ${org.id}, ${configId}, ${otherDev}, 'completed', 'manual')`);
    const check = (device: string, kind: string, status: string, daysAgo: number, details: object = {}) => db.execute(sql`
      INSERT INTO backup_verifications (org_id, device_id, backup_job_id, verification_type, status, started_at, details)
        VALUES (${org.id}, ${device}, ${device === dev ? job : otherJob}, ${kind}, ${status},
          now() - make_interval(days => ${daysAgo}), ${JSON.stringify(details)}::jsonb)`);
    const current = async (allowedSiteIds?: string[]) => {
      const filters = { currentFailures: true, allowedSiteIds };
      const rows = await listBackupVerifications(org.id, filters);
      expect(await countBackupVerifications(org.id, filters)).toBe(rows.length);
      return rows.map((row) => `${row.deviceId === dev ? 'a' : 'b'}:${row.verificationType}:${row.status}`);
    };

    await check(dev!, 'integrity', 'passed', 100);
    await check(dev!, 'integrity', 'failed', 90);
    expect(await current()).toEqual(['a:integrity:failed']); // an earlier pass replaces nothing

    // None of these replaces it: another device, another kind, a simulated pass, a pass of a first backup's part.
    await check(otherDev!, 'integrity', 'passed', 5);
    await check(dev!, 'test_restore', 'passed', 5);
    await check(dev!, 'integrity', 'passed', 5, { simulated: true });
    await check(dev!, 'integrity', 'passed', 5, { coverageKind: 'seed_checkpoint', scope: 'listed files only' });
    expect(await current()).toEqual(['a:integrity:failed']);

    await check(dev!, 'integrity', 'passed', 4);
    expect(await current()).toEqual([]);

    // The failed check of such a part is replaced by a later pass of one.
    const part = { coverageKind: 'seed_checkpoint', scope: 'listed files only' };
    await check(otherDev!, 'test_restore', 'failed', 8, part);
    expect(await current()).toEqual(['b:test_restore:failed']);
    await check(otherDev!, 'test_restore', 'passed', 7, part);
    expect(await current()).toEqual([]);

    // A check that never got its result carries no such mark; its job does.
    await check(otherDev!, 'test_restore', 'failed', 6);
    await check(otherDev!, 'test_restore', 'passed', 5, part);
    expect(await current()).toEqual(['b:test_restore:failed']);
    await db.execute(sql`UPDATE backup_jobs SET status = 'checkpointed' WHERE id = ${otherJob}`);
    expect(await current()).toEqual([]);

    await check(dev!, 'integrity', 'partial', 3);
    await check(otherDev!, 'integrity', 'failed', 2);
    await check(otherDev!, 'integrity', 'failed', 1, { simulated: true });
    expect(await current()).toEqual(['b:integrity:failed', 'a:integrity:partial']);
    expect(await current([site!])).toEqual(['a:integrity:partial']);
    expect(await current([])).toEqual([]);
  });

  it('replaces a failure only by a check of the same backup, or of a later one of the same thing', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const otherOrg = await createOrganization({ partnerId: partner.id });
    const [site, otherSite, dev, configId, policy, link, otherLink] = Array.from({ length: 7 }, () => randomUUID());
    const db = getTestDb();
    await db.execute(sql`INSERT INTO sites (id, org_id, name) VALUES (${site}, ${org.id}, 'A'), (${otherSite}, ${otherOrg.id}, 'B')`);
    await db.execute(sql`
      INSERT INTO devices (id, org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version) VALUES
        (${dev}, ${org.id}, ${site}, ${`agent-${randomUUID()}`}, 'a', 'windows', '11', 'amd64', '2.0.0')`);
    await db.execute(sql`
      INSERT INTO backup_configs (id, org_id, name, type, provider, provider_config)
        VALUES (${configId}, ${org.id}, 'C', 'file', 'local', '{}'::jsonb)`);
    await db.execute(sql`INSERT INTO configuration_policies (id, org_id, name) VALUES (${policy}, ${org.id}, 'P')`);
    const policy2 = randomUUID();
    await db.execute(sql`INSERT INTO configuration_policies (id, org_id, name) VALUES (${policy2}, ${org.id}, 'P2')`);
    await db.execute(sql`INSERT INTO config_policy_feature_links (id, config_policy_id, feature_type) VALUES
      (${link}, ${policy}, 'backup'), (${otherLink}, ${policy2}, 'backup')`);

    type Job = { mode?: string | null; type?: string | null; targets?: object | null; feature?: string | null; doneDaysAgo?: number | null };
    const files = { paths: ['C:\\Data'], excludes: [] };
    const addJob = async ({ mode = 'file', type = 'file', targets = files, feature = link, doneDaysAgo = 20 }: Job = {}) => {
      const id = randomUUID();
      await db.execute(sql`
        INSERT INTO backup_jobs (id, org_id, config_id, device_id, status, type, backup_mode, backup_type, mode_targets, feature_link_id, completed_at)
          VALUES (${id}, ${org.id}, ${configId}, ${dev}, 'completed', 'scheduled', ${mode}, ${type},
            ${targets && JSON.stringify(targets)}::jsonb, ${feature}, now() - make_interval(days => ${doneDaysAgo}))`);
      return id;
    };
    const check = (job: string, status: string, daysAgo: number) => db.execute(sql`
      INSERT INTO backup_verifications (org_id, device_id, backup_job_id, verification_type, status, started_at)
        VALUES (${org.id}, ${dev}, ${job}, 'integrity', ${status}, now() - make_interval(days => ${daysAgo}))`);
    const isCurrent = async (failed: string) => {
      const rows = await listBackupVerifications(org.id, { currentFailures: true });
      expect(await countBackupVerifications(org.id, { currentFailures: true })).toBe(rows.length);
      return rows.some((row) => row.backupJobId === failed);
    };
    /** Whether a failed check of `failed` is still current after `later` passed. */
    const survives = async (failed: Job, later: Job) => {
      const [a, b] = [await addJob(failed), await addJob(later)];
      await check(a, 'failed', 10);
      await check(b, 'passed', 5);
      return isCurrent(a);
    };

    // A newer job of the same thing replaces, whatever the key order, also when a finished job keeps no type.
    expect(await survives({}, { doneDaysAgo: 8 })).toBe(false);
    const untyped = { type: null, targets: { paths: ['L:\\'] } };
    expect(await survives(untyped, { ...untyped, doneDaysAgo: 8 })).toBe(false);
    expect(await survives({ targets: { a: 1, b: 2 } }, { targets: { b: 2, a: 1 }, doneDaysAgo: 8 })).toBe(false);
    const imaged = { mode: 'system_image', type: 'system_image', targets: { wholeMachine: true }, feature: null };
    expect(await survives(imaged, { ...imaged, doneDaysAgo: 1 })).toBe(false);

    // So does one that finished at the same time.
    const twin = { targets: { paths: ['M:\\'] } };
    const [first, second] = [await addJob(twin), await addJob(twin)];
    await db.execute(sql`UPDATE backup_jobs SET completed_at = (SELECT completed_at FROM backup_jobs WHERE id = ${first}) WHERE id = ${second}`);
    await check(second, 'failed', 10);
    await check(first, 'passed', 5);
    expect(await isCurrent(second)).toBe(false);

    // Two kinds on one device, other files, another policy.
    const fresh = { paths: ['E:\\'] };
    expect(await survives({ targets: fresh }, { ...imaged, doneDaysAgo: 1 })).toBe(true);
    expect(await survives({ mode: 'mssql', type: 'database', targets: { backupType: 'full' } }, { targets: fresh, doneDaysAgo: 1 })).toBe(true);
    expect(await survives({ targets: { paths: ['F:\\'] } }, { targets: { paths: ['G:\\'] }, doneDaysAgo: 1 })).toBe(true);
    expect(await survives({ targets: { paths: ['H:\\'] } }, { targets: { paths: ['H:\\'] }, feature: otherLink, doneDaysAgo: 1 })).toBe(true);
    expect(await survives({ targets: { paths: ['I:\\'] } }, { targets: { paths: ['I:\\'] }, type: 'application', doneDaysAgo: 1 })).toBe(true);

    // An older job that is checked later says nothing about the newest restore point; nor does one without an end.
    const older = { targets: { paths: ['J:\\'] } };
    expect(await survives({ ...older, doneDaysAgo: 12 }, { ...older, doneDaysAgo: 19 })).toBe(true);
    const open = { targets: { paths: ['K:\\'] } };
    expect(await survives(open, { ...open, doneDaysAgo: null })).toBe(true);
    expect(await survives({ ...open, doneDaysAgo: null }, { ...open, doneDaysAgo: 1 })).toBe(true);

    // Jobs that do not say what they backed up: two VMs of one host, on demand or from
    // a policy (its job names the selection, not the machine), and an older kind of job.
    const vm = { mode: null, type: 'application', targets: null };
    expect(await survives(vm, { ...vm, doneDaysAgo: 1 })).toBe(true);
    const policyVms = { mode: 'hyperv', type: 'application', targets: { excludeVms: [] } };
    expect(await survives(policyVms, { ...policyVms, doneDaysAgo: 1 })).toBe(true);
    const policyDbs = { mode: 'mssql', type: 'database', targets: { backupType: 'full', excludeDatabases: [] } };
    expect(await survives(policyDbs, { ...policyDbs, doneDaysAgo: 1 })).toBe(true);
    const legacy = { mode: null, targets: null };
    expect(await survives(legacy, { ...legacy, doneDaysAgo: 1 })).toBe(true);
    expect(await survives({ mode: 'file', targets: null }, { mode: 'file', targets: null, doneDaysAgo: 1 })).toBe(true);

    // A pass of the same job replaces, whatever the job recorded.
    const again = await addJob(vm);
    await check(again, 'failed', 10);
    expect(await isCurrent(again)).toBe(true);
    await check(again, 'passed', 5);
    expect(await isCurrent(again)).toBe(false);
    expect((await listBackupVerifications(org.id, { currentFailures: true })).length).toBeGreaterThan(0);

    // Retention deletes the restore point but not the job or its checks. Nobody can check it again.
    const addSnapshot = async (job: string) => {
      const snapshotId = `snapshot-${randomUUID()}`;
      await db.execute(sql`UPDATE backup_jobs SET snapshot_id = ${snapshotId} WHERE id = ${job}`);
      const [row] = await db.execute(sql`
        INSERT INTO backup_snapshots (org_id, job_id, device_id, config_id, snapshot_id)
          VALUES (${org.id}, ${job}, ${dev}, ${configId}, ${snapshotId}) RETURNING id`) as unknown as Array<{ id: string }>;
      await db.execute(sql`UPDATE backup_verifications SET snapshot_id = ${row!.id} WHERE backup_job_id = ${job}`);
      return row!.id;
    };
    const isInHistory = async (job: string) => (await listBackupVerifications(org.id, { backupJobId: job })).length === 1;

    const database = await addJob({ mode: 'mssql', type: 'database', targets: null });
    await check(database, 'partial', 10);
    expect(await isCurrent(database)).toBe(true); // it never had a restore point
    const databasePoint = await addSnapshot(database);
    expect(await isCurrent(database)).toBe(true);
    await db.execute(sql`DELETE FROM backup_snapshots WHERE id = ${databasePoint}`);
    expect(await isCurrent(database)).toBe(false);
    expect(await isInHistory(database)).toBe(true);

    // The policy selects other files since, so no newer job backs up the same thing.
    const [before, after] = [await addJob({ targets: { paths: ['N:\\'] } }), await addJob({ targets: { paths: ['O:\\'] }, doneDaysAgo: 1 })];
    await check(before, 'failed', 10);
    await check(after, 'passed', 1);
    const [beforePoint] = [await addSnapshot(before), await addSnapshot(after)];
    expect(await isCurrent(before)).toBe(true);
    await db.execute(sql`DELETE FROM backup_snapshots WHERE id = ${beforePoint}`);
    expect(await isCurrent(before)).toBe(false);
    expect(await isInHistory(before)).toBe(true);

    // A retired device has no current failures, and one that is not in this organization neither. Its history stays.
    await db.execute(sql`UPDATE devices SET status = 'decommissioned' WHERE id = ${dev}`);
    expect(await listBackupVerifications(org.id, { currentFailures: true })).toEqual([]);
    expect(await listBackupVerifications(org.id, { currentFailures: true, allowedSiteIds: [site!] })).toEqual([]);
    expect(await countBackupVerifications(org.id, { currentFailures: true })).toBe(0);
    expect((await listBackupVerifications(org.id, { deviceId: dev })).length).toBeGreaterThan(0);
  });
});
