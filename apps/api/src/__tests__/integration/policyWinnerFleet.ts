/**
 * One small fleet that reaches every way a policy can win or lose a device,
 * shared by the suites of the three workers that stopped resolving per device
 * and monitor (#14572). Not a test file.
 */
import { sql } from 'drizzle-orm';
import {
  alertDevice, alertPolicy, alertTenant, orgOwned, partnerOwned, reviewedGroup, type AlertTenant, type PolicyOwner,
} from './alertEvaluationFixtures';
import { createOrganization, createSite } from './db-utils';
import { getTestDb } from './setup';

export const FLEET_DEVICES = ['plain', 'admitted', 'proposed', 'admittedOnly', 'overridden', 'replaced', 'sibling'] as const;
export type FleetDevice = (typeof FLEET_DEVICES)[number];

export interface PolicyWinnerFleet {
  tenant: AlertTenant;
  /** Another organization of the same partner; holds only `sibling`. */
  siblingTenant: AlertTenant;
  devices: Record<FleetDevice, string>;
  monitors: { first: string; second: string };
  policies: { partnerWide: string; group: string; device: string; stranger: string };
  /** The fleet's name for a device id, for readable assertions. */
  nameOf: (deviceId: string) => string;
}

export async function setOnline(deviceIds: readonly string[], status: 'online' | 'offline' = 'online'): Promise<void> {
  for (const id of deviceIds) {
    await getTestDb().execute(sql`UPDATE devices SET status = ${status}, last_seen_at = now() WHERE id = ${id}::uuid`);
  }
}

/**
 * `first` reaches every device through a partner-wide policy, `second` the
 * organization through a replace link. Then:
 *  - a reviewed group's policy overrides `first`: `admitted` is a member a
 *    person admitted, `proposed` a member nobody did, `admittedOnly` has no
 *    membership row any more;
 *  - a device-level policy overrides `first` and switches `second` off for `overridden`;
 *  - an empty replace link shadows the organization's for `replaced`;
 *  - `sibling` is in another organization of the partner;
 *  - that organization's policy names `plain` with the best priority, past the
 *    integrity trigger. It must never count.
 */
export async function policyWinnerFleet(input: {
  makeMonitor: (owner: PolicyOwner) => Promise<string>;
  groupOverrides: Record<string, unknown>;
  deviceOverrides: Record<string, unknown>;
}): Promise<PolicyWinnerFleet> {
  const t = await alertTenant();
  const siblingOrgId = (await createOrganization({ partnerId: t.partnerId })).id;
  const siblingTenant: AlertTenant = { partnerId: t.partnerId, orgId: siblingOrgId, siteId: (await createSite({ orgId: siblingOrgId })).id };
  const devices: Record<FleetDevice, string> = {
    plain: await alertDevice(t),
    admitted: await alertDevice(t, 'pos-a'),
    proposed: await alertDevice(t, 'pos-p'),
    admittedOnly: await alertDevice(t, 'office-n'),
    overridden: await alertDevice(t),
    replaced: await alertDevice(t),
    sibling: await alertDevice(siblingTenant),
  };
  await setOnline(Object.values(devices));
  const first = await input.makeMonitor(partnerOwned(t));
  const second = await input.makeMonitor(partnerOwned(t));
  const scheduled = (scanType: string) => ({ scheduledScans: true, scanType });

  const partnerWide = await alertPolicy(partnerOwned(t), {
    monitors: { attach: [{ monitorId: first }] }, security: scheduled('quick'),
    assignments: [{ level: 'partner', targetId: t.partnerId }],
  });
  await alertPolicy(orgOwned(t), {
    monitors: { attach: [{ monitorId: second }], inheritance: 'replace' },
    assignments: [{ level: 'organization', targetId: t.orgId }],
  });
  const groupId = await reviewedGroup(t, {
    members: [devices.admitted, devices.proposed], admitted: [devices.admitted, devices.admittedOnly],
  });
  const group = await alertPolicy(orgOwned(t), {
    monitors: { attach: [{ monitorId: first, overrides: input.groupOverrides }] }, security: scheduled('full'),
    assignments: [{ level: 'device_group', targetId: groupId }],
  });
  const device = await alertPolicy(orgOwned(t), {
    monitors: { attach: [{ monitorId: first, overrides: input.deviceOverrides }, { monitorId: second, enabled: false }] },
    security: { scheduledScans: false },
    assignments: [{ level: 'device', targetId: devices.overridden }],
  });
  await alertPolicy(orgOwned(t), {
    monitors: { inheritance: 'replace' }, assignments: [{ level: 'device', targetId: devices.replaced }],
  });
  const stranger = await alertPolicy(orgOwned(siblingTenant), {
    monitors: { attach: [{ monitorId: first, enabled: false }, { monitorId: second, enabled: false }] }, security: scheduled('full'),
    assignments: [{ level: 'device', targetId: devices.plain, priority: -10 }], forgeAssignments: true,
  });

  const names = new Map(Object.entries(devices).map(([name, id]) => [id, name]));
  return {
    tenant: t, siblingTenant, devices, monitors: { first, second },
    policies: { partnerWide, group, device, stranger },
    nameOf: (deviceId) => names.get(deviceId) ?? deviceId,
  };
}
