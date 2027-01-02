import './setup';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deviceCommands,
  deviceGroupMemberships,
  deviceGroups,
  devices,
  organizations,
  partners,
  peripheralPolicies,
  peripheralPolicyDeviceStates,
  sites,
} from '../../db/schema';
import { processPeripheralPolicyReconciliationSweep } from '../../jobs/peripheralJobs';
import { handlePeripheralPolicyResultV2, reconcilePeripheralPolicyDevice } from '../../services/peripheralPolicyState';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

type Tenant = { partnerId: string; orgId: string; siteId: string };
let tenant: Tenant;

async function seedOrg(partnerId: string): Promise<Tenant> {
  const [org] = await getTestDb().insert(organizations).values({
    partnerId, currencyCode: 'USD', name: 'Sweep Org', slug: `sweep-org-${randomUUID()}`, type: 'customer', status: 'active',
  }).returning();
  return { partnerId, orgId: org!.id, siteId: await seedSite(org!.id) };
}

async function seedSite(orgId: string): Promise<string> {
  const [site] = await getTestDb().insert(sites).values({ orgId, name: `Site ${randomUUID()}` }).returning();
  return site!.id;
}

async function seedDevice(): Promise<string> {
  const [device] = await getTestDb().insert(devices).values({
    orgId: tenant.orgId,
    siteId: tenant.siteId,
    agentId: `sweep-agent-${randomUUID()}`,
    hostname: 'sweep-device',
    osType: 'windows',
    osVersion: '11',
    architecture: 'amd64',
    agentVersion: '1.0.0',
    status: 'offline',
    peripheralPolicyProtocolVersion: 2,
  }).returning();
  return device!.id;
}

async function seedPolicy(owner: { orgId: string } | { partnerId: string }): Promise<string> {
  const [policy] = await getTestDb().insert(peripheralPolicies).values({
    orgId: null, partnerId: null, ...owner,
    name: 'Block storage', deviceClass: 'storage', action: 'block', targetType: 'organization',
    priority: 100, targetIds: {}, exceptions: [], isActive: true,
  }).returning();
  return policy!.id;
}

async function stateOf(deviceId: string) {
  const [state] = await getTestDb().select().from(peripheralPolicyDeviceStates)
    .where(eq(peripheralPolicyDeviceStates.deviceId, deviceId));
  return state!;
}

async function acknowledge(deviceId: string): Promise<void> {
  const state = await stateOf(deviceId);
  const [command] = await getTestDb().select().from(deviceCommands)
    .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.type, 'peripheral_policy_sync_v2')))
    .orderBy(desc(sql`(${deviceCommands.payload}->>'revision')::int`)).limit(1);
  await expect(handlePeripheralPolicyResultV2(deviceId, command!.id, {
    schemaVersion: 2,
    phase: state.desiredPhase,
    revision: state.desiredRevision,
    digest: state.desiredDigest,
    outcome: 'applied',
  })).resolves.toBe('applied');
}

/** Clear phase, then enforce phase, both applied by the agent. */
async function seedSettledDevice(): Promise<string> {
  const deviceId = await seedDevice();
  await reconcilePeripheralPolicyDevice(deviceId, 'policy_changed');
  await acknowledge(deviceId);
  await acknowledge(deviceId);
  expect(await stateOf(deviceId)).toMatchObject({ desiredPhase: 'enforce', deliveryStatus: 'applied' });
  return deviceId;
}

async function setState(deviceId: string, values: Partial<typeof peripheralPolicyDeviceStates.$inferInsert>) {
  await getTestDb().update(peripheralPolicyDeviceStates).set(values)
    .where(eq(peripheralPolicyDeviceStates.deviceId, deviceId));
}

type SweepOptions = NonNullable<Parameters<typeof processPeripheralPolicyReconciliationSweep>[0]>;

/** Runs the real sweep and records which devices reached the locked path. */
async function sweep(options: SweepOptions = {}) {
  const locked: string[] = [];
  const counts = await processPeripheralPolicyReconciliationSweep({
    ...options,
    reconcile: (deviceId, reason) => {
      locked.push(deviceId);
      return reconcilePeripheralPolicyDevice(deviceId, reason);
    },
  });
  return { locked, counts };
}

describe('peripheral policy sweep: which devices take the locked path', () => {
  beforeEach(async () => {
    const [partner] = await getTestDb().insert(partners).values({
      name: 'Sweep Partner', slug: `sweep-partner-${randomUUID()}`, type: 'msp', plan: 'pro', status: 'active',
    }).returning();
    tenant = await seedOrg(partner!.id);
  });

  runDb('skips settled and same-digest pending devices, across pages', async () => {
    const ids = [await seedSettledDevice(), await seedSettledDevice(), await seedSettledDevice()];
    await setState(ids[0]!, { deliveryStatus: 'pending' });
    const clearPending = await seedDevice();
    await reconcilePeripheralPolicyDevice(clearPending, 'policy_changed');

    const { locked, counts } = await sweep({ pageSize: 2 });

    expect(locked).toEqual([]);
    expect(counts).toEqual({ scanned: 4, queued: 0, coalesced: 4, incompatible: 0, trustDenied: 0 });
    // The locked path agrees with every skip.
    for (const id of [...ids, clearPending]) {
      await expect(reconcilePeripheralPolicyDevice(id, 'periodic_drift')).resolves.toBe('coalesced');
    }
  });

  const drifts: Array<[string, (deviceId: string) => Promise<unknown>]> = [
    ['a missing state row', (id) => getTestDb().delete(peripheralPolicyDeviceStates)
      .where(eq(peripheralPolicyDeviceStates.deviceId, id))],
    ['a rejected delivery', (id) => setState(id, { deliveryStatus: 'rejected' })],
    ['a group change', async (id) => {
      const [group] = await getTestDb().insert(deviceGroups)
        .values({ orgId: tenant.orgId, name: 'Sweep Group', type: 'static' }).returning();
      await getTestDb().insert(deviceGroupMemberships).values({ deviceId: id, groupId: group!.id, orgId: tenant.orgId });
    }],
    ['a site change', async (id) => getTestDb().update(devices)
      .set({ siteId: await seedSite(tenant.orgId) }).where(eq(devices.id, id))],
    ['a move to another organization', async (id) => {
      const target = await seedOrg(tenant.partnerId);
      await getTestDb().transaction(async (tx) => {
        // Only the identity change matters here, not the move service's other tables.
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx.update(devices).set({ orgId: target.orgId, siteId: target.siteId }).where(eq(devices.id, id));
        await tx.update(peripheralPolicyDeviceStates).set({ orgId: target.orgId })
          .where(eq(peripheralPolicyDeviceStates.deviceId, id));
      });
    }],
    ['a lost enforce phase', async (id) => {
      // The clear phase was applied, but the enforce phase was never queued.
      await setState(id, { desiredPhase: 'clear_legacy', appliedPhase: 'clear_legacy' });
    }],
    ['an active organization policy', () => seedPolicy({ orgId: tenant.orgId })],
    ['an active partner-wide policy', () => seedPolicy({ partnerId: tenant.partnerId })],
  ];

  for (const [label, drift] of drifts) {
    runDb(`repairs ${label}`, async () => {
      const deviceId = await seedSettledDevice();
      await drift(deviceId);

      const { locked, counts } = await sweep();

      expect(locked).toEqual([deviceId]);
      expect(counts).toMatchObject({ scanned: 1, queued: 1, coalesced: 0 });
    });
  }

  for (const removal of ['disabled', 'deleted'] as const) {
    runDb(`repairs a device whose policy was ${removal}`, async () => {
      const policyId = await seedPolicy({ orgId: tenant.orgId });
      const deviceId = await seedSettledDevice();
      const match = eq(peripheralPolicies.id, policyId);
      await (removal === 'disabled'
        ? getTestDb().update(peripheralPolicies).set({ isActive: false }).where(match)
        : getTestDb().delete(peripheralPolicies).where(match));

      const { locked, counts } = await sweep();

      expect(locked).toEqual([deviceId]);
      expect(counts.queued).toBe(1);
      expect((await stateOf(deviceId)).desiredEnvelope).toMatchObject({ effectivePolicies: [] });
    });
  }

  runDb('queues a policy added between two sweeps, and only for its own organization', async () => {
    const deviceId = await seedSettledDevice();
    const affected = tenant;
    tenant = await seedOrg(tenant.partnerId);
    await seedSettledDevice();
    expect((await sweep()).locked).toEqual([]);

    const policyId = await seedPolicy({ orgId: affected.orgId });
    const { locked, counts } = await sweep();

    expect(locked).toEqual([deviceId]);
    expect(counts).toMatchObject({ scanned: 2, queued: 1, coalesced: 1 });
    expect((await stateOf(deviceId)).desiredEnvelope).toMatchObject({ effectivePolicies: [{ policyId }] });
  });

  runDb('sends the whole page down the locked path when the bulk read fails', async () => {
    const ids = [await seedSettledDevice(), await seedSettledDevice()].sort();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { locked, counts } = await sweep({
        // Postgres refuses the malformed organization id in the bulk policy read.
        loadPage: async () => ids.map((id) => ({ ...tenant, id, orgId: 'not-a-uuid', trustState: 'trusted' as const })),
      });

      expect(locked).toEqual(ids);
      expect(counts).toEqual({ scanned: 2, queued: 0, coalesced: 2, incompatible: 0, trustDenied: 0 });
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('Bulk settled check failed'), expect.anything());
    } finally {
      errorLog.mockRestore();
    }
  });
});
