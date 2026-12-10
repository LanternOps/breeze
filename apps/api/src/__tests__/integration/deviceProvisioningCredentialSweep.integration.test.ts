/**
 * Real-Postgres proof for the provisioning credential handle sweep: it deletes
 * expired handles and retires the credentials of the still-pending devices
 * they were minted for, leaving live handles and devices that have since
 * connected alone, and skips a handle a concurrent fetch holds.
 */
import './setup';
import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { withSystemDbAccessContext } from '../../db';
import { ANONYMOUS_ACTOR_ID } from '../../services/auditEvents';
import {
  retireProvisionCredentialHandle,
  sweepExpiredProvisionCredentialHandles,
} from '../../services/provisionCredentialHandle';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

describe('provisioning credential handle sweep — real Postgres', () => {
  async function seedPendingDevice(orgId: string, siteId: string, authToken: string, status = 'pending') {
    const [row] = await getTestDb().execute<{ id: string }>(sql`
      INSERT INTO devices (
        org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version,
        status, agent_token_hash, watchdog_token_hash, helper_token_hash,
        token_issued_at, watchdog_token_issued_at, helper_token_issued_at
      ) VALUES (
        ${orgId}, ${siteId}, ${`agent-${randomUUID()}`}, ${`host-${randomUUID().slice(0, 8)}`},
        'windows', '0.0.0', 'unknown', '0.0.0', ${status},
        ${sha256(authToken)}, ${sha256(`${authToken}-watchdog`)}, ${sha256(`${authToken}-helper`)},
        now(), now(), now()
      )
      RETURNING id
    `);
    return row!.id;
  }

  async function seedHandle(orgId: string, deviceId: string, authToken: string, expired: boolean, consumed = false) {
    const credentials = {
      agent_id: 'agent',
      auth_token: authToken,
      watchdog_auth_token: `${authToken}-watchdog`,
      helper_auth_token: `${authToken}-helper`,
      mtls: { private_key: 'synthetic-key' },
    };
    const [row] = await getTestDb().execute<{ id: string }>(sql`
      INSERT INTO provision_credential_handles (token, org_id, device_id, credentials, created_at, expires_at, consumed_at)
      VALUES (
        ${randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '')},
        ${orgId}, ${deviceId}, ${JSON.stringify(credentials)}::jsonb,
        ${expired ? sql`now() - interval '1 hour'` : sql`now()`},
        ${expired ? sql`now() - interval '50 minutes'` : sql`now() + interval '5 minutes'`},
        ${consumed ? sql`now() - interval '55 minutes'` : null}
      )
      RETURNING id
    `);
    return row!.id;
  }

  async function handleExists(id: string): Promise<boolean> {
    const rows = await getTestDb().execute<{ id: string }>(
      sql`SELECT id FROM provision_credential_handles WHERE id = ${id}::uuid`,
    );
    return rows.length === 1;
  }

  async function deviceHashes(id: string) {
    const [row] = await getTestDb().execute<{
      agent_token_hash: string | null;
      watchdog_token_hash: string | null;
      helper_token_hash: string | null;
    }>(sql`SELECT agent_token_hash, watchdog_token_hash, helper_token_hash FROM devices WHERE id = ${id}::uuid`);
    return row!;
  }

  const RETIRED_ACTION = 'device.provision.credentials_retired';

  async function retiredAuditRows(deviceId: string) {
    return getTestDb().execute<{
      org_id: string;
      actor_type: string;
      actor_id: string;
      initiated_by: string | null;
      result: string;
      details: Record<string, unknown>;
    }>(
      sql`SELECT org_id, actor_type, actor_id, initiated_by, result, details FROM audit_logs
          WHERE action = ${RETIRED_ACTION} AND resource_id = ${deviceId}::uuid`,
    );
  }

  async function waitForRetiredAudit(deviceId: string) {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const rows = await retiredAuditRows(deviceId);
      if (rows.length > 0) return rows;
      if (Date.now() > deadline) throw new Error(`no ${RETIRED_ACTION} audit row for ${deviceId}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  const settle = () => new Promise((r) => setTimeout(r, 500));

  /** Resolves once some backend is blocked by backend `pid`; fails after 10 s. */
  async function untilBlockedBy(pid: number) {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const [row] = await getTestDb().execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE pg_blocking_pids(pid) @> ARRAY[${pid}]::int[]`);
      if (Number(row?.n ?? 0) > 0) return;
      if (Date.now() > deadline) throw new Error(`no backend started waiting on backend ${pid}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  runDb('deletes expired handles and retires the pending device credentials minted with them', async () => {
    const partner = await createPartner({ slug: `prov-sweep-${randomUUID()}` });
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });

    // Expired, never fetched, device still pending with the minted credentials.
    const pendingDevice = await seedPendingDevice(org.id, site.id, 'tok-pending');
    const expiredHandle = await seedHandle(org.id, pendingDevice, 'tok-pending', true);

    // Live handle: untouched.
    const liveDevice = await seedPendingDevice(org.id, site.id, 'tok-live');
    const liveHandle = await seedHandle(org.id, liveDevice, 'tok-live', false);

    // Expired handle whose device has since connected on other credentials:
    // the handle goes, the device's current credentials stay.
    const connectedDevice = await seedPendingDevice(org.id, site.id, 'tok-current', 'online');
    const connectedHandle = await seedHandle(org.id, connectedDevice, 'tok-old', true);

    // Expired handle whose pending device no longer carries the minted token.
    const rotatedDevice = await seedPendingDevice(org.id, site.id, 'tok-rotated');
    const rotatedHandle = await seedHandle(org.id, rotatedDevice, 'tok-minted', true);

    const result = await withSystemDbAccessContext(() => sweepExpiredProvisionCredentialHandles());

    expect(result).toEqual({ handlesDeleted: 3, deviceCredentialsCleared: 1 });
    expect(await handleExists(expiredHandle)).toBe(false);
    expect(await handleExists(connectedHandle)).toBe(false);
    expect(await handleExists(rotatedHandle)).toBe(false);
    expect(await handleExists(liveHandle)).toBe(true);

    expect(await deviceHashes(pendingDevice)).toEqual({
      agent_token_hash: null,
      watchdog_token_hash: null,
      helper_token_hash: null,
    });
    expect((await deviceHashes(liveDevice)).agent_token_hash).toBe(sha256('tok-live'));
    expect((await deviceHashes(connectedDevice)).agent_token_hash).toBe(sha256('tok-current'));
    expect((await deviceHashes(rotatedDevice)).agent_token_hash).toBe(sha256('tok-rotated'));

    // Idempotent: a second run finds nothing.
    expect(await withSystemDbAccessContext(() => sweepExpiredProvisionCredentialHandles()))
      .toEqual({ handlesDeleted: 0, deviceCredentialsCleared: 0 });
  });

  runDb('works through more expired handles than one batch holds', async () => {
    const partner = await createPartner({ slug: `prov-sweep-batch-${randomUUID()}` });
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    for (let i = 0; i < 5; i++) {
      const token = `tok-batch-${i}`;
      const device = await seedPendingDevice(org.id, site.id, token);
      await seedHandle(org.id, device, token, true);
    }

    const result = await withSystemDbAccessContext(() => sweepExpiredProvisionCredentialHandles({ batchSize: 2 }));

    expect(result).toEqual({ handlesDeleted: 5, deviceCredentialsCleared: 5 });
  });

  runDb('skips a handle a concurrent fetch holds instead of waiting for it', async () => {
    const partner = await createPartner({ slug: `prov-sweep-lock-${randomUUID()}` });
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const device = await seedPendingDevice(org.id, site.id, 'tok-held');
    const handle = await seedHandle(org.id, device, 'tok-held', true);

    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM provision_credential_handles WHERE id = ${handle}::uuid FOR UPDATE`);
      const result = await withSystemDbAccessContext(() => sweepExpiredProvisionCredentialHandles());
      expect(result).toEqual({ handlesDeleted: 0, deviceCredentialsCleared: 0 });
    });

    expect(await withSystemDbAccessContext(() => sweepExpiredProvisionCredentialHandles()))
      .toEqual({ handlesDeleted: 1, deviceCredentialsCleared: 1 });
  });

  runDb('keeps the credentials of a pending device whose expired handle was already consumed, and still deletes the row', async () => {
    const partner = await createPartner({ slug: `prov-sweep-consumed-${randomUUID()}` });
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });

    // Delivered (consumed) but never deleted, device still pending on the same token.
    const deliveredDevice = await seedPendingDevice(org.id, site.id, 'tok-delivered');
    const consumedHandle = await seedHandle(org.id, deliveredDevice, 'tok-delivered', true, true);
    // Never delivered: still cleared.
    const undeliveredDevice = await seedPendingDevice(org.id, site.id, 'tok-undelivered');
    const unconsumedHandle = await seedHandle(org.id, undeliveredDevice, 'tok-undelivered', true);

    const result = await withSystemDbAccessContext(() => sweepExpiredProvisionCredentialHandles());

    expect(result).toEqual({ handlesDeleted: 2, deviceCredentialsCleared: 1 });
    expect(await handleExists(consumedHandle)).toBe(false);
    expect(await handleExists(unconsumedHandle)).toBe(false);
    expect((await deviceHashes(deliveredDevice)).agent_token_hash).toBe(sha256('tok-delivered'));
    expect((await deviceHashes(undeliveredDevice)).agent_token_hash).toBeNull();
  });

  runDb('retiring an expired handle on fetch keeps a consumed handle\'s device credentials and clears an unconsumed one', async () => {
    const partner = await createPartner({ slug: `prov-retire-consumed-${randomUUID()}` });
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const credentialsFor = (authToken: string) => ({ auth_token: authToken });

    const deliveredDevice = await seedPendingDevice(org.id, site.id, 'tok-fetch-delivered');
    const consumedHandle = await seedHandle(org.id, deliveredDevice, 'tok-fetch-delivered', true, true);
    const undeliveredDevice = await seedPendingDevice(org.id, site.id, 'tok-fetch-undelivered');
    const unconsumedHandle = await seedHandle(org.id, undeliveredDevice, 'tok-fetch-undelivered', true);

    const fetchingUser = { userId: randomUUID() };

    await withSystemDbAccessContext(() => retireProvisionCredentialHandle({
      id: consumedHandle, deviceId: deliveredDevice, credentials: credentialsFor('tok-fetch-delivered'),
    }, fetchingUser));
    await withSystemDbAccessContext(() => retireProvisionCredentialHandle({
      id: unconsumedHandle, deviceId: undeliveredDevice, credentials: credentialsFor('tok-fetch-undelivered'),
    }, fetchingUser));

    expect(await handleExists(consumedHandle)).toBe(false);
    expect(await handleExists(unconsumedHandle)).toBe(false);
    expect((await deviceHashes(deliveredDevice)).agent_token_hash).toBe(sha256('tok-fetch-delivered'));
    expect((await deviceHashes(undeliveredDevice)).agent_token_hash).toBeNull();
  });

  runDb('retiring a handle that a concurrent fetch consumes and deletes first leaves the delivered credentials in place', async () => {
    const partner = await createPartner({ slug: `prov-retire-race-${randomUUID()}` });
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const device = await seedPendingDevice(org.id, site.id, 'tok-race-delivered');
    const handle = await seedHandle(org.id, device, 'tok-race-delivered', true);

    // The first fetch consumes and deletes the handle inside an open
    // transaction; the second retires the same handle and waits on its row
    // lock until the first commits.
    let retiring: Promise<void> | undefined;
    try {
      await getTestDb().transaction(async (tx) => {
        await tx.execute(sql`UPDATE provision_credential_handles SET consumed_at = now() WHERE id = ${handle}::uuid`);
        await tx.execute(sql`DELETE FROM provision_credential_handles WHERE id = ${handle}::uuid`);
        const [backend] = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        retiring = withSystemDbAccessContext(() => retireProvisionCredentialHandle({
          id: handle, deviceId: device, credentials: { auth_token: 'tok-race-delivered' },
        }, { userId: randomUUID() }));
        // Commit only once the retirement is waiting on this transaction.
        await untilBlockedBy(Number(backend!.pid));
      });
    } catch (err) {
      await Promise.allSettled([retiring]);
      throw err;
    }
    await retiring;

    expect(await handleExists(handle)).toBe(false);
    expect((await deviceHashes(device)).agent_token_hash).toBe(sha256('tok-race-delivered'));
    await settle();
    expect(await retiredAuditRows(device)).toHaveLength(0);
  });

  runDb('writes one audit row for each device whose credentials it cleared, after the clearing commits', async () => {
    const partner = await createPartner({ slug: `prov-sweep-audit-${randomUUID()}` });
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });

    const clearedDevice = await seedPendingDevice(org.id, site.id, 'tok-audit-cleared');
    await seedHandle(org.id, clearedDevice, 'tok-audit-cleared', true);
    const deliveredDevice = await seedPendingDevice(org.id, site.id, 'tok-audit-delivered');
    await seedHandle(org.id, deliveredDevice, 'tok-audit-delivered', true, true);
    const connectedDevice = await seedPendingDevice(org.id, site.id, 'tok-audit-current', 'online');
    await seedHandle(org.id, connectedDevice, 'tok-audit-old', true);
    const fetchDevice = await seedPendingDevice(org.id, site.id, 'tok-audit-fetch');
    const fetchHandle = await seedHandle(org.id, fetchDevice, 'tok-audit-fetch', false);
    const fetchingUserId = randomUUID();

    await withSystemDbAccessContext(() => sweepExpiredProvisionCredentialHandles());
    await withSystemDbAccessContext(() => retireProvisionCredentialHandle({
      id: fetchHandle, deviceId: fetchDevice, credentials: { auth_token: 'tok-audit-fetch' },
    }, { userId: fetchingUserId }));

    // The scheduled sweep acts as the system; an expired fetch is the user's.
    const swept = await waitForRetiredAudit(clearedDevice);
    expect(swept).toHaveLength(1);
    expect(swept[0]).toMatchObject({
      org_id: org.id, actor_type: 'system', actor_id: ANONYMOUS_ACTOR_ID, initiated_by: 'schedule', result: 'success',
    });
    expect(swept[0]!.details).toMatchObject({ via: 'sweep' });
    const fetched = await waitForRetiredAudit(fetchDevice);
    expect(fetched).toHaveLength(1);
    expect(fetched[0]).toMatchObject({
      org_id: org.id, actor_type: 'user', actor_id: fetchingUserId, initiated_by: 'manual', result: 'success',
    });
    expect(fetched[0]!.details).toMatchObject({ via: 'expired_fetch' });

    await settle();
    expect(await retiredAuditRows(deliveredDevice)).toHaveLength(0);
    expect(await retiredAuditRows(connectedDevice)).toHaveLength(0);
  });

  runDb('writes no audit row when the clearing rolls back', async () => {
    const partner = await createPartner({ slug: `prov-sweep-rollback-${randomUUID()}` });
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const device = await seedPendingDevice(org.id, site.id, 'tok-rollback');
    const handle = await seedHandle(org.id, device, 'tok-rollback', true);

    await expect(withSystemDbAccessContext(async () => {
      await sweepExpiredProvisionCredentialHandles();
      throw new Error('roll back the run');
    })).rejects.toThrow('roll back the run');

    await settle();
    expect(await handleExists(handle)).toBe(true);
    expect((await deviceHashes(device)).agent_token_hash).toBe(sha256('tok-rollback'));
    expect(await retiredAuditRows(device)).toHaveLength(0);
  });
});
