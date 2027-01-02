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
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import {
  deviceVulnerabilities, softwareInventory, softwarePolicies, softwareProductResolutions, softwareProducts, softwareVulnerabilities,
  vulnerabilities,
} from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { softwarePresenceHandler } from '../../services/alertConditions/handlers/softwarePresence';
import { refreshResolutionCache } from '../../services/cpeResolution';
import { evaluateFilter } from '../../services/filterEngine';
import { isDeviceSoftwareCurrent } from '../../services/softwareCurrency';
import { ingestSoftwareInventoryReport, replaceSoftwareInventoryProjection } from '../../services/softwareInventoryObservations';
import { listInventory } from '../../services/softwareInventoryReads';
import { observedOnlyRefusal } from '../../services/softwareInventoryScope';
import { evaluateSoftwarePolicyForDevice, getSoftwareInventoryByDeviceIds } from '../../services/softwarePolicyService';
import { loadRemovalCandidates, type RemovalScope } from '../../services/softwareRemoval/scope';
import { correlateOrg } from '../../services/vulnerabilityCorrelation';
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

  it('the fleet list says on how many devices a title is a user\'s own', async () => {
    const auth = { scope: 'system', orgId: null, partnerId: null, accessibleOrgIds: null, orgCondition: () => undefined, canAccessOrg: () => true } as unknown as AuthContext;
    const list = async () => {
      const result = await asSystem(() => listInventory({ auth, perms: undefined, orgId: device.orgId, sortBy: 'name', sortOrder: 'asc', limit: 50, offset: 0 }));
      if ('error' in result) throw new Error(result.error);
      return result.data.map((r) => [r.name, r.deviceCount, r.perUserDeviceCount, r.storeApp]);
    };
    expect(await list()).toEqual([['Microsoft.Paint', 1, 0, true], ['MSTeams', 1, 0, true], ['VLC', 1, 1, false], ['Zoom', 1, 1, false]]);
    await report([{ name: 'VLC', version: '3.0', vendor: 'VideoLAN' }]);
    expect(await list()).toEqual([['VLC', 1, 0, false]]);
  });

  it('a group rule does not see them, the device list filter does', async () => {
    const matches = async (field: string, value: unknown, operator: string, machineSoftwareOnly?: boolean) => asSystem(async () =>
      (await evaluateFilter({ operator: 'AND', conditions: [{ field, operator, value }] } as never, { orgId: device.orgId, machineSoftwareOnly }))
        .deviceIds.includes(device.id));
    const cases: Array<[string, unknown, string, list: boolean, group: boolean]> = [
      ['software.installed', 'zoom', 'contains', true, false],
      ['software.installed', ['Zoom'], 'in', true, false],
      ['software.installed', ['Zoom', 'VLC'], 'hasAll', true, false],
      ['software.notInstalled', 'Zoom', 'equals', false, true],
      ['software.vendor', 'Zoom', 'equals', true, false],
      ['software.installed', 'Microsoft.Paint', 'equals', true, false],
      ['software.notInstalled', 'Microsoft.Paint', 'equals', false, true],
      ['software.version', { name: 'VLC', version: '3.5' }, 'atLeast', true, false],
      ['software.installed', 'VLC', 'equals', true, true],
    ];
    for (const [field, value, operator, list, group] of cases) {
      expect([field, operator, await matches(field, value, operator), await matches(field, value, operator, true)]).toEqual([field, operator, list, group]);
    }
  });

  it('a user\'s own program starts no group evaluation, but its change to machine-wide does', async () => {
    const replace = (items: SoftwareInventoryItem[]) => asSystem(async () => {
      const [state] = await getTestDb().select({ id: softwareInventory.observationId }).from(softwareInventory).where(eq(softwareInventory.deviceId, device.id));
      return (await replaceSoftwareInventoryProjection(db, { device, items, observationId: state!.id!, receivedAt: new Date() })).changedFields;
    });
    const vlc: SoftwareInventoryItem = { name: 'VLC', version: '3.0', vendor: 'VideoLAN' };
    expect(await replace([vlc, { name: 'Spotify', version: '1', scope: 'user' }])).toEqual([]);
    expect(await replace([vlc, { name: 'Spotify', version: '1', scope: 'store' }])).toEqual([]);
    expect(await replace([vlc, { name: 'Spotify', version: '1' }])).toContain('software.installed');
  });

  it('a finding links to the machine-wide copy, in the check and after the next report', async () => {
    const vulnerabilityId = await asSystem(async () => {
      for (const table of [deviceVulnerabilities, softwareProductResolutions, softwareVulnerabilities, softwareProducts, vulnerabilities]) await db.delete(table);
      const [product] = await db.insert(softwareProducts).values({
        normalizedName: 'acrobat_reader', normalizedVendor: 'adobe', cpe: 'cpe:2.3:a:adobe:acrobat_reader:*:*:*:*:*:*:*:*', cpeConfidence: 'authoritative',
      }).returning({ id: softwareProducts.id });
      const [vuln] = await db.insert(vulnerabilities).values({
        cveId: 'CVE-2026-15396', source: 'nvd', description: 'x', severity: 'high', cvssScore: '7.8', patchAvailable: true, rawPayload: {},
      }).returning({ id: vulnerabilities.id });
      await db.insert(softwareVulnerabilities).values({ productId: product!.id, vulnerabilityId: vuln!.id, versionEndExcluding: '99.0' });
      return vuln!.id;
    });
    const reader = { name: 'Adobe Acrobat Reader DC', vendor: 'Adobe Inc.' };
    const linkedVersion = async () => (await getTestDb().select({ version: softwareInventory.version }).from(deviceVulnerabilities)
      .leftJoin(softwareInventory, eq(softwareInventory.id, deviceVulnerabilities.softwareInventoryId))
      .where(eq(deviceVulnerabilities.vulnerabilityId, vulnerabilityId))).map((row) => row.version);
    const check = () => asSystem(() => correlateOrg(device.orgId, { deviceIds: [device.id] }));

    // In both orders: neither the first nor the last row may win by its place.
    for (const items of [
      [{ ...reader, version: '23.0' }, { ...reader, version: '24.0', scope: 'user' as const }],
      [{ ...reader, version: '24.0', scope: 'user' as const }, { ...reader, version: '23.0' }],
    ]) {
      await report(items);
      expect(await linkedVersion()).toEqual(items[0]!.version === '23.0' ? [] : ['23.0']);
      await refreshResolutionCache();
      await check();
      expect(await linkedVersion()).toEqual(['23.0']);
    }
    // Only the user's copy is left: it is still a finding.
    await report([{ ...reader, version: '24.0', scope: 'user' }]);
    await check();
    expect(await linkedVersion()).toEqual(['24.0']);
  });
});
