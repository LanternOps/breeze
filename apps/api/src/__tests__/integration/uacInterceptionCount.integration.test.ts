/**
 * The posture report counts UAC interception with the resolver that tells the
 * agent, read once for each batch: the same answer per device, in the context
 * of the organization as in the system's.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { deviceGroupMemberships, deviceGroups, pamOrgConfig } from '../../db/schema';
import { buildPamConfigUpdate } from '../../routes/agents/helpers';
import { countUacInterception } from '../../services/uacInterceptionCount';
import { createOrganization, createPartner, createSite } from './db-utils';
import { inOrg, seedDevice, seedPolicy, sys } from './policySetFixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const pam = (uacInterceptionEnabled: boolean) => [{ featureType: 'pam' as const, inlineSettings: { uacInterceptionEnabled } }];

async function world() {
  const partner = (await createPartner())!;
  const org = (await createOrganization({ partnerId: partner.id }))!;
  const site = (await createSite({ orgId: org.id }))!;
  const windows = [await seedDevice(org.id, site.id, 'w1'), await seedDevice(org.id, site.id, 'w2'), await seedDevice(org.id, site.id, 'w3')];
  const mac = await seedDevice(org.id, site.id, 'mac', 'macos');
  const devices = [...windows.map((id) => ({ id, osType: 'windows' })), { id: mac, osType: 'macos' }];
  /** Counted as the organization and as the system; both must equal the devices asked one by one. */
  const count = async () => {
    const asked = await sys(async () => {
      const on: string[] = [];
      for (const id of windows) if ((await buildPamConfigUpdate(id, { skipCacheWrite: true })).uacInterceptionEnabled) on.push(id);
      return on.length;
    });
    const result = await inOrg(org.id, partner.id, () => countUacInterception(org.id, devices));
    expect(await sys(() => countUacInterception(org.id, devices))).toEqual(result);
    expect(result.enabledDevices).toBe(asked);
    return result;
  };
  return { partner, org, windows, count };
}

describe('UAC interception, counted by configuration policy', () => {
  runDb('a policy of the partner turns it on, a nearer one turns it off for one device', async () => {
    const w = await world();
    expect(await w.count()).toEqual({ windowsDevices: 3, enabledDevices: 0 });
    await seedPolicy({ owner: { orgId: null, partnerId: w.partner.id }, links: pam(true), assignments: [{ level: 'partner', targetId: w.partner.id }] });
    expect(await w.count()).toEqual({ windowsDevices: 3, enabledDevices: 3 });
    await seedPolicy({ owner: { orgId: w.org.id, partnerId: null }, links: pam(false), assignments: [{ level: 'device', targetId: w.windows[0]! }] });
    expect(await w.count()).toEqual({ windowsDevices: 3, enabledDevices: 2 });
  });

  runDb('a policy on a device group counts for its members only', async () => {
    const w = await world();
    const [group] = await getTestDb().insert(deviceGroups).values({ orgId: w.org.id, name: 'Laptops', type: 'static' }).returning();
    await getTestDb().insert(deviceGroupMemberships).values([w.windows[0]!, w.windows[2]!].map((deviceId) => ({
      groupId: group!.id, deviceId, orgId: w.org.id, addedBy: 'manual' as const,
    })));
    await seedPolicy({ owner: { orgId: w.org.id, partnerId: null }, links: pam(true), assignments: [{ level: 'device_group', targetId: group!.id }] });
    expect(await w.count()).toEqual({ windowsDevices: 3, enabledDevices: 2 });
  });

  runDb('the setting of the organization answers where no policy does', async () => {
    const w = await world();
    await getTestDb().insert(pamOrgConfig).values({ orgId: w.org.id, uacInterceptionEnabled: true });
    expect(await w.count()).toEqual({ windowsDevices: 3, enabledDevices: 3 });
    await seedPolicy({ owner: { orgId: w.org.id, partnerId: null }, links: pam(false), assignments: [{ level: 'device', targetId: w.windows[1]! }] });
    expect(await w.count()).toEqual({ windowsDevices: 3, enabledDevices: 2 });
  });
});
