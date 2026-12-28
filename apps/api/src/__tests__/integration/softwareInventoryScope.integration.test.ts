/**
 * Per-user programs (#15396) and Store apps (#15369) on real Postgres: stored
 * with their scope, and left out wherever Breeze judges or changes a device's
 * software.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { SoftwareInventoryItem } from '@breeze/shared';
import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { softwareInventory, softwarePolicies, softwareProductResolutions, softwareProducts } from '../../db/schema';
import { softwarePresenceHandler } from '../../services/alertConditions/handlers/softwarePresence';
import { refreshResolutionCache } from '../../services/cpeResolution';
import { isDeviceSoftwareCurrent } from '../../services/softwareCurrency';
import { ingestSoftwareInventoryReport } from '../../services/softwareInventoryObservations';
import { observedOnlyRefusal } from '../../services/softwareInventoryScope';
import { evaluateSoftwarePolicyForDevice, getSoftwareInventoryByDeviceIds } from '../../services/softwarePolicyService';
import { loadRemovalCandidates, type RemovalScope } from '../../services/softwareRemoval/scope';
import { createDevice, setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

let device: { id: string; orgId: string; agentVersion: null };

async function report(items: SoftwareInventoryItem[]) {
  const source = 'windows:registry:users';
  return ingestSoftwareInventoryReport({
    device,
    receivedAt: new Date(),
    report: {
      schemaVersion: 2, observationId: randomUUID(), collectorVersion: 'test', observedAt: new Date().toISOString(),
      completeness: 'complete', expectedSources: [source], succeededSources: [source], failedSources: [],
      truncated: false, itemCount: items.length, items,
    },
  });
}

const blocklist = (name: string) =>
  ({ id: randomUUID(), mode: 'blocklist', rules: { software: [{ name }] } }) as unknown as typeof softwarePolicies.$inferSelect;

beforeEach(async () => {
  const env = await setupTestEnvironment({ scope: 'organization' });
  const row = await createDevice({ orgId: env.organization.id, siteId: env.site.id });
  device = { id: row.id, orgId: env.organization.id, agentVersion: null };
  const decision = await report([
    { name: 'Zoom', version: '6.1', vendor: 'Zoom', scope: 'user' },
    { name: 'VLC', version: '3.0', vendor: 'VideoLAN' },
    { name: 'VLC', version: '4.0', vendor: 'VideoLAN', scope: 'user' },
    { name: 'Microsoft.Paint', version: '11.0.0.0', vendor: 'Microsoft Corporation', scope: 'store' },
    { name: 'MSTeams', version: '25.0.0.0', vendor: 'Microsoft Corporation', scope: 'store' },
  ]);
  expect(decision.acceptedForInventory).toBe(true);
});

describe('per-user programs in the software inventory (#15396)', () => {
  it('stores the scope, and NULL when the agent sends none', async () => {
    const rows = await getTestDb().select().from(softwareInventory).where(eq(softwareInventory.deviceId, device.id));
    expect(rows.map((r) => `${r.name} ${r.version} ${r.scope}`).sort()).toEqual(['MSTeams 25.0.0.0 store', 'Microsoft.Paint 11.0.0.0 store', 'VLC 3.0 null', 'VLC 4.0 user', 'Zoom 6.1 user']);
  });

  it('the table refuses any other scope', async () => {
    await expect(getTestDb().update(softwareInventory).set({ scope: 'alice' }).where(eq(softwareInventory.deviceId, device.id))).rejects.toThrow();
  });

  it('a Store app is judged by no policy, removed by nobody and seen by no alert', async () => {
    const name = 'Microsoft.Paint';
    expect((await asSystem(() => evaluateSoftwarePolicyForDevice(blocklist(name), device.id))).violations).toEqual([]);
    const allowOnlyVlc = { ...blocklist('VLC'), mode: 'allowlist' } as typeof softwarePolicies.$inferSelect;
    expect((await asSystem(() => evaluateSoftwarePolicyForDevice(allowOnlyVlc, device.id))).violations).toEqual([]);
    const scope = { orgCondition: undefined, allowedSiteIds: null } as unknown as RemovalScope;
    expect(await asSystem(() => loadRemovalCandidates(scope, { name }, { deviceIds: [device.id] }))).toEqual([]);
    const alert = await asSystem(() =>
      softwarePresenceHandler.evaluate({ type: 'software_presence', name, presence: 'installed' }, device.id));
    expect(alert.passed).toBe(false);
  });

  it('of the Store apps only those in the dictionary are matched against known vulnerabilities', async () => {
    const products = await getTestDb().insert(softwareProducts)
      .values(['MSTeams', 'VLC'].map((name) => ({ name, vendor: 'x', normalizedName: name.toLowerCase(), normalizedVendor: 'x' })))
      .returning({ id: softwareProducts.id });
    expect(products).toHaveLength(2);
    await refreshResolutionCache();
    const names = (await getTestDb().select({ name: softwareProductResolutions.lookupName }).from(softwareProductResolutions)).map((r) => r.name);
    expect(names).toContain('vlc');
    expect(names).toContain('microsoft.paint');
    expect(names).not.toContain('msteams');
  });

  it('a blocklist does not judge them, but still judges the machine-wide copy', async () => {
    expect((await asSystem(() => evaluateSoftwarePolicyForDevice(blocklist('Zoom'), device.id))).violations).toEqual([]);
    expect((await asSystem(() => evaluateSoftwarePolicyForDevice(blocklist('VLC'), device.id))).violations).toHaveLength(1);
    const batch = await asSystem(() => getSoftwareInventoryByDeviceIds([device.id]));
    expect(batch.get(device.id)!.map((r) => `${r.name} ${r.version}`)).toEqual(['VLC 3.0']);
  });

  it('a removal targets only the machine-wide version', async () => {
    const scope = { orgCondition: undefined, allowedSiteIds: null } as unknown as RemovalScope;
    const only = { deviceIds: [device.id] };
    expect(await asSystem(() => loadRemovalCandidates(scope, { name: 'Zoom' }, only))).toEqual([]);
    const [vlc] = await asSystem(() => loadRemovalCandidates(scope, { name: 'VLC' }, only));
    expect(vlc!.versions).toEqual(['3.0']);
  });

  it('a deployment does not take a user\'s newer copy for the machine-wide one', async () => {
    expect(await asSystem(() => isDeviceSoftwareCurrent(device.id, randomUUID(), 'VLC', '4.0'))).toBe(false);
    expect(await asSystem(() => isDeviceSoftwareCurrent(device.id, randomUUID(), 'VLC', '3.0'))).toBe(true);
  });

  it('a software alert does not see them', async () => {
    const installed = (name: string) => asSystem(async () =>
      (await softwarePresenceHandler.evaluate({ type: 'software_presence', name, presence: 'installed' }, device.id)).passed);
    expect(await installed('Zoom')).toBe(false);
    expect(await installed('VLC')).toBe(true);
  });

  it('says why Breeze cannot act on a name, or on the asked version of it', async () => {
    const refusal = async (name: string, version?: string) =>
      (await asSystem(() => observedOnlyRefusal(device.id, name, version)))?.code ?? null;
    expect(await refusal('zoom')).toBe('SOFTWARE_PER_USER_INSTALL');
    expect(await refusal('microsoft.paint')).toBe('SOFTWARE_STORE_APP');
    expect(await refusal('VLC')).toBeNull();
    expect(await refusal('VLC', '4.0')).toBe('SOFTWARE_PER_USER_INSTALL');
    expect(await refusal('VLC', '3.0')).toBeNull();
    expect(await refusal('Not installed')).toBeNull();
  });
});
