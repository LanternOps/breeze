/**
 * Integration test: reported registry and config state against real Postgres
 * and RLS, through the real `stateRoutes` handlers, under the same
 * `withDbAccessContext` wrap `agentAuthMiddleware` applies to agent routes.
 *
 * Covers what a mocked database cannot show: the per-device lock serializing
 * concurrent merges, and a complete collection (empty or full) against a merge, a merge on a device that holds more rows than the limit
 * (updates still land, the device converges to the limit without a complete
 * collection), which rows make room, and an over-long value stored truncated
 * and marked.
 */
import '../../__tests__/integration/setup';
import { randomUUID } from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { count, eq } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { automationPolicies, deviceConfigState, deviceRegistryState, devices } from '../../db/schema';
import { setupTestEnvironment } from '../../__tests__/integration/db-utils';
import { DEVICE_POLICY_STATE_ROW_LIMIT } from './policyStateLimits';
import { stateRoutes } from './state';
import * as policyStateProbes from '../../services/policyStateProbes';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const LIMIT = DEVICE_POLICY_STATE_ROW_LIMIT;
const KEY = 'HKLM\\SOFTWARE\\Policies\\Example';

function agentRequestContext(orgId: string): DbAccessContext {
  return {
    scope: 'organization',
    orgId,
    accessibleOrgIds: [orgId],
    accessiblePartnerIds: [],
    currentPartnerId: null,
  };
}

async function insertDevice(orgId: string, siteId: string): Promise<{ id: string; agentId: string }> {
  const agentId = `agent-state-${randomUUID()}`;
  return withSystemDbAccessContext(async () => {
    const [row] = await db
      .insert(devices)
      .values({
        orgId,
        siteId,
        agentId,
        hostname: `state-${agentId.slice(-8)}`,
        osType: 'windows',
        osVersion: '11',
        architecture: 'x86_64',
        agentVersion: '0.0.0-test',
        status: 'online',
        enrolledAt: new Date(),
      })
      .returning({ id: devices.id });
    if (!row) throw new Error('insertDevice: no row');
    return { id: row.id, agentId };
  });
}

/** Stores `names` for the device, the first name oldest, one minute apart. */
async function seedRegistryRows(device: { id: string }, orgId: string, names: string[]) {
  const base = Date.UTC(2026, 0, 1);
  await withSystemDbAccessContext(async () => {
    for (let i = 0; i < names.length; i += 200) {
      await db.insert(deviceRegistryState).values(names.slice(i, i + 200).map((name, j) => ({
        deviceId: device.id,
        orgId,
        registryPath: KEY,
        valueName: name,
        valueData: 'old',
        valueType: 'REG_SZ',
        collectedAt: new Date(base + (i + j) * 60_000),
        updatedAt: new Date(base + (i + j) * 60_000),
      })));
    }
  });
}

function names(prefix: string, n: number): string[] {
  return Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(4, '0')}`);
}

async function put(orgId: string, agentId: string, kind: 'registry-state' | 'config-state', body: unknown) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('agent', { orgId, agentId, role: 'agent' } as never);
    await next();
  });
  app.route('/agents', stateRoutes);
  return withDbAccessContext(agentRequestContext(orgId), async () => {
    const res = await app.request(`/agents/${agentId}/${kind}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  });
}

function registryMerge(valueNames: string[], valueData = 'new') {
  return {
    entries: valueNames.map((valueName) => ({ registryPath: KEY, valueName, valueData, valueType: 'REG_SZ' })),
    replace: false,
  };
}

async function registryRows(orgId: string, deviceId: string) {
  return withDbAccessContext(agentRequestContext(orgId), () =>
    db.select().from(deviceRegistryState).where(eq(deviceRegistryState.deviceId, deviceId)));
}

async function registryCount(orgId: string, deviceId: string): Promise<number> {
  const [row] = await withDbAccessContext(agentRequestContext(orgId), () =>
    db.select({ n: count() }).from(deviceRegistryState).where(eq(deviceRegistryState.deviceId, deviceId)));
  return Number(row?.n ?? 0);
}

describe('policy state merge on a device above the row limit (real Postgres)', () => {
  runDb('held 600, a merge of updates only: the updates land and the device converges to the limit', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const orgId = env.organization.id;
    const dev = await insertDevice(orgId, env.site.id);
    const held = names('Held', 600);
    await seedRegistryRows(dev, orgId, held);

    // Three of the newest names: an update to values the device already holds.
    const updated = held.slice(-3);
    const res = await put(orgId, dev.agentId, 'registry-state', registryMerge(updated));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, count: 3, evicted: 600 - LIMIT });
    const rows = await registryRows(orgId, dev.id);
    expect(rows).toHaveLength(LIMIT);
    const byName = new Map(rows.map((row) => [row.valueName, row]));
    for (const name of updated) expect(byName.get(name)?.valueData).toBe('new');
    // The oldest rows not in the report made room.
    for (const name of held.slice(0, 600 - LIMIT)) expect(byName.has(name)).toBe(false);
    expect(byName.has(held[600 - LIMIT]!)).toBe(true);
  });

  runDb('held 600, a merge with new names: every reported name is stored and the device ends at the limit', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const orgId = env.organization.id;
    const dev = await insertDevice(orgId, env.site.id);
    const held = names('Held', 600);
    await seedRegistryRows(dev, orgId, held);

    // Two updates (one of them the oldest row held) and ten new names.
    const reported = [held[0]!, held[599]!, ...names('New', 10)];
    const res = await put(orgId, dev.agentId, 'registry-state', registryMerge(reported));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, count: 12, evicted: 610 - LIMIT });
    const rows = await registryRows(orgId, dev.id);
    expect(rows).toHaveLength(LIMIT);
    const byName = new Map(rows.map((row) => [row.valueName, row]));
    for (const name of reported) expect(byName.get(name)?.valueData).toBe('new');
  });

  runDb('a merge below the limit removes nothing', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const orgId = env.organization.id;
    const dev = await insertDevice(orgId, env.site.id);
    await seedRegistryRows(dev, orgId, names('Held', 100));

    const res = await put(orgId, dev.agentId, 'registry-state', registryMerge(names('New', 20)));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ count: 20, evicted: 0 });
    expect(await registryCount(orgId, dev.id)).toBe(120);
  });

  runDb('rows the org no longer asks for make room before rows it still asks for, however old', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const orgId = env.organization.id;
    const dev = await insertDevice(orgId, env.site.id);
    const current = names('Current', 10);
    await withSystemDbAccessContext(() => db.insert(automationPolicies).values({
      orgId,
      name: `state probes ${randomUUID()}`,
      enabled: true,
      targets: { deviceIds: [] },
      rules: current.map((name) => ({ type: 'registry_check', registryPath: KEY, registryValueName: name, registryExpectedValue: '1' })),
      enforcement: 'monitor',
      checkIntervalMinutes: 60,
    }));
    // The org's current probes are the OLDEST rows (their reads have been
    // failing); the rest are names from an earlier probe list.
    await seedRegistryRows(dev, orgId, [...current, ...names('Stale', LIMIT - current.length)]);

    // A partial collection: the current probes failed again, five new names read.
    const res = await put(orgId, dev.agentId, 'registry-state', registryMerge(names('New', 5)));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ count: 5, evicted: 5 });
    const kept = new Set((await registryRows(orgId, dev.id)).map((row) => row.valueName));
    expect(kept.size).toBe(LIMIT);
    for (const name of current) expect(kept.has(name)).toBe(true);
    for (const name of names('Stale', 5)) expect(kept.has(name)).toBe(false);
  });

  runDb('twenty concurrent merges of new names: all accepted, the device ends at the limit', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const orgId = env.organization.id;
    const dev = await insertDevice(orgId, env.site.id);

    const results = await Promise.all(Array.from({ length: 20 }, (_, i) =>
      put(orgId, dev.agentId, 'registry-state', registryMerge(names(`Batch${String(i).padStart(2, '0')}-`, 100)))));

    expect(results.map((r) => r.status)).toEqual(Array(20).fill(200));
    expect(await registryCount(orgId, dev.id)).toBe(LIMIT);
    const evicted = results.reduce((sum, r) => sum + Number(r.body.evicted), 0);
    expect(evicted).toBe(20 * 100 - LIMIT);
  });

  runDb('twenty concurrent merges of updates on a device holding 600: all accepted, the device ends at the limit', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const orgId = env.organization.id;
    const dev = await insertDevice(orgId, env.site.id);
    const held = names('Held', 600);
    await seedRegistryRows(dev, orgId, held);

    const results = await Promise.all(Array.from({ length: 20 }, (_, i) =>
      put(orgId, dev.agentId, 'registry-state', registryMerge(held.slice(-(i + 1)).slice(0, 1)))));

    expect(results.map((r) => r.status)).toEqual(Array(20).fill(200));
    const rows = await registryRows(orgId, dev.id);
    expect(rows).toHaveLength(LIMIT);
    const byName = new Map(rows.map((row) => [row.valueName, row]));
    for (const name of held.slice(-20)) expect(byName.get(name)?.valueData).toBe('new');
  });
});

type PutResult = { status: number; body: Record<string, unknown> };

function registryReplace(valueNames: string[]) {
  return {
    entries: valueNames.map((valueName) => ({ registryPath: KEY, valueName, valueData: 'replaced', valueType: 'REG_SZ' })),
    replace: true,
  };
}

/**
 * Which serial order of one replace and one merge left `final` (name to
 * value), or null when neither would have. Merge then replace: exactly the
 * replace's entries. Replace then merge: every merged name with the merge's
 * value, the other rows from the replace, as many as the limit allows.
 */
function serialOrderOf(
  final: Map<string, string | null>,
  replaced: string[],
  merged: string[],
): 'merge-then-replace' | 'replace-then-merge' | null {
  const names = [...final.keys()];
  if (names.length === replaced.length && replaced.every((name) => final.get(name) === 'replaced')) {
    return 'merge-then-replace';
  }
  const rest = names.filter((name) => !merged.includes(name));
  if (merged.every((name) => final.get(name) === 'new')
    && rest.every((name) => replaced.includes(name) && final.get(name) === 'replaced')
    && names.length === Math.min(LIMIT, new Set([...replaced, ...merged]).size)) {
    return 'replace-then-merge';
  }
  return null;
}

/**
 * Starts `merge` and holds it inside its transaction once its rows are written
 * and counted (at the eviction's probe read, so the merge must take the device
 * over the limit), starts `other`, gives it time to get as far as it can, then
 * lets the merge finish.
 */
async function withMergeHeld(merge: () => Promise<PutResult>, other: () => Promise<PutResult>) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let reached!: () => void;
  const atEviction = new Promise<void>((resolve) => { reached = resolve; });
  const real = policyStateProbes.loadCollectedPolicyStateProbes;
  const spy = vi.spyOn(policyStateProbes, 'loadCollectedPolicyStateProbes').mockImplementationOnce(async (orgId) => {
    reached();
    await held;
    return real(orgId);
  });
  try {
    const mergeDone = merge();
    await Promise.race([
      atEviction,
      mergeDone.then(() => { throw new Error('the merge finished without reaching its eviction'); }),
    ]);
    const otherDone = other();
    await Promise.race([otherDone.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 500))]);
    release();
    const [mergeResult, otherResult] = await Promise.all([mergeDone, otherDone]);
    return { merge: mergeResult, other: otherResult };
  } finally {
    release();
    spy.mockRestore();
  }
}

describe.each([
  { kind: 'an empty replace', replaced: [] as string[] },
  { kind: 'a full replace', replaced: names('Replaced', LIMIT) },
])('$kind racing a merge that takes the device over the limit (real Postgres)', ({ replaced }) => {
  // The device holds 10 fewer rows than the limit; the merge brings 20 new names.
  async function seeded() {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const orgId = env.organization.id;
    const dev = await insertDevice(orgId, env.site.id);
    const held = names('Held', LIMIT - 10);
    await seedRegistryRows(dev, orgId, held);
    return { orgId, dev, held };
  }

  async function finalRows(orgId: string, deviceId: string) {
    const rows = await registryRows(orgId, deviceId);
    expect(rows.length).toBeLessThanOrEqual(LIMIT);
    return new Map(rows.map((row) => [row.valueName, row.valueData]));
  }

  runDb('replace, then merge', async () => {
    const { orgId, dev } = await seeded();
    const merged = names('New', 20);
    expect((await put(orgId, dev.agentId, 'registry-state', registryReplace(replaced))).status).toBe(200);
    expect((await put(orgId, dev.agentId, 'registry-state', registryMerge(merged))).status).toBe(200);
    expect(serialOrderOf(await finalRows(orgId, dev.id), replaced, merged)).toBe('replace-then-merge');
  });

  runDb('merge, then replace', async () => {
    const { orgId, dev } = await seeded();
    const merged = names('New', 20);
    expect((await put(orgId, dev.agentId, 'registry-state', registryMerge(merged))).status).toBe(200);
    expect((await put(orgId, dev.agentId, 'registry-state', registryReplace(replaced))).status).toBe(200);
    expect(serialOrderOf(await finalRows(orgId, dev.id), replaced, merged)).toBe('merge-then-replace');
  });

  runDb('overlapped, the merge carrying only new names', async () => {
    const { orgId, dev } = await seeded();
    const merged = names('New', 20);
    const { merge, other } = await withMergeHeld(
      () => put(orgId, dev.agentId, 'registry-state', registryMerge(merged)),
      () => put(orgId, dev.agentId, 'registry-state', registryReplace(replaced)),
    );
    expect([merge.status, other.status]).toEqual([200, 200]);
    expect(serialOrderOf(await finalRows(orgId, dev.id), replaced, merged)).not.toBeNull();
  });

  runDb('overlapped, the merge also updating a name the device holds', async () => {
    const { orgId, dev, held } = await seeded();
    const merged = [held[held.length - 1]!, ...names('New', 20)];
    const { merge, other } = await withMergeHeld(
      () => put(orgId, dev.agentId, 'registry-state', registryMerge(merged)),
      () => put(orgId, dev.agentId, 'registry-state', registryReplace(replaced)),
    );
    expect([merge.status, other.status]).toEqual([200, 200]);
    expect(serialOrderOf(await finalRows(orgId, dev.id), replaced, merged)).not.toBeNull();
  });
});

describe('policy state values longer than the server stores (real Postgres)', () => {
  runDb('an over-long registry value is stored truncated and marked; the other entries are stored as sent', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const orgId = env.organization.id;
    const dev = await insertDevice(orgId, env.site.id);

    const res = await put(orgId, dev.agentId, 'registry-state', {
      entries: [
        { registryPath: KEY, valueName: 'Short', valueData: '1', valueType: 'REG_DWORD' },
        { registryPath: KEY, valueName: 'Long', valueData: 'x;'.repeat(10_000), valueType: 'REG_MULTI_SZ' },
      ],
      replace: true,
    });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ count: 2, truncated: 1, dropped: 0 });
    const byName = new Map((await registryRows(orgId, dev.id)).map((row) => [row.valueName, row]));
    expect(byName.get('Short')).toMatchObject({ valueData: '1', valueTruncated: false });
    expect(byName.get('Long')?.valueTruncated).toBe(true);
    expect(byName.get('Long')?.valueData?.length).toBe(8192);

    // A later report of a short value clears the marker.
    const again = await put(orgId, dev.agentId, 'registry-state', registryMerge(['Long'], 'short now'));
    expect(again.status).toBe(200);
    const after = (await registryRows(orgId, dev.id)).find((row) => row.valueName === 'Long');
    expect(after).toMatchObject({ valueData: 'short now', valueTruncated: false });
  });

  runDb('an over-long config value is stored truncated and marked', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const orgId = env.organization.id;
    const dev = await insertDevice(orgId, env.site.id);

    const res = await put(orgId, dev.agentId, 'config-state', {
      entries: [
        { filePath: '/etc/ssh/sshd_config', configKey: 'PermitRootLogin', configValue: 'n'.repeat(5000) },
        { filePath: '/etc/ssh/sshd_config', configKey: 'MaxAuthTries', configValue: '4' },
      ],
      replace: true,
    });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ count: 2, truncated: 1 });
    const rows = await withDbAccessContext(agentRequestContext(orgId), () =>
      db.select().from(deviceConfigState).where(eq(deviceConfigState.deviceId, dev.id)));
    const byKey = new Map(rows.map((row) => [row.configKey, row]));
    expect(byKey.get('PermitRootLogin')).toMatchObject({ valueTruncated: true });
    expect(byKey.get('PermitRootLogin')?.configValue?.length).toBe(4096);
    expect(byKey.get('MaxAuthTries')).toMatchObject({ configValue: '4', valueTruncated: false });
  });
});
