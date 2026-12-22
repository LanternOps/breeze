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

  it('drops a failure that a later passed check of the same device and kind replaces', async () => {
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
});
