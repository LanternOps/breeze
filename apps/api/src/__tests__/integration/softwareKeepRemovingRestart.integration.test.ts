/**
 * Keep removing starts a policy's given-up devices again, on real Postgres as
 * `breeze_app` under forced RLS, with a second connection for the lock order.
 *
 * `uninstall_remediation_attempts` is one counter per device and policy, so one
 * title that failed five times holds every other title of the same list. When a
 * person's Keep removing newly arms a title, the list's `gave_up` devices start
 * again (counter 0, status `none`) in the transaction that arms it.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../db', async (importOriginal) =>
  (await import('./softwareRemovalPushes.fixtures')).trackPushes(await importOriginal()));
// The compliance check the write queues is a BullMQ job; not driven here.
vi.mock('../../jobs/softwareComplianceWorker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/softwareComplianceWorker')>()),
  scheduleSoftwareComplianceCheck: vi.fn(async () => 'job-1'),
}));

import type { KeepRemovingResult, SoftwareRemovalRunResult } from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { configPolicyFeatureLinks, devices, softwareComplianceStatus, softwareInventory, softwarePolicies, softwarePolicyAudit } from '../../db/schema';
import { processCheckPolicy } from '../../jobs/softwareComplianceWorker';
import { shutdownSoftwareRemediationWorker } from '../../jobs/softwareRemediationWorker';
import { softwareInventoryRoutes } from '../../routes/softwareInventory';
import { softwareInventoryRemovalRoutes } from '../../routes/softwareInventoryRemoval';
import { softwarePoliciesRoutes } from '../../routes/softwarePolicies';
import { recordSoftwarePolicyAudit, settlePolicyForce } from '../../services/softwarePolicyService';
import { createDevice, setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';
import { afterPushes } from './softwareRemovalPushes.fixtures';

const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));
type Status = 'none' | 'pending' | 'in_progress' | 'completed' | 'failed' | 'gave_up';
type Kept = KeepRemovingResult & { devicesRestarted?: number };

async function seed() {
  const env = await setupTestEnvironment({
    scope: 'organization', sessionWithSecondFactor: true,
    rolePermissions: ['read', 'write', 'execute'].map((action) => ({ resource: 'devices', action })),
  });
  const orgId = env.organization.id;
  const app = new Hono();
  app.route('/software-inventory', softwareInventoryRemovalRoutes);
  app.route('/software-inventory', softwareInventoryRoutes);
  const post = async <T>(path: string, body: Record<string, unknown>): Promise<T> => {
    // Always a connection of its own, also when a test calls it from inside another transaction.
    const res = await runOutsideDbContext(() => afterPushes(app.request(`/software-inventory${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ orgId, ...body }),
    })));
    expect(res.status, await res.clone().text()).toBe(200);
    return res.json() as Promise<T>;
  };
  const keep = (...names: string[]) => post<Kept>('/keep-removing', { titles: names.map((name) => ({ name, vendor: 'Example' })) });
  const policyId = (await keep('Stubborn')).policyId!;
  /** A device whose row the workers left in `status` after trying to remove Stubborn. */
  const device = async (status: Status, attempts: number, policy = policyId) => {
    const deviceId = (await createDevice({ orgId, siteId: env.site.id })).id;
    await getTestDb().insert(softwareInventory).values(['Stubborn', 'Fresh'].map((name) => ({ deviceId, orgId, name, vendor: 'Example', version: '1.0' })));
    const [row] = await getTestDb().insert(softwareComplianceStatus).values({
      deviceId, policyId: policy, status: 'violation', lastChecked: new Date(), remediationStatus: status, uninstallRemediationAttempts: attempts,
      violations: [{ type: 'unauthorized', software: { name: 'Stubborn', version: '1.0' } }] as never,
    }).returning({ id: softwareComplianceStatus.id });
    return { deviceId, rowId: row!.id };
  };
  const state = async (rowId: string) => {
    const [row] = await getTestDb().select().from(softwareComplianceStatus).where(eq(softwareComplianceStatus.id, rowId));
    return [row!.remediationStatus, row!.uninstallRemediationAttempts];
  };
  const setPolicy = (set: Partial<typeof softwarePolicies.$inferInsert>) =>
    getTestDb().update(softwarePolicies).set(set).where(eq(softwarePolicies.id, policyId));
  return { env, orgId, policyId, keep, post, device, state, setPolicy };
}

/** Until some session waits for a lock with a statement that matches. */
const waitsForLock = (pattern: string) => expect.poll(async () => ((await getTestDb().execute(sql`
  SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE ${pattern}`)) as unknown as unknown[]).length,
{ timeout: 8000 }).toBeGreaterThan(0);

describe('Keep removing on another title starts the given-up devices again', () => {
  it('counter 0 and status none for gave_up only; attempts in flight and other states stay; the audit says how many', async () => {
    const f = await seed();
    const gaveUp = [await f.device('gave_up', 5), await f.device('gave_up', 5)];
    const kept: Array<[Status, number]> = [['pending', 5], ['in_progress', 4], ['failed', 3], ['completed', 0]];
    const others = await Promise.all(kept.map(([status, attempts]) => f.device(status, attempts)));

    expect(await f.keep('Fresh')).toMatchObject({ devicesRestarted: 2 });
    for (const d of gaveUp) expect(await f.state(d.rowId)).toEqual(['none', 0]);
    for (const [i, d] of others.entries()) expect(await f.state(d.rowId)).toEqual(kept[i]);

    await expect.poll(async () => (await getTestDb().select().from(softwarePolicyAudit)
      .where(and(eq(softwarePolicyAudit.policyId, f.policyId), eq(softwarePolicyAudit.action, 'inventory_keep_removing_on'))))
      .map((row) => row.details as Record<string, unknown>).find((d) => d.softwareName === 'Fresh')).toMatchObject({ devicesRestarted: 2 });
  });

  it('does not count a decommissioned device, on which nothing starts again; its row is reset all the same', async () => {
    const f = await seed();
    const [live, retired] = [await f.device('gave_up', 5), await f.device('gave_up', 5)];
    await getTestDb().update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, retired.deviceId));
    expect(await f.keep('Fresh')).toMatchObject({ devicesRestarted: 1 });
    for (const d of [live, retired]) expect(await f.state(d.rowId)).toEqual(['none', 0]);
  });

  it('a title that is already armed changes no counter, however it was armed', async () => {
    const f = await seed();
    const d = await f.device('gave_up', 5);
    expect((await f.keep('Stubborn')).devicesRestarted ?? 0).toBe(0);
    expect(await f.state(d.rowId)).toEqual(['gave_up', 5]);
    // The whole list uninstalls: a title already on it gets the flag, which arms nothing new.
    await f.setPolicy({
      remediationOptions: { autoUninstall: true },
      rules: { software: [{ name: 'Stubborn', vendor: 'Example', autoRemove: true }, { name: 'Fresh', vendor: 'Example' }] },
    });
    expect((await f.keep('Fresh')).devicesRestarted ?? 0).toBe(0);
    expect(await f.state(d.rowId)).toEqual(['gave_up', 5]);
  });

  it('enforcement that was off and is turned on arms the title again', async () => {
    const f = await seed();
    const d = await f.device('gave_up', 5);
    await f.setPolicy({ enforceMode: false });
    expect(await f.keep('Stubborn')).toMatchObject({ enforcementTurnedOn: true, devicesRestarted: 1 });
    expect(await f.state(d.rowId)).toEqual(['none', 0]);
  });

  it("leaves another policy's given-up devices alone", async () => {
    const f = await seed();
    const [other] = await getTestDb().insert(softwarePolicies).values({
      orgId: f.orgId, name: `Other ${randomUUID().slice(0, 8)}`, mode: 'blocklist', rules: { software: [{ name: 'Stubborn' }] },
    }).returning({ id: softwarePolicies.id });
    const d = await f.device('gave_up', 5, other!.id);
    expect((await f.keep('Fresh')).devicesRestarted ?? 0).toBe(0);
    expect(await f.state(d.rowId)).toEqual(['gave_up', 5]);
  });

  it('Remove from devices with keep removing counts the devices it reached and the others', async () => {
    const f = await seed();
    const [reached, other] = [await f.device('gave_up', 5), await f.device('gave_up', 5)];
    // On the reached device the new title is already a violation, so the removal itself resets that row.
    await getTestDb().update(softwareComplianceStatus)
      .set({ violations: [{ type: 'unauthorized', software: { name: 'Fresh', version: '1.0' } }] as never })
      .where(eq(softwareComplianceStatus.id, reached.rowId));
    const result = await f.post<SoftwareRemovalRunResult>('/remove', { name: 'Fresh', vendor: 'Example', deviceIds: [reached.deviceId], keepRemoving: true });
    expect(result.keepRemoving).toMatchObject({ devicesRestarted: 2 });
    for (const d of [reached, other]) expect(await f.state(d.rowId)).toEqual(['none', 0]);
  });
});

describe('Keep removing against the workers that write the same rows', () => {
  it('a remediation that holds the row and then writes its audit: no deadlock, and its attempt is not overwritten', async () => {
    const f = await seed();
    const [busy, idle] = [await f.device('gave_up', 5), await f.device('gave_up', 5)];
    let kept: Promise<Kept> | undefined;
    await asSystem(async () => {
      // As processRemediateDevice: the row first, the audit (a key-share lock on the policy) after it.
      await db.update(softwareComplianceStatus).set({ remediationStatus: 'in_progress' }).where(eq(softwareComplianceStatus.id, busy.rowId));
      kept = f.keep('Fresh');
      kept.catch(() => {});
      // Keep removing holds the policy once it has written the flag.
      await expect.poll(async () => (await getTestDb().execute(sql`
        SELECT id FROM software_policies WHERE id = ${f.policyId}::uuid FOR KEY SHARE SKIP LOCKED`) as unknown as unknown[]).length, { timeout: 8000 }).toBe(0);
      await recordSoftwarePolicyAudit({ orgId: f.orgId, policyId: f.policyId, deviceId: busy.deviceId, action: 'remediation_queued', actor: 'system' });
      await db.update(softwareComplianceStatus).set({ remediationStatus: 'pending' }).where(eq(softwareComplianceStatus.id, busy.rowId));
    });
    expect(await kept!).toMatchObject({ devicesRestarted: 1 });
    expect(await f.state(busy.rowId)).toEqual(['pending', 5]);
    expect(await f.state(idle.rowId)).toEqual(['none', 0]);
  });

  it('a compliance pass that holds the policy and then writes its rows: Keep removing waits for it and restarts what it wrote', async () => {
    const f = await seed();
    const rows = [await f.device('gave_up', 5), await f.device('failed', 5)];
    let kept: Promise<Kept> | undefined;
    await asSystem(async () => {
      // As processCheckPolicy when no finding changed: no audit, the policy first, then every row.
      await settlePolicyForce({ policyId: f.policyId, decidedDeviceIds: [], decidedAt: new Date(), markOthers: false });
      kept = f.keep('Fresh');
      kept.catch(() => {});
      await waitsForLock('%software_policies%');
      for (const d of [...rows].sort((a, b) => b.rowId.localeCompare(a.rowId))) {
        await db.update(softwareComplianceStatus).set({ remediationStatus: 'gave_up' }).where(eq(softwareComplianceStatus.id, d.rowId));
      }
    });
    expect(await kept!).toMatchObject({ devicesRestarted: 2 });
    for (const d of rows) expect(await f.state(d.rowId)).toEqual(['none', 0]);
  });

  it('a row held for a moment by a settling result is waited for and restarted', async () => {
    const f = await seed();
    const d = await f.device('gave_up', 5);
    let kept: Promise<Kept> | undefined;
    await asSystem(async () => {
      await db.update(softwareComplianceStatus).set({ lastChecked: new Date() }).where(eq(softwareComplianceStatus.id, d.rowId));
      kept = f.keep('Fresh');
      kept.catch(() => {});
      await expect.poll(async () => (await getTestDb().execute(sql`
        SELECT id FROM software_policies WHERE id = ${f.policyId}::uuid FOR KEY SHARE SKIP LOCKED`) as unknown as unknown[]).length, { timeout: 8000 }).toBe(0);
    });
    expect(await kept!).toMatchObject({ devicesRestarted: 1 });
    expect(await f.state(d.rowId)).toEqual(['none', 0]);
  });
});

describe('who locks rows of a policy and refers to it later takes the policy first', () => {
  afterAll(shutdownSoftwareRemediationWorker);

  /** A device that no longer has Stubborn, whose stored finding names the title that is removed next: the removal resets that row. */
  async function world() {
    const f = await seed();
    const d = await f.device('failed', 3);
    await getTestDb().delete(softwareInventory).where(and(eq(softwareInventory.deviceId, d.deviceId), eq(softwareInventory.name, 'Stubborn')));
    await getTestDb().update(softwareComplianceStatus)
      .set({ violations: [{ type: 'unauthorized', software: { name: 'Fresh', version: '1.0' } }] as never })
      .where(eq(softwareComplianceStatus.id, d.rowId));
    const remediateNow = () => runOutsideDbContext(async () => {
      const app = new Hono();
      app.route('/software-policies', softwarePoliciesRoutes);
      const res = await app.request(`/software-policies/${f.policyId}/remediate`, {
        method: 'POST', headers: { Authorization: `Bearer ${f.env.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ deviceIds: [d.deviceId] }),
      });
      return { status: res.status, body: await res.json() as Record<string, unknown> };
    });
    return { ...f, ...d, remediateNow };
  }

  const waiting = (count: number) => expect.poll(async () => ((await getTestDb().execute(sql`
    SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)) as unknown as unknown[]).length,
  { timeout: 8000 }).toBe(count);

  /** While another transaction holds the row: `writer` waits, then Remove from devices with keep removing. Then the row is let go. */
  async function besideKeepRemoving<T>(f: Awaited<ReturnType<typeof world>>, writer: () => Promise<T>) {
    let both: Promise<[PromiseSettledResult<T>, PromiseSettledResult<SoftwareRemovalRunResult>]> | undefined;
    await asSystem(async () => {
      await db.update(softwareComplianceStatus).set({ lastChecked: new Date() }).where(eq(softwareComplianceStatus.id, f.rowId));
      const written = writer();
      written.catch(() => {});
      await waiting(1);
      both = Promise.allSettled([written, f.post<SoftwareRemovalRunResult>('/remove', { name: 'Fresh', vendor: 'Example', deviceIds: [f.deviceId], keepRemoving: true })]);
      await waiting(2);
    });
    const [written, removed] = await both!;
    if (written.status === 'rejected') throw written.reason;
    if (removed.status === 'rejected') throw removed.reason;
    expect(removed.value.keepRemoving).toMatchObject({ policyId: f.policyId });
    return written.value;
  }

  it('"remediate now", then a removal with keep removing on the same device: both succeed', async () => {
    const f = await world();
    expect(await besideKeepRemoving(f, f.remediateNow)).toMatchObject({ status: 200, body: { queued: 1 } });
    expect(await f.state(f.rowId)).toEqual(['pending', 0]);
  });

  it('a pass that has written no audit, then a removal with keep removing: both succeed', async () => {
    const f = await world();
    // No finding, so no audit before its rows. The row of a device it sees for the first time refers to the policy.
    const added = (await createDevice({ orgId: f.orgId, siteId: f.env.site.id })).id;
    const [policy] = await getTestDb().select().from(softwarePolicies).where(eq(softwarePolicies.id, f.policyId));
    const result = await besideKeepRemoving(f, () => asSystem(() =>
      processCheckPolicy({ type: 'check-policy', policyId: f.policyId, generation: policy!.approvalGeneration })));
    expect(result).toMatchObject({ devicesEvaluated: 2, violations: 0 });
    expect(await getTestDb().select().from(softwareComplianceStatus).where(eq(softwareComplianceStatus.deviceId, added))).toMatchObject([{ status: 'compliant' }]);
  });

  it('"remediate now" answers 404 and queues nothing when the policy is gone once it has the lock', async () => {
    const f = await world();
    let clicked: ReturnType<typeof f.remediateNow> | undefined;
    await getTestDb().transaction(async (tx) => {
      await tx.delete(configPolicyFeatureLinks).where(eq(configPolicyFeatureLinks.featurePolicyId, f.policyId));
      await tx.delete(softwarePolicies).where(eq(softwarePolicies.id, f.policyId));
      clicked = f.remediateNow();
      clicked.catch(() => {});
      await waiting(1);
    });
    expect(await clicked!).toEqual({ status: 404, body: { error: 'Policy not found' } });
  });
});
